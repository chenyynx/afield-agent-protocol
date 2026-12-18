import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { CallOptions, ContentPart, Interaction, Snapshot } from '@afield/aap';

import { ClaudeAgentAdapter, type ClaudeAdapterOptions } from '../src/adapter.js';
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

interface Harness {
  adapter: ClaudeAgentAdapter;
  fake: FakeSdk;
  cwd: string;
}

async function setup(options: Partial<ClaudeAdapterOptions> = {}): Promise<Harness> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-m2-')));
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

async function firstInteraction(h: Harness, id: string): Promise<Interaction> {
  const snap = await waitFor(() => snapshot(h, id), (s) => (s.interactions ?? []).length > 0, 'interaction');
  return snap.interactions![0]!;
}

type CanUse = (name: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<{ behavior: string; [k: string]: unknown }>;

const QUESTION_INPUT = {
  questions: [
    { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] },
    { question: 'Which extras?', header: 'Extras', multiSelect: true, options: [{ label: 'Cheese' }, { label: 'Olives' }] },
  ],
};

/** A handler that streams the question tool call, asks for permission on it, and reports what the adapter decided. */
function askQuestion(h: Harness, out: { result?: { behavior: string; [k: string]: unknown } }): void {
  h.fake.handler = async (q, user) => {
    q.emit({
      type: 'assistant',
      uuid: 'a_question',
      parent_tool_use_id: null,
      message: { id: 'msg_question', content: [{ type: 'tool_use', id: 'tu_q', name: 'AskUserQuestion', input: QUESTION_INPUT }] },
    });
    const canUse = q.options.canUseTool as CanUse;
    out.result = await canUse('AskUserQuestion', QUESTION_INPUT, { toolUseID: 'tu_q', signal: new AbortController().signal });
    q.reply(user, 'done');
  };
}

