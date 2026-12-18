import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";

import {
  cap,
  type ChecklistEntry,
  type CommandInvocation,
  type ContentPart,
  type Selection,
  type SelectionValue,
  type SessionCapabilities,
  type ToolItem,
  type ToolKind,
  type Turn,
} from "@afield/aap";
import { formatSlashCommandLine } from "@afield/aap/adapters";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

import {
  ledgerIndexFor,
  resolveLedgerOrders,
  textKey,
  thinkingKey,
  toolKey,
  type BlobLedger,
  type MessageBlockOrder,
} from "./block-order.js";
import { toolLineStat } from "./diff-stats.js";
import { isTitleToolName } from "./title-tool.js";

type ModeTone = "accent" | "warning" | "danger";

export const CLAUDE_MODES: ReadonlyArray<{ value: string; label: string; description: string; tone?: ModeTone }> = [
  { value: "default", label: "Ask", description: "Ask before editing files or running commands" },
  { value: "acceptEdits", label: "Accept edits", description: "Auto-accept file edits, ask for commands", tone: "accent" },
  { value: "plan", label: "Plan", description: "Read-only planning, no tool execution" },
  { value: "auto", label: "Auto", description: "A classifier approves or denies each call", tone: "warning" },
  { value: "dontAsk", label: "Don't ask", description: "Deny anything that is not pre-approved", tone: "warning" },
  { value: "bypassPermissions", label: "Bypass", description: "Skip all permission checks", tone: "danger" },
];

export const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * A model as people say it: "Opus 5.5". The SDK names the family ("Opus") and the wire id names the version
 * (`claude-opus-5-5`), so the version comes from the id; a model without one keeps its display name.
 */
export function modelLabel(m: ModelInfo): string {
  const id = (m.resolvedModel ?? "").replace(/^claude-/u, "").replace(/-\d{8}$/u, "");
  const parts = id.split("-").filter(Boolean);
  const at = parts.findIndex((p) => /^\d/u.test(p));
  if (at > 0) {
    const family = parts
      .slice(0, at)
      .map((w) => `${w.charAt(0).toUpperCase()}${w.slice(1)}`)
      .join(" ");
    return `${family} ${parts.slice(at).join(".")}`;
  }
  return m.displayName;
}

/** Model, effort and mode pickers for a session that does not exist yet, straight from the SDK's initialize reply. */
export function buildPreSessionSelections(
  models: readonly ModelInfo[],
  draft: Record<string, SelectionValue> = {},
  defaultMode: string = "default",
): Selection[] {
  const selections: Selection[] = [];
  // "default" means "follow the CLI's configured default", which a picker cannot show; a session always names a
  // concrete model, so the entry is dropped and the first concrete one is the fallback.
  const concrete = models.filter((m) => m.value !== "default");
  const pool = concrete.length > 0 ? concrete : models;
  if (pool.length > 0) {
    const wanted = typeof draft.model === "string" ? draft.model : undefined;
    const selected = pool.find((m) => m.value === wanted) ?? pool[0]!;
    selections.push({
      id: "model",
      kind: "single",
      role: "model",
      label: "Model",
      placement: "primary",
      value: selected.value,
      options: pool.map((m) => ({
        value: m.value,
        label: modelLabel(m),
        ...(m.description ? { description: m.description } : {}),
      })),
    });
    const levels = selected.supportsEffort ? (selected.supportedEffortLevels ?? []) : [];
    if (levels.length > 0) {
      const wantedEffort = typeof draft.effort === "string" ? draft.effort : undefined;
      const chosen = wantedEffort && levels.includes(wantedEffort as never) ? wantedEffort : levels.includes("high") ? "high" : levels[0]!;
      selections.push({
        id: "effort",
        kind: "single",
        role: "effort",
        label: "Effort",
        placement: "primary",
        value: chosen,
        options: levels.map((l) => ({ value: l, label: EFFORT_LABELS[l] ?? l })),
      });
    }
  }
  const wantedMode = typeof draft.mode === "string" ? draft.mode : undefined;
  const fallbackMode = CLAUDE_MODES.some((m) => m.value === defaultMode) ? defaultMode : "default";
  const mode = CLAUDE_MODES.some((m) => m.value === wantedMode) ? wantedMode! : fallbackMode;
  selections.push({
    id: "mode",
    kind: "single",
    role: "mode",
    label: "Permissions",
    placement: "primary",
    value: mode,
    options: CLAUDE_MODES.map((m) => ({
      value: m.value,
      label: m.label,
      description: m.description,
      ...(m.tone ? { tone: m.tone } : {}),
    })),
  });
  return selections;
}

