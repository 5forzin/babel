import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import {
  CHECKPOINT_LIMITS,
  CheckpointError,
  CheckpointService,
  MAX_UNDO_CHECKPOINTS,
  parseRawTreeDiff,
  type CheckpointTarget
} from "../dist/checkpoint-service.js";
import { openBabelDatabase } from "../dist/db.js";

// Every git process of this file, those of the service included, reads this configuration and not
// the machine's: it names no user, forbids git to guess one, and converts no line endings. Looking
// for a repository stops below the temporary directory, wherever that directory itself lies.
const gitConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-checkpoint-gitconfig-"));
fs.writeFileSync(path.join(gitConfigDir, "gitconfig"), "[user]\n\tuseConfigOnly = true\n");
process.env.GIT_CONFIG_GLOBAL = path.join(gitConfigDir, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(os.tmpdir());
for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) {
  delete process.env[name];
}
after(() => {
  fs.rmSync(gitConfigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Identity of the commits the owner of a repository makes; the service is never given one. */
const OWNER = ["-c", "user.name=Repo Owner", "-c", "user.email=owner@example.invalid"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function write(root: string, relPath: string, content: string): void {
  const target = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function read(root: string, relPath: string): string {
  return fs.readFileSync(path.join(root, ...relPath.split("/")), "utf8");
}

function exists(root: string, relPath: string): boolean {
  return fs.existsSync(path.join(root, ...relPath.split("/")));
}

function modifiedAt(root: string, relPath: string): number {
  return fs.statSync(path.join(root, ...relPath.split("/"))).mtimeMs;
}

/**
 * A repository with one commit on the branch "main": three tracked files, and three files that its
 * .gitignore keeps out of git.
 */
function createRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  write(dir, ".gitignore", ".env\n*.log\nnode_modules/\n");
  write(dir, "a.txt", "alpha\n");
  write(dir, "src/deep/b.txt", "beta\n");
  write(dir, "remove-me.txt", "to be removed\n");
  write(dir, ".env", "SECRET=1\n");
  write(dir, "ignored.log", "log line\n");
  write(dir, "node_modules/pkg/index.js", "module.exports = 1;\n");
  git(dir, "add", "-A");
  git(dir, ...OWNER, "commit", "-q", "-m", "Initial commit");
  return dir;
}

/**
 * Everything of a work tree's repository that belongs to its user and that a checkpoint, an undo
 * or a redo must leave alone: the index byte for byte, what is staged in it, HEAD, the branch,
 * every ref outside refs/babel and the history.
 */
function userState(workTree: string) {
  const indexPath = path.resolve(workTree, git(workTree, "rev-parse", "--git-path", "index"));
  return {
    index: crypto.createHash("sha256").update(fs.readFileSync(indexPath)).digest("hex"),
    staged: git(workTree, "ls-files", "--stage"),
    head: git(workTree, "rev-parse", "HEAD"),
    branch: git(workTree, "symbolic-ref", "HEAD"),
    refs: git(workTree, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/remotes", "refs/stash"),
    history: git(workTree, "rev-list", "--all", "--not", "--glob=refs/babel/*")
  };
}

/** The checkpoint refs a session has in a repository. */
function checkpointRefs(repo: string, sessionId: string): string[] {
  return git(repo, "for-each-ref", "--format=%(refname)", `refs/babel/checkpoints/${sessionId}/`)
    .split("\n")
    .filter(Boolean)
    .sort();
}

const ref = (target: CheckpointTarget, name: string | number): string => `refs/babel/checkpoints/${target.sessionId}/${name}`;

function createFixture(options?: { maxUndoCheckpoints?: number }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-checkpoints-"));
  const db = openBabelDatabase(path.join(home, "babel.sqlite"));
  const service = new CheckpointService(db, options);
  let sessions = 0;
  return {
    home,
    db,
    service,
    /** Stores a session and returns what names its checkpoints. */
    session(workspaceDir: string, nodeId = "local", id?: string): CheckpointTarget {
      sessions += 1;
      const sessionId = id ?? `sess_${String(sessions).padStart(2, "0")}${crypto.randomBytes(5).toString("hex")}`;
      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO sessions (id, title, workspace_dir, node_id, model_id, runtime, created_at, updated_at) VALUES (?, 'Session', ?, ?, 'model', 'http', ?, ?)"
      ).run(sessionId, workspaceDir, nodeId, now, now);
      return { sessionId, workspaceDir, nodeId };
    },
    /** The stored entries of a session, oldest turn first. */
    rows(target: CheckpointTarget): Array<{ seq: number; stack: string; ref_name: string; prompt_text: string }> {
      return (
        db
          .prepare("SELECT seq, stack, ref_name, prompt_text FROM session_checkpoints WHERE session_id = ? ORDER BY seq ASC")
          .all(target.sessionId) as Array<{ seq: number; stack: string; ref_name: string; prompt_text: string }>
      ).map((row) => ({ ...row }));
    },
    /** Runs one turn: its checkpoint is taken, `change` edits the workspace, and the turn is settled. */
    async turn(target: CheckpointTarget, prompt: string, change: () => void): Promise<void> {
      const checkpoint = service.beginTurn({ ...target, prompt });
      await checkpoint.capture();
      change();
      await checkpoint.finalize();
    },
    async cleanup(): Promise<void> {
      await service.close();
      db.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

const rejectsWith = (code: string) => (err: unknown) =>
  err instanceof CheckpointError && err.code === code && err.statusCode === 400;

test("parseRawTreeDiff reads the status, the modes and the path of every entry", () => {
  const none = "0".repeat(40);
  const one = "1".repeat(40);
  const two = "2".repeat(40);
  const output = [
    `:100644 000000 ${one} ${none} D\0gone.txt\0`,
    `:100644 100755 ${one} ${two} M\0bin/run me.sh\0`,
    `:000000 120000 ${none} ${two} A\0link\0`,
    `:100644 120000 ${one} ${two} T\0was-a-file\0`,
    `:160000 160000 ${one} ${two} M\0vendor/lib\0`
  ].join("");

  assert.deepEqual(parseRawTreeDiff(output), [
    { status: "D", oldMode: "100644", newMode: "000000", path: "gone.txt" },
    { status: "M", oldMode: "100644", newMode: "100755", path: "bin/run me.sh" },
    { status: "A", oldMode: "000000", newMode: "120000", path: "link" },
    { status: "T", oldMode: "100644", newMode: "120000", path: "was-a-file" },
    { status: "M", oldMode: "160000", newMode: "160000", path: "vendor/lib" }
  ]);
  assert.deepEqual(parseRawTreeDiff(""), []);
  assert.throws(() => parseRawTreeDiff("M\0a.txt\0"), /^Error: Unexpected git diff-tree output: "M"$/);
});

test("a checkpoint is a commit of the work tree under refs/babel/checkpoints that needs no git identity and leaves the index, HEAD and the branch alone", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    // The user has work in progress of every kind: staged, edited without staging, and untracked.
    write(repo, "staged.txt", "staged\n");
    git(repo, "add", "staged.txt");
    write(repo, "a.txt", "alpha, edited and not staged\n");
    write(repo, "untracked.txt", "untracked\n");
    const before = userState(repo);
    const target = fx.session(repo);

    assert.equal(MAX_UNDO_CHECKPOINTS, 30);
    assert.throws(() => git(repo, "var", "GIT_COMMITTER_IDENT"), "git has no identity to commit with here");

    const checkpoint = fx.service.beginTurn({ ...target, prompt: "Refactor the parser" });
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [], "a turn that has not changed anything yet has no checkpoint");
    await checkpoint.capture();
    await checkpoint.capture();

    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1)], "a turn is captured once");
    assert.equal(
      git(repo, "log", "-1", "--format=%s|%an <%ae>|%cn <%ce>|%P", ref(target, 1)),
      `babel-checkpoint:${target.sessionId}:1|Babel Checkpoints <checkpoints@babel.invalid>|Babel Checkpoints <checkpoints@babel.invalid>|`
    );
    // Tracked and untracked files as they are on disk; nothing that git ignores.
    assert.deepEqual(git(repo, "ls-tree", "-r", "--name-only", ref(target, 1)).split("\n"), [
      ".gitignore",
      "a.txt",
      "remove-me.txt",
      "src/deep/b.txt",
      "staged.txt",
      "untracked.txt"
    ]);
    assert.equal(git(repo, "show", `${ref(target, 1)}:a.txt`), "alpha, edited and not staged");
    assert.deepEqual(fx.rows(target), [{ seq: 1, stack: "undo", ref_name: ref(target, 1), prompt_text: "Refactor the parser" }]);
    assert.deepEqual(userState(repo), before);

    assert.deepEqual(await fx.service.status(target), {
      supported: true,
      limits: CHECKPOINT_LIMITS,
      canUndo: true,
      canRedo: false,
      undoCount: 1,
      redoCount: 0,
      latestUndoPrompt: "Refactor the parser"
    });
    assert.equal(
      CHECKPOINT_LIMITS,
      "Local git repositories only. Files ignored by git and the contents of submodules and nested repositories are not covered."
    );

    // The turn changed no file: its checkpoint goes again, row and ref.
    await checkpoint.finalize();
    assert.deepEqual(fx.rows(target), []);
    assert.deepEqual(checkpointRefs(repo, target.sessionId), []);
    assert.deepEqual(userState(repo), before);
    assert.deepEqual(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("babel-checkpoint-index-")),
      [],
      "no copy of the index is left behind"
    );
  } finally {
    await fx.cleanup();
  }
});