describe('Claude adapter — question answers', () => {
  it('omits a skipped question and records the answers on the tool item', async () => {
    const h = await setup();
    const out: { result?: { behavior: string; updatedInput?: { answers?: Record<string, string> } } } = {};
    askQuestion(h, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'question');
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'submit', input: { q0: 'Red' } as never }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'allow');
    // The second question was skipped: its key is absent, not an empty string.
    assert.deepEqual(out.result?.updatedInput?.answers, { 'Which color?': 'Red' });

    const tool = (await snapshot(h, session.id)).turns.flatMap((t) => t.items).find((item) => item.id === 'tu_q');
    assert.ok(tool && tool.type === 'tool');
    const output = tool.output as { questions?: unknown[]; answers?: Record<string, string>; text?: string };
    assert.deepEqual(output.answers, { 'Which color?': 'Red' });
    assert.equal(output.questions?.length, 2);
  });

  it('keeps the recorded answers when the runtime sends its own tool result', async () => {
    const h = await setup();
    const out: { result?: { behavior: string } } = {};
    h.fake.handler = async (q, user) => {
      q.emit({
        type: 'assistant',
        uuid: 'a_question',
        parent_tool_use_id: null,
        message: { id: 'msg_question', content: [{ type: 'tool_use', id: 'tu_q', name: 'AskUserQuestion', input: QUESTION_INPUT }] },
      });
      const canUse = q.options.canUseTool as CanUse;
      out.result = await canUse('AskUserQuestion', QUESTION_INPUT, { toolUseID: 'tu_q', signal: new AbortController().signal });
      q.emit({
        type: 'user',
        uuid: 'u_result',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_q', content: 'Answer recorded' }] },
      });
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'submit', input: { q0: 'Blue', q1: ['Cheese', 'Olives'] } as never }, ctx);
    const snap = await idle(h, session.id);
    const tool = snap.turns.flatMap((t) => t.items).find((item) => item.id === 'tu_q');
    assert.ok(tool && tool.type === 'tool');
    const output = tool.output as { answers?: Record<string, string>; text?: string };
    assert.deepEqual(output.answers, { 'Which color?': 'Blue', 'Which extras?': 'Cheese, Olives' });
    assert.equal(output.text, 'Answer recorded');
  });

  it('ignores unknown fields and rejects a submit that answers nothing', async () => {
    const h = await setup();
    const out: { result?: { behavior: string; updatedInput?: { answers?: Record<string, string> } } } = {};
    askQuestion(h, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    await assert.rejects(
      () => h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'submit', input: {} as never }, ctx),
      /No question was answered/,
    );
    // Still open: a rejected submission does not consume the interaction.
    assert.equal((await snapshot(h, session.id)).interactions.length, 1);
    // A field this form does not know is tolerated (a newer client may send more than the adapter declares).
    await h.adapter.interact({
      session_id: session.id,
      interaction_id: i.id,
      action_id: 'submit',
      input: { q0: 'Red', q9: 'Other', note: 'x' } as never,
    }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'allow');
    assert.deepEqual(out.result?.updatedInput?.answers, { 'Which color?': 'Red' });
  });

  it('keeps a declined question recorded when the runtime sends its own result', async () => {
    const h = await setup();
    const out: { result?: { behavior: string } } = {};
    h.fake.handler = async (q, user) => {
      q.emit({
        type: 'assistant',
        uuid: 'a_question',
        parent_tool_use_id: null,
        message: { id: 'msg_question', content: [{ type: 'tool_use', id: 'tu_q', name: 'AskUserQuestion', input: QUESTION_INPUT }] },
      });
      const canUse = q.options.canUseTool as CanUse;
      out.result = await canUse('AskUserQuestion', QUESTION_INPUT, { toolUseID: 'tu_q', signal: new AbortController().signal });
      q.emit({
        type: 'user',
        uuid: 'u_result',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_q', content: 'The user chose not to answer these questions.' }] },
      });
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'decline' }, ctx);
    const snap = await idle(h, session.id);
    const tool = snap.turns.flatMap((t) => t.items).find((item) => item.id === 'tu_q');
    assert.ok(tool && tool.type === 'tool');
    const output = tool.output as { declined?: boolean; questions?: unknown[]; text?: string };
    assert.equal(output.declined, true);
    assert.equal(output.questions?.length, 2);
    assert.equal(output.text, 'The user chose not to answer these questions.');
  });
  it('uses stable option ids and maps the chosen ids back to labels', async () => {
    const h = await setup();
    const out: { result?: { behavior: string; updatedInput?: { answers?: Record<string, string> } } } = {};
    askQuestion(h, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    const form = i.actions.find((a) => a.id === 'submit');
    assert.ok(form && form.kind === 'form');
    const fields = (form as { fields?: Array<{ input?: { options?: Array<{ value?: string; label?: string }> } }> }).fields ?? [];
    assert.deepEqual(fields.map((f) => (f.input?.options ?? []).map((o) => o.value)), [['o0', 'o1'], ['o0', 'o1']]);
    await h.adapter.interact(
      { session_id: session.id, interaction_id: i.id, action_id: 'submit', input: { q0: 'o1', q1: ['o0', 'o1'] } as never },
      ctx,
    );
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'allow');
    assert.deepEqual(out.result?.updatedInput?.answers, { 'Which color?': 'Blue', 'Which extras?': 'Cheese, Olives' });
  });

  it('keeps duplicate option labels distinct through their stable ids', async () => {
    const h = await setup();
    const input = { questions: [{ question: 'Pick one?', options: [{ label: 'Same' }, { label: 'Same' }] }] };
    const out: { result?: { behavior: string; updatedInput?: { answers?: Record<string, string> } } } = {};
    h.fake.handler = async (q, user) => {
      q.emit({
        type: 'assistant',
        uuid: 'a_dup',
        parent_tool_use_id: null,
        message: { id: 'msg_dup', content: [{ type: 'tool_use', id: 'tu_dup', name: 'AskUserQuestion', input }] },
      });
      const canUse = q.options.canUseTool as CanUse;
      out.result = await canUse('AskUserQuestion', input, { toolUseID: 'tu_dup', signal: new AbortController().signal });
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    const form = i.actions.find((a) => a.id === 'submit');
    const fields = (form as { fields?: Array<{ input?: { options?: Array<{ value?: string; label?: string }> } }> }).fields ?? [];
    assert.deepEqual(fields[0]?.input?.options?.map((o) => [o.value, o.label]), [['o0', 'Same'], ['o1', 'Same']]);
    await h.adapter.interact(
      { session_id: session.id, interaction_id: i.id, action_id: 'submit', input: { q0: 'o1' } as never },
      ctx,
    );
    await idle(h, session.id);
    assert.deepEqual(out.result?.updatedInput?.answers, { 'Pick one?': 'Same' });
  });

  it('rejects duplicate question text and an empty option label', async () => {
    const h = await setup();
    const errors: unknown[] = [];
    h.fake.handler = async (q, user) => {
      const canUse = q.options.canUseTool as CanUse;
      for (const input of [
        {
          questions: [
            { question: 'Same?', options: [{ label: 'A' }] },
            { question: 'Same?', options: [{ label: 'B' }] },
          ],
        },
        { questions: [{ question: 'Which?', options: [{ label: '  ' }] }] },
        { questions: [] },
      ]) {
        try {
          await canUse('AskUserQuestion', input, { toolUseID: 'tu_bad', signal: new AbortController().signal });
          errors.push(null);
        } catch (error) {
          errors.push(error);
        }
      }
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    await idle(h, session.id);
    assert.equal(errors.length, 3);
    assert.match(String((errors[0] as Error).message), /unique/);
    assert.match(String((errors[1] as Error).message), /option label is required/);
    assert.match(String((errors[2] as Error).message), /non-empty questions/);
  });
});

