import { createHash } from "node:crypto";

/**
 * A message's real content-block order, read from the CLI's request ledger.
 *
 * The transcript writes one content block per assistant record (a thinking
 * line, a tool_use line, a text line — all sharing the assistant message id),
 * so record order is block completion order, not the message's content order.
 * On some model channels a tool call completes before the text it follows,
 * which would invert a text+tool message. The assembled message — the exact
 * `content` array the CLI sent back to the model — is persisted in
 * `api-request-blob` transcript lines. This module attributes those ledgers to
 * assistant message ids and resolves each block's absolute index.
 *
 * Declaration rule (宁缺勿假): a message gets an order only from a ledger
 * attributed to it through a unique anchor (a tool_use id, or a thinking
 * block's signature / text hash). A ledger carrying tool_use blocks must also
 * have every one of those tool ids anchored to that same message. No ledger,
 * an unattributable ledger, a ledger carrying anchors of two messages, a
 * ledger with a tool id we cannot place, a ledger that does not cover every
 * block the message declares, or two conflicting ledgers for one message all
 * yield NO order — the caller then declares nothing and the client falls back
 * to arrival order. A guessed index is never produced.
 *
 * Ported from the v2 connector's `timeline/block_order.py`; the fingerprints
 * there and here must derive the same keys.
 */

export type BlockKey = readonly [kind: "tool" | "thinking" | "text", key: string];

export interface BlobLedger {
  blocks: readonly BlockKey[];
}

export interface MessageBlockOrder {
  /** Block fingerprint -> absolute content-array index. */
  byKey: ReadonlyMap<string, number>;
}

const LEDGER_THINKING_TYPES = new Set(["thinking", "reasoning"]);
const DECLARED_REASONING_TYPES = new Set(["thinking", "reasoning", "redacted_thinking"]);

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pairKey(kind: string, key: string): string {
  return `${kind}\u0000${key}`;
}

/** Stable fingerprint of a text block's content. */
export function textKey(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}

/**
 * Fingerprint of a thinking block. The text hash comes first because the
 * record view does not always expose the ledger's `signature`, and both sides
 * must derive the same key; the signature is the fallback for a block that
 * carries no text.
 */
export function thinkingKey(signature: unknown, text: unknown): string | null {
  if (typeof text === "string" && text.length > 0) return `txt:${textKey(text)}`;
  if (typeof signature === "string" && signature.length > 0) return `sig:${signature}`;
  return null;
}

/** Fingerprint of a tool_use block: its call id. */
export function toolKey(toolUseID: string): string {
  return toolUseID;
}

function thinkingTextOf(block: Record<string, unknown>): string | undefined {
  if (typeof block.thinking === "string") return block.thinking;
  return typeof block.text === "string" ? block.text : undefined;
}

/**
 * Every assistant `api-request-blob` record as a block ledger, in file order.
 * Malformed records contribute nothing (a transcript is data, never a
 * contract).
 */
export function blobLedgers(records: readonly unknown[]): BlobLedger[] {
  const ledgers: BlobLedger[] = [];
  for (const record of records) {
    if (!isRec(record) || record.type !== "api-request-blob") continue;
    const message = record.message;
    if (!isRec(message) || message.role !== "assistant") continue;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    const blocks: BlockKey[] = [];
    for (const block of content) {
      if (!isRec(block)) continue;
      if (block.type === "tool_use") {
        if (typeof block.id === "string" && block.id) blocks.push(["tool", toolKey(block.id)]);
      } else if (typeof block.type === "string" && LEDGER_THINKING_TYPES.has(block.type)) {
        const key = thinkingKey(block.signature, thinkingTextOf(block));
        if (key !== null) blocks.push(["thinking", key]);
      } else if (block.type === "text") {
        if (typeof block.text === "string" && block.text) blocks.push(["text", textKey(block.text)]);
      }
    }
    if (blocks.length > 0) ledgers.push({ blocks });
  }
  return ledgers;
}

/**
 * Attribute ledgers to assistant message ids and return each message's real
 * order. `messages` is the projected window (the message records' `message`
 * bodies); a message whose ledgers disagree maps to `null` and declares
 * nothing. Messages with no attributed ledger are absent.
 */