export function buildClaudeCapabilities(flags: { running: boolean; checkpointing: boolean }): SessionCapabilities {
  const busy = flags.running;
  return {
    send: busy ? cap(true, false, "turn_running") : cap(true, true),
    steer: busy ? cap(true, true) : cap(true, false, "no_active_turn"),
    queue: busy ? cap(true, true) : cap(true, false, "session_idle"),
    interrupt: busy ? cap(true, true) : cap(true, false, "no_active_turn"),
    rename: cap(true, true),
    delete: busy ? cap(true, false, "turn_running") : cap(true, true),
    fork: busy ? cap(true, false, "turn_running") : cap(true, true),
    rewind: flags.checkpointing ? cap(true, !busy, busy ? "turn_running" : undefined) : cap(false),
    set_selections: cap(true, true),
    run_command: busy ? cap(true, false, "turn_running") : cap(true, true),
    input_image: cap(true, true),
    input_audio: cap(false),
    input_file: cap(true, true),
  };
}

// ── Tools ──────────────────────────────────────────────────────────────────────────────────────────

type Rec = Record<string, unknown>;

export function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function clip(text: string, max = 120): string {
  const one = text.replace(/\s+/gu, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task"]);

export function toolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name) {
    case "Read":
    case "NotebookRead":
      return "read";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "edit";
    case "Write":
      return "write";
    case "Bash":
    case "BashOutput":
    case "KillShell":
    case "KillBash":
      return "execute";
    case "Grep":
    case "Glob":
    case "LS":
    case "ToolSearch":
      return "search";
    case "WebFetch":
    case "WebSearch":
      return "fetch";
    default:
      return "other";
  }
}

export function toolTitle(name: string, input: unknown): string {
  const i = isRec(input) ? input : {};
  if (name.startsWith("mcp__")) {
    const [, server, ...rest] = name.split("__");
    return `${server ?? "mcp"}: ${rest.join("__") || name}`;
  }
  switch (name) {
    case "Bash":
      return clip(str(i.description) ?? str(i.command) ?? "Bash");
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
      return `${name} ${str(i.file_path) ?? ""}`.trim();
    case "NotebookEdit":
      return `Edit ${str(i.notebook_path) ?? "notebook"}`;
    case "Grep":
    case "Glob":
      return clip(`${name} ${str(i.pattern) ?? ""}`.trim());
    case "WebFetch":
      return clip(`Fetch ${str(i.url) ?? ""}`.trim());
    case "WebSearch":
      return clip(`Search ${str(i.query) ?? ""}`.trim());
    case "Agent":
    case "Task":
      return clip(`${str(i.subagent_type) ?? "Agent"}: ${str(i.description) ?? ""}`.replace(/: $/u, ""));
    case "TodoWrite":
      return "Update todos";
    case "ExitPlanMode":
      return "Present plan";
    case "AskUserQuestion":
      return "Ask a question";
    case "Skill":
      return clip(`Skill ${str(i.skill) ?? ""}`.trim());
    default:
      return name;
  }
}

export function toolLocations(input: unknown): ToolItem["locations"] {
  const i = isRec(input) ? input : {};
  const path = str(i.file_path) ?? str(i.notebook_path);
  return path ? [{ path }] : undefined;
}

export function toolDiffs(name: string, input: unknown): ToolItem["diffs"] {
  const i = isRec(input) ? input : {};
  const path = str(i.file_path);
  if (!path) return undefined;
  if (name === "Edit" && typeof i.new_string === "string") {
    return [{ path, ...(typeof i.old_string === "string" ? { old_text: i.old_string } : {}), new_text: i.new_string }];
  }
  if (name === "Write" && typeof i.content === "string") return [{ path, new_text: i.content }];
  if (name === "MultiEdit" && Array.isArray(i.edits)) {
    const diffs = i.edits.flatMap((e) =>
      isRec(e) && typeof e.new_string === "string"
        ? [{ path, ...(typeof e.old_string === "string" ? { old_text: e.old_string } : {}), new_text: e.new_string }]
        : [],
    );
    return diffs.length > 0 ? diffs : undefined;
  }
  return undefined;
}