test("undo restores exactly the files a turn changed and redo applies the changes again, without touching ignored files or the user's index", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const target = fx.session(repo);
    const untouchedSince = modifiedAt(repo, "src/deep/b.txt");

    await fx.turn(target, "Rework the files", () => {
      write(repo, "a.txt", "alpha rewritten by the turn\n");
      fs.rmSync(path.join(repo, "remove-me.txt"));
      write(repo, "created/untracked.txt", "new and untracked\n");
      write(repo, "created/tracked.txt", "new and staged by the turn\n");
      git(repo, "add", "created/tracked.txt");
      // What git ignores is in no checkpoint: these changes stay whatever is undone.
      write(repo, ".env", "SECRET=2\n");
      write(repo, "node_modules/pkg/extra.js", "module.exports = 2;\n");
    });
    const afterTurn = userState(repo);
    const ignoredSince = [".env", "ignored.log", "node_modules/pkg/index.js", "node_modules/pkg/extra.js"].map((file) => [
      file,
      read(repo, file),
      modifiedAt(repo, file)
    ]);
    const assertIgnoredUntouched = (): void => {
      assert.deepEqual(
        ignoredSince.map(([file]) => [file, read(repo, String(file)), modifiedAt(repo, String(file))]),
        ignoredSince
      );
    };
    const changedFiles = ["a.txt", "created/tracked.txt", "created/untracked.txt", "remove-me.txt"];

    await assert.rejects(() => fx.service.redo(target), rejectsWith("nothing_to_redo"));
    assert.deepEqual(await fx.service.undo(target), {
      ok: true,
      seq: 1,
      restoredPrompt: "Rework the files",
      changedFiles,
      canUndo: false,
      canRedo: true
    });
    assert.equal(read(repo, "a.txt"), "alpha\n");
    assert.equal(read(repo, "remove-me.txt"), "to be removed\n");
    assert.equal(exists(repo, "created"), false, "the directory the turn made is gone with its files");
    assert.equal(modifiedAt(repo, "src/deep/b.txt"), untouchedSince, "a file the turn left alone is not rewritten");
    assertIgnoredUntouched();
    // The file the turn staged is still staged: the index is the user's.
    assert.deepEqual(userState(repo), afterTurn);
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, "redo/1")]);
    assert.deepEqual(fx.rows(target), [{ seq: 1, stack: "redo", ref_name: ref(target, "redo/1"), prompt_text: "Rework the files" }]);
    await assert.rejects(() => fx.service.undo(target), rejectsWith("nothing_to_undo"));

    assert.deepEqual(await fx.service.redo(target), { ok: true, seq: 1, changedFiles, canUndo: true, canRedo: false });
    assert.equal(read(repo, "a.txt"), "alpha rewritten by the turn\n");
    assert.equal(exists(repo, "remove-me.txt"), false);
    assert.equal(read(repo, "created/untracked.txt"), "new and untracked\n");
    assert.equal(read(repo, "created/tracked.txt"), "new and staged by the turn\n");
    assert.equal(modifiedAt(repo, "src/deep/b.txt"), untouchedSince);
    assertIgnoredUntouched();
    assert.deepEqual(userState(repo), afterTurn);
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1)]);

    // What the user edits after a redo is part of what the next undo keeps for the redo after it.
    write(repo, "a.txt", "alpha rewritten by the turn, then by hand\n");
    assert.deepEqual((await fx.service.undo(target)).changedFiles, changedFiles);
    assert.equal(read(repo, "a.txt"), "alpha\n");
    await fx.service.redo(target);
    assert.equal(read(repo, "a.txt"), "alpha rewritten by the turn, then by hand\n");
    assertIgnoredUntouched();
    assert.deepEqual(userState(repo), afterTurn);
  } finally {
    await fx.cleanup();
  }
});

