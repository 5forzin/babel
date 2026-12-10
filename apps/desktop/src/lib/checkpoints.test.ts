import assert from "node:assert/strict";
import test from "node:test";
import type { CheckpointStatus } from "./api.ts";
import {
  CHECKPOINT_LIMITS,
  checkpointActionEnabled,
  checkpointActionTitle,
  checkpointAvailabilityAfter,
  checkpointAvailabilityFrom,
  checkpointAvailabilityUnknown,
  createCheckpointAvailability,
  describeRestore,
  draftAfterUndo
} from "./checkpoints.ts";

// Worded differently from the Desktop's own sentence, so that the tests tell the two apart.
const DAEMON_LIMITS = "Local git repositories only. Ignored files and submodules are left alone.";

function status(overrides: Partial<CheckpointStatus> = {}): CheckpointStatus {
  return { supported: true, limits: DAEMON_LIMITS, canUndo: false, canRedo: false, undoCount: 0, redoCount: 0, ...overrides };
}

test("nothing can be undone or redone before the daemon has answered for the viewed session", () => {
  const initial = createCheckpointAvailability();
  assert.deepEqual(initial, {
    sessionId: null,
    supported: false,
    canUndo: false,
    canRedo: false,
    limits: CHECKPOINT_LIMITS,
    reason: null
  });
  for (const action of ["undo", "redo"] as const) {
    assert.equal(checkpointActionEnabled(action, initial, "s1", false), false);
    assert.equal(checkpointActionEnabled(action, initial, null, false), false);
    assert.equal(checkpointActionTitle(action, initial, "s1", false), `Looking for checkpoints… ${CHECKPOINT_LIMITS}`);
  }

  // What is known about one session says nothing about the session that is viewed now.
  const other = checkpointAvailabilityFrom("s1", status({ canUndo: true, canRedo: true, undoCount: 1, redoCount: 1 }));
  assert.equal(checkpointActionEnabled("undo", other, "s1", false), true);
  assert.equal(checkpointActionEnabled("undo", other, "s2", false), false);
  assert.equal(checkpointActionEnabled("redo", other, "s2", false), false);
  assert.equal(checkpointActionTitle("undo", other, "s2", false), `Looking for checkpoints… ${CHECKPOINT_LIMITS}`);
});

test("the status of the daemon decides which action is offered, and every tooltip names the limits", () => {
  const undoable = checkpointAvailabilityFrom("s1", status({ canUndo: true, undoCount: 2, latestUndoPrompt: "Refactor" }));
  assert.deepEqual(undoable, {
    sessionId: "s1",
    supported: true,
    canUndo: true,
    canRedo: false,
    limits: DAEMON_LIMITS,
    reason: null
  });
  assert.equal(checkpointActionEnabled("undo", undoable, "s1", false), true);
  assert.equal(checkpointActionEnabled("redo", undoable, "s1", false), false);
  assert.equal(
    checkpointActionTitle("undo", undoable, "s1", false),
    `Revert the workspace files to how they were before the latest turn that changed them. ${DAEMON_LIMITS}`
  );
  assert.equal(
    checkpointActionTitle("redo", undoable, "s1", false),
    `Nothing to redo: no undone turn of this conversation is left. ${DAEMON_LIMITS}`
  );

  const redoable = checkpointAvailabilityFrom("s1", status({ canRedo: true, redoCount: 1 }));
  assert.equal(checkpointActionEnabled("undo", redoable, "s1", false), false);
  assert.equal(checkpointActionEnabled("redo", redoable, "s1", false), true);
  assert.equal(
    checkpointActionTitle("undo", redoable, "s1", false),
    `Nothing to undo: no turn of this conversation has a checkpoint of the workspace files. ${DAEMON_LIMITS}`
  );
  assert.equal(
    checkpointActionTitle("redo", redoable, "s1", false),
    `Apply the file changes of the turn that was undone last again. ${DAEMON_LIMITS}`
  );

  // While a turn of the session runs, neither action is offered.
  const both = checkpointAvailabilityFrom("s1", status({ canUndo: true, canRedo: true, undoCount: 1, redoCount: 1 }));
  for (const action of ["undo", "redo"] as const) {
    assert.equal(checkpointActionEnabled(action, both, "s1", true), false);
    assert.equal(
      checkpointActionTitle(action, both, "s1", true),
      `Not available while a turn of this conversation is running. ${DAEMON_LIMITS}`
    );
  }
});

