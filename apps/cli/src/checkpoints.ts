import type { CheckpointStatus } from "@babel-harness/daemon";

/** Files named in the summary of an undo or a redo; the rest is counted. */
const LISTED_FILES = 8;
/** Longest prompt that is put back into the input line after an undo. */
const INPUT_LINE_MAX_CHARS = 2000;
/** Lines of a reverted turn's prompt that are printed. */
const PROMPT_PREVIEW_LINES = 12;
/** Characters of one printed line of that prompt. */
const PROMPT_PREVIEW_LINE_CHARS = 200;

/**
 * Why `/undo` or `/redo` cannot do anything for a session right now, as the lines to print: the
 * reason, and for a session without checkpoints what checkpoints cover. Null when it can.
 */
export function describeUnavailable(action: "undo" | "redo", status: CheckpointStatus): string[] | null {
  if (!status.supported) {
    return [`/${action} is not available for this session: ${status.reason ?? "its workspace has no checkpoints."}`, status.limits];
  }
  if (action === "undo" && !status.canUndo) {
    return ["Nothing to undo: no turn of this conversation has a checkpoint of the workspace files."];
  }
  if (action === "redo" && !status.canRedo) {
    return ["Nothing to redo: no undone turn of this conversation is left."];
  }
  return null;
}

/** One sentence on what an undo or a redo did to the workspace files. */
export function describeRestore(action: "undo" | "redo", changedFiles: string[]): string {
  const side = action === "undo" ? "before" : "after";
  const count = changedFiles.length;
  if (count === 0) return `The workspace files already were in their state ${side} the turn; none was changed.`;
  return count === 1
    ? `Restored 1 file to its state ${side} the turn.`
    : `Restored ${count} files to their state ${side} the turn.`;
}

/** The changed files on one line: the first of them by name, the others as a count. */
export function listChangedFiles(changedFiles: string[]): string {
  const listed = changedFiles.slice(0, LISTED_FILES).join(", ");
  const rest = changedFiles.length - LISTED_FILES;
  return rest > 0 ? `${listed} and ${rest} more` : listed;
}

/**
 * The prompt of a reverted turn as it can be put back into the input line, where the user edits it
 * or sends it again. Null for a prompt the line editor cannot hold: one of several lines, or a
 * very long one.
 */
export function promptForInputLine(prompt: string): string | null {
  const text = prompt.trim();
  if (!text || /[\r\n]/.test(text) || text.length > INPUT_LINE_MAX_CHARS) return null;
  return text;
}

/** The first lines of a reverted turn's prompt, each cut to a readable length, for printing. */
export function previewPrompt(prompt: string): string[] {
  const lines = prompt.trim().split(/\r?\n/);
  const shown = lines
    .slice(0, PROMPT_PREVIEW_LINES)
    .map((line) => (line.length > PROMPT_PREVIEW_LINE_CHARS ? `${line.slice(0, PROMPT_PREVIEW_LINE_CHARS)}…` : line));
  const rest = lines.length - shown.length;
  if (rest > 0) shown.push(`… (${rest} more ${rest === 1 ? "line" : "lines"})`);
  return shown;
}