test("checkpoints work in a linked worktree, whose index is not in the directory of its files", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const linked = path.join(fx.home, "linked");
    git(repo, "worktree", "add", "-q", "-b", "feature", linked);
    write(linked, "staged-in-worktree.txt", "staged\n");
    git(linked, "add", "staged-in-worktree.txt");
    const linkedIndex = path.resolve(linked, git(linked, "rev-parse", "--git-path", "index"));
    assert.equal(path.relative(path.join(repo, ".git", "worktrees"), linkedIndex).startsWith(".."), false);
    assert.equal(fs.statSync(path.join(linked, ".git")).isFile(), true, "a linked worktree has a .git file, not a directory");

    const mainBefore = userState(repo);
    const linkedBefore = userState(linked);
    // The workspace of the session is a directory inside the worktree.
    const target = fx.session(path.join(linked, "src"));

    await fx.turn(target, "Edit in the worktree", () => {
      write(linked, "src/deep/b.txt", "beta edited in the worktree\n");
      write(linked, "src/new.txt", "new\n");
    });
    // The ref is in the one repository both work trees share; the tree is the linked one's.
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1)]);
    assert.deepEqual(checkpointRefs(linked, target.sessionId), [ref(target, 1)]);
    assert.equal(git(repo, "show", `${ref(target, 1)}:staged-in-worktree.txt`), "staged");
    assert.equal(git(repo, "show", `${ref(target, 1)}:src/deep/b.txt`), "beta");

    assert.deepEqual((await fx.service.undo(target)).changedFiles, ["src/deep/b.txt", "src/new.txt"]);
    assert.equal(read(linked, "src/deep/b.txt"), "beta\n");
    assert.equal(exists(linked, "src/new.txt"), false);
    assert.deepEqual((await fx.service.redo(target)).changedFiles, ["src/deep/b.txt", "src/new.txt"]);
    assert.equal(read(linked, "src/deep/b.txt"), "beta edited in the worktree\n");
    assert.equal(read(linked, "src/new.txt"), "new\n");

    assert.equal(read(repo, "src/deep/b.txt"), "beta\n", "the main work tree is another work tree");
    assert.equal(exists(repo, "src/new.txt"), false);
    assert.deepEqual(userState(repo), mainBefore);
    assert.deepEqual(userState(linked), linkedBefore);
  } finally {
    await fx.cleanup();
  }
});

