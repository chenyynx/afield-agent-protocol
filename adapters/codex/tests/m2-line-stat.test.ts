import { test } from "node:test";
import assert from "node:assert/strict";

import { CodexAdapter } from "../src/adapter.js";
import { codexFileChangeLineStat, patchLineCounts } from "../src/line-stat.js";
import { FakeRpc } from "./fake-rpc.js";

test("patchLineCounts skips file headers outside a hunk and counts them as content inside one", () => {
  assert.deepEqual(patchLineCounts("+hello\n"), { added: 1, removed: 0 });
  assert.deepEqual(
    patchLineCounts("@@ -1,2 +1,2 @@\n-old\n-keep\n+new\n+keep\n"),
    { added: 2, removed: 2 },
  );
  // Header prefixes outside a hunk are never body lines.
  assert.deepEqual(
    patchLineCounts("--- a/x.ts\n+++ b/x.ts\nindex 123..456\n@@ -1,1 +1,1 @@\n-x\n+y\n"),
    { added: 1, removed: 1 },
  );
  // Inside a hunk a line starting `---` is a removed SQL comment, not a header.
  assert.deepEqual(
    patchLineCounts("@@ -1,1 +1,1 @@\n--- old comment\n+++new comment\n"),
    { added: 1, removed: 1 },
  );
});

test("codexFileChangeLineStat is tri-state and never guesses", () => {
  assert.equal(codexFileChangeLineStat("in_progress", [{ path: "a", diff: "+x" }]), undefined);
  assert.deepEqual(codexFileChangeLineStat("failed", [{ path: "a", diff: "+x" }]), {
    kind: "skipped",
    reason: "failed",
  });
  assert.deepEqual(
    codexFileChangeLineStat("completed", [
      { path: "a", diff: "@@ -1,1 +1,2 @@\n-x\n+y\n+z\n" },
      { path: "b", diff: "+new file\n" },
    ]),
    { kind: "counted", added: 3, removed: 1 },
  );
  assert.deepEqual(codexFileChangeLineStat("completed", []), { kind: "uncounted", reason: "no_changes" });
  assert.deepEqual(codexFileChangeLineStat("completed", [{ path: "a", diff: "" }]), {
    kind: "uncounted",
    reason: "no_diff",
  });
  assert.deepEqual(codexFileChangeLineStat("completed", [{ path: "a", diff: "no prefix lines" }]), {
    kind: "uncounted",
    reason: "not_a_patch",
  });
  // One countable and one unknown file: the call's total is not complete.
  assert.deepEqual(
    codexFileChangeLineStat("completed", [
      { path: "a", diff: "+x\n" },
      { path: "b", diff: "??" },
    ]),
    { kind: "uncounted", reason: "not_a_patch" },
  );
});

test("live fileChange tool items carry afield/line_stat once settled", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t-ls" } });
  fake.willRespond("turn/start", { turn: { id: "turn-ls" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/w" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/w" }, ctx);
    await adapter.send({ session_id: created.session.id, client_msg_id: "m1", parts: [{ type: "text", text: "edit" }] }, ctx);

    fake.push("item/started", {
      threadId: "t-ls",
      turnId: "turn-ls",
      item: { id: "fc-run", type: "fileChange", status: "inProgress", changes: [{ path: "a.ts", diff: "+x\n" }] },
    });
    fake.push("item/completed", {
      threadId: "t-ls",
      turnId: "turn-ls",
      item: {
        id: "fc-ok",
        type: "fileChange",
        status: "completed",
        changes: [
          { path: "a.ts", diff: "@@ -1,2 +1,2 @@\n-old\n-keep\n+new\n+keep\n" },
          { path: "b.ts", diff: "@@ -0,0 +1,1 @@\n+added\n" },
        ],
      },
    });
    fake.push("item/completed", {
      threadId: "t-ls",
      turnId: "turn-ls",
      item: { id: "fc-fail", type: "fileChange", status: "failed", changes: [{ path: "c.ts", diff: "+no\n" }] },
    });
    const snap = await adapter.getSnapshot({ session_id: created.session.id }, ctx);
    const byID = new Map(
      snap.turns[0]!.items.filter((i) => i.type === "tool").map((i) => [i.id, i]),
    );
    assert.equal(byID.get("fc-run")?.ext?.["afield/line_stat"], undefined);
    assert.deepEqual(byID.get("fc-ok")?.ext?.["afield/line_stat"], { kind: "counted", added: 3, removed: 2 });
    assert.deepEqual(byID.get("fc-fail")?.ext?.["afield/line_stat"], { kind: "skipped", reason: "failed" });
  } finally {
    await adapter.close();
  }
});

test("history fileChange tool items from thread/read carry afield/line_stat", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [{ id: "t-hist-ls", name: "Old" }], hasMore: false });
  fake.willRespond("thread/read", {
    thread: {
      turns: [
        {
          id: "turn-h1",
          status: "completed",
          startedAt: "2026-01-01T10:00:00Z",
          completedAt: "2026-01-01T10:00:05Z",
          items: [
            { id: "u1", type: "userMessage", content: [{ type: "text", text: "edit" }] },
            {
              id: "fc-hist",
              type: "fileChange",
              status: "completed",
              changes: [{ path: "a.ts", diff: "@@ -1,1 +1,2 @@\n-x\n+y\n+z\n" }],
            },
          ],
        },
      ],
    },
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/h" });
  try {
    const ctx = { signal: new AbortController().signal };
    const list = await adapter.getSessions({ cwd: "/h" }, ctx);
    const snap = await adapter.getSnapshot({ session_id: list.sessions[0]!.id }, ctx);
    const tool = snap.turns[0]?.items.find((i) => i.type === "tool");
    assert.equal(tool?.id, "fc-hist");
    assert.deepEqual(tool?.ext?.["afield/line_stat"], { kind: "counted", added: 2, removed: 1 });
  } finally {
    await adapter.close();
  }
});
