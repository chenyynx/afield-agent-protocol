import assert from "node:assert/strict";
import test from "node:test";

import {
  AapError,
  AapSessionEngine,
  CoalescingWatchQueue,
  applyAgentsWatchEvent,
  applySessionsWatchEvent,
  applySlotWatchEvent,
  applySlotsWatchEvent,
  applyWatchEvent,
  cap,
  createClientSessionView,
  type AgentDescriptor,
  type Session,
  type SlotSnapshot,
  type SlotSummary,
  type WatchEvent,
} from "../src/index.js";

function sampleSession(id = "s1", agentId = "agent-a", cwd = "/repo"): Session {
  const now = "2026-12-01T10:00:00Z";
  return {
    id,
    agent: { id: agentId, title: `Agent ${agentId}` },
    title: `Session ${id}`,
    cwd,
    status: "idle",
    created_at: now,
    updated_at: now,
    capabilities: {
      send: cap(true, true),
      steer: cap(false),
      queue: cap(true, false),
      interrupt: cap(true, false),
      rename: cap(true, true),
      delete: cap(true, true),
      fork: cap(false),
      rewind: cap(true, true),
      set_selections: cap(true, true),
      run_command: cap(false),
      input_image: cap(false),
      input_audio: cap(false),
      input_file: cap(true, true),
    },
    selections: [],
    commands: [{ id: "help", name: "help", execution: "turn", description: "Help" }],
    actions: [],
  };
}

function sampleAgent(id: string, status: AgentDescriptor["status"] = "ready"): AgentDescriptor {
  return {
    id,
    title: `Agent ${id}`,
    protocol_version: "0.1",
    status,
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      create_session: cap(true, true),
      get_sessions: cap(true, true),
      watch_sessions: cap(true, true),
      inspect_context: cap(true, true),
    },
  };
}

test("watchSession coalesces high-frequency same-entity updates while preserving other entities and terminal states", async () => {
  const engine = new AapSessionEngine({ maxWatchBufferedFrames: 32 });
  engine.registerSession(sampleSession("s1"), { epoch: "ep_1" });
  engine.upsertTurn("s1", {
    id: "t1",
    seq: 1,
    status: "running",
    started_at: "2026-12-01T10:00:01Z",
    items: [],
  });
  engine.upsertItem("s1", "t1", {
    id: "tool_a",
    seq: 0,
    type: "tool",
    title: "Tool A",
    kind: "execute",
    status: "in_progress",
  });
  engine.putInteraction("s1", {
    id: "int_1",
    role: "permission",
    blocking: true,
    title: "Approve Tool A",
    actions: [{ id: "allow", kind: "button", label: "Allow" }],
    created_at: "2026-12-01T10:00:02Z",
  });

  const ac = new AbortController();
  const iter = engine.watchSession("s1", 20, ac.signal)[Symbol.asyncIterator]();
  const init = await iter.next();
  assert.equal(init.done, false);
  assert.equal(init.value.type, "snapshot");
  let view = createClientSessionView(init.value.snapshot);

  // Consumer stalls here while Tool A completes, its approval closes, and Tool B streams 2,500 chunks.
  engine.closeInteraction("s1", "int_1");
  engine.upsertItem("s1", "t1", {
    id: "tool_a",
    seq: 0,
    type: "tool",
    title: "Tool A",
    kind: "execute",
    status: "completed",
    output: "tool-a-done",
  });
  for (let i = 1; i <= 2500; i++) {
    engine.upsertItem("s1", "t1", {
      id: "tool_b",
      seq: 1,
      type: "tool",
      title: "Tool B",
      kind: "execute",
      status: i === 2500 ? "completed" : "in_progress",
      output: `chunk-${i}`,
    });
  }

  // Drain the coalesced frames (should be only a handful, NOT 2500+).
  const drained: WatchEvent[] = [];
  for (let i = 0; i < 4; i++) {
    const ev = await iter.next();
    assert.equal(ev.done, false);
    drained.push(ev.value);
    view = applyWatchEvent(view, ev.value)!;
  }

  // Verify no frame overflowed and every distinct entity kept its final state.
  assert.equal(
    drained.filter((e) => e.type === "item_upsert" && e.item.id === "tool_b").length,
    1,
  );
  assert.deepEqual(view.interactions, []);
  const toolA = view.turns[0]?.items.find((it) => it.id === "tool_a");
  const toolB = view.turns[0]?.items.find((it) => it.id === "tool_b");
  assert.ok(toolA && toolA.type === "tool" && toolA.status === "completed" && toolA.output === "tool-a-done");
  assert.ok(toolB && toolB.type === "tool" && toolB.status === "completed" && toolB.output === "chunk-2500");

  ac.abort();
});

