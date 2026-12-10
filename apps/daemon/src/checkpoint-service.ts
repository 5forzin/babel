import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** Undo checkpoints kept per session and repository; older ones are pruned together with their refs. */
export const MAX_UNDO_CHECKPOINTS = 30;

/** What checkpoints do not cover, as every client is told. */
export const CHECKPOINT_LIMITS =
  "Local git repositories only. Files ignored by git and the contents of submodules and nested repositories are not covered.";

const REF_NAMESPACE = "refs/babel/checkpoints";
const NOTICE_PREFIX = "[Workspace notice]";
/** Longest excerpt of a turn's prompt quoted in the notice the model is given. */
const NOTICE_PROMPT_CHARS = 120;
/** Mode of a tree entry that names a commit of another repository: a submodule or a nested repository. */
const GITLINK_MODE = "160000";
/** A session id becomes one component of a ref name. */
const REF_SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const GIT_TIMEOUT_MS = 30_000;
/** `git add -A` hashes every file that changed since the index was written, however large. */
const SNAPSHOT_TIMEOUT_MS = 60_000;
const RESTORE_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

const GIT_ARGS = [
  "-c",
  "core.fsmonitor=false",
  // A split index would leave shared index files behind in the repository's git directory.
  "-c",
  "core.splitIndex=false",
  // A snapshot must not fail on a line-ending conversion the user asked git to refuse.
  "-c",
  "core.safecrlf=false",
  "-c",
  "core.longpaths=true",
  "--no-optional-locks"
];

/** Variables that would point git at another repository, index or object store than the workspace's. */
const REPOSITORY_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX"
]);

/** Identity of the checkpoint commits, so that none depends on the git configuration of the machine. */
const CHECKPOINT_IDENTITY = {
  GIT_AUTHOR_NAME: "Babel Checkpoints",
  GIT_AUTHOR_EMAIL: "checkpoints@babel.invalid",
  GIT_COMMITTER_NAME: "Babel Checkpoints",
  GIT_COMMITTER_EMAIL: "checkpoints@babel.invalid"
};

export type CheckpointErrorCode =
  | "checkpoints_unsupported"
  | "nothing_to_undo"
  | "nothing_to_redo"
  | "checkpoint_missing"
  | "restore_blocked";

/** A request the checkpoints of a session cannot serve. The HTTP API answers it with 400. */
export class CheckpointError extends Error {
  readonly statusCode = 400;
  constructor(
    readonly code: CheckpointErrorCode,
    message: string
  ) {
    super(message);
    this.name = "CheckpointError";
  }
}

/** The session whose checkpoints are meant, and the workspace they are taken of. */
export interface CheckpointTarget {
  sessionId: string;
  workspaceDir: string;
  /** Node the workspace is on. Only "local" has checkpoints. */
  nodeId: string;
  /**
   * True for the session a subagent runs in. Such a session takes no checkpoints of its own: it is
   * not shown as a conversation, and the turn that started the subagent takes one before it runs.
   */
  subagent?: boolean;
}

export interface CheckpointStatus {
  supported: boolean;
  /** Why the session has no checkpoints; set when `supported` is false. */
  reason?: string;
  limits: string;
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  /** Prompt of the turn the next undo reverts. */
  latestUndoPrompt?: string;
}

export interface RedoResult {
  ok: true;
  /** Ordinal, among the session's checkpoints, of the turn that was reverted or reapplied. */
  seq: number;
  /** Files written or removed, as paths relative to the repository root. */
  changedFiles: string[];
  canUndo: boolean;
  canRedo: boolean;
}

export interface UndoResult extends RedoResult {
  /** Prompt of the reverted turn, for the user to edit or send again. */
  restoredPrompt: string;
}

/** The checkpoint of one turn. */
export interface TurnCheckpoint {
  /**
   * Takes the checkpoint unless this turn has one already. Never rejects: a turn goes on without a
   * checkpoint when none can be taken.
   */
  capture(): Promise<void>;
  /**
   * Ends the turn. Its checkpoint is kept when the turn changed files, which empties the redo
   * stack, and dropped when it changed none. Never rejects.
   */
  finalize(): Promise<void>;
}

/** One entry of `git diff-tree -r` between two trees. */
export interface TreeChange {
  /** "A" when only the second tree has the path, "D" when only the first has it, else "M" or "T". */
  status: string;
  /** Mode of the entry in the first tree; "000000" when it has none. */
  oldMode: string;
  /** Mode of the entry in the second tree; "000000" when it has none. */
  newMode: string;
  /** Path relative to the repository root, with forward slashes. */
  path: string;
}

/** Parses the output of `git diff-tree -r --no-renames -z <tree> <tree>`. */
export function parseRawTreeDiff(output: string): TreeChange[] {
  const fields = output.split("\0");
  const changes: TreeChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(fields[i]);
    if (!meta || !fields[i + 1]) throw new Error(`Unexpected git diff-tree output: ${JSON.stringify(fields[i])}`);
    changes.push({ oldMode: meta[1], newMode: meta[2], status: meta[3], path: fields[i + 1] });
  }
  return changes;
}

