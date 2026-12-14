import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import test from "node:test";

import { applyWatchEvent, type ClientSessionView } from "@anywhere-labs/aap";

import { AgyAgentAdapter } from "../src/adapter.js";
import type { AgyCliRunner } from "../src/cli-runner.js";
import { FakeAgy } from "./fake-agy.js";

function makeCli(): AgyCliRunner {
  return {
    listModels: async () => [{ modelId: "gemini-3-pro", displayName: "Gemini 3 Pro (High)" }],
    listAgents: async () => [],
    cleanConversation: async (sessionId) => ({ notice: `removed ${sessionId}` }),
    compactConversationDb: async () => ({ notice: "compacted" }),
    readUsage: async () => ({ status: "ok" }),
  };
}

test("AGY adapter batches high-frequency text, thinking, and in-progress tool updates and flushes on boundaries", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "agy-throttle-"));
  const geminiDir = path.join(root, "gemini");
  const cwd = path.join(root, "cwd");
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const fake = new FakeAgy();
  const adapter = await AgyAgentAdapter.connect({
    geminiDir,
    defaultCwd: cwd,
    cliRunner: makeCli(),
    spawner: fake.spawner,
    initTimeoutMs: 5_000,
  });

  try {
    const peer = fake.primary();
    let releasePrompt!: () => void;
    peer.promptHandler = async (params) => {
      const sid = String(params.sessionId);
      // 1) Burst 200 thought + 200 message chunks
      for (let i = 0; i < 200; i++) {
        peer.update(sid, {
          sessionUpdate: "agent_thought_chunk",
          messageId: "agy_thk",
          content: { type: "text", text: `t${i} ` },
        });
      }
      for (let i = 0; i < 200; i++) {
        peer.update(sid, {
          sessionUpdate: "agent_message_chunk",
          messageId: "agy_msg",
          content: { type: "text", text: `m${i} ` },
        });
      }

      // 2) Immediately raise blocking permission request before 40ms timer fires
      await peer.requestFromAgent("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "t_cmd", title: "Run build" },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      });

      // 3) Tool start + 150 incremental in_progress tool_call_updates + completion
      peer.update(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "t_cmd",
        title: "Run build",
        kind: "execute",
        status: "in_progress",
      });
      for (let i = 0; i < 150; i++) {
        peer.update(sid, {
          sessionUpdate: "tool_call_update",
          toolCallId: "t_cmd",
          status: "in_progress",
          rawOutput: `out-${i}`,
        });
      }
      peer.update(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t_cmd",
        status: "completed",
        rawOutput: "out-final",
      });
      peer.update(sid, {
        sessionUpdate: "agent_message_chunk",
        messageId: "agy_post",
        content: { type: "text", text: "ALL_DONE" },
      });

      await new Promise<void>((r) => {
        releasePrompt = r;
      });
      return { stopReason: "end_turn" };
    };

    const { session } = await adapter.createSession({ cwd, title: "Throttle test" }, {});
    let itemUpsertEvents = 0;
    let sawFlushedBeforeInteraction = false;
    let view: ClientSessionView | undefined;
    const watchAc = new AbortController();

    const watchDone = (async () => {
      for await (const ev of adapter.watchSession({ session_id: session.id }, { signal: watchAc.signal })) {
        view = applyWatchEvent(view, ev);
        if (ev.type === "item_upsert") itemUpsertEvents += 1;
        if (ev.type === "interactions_upsert" && ev.interactions.length > 0 && !sawFlushedBeforeInteraction) {
          const items = view?.turns[0]?.items ?? [];
          const thk = items.find((i) => i.id === "agy_thk");
          const msg = items.find((i) => i.id === "agy_msg");
          sawFlushedBeforeInteraction =
            Boolean(thk && thk.type === "thinking" && thk.text.includes("t199 ")) &&
            Boolean(msg && msg.type === "message" && msg.parts[0]?.type === "text" && msg.parts[0].text.includes("m199 "));
          await adapter.interact(
            { session_id: session.id, interaction_id: ev.interactions[0]!.id, action_id: "allow_once" },
            {},
          );
          await new Promise((r) => setTimeout(r, 15));
          releasePrompt();
        }
        if (view?.turns[0]?.status === "completed" && view.session.status === "idle") {
          watchAc.abort();
        }
      }
    })();

    await new Promise((r) => setTimeout(r, 10));
    await adapter.send(
      { session_id: session.id, client_msg_id: "agy_cm1", parts: [{ type: "text", text: "run" }] },
      {},
    );
    await watchDone;

    assert.equal(sawFlushedBeforeInteraction, true);
    assert.ok(itemUpsertEvents < 30, `expected batched item_upsert count < 30, got ${itemUpsertEvents}`);

    const items = view!.turns[0]!.items;
    const tool = items.find((i) => i.id === "t_cmd");
    assert.ok(tool && tool.type === "tool" && tool.status === "completed" && tool.output === "out-final");
    const post = items.find((i) => i.id === "agy_post");
    assert.ok(post && post.type === "message");
    assert.equal(post.parts[0]?.type === "text" ? post.parts[0].text : "", "ALL_DONE");
  } finally {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  }
});
