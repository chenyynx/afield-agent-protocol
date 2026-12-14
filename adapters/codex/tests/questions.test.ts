import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CodexAdapter } from "../src/adapter.js";
import { FakeRpc } from "./fake-rpc.js";

const session_id = "thread";
const turn = { threadId: session_id, turnId: "turn-1" };
const request = {
  ...turn,
  itemId: "rpc-question",
  questions: [{ id: "lang", header: "Language", question: "Which language?", options: [{ label: "Rust" }] }],
};

async function setup(t: TestContext) {
  const rpc = new FakeRpc();
  rpc.willRespond("initialize", {});
  rpc.willRespond("model/list", { data: [] });
  rpc.willRespond("permissionProfile/list", { data: [] });
  rpc.willRespond("thread/start", { thread: { id: session_id } });
  rpc.willRespond("turn/start", { turn: { id: turn.turnId } });
  const adapter = await CodexAdapter.connect({ rpc });
  t.after(() => adapter.close());
  await adapter.createSession({ initial_send: { client_msg_id: "first", parts: [{ type: "text", text: "Start" }] } }, {});
  return { rpc, adapter, snapshot: () => adapter.engine.getSnapshot(session_id) };
}

test("blocking and legacy input requests answer the original RPC and resume the running turn", async (t) => {
  const { rpc, adapter, snapshot } = await setup(t);
  for (const flags of [{ isBlocking: true }, {}]) {
    const response = rpc.serverRequest("item/tool/requestUserInput", { ...request, ...flags });
    const form = snapshot().interactions[0]!;
    assert.equal(form.blocking, true);
    assert.equal(snapshot().session.status, "waiting_interaction");
    await adapter.interact({ session_id, interaction_id: form.id, action_id: "submit", input: { lang: "Rust" } }, {});
    assert.deepEqual(await response, { answers: { lang: { answers: ["Rust"] } } });
    assert.equal(snapshot().session.status, "running");
    assert.deepEqual(snapshot().interactions, []);
  }
  assert.equal(rpc.calls.filter((c) => c.method.startsWith("turn/")).length, 1);
});

test("isBlocking=false keeps the turn running and resolves via RPC without a new user message", async (t) => {
  const { rpc, adapter, snapshot } = await setup(t);
  const response = rpc.serverRequest("item/tool/requestUserInput", { ...request, isBlocking: false, autoResolutionMs: null });
  const form = snapshot().interactions[0]!;
  assert.equal(form.blocking, false);
  assert.equal(snapshot().session.status, "running");
  assert.equal(snapshot().session.pending_interaction_count, 0);
  await adapter.interact({ session_id, interaction_id: form.id, action_id: "submit", input: { lang: "Rust" } }, {});
  assert.deepEqual(await response, { answers: { lang: { answers: ["Rust"] } } });
  assert.equal(rpc.calls.filter((c) => c.method.startsWith("turn/")).length, 1);
});

test("a non-blocking request can still be answered via its original RPC after the turn ends", async (t) => {
  const { rpc, adapter, snapshot } = await setup(t);
  const response = rpc.serverRequest("item/tool/requestUserInput", { ...request, isBlocking: false });
  const id = snapshot().interactions[0]!.id;
  rpc.push("turn/completed", { ...turn, turn: { id: turn.turnId, status: "completed" } });
  assert.equal(snapshot().session.status, "idle");
  assert.deepEqual(snapshot().interactions.map((q) => q.id), [id]);
  await adapter.interact({ session_id, interaction_id: id, action_id: "submit", input: { lang: "Rust" } }, {});
  assert.deepEqual(await response, { answers: { lang: { answers: ["Rust"] } } });
  assert.deepEqual(snapshot().interactions, []);
  assert.equal(rpc.calls.filter((c) => c.method.startsWith("turn/")).length, 1);
});

test("closing the thread retires outstanding non-blocking RPCs", async (t) => {
  const { rpc, snapshot } = await setup(t);
  const response = rpc.serverRequest("item/tool/requestUserInput", { ...request, isBlocking: false });
  rpc.push("turn/completed", { ...turn, turn: { id: turn.turnId, status: "completed" } });
  rpc.push("thread/closed", { threadId: session_id });
  assert.deepEqual(snapshot().interactions, []);
  assert.deepEqual(await response, { answers: {} });
});

test("serverRequest/resolved removes only the matching RPC prompt", async (t) => {
  const { rpc, snapshot } = await setup(t);
  const response = rpc.serverRequest("item/tool/requestUserInput", { ...request, isBlocking: false });
  const approval = rpc.serverRequest("item/fileChange/requestApproval", { ...turn, itemId: "edit" });
  rpc.push("serverRequest/resolved", { threadId: "another", requestId: 1 });
  assert.equal(snapshot().interactions.length, 2);
  rpc.push("serverRequest/resolved", { threadId: session_id, requestId: 1 });
  assert.deepEqual(snapshot().interactions.map((i) => i.item_id), ["edit"]);
  assert.equal(snapshot().session.status, "waiting_interaction");
  rpc.push("turn/completed", { ...turn, turn: { id: turn.turnId, status: "completed" } });
  await Promise.all([response, approval]);
});

