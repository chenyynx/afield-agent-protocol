import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import type { ContentPart } from "@afield/aap";

import { partsToClaudeContent, userTextToParts } from "../src/mapper.js";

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
});