interface Repository {
  /** Top-level directory of the work tree. */
  root: string;
  /** Index of the work tree; in a linked worktree it is not `<root>/.git/index`. */
  indexPath: string;
}

type Resolution = { supported: true; repo: Repository } | { supported: false; reason: string };

interface CheckpointRow {
  id: string;
  sessionId: string;
  /** Ordinal of the turn among the session's checkpoints. */
  seq: number;
  stack: "undo" | "redo";
  refName: string;
  /**
   * On the undo stack the tree the workspace had before the turn, on the redo stack the tree it
   * had when the turn was undone.
   */
  treeSha: string;
  promptText: string;
  repoRoot: string;
}

/** A turn that began and has not been finalized yet. */
interface ActiveTurn {
  /** Settles when the turn has been finalized. Never rejects. */
  ended: Promise<void>;
  finalizing: boolean;
}

class GitCommandError extends Error {
  constructor(
    args: string[],
    detail: string,
    /** True when git could not be started at all. */
    readonly notStarted: boolean
  ) {
    super(`git ${args[0]} failed: ${detail}`);
    this.name = "GitCommandError";
  }
}

/** A restore that failed. `rolledBack` tells whether the files are back as they were before it. */
class RestoreError extends Error {
  constructor(
    message: string,
    readonly rolledBack: boolean
  ) {
    super(message);
    this.name = "RestoreError";
  }
}

function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!REPOSITORY_ENV.has(name.toUpperCase())) env[name] = value;
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

interface GitRunOptions {
  env?: Record<string, string>;
  /** Written to the standard input of git. */
  input?: string;
  timeoutMs?: number;
  /** Exit codes other than 0 that are an answer rather than a failure. */
  acceptExitCodes?: number[];
}

function runGit(cwd: string, args: string[], options: GitRunOptions = {}): Promise<{ stdout: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
    const child = execFile(
      "git",
      [...GIT_ARGS, ...args],
      { cwd, env: gitEnv(options.env), encoding: "utf8", timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, exitCode: 0 });
        const exitCode = typeof error.code === "number" ? error.code : null;
        if (exitCode !== null && options.acceptExitCodes?.includes(exitCode)) return resolve({ stdout, exitCode });
        // git reports over several lines; the detail becomes part of one sentence.
        const detail = error.killed
          ? `no result after ${timeoutMs} ms`
          : stderr.trim().replace(/\s*\r?\n\s*/g, " ") || error.message;
        reject(new GitCommandError(args, detail, exitCode === null && !error.killed));
      }
    );
    // git may exit without reading all of its input; the exit code then tells what happened.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

function tempIndexPath(): string {
  return path.join(os.tmpdir(), `babel-checkpoint-index-${crypto.randomBytes(8).toString("hex")}`);
}

