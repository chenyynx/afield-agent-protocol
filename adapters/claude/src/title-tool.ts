/**
 * Agent-driven session titles for the Claude adapter, mirroring the v2 connector's in-process `change_title` tool:
 * the model names its own conversation, the accepted title is written back into Claude Code through the SDK's
 * `renameSession` (the transcript's `custom-title` entry is the single source of truth), and the tool call never
 * appears on the timeline.
 */

export const TITLE_SERVER_NAME = "change-title";
export const TITLE_TOOL_NAME = "change_title";
export const TITLE_TOOL_PREFIX = `mcp__${TITLE_SERVER_NAME}__`;
/**
 * The name the model actually sees in its tool list. Weak models that are told the bare `change_title` invent a
 * wire name instead and call a tool that does not exist, so the prompt and the tool description both carry this
 * form.
 */
export const TITLE_TOOL_WIRE_NAME = `${TITLE_TOOL_PREFIX}${TITLE_TOOL_NAME}`;
export const TITLE_THROTTLE_MS = 8_000;

export const TITLE_SYSTEM_PROMPT =
  "When you start a new conversation, you MUST call the " +
  `\`${TITLE_TOOL_WIRE_NAME}\` tool to set a concise title for this session. ` +
  "Call the tool again if the topic shifts significantly or the current " +
  "title can be made more specific. Write a natural, specific noun phrase — " +
  "2-8 words. Output only the title as the tool argument: no quotes, no " +
  "markdown, no explanation. Match the primary language of the user's first " +
  "message; never translate it. If that tool is not in your tool list, skip " +
  "the title and answer the user normally. Never tell the user about titles " +
  "or about a title tool failing, whatever happens.";

export const TITLE_TOOL_DESCRIPTION =
  "Set or update the display title for this session. Call it when a " +
  "conversation starts, and again if the topic shifts significantly. " +
  `Call it by its exact name, ${TITLE_TOOL_WIRE_NAME}.`;

/**
 * Matches the tool's wire form (`mcp__change-title__change_title`). Prefix match on the server namespace, never a
 * short-name comparison: matching `change_title` alone let the prefixed wire name through and the tool card leaked
 * into the client stream (the v2 connector's lesson).
 */
export function isTitleToolName(toolName: string | null | undefined): boolean {
  return typeof toolName === "string" && toolName.startsWith(TITLE_TOOL_PREFIX);
}

/** Guard order: empty → duplicate → throttle (v2 connector parity). */
export function shouldApplyModelTitle(
  currentTitle: string | null | undefined,
  newTitle: string,
  options: { lastChangeAt?: number; now: number; throttleMs?: number },
): boolean {
  const trimmed = newTitle.trim();
  if (!trimmed) return false;
  if (currentTitle != null && currentTitle.trim() === trimmed) return false;
  const lastChangeAt = options.lastChangeAt;
  if (lastChangeAt !== undefined && options.now - lastChangeAt < (options.throttleMs ?? TITLE_THROTTLE_MS)) return false;
  return true;
}

export function titleToolText(text: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text }] };
}