test("a turn that changes no tracked or untracked file leaves no checkpoint, and only a turn that changes one ends what can be redone", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const target = fx.session(repo);
    const status = async () => {
      const { undoCount, redoCount, latestUndoPrompt } = await fx.service.status(target);
      return { undoCount, redoCount, latestUndoPrompt };
    };

    await fx.turn(target, "Just a question", () => {});
    await fx.turn(target, "Install the dependencies", () => write(repo, "node_modules/pkg/added.js", "module.exports = 3;\n"));
    assert.deepEqual(fx.rows(target), []);
    assert.deepEqual(checkpointRefs(repo, target.sessionId), []);

    await fx.turn(target, "First change", () => write(repo, "a.txt", "one\n"));
    await fx.turn(target, "Second   change,\nwritten over two lines", () => write(repo, "a.txt", "two\n"));
    assert.deepEqual(await status(), { undoCount: 2, redoCount: 0, latestUndoPrompt: "Second   change,\nwritten over two lines" });
    assert.equal(fx.service.pendingNotice(target.sessionId), null);

    assert.equal((await fx.service.undo(target)).seq, 2);
    assert.equal(read(repo, "a.txt"), "one\n");
    assert.equal(
      fx.service.pendingNotice(target.sessionId),
      '[Workspace notice] The workspace files were reverted to their state before the earlier turn that began with "Second change, written over two lines". File changes made from that turn onward are no longer on disk.'
    );
    assert.deepEqual(await fx.service.undo(target), {
      ok: true,
      seq: 1,
      restoredPrompt: "First change",
      changedFiles: ["a.txt"],
      canUndo: false,
      canRedo: true
    });
    assert.equal(read(repo, "a.txt"), "alpha\n");
    const undoneTwice =
      '[Workspace notice] The workspace files were reverted to their state before the earlier turn that began with "First change". File changes made from that turn onward are no longer on disk.';
    assert.equal(fx.service.pendingNotice(target.sessionId), undoneTwice);
    assert.deepEqual(await status(), { undoCount: 0, redoCount: 2, latestUndoPrompt: undefined });

    // Redo goes forward one turn at a time, the turn undone last first.
    assert.deepEqual(await fx.service.redo(target), { ok: true, seq: 1, changedFiles: ["a.txt"], canUndo: true, canRedo: true });
    assert.equal(read(repo, "a.txt"), "one\n");
    const redoneOnce =
      '[Workspace notice] The workspace files were restored to their state after the earlier turn that began with "First change". File changes made by later turns are still reverted.';
    assert.equal(fx.service.pendingNotice(target.sessionId), redoneOnce);
    // A notice is told once, and one that was replaced since is not the one that was told.
    fx.service.clearNotice(target.sessionId, undoneTwice);
    assert.equal(fx.service.pendingNotice(target.sessionId), redoneOnce);
    fx.service.clearNotice(target.sessionId, redoneOnce);
    assert.equal(fx.service.pendingNotice(target.sessionId), null);

    // A turn that changes nothing keeps the undone turn; it can still be redone afterwards.
    await fx.turn(target, "A question in between", () => {});
    assert.deepEqual(await status(), { undoCount: 1, redoCount: 1, latestUndoPrompt: "First change" });
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1), ref(target, "redo/2")]);

    // A turn that changes a file ends it: the redo entry goes, and its ref with it.
    await fx.turn(target, "Third change", () => write(repo, "a.txt", "three\n"));
    assert.deepEqual(await status(), { undoCount: 2, redoCount: 0, latestUndoPrompt: "Third change" });
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1), ref(target, 3)]);
    assert.deepEqual(
      fx.rows(target).map(({ seq, stack }) => [seq, stack]),
      [
        [1, "undo"],
        [3, "undo"]
      ]
    );
    await assert.rejects(() => fx.service.redo(target), rejectsWith("nothing_to_redo"));

    assert.equal((await fx.service.undo(target)).restoredPrompt, "Third change");
    assert.equal(read(repo, "a.txt"), "one\n");
    assert.equal((await fx.service.redo(target)).seq, 3);
    assert.equal(read(repo, "a.txt"), "three\n");
    assert.equal(
      fx.service.pendingNotice(target.sessionId),
      '[Workspace notice] The workspace files were restored to their state after the earlier turn that began with "Third change".'
    );

    // The prompt quoted in a notice is cut after 120 characters.
    await fx.turn(target, "x".repeat(121), () => write(repo, "a.txt", "four\n"));
    await fx.service.undo(target);
    assert.equal(
      fx.service.pendingNotice(target.sessionId),
      `[Workspace notice] The workspace files were reverted to their state before the earlier turn that began with "${"x".repeat(120)}…". File changes made from that turn onward are no longer on disk.`
    );
  } finally {
    await fx.cleanup();
  }
});