async function removeTempIndex(indexPath: string): Promise<void> {
  // git leaves "<index>.lock" behind when it is stopped while it writes the index.
  for (const file of [indexPath, `${indexPath}.lock`]) {
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

/** Key under which two spellings of one directory compare equal. */
function pathKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `candidate` is `dir` or lies inside it. */
function isInsideOrSame(dir: string, candidate: string): boolean {
  const rel = path.relative(pathKey(dir), pathKey(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Absolute path of a repository-relative path; refuses one that would leave the repository. */
function resolveInRepository(repo: Repository, relPath: string): string {
  const resolved = path.resolve(repo.root, ...relPath.split("/"));
  if (pathKey(resolved) === pathKey(repo.root) || !isInsideOrSame(repo.root, resolved)) {
    throw new Error(`Path leaves the repository: ${relPath}`);
  }
  return resolved;
}

function checkpointRef(sessionId: string, stack: "undo" | "redo", seq: number): string {
  return stack === "undo" ? `${REF_NAMESPACE}/${sessionId}/${seq}` : `${REF_NAMESPACE}/${sessionId}/redo/${seq}`;
}

function checkpointMessage(sessionId: string, stack: "undo" | "redo", seq: number): string {
  return `babel-checkpoint:${sessionId}:${stack === "undo" ? "" : "redo/"}${seq}`;
}

function describeTurn(prompt: string): string {
  const line = prompt.replace(/\s+/g, " ").trim();
  if (!line) return "an earlier turn";
  const excerpt = line.length > NOTICE_PROMPT_CHARS ? `${line.slice(0, NOTICE_PROMPT_CHARS)}…` : line;
  return `the earlier turn that began with "${excerpt}"`;
}

function undoNotice(prompt: string): string {
  return (
    `${NOTICE_PREFIX} The workspace files were reverted to their state before ${describeTurn(prompt)}. ` +
    "File changes made from that turn onward are no longer on disk."
  );
}

function redoNotice(prompt: string, laterTurnsStillReverted: boolean): string {
  return (
    `${NOTICE_PREFIX} The workspace files were restored to their state after ${describeTurn(prompt)}.` +
    (laterTurnsStillReverted ? " File changes made by later turns are still reverted." : "")
  );
}

function toRow(r: Record<string, unknown>): CheckpointRow {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    seq: Number(r.seq),
    stack: r.stack === "redo" ? "redo" : "undo",
    refName: String(r.ref_name),
    treeSha: String(r.tree_sha),
    promptText: String(r.prompt_text ?? ""),
    repoRoot: String(r.repo_root)
  };
}

/**
 * Checkpoints of the files of a session's workspace, one per turn that changed any, and undo and
 * redo over them.
 *
 * A checkpoint is a commit of the whole work tree, written to the workspace's own git repository
 * under `refs/babel/checkpoints/<sessionId>/` from a private copy of the index. The index the
 * user stages into, HEAD, the branches and the history are never written. Every tracked file and
 * every untracked file git does not ignore is covered; ignored files are in no checkpoint and no
 * restore touches them.
 *
 * The entries of a session form two stacks, kept in `session_checkpoints`. The undo stack holds,
 * per turn, the tree from before that turn. Undoing a turn restores that tree and moves the entry
 * to the redo stack, where it holds the tree that was replaced; redoing moves it back the same
 * way. A turn that changes files empties the redo stack.
 */
export class CheckpointService {
  /** The turn in flight per session. */
  private readonly turns = new Map<string, ActiveTurn>();
  /** Per repository, the end of the work queued on it: snapshots and restores never overlap. */
  private readonly queues = new Map<string, Promise<void>>();
  private closed = false;
  private readonly maxUndoCheckpoints: number;

  constructor(
    private readonly db: DatabaseSync,
    options: { maxUndoCheckpoints?: number } = {}
  ) {
    this.maxUndoCheckpoints = Math.max(1, options.maxUndoCheckpoints ?? MAX_UNDO_CHECKPOINTS);
  }

  /**
   * Opens the checkpoint of a turn that is about to run. Nothing is written until `capture` is
   * called; `finalize` must be called when the turn has ended, however it ended.
   */
  beginTurn(target: CheckpointTarget & { prompt: string }): TurnCheckpoint {
    // After an abort the next turn may begin while the aborted one still winds down.
    const previous = this.turns.get(target.sessionId);
    let release = (): void => {};
    const turn: ActiveTurn = {
      ended: new Promise<void>((resolve) => {
        release = resolve;
      }),
      finalizing: false
    };
    this.turns.set(target.sessionId, turn);

    let captured: Promise<{ row: CheckpointRow; repo: Repository } | null> | null = null;
    let finalized = false;
    return {
      capture: async () => {
        captured ??= this.capture(target, previous);
        await captured;
      },
      finalize: async () => {
        if (finalized) return;
        finalized = true;
        turn.finalizing = true;
        try {
          const checkpoint = captured ? await captured : null;
          if (checkpoint) await this.settle(checkpoint.row, checkpoint.repo);
        } catch (err) {
          this.warn(`the checkpoint of a turn of session ${target.sessionId} was not settled`, err);
        } finally {
          if (this.turns.get(target.sessionId) === turn) this.turns.delete(target.sessionId);
          release();
        }
      }
    };
  }

  /** What undo and redo can do for the session right now. Reads only. */
  async status(target: CheckpointTarget): Promise<CheckpointStatus> {
    const none = { limits: CHECKPOINT_LIMITS, canUndo: false, canRedo: false, undoCount: 0, redoCount: 0 };
    const resolution = await this.resolve(target);
    if (!resolution.supported) return { supported: false, reason: resolution.reason, ...none };

    // A turn that just ended may still be deciding whether its checkpoint is kept.
    const turn = this.turns.get(target.sessionId);
    if (turn?.finalizing) await turn.ended;

    const { undo, redo } = this.stacks(target.sessionId, resolution.repo);
    const latest = undo[undo.length - 1];
    return {
      supported: true,
      limits: CHECKPOINT_LIMITS,
      canUndo: undo.length > 0,
      canRedo: redo.length > 0,
      undoCount: undo.length,
      redoCount: redo.length,
      ...(latest ? { latestUndoPrompt: latest.promptText } : {})
    };
  }

  /**
   * Reverts the workspace files to the checkpoint of the latest turn that still has one, and keeps
   * the replaced state for `redo`.
   */
  async undo(target: CheckpointTarget): Promise<UndoResult> {
    await this.turns.get(target.sessionId)?.ended;
    const repo = await this.requireRepository(target);
    return this.exclusive(repo, async () => {
      const stacks = this.stacks(target.sessionId, repo);
      await this.discard(repo, stacks.stale);
      const entry = stacks.undo[stacks.undo.length - 1];
      if (!entry) {
        throw new CheckpointError(
          "nothing_to_undo",
          "Nothing to undo: no turn of this conversation has a checkpoint of the workspace files."
        );
      }
      const changedFiles = await this.restoreEntry(repo, target, entry, undoNotice(entry.promptText));
      return {
        ok: true,
        seq: entry.seq,
        restoredPrompt: entry.promptText,
        changedFiles,
        ...this.availability(target.sessionId, repo)
      };
    });
  }

  /** Reapplies the turn that was undone last, and keeps the replaced state for `undo`. */
  async redo(target: CheckpointTarget): Promise<RedoResult> {
    await this.turns.get(target.sessionId)?.ended;
    const repo = await this.requireRepository(target);
    return this.exclusive(repo, async () => {
      const stacks = this.stacks(target.sessionId, repo);
      await this.discard(repo, stacks.stale);
      // The turn undone last is the earliest of the undone ones.
      const entry = stacks.redo[0];
      if (!entry) {
        throw new CheckpointError("nothing_to_redo", "Nothing to redo: no undone turn of this conversation is left.");
      }
      const notice = redoNotice(entry.promptText, stacks.redo.length > 1);
      const changedFiles = await this.restoreEntry(repo, target, entry, notice);
      return { ok: true, seq: entry.seq, changedFiles, ...this.availability(target.sessionId, repo) };
    });
  }

  /** The line the next turn of the session tells the model about an undo or a redo, if one is due. */
  pendingNotice(sessionId: string): string | null {
    const row = this.db.prepare("SELECT workspace_reverted_notice FROM sessions WHERE id = ?").get(sessionId) as
      | { workspace_reverted_notice: string | null }
      | undefined;
    return row?.workspace_reverted_notice || null;
  }

  /** Marks `notice` as told. A notice that an undo or a redo replaced since stays due. */
  clearNotice(sessionId: string, notice: string): void {
    this.db
      .prepare("UPDATE sessions SET workspace_reverted_notice = NULL WHERE id = ? AND workspace_reverted_notice = ?")
      .run(sessionId, notice);
  }

  /**
   * Removes every checkpoint ref of a session from the repository of its workspace and from any
   * other repository its checkpoints were taken in. Synchronous, for a session that is about to be
   * deleted; the rows are deleted with the session.
   */
  deleteSessionRefs(sessionId: string, workspaceDir: string): void {
    if (!REF_SAFE_SESSION_ID.test(sessionId)) return;
    const recorded = this.db
      .prepare("SELECT DISTINCT repo_root FROM session_checkpoints WHERE session_id = ?")
      .all(sessionId) as Array<{ repo_root: string }>;
    const dirs = new Map<string, string>();
    for (const dir of [...recorded.map((row) => row.repo_root), workspaceDir]) dirs.set(pathKey(dir), dir);

    for (const dir of dirs.values()) {
      const options = { cwd: dir, env: gitEnv(), encoding: "utf8" as const, timeout: GIT_TIMEOUT_MS, windowsHide: true };
      try {
        const refs = execFileSync(
          "git",
          [...GIT_ARGS, "for-each-ref", "--format=%(refname)", `${REF_NAMESPACE}/${sessionId}/`],
          { ...options, stdio: ["ignore", "pipe", "ignore"] }
        )
          .split(/\r?\n/)
          .filter(Boolean);
        if (refs.length === 0) continue;
        execFileSync("git", [...GIT_ARGS, "update-ref", "--stdin"], {
          ...options,
          input: refs.map((ref) => `delete ${ref}\n`).join(""),
          stdio: ["pipe", "ignore", "ignore"]
        });
      } catch {
        // Not a git repository, or one that is gone: it holds no ref to remove.
      }
    }
  }

  /** Stops taking and settling checkpoints and waits for the git work in flight. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.queues.values());
  }

  private async capture(
    target: CheckpointTarget & { prompt: string },
    previous: ActiveTurn | undefined
  ): Promise<{ row: CheckpointRow; repo: Repository } | null> {
    try {
      await previous?.ended;
      if (this.closed) return null;
      const resolution = await this.resolve(target);
      if (!resolution.supported) return null;
      const { repo } = resolution;
      return await this.exclusive(repo, async () => {
        if (this.closed) return null;
        // Redo entries older than an undo entry were left by a turn that never finished.
        await this.discard(repo, this.stacks(target.sessionId, repo).stale);

        const latest = this.db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM session_checkpoints WHERE session_id = ?")
          .get(target.sessionId) as { seq: number };
        const row: CheckpointRow = {
          id: `ckpt_${crypto.randomBytes(6).toString("hex")}`,
          sessionId: target.sessionId,
          seq: Number(latest.seq) + 1,
          stack: "undo",
          refName: "",
          treeSha: await this.snapshotTree(repo),
          promptText: target.prompt,
          repoRoot: repo.root
        };
        row.refName = checkpointRef(row.sessionId, "undo", row.seq);
        await this.writeRef(repo, row.refName, row.treeSha, checkpointMessage(row.sessionId, "undo", row.seq));
        try {
          // Stored at once, so a turn the daemon does not survive can still be undone afterwards.
          this.db
            .prepare(
              `INSERT INTO session_checkpoints
                 (id, session_id, seq, stack, ref_name, tree_sha, prompt_text, repo_root, created_at)
               VALUES (?, ?, ?, 'undo', ?, ?, ?, ?, ?)`
            )
            .run(row.id, row.sessionId, row.seq, row.refName, row.treeSha, row.promptText, row.repoRoot, new Date().toISOString());
        } catch (err) {
          await this.deleteRefs(repo, [row.refName]);
          throw err;
        }
        return { row, repo };
      });
    } catch (err) {
      this.warn(`no checkpoint was taken for a turn of session ${target.sessionId}`, err);
      return null;
    }
  }

  /** Decides after a turn whether its checkpoint is kept. */
  private async settle(row: CheckpointRow, repo: Repository): Promise<void> {
    // A checkpoint left undecided counts as kept when the daemon starts again.
    if (this.closed) return;
    await this.exclusive(repo, async () => {
      if (this.closed) return;
      const stored = this.db.prepare("SELECT stack FROM session_checkpoints WHERE id = ?").get(row.id) as
        | { stack: string }
        | undefined;
      // Gone with its session, or undone already because the turn was aborted first.
      if (stored?.stack !== "undo") return;

      let changed = true;
      try {
        changed = (await this.snapshotTree(repo)) !== row.treeSha;
      } catch (err) {
        this.warn(`the workspace of session ${row.sessionId} could not be compared with its checkpoint, which is kept`, err);
      }
      if (!changed) {
        await this.discard(repo, [row]);
        return;
      }
      const { undo, redo, stale } = this.stacks(row.sessionId, repo);
      const overflow = undo.slice(0, Math.max(0, undo.length - this.maxUndoCheckpoints));
      await this.discard(repo, [...redo, ...stale, ...overflow]);
    });
  }

  /**
   * Restores the tree of `entry` and moves the entry to the other stack, where it holds the tree
   * that was replaced. Resolves with the files that were written or removed.
   */
  private async restoreEntry(
    repo: Repository,
    target: CheckpointTarget,
    entry: CheckpointRow,
    notice: string
  ): Promise<string[]> {
    try {
      await runGit(repo.root, ["cat-file", "-e", `${entry.treeSha}^{tree}`]);
    } catch {
      await this.discard(repo, [entry]);
      throw new CheckpointError(
        "checkpoint_missing",
        "The checkpoint of that turn is no longer in the git repository of the workspace and was discarded."
      );
    }

    const toStack = entry.stack === "undo" ? "redo" : "undo";
    const refName = checkpointRef(entry.sessionId, toStack, entry.seq);
    let replacedTree: string;
    try {
      replacedTree = await this.snapshotTree(repo);
    } catch (err) {
      // Without that record the restore could not be taken back, so it does not start.
      throw new Error(
        `The workspace files were left as they are: their current state could not be recorded first (${
          err instanceof Error ? err.message : String(err)
        }).`
      );
    }
    await this.writeRef(repo, refName, replacedTree, checkpointMessage(entry.sessionId, toStack, entry.seq));

    let changedFiles: string[];
    try {
      changedFiles = await this.restoreTree(repo, replacedTree, entry.treeSha, target.workspaceDir);
    } catch (err) {
      if (err instanceof RestoreError && !err.rolledBack) {
        // The ref stays: it is the only copy of the files as they were before the attempt.
        throw new RestoreError(
          `${err.message} The files as they were before the attempt are kept in the commit ${refName} of the workspace's git repository.`,
          false
        );
      }
      await this.deleteRefs(repo, [refName]);
      throw err;
    }

    let moved = false;
    this.db.exec("BEGIN");
    try {
      moved =
        this.db
          .prepare("UPDATE session_checkpoints SET stack = ?, ref_name = ?, tree_sha = ? WHERE id = ? AND stack = ?")
          .run(toStack, refName, replacedTree, entry.id, entry.stack).changes > 0;
      if (moved) {
        this.db.prepare("UPDATE sessions SET workspace_reverted_notice = ? WHERE id = ?").run(notice, entry.sessionId);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    // Without its row the session was deleted meanwhile, and nothing may keep a ref of it.
    await this.deleteRefs(repo, moved ? [entry.refName] : [entry.refName, refName]);
    return changedFiles;
  }

  /**
   * Makes the work tree, which is at `fromTree`, match `toTree` by writing and removing only the
   * paths that differ. Either every path is restored or the files are put back as they were.
   */
  private async restoreTree(repo: Repository, fromTree: string, toTree: string, workspaceDir: string): Promise<string[]> {
    const { stdout } = await runGit(repo.root, ["diff-tree", "-r", "--no-renames", "-z", fromTree, toTree]);
    // The files of a submodule or a nested repository belong to that repository.
    const changes = parseRawTreeDiff(stdout).filter(
      (change) => change.oldMode !== GITLINK_MODE && change.newMode !== GITLINK_MODE
    );

    // A path only one of the trees has may be an ignored file that was tracked for a while. Such a
    // file is not removed, and one that is on disk is not overwritten: no snapshot holds it.
    const ignored = await this.ignoredPaths(
      repo,
      changes.filter((change) => change.status === "A" || change.status === "D").map((change) => change.path)
    );
    const removals: string[] = [];
    const creations: string[] = [];
    const rewrites: string[] = [];
    for (const change of changes) {
      if (change.status === "D") {
        if (!ignored.has(change.path)) removals.push(change.path);
      } else if (change.status === "A") {
        if (!ignored.has(change.path) || !(await pathExists(resolveInRepository(repo, change.path)))) {
          creations.push(change.path);
        }
      } else {
        rewrites.push(change.path);
      }
    }

    // git clears whatever is in the way of a file it writes. Something that no snapshot holds would
    // be lost that way, so the restore is refused before it changes anything.
    const blocked = await obstructedPaths(repo, [...creations, ...rewrites], removals);
    if (blocked.length > 0) {
      throw new CheckpointError(
        "restore_blocked",
        `The workspace files were left as they are: ${quotePaths(blocked)} cannot be restored while files that no checkpoint ` +
          `covers are in ${blocked.length === 1 ? "its" : "their"} place. Move those files away and try again.`
      );
    }
    // A file another program holds open is the usual reason a restore cannot finish on Windows.
    const inUse = await pathsInUse(repo, [...removals, ...rewrites]);
    if (inUse.length > 0) {
      throw new CheckpointError(
        "restore_blocked",
        `The workspace files were left as they are: ${quotePaths(inUse)} ${inUse.length === 1 ? "is" : "are"} in use by ` +
          "another program. Close that program and try again."
      );
    }

    try {
      await this.applyTree(repo, toTree, removals, [...creations, ...rewrites], workspaceDir);
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      let rollbackCause = "";
      try {
        await this.applyTree(repo, fromTree, creations, [...removals, ...rewrites], workspaceDir);
      } catch (rollbackErr) {
        rollbackCause = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      }
      // A file that could not be written, one that is locked for instance, cannot be written back
      // either although it never changed. What counts is whether the files are as they were.
      const rolledBack =
        rollbackCause === "" ||
        (await this.snapshotTree(repo).then(
          (tree) => tree === fromTree,
          () => false
        ));
      if (rolledBack) {
        throw new RestoreError(`The workspace files could not be restored and were left as they were: ${cause}`, true);
      }
      throw new RestoreError(
        `The workspace files could not be restored (${cause}), and putting them back as they were failed too (${rollbackCause}).`,
        false
      );
    }
    return [...removals, ...creations, ...rewrites].sort();
  }

  /**
   * Removes `removals` from the work tree and writes `writes` as they are in `tree`. Every path is
   * attempted; the call rejects afterwards when one of them failed.
   */
  private async applyTree(
    repo: Repository,
    tree: string,
    removals: string[],
    writes: string[],
    workspaceDir: string
  ): Promise<void> {
    const failures: string[] = [];
    // Removals come first: a file may have to give way to a directory of the same name.
    for (const relPath of removals) {
      try {
        await removeFile(resolveInRepository(repo, relPath));
      } catch (err) {
        failures.push(`${relPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const relPath of removals) {
      await removeEmptyParents(repo, relPath, workspaceDir);
    }

    if (writes.length > 0) {
      // checkout-index writes files as a checkout would: modes, symbolic links, line endings, filters.
      const tempIndex = tempIndexPath();
      const env = { GIT_INDEX_FILE: tempIndex };
      try {
        await runGit(repo.root, ["read-tree", tree], { env });
        await runGit(repo.root, ["checkout-index", "-f", "-z", "--stdin"], {
          env,
          input: writes.map((relPath) => `${relPath}\0`).join(""),
          timeoutMs: RESTORE_TIMEOUT_MS
        });
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      } finally {
        await removeTempIndex(tempIndex);
      }
    }
    if (failures.length > 0) throw new Error(failures.join("; "));
  }

  /** Those of `paths` that the ignore rules of the repository match, tracked or not. */
  private async ignoredPaths(repo: Repository, paths: string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    // Exit code 1 says that none of the paths is ignored.
    const { stdout } = await runGit(repo.root, ["check-ignore", "--no-index", "-z", "--stdin"], {
      input: paths.map((relPath) => `${relPath}\0`).join(""),
      acceptExitCodes: [1]
    });
    return new Set(stdout.split("\0").filter(Boolean));
  }

  /**
   * Writes the work tree as a tree object: every tracked file and every untracked file git does
   * not ignore. The work is done in a copy of the repository's index, so the index the user stages
   * into is neither locked nor changed.
   */
  private async snapshotTree(repo: Repository): Promise<string> {
    const tempIndex = tempIndexPath();
    try {
      try {
        const { mtimeMs } = await fs.stat(repo.indexPath);
        await fs.copyFile(repo.indexPath, tempIndex);
        // git trusts the stat data cached for a file only when the file was last modified before
        // the index was written, and reads that moment off the index file itself. The copy carries
        // the moment of the original, rounded down, never the later one at which it was copied.
        const writtenAt = Math.floor(mtimeMs / 1000);
        await fs.utimes(tempIndex, writtenAt, writtenAt);
      } catch (err) {
        // A repository nothing was staged in yet has no index; git then starts from an empty one.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const env = { GIT_INDEX_FILE: tempIndex };
      await runGit(repo.root, ["add", "-A"], { env, timeoutMs: SNAPSHOT_TIMEOUT_MS });
      return (await runGit(repo.root, ["write-tree"], { env })).stdout.trim();
    } finally {
      await removeTempIndex(tempIndex);
    }
  }

  /** Commits `tree` without a parent and points `refName` at the commit, which keeps the tree alive. */
  private async writeRef(repo: Repository, refName: string, tree: string, message: string): Promise<void> {
    const { stdout } = await runGit(repo.root, ["commit-tree", tree, "-m", message], { env: CHECKPOINT_IDENTITY });
    await runGit(repo.root, ["update-ref", refName, stdout.trim()]);
  }

  private async deleteRefs(repo: Repository, refNames: string[]): Promise<void> {
    if (refNames.length === 0) return;
    try {
      await runGit(repo.root, ["update-ref", "--stdin"], { input: refNames.map((ref) => `delete ${ref}\n`).join("") });
    } catch (err) {
      this.warn(`${refNames.length} checkpoint ref(s) could not be removed from ${repo.root}`, err);
    }
  }

  /** Deletes entries and their refs. */
  private async discard(repo: Repository, rows: CheckpointRow[]): Promise<void> {
    if (rows.length === 0) return;
    const remove = this.db.prepare("DELETE FROM session_checkpoints WHERE id = ?");
    for (const row of rows) remove.run(row.id);
    await this.deleteRefs(
      repo,
      rows.map((row) => row.refName)
    );
  }

  /**
   * The entries a session has in a repository, oldest turn first. `stale` are redo entries older
   * than the newest undo entry: once a later turn has a checkpoint they can no longer be redone.
   * A turn that changed files removes them itself; they are only met after a turn the daemon did
   * not survive, or while a turn runs that has not been settled yet.
   */
  private stacks(sessionId: string, repo: Repository): { undo: CheckpointRow[]; redo: CheckpointRow[]; stale: CheckpointRow[] } {
    const rows = (
      this.db.prepare("SELECT * FROM session_checkpoints WHERE session_id = ? ORDER BY seq ASC").all(sessionId) as Array<
        Record<string, unknown>
      >
    )
      .map(toRow)
      // A session whose workspace was moved keeps the entries of the other repository, out of reach.
      .filter((row) => pathKey(row.repoRoot) === pathKey(repo.root));
    const undo = rows.filter((row) => row.stack === "undo");
    const newestUndo = undo.length > 0 ? undo[undo.length - 1].seq : 0;
    const undone = rows.filter((row) => row.stack === "redo");
    return {
      undo,
      redo: undone.filter((row) => row.seq > newestUndo),
      stale: undone.filter((row) => row.seq <= newestUndo)
    };
  }

  private availability(sessionId: string, repo: Repository): { canUndo: boolean; canRedo: boolean } {
    const { undo, redo } = this.stacks(sessionId, repo);
    return { canUndo: undo.length > 0, canRedo: redo.length > 0 };
  }

  private async requireRepository(target: CheckpointTarget): Promise<Repository> {
    const resolution = await this.resolve(target);
    if (resolution.supported) return resolution.repo;
    throw new CheckpointError(
      "checkpoints_unsupported",
      `Checkpoints are not available for this session. ${resolution.reason} ${CHECKPOINT_LIMITS}`
    );
  }

  /** Finds the git repository whose work tree holds the workspace of the session. */
  private async resolve(target: CheckpointTarget): Promise<Resolution> {
    const unsupported = (reason: string): Resolution => ({ supported: false, reason });
    if (target.subagent) {
      return unsupported("The session belongs to a subagent, and checkpoints are taken for the turns of a conversation only.");
    }
    if (target.nodeId !== "local") {
      return unsupported("The session runs on a remote node, and checkpoints cover workspaces on this machine only.");
    }
    if (!REF_SAFE_SESSION_ID.test(target.sessionId)) {
      return unsupported("The id of the session cannot be part of a git ref name.");
    }
    const cwd = path.resolve(target.workspaceDir);
    if (!(await pathExists(cwd))) return unsupported("The workspace directory does not exist on this machine.");

    let lines: string[];
    try {
      const { stdout } = await runGit(cwd, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-path", "index"]);
      lines = stdout.split(/\r?\n/);
    } catch (err) {
      return unsupported(
        err instanceof GitCommandError && err.notStarted
          ? "git is not installed, or not on the PATH of the Babel daemon."
          : "The workspace is not inside a git work tree."
      );
    }
    const [inside, top, indexPath] = lines;
    if (inside !== "true" || !top || !indexPath) return unsupported("The workspace is not inside a git work tree.");

    // Exit code 0 says that the directory is ignored, 1 that it is not.
    const ignoredCheck = await runGit(cwd, ["check-ignore", "-q", "."], { acceptExitCodes: [1] }).catch(() => null);
    if (ignoredCheck?.exitCode === 0) {
      return unsupported("The workspace directory is ignored by the git repository around it, so its files are not covered.");
    }
    // git prints the index path relative to the directory it ran in unless the path is absolute.
    return { supported: true, repo: { root: path.resolve(top), indexPath: path.resolve(cwd, indexPath) } };
  }

  /** Runs `task` when every earlier task on the repository has ended. */
  private exclusive<T>(repo: Repository, task: () => Promise<T>): Promise<T> {
    const key = pathKey(repo.root);
    const result = (this.queues.get(key) ?? Promise.resolve()).then(task);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return result;
  }

  private warn(what: string, err: unknown): void {
    console.warn(`[babel-daemon] checkpoints: ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function lstatOrNull(target: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(target);
  } catch {
    return null;
  }
}

async function pathExists(target: string): Promise<boolean> {
  return (await lstatOrNull(target)) !== null;
}

/** Removes a file or a symbolic link. A directory at the path, or nothing, is left as it is. */
async function removeFile(target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.unlink(target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      const stat = await lstatOrNull(target);
      if (stat === null || stat.isDirectory()) return;
      // Windows refuses to remove a read-only file until the attribute is cleared.
      if (attempt > 0 || (code !== "EPERM" && code !== "EACCES")) throw err;
      await fs.chmod(target, 0o666).catch(() => {});
    }
  }
}

/** The first paths of a list, quoted, and how many more there are. */
function quotePaths(paths: string[]): string {
  const shown = paths.slice(0, 3).map((relPath) => `"${relPath}"`).join(", ");
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

/** Those of `paths` that another program holds open in a way that forbids writing to them. */
async function pathsInUse(repo: Repository, paths: string[]): Promise<string[]> {
  const inUse: string[] = [];
  for (const relPath of paths) {
    try {
      const handle = await fs.open(resolveInRepository(repo, relPath), fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
      await handle.close();
    } catch (err) {
      // Windows reports a file that is locked against writing this way. Whatever else keeps a file
      // from being opened, a read-only attribute for instance, does not keep git from replacing it.
      if ((err as NodeJS.ErrnoException).code === "EBUSY") inUse.push(relPath);
    }
  }
  return inUse;
}

/** Key under which a repository-relative path compares the way file names do on this platform. */
function relPathKey(relPath: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? relPath.toLowerCase() : relPath;
}

/**
 * Those of `writes` that could only be written by clearing away something that no snapshot holds:
 * a directory in the place of the file that still has files once `removals` are gone, or a file
 * in the place of one of its directories that is not among `removals`.
 */
async function obstructedPaths(repo: Repository, writes: string[], removals: string[]): Promise<string[]> {
  const removed = new Set(removals.map(relPathKey));
  const fileInPlaceOfDir = new Map<string, boolean>();
  const blocked: string[] = [];
  for (const relPath of writes) {
    const stat = await lstatOrNull(resolveInRepository(repo, relPath));
    let obstructed = stat?.isDirectory() === true && (await holdsOtherFiles(repo, relPath, removed));

    const parts = relPath.split("/");
    for (let depth = 1; !obstructed && depth < parts.length; depth += 1) {
      const dirPath = parts.slice(0, depth).join("/");
      let isFile = fileInPlaceOfDir.get(dirPath);
      if (isFile === undefined) {
        const dirStat = await lstatOrNull(resolveInRepository(repo, dirPath));
        isFile = dirStat !== null && !dirStat.isDirectory();
        fileInPlaceOfDir.set(dirPath, isFile);
      }
      obstructed = isFile && !removed.has(relPathKey(dirPath));
    }
    if (obstructed) blocked.push(relPath);
  }
  return blocked;
}

/** True when the directory `relDir` holds, at any depth, a file that is not among `removed`. */
async function holdsOtherFiles(repo: Repository, relDir: string, removed: Set<string>): Promise<boolean> {
  const entries = await fs.readdir(resolveInRepository(repo, relDir), { withFileTypes: true });
  for (const entry of entries) {
    const relPath = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (await holdsOtherFiles(repo, relPath, removed)) return true;
    } else if (!removed.has(relPathKey(relPath))) {
      return true;
    }
  }
  return false;
}

/**
 * Removes the directories a removed file leaves empty, from its own upwards. The repository root,
 * the workspace directory and whatever contains the workspace directory always stay.
 */
async function removeEmptyParents(repo: Repository, relPath: string, workspaceDir: string): Promise<void> {
  let dir = path.dirname(resolveInRepository(repo, relPath));
  while (pathKey(dir) !== pathKey(repo.root) && isInsideOrSame(repo.root, dir) && !isInsideOrSame(dir, workspaceDir)) {
    try {
      await fs.rmdir(dir);
    } catch (err) {
      // A directory that is gone already may still have left its parent empty.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    dir = path.dirname(dir);
  }
}