describe('Claude adapter — subagent slots and per-task stop', () => {
  it('links a top-level subagent slot to its dispatch call without nesting it, and stops it by slot or task id', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      const sessionId = String(user.session_id);
      q.emit({
        type: 'assistant',
        uuid: 'a_agent',
        parent_tool_use_id: null,
        message: { id: 'msg_agent', content: [{ type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'Explore', prompt: 'go', subagent_type: 'Explore' } }] },
      });
      q.emit({
        type: 'system',
        subtype: 'task_started',
        uuid: 'sys_task',
        task_id: 'task_1',
        tool_use_id: 'tu_agent',
        description: 'Explore',
        subagent_type: 'Explore',
      });
      const slot = await waitFor(() => snapshot(h, sessionId), (s) => s.slots.length > 0, 'slot');
      const sub = slot.slots[0]!;
      assert.equal(sub.id, 'sub_tu_agent');
      assert.equal(sub.parent_item_id, undefined, 'a top-level subagent is not nested under its dispatch call');
      assert.equal(sub.ext?.['claude/dispatch_item_id'], 'tu_agent');
      assert.equal(sub.ext?.['claude/subagent_type'], 'Explore');
      assert.ok(sub.parent_turn_id, 'the turn it ran in stays linked');
      assert.equal(sub.capabilities?.interrupt?.available, true);

      await h.adapter.interrupt({ session_id: sessionId, slot_id: sub.id }, ctx);
      await h.adapter.interrupt({ session_id: sessionId, slot_id: 'task_1' }, ctx);
      assert.deepEqual(q.calls.filter((c) => c.startsWith('stopTask')), ['stopTask:task_1', 'stopTask:task_1']);
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('explore') } }, ctx);
    await idle(h, session.id);
  });

  it('declares the per-task stop affordance and keeps a background task running through a turn interrupt', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      const sessionId = String(user.session_id);
      assert.equal(q.options.perTaskStopAffordance, true, 'the SDK must spare background tasks on interrupt');
      q.emit({
        type: 'system',
        subtype: 'task_started',
        uuid: 'sys_task_bg',
        task_id: 'task_bg',
        tool_use_id: 'tu_bg',
        description: 'Background work',
        subagent_type: 'Explore',
        is_backgrounded: true,
      });
      await waitFor(() => snapshot(h, sessionId), (s) => s.slots.length > 0, 'slot');
      const interrupted = h.adapter.interrupt({ session_id: sessionId }, ctx);
      q.emit({ type: 'result', subtype: 'success', uuid: 'r_stop', result: 'stopped', user_message_uuid: String(user.uuid), usage: { input_tokens: 1, output_tokens: 1 } });
      await interrupted;
      const afterInterrupt = await snapshot(h, sessionId);
      assert.equal(afterInterrupt.turns.at(-1)?.status, 'interrupted');
      assert.equal(afterInterrupt.turns.at(-1)?.ext?.['claude/interrupted'], true);
      assert.equal(afterInterrupt.slots[0]?.status, 'running', 'a background task survives the turn interrupt');
      q.emit({ type: 'system', subtype: 'task_notification', uuid: 'sys_task_done', task_id: 'task_bg', status: 'completed', summary: 'finished' });
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('run it') } }, ctx);
    const snap = await waitFor(() => snapshot(h, session.id), (s) => s.slots[0]?.status === 'completed', 'background task finished');
    assert.equal(snap.slots[0]?.summary, 'finished');
    assert.equal(snap.session.ext?.['afield/per_task_stop_affordance'], true);
  });

  it('does not offer per-task stop when the live process cannot stop a task', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      // Shadow the prototype method: this live process cannot take a `stop_task` request.
      (q as unknown as { stopTask?: unknown }).stopTask = undefined;
      q.emit({
        type: 'system',
        subtype: 'task_started',
        uuid: 'sys_task',
        task_id: 'task_no_stop',
        tool_use_id: 'tu_no_stop',
        description: 'Work',
        subagent_type: 'Explore',
      });
      const snap = await waitFor(() => snapshot(h, String(user.session_id)), (s) => s.slots.length > 0, 'slot');
      assert.equal(snap.slots[0]!.capabilities?.interrupt?.available, false);
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('run it') } }, ctx);
    await idle(h, session.id);
  });

  it('rebuilds a stored subagent slot with its dispatch link and real outcome', async () => {
    const h = await setup();
    const fake = h.fake;
    fake.addSession({
      id: 's-sub',
      cwd: h.cwd,
      title: 'Stored',
      messages: [
        { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'explore' } },
        {
          type: 'assistant',
          uuid: 'a1',
          parent_tool_use_id: null,
          message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_sub', name: 'Agent', input: { description: 'Explore', prompt: 'go', subagent_type: 'Explore' } }] },
        },
      ],
    });
    fake.api.listSubagents = async () => ['agent_1'];
    fake.api.getSubagentMessages = async () => [
      { type: 'user', uuid: 'su1', parent_tool_use_id: null, message: { role: 'user', content: 'go' } },
      { type: 'assistant', uuid: 'sa1', parent_tool_use_id: null, message: { id: 'msg_s', content: [{ type: 'text', text: 'found it' }] } },
      { type: 'user', uuid: 'su2', parent_tool_use_id: null, message: { role: 'user', content: '[Request interrupted by user]' } },
    ];
    const { session } = await h.adapter.getSession({ session_id: 's-sub' }, ctx);
    const snap = await snapshot(h, session.id);
    const slot = snap.slots.find((s) => s.role === 'subagent');
    assert.ok(slot, 'the stored subagent slot is present');
    assert.equal(slot.id, 'sub_tu_sub');
    assert.equal(slot.status, 'cancelled');
    assert.equal(slot.summary, 'found it');
    assert.equal(slot.parent_item_id, undefined);
    assert.equal(slot.ext?.['claude/dispatch_item_id'], 'tu_sub');
    assert.equal(slot.ext?.['claude/agent_id'], 'agent_1');
  });
});

