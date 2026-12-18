import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { blobLedgers } from '../src/block-order.js';
import { toolLineStat } from '../src/diff-stats.js';
import { buildHistory, type HistoryMessage } from '../src/mapper.js';

const QUESTION_INPUT = {
  questions: [
    { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] },
    { question: 'Which extras?', header: 'Extras', multiSelect: true, options: [{ label: 'Cheese' }, { label: 'Olives' }] },
  ],
};

describe('Claude adapter — reloaded turn facts, answers and ordering', () => {
  const at = '2026-12-16T00:00:00.000Z';

  it('keeps the transcript timestamps and the structured tool result', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'edit it' }, timestamp: '2026-12-16T01:00:00.000Z' },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: {
          id: 'msg_1',
          content: [
            { type: 'thinking', thinking: 'plan' },
            { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x.ts', old_string: 'a\nb', new_string: 'a\nc' } },
            { type: 'text', text: 'done' },
          ],
        },
        timestamp: '2026-12-16T01:00:05.000Z',
      },
      {
        type: 'user',
        uuid: 'u2',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        toolUseResult: {
          type: 'update',
          filePath: '/x.ts',
          oldString: 'a\nb',
          newString: 'a\nc',
          structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }],
        },
        timestamp: '2026-12-16T01:00:06.000Z',
      },
    ];
    const { turns } = buildHistory(messages, at);
    assert.equal(turns.length, 1);
    const turn = turns[0]!;
    assert.equal(turn.status, 'completed');
    assert.equal(turn.started_at, '2026-12-16T01:00:00.000Z');
    assert.equal(turn.ended_at, '2026-12-16T01:00:06.000Z');

    const thinking = turn.items.find((item) => item.type === 'thinking');
    const tool = turn.items.find((item) => item.type === 'tool');
    const message = turn.items.find((item) => item.type === 'message');
    assert.ok(thinking && tool && message && tool.type === 'tool');
    // One record carries the message's whole content, so its positions are the message's block indexes.
    assert.equal(thinking.id, 'th_msg_1_0');
    assert.equal(message.id, 'm_msg_1_2');
    assert.deepEqual(thinking.ext, {
      'afield/native_message_id': 'msg_1',
      'afield/content_block_index': 0,
      'afield/content_block_index_source': 'message',
    });
    assert.equal(tool.ext?.['afield/native_message_id'], 'msg_1');
    assert.equal(tool.ext?.['afield/content_block_index'], 1);
    assert.deepEqual(tool.ext?.['afield/line_stat'], { kind: 'counted', added: 1, removed: 1 });
    assert.equal(tool.ext?.['claude/file_write_kind'], 'update');
    assert.ok(Array.isArray(tool.ext?.['claude/structured_patch']));
    assert.equal(tool.output, 'ok');
  });

  it('marks a stopped turn instead of opening a turn for the stop record', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'go' }, timestamp: '2026-12-16T01:00:00.000Z' },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: { id: 'msg_1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 9' } }] },
        timestamp: '2026-12-16T01:00:01.000Z',
      },
      { type: 'user', uuid: 'u2', parent_tool_use_id: null, message: { role: 'user', content: '[Request interrupted by user]' }, timestamp: '2026-12-16T01:00:02.000Z' },
    ];
    const { turns } = buildHistory(messages, at);
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.status, 'interrupted');
    assert.equal(turns[0]!.ext?.['claude/interrupted'], true);
    assert.equal(turns[0]!.ended_at, '2026-12-16T01:00:02.000Z');
    assert.ok(!turns[0]!.items.some((item) => item.id === 'u_u2'), 'the stop record does not become a prompt');
  });

  it('does not declare block indexes when a message is split across records', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'go' } },
      { type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'text', text: 'first' }] } },
      { type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x' } }] } },
    ];
    const { turns } = buildHistory(messages, at);
    const items = turns[0]!.items.filter((item) => item.type !== 'user');
    for (const item of items) {
      assert.equal(item.ext?.['afield/native_message_id'], 'msg_1');
      assert.equal(item.ext?.['afield/content_block_index'], undefined);
      assert.equal(item.ext?.['afield/content_block_index_source'], undefined);
    }
    assert.ok(items.some((item) => item.id === 'm_a1_0'));
  });

  it('restores the answers of a stored question from its structured result', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'ask me' } },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: QUESTION_INPUT }] },
      },
      {
        type: 'user',
        uuid: 'u2',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: 'Answer recorded' }] },
        toolUseResult: { questions: QUESTION_INPUT.questions, answers: { 'Which color?': 'Red' } },
      },
    ];
    const { turns } = buildHistory(messages, at);
    const tool = turns[0]!.items.find((item) => item.id === 'q1');
    assert.ok(tool && tool.type === 'tool');
    const output = tool.output as { answers?: Record<string, string>; questions?: unknown[]; text?: string };
    assert.deepEqual(output.answers, { 'Which color?': 'Red' });
    assert.equal(output.questions?.length, 2);
    assert.equal(output.text, 'Answer recorded');
  });
});

