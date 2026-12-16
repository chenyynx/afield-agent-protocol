// Line statistics for file-editing tools, kept as data on the tool item (`ext["afield/line_stat"]`).
//
// Three states, never a guessed zero: `counted` (added/removed lines), `skipped` (a case the product decided not
// to count, such as a failed call or a Write that updated an existing file) and `uncounted` (a shape whose line
// counts cannot be derived, such as a notebook edit or an edit too large to diff here).

export type ToolLineStat =
  | { kind: "counted"; added: number; removed: number }
  | { kind: "skipped"; reason: string }
  | { kind: "uncounted"; reason: string };

/** Longest-common-subsequence table cells we are willing to fill; beyond it the counts are not derived. */
const MAX_LCS_CELLS = 1_000_000;

function lines(text: string): string[] {
  const out = text.split("\n");
  // A trailing newline does not start another line.
  if (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

function lcsLength(a: readonly string[], b: readonly string[]): number | null {
  if (a.length * b.length > MAX_LCS_CELLS) return null;
  const width = b.length + 1;
  let prev = new Uint32Array(width);
  let cur = new Uint32Array(width);
  for (let i = 1; i <= a.length; i += 1) {
    cur.fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[b.length]!;
}

function countEdit(oldText: string, newText: string): ToolLineStat {
  const a = lines(oldText);
  const b = lines(newText);
  const common = lcsLength(a, b);
  if (common === null) return { kind: "uncounted", reason: "too_large" };
  return { kind: "counted", added: b.length - common, removed: a.length - common };
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Line counts for one file-editing tool call. `result` is the structured tool result when the runtime gave one;
 * `ok` says whether the call succeeded (a failed call changes nothing and is skipped).
 */
export function toolLineStat(name: string, input: unknown, result: unknown, ok: boolean): ToolLineStat | undefined {
  if (name !== "Edit" && name !== "MultiEdit" && name !== "Write" && name !== "NotebookEdit") return undefined;
  if (!ok) return { kind: "skipped", reason: "failed" };
  if (name === "NotebookEdit") return { kind: "uncounted", reason: "notebook_edit" };
  const i = isRec(input) ? input : {};
  const r = isRec(result) ? result : {};
  if (name === "Write") {
    // Without the runtime's own kind a Write may have created or replaced the file; never guess which.
    if (r.type === "update") return { kind: "skipped", reason: "write_update" };
    if (r.type !== "create") return { kind: "uncounted", reason: "unknown_write_kind" };
    if (typeof i.content !== "string") return { kind: "uncounted", reason: "no_content" };
    return { kind: "counted", added: lines(i.content).length, removed: 0 };
  }
  if (name === "Edit") {
    if (typeof i.old_string !== "string" || typeof i.new_string !== "string") return { kind: "uncounted", reason: "no_strings" };
    return countEdit(i.old_string, i.new_string);
  }
  const edits = Array.isArray(i.edits) ? i.edits : [];
  if (edits.length === 0) return { kind: "uncounted", reason: "no_edits" };
  let added = 0;
  let removed = 0;
  const oldTexts: string[] = [];
  const newTexts: string[] = [];
  for (const edit of edits) {
    if (!isRec(edit) || typeof edit.old_string !== "string" || typeof edit.new_string !== "string") {
      return { kind: "uncounted", reason: "no_strings" };
    }
    const oldText = edit.old_string;
    const newText = edit.new_string;
    // Edits apply in order to one file. When a later edit touches text an earlier one produced or replaced, the
    // per-edit counts overlap and their sum would overcount, so the whole call stays uncounted.
    const overlaps = oldTexts.some((o) => o.includes(oldText)) || newTexts.some((n) => n.includes(oldText) || n === newText);
    if (overlaps) return { kind: "uncounted", reason: "overlapping_edits" };
    const stat = countEdit(oldText, newText);
    if (stat.kind !== "counted") return stat;
    added += stat.added;
    removed += stat.removed;
    oldTexts.push(oldText);
    newTexts.push(newText);
  }
  return { kind: "counted", added, removed };
}
