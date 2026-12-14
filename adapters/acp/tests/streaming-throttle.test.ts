import assert from "node:assert/strict";
import * as os from "node:os";
import { PassThrough } from "node:stream";
import test from "node:test";

import { applyWatchEvent, type ClientSessionView, type WatchEvent } from "@anywhere-labs/aap";

import { AcpAgentAdapter, AcpJsonRpcConnection } from "../src/index.js";

function createDuplexJsonRpcPair() {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
  const mockAgentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
  return { adapterConn, mockAgentConn };
}

test("ACP adapter batches high-frequency text, thinking, and terminal chunks and flushes synchronously on boundaries", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  let resolvePermission!: () => void;
  let releaseTurn!: () => void;

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock-acp", title: "Mock ACP", version: "1.0.0" },
          capabilities: { session: { prompt: {} } },
          authMethods: [],
        };
      case "session/new":
        return { sessionId: "acp_throttle_1", configOptions: [] };
      case "session/prompt": {
        const sid = String(params.sessionId);
        setImmediate(() => {
          void (async () => {
            // 1) Emit 200 tiny thinking chunks and 200 tiny message chunks in one burst.
            for (let i = 0; i < 200; i++) {
              mockAgentConn.notify("session/update", {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_thought_chunk",
                  messageId: "thk_burst",
                  content: { type: "text", text: `t${i} ` },
                },
              });
            }
            for (let i = 0; i < 200; i++) {
              mockAgentConn.notify("session/update", {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_burst",
                  content: { type: "text", text: `m${i} ` },
                },
              });
            }

            // 2) Immediately raise a blocking permission request BEFORE the 40ms flush window elapses:
            //    pending deltas MUST flush synchronously before interactions_upsert!
            const permPromise = mockAgentConn.request("session/request_permission", {
              sessionId: sid,
              title: "Approve tool?",
              description: "Allow command",
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            });
            resolvePermission?.();
            await permPromise;

            // 3) Start a tool and flood 200 terminal_update stdout chunks in one burst.
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "term_tool_1",
                title: "Build",
                kind: "execute",
                status: "in_progress",
                content: [{ type: "terminal", terminalId: "term_tool_1" }],
              },
            });
            for (let i = 0; i < 200; i++) {
              mockAgentConn.notify("session/update", {
                sessionId: sid,
                update: {
                  sessionUpdate: "terminal_update",
                  terminalId: "term_tool_1",
                  output: { text: `line-${i}\n` },
                },
              });
            }

            // 4) Emit a final post-tool chunk and immediately end the turn before 40ms elapses.
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "msg_final",
                content: { type: "text", text: "DONE_SYNC" },
              },
            });
            await new Promise<void>((r) => {
              releaseTurn = r;
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
              },
            });
          })();
        });
        return { messageId: "u_prompt_1" };
      }
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "acp-throttle" });
  try {
    const { session } = await adapter.createSession({ cwd: os.tmpdir() }, {});

    // Count actual engine.upsertItem broadcasts directly by watching the engine.
    let itemUpsertEvents = 0;
    let sawMessageBeforeInteraction = false;
    let sawInteraction = false;
    let view: ClientSessionView | undefined;
    const watchAc = new AbortController();

    const watchDone = (async () => {
      for await (const ev of adapter.watchSession({ session_id: session.id }, { signal: watchAc.signal })) {
        view = applyWatchEvent(view, ev);
        if (ev.type === "item_upsert") {
          itemUpsertEvents += 1;
        }
        if (ev.type === "interactions_upsert" && ev.interactions.length > 0 && !sawInteraction) {
          sawInteraction = true;
          const items = view?.turns[0]?.items ?? [];
          const msg = items.find((i) => i.id === "msg_burst");
          const thk = items.find((i) => i.id === "thk_burst");
          sawMessageBeforeInteraction =
            Boolean(msg && msg.type === "message" && msg.parts[0]?.type === "text" && msg.parts[0].text.includes("m199 ")) &&
            Boolean(thk && thk.type === "thinking" && thk.text.includes("t199 "));
          await adapter.interact(
            { session_id: session.id, interaction_id: ev.interactions[0]!.id, action_id: "allow" },
            {},
          );
          // Let terminal + final message notifications arrive, then verify getSnapshot flushes synchronously.
          await new Promise((r) => setTimeout(r, 15));
          const midSnap = await adapter.getSnapshot({ session_id: session.id }, {});
          const finalMsg = midSnap.turns[0]?.items.find((i) => i.id === "msg_final");
          assert.ok(finalMsg && finalMsg.type === "message");
          assert.equal(finalMsg.parts[0]?.type === "text" ? finalMsg.parts[0].text : "", "DONE_SYNC");
          releaseTurn();
        }
        if (view?.turns[0]?.status === "completed" && view.session.status === "idle") {
          watchAc.abort();
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 10));
    await adapter.send(
      { session_id: session.id, client_msg_id: "cm_1", parts: [{ type: "text", text: "go" }] },
      {},
    );
    await watchDone;

    assert.equal(sawInteraction, true);
    assert.equal(sawMessageBeforeInteraction, true);
    // 600+ streaming chunks must have been batched into far fewer than 30 item_upsert events.
    assert.ok(itemUpsertEvents < 30, `expected batched item_upsert count < 30, got ${itemUpsertEvents}`);

    const finalTurn = view!.turns[0]!;
    const tool = finalTurn.items.find((i) => i.id === "term_tool_1");
    assert.ok(tool && tool.type === "tool" && typeof tool.output === "string");
    assert.ok(tool.output.includes("line-0\n") && tool.output.includes("line-199\n"));
    const finalMsg = finalTurn.items.find((i) => i.id === "msg_final");
    assert.ok(finalMsg && finalMsg.type === "message");
    assert.equal(finalMsg.parts[0]?.type === "text" ? finalMsg.parts[0].text : "", "DONE_SYNC");
  } finally {
    await adapter.close();
  }
});

test("ACP adapter flushes buffered deltas and clears flush timer cleanly on close()", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  mockAgentConn.onRequest(async (method) => {
    if (method === "initialize") {
      return {
        protocolVersion: 2,
        info: { name: "mock-acp", title: "Mock ACP", version: "1.0.0" },
        capabilities: { session: { prompt: {} } },
        authMethods: [],
      };
    }
    if (method === "session/new") return { sessionId: "acp_close_1", configOptions: [] };
    if (method === "session/prompt") return { messageId: "u1" };
    return {};
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "acp-close" });
  const { session } = await adapter.createSession({ cwd: os.tmpdir() }, {});
  await adapter.send(
    { session_id: session.id, client_msg_id: "cm_close", parts: [{ type: "text", text: "hi" }] },
    {},
  );
  mockAgentConn.notify("session/update", {
    sessionId: session.id,
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "msg_before_close",
      content: { type: "text", text: "buffered_text" },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  await adapter.close();

  const snap = adapter.engine.getSnapshot(session.id);
  const item = snap.turns[0]?.items.find((i) => i.id === "msg_before_close");
  assert.ok(item && item.type === "message");
  assert.equal(item.parts[0]?.type === "text" ? item.parts[0].text : "", "buffered_text");
});