describe('Claude adapter — reloaded tool results', () => {
  const at = '2026-12-16T00:00:00.000Z';

  it('applies a tool result that arrives after a later turn opened', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'edit it' } },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: { id: 'msg_1', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x.ts', old_string: 'a', new_string: 'b' } }] },
      },
      { type: 'user', uuid: 'u2', parent_tool_use_id: null, message: { role: 'user', content: 'also do this' } },
      {
        type: 'assistant',
        uuid: 'a2',
        parent_tool_use_id: null,
        message: { id: 'msg_2', content: [{ type: 'text', text: 'on it' }] },
      },
      {
        type: 'user',
        uuid: 'u3',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        toolUseResult: { type: 'update', filePath: '/x.ts', oldString: 'a', newString: 'b' },
      },
    ];
    const { turns } = buildHistory(messages, at);
    assert.equal(turns.length, 2);
    const tool = turns[0]!.items.find((item) => item.id === 't1');
    assert.ok(tool && tool.type === 'tool');
    assert.equal(tool.status, 'completed', 'the tool of the first turn gets its result');
    assert.equal(tool.output, 'ok');
    assert.deepEqual(tool.ext?.['afield/line_stat'], { kind: 'counted', added: 1, removed: 1 });
  });

  it('keeps the results of a record that also carries the stop marker', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'run' } },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: { id: 'msg_1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
      },
      {
        type: 'user',
        uuid: 'u2',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'a.ts' },
            { type: 'text', text: '[Request interrupted by user]' },
          ],
        },
      },
    ];
    const { turns } = buildHistory(messages, at);
    const tool = turns[0]!.items.find((item) => item.id === 't1');
    assert.ok(tool && tool.type === 'tool');
    assert.equal(tool.status, 'completed');
    assert.equal(tool.output, 'a.ts');
    assert.equal(turns[0]!.status, 'interrupted');
  });

  it('applies a structured result only to a record with one tool result', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'edit both' } },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: {
          id: 'msg_1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x.ts', old_string: 'a', new_string: 'b' } },
            { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/y.ts', old_string: 'c', new_string: 'd' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 't2', content: 'ok' },
          ],
        },
        toolUseResult: { type: 'update', filePath: '/x.ts', oldString: 'a', newString: 'b' },
      },
    ];
    const { turns } = buildHistory(messages, at);
    const tools = turns[0]!.items.filter((item) => item.type === 'tool');
    assert.equal(tools.length, 2);
    for (const tool of tools) assert.equal(tool.ext?.['afield/line_stat'], undefined, 'an ambiguous structured result is not applied');
  });

  it('restores a declined question as declined', () => {
    const messages: HistoryMessage[] = [
      { type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'ask me' } },
      {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: QUESTION_INPUT }] },
      },
      {
        type: 'user',
        uuid: 'u2',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: 'The user chose not to answer these questions.' }] },
        toolUseResult: { questions: QUESTION_INPUT.questions, declined: true },
      },
    ];
    const { turns } = buildHistory(messages, at);
    const tool = turns[0]!.items.find((item) => item.id === 'q1');
    assert.ok(tool && tool.type === 'tool');
    const output = tool.output as { declined?: boolean; answers?: unknown; text?: string };
    assert.equal(output.declined, true);
    assert.equal(output.answers, undefined);
    assert.equal(output.text, 'The user chose not to answer these questions.');
  });
});

