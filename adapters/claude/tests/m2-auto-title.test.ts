import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { CallOptions, ContentPart, Snapshot } from '@afield/aap';

import { ClaudeAgentAdapter, type ClaudeAdapterOptions } from '../src/adapter.js';
import { buildHistory, type HistoryMessage } from '../src/mapper.js';
import {
  TITLE_SERVER_NAME,
  TITLE_SYSTEM_PROMPT,
  TITLE_TOOL_WIRE_NAME,
  isTitleToolName,
  shouldApplyModelTitle,
} from '../src/title-tool.js';
import { FakeSdk, type FakeMcpTool } from './fake-sdk.js';

const ctx: CallOptions = { signal: new AbortController().signal };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const text = (value: string): ContentPart[] => [{ type: 'text', text: value }];

async function waitFor<T>(read: () => T | Promise<T>, ok: (v: T) => boolean, label = 'condition', timeoutMs = 2000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Harness {
  adapter: ClaudeAgentAdapter;
  fake: FakeSdk;
  cwd: string;
}

async function setup(options: Partial<ClaudeAdapterOptions> = {}): Promise<Harness> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-title-')));
  const fake = new FakeSdk();
  const adapter = await ClaudeAgentAdapter.connect({ defaultCwd: root, sdk: fake.sdk, ...options });
  cleanups.push(async () => {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { adapter, fake, cwd: root };
}

const snapshot = (h: Harness, id: string): Promise<Snapshot> => h.adapter.getSnapshot({ session_id: id }, ctx);

async function idle(h: Harness, id: string): Promise<Snapshot> {
  return waitFor(
    () => snapshot(h, id),
    (s) => s.session.status === 'idle' && s.turns.length > 0 && s.turns.every((t) => t.status !== 'running'),
    'idle session',
  );
}

const titleServer = (h: Harness) => h.fake.mcpServers.find((s) => s.name === TITLE_SERVER_NAME);
const titleTool = (h: Harness): FakeMcpTool | undefined => titleServer(h)?.tools?.[0];

type CanUse = (name: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<{ behavior: string; [k: string]: unknown }>;

describe('Claude adapter — model-driven session titles', () => {
  it('injects the change_title tool, hides its call and renames through the SDK', async () => {
    const h = await setup({ shouldAutoTitle: () => true, now: () => 1_000 });
    let allowResult: { behavior: string } | undefined;
    let toolText: string | undefined;
    h.fake.handler = async (q, user) => {
      q.emit({
        type: 'assistant',
        uuid: 'a_title',
        parent_tool_use_id: null,
        message: {
          id: 'msg_title',
          content: [
            { type: 'tool_use', id: 'tu_title', name: TITLE_TOOL_WIRE_NAME, input: { title: 'Fix the build' } },
            { type: 'text', text: 'Working on it.' },
          ],
        },
      });
      const canUse = q.options.canUseTool as CanUse;
      allowResult = await canUse(TITLE_TOOL_WIRE_NAME, { title: 'Fix the build' }, {
        toolUseID: 'tu_title',
        signal: new AbortController().signal,
      });
      const tool = titleTool(h);
      assert.ok(tool, 'title tool registered');
      const out = await tool.handler({ title: 'Fix the build' }, {});
      toolText = out.content[0]?.text;
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('name this') } },
      ctx,
    );
    const snap = await idle(h, session.id);

    const live = h.fake.queries.find((q) => q.options.mcpServers !== undefined);
    assert.ok(live, 'the live query carries the in-process title server');
    assert.deepEqual(Object.keys(live.options.mcpServers as Record<string, unknown>), [TITLE_SERVER_NAME]);
    assert.deepEqual(live.options.systemPrompt, {
      type: 'preset',
      preset: 'claude_code',
      append: TITLE_SYSTEM_PROMPT,
    });
    assert.equal(titleServer(h)?.tools?.[0]?.name, 'change_title');

    // The adapter's own tool is auto-allowed: no interaction, no prompt.
    assert.equal(allowResult?.behavior, 'allow');
    assert.equal(snap.interactions.length, 0);

    assert.deepEqual(h.fake.renamed, [{ id: session.id, title: 'Fix the build' }]);
    assert.equal(snap.session.title, 'Fix the build');
    assert.equal(toolText, 'Title set to "Fix the build".');

    // The title tool call is adapter plumbing: no timeline row for it.
    const items = snap.turns.flatMap((t) => t.items);
    assert.equal(items.some((item) => item.id === 'tu_title'), false);
    assert.equal(JSON.stringify(items).includes(TITLE_SERVER_NAME), false);
    assert.ok(items.some((item) => item.type === 'message'));
  });

  it('does not inject the tool without an opt-in or when the host refuses', async () => {
    for (const options of [{}, { shouldAutoTitle: () => false }] as Array<Partial<ClaudeAdapterOptions>>) {
      const h = await setup(options);
      h.fake.handler = (q, user) => q.reply(user, 'ok');
      const { session } = await h.adapter.createSession(
        { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } },
        ctx,
      );
      await idle(h, session.id);
      assert.equal(h.fake.mcpServers.length, 0);
      for (const q of h.fake.queries) {
        assert.equal(q.options.mcpServers, undefined);
        assert.equal(q.options.systemPrompt, undefined);
      }
    }
  });

  it('guards empty, duplicate and throttled titles', async () => {
    let clock = 1_000;
    const h = await setup({ shouldAutoTitle: () => true, now: () => clock });
    h.fake.handler = (q, user) => q.reply(user, 'ok');
    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } },
      ctx,
    );
    await idle(h, session.id);
    const tool = titleTool(h);
    assert.ok(tool);
    const call = async (title: string): Promise<string | undefined> => {
      const out = await tool.handler({ title }, {});
      return out.content[0]?.text;
    };

    assert.equal(await call('   '), 'No title provided; nothing changed.');
    assert.equal(await call('First title'), 'Title set to "First title".');
    assert.equal(await call('First title'), 'Title is already "First title"; nothing changed.');
    clock += 7_999;
    assert.equal(await call('Second title'), 'The title changed just now; skipping this update.');
    clock += 1;
    assert.equal(await call('Second title'), 'Title set to "Second title".');

    assert.deepEqual(h.fake.renamed, [
      { id: session.id, title: 'First title' },
      { id: session.id, title: 'Second title' },
    ]);
    assert.equal((await snapshot(h, session.id)).session.title, 'Second title');
  });

  it('refuses once the host withdraws the opt-in (user renamed in the meantime)', async () => {
    let allow = true;
    const h = await setup({ shouldAutoTitle: () => allow });
    h.fake.handler = (q, user) => q.reply(user, 'ok');
    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } },
      ctx,
    );
    await idle(h, session.id);
    const tool = titleTool(h);
    assert.ok(tool);

    allow = false;
    const out = await tool.handler({ title: 'Model title' }, {});
    assert.equal(out.content[0]?.text, 'This session is not titled automatically; nothing changed.');
    assert.equal(h.fake.renamed.length, 0);
    assert.notEqual((await snapshot(h, session.id)).session.title, 'Model title');
  });

  it('hides streamed title tool blocks as well as assembled ones', async () => {
    const h = await setup({ shouldAutoTitle: () => true });
    h.fake.handler = async (q, user) => {
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_stream' } } });
      q.emit({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_stream_title', name: TITLE_TOOL_WIRE_NAME, input: {} } },
      });
      q.emit({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"title":"Stream title"}' } },
      });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } });
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } },
      ctx,
    );
    const snap = await idle(h, session.id);
    const items = snap.turns.flatMap((t) => t.items);
    assert.equal(items.some((item) => item.id === 'tu_stream_title'), false);
    assert.equal(JSON.stringify(items).includes(TITLE_SERVER_NAME), false);
    assert.ok(items.some((item) => item.type === 'message'));
  });

  it('drops the title tool call and its result when rebuilding history', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'go' }, timestamp: '2026-12-17T01:00:00.000Z' },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: {
          id: 'msg_1',
          content: [
            { type: 'tool_use', id: 'tu_title', name: TITLE_TOOL_WIRE_NAME, input: { title: 'Old title' } },
            { type: 'text', text: 'hello' },
          ],
        },
        timestamp: '2026-12-17T01:00:05.000Z',
      },
      {
        type: 'user',
        uuid: 'u2',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_title', content: 'Title set to "Old title".' }] },
        timestamp: '2026-12-17T01:00:06.000Z',
      },
    ];
    const { turns } = buildHistory(messages, '2026-12-17T00:00:00.000Z');
    assert.equal(turns.length, 1);
    const items = turns[0]!.items;
    assert.equal(items.some((item) => item.type === 'tool'), false);
    assert.equal(JSON.stringify(items).includes(TITLE_SERVER_NAME), false);
    const message = items.find((item) => item.type === 'message');
    assert.ok(message && message.type === 'message');
    assert.deepEqual(message.parts, [{ type: 'text', text: 'hello' }]);
  });
});

describe('title tool helpers', () => {
  it('matches only the wire form of the adapter-owned tool', () => {
    assert.equal(isTitleToolName(TITLE_TOOL_WIRE_NAME), true);
    // The bare name is never the wire name; matching it let prefixed calls leak (v2 connector lesson).
    assert.equal(isTitleToolName('change_title'), false);
    assert.equal(isTitleToolName('mcp__other__change_title'), false);
    assert.equal(isTitleToolName(undefined), false);
  });

  it('applies the guard order: empty, duplicate, throttle', () => {
    const opts = { lastChangeAt: undefined, now: 10_000 };
    assert.equal(shouldApplyModelTitle('Old', '  ', opts), false);
    assert.equal(shouldApplyModelTitle('Old', 'Old', opts), false);
    assert.equal(shouldApplyModelTitle('Old', 'New', { lastChangeAt: 5_000, now: 10_000 }), false);
    assert.equal(shouldApplyModelTitle('Old', 'New', { lastChangeAt: 2_000, now: 10_000 }), true);
    assert.equal(shouldApplyModelTitle(undefined, 'New', { lastChangeAt: undefined, now: 10_000 }), true);
  });
});