const message = {
  type: "agentMessage", id: "call_1", delivery: "async", text: "Which DB?\n- PostgreSQL\n- MySQL\n\nName?",
  questions: [{ title: "Which DB?", options: ["PostgreSQL", "MySQL"] }, { title: "Name?", options: null }],
};
const questionIds = [0, 1].map((index) => JSON.stringify(["request_user_input_async", message.id, index]));
const input = { [questionIds[0]!]: "SQLite", [questionIds[1]!]: "试验库" };
const envelope = "<send_user_message_question_reply>\n" + JSON.stringify([
  { questionItemId: questionIds[0], question: "Which DB?", answer: "SQLite" },
  { questionItemId: questionIds[1], question: "Name?", answer: "试验库" },
]) + "\n</send_user_message_question_reply>\n";
const reply = { type: "userMessage", id: "reply", content: [{ type: "text", text: envelope }] };

test("async questions stay answerable while Codex runs, and concurrent replies steer exactly once", async (t) => {
  const { rpc, adapter, snapshot } = await setup(t);
  rpc.push("item/started", { ...turn, item: message });
  assert.equal(snapshot().interactions.length, 1);
  rpc.push("item/completed", { ...turn, item: message });
  rpc.push("item/completed", { ...turn, item: message });
  assert.equal(snapshot().interactions.length, 1);
  const form = snapshot().interactions[0]!;
  assert.equal(form.blocking, false);
  assert.equal(form.item_id, message.id);
  assert.equal(snapshot().session.status, "running");
  assert.equal(snapshot().session.pending_interaction_count, 0);
  const action = form.actions[0]!;
  assert.ok(action.kind === "form");
  assert.deepEqual(action.fields.map((f) => f.id), questionIds);
  assert.deepEqual(action.fields[0]?.input, {
    type: "single_select", allow_custom: true,
    options: [{ label: "PostgreSQL", value: "PostgreSQL" }, { label: "MySQL", value: "MySQL" }],
  });
  assert.deepEqual(action.fields[1]?.input, { type: "text" });
  const submit = { session_id, interaction_id: form.id, action_id: "submit", input };
  await assert.rejects(adapter.interact({ ...submit, input: {} }, {}), { code: "invalid_argument" });
  rpc.willRespond("turn/steer", {});
  const results = await Promise.allSettled([adapter.interact(submit, {}), adapter.interact(submit, {})]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.some((r) => r.status === "rejected" && r.reason.code === "interaction_closed"));
  const sent = rpc.calls.filter((c) => c.method === "turn/steer");
  assert.equal(sent.length, 1);
  const { clientUserMessageId, ...params } = sent[0]!.params as { clientUserMessageId: string };
  assert.match(clientUserMessageId, /^codex_async_input_[0-9a-f]{32}$/);
  assert.deepEqual(params, {
    threadId: session_id, expectedTurnId: turn.turnId,
    input: [{ type: "text", text: envelope, text_elements: [] }],
  });
  rpc.push("item/completed", { ...turn, item: reply });
  rpc.push("item/completed", { ...turn, item: message });
  assert.equal(snapshot().interactions.length, 0);
  assert.equal(snapshot().turns[0]?.items.filter((i) => i.type === "user").length, 2);
  assert.doesNotMatch(JSON.stringify(snapshot().turns), /send_user_message_question_reply/);
  assert.match(JSON.stringify(snapshot().turns), /试验库/);
  await assert.rejects(adapter.interact(submit, {}), { code: "interaction_closed" });
});

test("a question in the final turn payload stays visible across partial history refreshes", async (t) => {
  const { rpc, adapter, snapshot } = await setup(t);
  rpc.push("turn/completed", { ...turn, turn: { id: turn.turnId, status: "completed", items: [message] } });
  assert.deepEqual(snapshot().interactions.map((q) => q.item_id), [message.id]);
  for (const itemsView of ["notLoaded", "summary"]) {
    const turns = [{ id: turn.turnId, status: "completed", itemsView, items: [] }];
    rpc.willRespond("thread/read", { thread: { id: session_id, turns } });
    await adapter.runSessionAction({ session_id, action_id: "reload" }, {});
    assert.deepEqual(snapshot().interactions.map((q) => q.item_id), [message.id]);
  }
});