test("watchSession preserves deletion barrier ordering across slot delete and recreate", async () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession("s1"));
  const ac = new AbortController();
  const iter = engine.watchSession("s1", 10, ac.signal)[Symbol.asyncIterator]();
  assert.equal((await iter.next()).done, false);

  const now = "2026-12-01T10:00:01Z";
  engine.upsertTimelineSlot("s1", {
    id: "slot_1",
    kind: "timeline",
    role: "subagent",
    title: "Worker",
    status: "running",
    updated_at: now,
  });
  engine.deleteSlot("s1", "slot_1");
  engine.upsertTimelineSlot("s1", {
    id: "slot_1",
    kind: "timeline",
    role: "subagent",
    title: "Worker",
    status: "completed",
    updated_at: now,
  });

  const e1 = await iter.next();
  const e2 = await iter.next();
  const e3 = await iter.next();
  assert.equal(e1.done, false);
  assert.equal(e2.done, false);
  assert.equal(e3.done, false);
  assert.equal(e1.value.type, "slot_summary_upsert");
  assert.equal(e1.value.slot.status, "running");
  assert.equal(e2.value.type, "slot_deleted");
  assert.equal(e3.value.type, "slot_summary_upsert");
  assert.equal(e3.value.slot.status, "completed");

  ac.abort();
});

test("watchSession frame-limit and byte-limit overflow self-heal via lazy fresh snapshot and resume live deltas", async () => {
  // 1) Frame-limit overflow
  {
    const engine = new AapSessionEngine({ maxWatchBufferedFrames: 6 });
    engine.registerSession(sampleSession("s_frames"), { epoch: "ep_f" });
    engine.upsertTurn("s_frames", {
      id: "t1",
      seq: 1,
      status: "running",
      started_at: "2026-12-01T10:00:01Z",
      items: [],
    });
    engine.putInteraction("s_frames", {
      id: "int_f",
      role: "permission",
      blocking: true,
      title: "Approve",
      actions: [{ id: "allow", kind: "button", label: "Allow" }],
      created_at: "2026-12-01T10:00:01Z",
    });

    const ac = new AbortController();
    const iter = engine.watchSession("s_frames", 10, ac.signal, { includeCommands: false })[Symbol.asyncIterator]();
    const init = await iter.next();
    assert.equal(init.done, false);
    assert.equal(init.value.type, "snapshot");
    let view = createClientSessionView(init.value.snapshot);

    // Close interaction and emit 25 distinct items exceeding maxWatchBufferedFrames=6.
    engine.closeInteraction("s_frames", "int_f");
    for (let i = 0; i < 25; i++) {
      engine.upsertItem("s_frames", "t1", {
        id: `item_${i}`,
        seq: i,
        type: "tool",
        title: `Tool ${i}`,
        kind: "execute",
        status: "completed",
      });
    }

    const resync = await iter.next();
    assert.equal(resync.done, false);
    assert.equal(resync.value.type, "snapshot");
    assert.deepEqual(resync.value.snapshot.session.commands, []);
    view = applyWatchEvent(view, resync.value)!;
    assert.deepEqual(view.interactions, []);
    assert.equal(view.turns[0]?.items.length, 25);

    // Subsequent live delta works normally after recovery.
    engine.upsertItem("s_frames", "t1", {
      id: "item_after",
      seq: 25,
      type: "message",
      parts: [{ type: "text", text: "back online" }],
    });
    const live = await iter.next();
    assert.equal(live.done, false);
    assert.equal(live.value.type, "item_upsert");
    assert.equal(live.value.item.id, "item_after");

    ac.abort();
  }

  // 2) Byte-limit overflow
  {
    const engine = new AapSessionEngine({ maxWatchBufferedFrames: 100, maxWatchBufferedBytes: 2048 });
    engine.registerSession(sampleSession("s_bytes"), { epoch: "ep_b" });
    engine.upsertTurn("s_bytes", {
      id: "t1",
      seq: 1,
      status: "running",
      started_at: "2026-12-01T10:00:01Z",
      items: [],
    });

    const ac = new AbortController();
    const iter = engine.watchSession("s_bytes", 10, ac.signal)[Symbol.asyncIterator]();
    assert.equal((await iter.next()).done, false);

    // Push large distinct items exceeding 2048 bytes while consumer is stalled.
    for (let i = 0; i < 5; i++) {
      engine.upsertItem("s_bytes", "t1", {
        id: `big_${i}`,
        seq: i,
        type: "message",
        parts: [{ type: "text", text: "x".repeat(800) }],
      });
    }

    const resync = await iter.next();
    assert.equal(resync.done, false);
    assert.equal(resync.value.type, "snapshot");
    assert.equal(resync.value.snapshot.turns[0]?.items.length, 5);

    ac.abort();
  }
});

