import assert from "node:assert/strict";
import test from "node:test";

import { applyWatchEvent, type ClientSessionView } from "@anywhere-labs/aap";

import { CodexAdapter } from "../src/adapter.js";
import { FakeRpc } from "./fake-rpc.js";

test("Codex adapter batches high-frequency commandExecution outputDelta chunks and flushes before interactions and completion", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol", name: "GPT-6.1" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "thr_1" } });
  fake.willRespond("turn/start", { turn: { id: "turn_1" } });

  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/tmp/codex-throttle" });
  try {
    const { session } = await adapter.createSession({ cwd: "/tmp/codex-throttle" }, {});

    let itemUpsertEvents = 0;
    let sawOutputBeforeInteraction = false;
    let view: ClientSessionView | undefined;
    const watchAc = new AbortController();

    const watchDone = (async () => {
      for await (const ev of adapter.watchSession({ session_id: session.id }, { signal: watchAc.signal })) {
        view = applyWatchEvent(view, ev);
        if (ev.type === "item_upsert") itemUpsertEvents += 1;
        if (ev.type === "interactions_upsert" && ev.interactions.length > 0 && !sawOutputBeforeInteraction) {
          const tool = view?.turns[0]?.items.find((i) => i.id === "cmd_1");
          sawOutputBeforeInteraction = Boolean(
            tool && tool.type === "tool" && typeof tool.output === "string" && tool.output.includes("chunk-199\n"),
          );
          await adapter.interact(
            { session_id: session.id, interaction_id: ev.interactions[0]!.id, action_id: "allow" },
            {},
          );
        }
        if (view?.turns[0]?.status === "completed" && view.session.status === "idle") {
          watchAc.abort();
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 10));
    await adapter.send(
      { session_id: session.id, client_msg_id: "cm_1", parts: [{ type: "text", text: "build" }] },
      {},
    );

    fake.push("item/started", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "cmd_1", type: "commandExecution", command: "npm test", cwd: "/tmp/codex-throttle" },
    });

    // Flood 200 command output chunks + 200 message deltas synchronously
    for (let i = 0; i < 200; i++) {
      fake.push("item/commandExecution/outputDelta", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "cmd_1",
        delta: `chunk-${i}\n`,
      });
    }
    for (let i = 0; i < 200; i++) {
      fake.push("item/agentMessage/delta", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "msg_1",
        delta: `w${i} `,
      });
    }

    // Trigger blocking approval immediately BEFORE 40ms flush window elapses
    const approvalResult = await fake.serverRequest("item/commandExecution/requestApproval", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "cmd_2",
      command: "rm -rf dist",
    });
    assert.deepEqual(approvalResult, { decision: "accept" });

    fake.push("item/completed", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: {
        id: "cmd_1",
        type: "commandExecution",
        command: "npm test",
        cwd: "/tmp/codex-throttle",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "AGGREGATED_FINAL",
      },
    });
    fake.push("turn/completed", {
      threadId: "thr_1",
      turn: { id: "turn_1", status: "completed", items: [] },
    });

    await watchDone;

    assert.equal(sawOutputBeforeInteraction, true);
    assert.ok(itemUpsertEvents < 20, `expected batched item_upsert count < 20, got ${itemUpsertEvents}`);

    const cmd = view!.turns[0]!.items.find((i) => i.id === "cmd_1");
    assert.ok(cmd && cmd.type === "tool" && cmd.status === "completed");
    assert.deepEqual(cmd.output, { output: "AGGREGATED_FINAL", exit_code: 0 });
    const msg = view!.turns[0]!.items.find((i) => i.id === "msg_1");
    assert.ok(msg && msg.type === "message");
    assert.ok(msg.parts[0]?.type === "text" && msg.parts[0].text.includes("w199 "));
  } finally {
    await adapter.close();
  }
});