test("only the newest checkpoints of a session are kept, and the refs of the others are removed", async () => {
  const fx = createFixture({ maxUndoCheckpoints: 3 });
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const target = fx.session(repo);
    for (let turn = 1; turn <= 5; turn += 1) {
      await fx.turn(target, `Change ${turn}`, () => write(repo, "a.txt", `content ${turn}\n`));
    }

    assert.deepEqual(
      fx.rows(target).map(({ seq, stack }) => [seq, stack]),
      [
        [3, "undo"],
        [4, "undo"],
        [5, "undo"]
      ]
    );
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 3), ref(target, 4), ref(target, 5)]);

    for (const [seq, content] of [
      [5, "content 4\n"],
      [4, "content 3\n"],
      [3, "content 2\n"]
    ] as const) {
      assert.equal((await fx.service.undo(target)).seq, seq);
      assert.equal(read(repo, "a.txt"), content);
    }
    await assert.rejects(() => fx.service.undo(target), rejectsWith("nothing_to_undo"));
    assert.deepEqual(await fx.service.status(target), {
      supported: true,
      limits: CHECKPOINT_LIMITS,
      canUndo: false,
      canRedo: true,
      undoCount: 0,
      redoCount: 3
    });
  } finally {
    await fx.cleanup();
  }
});

test("a session outside a git work tree, on a remote node or in an ignored directory has no checkpoints and says why", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const plain = path.join(fx.home, "plain");
    write(plain, "notes.txt", "notes\n");
    const unsupported = (reason: string) => ({
      supported: false,
      reason,
      limits: CHECKPOINT_LIMITS,
      canUndo: false,
      canRedo: false,
      undoCount: 0,
      redoCount: 0
    });
    const cases: Array<[CheckpointTarget, string]> = [
      [fx.session(plain), "The workspace is not inside a git work tree."],
      [fx.session(path.join(repo, ".git")), "The workspace is not inside a git work tree."],
      [
        fx.session(repo, "node_remote"),
        "The session runs on a remote node, and checkpoints cover workspaces on this machine only."
      ],
      [fx.session(path.join(fx.home, "missing")), "The workspace directory does not exist on this machine."],
      [
        { ...fx.session(repo), subagent: true },
        "The session belongs to a subagent, and checkpoints are taken for the turns of a conversation only."
      ],
      [
        fx.session(path.join(repo, "node_modules", "pkg")),
        "The workspace directory is ignored by the git repository around it, so its files are not covered."
      ]
    ];

    for (const [target, reason] of cases) {
      assert.deepEqual(await fx.service.status(target), unsupported(reason));
      // A turn runs as it would without checkpoints.
      const checkpoint = fx.service.beginTurn({ ...target, prompt: "Change something" });
      await checkpoint.capture();
      await checkpoint.finalize();
      assert.deepEqual(fx.rows(target), []);
      for (const restore of [() => fx.service.undo(target), () => fx.service.redo(target)]) {
        await assert.rejects(restore, (err: unknown) => {
          assert.ok(err instanceof CheckpointError);
          assert.deepEqual(
            [err.code, err.statusCode, err.message],
            ["checkpoints_unsupported", 400, `Checkpoints are not available for this session. ${reason} ${CHECKPOINT_LIMITS}`]
          );
          return true;
        });
      }
    }
    assert.equal(git(repo, "for-each-ref", "refs/babel"), "");
    assert.equal(read(plain, "notes.txt"), "notes\n");
  } finally {
    await fx.cleanup();
  }
});

test("the stacks and the pending notice are stored, and a turn the daemon did not survive can still be undone", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const target = fx.session(repo);
    await fx.turn(target, "First change", () => write(repo, "a.txt", "one\n"));
    await fx.service.undo(target);
    const stored = await fx.service.status(target);
    assert.deepEqual([stored.undoCount, stored.redoCount], [0, 1]);
    const notice = fx.service.pendingNotice(target.sessionId);

    // A daemon started on the same database continues where the other one stopped.
    const restarted = new CheckpointService(fx.db);
    assert.deepEqual(await restarted.status(target), stored);
    assert.equal(restarted.pendingNotice(target.sessionId), notice);

    // This turn is captured and changes a file, and its daemon is gone before the turn is settled.
    const interrupted = restarted.beginTurn({ ...target, prompt: "Interrupted change" });
    await interrupted.capture();
    write(repo, "a.txt", "half done\n");
    await restarted.close();

    const afterCrash = new CheckpointService(fx.db);
    try {
      // The interrupted turn counts as one that changed files, so the turn undone before it can no
      // longer be redone.
      assert.deepEqual(await afterCrash.status(target), {
        supported: true,
        limits: CHECKPOINT_LIMITS,
        canUndo: true,
        canRedo: false,
        undoCount: 1,
        redoCount: 0,
        latestUndoPrompt: "Interrupted change"
      });
      assert.deepEqual(await afterCrash.undo(target), {
        ok: true,
        seq: 2,
        restoredPrompt: "Interrupted change",
        changedFiles: ["a.txt"],
        canUndo: false,
        canRedo: true
      });
      assert.equal(read(repo, "a.txt"), "alpha\n");
      assert.deepEqual(fx.rows(target), [{ seq: 2, stack: "redo", ref_name: ref(target, "redo/2"), prompt_text: "Interrupted change" }]);
      assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, "redo/2")], "the ref of the stale entry went with it");
    } finally {
      await afterCrash.close();
    }
  } finally {
    await fx.cleanup();
  }
});