test("a session without checkpoints offers neither action and says why", () => {
  const reason = "The workspace is not inside a git work tree.";
  // A daemon that reports stacks for a session it does not support is not believed.
  const unsupported = checkpointAvailabilityFrom("s1", status({ supported: false, reason, canUndo: true, canRedo: true }));
  assert.deepEqual(unsupported, {
    sessionId: "s1",
    supported: false,
    canUndo: false,
    canRedo: false,
    limits: DAEMON_LIMITS,
    reason
  });
  for (const action of ["undo", "redo"] as const) {
    assert.equal(checkpointActionEnabled(action, unsupported, "s1", false), false);
    assert.equal(checkpointActionTitle(action, unsupported, "s1", false), `${reason} ${DAEMON_LIMITS}`);
    assert.equal(checkpointActionTitle(action, unsupported, "s1", true), `${reason} ${DAEMON_LIMITS}`);
  }

  const unexplained = checkpointAvailabilityFrom("s1", status({ supported: false, limits: "" }));
  assert.equal(unexplained.reason, "The workspace of this conversation has no checkpoints.");
  assert.equal(unexplained.limits, CHECKPOINT_LIMITS);

  const unknown = checkpointAvailabilityUnknown("s1");
  assert.equal(checkpointActionEnabled("undo", unknown, "s1", false), false);
  assert.equal(
    checkpointActionTitle("undo", unknown, "s1", false),
    `The Babel daemon did not answer the question whether this conversation has checkpoints. ${CHECKPOINT_LIMITS}`
  );
});

test("an undo or a redo reports what can be done next", () => {
  const before = checkpointAvailabilityFrom("s1", status({ canUndo: true, undoCount: 1 }));
  const undone = checkpointAvailabilityAfter(before, "s1", { canUndo: false, canRedo: true });
  assert.deepEqual(undone, { sessionId: "s1", supported: true, canUndo: false, canRedo: true, limits: DAEMON_LIMITS, reason: null });
  assert.equal(checkpointActionEnabled("undo", undone, "s1", false), false);
  assert.equal(checkpointActionEnabled("redo", undone, "s1", false), true);

  const redone = checkpointAvailabilityAfter(undone, "s1", { canUndo: true, canRedo: false });
  assert.deepEqual([redone.canUndo, redone.canRedo], [true, false]);

  // The limits known for another session are not taken over.
  const elsewhere = checkpointAvailabilityAfter(before, "s2", { canUndo: true, canRedo: true });
  assert.deepEqual(elsewhere, { sessionId: "s2", supported: true, canUndo: true, canRedo: true, limits: CHECKPOINT_LIMITS, reason: null });
});

test("describeRestore sums up the restored files for the toast", () => {
  assert.equal(describeRestore("undo", ["a.txt"]), "Restored 1 file to its state before the turn.");
  assert.equal(describeRestore("undo", ["a.txt", "b.txt"]), "Restored 2 files to their state before the turn.");
  assert.equal(describeRestore("redo", ["a.txt"]), "Restored 1 file to its state after the turn.");
  assert.equal(describeRestore("redo", ["a.txt", "b.txt", "c.txt"]), "Restored 3 files to their state after the turn.");
  assert.equal(describeRestore("undo", []), "The workspace files already were in their state before the turn.");
  assert.equal(describeRestore("redo", []), "The workspace files already were in their state after the turn.");
  assert.equal(
    describeRestore("undo", ["a.txt", "b.txt"], true),
    "Restored 2 files to their state before the turn. Its prompt is back in the composer."
  );
});

test("draftAfterUndo brings the prompt of the reverted turn back only into an empty composer", () => {
  assert.equal(draftAfterUndo("", "Refactor the parser"), "Refactor the parser");
  assert.equal(draftAfterUndo("  \n", "Refactor the parser\nand add tests"), "Refactor the parser\nand add tests");
  assert.equal(draftAfterUndo("half a thought", "Refactor the parser"), "half a thought");
  assert.equal(draftAfterUndo("", "   "), "");
  assert.equal(draftAfterUndo("  ", ""), "  ");
});