test("watchSession delivers terminal session_deleted cleanly even if overflow resync was pending", async () => {
  const engine = new AapSessionEngine({ maxWatchBufferedFrames: 3 });
  engine.registerSession(sampleSession("s_del"));
  engine.upsertTurn("s_del", {
    id: "t1",
    seq: 1,
    status: "running",
    started_at: "2026-12-01T10:00:01Z",
    items: [],
  });

  const ac = new AbortController();
  const iter = engine.watchSession("s_del", 10, ac.signal)[Symbol.asyncIterator]();
  assert.equal((await iter.next()).done, false);

  for (let i = 0; i < 10; i++) {
    engine.upsertItem("s_del", "t1", {
      id: `item_${i}`,
      seq: i,
      type: "message",
      parts: [{ type: "text", text: `m${i}` }],
    });
  }
  engine.deleteSession("s_del");

  const terminal = await iter.next();
  assert.equal(terminal.done, false);
  assert.deepEqual(terminal.value, { type: "session_deleted", session_id: "s_del" });
  const end = await iter.next();
  assert.equal(end.done, true);
});

test("watchSlot coalesces noisy log snapshots, self-heals timeline slot overflow, and preserves slot_deleted", async () => {
  const engine = new AapSessionEngine({ maxWatchBufferedFrames: 4 });
  engine.registerSession(sampleSession("s_slot"));
  const now = "2026-12-01T10:00:01Z";

  // 1) Log slot: 500 rapid updates while stalled collapse into 1 latest slot_snapshot
  engine.upsertLogSlot(
    "s_slot",
    { id: "log_1", kind: "log", role: "terminal", title: "Build", status: "running", updated_at: now },
    "line 0",
  );
  const logAc = new AbortController();
  const logIter = engine.watchSlot("s_slot", "log_1", 10, logAc.signal)[Symbol.asyncIterator]();
  const logInit = await logIter.next();
  assert.equal(logInit.done, false);
  assert.equal(logInit.value.type, "slot_snapshot");

  for (let i = 1; i <= 500; i++) {
    engine.upsertLogSlot(
      "s_slot",
      { id: "log_1", kind: "log", role: "terminal", title: "Build", status: i === 500 ? "completed" : "running", updated_at: now },
      `line ${i}`,
    );
  }
  const logLatest = await logIter.next();
  assert.equal(logLatest.done, false);
  assert.equal(logLatest.value.type, "slot_snapshot");
  assert.equal(logLatest.value.snapshot.kind, "log");
  if (logLatest.value.snapshot.kind === "log") {
    assert.equal(logLatest.value.snapshot.text, "line 500");
    assert.equal(logLatest.value.snapshot.slot.status, "completed");
  }
  logAc.abort();

  // 2) Timeline slot: overflow self-heals to fresh slot_snapshot
  engine.upsertTimelineSlot("s_slot", {
    id: "sub_1",
    kind: "timeline",
    role: "subagent",
    title: "Worker",
    status: "running",
    updated_at: now,
  });
  engine.upsertTurn(
    "s_slot",
    { id: "st1", seq: 1, status: "running", started_at: now, items: [] },
    { slotId: "sub_1" },
  );

  const subAc = new AbortController();
  const subIter = engine.watchSlot("s_slot", "sub_1", 10, subAc.signal)[Symbol.asyncIterator]();
  const subInit = await subIter.next();
  assert.equal(subInit.done, false);
  let slotView: SlotSnapshot | undefined = applySlotWatchEvent(undefined, subInit.value);

  for (let i = 0; i < 20; i++) {
    engine.upsertItem(
      "s_slot",
      "st1",
      { id: `sub_item_${i}`, seq: i, type: "message", parts: [{ type: "text", text: `s${i}` }] },
      { slotId: "sub_1" },
    );
  }
  const subResync = await subIter.next();
  assert.equal(subResync.done, false);
  assert.equal(subResync.value.type, "slot_snapshot");
  slotView = applySlotWatchEvent(slotView, subResync.value);
  assert.ok(slotView && slotView.kind === "timeline" && slotView.turns[0]?.items.length === 20);

  // 3) Overflow + deleteSlot delivers terminal slot_deleted cleanly
  for (let i = 20; i < 40; i++) {
    engine.upsertItem(
      "s_slot",
      "st1",
      { id: `sub_item_${i}`, seq: i, type: "message", parts: [{ type: "text", text: `s${i}` }] },
      { slotId: "sub_1" },
    );
  }
  engine.deleteSlot("s_slot", "sub_1");
  const subDeleted = await subIter.next();
  assert.equal(subDeleted.done, false);
  assert.deepEqual(subDeleted.value, { type: "slot_deleted", slot_id: "sub_1" });
  assert.equal((await subIter.next()).done, true);
  subAc.abort();
});