test("an async question outlives its turn, a failed send can be retried and a late answer starts a new turn", async (t) => {
  const { rpc, adapter, snapshot } = await setup(t);
  rpc.push("item/completed", { ...turn, item: { ...message, text: "" } });
  rpc.push("turn/completed", { ...turn, turn: { id: turn.turnId, status: "completed" } });
  assert.equal(snapshot().session.status, "idle");
  assert.equal(snapshot().interactions.length, 1);
  const submit = { session_id, interaction_id: snapshot().interactions[0]!.id, action_id: "submit", input };
  rpc.willReject("turn/start", "Agent busy");
  await assert.rejects(adapter.interact(submit, {}), /Agent busy/);
  assert.equal(snapshot().interactions[0]?.id, submit.interaction_id);
  rpc.willRespond("turn/start", { turn: { id: "turn-2" } });
  await adapter.interact(submit, {});
  const starts = rpc.calls.filter((c) => c.method === "turn/start")
    .map((c) => c.params as { input: { text: string }[]; clientUserMessageId: string });
  assert.equal(starts[2]?.input[0]?.text, envelope);
  assert.equal(starts[1]?.clientUserMessageId, starts[2]?.clientUserMessageId);
  assert.equal(snapshot().interactions.length, 0);
  assert.doesNotMatch(JSON.stringify(snapshot().turns), /send_user_message_question_reply/);
});

test("a raw call and its projected message share one form; skipping sends nothing and survives reload", async (t) => {
  const { rpc, adapter, snapshot } = await setup(t);
  const item = { type: "function_call", name: "request_user_input_async", call_id: message.id, arguments: JSON.stringify({ questions: message.questions }) };
  rpc.push("rawResponseItem/completed", { ...turn, item });
  const id = snapshot().interactions[0]!.id;
  rpc.push("item/completed", { ...turn, item: message });
  assert.deepEqual(snapshot().interactions.map((i) => i.id), [id]);
  await adapter.interact({ session_id, interaction_id: id, action_id: "decline" }, {});
  rpc.push("turn/completed", { ...turn, turn: { id: turn.turnId, status: "completed" } });
  rpc.willRespond("thread/read", { thread: { id: session_id, turns: [{ id: turn.turnId, items: [message] }] } });
  await adapter.runSessionAction({ session_id, action_id: "reload" }, {});
  assert.equal(snapshot().interactions.length, 0);
  assert.equal(rpc.calls.filter((c) => c.method.startsWith("turn/")).length, 1);
});

test("history restores only unanswered calls, recognizes later replies and respects host receipts", async (t) => {
  const rpc = new FakeRpc();
  rpc.willRespond("initialize", {});
  rpc.willRespond("model/list", { data: [] });
  rpc.willRespond("permissionProfile/list", { data: [] });
  rpc.willRespond("thread/list", { data: [] });
  const pending = { ...message, id: "open" };
  const skipped = { ...message, id: "skipped" };
  const turns = [
    { id: "first", items: [message, pending, skipped] },
    { id: "second", items: [reply] },
  ];
  const history = { thread: { id: session_id, cwd: "/fake", turns } };
  rpc.willRespond("thread/read", history);
  const adapter = await CodexAdapter.connect({ rpc });
  t.after(() => adapter.close());
  const snap = await adapter.getSnapshot({ session_id, max_turns: 1 }, {});
  assert.deepEqual(snap.interactions.map((i) => i.item_id), ["open", "skipped"]);
  assert.equal(snap.turns.length, 1);
  assert.match(JSON.stringify(snap.turns), /试验库/);
  assert.doesNotMatch(JSON.stringify(snap.turns), /send_user_message_question_reply/);
  const receipt = snap.interactions[1]!.id;
  const restarted = await CodexAdapter.connect({
    rpc, hasInteractionReceipt: (sid, id) => sid === session_id && id === receipt,
  });
  t.after(() => restarted.close());
  rpc.willRespond("thread/list", { data: [{ id: session_id }] });
  rpc.willRespond("thread/read", history);
  const open = await restarted.getSnapshot({ session_id }, {});
  assert.deepEqual(open.interactions.map((i) => i.id), [snap.interactions[0]!.id]);
  assert.equal(rpc.calls.some((c) => c.method === "thread/resume"), false);
  const answer = { ...reply, content: [{ type: "text", text: envelope.replaceAll("call_1", "open") }] };
  rpc.willRespond("thread/read", { thread: { id: session_id, turns: [...turns, { id: "third", items: [answer] }] } });
  await restarted.runSessionAction({ session_id, action_id: "reload" }, {});
  assert.deepEqual(restarted.engine.getInteractions(session_id), []);
});

test("plain async messages, malformed questions and quoted envelopes stay ordinary text", async (t) => {
  const { rpc, snapshot } = await setup(t);
  rpc.push("item/completed", { ...turn, item: { ...message, questions: null, text: "Update" } });
  rpc.push("item/completed", { ...turn, item: { ...message, id: "malformed", questions: [{ title: "Q", options: [null] }] } });
  rpc.push("rawResponseItem/completed", { ...turn, item: { type: "function_call", name: "request_user_input_async", call_id: "bad", arguments: "{" } });
  assert.deepEqual(snapshot().interactions, []);
  assert.match(JSON.stringify(snapshot().turns), /Update/);
  rpc.push("item/completed", { ...turn, item: message });
  rpc.push("item/completed", { ...turn, item: { ...reply, content: [{ type: "text", text: "Example: " + envelope }] } });
  assert.equal(snapshot().interactions.length, 1);
});
