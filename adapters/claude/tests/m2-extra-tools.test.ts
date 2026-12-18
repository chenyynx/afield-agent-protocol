import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { CallOptions, ContentPart, Snapshot } from '@afield/aap';

import { ClaudeAgentAdapter, type ClaudeAdapterOptions } from '../src/adapter.js';
import { TITLE_SERVER_NAME, TITLE_SYSTEM_PROMPT } from '../src/title-tool.js';
import { FakeSdk } from './fake-sdk.js';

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

async function setup(options: Partial<ClaudeAdapterOptions> = {}): Promise<{ adapter: ClaudeAgentAdapter; fake: FakeSdk; cwd: string }> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-extra-')));
  const fake = new FakeSdk();
  const adapter = await ClaudeAgentAdapter.connect({ defaultCwd: root, sdk: fake.sdk, ...options });
  cleanups.push(async () => {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { adapter, fake, cwd: root };
}

const snapshot = (adapter: ClaudeAgentAdapter, id: string): Promise<Snapshot> =>
  adapter.getSnapshot({ session_id: id }, ctx);

async function idle(adapter: ClaudeAgentAdapter, id: string): Promise<Snapshot> {
  return waitFor(
    () => snapshot(adapter, id),
    (s) => s.session.status === 'idle' && s.turns.length > 0 && s.turns.every((t) => t.status !== 'running'),
    'idle session',
  );
}

type CanUse = (name: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<{ behavior: string }>;

describe('Claude adapter — host extra MCP tools', () => {
  it('merges host servers and prompt text with the title tool and auto-allows host tools', async () => {
    const phoneServer = { name: 'phone', instance: { marker: 'phone-server' } };
    const h = await setup({
      shouldAutoTitle: () => true,
      extraMcpServers: (sessionId) => (sessionId ? { phone: phoneServer } : undefined),
      appendSystemPrompt: () => 'Use the phone tools through mcp__phone__phone_call.',
      autoAllowTool: (name) => name.startsWith('mcp__phone__'),
    });
    let phoneAllow: { behavior: string } | undefined;
    h.fake.handler = async (q, user) => {
      const canUse = q.options.canUseTool as CanUse;
      phoneAllow = await canUse('mcp__phone__phone_call', { method: 'tap' }, {
        toolUseID: 'tu_phone',
        signal: new AbortController().signal,
      });
      q.reply(user, 'ok');
    };
    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } },
      ctx,
    );
    const snap = await idle(h.adapter, session.id);

    const live = h.fake.queries.find((q) => q.options.mcpServers !== undefined);
    assert.ok(live, 'live query carries the merged mcp servers');
    const servers = live.options.mcpServers as Record<string, unknown>;
    assert.deepEqual(Object.keys(servers).sort(), [TITLE_SERVER_NAME, 'phone'].sort());
    assert.deepEqual(servers.phone, phoneServer);
    assert.deepEqual(live.options.systemPrompt, {
      type: 'preset',
      preset: 'claude_code',
      append: `${TITLE_SYSTEM_PROMPT}\n\nUse the phone tools through mcp__phone__phone_call.`,
    });
    assert.equal(phoneAllow?.behavior, 'allow');
    assert.equal(snap.interactions.length, 0, 'auto-allowed host tool never opens an interaction');
    assert.ok(h.fake.mcpServers.some((s) => s.name === TITLE_SERVER_NAME), 'adapter title server still registered');
  });

  it('passes only the host servers and prompt when auto-title is off', async () => {
    const h = await setup({
      extraMcpServers: () => ({ phone: { name: 'phone', instance: {} } }),
      appendSystemPrompt: () => 'PHONE PROMPT',
    });
    h.fake.handler = (q, user) => q.reply(user, 'ok');
    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } },
      ctx,
    );
    await idle(h.adapter, session.id);
    const live = h.fake.queries.find((q) => q.options.mcpServers !== undefined);
    assert.ok(live);
    assert.deepEqual(Object.keys(live.options.mcpServers as Record<string, unknown>), ['phone']);
    assert.deepEqual(live.options.systemPrompt, {
      type: 'preset',
      preset: 'claude_code',
      append: 'PHONE PROMPT',
    });
    assert.equal(h.fake.mcpServers.length, 0);
  });

  it('leaves the query untouched when no host options are supplied', async () => {
    const h = await setup();
    h.fake.handler = (q, user) => q.reply(user, 'ok');
    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } },
      ctx,
    );
    await idle(h.adapter, session.id);
    for (const q of h.fake.queries) {
      assert.equal(q.options.mcpServers, undefined);
      assert.equal(q.options.systemPrompt, undefined);
    }
  });
});