test("watchSlots, watchSessions, and watchAgents coalesce per entity and degrade to snapshots on overflow", async () => {
  const engine = new AapSessionEngine({ maxWatchBufferedFrames: 3 });
  engine.registerSession(sampleSession("s0", "agent-a", "/repo"));
  const now = "2026-12-01T10:00:01Z";

  // 1) watchSlots
  const slotsAc = new AbortController();
  const slotsIter = engine.watchSlots("s0", ["log"], slotsAc.signal)[Symbol.asyncIterator]();
  const slotsInit = await slotsIter.next();
  assert.equal(slotsInit.done, false);
  let slotsState: SlotSummary[] = applySlotsWatchEvent([], slotsInit.value);
  for (let i = 0; i < 10; i++) {
    engine.upsertLogSlot(
      "s0",
      { id: `log_${i}`, kind: "log", role: "terminal", title: `Log ${i}`, status: "completed", updated_at: now },
      `out ${i}`,
    );
  }
  const slotsResync = await slotsIter.next();
  assert.equal(slotsResync.done, false);
  assert.equal(slotsResync.value.type, "slots_snapshot");
  slotsState = applySlotsWatchEvent(slotsState, slotsResync.value);
  assert.equal(slotsState.length, 10);
  slotsAc.abort();

  // 2) watchSessions (respects filter + summaryOnly on snapshot resync)
  const sessionsAc = new AbortController();
  const sessionsIter = engine
    .watchSessions({ agent: "agent-a", summaryOnly: true }, sessionsAc.signal)
    [Symbol.asyncIterator]();
  const sessionsInit = await sessionsIter.next();
  assert.equal(sessionsInit.done, false);
  let sessionsState: Session[] = applySessionsWatchEvent([], sessionsInit.value);
  for (let i = 1; i <= 10; i++) {
    engine.registerSession(sampleSession(`sa_${i}`, "agent-a", "/repo"));
    engine.registerSession(sampleSession(`sb_${i}`, "agent-b", "/repo"));
  }
  const sessionsResync = await sessionsIter.next();
  assert.equal(sessionsResync.done, false);
  assert.equal(sessionsResync.value.type, "sessions_snapshot");
  sessionsState = applySessionsWatchEvent(sessionsState, sessionsResync.value);
  assert.equal(sessionsState.length, 11);
  assert.ok(sessionsState.every((s) => s.agent.id === "agent-a" && s.commands.length === 0));
  sessionsAc.abort();

  // 3) watchAgents
  const agentsAc = new AbortController();
  const agentsIter = engine.watchAgents(agentsAc.signal)[Symbol.asyncIterator]();
  const agentsInit = await agentsIter.next();
  assert.equal(agentsInit.done, false);
  let agentsState: AgentDescriptor[] = applyAgentsWatchEvent([], agentsInit.value);

  // Same agent repeated 50 times coalesces without overflow
  for (let i = 0; i < 50; i++) {
    engine.upsertAgent({ ...sampleAgent("a_same"), title: `Rev ${i}` });
  }
  const singleAgentEv = await agentsIter.next();
  assert.equal(singleAgentEv.done, false);
  assert.equal(singleAgentEv.value.type, "agent_upsert");
  assert.equal(singleAgentEv.value.agent.title, "Rev 49");

  // 10 distinct agents exceed maxWatchBufferedFrames=3 -> degrades to agents_snapshot
  for (let i = 0; i < 10; i++) {
    engine.upsertAgent(sampleAgent(`a_${i}`));
  }
  const agentsResync = await agentsIter.next();
  assert.equal(agentsResync.done, false);
  assert.equal(agentsResync.value.type, "agents_snapshot");
  agentsState = applyAgentsWatchEvent(agentsState, agentsResync.value);
  assert.equal(agentsState.length, 11);
  agentsAc.abort();
});