describe('Claude adapter — stored subagent failure', () => {
  it('reports a failed run from its result record without claiming a turn error it cannot describe', async () => {
    const h = await setup();
    h.fake.addSession({
      id: 's-sub-failed',
      cwd: h.cwd,
      title: 'Stored',
      messages: [
        { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'explore' } },
        {
          type: 'assistant',
          uuid: 'a1',
          parent_tool_use_id: null,
          message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_sub', name: 'Agent', input: { description: 'Explore', prompt: 'go' } }] },
        },
      ],
    });
    h.fake.api.listSubagents = async () => ['agent_2'];
    h.fake.api.getSubagentMessages = async () => [
      { type: 'user', uuid: 'su1', parent_tool_use_id: null, message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        uuid: 'sa1',
        parent_tool_use_id: null,
        message: { id: 'msg_s', content: [{ type: 'tool_use', id: 'st1', name: 'Bash', input: { command: 'false' } }] },
      },
      { type: 'user', uuid: 'su2', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'st1', content: 'boom', is_error: true }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, uuid: 'sr1' },
    ] as never;
    const { session } = await h.adapter.getSession({ session_id: 's-sub-failed' }, ctx);
    const snap = await snapshot(h, session.id);
    const slot = snap.slots.find((s) => s.role === 'subagent');
    assert.ok(slot);
    assert.equal(slot.status, 'failed', 'the runtime reported the run as failed');
    const slotSnap = await h.adapter.getSlot({ session_id: session.id, slot_id: slot.id }, ctx);
    assert.ok(slotSnap.kind === 'timeline');
    assert.equal(slotSnap.turns[0]?.status, 'completed', 'no turn error is invented without an error object');
    assert.equal(slotSnap.turns[0]?.error, undefined);
  });

  it('keeps a run completed when only a tool call failed', async () => {
    const h = await setup();
    h.fake.addSession({
      id: 's-sub-tool-error',
      cwd: h.cwd,
      title: 'Stored',
      messages: [
        { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'explore' } },
        {
          type: 'assistant',
          uuid: 'a1',
          parent_tool_use_id: null,
          message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_sub', name: 'Agent', input: { description: 'Explore', prompt: 'go' } }] },
        },
      ],
    });
    h.fake.api.listSubagents = async () => ['agent_3'];
    h.fake.api.getSubagentMessages = async () => [
      { type: 'user', uuid: 'su1', parent_tool_use_id: null, message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        uuid: 'sa1',
        parent_tool_use_id: null,
        message: { id: 'msg_s', content: [{ type: 'tool_use', id: 'st1', name: 'Bash', input: { command: 'false' } }] },
      },
      { type: 'user', uuid: 'su2', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'st1', content: 'boom', is_error: true }] } },
      { type: 'assistant', uuid: 'sa2', parent_tool_use_id: null, message: { id: 'msg_s2', content: [{ type: 'text', text: 'recovered' }] } },
    ];
    const { session } = await h.adapter.getSession({ session_id: 's-sub-tool-error' }, ctx);
    const slot = (await snapshot(h, session.id)).slots.find((s) => s.role === 'subagent');
    assert.ok(slot);
    assert.equal(slot.status, 'completed');
    assert.equal(slot.summary, 'recovered');
  });
});