export function buildToolItem(
  id: string,
  seq: number,
  name: string,
  input: unknown,
  status: ToolItem["status"],
  ext?: Record<string, unknown>,
): ToolItem {
  const locations = toolLocations(input);
  const diffs = toolDiffs(name, input);
  return {
    id,
    seq,
    type: "tool",
    title: toolTitle(name, input),
    kind: toolKind(name),
    status,
    ...(input !== undefined ? { input } : {}),
    ...(locations ? { locations } : {}),
    ...(diffs ? { diffs } : {}),
    ext: { "claude/tool": name, ...(ext ?? {}) },
  };
}

/** Text of a `tool_result` block's content (a string, or an array of text / image blocks). */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isRec(b) && b.type === "text" && typeof b.text === "string" ? b.text : isRec(b) && b.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/**
 * Applies a structured tool result (the SDK's `tool_use_result`, or the transcript's `toolUseResult`) to a tool
 * item. Text-only tools keep the string output; a question keeps the answers it was given and a file edit keeps
 * its patch metadata, so a client can render the answered card and the turn's line counts after a reload.
 */
export function applyToolResult(item: ToolItem, result: unknown, text: string, ok: boolean): ToolItem {
  const next: ToolItem = { ...item, status: ok ? "completed" : "failed" };
  if (text) next.output = text;
  if (!isRec(result)) return next;
  const name = typeof item.ext?.["claude/tool"] === "string" ? (item.ext["claude/tool"] as string) : undefined;
  if (name === "AskUserQuestion") {
    const questions = Array.isArray(result.questions) ? { questions: result.questions } : {};
    if (isRec(result.answers)) {
      next.output = { ...questions, answers: result.answers, ...(text ? { text } : {}) };
      return next;
    }
    if (result.declined === true) {
      next.output = { ...questions, declined: true, ...(text ? { text } : {}) };
      return next;
    }
    return next;
  }
  if (!name || !EDIT_TOOL_NAMES.has(name)) return next;
  const ext: Record<string, unknown> = { ...(next.ext ?? {}) };
  if (Array.isArray(result.structuredPatch)) ext["claude/structured_patch"] = result.structuredPatch;
  if (typeof result.type === "string" && result.type) ext["claude/file_write_kind"] = result.type;
  if (typeof result.filePath === "string" && result.filePath && typeof result.oldString === "string") {
    // A Write that updated a file answers with the text it replaced; the input only carries the new content.
    next.diffs = (next.diffs ?? []).map((d) => (d.path === result.filePath && d.old_text === undefined ? { ...d, old_text: result.oldString as string } : d));
  }
  const stat = toolLineStat(name, next.input, result, ok);
  if (stat) ext["afield/line_stat"] = stat;
  next.ext = ext;
  return next;
}

export function todosToEntries(input: unknown): ChecklistEntry[] {
  const todos = isRec(input) && Array.isArray(input.todos) ? input.todos : [];
  return todos.flatMap((t, idx) => {
    if (!isRec(t) || typeof t.content !== "string") return [];
    const status = t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending";
    const text = status === "in_progress" && typeof t.activeForm === "string" ? t.activeForm : t.content;
    return [{ id: `todo_${idx}`, text, status } as ChecklistEntry];
  });
}

// ── Prompt content ─────────────────────────────────────────────────────────────────────────────────

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const ATTACHED_FILES_HEADER = "Attached files:\n";

function attachmentNoteLine(attachment: { path: string; name?: string; media_type?: string; size_bytes?: number }): string {
  const media = attachment.media_type && attachment.media_type.length > 0 ? attachment.media_type : "application/octet-stream";
  const name = attachment.name && attachment.name.length > 0 ? attachment.name : basename(attachment.path);
  return `- ${name}: ${attachment.path} (${media}, ${attachment.size_bytes ?? 0} bytes)`;
}

