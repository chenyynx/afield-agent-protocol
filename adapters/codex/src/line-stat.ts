// Line statistics for Codex's native fileChange items, kept as data on the tool item
// (`ext["afield/line_stat"]`) so the turn's diff pill can sum them the way it sums Claude's.
//
// Codex publishes each changed file as a unified diff fragment (`changes[].diff`, usually with
// hunk headers and no file headers). The counts come from that patch text only: a call whose
// diff proves no line counts is `uncounted`, never a guessed zero; a failed call changed
// nothing and is `skipped`; an in-progress call carries no stat yet (its diff may still change).

export type ToolLineStat =
  | { kind: "counted"; added: number; removed: number }
  | { kind: "skipped"; reason: string }
  | { kind: "uncounted"; reason: string };

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Count a unified diff fragment's `+`/`-` body lines.
 *
 * Outside a hunk the `+++`/`---`/`index ` prefixes are file headers, not content; once a hunk
 * header (`@@`) opens the body they are ordinary lines (a removed SQL comment renders as
 * `--- ...`). A bare fragment with no hunk header still counts its prefixed lines.
 */
export function patchLineCounts(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk && (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("index "))) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

/**
 * Line counts for one Codex fileChange item.
 *
 * A completed call's files are summed; any file whose diff yields no countable line makes the
 * whole call `uncounted` (a sum over an unknown part must not read as a complete total).
 */
export function codexFileChangeLineStat(
  status: "completed" | "failed" | "in_progress",
  changes: unknown,
): ToolLineStat | undefined {
  if (status === "in_progress") return undefined;
  if (status !== "completed") return { kind: "skipped", reason: "failed" };
  const list = Array.isArray(changes) ? changes.filter(isRec) : [];
  if (list.length === 0) return { kind: "uncounted", reason: "no_changes" };
  let added = 0;
  let removed = 0;
  for (const change of list) {
    const diff = typeof change.diff === "string" ? change.diff : "";
    if (!diff.trim()) return { kind: "uncounted", reason: "no_diff" };
    const counts = patchLineCounts(diff);
    if (counts.added === 0 && counts.removed === 0) return { kind: "uncounted", reason: "not_a_patch" };
    added += counts.added;
    removed += counts.removed;
  }
  return { kind: "counted", added, removed };
}
