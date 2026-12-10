import type { CheckpointStatus, RedoResult } from "./api";

export type CheckpointAction = "undo" | "redo";

/**
 * What the Desktop knows about undo and redo for one session: whether its workspace has
 * checkpoints at all, and whether a turn can be undone or redone right now.
 */
export interface CheckpointAvailability {
  /** Session the answer is about; null while the daemon has not answered for any. */
  sessionId: string | null;
  supported: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** What checkpoints do not cover. */
  limits: string;
  /** Why the session has no checkpoints; null when it has them. */
  reason: string | null;
}

/** The limits as they are shown until the daemon has named them itself, in the daemon's wording. */
export const CHECKPOINT_LIMITS =
  "Local git repositories only. Files ignored by git and the contents of submodules and nested repositories are not covered.";

export function createCheckpointAvailability(): CheckpointAvailability {
  return { sessionId: null, supported: false, canUndo: false, canRedo: false, limits: CHECKPOINT_LIMITS, reason: null };
}

/** What a status of the daemon says about a session. */
export function checkpointAvailabilityFrom(sessionId: string, status: CheckpointStatus): CheckpointAvailability {
  const supported = status.supported === true;
  return {
    sessionId,
    supported,
    canUndo: supported && status.canUndo === true,
    canRedo: supported && status.canRedo === true,
    limits: status.limits || CHECKPOINT_LIMITS,
    reason: supported ? null : status.reason || "The workspace of this conversation has no checkpoints."
  };
}

/** What is known about a session whose status could not be read. */
export function checkpointAvailabilityUnknown(sessionId: string): CheckpointAvailability {
  return {
    ...createCheckpointAvailability(),
    sessionId,
    reason: "The Babel daemon did not answer the question whether this conversation has checkpoints."
  };
}

/** The availability after an undo or a redo of a session, which reports what can be done next. */
export function checkpointAvailabilityAfter(
  previous: CheckpointAvailability,
  sessionId: string,
  result: Pick<RedoResult, "canUndo" | "canRedo">
): CheckpointAvailability {
  return {
    sessionId,
    supported: true,
    canUndo: result.canUndo === true,
    canRedo: result.canRedo === true,
    limits: previous.sessionId === sessionId ? previous.limits : CHECKPOINT_LIMITS,
    reason: null
  };
}

/**
 * True when `action` can be offered for the viewed session: what is known is about that session,
 * a turn of it can be undone or redone, and none is running.
 */
export function checkpointActionEnabled(
  action: CheckpointAction,
  availability: CheckpointAvailability,
  sessionId: string | null,
  turnRunning: boolean
): boolean {
  if (turnRunning || sessionId === null || availability.sessionId !== sessionId || !availability.supported) return false;
  return action === "undo" ? availability.canUndo : availability.canRedo;
}

/** The tooltip of an action: what it does, or why it cannot be used, followed by the limits. */
export function checkpointActionTitle(
  action: CheckpointAction,
  availability: CheckpointAvailability,
  sessionId: string | null,
  turnRunning: boolean
): string {
  if (sessionId === null || availability.sessionId !== sessionId) return `Looking for checkpoints… ${CHECKPOINT_LIMITS}`;
  if (!availability.supported) return `${availability.reason ?? "This conversation has no checkpoints."} ${availability.limits}`;
  if (turnRunning) return `Not available while a turn of this conversation is running. ${availability.limits}`;
  if (action === "undo") {
    return availability.canUndo
      ? `Revert the workspace files to how they were before the latest turn that changed them. ${availability.limits}`
      : `Nothing to undo: no turn of this conversation has a checkpoint of the workspace files. ${availability.limits}`;
  }
  return availability.canRedo
    ? `Apply the file changes of the turn that was undone last again. ${availability.limits}`
    : `Nothing to redo: no undone turn of this conversation is left. ${availability.limits}`;
}

/**
 * One sentence on what an undo or a redo did to the workspace files, for the toast. With
 * `promptRestored` it adds that the prompt of the reverted turn is in the composer again.
 */
export function describeRestore(action: CheckpointAction, changedFiles: readonly string[], promptRestored = false): string {
  const side = action === "undo" ? "before" : "after";
  const count = changedFiles.length;
  const files =
    count === 0
      ? `The workspace files already were in their state ${side} the turn.`
      : count === 1
        ? `Restored 1 file to its state ${side} the turn.`
        : `Restored ${count} files to their state ${side} the turn.`;
  return promptRestored ? `${files} Its prompt is back in the composer.` : files;
}

/**
 * The composer draft after an undo: the prompt of the reverted turn, to edit or send again, when
 * the composer was empty. A draft that is being written is never replaced.
 */
export function draftAfterUndo(draft: string, restoredPrompt: string): string {
  return draft.trim() === "" && restoredPrompt.trim() !== "" ? restoredPrompt : draft;
}
