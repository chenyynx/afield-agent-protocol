import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import type { CallOptions } from "@afield/aap";

import { ClaudeAgentAdapter } from "../src/adapter.js";
import { FakeSdk } from "./fake-sdk.js";

const ctx: CallOptions = { signal: new AbortController().signal };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

interface Fixture {
  root: string;
  cfgDir: string;
  transcriptDir: string;
  fake: FakeSdk;
}

/** A temporary cwd + Claude config root whose `projects/<dir>/` holds the transcripts the adapter scans. */
function setup(): Fixture {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "claude-activity-root-")));
  const cfgDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "claude-activity-cfg-")));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(cfgDir, { recursive: true, force: true });
  });
  const transcriptDir = path.join(cfgDir, "projects", "-tmp-activity");
  mkdirSync(transcriptDir, { recursive: true });
  return { root, cfgDir, transcriptDir, fake: new FakeSdk() };
}

function transcriptPath(fx: Fixture, sessionId: string): string {
  return path.join(fx.transcriptDir, `${sessionId}.jsonl`);
}

/** A stored conversation record; only the fields the adapter reads are present. */
function record(type: "user" | "assistant", uuid: string, timestamp: string, text: string): string {
  return JSON.stringify({
    type,
    uuid,
    timestamp,
    message:
      type === "user"
        ? { role: "user", content: text }
        : { role: "assistant", content: [{ type: "text", text }] },
  });
}

/** The timestamp-less bookkeeping Claude Code appends when a CLI process exits. */
function costState(sessionId: string): string {
  return JSON.stringify({
    type: "cost-state",
    sessionId,
    totalCostUSD: 101.91258,
    totalAPIDuration: 43983647,
    totalLinesAdded: 12,
  });
}

async function connect(fx: Fixture): Promise<ClaudeAgentAdapter> {
  const adapter = await ClaudeAgentAdapter.connect({
    defaultCwd: fx.root,
    claudeConfigDir: fx.cfgDir,
    sdk: fx.fake.sdk,
  });
  cleanups.push(() => adapter.close());
  return adapter;
}

async function forceRefresh(adapter: ClaudeAgentAdapter): Promise<void> {
  await (adapter as unknown as { refreshSessions(force: boolean): Promise<void> }).refreshSessions(true);
}

describe("Claude adapter — session updated_at follows transcript activity, not file mtime", () => {
  it("ignores timestamp-less cost-state rows appended after the last real message", async () => {
    const fx = setup();
    const created = Date.parse("2026-10-14T14:48:36.581Z");
    const lastMessage = "2026-10-15T08:45:36.651Z";
    const bumpedMtime = Date.parse("2026-12-17T01:46:00.000Z");
    // A real CLI exit appends enough cost-state rows to outgrow a 64 KB tail (measured ~90-110 KB on real
    // transcripts); the scan has to widen its window until it reaches the last timestamped record.
    const bookkeeping = Array.from({ length: 1200 }, () => costState("sess-cost"));
    assert.ok(bookkeeping.join("\n").length > 64 * 1024);
    const lines = [
      record("user", "u1", "2026-10-14T14:48:36.581Z", "hi"),
      record("assistant", "a1", lastMessage, "done"),
      ...bookkeeping,
    ];
    writeFileSync(transcriptPath(fx, "sess-cost"), lines.join("\n") + "\n", "utf8");
    fx.fake.addSession({
      id: "sess-cost",
      cwd: fx.root,
      title: "Old conversation",
      firstPrompt: "hi",
      createdAt: created,
      modified: bumpedMtime,
      messages: [],
    });

    const adapter = await connect(fx);
    const listed = (await adapter.getSessions({}, ctx)).sessions.find((s) => s.id === "sess-cost");
    assert.ok(listed);
    // The SDK reports the file's mtime (2026-12-17); the list must show when the conversation was last used.
    assert.equal(listed.updated_at, lastMessage);
    assert.equal(listed.created_at, "2026-10-14T14:48:36.581Z");
  });

  it("falls back to the SDK mtime when the transcript cannot be read", async () => {
    const fx = setup();
    const modified = Date.parse("2026-11-20T12:00:00.000Z");
    fx.fake.addSession({
      id: "sess-no-file",
      cwd: fx.root,
      title: "No transcript",
      firstPrompt: "hi",
      modified,
      messages: [],
    });

    const adapter = await connect(fx);
    const listed = (await adapter.getSessions({}, ctx)).sessions.find((s) => s.id === "sess-no-file");
    assert.ok(listed);
    assert.equal(listed.updated_at, new Date(modified).toISOString());
  });

  it("re-reads the tail when the transcript grows and the reported mtime changes", async () => {
    const fx = setup();
    const created = Date.parse("2026-11-01T10:00:00.000Z");
    const firstModified = Date.parse("2026-11-01T10:05:00.000Z");
    fx.fake.addSession({
      id: "sess-grow",
      cwd: fx.root,
      title: "Growing conversation",
      firstPrompt: "hi",
      createdAt: created,
      modified: firstModified,
      messages: [],
    });
    writeFileSync(
      transcriptPath(fx, "sess-grow"),
      record("user", "u1", "2026-11-01T10:00:00.000Z", "hi") + "\n" + record("assistant", "a1", "2026-11-01T10:05:00.000Z", "first") + "\n",
      "utf8",
    );

    const adapter = await connect(fx);
    let listed = (await adapter.getSessions({}, ctx)).sessions.find((s) => s.id === "sess-grow");
    assert.equal(listed?.updated_at, "2026-11-01T10:05:00.000Z");

    const secondMessage = "2026-12-17T02:00:00.000Z";
    appendFileSync(
      transcriptPath(fx, "sess-grow"),
      record("user", "u2", "2026-12-17T01:59:00.000Z", "again") + "\n" + record("assistant", "a2", secondMessage, "second") + "\n" + costState("sess-grow") + "\n",
      "utf8",
    );
    const session = fx.fake.sessions.get("sess-grow")!;
    session.modified = Date.parse("2026-12-17T02:01:00.000Z");
    await forceRefresh(adapter);

    listed = (await adapter.getSessions({}, ctx)).sessions.find((s) => s.id === "sess-grow");
    assert.equal(listed?.updated_at, secondMessage);
  });

  it("skips torn and non-JSON trailing lines and returns the newest complete timestamp", async () => {
    const fx = setup();
    fx.fake.addSession({
      id: "sess-torn",
      cwd: fx.root,
      title: "Torn tail",
      firstPrompt: "hi",
      createdAt: Date.parse("2026-11-01T10:00:00.000Z"),
      modified: Date.parse("2026-11-01T10:09:00.000Z"),
      messages: [],
    });
    writeFileSync(
      transcriptPath(fx, "sess-torn"),
      [
        record("user", "u1", "2026-11-01T10:00:00.000Z", "hi"),
        record("assistant", "a1", "2026-11-01T10:05:00.000Z", "done"),
        "not json at all",
        '{"type":"assistant","uuid":"a2","timest',
      ].join("\n") + "\n",
      "utf8",
    );

    const adapter = await connect(fx);
    const listed = (await adapter.getSessions({}, ctx)).sessions.find((s) => s.id === "sess-torn");
    assert.equal(listed?.updated_at, "2026-11-01T10:05:00.000Z");
  });
});