test("a restore neither removes nor overwrites a file that git ignores, even when a turn made git track or untrack it", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    write(repo, "settings.local", "tracked settings\n");
    git(repo, "add", "settings.local");
    git(repo, ...OWNER, "commit", "-q", "-m", "Track the local settings");
    const target = fx.session(repo);

    // The turn makes git track the ignored .env: every later snapshot has it, the checkpoint has not.
    await fx.turn(target, "Track the env file", () => {
      git(repo, "add", "-f", ".env");
      write(repo, "a.txt", "changed with the env file\n");
    });
    assert.deepEqual((await fx.service.undo(target)).changedFiles, ["a.txt"]);
    assert.equal(read(repo, ".env"), "SECRET=1\n", "a file the ignore rules match is never removed");
    assert.equal(read(repo, "a.txt"), "alpha\n");

    // The turn stops tracking a file, ignores it and edits it: the checkpoint has the file, no later
    // snapshot has what is on disk now.
    await fx.turn(target, "Ignore the local settings", () => {
      git(repo, "rm", "-q", "--cached", "settings.local");
      write(repo, ".gitignore", ".env\n*.log\nnode_modules/\nsettings.local\n");
      write(repo, "settings.local", "edited after it was ignored\n");
    });
    assert.deepEqual((await fx.service.undo(target)).changedFiles, [".gitignore"]);
    assert.equal(read(repo, ".gitignore"), ".env\n*.log\nnode_modules/\n");
    assert.equal(read(repo, "settings.local"), "edited after it was ignored\n", "an ignored file on disk is never overwritten");
  } finally {
    await fx.cleanup();
  }
});

test("a restore is refused before it changes anything when ignored files are in the way of a file, and keeps the workspace directory it empties", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    write(repo, "cache", "a tracked file named cache\n");
    write(repo, "swap/kept.txt", "a tracked file in a directory\n");
    git(repo, "add", "cache", "swap/kept.txt");
    git(repo, ...OWNER, "commit", "-q", "-m", "Add cache and swap");
    // The workspace is an empty directory of the repository.
    const workspace = path.join(repo, "scratch");
    fs.mkdirSync(workspace);
    const target = fx.session(workspace);

    await fx.turn(target, "Build into the workspace", () => {
      write(repo, "scratch/out/result.txt", "result\n");
      // The file gives way to a directory that holds a file of the turn and an ignored one.
      fs.rmSync(path.join(repo, "cache"));
      write(repo, "cache/index.txt", "cache index\n");
      write(repo, "cache/data.log", "ignored cache data\n");
      // The directory gives way to a file. Nothing is lost by clearing that file away again.
      fs.rmSync(path.join(repo, "swap"), { recursive: true });
      write(repo, "swap", "now a file\n");
    });

    await assert.rejects(
      () => fx.service.undo(target),
      (err: unknown) => {
        assert.ok(err instanceof CheckpointError);
        assert.deepEqual(
          [err.code, err.statusCode, err.message],
          [
            "restore_blocked",
            400,
            'The workspace files were left as they are: "cache" cannot be restored while files that no checkpoint covers are in its place. Move those files away and try again.'
          ]
        );
        return true;
      }
    );
    // Nothing was changed, and the turn can still be undone.
    assert.equal(read(repo, "scratch/out/result.txt"), "result\n");
    assert.equal(read(repo, "cache/index.txt"), "cache index\n");
    assert.equal(read(repo, "cache/data.log"), "ignored cache data\n");
    assert.equal(read(repo, "swap"), "now a file\n");
    assert.deepEqual(fx.rows(target), [{ seq: 1, stack: "undo", ref_name: ref(target, 1), prompt_text: "Build into the workspace" }]);
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1)]);
    assert.equal(fx.service.pendingNotice(target.sessionId), null);

    // Once the ignored file is out of the way, the turn is undone like any other.
    fs.renameSync(path.join(repo, "cache", "data.log"), path.join(repo, "data.log"));
    assert.deepEqual((await fx.service.undo(target)).changedFiles, [
      "cache",
      "cache/index.txt",
      "scratch/out/result.txt",
      "swap",
      "swap/kept.txt"
    ]);
    assert.equal(read(repo, "cache"), "a tracked file named cache\n");
    assert.equal(read(repo, "swap/kept.txt"), "a tracked file in a directory\n");
    assert.equal(read(repo, "data.log"), "ignored cache data\n");
    assert.equal(exists(repo, "scratch/out"), false, "a directory the restore emptied is removed");
    assert.equal(fs.statSync(workspace).isDirectory(), true, "the workspace directory stays");

    // The way back swaps the file and the directory again.
    await fx.service.redo(target);
    assert.equal(read(repo, "cache/index.txt"), "cache index\n");
    assert.equal(read(repo, "swap"), "now a file\n");
    assert.equal(read(repo, "scratch/out/result.txt"), "result\n");
  } finally {
    await fx.cleanup();
  }
});