describe('Claude adapter — stop capability lifecycle', () => {
  it('follows the live process: caps and the session flag drop when it closes, and a finished slot cannot be stopped', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      const sessionId = String(user.session_id);
      q.emit({
        type: 'system',
        subtype: 'task_started',
        uuid: 'sys_task',
        task_id: 'task_1',
        tool_use_id: 'tu_agent',
        description: 'Explore',
        subagent_type: 'Explore',
      });
      const running = await waitFor(() => snapshot(h, sessionId), (s) => s.slots.length > 0, 'slot');
      assert.equal(running.slots[0]!.capabilities?.interrupt?.available, true);
      assert.equal(running.session.ext?.['afield/per_task_stop_affordance'], true);

      q.emit({ type: 'system', subtype: 'task_notification', uuid: 'sys_done', task_id: 'task_1', status: 'completed', summary: 'done' });
      const finished = await waitFor(() => snapshot(h, sessionId), (s) => s.slots[0]?.status === 'completed', 'finished slot');
      assert.equal(finished.slots[0]!.capabilities?.interrupt, undefined, 'a finished slot offers no stop');
      await assert.rejects(
        () => h.adapter.interrupt({ session_id: sessionId, slot_id: finished.slots[0]!.id }, ctx),
        /No running task/,
      );
      await assert.rejects(() => h.adapter.interrupt({ session_id: sessionId, slot_id: 'task_1' }, ctx), /No running task/);

      // The live process goes away: nothing can take a `stop_task` request any more.
      q.close();
      const closed = await waitFor(() => snapshot(h, sessionId), (s) => s.session.ext?.['afield/per_task_stop_affordance'] === false, 'live closed');
      assert.equal(closed.session.ext?.['afield/per_task_stop_affordance'], false);
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('explore') } }, ctx);
    await waitFor(() => snapshot(h, session.id), (s) => s.session.ext?.['afield/per_task_stop_affordance'] === false, 'live closed');
  });
});

describe('Claude adapter — live block ordering', () => {
  it('declares the API message id and block index for streamed and whole-message blocks', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_api_1' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } });
      q.emit({
        type: 'assistant',
        uuid: 'a_whole',
        parent_tool_use_id: null,
        message: { id: 'msg_api_2', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Hello' }] },
      });
      q.emit({ type: 'result', subtype: 'success', uuid: 'r1', result: 'ok', user_message_uuid: String(user.uuid), usage: { input_tokens: 1, output_tokens: 1 } });
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('hi') } }, ctx);
    const snap = await idle(h, session.id);
    const items = snap.turns.flatMap((t) => t.items);
    const streamed = items.find((item) => item.id === 'm_msg_api_1_0');
    assert.ok(streamed, 'a streamed block is keyed by the API message id and its index');
    assert.deepEqual(streamed.ext, {
      'afield/native_message_id': 'msg_api_1',
      'afield/content_block_index': 0,
      'afield/content_block_index_source': 'message',
    });
    const whole = items.find((item) => item.id === 'm_msg_api_2_1');
    assert.ok(whole, 'a whole-message block is keyed the same way');
    assert.equal(whole.ext?.['afield/content_block_index'], 1);
    const thinking = items.find((item) => item.id === 'th_msg_api_2_0');
    assert.ok(thinking);
    assert.equal(thinking.ext?.['afield/content_block_index'], 0);
  });
});