export function resolveLedgerOrders(
  messages: readonly { message?: unknown }[],
  ledgers: readonly BlobLedger[],
): Map<string, MessageBlockOrder | null> {
  const orders = new Map<string, MessageBlockOrder | null>();
  if (ledgers.length === 0) return orders;

  const owners = new Map<string, Set<string>>();
  const declared = new Map<string, Set<string>>();
  const claim = (key: string, messageID: string): void => {
    let ids = owners.get(key);
    if (!ids) owners.set(key, (ids = new Set()));
    ids.add(messageID);
  };

  for (const msg of messages) {
    if (!isRec(msg.message)) continue;
    const body = msg.message;
    const messageID = typeof body.id === "string" && body.id ? body.id : undefined;
    if (!messageID) continue;
    let allowed = declared.get(messageID);
    if (!allowed) {
      allowed = new Set();
      declared.set(messageID, allowed);
    }
    const content = Array.isArray(body.content) ? body.content : [];
    for (const raw of content) {
      if (!isRec(raw)) continue;
      if (raw.type === "tool_use") {
        if (typeof raw.id === "string" && raw.id) {
          const key = pairKey("tool", toolKey(raw.id));
          allowed.add(key);
          claim(key, messageID);
        }
      } else if (typeof raw.type === "string" && DECLARED_REASONING_TYPES.has(raw.type)) {
        const text = thinkingTextOf(raw);
        const key = thinkingKey(raw.signature, text);
        if (key === null) continue;
        const pair = pairKey("thinking", key);
        allowed.add(pair);
        // A redacted thinking block is written as whitespace and recurs across
        // messages: its text hash is not an identity and must not anchor.
        const whitespaceOnly = typeof text === "string" && text.length > 0 && text.trim() === "";
        if (!whitespaceOnly) claim(pair, messageID);
      } else if (raw.type === "text") {
        if (typeof raw.text === "string" && raw.text) {
          allowed.add(pairKey("text", textKey(raw.text)));
        }
      }
    }
  }

  // A fingerprint claimed by more than one message is not an identity.
  const anchors = new Map<string, string>();
  for (const [key, ids] of owners) {
    if (ids.size === 1) anchors.set(key, [...ids][0]!);
  }

  const attributed = new Map<string, BlockKey[][]>();
  for (const ledger of ledgers) {
    const ownerSet = new Set<string>();
    for (const [kind, key] of ledger.blocks) {
      const owner = anchors.get(pairKey(kind, key));
      if (owner !== undefined) ownerSet.add(owner);
    }
    if (ownerSet.size !== 1) continue;
    const owner = [...ownerSet][0]!;
    if (ledger.blocks.some(([kind, key]) => kind === "tool" && anchors.get(pairKey(kind, key)) !== owner)) continue;
    const allowed = declared.get(owner);
    if (!allowed) continue;
    // A ledger is a request snapshot: a later request may drop a block the
    // message no longer carries. Ignore foreign blocks before comparing
    // shapes, but a ledger that does not cover every declared block has
    // shifted indexes and cannot be trusted.
    const filtered = ledger.blocks.filter(([kind, key]) => allowed.has(pairKey(kind, key)));
    if (filtered.length === 0 || filtered.length !== allowed.size) continue;
    let list = attributed.get(owner);
    if (!list) attributed.set(owner, (list = []));
    list.push(filtered as BlockKey[]);
  }

  for (const [messageID, ledgersForMessage] of attributed) {
    const shapes = new Set(ledgersForMessage.map((blocks) => JSON.stringify(blocks)));
    if (shapes.size !== 1) {
      orders.set(messageID, null);
      continue;
    }
    const blocks = ledgersForMessage[0]!;
    const byKey = new Map<string, number>();
    blocks.forEach(([kind, key], index) => {
      const pair = pairKey(kind, key);
      if (!byKey.has(pair)) byKey.set(pair, index);
    });
    orders.set(messageID, { byKey });
  }
  return orders;
}

/** The absolute index of one block in a resolved order, or undefined. */
export function ledgerIndexFor(
  order: MessageBlockOrder | null | undefined,
  kind: "tool" | "thinking" | "text",
  key: string | null | undefined,
): number | undefined {
  if (!order || !key) return undefined;
  return order.byKey.get(pairKey(kind, key));
}