test("a restore that cannot write every file puts the workspace back as it was and keeps the stacks", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const target = fx.session(repo);
    await fx.turn(target, "Rework the files", () => {
      write(repo, "a.txt", "alpha rewritten by the turn\n");
      fs.rmSync(path.join(repo, "remove-me.txt"));
      write(repo, "created.txt", "new\n");
    });

    // The checkpoint loses the content of one file it has to write back.
    const blob = git(repo, "rev-parse", `${ref(target, 1)}:remove-me.txt`);
    fs.rmSync(path.join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });

    await assert.rejects(
      () => fx.service.undo(target),
      /^RestoreError: The workspace files could not be restored and were left as they were: git checkout-index failed: /
    );
    assert.equal(read(repo, "a.txt"), "alpha rewritten by the turn\n");
    assert.equal(exists(repo, "remove-me.txt"), false);
    assert.equal(read(repo, "created.txt"), "new\n");
    assert.deepEqual(fx.rows(target), [{ seq: 1, stack: "undo", ref_name: ref(target, 1), prompt_text: "Rework the files" }]);
    assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1)]);
    assert.equal(fx.service.pendingNotice(target.sessionId), null);
  } finally {
    await fx.cleanup();
  }
});

/**
 * Holds `file` open in another process until the returned function is called. `share` names what
 * other programs may still do with the file meanwhile, as System.IO.FileShare does.
 */