test("CoalescingWatchQueue handles async buildSnapshot and fails cleanly with slow_consumer when no builder exists", async () => {
  // Async buildSnapshot
  let buildCalls = 0;
  let releaseBuild!: (ev: { type: "agents_snapshot"; agents: AgentDescriptor[] }) => void;
  const q = new CoalescingWatchQueue<
    { type: "agents_snapshot"; agents: AgentDescriptor[] } | { type: "agent_upsert"; agent: AgentDescriptor }
  >({
    maxBufferedFrames: 2,
    buildSnapshot: () => {
      buildCalls += 1;
      return new Promise((resolve) => {
        releaseBuild = resolve;
      });
    },
  });
  const iter = q[Symbol.asyncIterator]();
  q.push({ type: "agent_upsert", agent: sampleAgent("a1") });
  q.push({ type: "agent_upsert", agent: sampleAgent("a2") });
  q.push({ type: "agent_upsert", agent: sampleAgent("a3") }); // triggers overflow -> resyncPending
  assert.equal(q.isResyncPending, true);

  const nextP = iter.next();
  assert.equal(buildCalls, 1);
  // Concurrent push arriving while async buildSnapshot is in flight buffers cleanly after the snapshot.
  q.push({ type: "agent_upsert", agent: sampleAgent("a4") });
  releaseBuild({ type: "agents_snapshot", agents: [sampleAgent("a1"), sampleAgent("a2"), sampleAgent("a3")] });

  const snapEv = await nextP;
  assert.equal(snapEv.done, false);
  assert.equal(snapEv.value.type, "agents_snapshot");
  const followUp = await iter.next();
  assert.equal(followUp.done, false);
  assert.equal(followUp.value.type, "agent_upsert");
  assert.equal(followUp.value.agent.id, "a4");
  q.close();
  assert.equal((await iter.next()).done, true);

  // Without buildSnapshot, overflow fails with retryable slow_consumer instead of blindly dropping frames.
  const noBuilder = new CoalescingWatchQueue<{ type: "agent_upsert"; agent: AgentDescriptor }>({
    maxBufferedFrames: 2,
  });
  const nbIter = noBuilder[Symbol.asyncIterator]();
  noBuilder.push({ type: "agent_upsert", agent: sampleAgent("x1") });
  noBuilder.push({ type: "agent_upsert", agent: sampleAgent("x2") });
  noBuilder.push({ type: "agent_upsert", agent: sampleAgent("x3") });
  await assert.rejects(
    nbIter.next(),
    (err: unknown) => err instanceof AapError && err.code === "internal" && err.message === "slow_consumer" && err.retryable,
  );
});