/** AAP parts → Messages API user content. Images are inlined (the only place base64 exists); other files are @-mentioned. */
export async function partsToClaudeContent(parts: readonly ContentPart[], command?: CommandInvocation): Promise<unknown[]> {
  const blocks: unknown[] = [];
  const text: string[] = [];
  const imageNotes: string[] = [];
  if (command) text.push(formatSlashCommandLine(command));
  for (const part of parts) {
    if (part.type === "text") text.push(part.text);
    else if (part.type === "snippet") {
      text.push(`${part.source_path ? `${part.source_path}\n` : ""}\`\`\`${part.language ?? ""}\n${part.text}\n\`\`\``);
    } else if (part.type === "file_ref") {
      const range = part.start_line ? `#L${part.start_line}${part.end_line ? `-${part.end_line}` : ""}` : "";
      text.push(`@${part.path}${range}`);
    } else {
      const media = part.media_type ?? IMAGE_TYPES[extname(part.path).toLowerCase()];
      if (media && media.startsWith("image/")) {
        const bytes = await readFile(part.path);
        blocks.push({ type: "image", source: { type: "base64", media_type: media, data: bytes.toString("base64") } });
        // The transcript stores only the image bytes, not the host path. Keep the
        // path in a deterministic note so history can restore the same
        // `attachment` parts the live timeline item already carries.
        imageNotes.push(attachmentNoteLine({
          path: part.path,
          name: part.name,
          media_type: media,
          size_bytes: part.size_bytes ?? bytes.length,
        }));
      } else text.push(`@${part.path}`);
    }
  }
  let joined = text.join("\n").trim();
  if (imageNotes.length > 0) {
    const notes = `${ATTACHED_FILES_HEADER}${imageNotes.join("\n")}`;
    joined = joined ? `${joined}\n\n${notes}` : notes;
  }
  if (joined || blocks.length === 0) blocks.push({ type: "text", text: joined });
  return blocks;
}

// ── History ────────────────────────────────────────────────────────────────────────────────────────

const COMMAND_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/u;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/u;
const LOCAL_CMD_OUT_RE = /<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>/gu;
const HIDDEN_USER_RE = /^\s*<(local-command-caveat|local-command-stdout|local-command-stderr|command-name|system-reminder|task-notification|bash-stdout|bash-stderr)>/u;
const SKILL_PROMPT_USER_RE = /^\s*(?:Base directory for this skill:|The following skills are available for use)/u;
/// Claude Code writes image attachments as a synthetic user record next to the
/// real prompt (or next to a tool result). It carries no user text.
const IMAGE_PLACEHOLDER_RE = /^\s*\[Image: (?:source: (.+?), )?original \d+x\d+(?:, displayed at \d+x\d+)?\.[^\]]*\]\s*$/u;

function imagePlaceholderPaths(content: unknown): string[] {
  const blocks: string[] = [];
  if (typeof content === "string") blocks.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (isRec(b) && b.type === "text" && typeof b.text === "string") blocks.push(b.text);
    }
  }
  const paths: string[] = [];
  for (const block of blocks) {
    const source = IMAGE_PLACEHOLDER_RE.exec(block)?.[1]?.trim();
    if (source && (source.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(source))) paths.push(source);
  }
  return paths;
}

function attachmentFromImagePlaceholder(source: string): Extract<ContentPart, { type: "attachment" }> {
  const media = IMAGE_TYPES[extname(source).toLowerCase()];
  return {
    type: "attachment",
    path: source,
    name: basename(source),
    ...(media ? { media_type: media } : {}),
  };
}

const CONTEXT_USAGE_HEADING_RE = /^\s*#{1,3}\s*Context Usage\b/mu;

/** `/context` prints its report as a local-command stdout; clients render the structured usage instead. */
export function isContextUsageReport(text: string): boolean {
  return CONTEXT_USAGE_HEADING_RE.test(text);
}