async function holdOpen(file: string, share: "None" | "Read" | "ReadWrite"): Promise<() => Promise<void>> {
  const access = share === "Read" ? "Read" : "ReadWrite";
  const script =
    `$held = [System.IO.File]::Open($env:BABEL_TEST_HELD_FILE, 'Open', '${access}', '${share}'); ` +
    "[Console]::Out.WriteLine('held'); [Console]::In.ReadLine() | Out-Null; $held.Close()";
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, BABEL_TEST_HELD_FILE: file },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    errors += chunk;
  });
  const release = async (): Promise<void> => {
    child.stdin.end();
    await exited;
  };
  const deadline = Date.now() + 30_000;
  while (!output.includes("held")) {
    if (child.exitCode !== null || Date.now() > deadline) {
      await release();
      throw new Error(`The file could not be held open: ${errors || "no answer from PowerShell"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return release;
}

test(
  "a restore that meets a file another program holds open leaves every file as it was",
  { skip: process.platform === "win32" ? false : "file locks of this kind are a Windows matter" },
  async () => {
    const fx = createFixture();
    try {
      const repo = createRepo(path.join(fx.home, "repo"));
      const target = fx.session(repo);
      await fx.turn(target, "Rework the files", () => {
        write(repo, "a.txt", "alpha rewritten by the turn\n");
        fs.rmSync(path.join(repo, "remove-me.txt"));
        write(repo, "created.txt", "new\n");
      });
      const assertUntouched = (): void => {
        assert.equal(read(repo, "a.txt"), "alpha rewritten by the turn\n");
        assert.equal(exists(repo, "remove-me.txt"), false);
        assert.equal(read(repo, "created.txt"), "new\n");
        assert.deepEqual(fx.rows(target), [{ seq: 1, stack: "undo", ref_name: ref(target, 1), prompt_text: "Rework the files" }]);
        assert.deepEqual(checkpointRefs(repo, target.sessionId), [ref(target, 1)]);
        assert.equal(fx.service.pendingNotice(target.sessionId), null);
      };

      // Locked against everything: the files as they are cannot even be recorded, so nothing starts.
      let release = await holdOpen(path.join(repo, "a.txt"), "None");
      try {
        await assert.rejects(
          () => fx.service.undo(target),
          /^Error: The workspace files were left as they are: their current state could not be recorded first \(git add failed: /
        );
      } finally {
        await release();
      }
      assertUntouched();

      // Locked against writing: the restore is refused before it changes a file.
      release = await holdOpen(path.join(repo, "a.txt"), "Read");
      try {
        await assert.rejects(
          () => fx.service.undo(target),
          (err: unknown) => {
            assert.ok(err instanceof CheckpointError);
            assert.deepEqual(
              [err.code, err.message],
              [
                "restore_blocked",
                'The workspace files were left as they are: "a.txt" is in use by another program. Close that program and try again.'
              ]
            );
            return true;
          }
        );
      } finally {
        await release();
      }
      assertUntouched();

      // Open for reading and writing but not for replacing: git finds out while it restores, and
      // the files it had restored by then are put back.
      release = await holdOpen(path.join(repo, "a.txt"), "ReadWrite");
      try {
        await assert.rejects(
          () => fx.service.undo(target),
          /^RestoreError: The workspace files could not be restored and were left as they were: git checkout-index failed: /
        );
      } finally {
        await release();
      }
      assertUntouched();

      // With the file released the turn is undone.
      assert.deepEqual((await fx.service.undo(target)).changedFiles, ["a.txt", "created.txt", "remove-me.txt"]);
      assert.equal(read(repo, "a.txt"), "alpha\n");
    } finally {
      await fx.cleanup();
    }
  }
);

test("a file is restored with the line endings a checkout of the repository gives it", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    git(repo, "config", "core.autocrlf", "true");
    write(repo, "crlf.txt", "one\r\ntwo\r\n");
    git(repo, "add", "crlf.txt");
    git(repo, ...OWNER, "commit", "-q", "-m", "Add a file with CRLF line endings");
    assert.equal(git(repo, "ls-files", "--eol", "crlf.txt").startsWith("i/lf    w/crlf"), true, "the index holds LF, the work tree CRLF");
    const before = userState(repo);
    const target = fx.session(repo);

    await fx.turn(target, "Rewrite the file", () => write(repo, "crlf.txt", "rewritten\r\n"));
    await fx.service.undo(target);
    assert.equal(read(repo, "crlf.txt"), "one\r\ntwo\r\n");
    await fx.service.redo(target);
    assert.equal(read(repo, "crlf.txt"), "rewritten\r\n");
    assert.deepEqual(userState(repo), before);
  } finally {
    await fx.cleanup();
  }
});

test("an undo asked for while an aborted turn still winds down waits for that turn", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const target = fx.session(repo);
    const checkpoint = fx.service.beginTurn({ ...target, prompt: "Aborted change" });
    await checkpoint.capture();
    write(repo, "a.txt", "written before the abort\n");

    let undone = false;
    const undo = fx.service.undo(target).then((result) => {
      undone = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(undone, false, "the turn has not ended");
    // What the turn still writes on its way out is undone with the rest.
    write(repo, "late.txt", "written while the turn wound down\n");
    await checkpoint.finalize();

    assert.deepEqual((await undo).changedFiles, ["a.txt", "late.txt"]);
    assert.equal(read(repo, "a.txt"), "alpha\n");
    assert.equal(exists(repo, "late.txt"), false);
  } finally {
    await fx.cleanup();
  }
});

test("the checkpoints of a session are its own: another session of the repository keeps its stacks, and deleting the refs of one leaves the other's", async () => {
  const fx = createFixture();
  try {
    const repo = createRepo(path.join(fx.home, "repo"));
    const other = createRepo(path.join(fx.home, "other"));
    // The id of one session begins with the id of the other.
    const first = fx.session(repo, "local", "sess_a");
    const second = fx.session(repo, "local", "sess_ab");

    await fx.turn(first, "First session, change 1", () => write(repo, "a.txt", "first 1\n"));
    await fx.turn(first, "First session, change 2", () => write(repo, "a.txt", "first 2\n"));
    await fx.turn(second, "Second session, change 1", () => write(repo, "src/deep/b.txt", "second 1\n"));
    await fx.service.undo(second);
    await fx.turn(second, "Second session, change 2", () => write(repo, "src/deep/b.txt", "second 2\n"));
    await fx.service.undo(first);
    assert.deepEqual(checkpointRefs(repo, first.sessionId), [ref(first, 1), ref(first, "redo/2")]);
    assert.deepEqual(checkpointRefs(repo, second.sessionId), [ref(second, 2)]);

    // The workspace of the first session moves to another repository: the entries of the first one
    // are out of its reach there, and come back with the workspace.
    const moved = { ...first, workspaceDir: other };
    assert.deepEqual([(await fx.service.status(moved)).undoCount, (await fx.service.status(moved)).redoCount], [0, 0]);
    await fx.turn(moved, "First session, change in the other repository", () => write(other, "a.txt", "moved\n"));
    assert.deepEqual(checkpointRefs(other, first.sessionId), [ref(first, 3)]);
    assert.deepEqual([(await fx.service.status(first)).undoCount, (await fx.service.status(first)).redoCount], [1, 1]);

    // Deleting the refs of the session reaches every repository it has entries in.
    fx.service.deleteSessionRefs(first.sessionId, other);
    assert.deepEqual(checkpointRefs(repo, first.sessionId), []);
    assert.deepEqual(checkpointRefs(other, first.sessionId), []);
    assert.deepEqual(checkpointRefs(repo, second.sessionId), [ref(second, 2)]);
    assert.equal((await fx.service.undo(second)).seq, 2);
    assert.equal(read(repo, "src/deep/b.txt"), "beta\n");

    // A directory that is no repository, or that is gone, has no refs to delete.
    fx.service.deleteSessionRefs("sess_without_checkpoints", fx.home);
    fx.service.deleteSessionRefs("sess_without_checkpoints", path.join(fx.home, "missing"));
    assert.deepEqual(checkpointRefs(repo, second.sessionId), [ref(second, "redo/2")]);
    // The refs are found through the stored entries when the workspace no longer leads to them.
    fx.service.deleteSessionRefs(second.sessionId, path.join(fx.home, "missing"));
    assert.deepEqual(checkpointRefs(repo, second.sessionId), []);
    assert.equal(git(repo, "for-each-ref", "refs/babel"), "");
  } finally {
    await fx.cleanup();
  }
});