describe('Claude adapter — line statistics', () => {
  it('counts edits, skips updates and failures, and leaves notebooks uncounted', () => {
    assert.deepEqual(toolLineStat('Edit', { old_string: 'a\nb\nc', new_string: 'a\nx\nc' }, undefined, true), {
      kind: 'counted',
      added: 1,
      removed: 1,
    });
    assert.deepEqual(
      toolLineStat('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'c\nd' }] }, undefined, true),
      { kind: 'counted', added: 2, removed: 1 },
    );
    assert.deepEqual(toolLineStat('Write', { content: 'one\ntwo\n' }, { type: 'create' }, true), { kind: 'counted', added: 2, removed: 0 });
    assert.deepEqual(toolLineStat('Write', { content: 'one\ntwo' }, { type: 'update' }, true), { kind: 'skipped', reason: 'write_update' });
    // Without the runtime's kind a Write may have created or replaced the file: never guessed.
    assert.deepEqual(toolLineStat('Write', { content: 'one\ntwo' }, {}, true), { kind: 'uncounted', reason: 'unknown_write_kind' });
    assert.deepEqual(toolLineStat('Write', { content: 'one\ntwo' }, undefined, true), { kind: 'uncounted', reason: 'unknown_write_kind' });
    // A later edit touching text an earlier one produced would be double counted.
    assert.deepEqual(
      toolLineStat('MultiEdit', { edits: [{ old_string: 'a', new_string: 'a\nb' }, { old_string: 'b', new_string: 'c' }] }, undefined, true),
      { kind: 'uncounted', reason: 'overlapping_edits' },
    );
    assert.deepEqual(toolLineStat('Edit', { old_string: 'a', new_string: 'b' }, undefined, false), { kind: 'skipped', reason: 'failed' });
    assert.deepEqual(toolLineStat('NotebookEdit', { notebook_path: '/n.ipynb' }, undefined, true), { kind: 'uncounted', reason: 'notebook_edit' });
    assert.equal(toolLineStat('Bash', { command: 'ls' }, undefined, true), undefined);
  });
});

describe('Claude adapter — request-ledger block order', () => {
  const at = '2026-12-16T00:00:00.000Z';
  const user = (): HistoryMessage => ({
    type: 'user',
    uuid: 'u1',
    parent_tool_use_id: null,
    message: { role: 'user', content: 'go' },
  });
  const assistant = (uuid: string, content: unknown[]): HistoryMessage => ({
    type: 'assistant',
    uuid,
    parent_tool_use_id: null,
    message: { id: 'msg_1', content },
  });
  const ledger = (content: unknown[]) => ({ type: 'api-request-blob', message: { role: 'assistant', id: 'msg_1', content } });

  it('resolves a message split across records from its request ledger', () => {
    const messages = [
      user(),
      assistant('a1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x' } }]),
      assistant('a2', [{ type: 'text', text: 'after' }]),
    ];
    const ledgers = blobLedgers([
      ledger([
        { type: 'text', text: 'after' },
        { type: 'tool_use', id: 't1', name: 'Read', input: {} },
      ]),
    ]);
    const { turns } = buildHistory(messages, at, ledgers);
    const tool = turns[0]!.items.find((item) => item.id === 't1');
    const textItem = turns[0]!.items.find((item) => item.type === 'message');
    assert.ok(tool && textItem);
    assert.equal(textItem.ext?.['afield/native_message_id'], 'msg_1');
    assert.equal(textItem.ext?.['afield/content_block_index'], 0);
    assert.equal(textItem.ext?.['afield/content_block_index_source'], 'message');
    assert.equal(tool.ext?.['afield/native_message_id'], 'msg_1');
    assert.equal(tool.ext?.['afield/content_block_index'], 1);
    assert.equal(tool.ext?.['afield/content_block_index_source'], 'message');
  });

  it('resolves thinking blocks by text hash', () => {
    const messages = [
      user(),
      assistant('a1', [{ type: 'thinking', thinking: 'plan it' }]),
      assistant('a2', [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
    ];
    const ledgers = blobLedgers([
      ledger([
        { type: 'thinking', thinking: 'plan it', signature: 'sig-1' },
        { type: 'tool_use', id: 't1', name: 'Read', input: {} },
      ]),
    ]);
    const { turns } = buildHistory(messages, at, ledgers);
    const thinking = turns[0]!.items.find((item) => item.type === 'thinking');
    const tool = turns[0]!.items.find((item) => item.id === 't1');
    assert.ok(thinking && tool);
    assert.equal(thinking.ext?.['afield/content_block_index'], 0);
    assert.equal(tool.ext?.['afield/content_block_index'], 1);
  });

  it('declares nothing when the ledger does not cover every block the message declares', () => {
    const messages = [
      user(),
      assistant('a1', [{ type: 'text', text: 'after' }]),
      assistant('a2', [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
    ];
    const ledgers = blobLedgers([ledger([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }])]);
    const { turns } = buildHistory(messages, at, ledgers);
    for (const item of turns[0]!.items.filter((entry) => entry.type !== 'user')) {
      assert.equal(item.ext?.['afield/native_message_id'], 'msg_1');
      assert.equal(item.ext?.['afield/content_block_index'], undefined);
      assert.equal(item.ext?.['afield/content_block_index_source'], undefined);
    }
  });

  it('declares nothing when two ledgers disagree or a tool id is unanchored', () => {
    const messages = [
      user(),
      assistant('a1', [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
      assistant('a2', [{ type: 'text', text: 'after' }]),
    ];
    const conflicting = blobLedgers([
      ledger([{ type: 'text', text: 'after' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
      ledger([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }, { type: 'text', text: 'after' }]),
    ]);
    const first = buildHistory(messages, at, conflicting);
    for (const item of first.turns[0]!.items.filter((entry) => entry.type !== 'user')) {
      assert.equal(item.ext?.['afield/content_block_index'], undefined);
    }
    // A foreign tool id in the ledger means the caller's view is incomplete.
    const unanchored = blobLedgers([
      ledger([
        { type: 'text', text: 'after' },
        { type: 'tool_use', id: 't1', name: 'Read', input: {} },
        { type: 'tool_use', id: 't-other', name: 'Read', input: {} },
      ]),
    ]);
    const second = buildHistory(messages, at, unanchored);
    for (const item of second.turns[0]!.items.filter((entry) => entry.type !== 'user')) {
      assert.equal(item.ext?.['afield/content_block_index'], undefined);
    }
  });

  it('never anchors a ledger on whitespace-only thinking', () => {
    const messages = [
      user(),
      assistant('a1', [{ type: 'thinking', thinking: ' ' }]),
      assistant('a2', [{ type: 'text', text: 'after' }]),
    ];
    const ledgers = blobLedgers([ledger([{ type: 'thinking', thinking: ' ' }])]);
    const { turns } = buildHistory(messages, at, ledgers);
    const textItem = turns[0]!.items.find((item) => item.type === 'message');
    assert.ok(textItem);
    assert.equal(textItem.ext?.['afield/content_block_index'], undefined);
    assert.equal(textItem.ext?.['afield/content_block_index_source'], undefined);
  });
});