/** Extracts visible output from a stored Claude `system/local_command` record (e.g. `<local-command-stdout>...</local-command-stdout>`). */
export function localCommandOutputText(content: unknown): string | null {
  const raw =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap((b) => (isRec(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n")
        : "";
  if (!raw.trim()) return null;
  const matches = [...raw.matchAll(LOCAL_CMD_OUT_RE)].map((m) => m[1]!.trim()).filter(Boolean);
  if (matches.length > 0) return matches.join("\n\n");
  if (/<local-command-(?:stdout|stderr)>/u.test(raw)) return null;
  return raw.trim();
}

function parseAttachmentNoteLine(line: string): Extract<ContentPart, { type: "attachment" }> | null {
  if (!line.startsWith("- ")) return null;
  const match = /^(.*)\s+\(([^()]+),\s*(\d+)\s+bytes\)$/u.exec(line.slice(2));
  if (!match) return null;
  const head = match[1]!;
  const sep = head.indexOf(": ");
  if (sep <= 0) return null;
  const name = head.slice(0, sep).trim();
  const attachmentPath = head.slice(sep + 2).trim();
  const sizeBytes = Number(match[3]);
  if (!name || !attachmentPath || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return null;
  return {
    type: "attachment",
    path: attachmentPath,
    name,
    media_type: match[2]!.trim(),
    size_bytes: sizeBytes,
  };
}

function splitAttachmentNotes(raw: string): {
  text: string;
  attachments: Array<Extract<ContentPart, { type: "attachment" }>>;
} {
  let prefix = "";
  let block: string;
  if (raw.startsWith(ATTACHED_FILES_HEADER)) {
    block = raw.slice(ATTACHED_FILES_HEADER.length);
  } else {
    const marker = `\n\n${ATTACHED_FILES_HEADER}`;
    const index = raw.lastIndexOf(marker);
    if (index < 0) return { text: raw, attachments: [] };
    prefix = raw.slice(0, index);
    block = raw.slice(index + marker.length);
  }
  const lines = block
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return { text: raw, attachments: [] };
  const attachments: Array<Extract<ContentPart, { type: "attachment" }>> = [];
  for (const line of lines) {
    const parsed = parseAttachmentNoteLine(line);
    if (!parsed) return { text: raw, attachments: [] };
    attachments.push(parsed);
  }
  return { text: prefix.trim(), attachments };
}

/** What a stored user message shows as: `null` for bookkeeping entries the CLI wrote on the user's behalf. */
export function userTextToParts(content: unknown): ContentPart[] | null {
  const texts: string[] = [];
  let images = 0;
  if (typeof content === "string") texts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (!isRec(b)) continue;
      if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
      else if (b.type === "image") images += 1;
    }
  }
  const visible = texts.filter((t) => !HIDDEN_USER_RE.test(t) && !SKILL_PROMPT_USER_RE.test(t) && !IMAGE_PLACEHOLDER_RE.test(t));
  let text = visible.join("\n").trim();
  const parsedNotes = splitAttachmentNotes(text);
  text = parsedNotes.text;
  const cmd = COMMAND_NAME_RE.exec(text);
  if (cmd) {
    const args = COMMAND_ARGS_RE.exec(text)?.[1]?.trim();
    text = `${cmd[1]!.trim()}${args ? ` ${args}` : ""}`;
  }
  if (!text && images === 0 && parsedNotes.attachments.length === 0) return null;
  const parts: ContentPart[] = [];
  if (text) parts.push({ type: "text", text });
  for (const attachment of parsedNotes.attachments) parts.push(attachment);
  const attachedImages = parsedNotes.attachments.filter((attachment) => attachment.media_type?.startsWith("image/")).length;
  const remainingImages = Math.max(0, images - attachedImages);
  for (let i = 0; i < remainingImages; i += 1) parts.push({ type: "text", text: "[image]" });
  return parts;
}

/** How Claude Code opens the summary it writes for a compacted conversation. */
export const COMPACTION_MARKER = "This session is being continued from a previous conversation";
const NO_RESPONSE_MARKER = "No response requested.";

/** The summary part of a compaction message, without Claude's boilerplate intro; `null` for anything else. */
export function compactSummaryText(content: unknown): string | null {
  const parts = userTextToParts(content);
  const text = parts?.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim() ?? "";
  if (!text.startsWith(COMPACTION_MARKER)) return null;
  const idx = text.search(/\nSummary:/u);
  return (idx >= 0 ? text.slice(idx + 1) : text).trim();
}

export interface HistoryMessage {
  type: "user" | "assistant" | "system";
  subtype?: string;
  uuid: string;
  message: unknown;
  parent_tool_use_id: string | null;
  /** A compaction summary Claude wrote after compacting the conversation; shown as a compaction notice, not a prompt. */
  compact?: boolean;
  /** Harness-inserted user record (skill launch, local command caveat): not a visible prompt. */
  isMeta?: boolean;
  /** When Claude recorded the message; a reloaded turn keeps its real start and end instead of one invented instant. */
  timestamp?: string;
  /** The transcript's structured tool output (`toolUseResult`) for a `tool_result` record. */
  toolUseResult?: unknown;
}

export interface BuiltHistory {
  turns: Turn[];
  todos: ChecklistEntry[] | null;
  plan: string | null;
  /** Agent tool calls by `tool_use` id, to title and anchor subagent slots. */
  agentCalls: Map<string, { turnId: string; description: string; prompt: string; subagentType?: string }>;
}

/** Rebuilds turns from a stored transcript. A turn starts at each real user prompt and takes that message's uuid as its id. */
/** Claude Code records a stopped turn as a record of its own; it is not a prompt and must not open a turn. */
const INTERRUPT_MARKER_RE = /^\[Request interrupted by user(?: for tool use)?\]$/u;

function contentTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) => (isRec(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : []));
}

