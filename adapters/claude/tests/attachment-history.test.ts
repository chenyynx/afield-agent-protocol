import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import type { ContentPart } from "@afield/aap";

import { buildHistory, partsToClaudeContent, userTextToParts, type HistoryMessage } from "../src/mapper.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("Claude adapter attachment history", () => {
  it("turns a legacy Attached files note into an attachment part and strips the note", () => {
    const parts = userTextToParts(
      "为什么返回后台 列表会话没了？\n\nAttached files:\n"
        + "- Photo-BDAFAFBD.jpg: /home/ubuntu/.agents-anywhere-moonveil/attachments/sess_D2Uh1C354sOMpQ/file_TZCvCqM6-8sRIn9M-Photo-BDAFAFBD.jpg (image/jpeg, 678122 bytes)",
    );
    assert.deepEqual(parts, [
      { type: "text", text: "为什么返回后台 列表会话没了？" },
      {
        type: "attachment",
        path: "/home/ubuntu/.agents-anywhere-moonveil/attachments/sess_D2Uh1C354sOMpQ/file_TZCvCqM6-8sRIn9M-Photo-BDAFAFBD.jpg",
        name: "Photo-BDAFAFBD.jpg",
        media_type: "image/jpeg",
        size_bytes: 678122,
      },
    ]);
  });

  it("turns an attachment-only legacy note into one attachment part", () => {
    const parts = userTextToParts(
      "\n\nAttached files:\n- image.jpg: /tmp/image.jpg (image/jpeg, 12 bytes)",
    );
    assert.deepEqual(parts, [
      { type: "attachment", path: "/tmp/image.jpg", name: "image.jpg", media_type: "image/jpeg", size_bytes: 12 },
    ]);
  });

  it("keeps malformed Attached files text as ordinary text", () => {
    const text = "here are notes\n\nAttached files:\n- not a note line";
    assert.deepEqual(userTextToParts(text), [{ type: "text", text }]);
    assert.deepEqual(userTextToParts("\n\nAttached files:\n"), [{ type: "text", text: "Attached files:" }]);
  });

  it("keeps the image path through the transcript round trip", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "claude-attachment-history-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "shot.png");
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const live: ContentPart[] = [
      { type: "attachment", path: file, name: "shot.png", media_type: "image/png", size_bytes: 4 },
      { type: "text", text: "look at this" },
    ];

    const blocks = await partsToClaudeContent(live);
    assert.equal(blocks.length, 2);
    assert.equal((blocks[0] as { type?: string }).type, "image");
    assert.equal((blocks[1] as { type?: string }).type, "text");
    const text = (blocks[1] as { text?: string }).text ?? "";
    assert.ok(text.includes(`Attached files:\n- shot.png: ${file} (image/png, 4 bytes)`));

    assert.deepEqual(userTextToParts(blocks), [
      { type: "text", text: "look at this" },
      { type: "attachment", path: file, name: "shot.png", media_type: "image/png", size_bytes: 4 },
    ]);
  });

  it("keeps an image-only send as one attachment part after history rebuild", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "claude-attachment-only-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "only.jpeg");
    writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const blocks = await partsToClaudeContent([
      { type: "attachment", path: file, name: "only.jpeg", media_type: "image/jpeg", size_bytes: 4 },
    ]);
    assert.deepEqual(userTextToParts(blocks), [
      { type: "attachment", path: file, name: "only.jpeg", media_type: "image/jpeg", size_bytes: 4 },
    ]);
  });

  it("drops synthetic image-placeholder user records", () => {
    assert.equal(
      userTextToParts("[Image: original 1179x2556, displayed at 923x2000. Multiply coordinates by 1.28 to map to original image.]"),
      null,
    );
    assert.equal(
      userTextToParts([
        {
          type: "text",
          text: "[Image: source: /tmp/claude-1000/x/images/4.png, original 1179x2556, displayed at 923x2000. Multiply coordinates by 1.28 to map to original image.]",
        },
      ]),
      null,
    );
  });

  it("folds a source image placeholder back into its prompt instead of opening a new turn", () => {
    const at = "2026-12-15T00:00:00.000Z";
    const messages: HistoryMessage[] = [
      {
        type: "user",
        uuid: "u1",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "" } },
            { type: "text", text: "图片预览没做吗" },
          ],
        },
      },
      {
        type: "user",
        uuid: "u2",
        parent_tool_use_id: null,
        isMeta: true,
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "[Image: source: /tmp/claude-1000/x/images/4.png, original 1179x2556, displayed at 923x2000. Multiply coordinates by 1.28 to map to original image.]",
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "a1",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "reply" }] },
      },
    ];
    const built = buildHistory(messages, at);
    assert.equal(built.turns.length, 1);
    const user = built.turns[0]!.items.find((item) => item.type === "user");
    assert.ok(user?.type === "user");
    assert.deepEqual(user.parts, [
      { type: "text", text: "图片预览没做吗" },
      { type: "attachment", path: "/tmp/claude-1000/x/images/4.png", name: "4.png", media_type: "image/png" },
    ]);
  });

  it("does not fold a tool-result image placeholder into the user prompt", () => {
    const at = "2026-12-15T00:00:00.000Z";
    const messages: HistoryMessage[] = [
      {
        type: "user",
        uuid: "u1",
        parent_tool_use_id: null,
        message: { role: "user", content: "为什么返回后台 列表会话没了？" },
      },
      {
        type: "user",
        uuid: "u2",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "text", text: "[Image: original 1179x2556, displayed at 923x2000. Multiply coordinates by 1.28 to map to original image.]" }],
        },
      },
      {
        type: "assistant",
        uuid: "a1",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "reply" }] },
      },
    ];
    const built = buildHistory(messages, at);
    assert.equal(built.turns.length, 1);
    const user = built.turns[0]!.items.find((item) => item.type === "user");
    assert.ok(user?.type === "user");
    assert.deepEqual(user.parts, [{ type: "text", text: "为什么返回后台 列表会话没了？" }]);
  });

  it("does not append the temporary source image when the prompt already restored its attachment", () => {
    const at = "2026-12-15T00:00:00.000Z";
    const messages: HistoryMessage[] = [
      {
        type: "user",
        uuid: "u1",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "" } },
            { type: "text", text: "look\n\nAttached files:\n- shot.png: /dev/shot.png (image/png, 4 bytes)" },
          ],
        },
      },
      {
        type: "user",
        uuid: "u2",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "[Image: source: /tmp/claude-1000/x/images/5.png, original 1179x2556, displayed at 923x2000. Multiply coordinates by 1.28 to map to original image.]",
            },
          ],
        },
      },
    ];
    const built = buildHistory(messages, at);
    assert.equal(built.turns.length, 1);
    const user = built.turns[0]!.items.find((item) => item.type === "user");
    assert.ok(user?.type === "user");
    assert.deepEqual(user.parts, [
      { type: "text", text: "look" },
      { type: "attachment", path: "/dev/shot.png", name: "shot.png", media_type: "image/png", size_bytes: 4 },
    ]);
  });

  it("keeps the assistant answer last and hides the synthetic no-response reply", () => {
    const at = "2026-12-15T00:00:00.000Z";
    const messages: HistoryMessage[] = [
      {
        type: "user",
        uuid: "u1",
        parent_tool_use_id: null,
        message: { role: "user", content: "do it" },
      },
      {
        type: "assistant",
        uuid: "a1",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "progress" }] },
      },
      {
        type: "assistant",
        uuid: "a2",
        parent_tool_use_id: null,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } }],
        },
      },
      {
        type: "assistant",
        uuid: "a3",
        parent_tool_use_id: null,
        message: {
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "No response requested." }],
        },
      },
    ];
    const built = buildHistory(messages, at);
    assert.equal(built.turns.length, 1);
    const items = built.turns[0]!.items;
    assert.deepEqual(items.map((item) => item.type), ["user", "tool", "message"]);
    assert.deepEqual(items.map((item) => item.seq), [0, 1, 2]);
    const last = items[items.length - 1]!;
    assert.ok(last.type === "message");
    assert.deepEqual(last.parts, [{ type: "text", text: "progress" }]);
  });

  it("hides meta skill prompts and local slash command records", () => {
    assert.equal(
      userTextToParts("Base directory for this skill: /tmp/skills/demo\n\n# Demo skill"),
      null,
    );
    assert.equal(
      userTextToParts("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>claude-router</command-args>"),
      null,
    );

    const at = "2026-12-15T00:00:00.000Z";
    const messages: HistoryMessage[] = [
      {
        type: "user",
        uuid: "u-meta",
        parent_tool_use_id: null,
        isMeta: true,
        message: { role: "user", content: "Base directory for this skill: /tmp/skills/demo\n\n# Demo skill" },
      },
      {
        type: "user",
        uuid: "u-cmd",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>claude-router</command-args>",
        },
      },
      {
        type: "user",
        uuid: "u-real",
        parent_tool_use_id: null,
        message: { role: "user", content: "在吗" },
      },
      {
        type: "assistant",
        uuid: "a1",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "在的" }] },
      },
    ];
    const built = buildHistory(messages, at);
    assert.equal(built.turns.length, 1);
    assert.deepEqual(built.turns[0]!.items.map((item) => item.type), ["user", "message"]);
    const user = built.turns[0]!.items[0]!;
    assert.ok(user.type === "user");
    assert.deepEqual(user.parts, [{ type: "text", text: "在吗" }]);
  });

  it("does not reorder an answer that already follows its tool steps", () => {
    const at = "2026-12-15T00:00:00.000Z";
    const messages: HistoryMessage[] = [
      {
        type: "user",
        uuid: "u1",
        parent_tool_use_id: null,
        message: { role: "user", content: "do it" },
      },
      {
        type: "assistant",
        uuid: "a1",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "checking" }] },
      },
      {
        type: "assistant",
        uuid: "a2",
        parent_tool_use_id: null,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } }],
        },
      },
      {
        type: "assistant",
        uuid: "a3",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      },
    ];
    const built = buildHistory(messages, at);
    const items = built.turns[0]!.items;
    assert.deepEqual(items.map((item) => item.type), ["user", "message", "tool", "message"]);
    assert.deepEqual(items.map((item) => item.seq), [0, 1, 2, 3]);
  });
});