function isInterruptRecord(content: unknown): boolean {
  return contentTexts(content).some((t) => INTERRUPT_MARKER_RE.test(t.trim()));
}

function instant(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

/**
 * Namespaced ext keys a client orders an assistant message's blocks by. `content_block_index` is the block's
 * absolute position in the message the model was given; it is only declared with `content_block_index_source:
 * "message"` when that position is known, so a client never has to guess.
 */
export function blockOrderExt(nativeMessageId: string | undefined, blockIndex: number | undefined): Record<string, unknown> {
  const ext: Record<string, unknown> = {};
  if (nativeMessageId) ext["afield/native_message_id"] = nativeMessageId;
  if (blockIndex !== undefined) {
    ext["afield/content_block_index"] = blockIndex;
    ext["afield/content_block_index_source"] = "message";
  }
  return ext;
}

/**
 * The absolute content-array index of one record block, from the message's
 * resolved request-ledger order. Undefined whenever the ledger cannot prove
 * one (no order, a conflicting order, or a block outside it).
 */
function ledgerBlockIndex(order: MessageBlockOrder | null | undefined, block: Record<string, unknown>): number | undefined {
  if (!order) return undefined;
  if (block.type === "tool_use" && typeof block.id === "string" && block.id) {
    return ledgerIndexFor(order, "tool", toolKey(block.id));
  }
  if (block.type === "thinking" || block.type === "reasoning" || block.type === "redacted_thinking") {
    const text = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : undefined;
    return ledgerIndexFor(order, "thinking", thinkingKey(block.signature, text));
  }
  if (block.type === "text" && typeof block.text === "string" && block.text) {
    return ledgerIndexFor(order, "text", textKey(block.text));
  }
  return undefined;
}

/** Rebuilds turns from a stored transcript. A turn starts at each real user prompt and takes that message's uuid as its id. */
export function buildHistory(messages: readonly HistoryMessage[], at: string, ledgers: readonly BlobLedger[] = []): BuiltHistory {
  const turns: Turn[] = [];
  const tools = new Map<string, ToolItem>();
  const agentCalls: BuiltHistory["agentCalls"] = new Map();
  let todos: ChecklistEntry[] | null = null;
  let plan: string | null = null;
  let cur: Turn | null = null;
  const startedAt = new Map<string, string>();
  const endedAt = new Map<string, string>();
  const interrupted = new Set<string>();

  // A transcript may split one assistant message across several records; only a record carrying the message's whole
  // content array can declare absolute block indexes, so count the records per native message id first. A split
  // message takes its indexes from the CLI's request ledger (the assembled content the model was given) when one can
  // be attributed to it, and declares nothing when it cannot.
  const recordsPerMessage = new Map<string, number>();
  for (const msg of messages) {
    if (msg.type !== "assistant" || msg.parent_tool_use_id) continue;
    const body = isRec(msg.message) ? msg.message : {};
    if (typeof body.id !== "string" || !body.id) continue;
    recordsPerMessage.set(body.id, (recordsPerMessage.get(body.id) ?? 0) + 1);
  }
  const ledgerOrders = resolveLedgerOrders(messages, ledgers);

  const open = (id: string, userUuid?: string, timestamp?: string): Turn => {
    const started = timestamp ?? at;
    startedAt.set(id, started);
    endedAt.set(id, started);
    const turn: Turn = {
      id,
      seq: turns.length + 1,
      status: "completed",
      started_at: started,
      ended_at: started,
      checkpoint: { files_restorable: Boolean(userUuid) },
      items: [],
      ext: { "claude/last_uuid": id, ...(userUuid ? { "claude/user_uuid": userUuid } : {}) },
    };
    turns.push(turn);
    return turn;
  };

  for (const msg of messages) {
    if (msg.parent_tool_use_id) continue;
    const timestamp = instant(msg.timestamp);
    if (cur && timestamp) endedAt.set(cur.id, timestamp);
    const body = isRec(msg.message) ? msg.message : {};
    const content = body.content;
    if (msg.type === "user") {
      const toolResults = Array.isArray(content)
        ? content.filter((b): b is Rec => isRec(b) && b.type === "tool_result")
        : [];
      // The transcript attaches one structured output per record; it names a single tool_result unambiguously.
      const structured = toolResults.length === 1 ? msg.toolUseResult : undefined;
      for (const b of toolResults) {
        if (typeof b.tool_use_id !== "string") continue;
        const tool = tools.get(b.tool_use_id);
        if (!tool) continue;
        const updated = applyToolResult(tool, structured, toolResultText(b.content), b.is_error !== true);
        tools.set(b.tool_use_id, updated);
        // The answer may arrive after a later turn opened (a steered message, a continuation); the tool belongs to
        // whichever turn holds it, not to the turn that is current when the record is read.
        for (const turn of turns) {
          const at = turn.items.findIndex((item) => item.id === updated.id);
          if (at >= 0) {
            turn.items[at] = updated;
            break;
          }
        }
      }
      if (isInterruptRecord(content)) {
        // A stop ends the turn it interrupted; it neither opens a turn nor becomes a prompt.
        if (cur) interrupted.add(cur.id);
        continue;
      }
      const hasToolResult = toolResults.length > 0;
      if (msg.compact) {
        // The summary Claude wrote for the compacted part: a notice on the timeline, not a prompt from the user.
        cur = open(msg.uuid, undefined, timestamp);
        const summary = compactSummaryText(content);
        cur.items.push({
          id: `cmp_${msg.uuid}`,
          seq: 0,
          type: "notice",
          kind: "compaction",
          title: "Context compacted",
          ...(summary ? { detail: summary } : {}),
        });
      } else {
        const sources = imagePlaceholderPaths(content);
        if (msg.isMeta !== true || sources.length > 0) {
          const parts = hasToolResult ? null : userTextToParts(content);
          if (parts) {
            cur = open(msg.uuid, msg.uuid, timestamp);
            cur.items.push({ id: `u_${msg.uuid}`, seq: 0, type: "user", parts });
          } else if (!hasToolResult && cur) {
            // The source path for an image input arrives as a separate
            // synthetic user record (isMeta) right after the real prompt.
            // Fold it back into that prompt's `[image]` placeholders instead
            // of opening a new turn.
            const userItem = sources.length > 0
              ? [...cur.items].reverse().find((item) => item.type === "user")
              : undefined;
            if (sources.length > 0 && userItem?.type === "user") {
              let itemParts = [...userItem.parts];
              for (const source of sources) {
                const placeholder = itemParts.findIndex((part) => part.type === "text" && part.text === "[image]");
                if (placeholder < 0) break;
                itemParts = [
                  ...itemParts.slice(0, placeholder),
                  attachmentFromImagePlaceholder(source),
                  ...itemParts.slice(placeholder + 1),
                ];
              }
              userItem.parts = itemParts;
            }
          }
        }
      }
    } else if (msg.type === "assistant" && Array.isArray(content)) {
      cur ??= open(msg.uuid, undefined, timestamp);
      const synthetic = isRec(body) && body.model === "<synthetic>";
      const nativeId = typeof body.id === "string" && body.id ? body.id : undefined;
      // One record for the message: its array positions are the block indexes Claude assembled. A message split
      // across records uses the request ledger's assembled order when that ledger can be attributed to it.
      const whole = nativeId !== undefined && recordsPerMessage.get(nativeId) === 1;
      const ledgerOrder = !whole && nativeId !== undefined ? ledgerOrders.get(nativeId) : undefined;
      const idBase = whole ? nativeId! : msg.uuid;
      content.forEach((b, idx) => {
        if (!isRec(b) || !cur) return;
        const seq = cur.items.length;
        const blockIndex = whole ? idx : ledgerBlockIndex(ledgerOrder, b);
        const orderExt = blockOrderExt(nativeId, blockIndex);
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          if (synthetic && b.text.trim() === NO_RESPONSE_MARKER) return;
          cur.items.push({ id: `m_${idBase}_${idx}`, seq, type: "message", parts: [{ type: "text", text: b.text }], ext: orderExt });
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          cur.items.push({ id: `th_${idBase}_${idx}`, seq, type: "thinking", text: b.thinking, ext: orderExt });
        } else if (b.type === "redacted_thinking") {
          cur.items.push({ id: `th_${idBase}_${idx}`, seq, type: "thinking", text: "", redacted: true, ext: orderExt });
        } else if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
          // The model-driven title tool is adapter plumbing: never a timeline row (its result finds no tool).
          if (isTitleToolName(b.name)) return;
          const item = buildToolItem(b.id, seq, b.name, b.input, "failed", orderExt);
          tools.set(b.id, item);
          cur.items.push(item);
          if (b.name === "TodoWrite") todos = todosToEntries(b.input);
          if (b.name === "ExitPlanMode" && isRec(b.input) && typeof b.input.plan === "string") plan = b.input.plan;
          if (AGENT_TOOL_NAMES.has(b.name) && isRec(b.input)) {
            agentCalls.set(b.id, {
              turnId: cur.id,
              description: str(b.input.description) ?? "Subagent",
              prompt: str(b.input.prompt) ?? "",
              ...(str(b.input.subagent_type) ? { subagentType: str(b.input.subagent_type)! } : {}),
            });
          }
        }
      });
    } else if (msg.type === "system" && msg.subtype === "local_command") {
      const text = localCommandOutputText(content);
      if (text && !isContextUsageReport(text)) {
        cur ??= open(msg.uuid, undefined, timestamp);
        cur.items.push({ id: `m_${msg.uuid}`, seq: cur.items.length, type: "message", parts: [{ type: "text", text }] });
      }
    }
    if (cur && msg.type !== "system") (cur.ext as Rec)["claude/last_uuid"] = msg.uuid;
  }
  for (const turn of turns) {
    turn.started_at = startedAt.get(turn.id) ?? turn.started_at;
    turn.ended_at = endedAt.get(turn.id) ?? turn.started_at;
    if (interrupted.has(turn.id)) {
      turn.status = "interrupted";
      turn.ext = { ...(turn.ext ?? {}), "claude/interrupted": true };
    }
  }
  for (const turn of turns) {
    let lastText = -1;
    for (let i = turn.items.length - 1; i >= 0; i -= 1) {
      if (turn.items[i]!.type === "message") {
        lastText = i;
        break;
      }
    }
    if (lastText < 0 || lastText === turn.items.length - 1) continue;
    const trailing = turn.items.slice(lastText + 1);
    // A hidden task notification can start another assistant pass after the
    // turn's answer was already written (only a synthetic "No response
    // requested." closes it). Keep that trailing work inside the same turn,
    // but before the answer so the visible turn still ends on its reply.
    if (!trailing.every((item) => item.type === "tool" || item.type === "thinking")) continue;
    turn.items = [...turn.items.slice(0, lastText), ...trailing, turn.items[lastText]!];
    turn.items.forEach((item, index) => {
      item.seq = index;
    });
  }
  return { turns, todos, plan, agentCalls };
}
