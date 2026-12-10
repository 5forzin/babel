import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBabelDaemon } from "@babel-harness/daemon";
import { describeRestore, describeUnavailable, listChangedFiles, previewPrompt, promptForInputLine } from "../dist/checkpoints.js";
import { connectBabelClient } from "../dist/client.js";

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const DAEMON_TOKEN = "cli-checkpoint-test-token";
const LIMITS = "Local git repositories only. Files ignored by git and the contents of submodules and nested repositories are not covered.";

/** Variables that could point the CLI under test at a Babel installation outside the test, or color its output. */
const ISOLATED_ENV = new Set([
  "BABEL_HOME",
  "BABEL_TOKEN",
  "BABEL_DAEMON_URL",
  "SQLITE_PATH",
  "PORT",
  "BIND_HOST",
  "STATIC_DIR",
  "FORCE_COLOR"
]);

/** Private Babel home of every CLI process started here; each run also names its daemon explicitly. */
const CLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-checkpoint-home-"));
after(() => {
  fs.rmSync(CLI_HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Every git process of this file, those of the daemon included, reads this configuration and not
// the machine's: it names no user and converts no line endings. Looking for a repository stops
// below the temporary directory, wherever that directory itself lies.
fs.writeFileSync(path.join(CLI_HOME, "gitconfig"), "[user]\n\tuseConfigOnly = true\n");
process.env.GIT_CONFIG_GLOBAL = path.join(CLI_HOME, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(os.tmpdir());

function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !ISOLATED_ENV.has(name.toUpperCase()))
  );
  env.BABEL_HOME = CLI_HOME;
  return env;
}

const status = (overrides: Record<string, unknown> = {}) => ({
  supported: true,
  limits: LIMITS,
  canUndo: false,
  canRedo: false,
  undoCount: 0,
  redoCount: 0,
  ...overrides
});

test("describeUnavailable says why nothing can be undone or redone, and names the limits where checkpoints are missing", () => {
  assert.equal(describeUnavailable("undo", status({ canUndo: true, undoCount: 1 })), null);
  assert.equal(describeUnavailable("redo", status({ canRedo: true, redoCount: 1 })), null);

  assert.deepEqual(describeUnavailable("undo", status({ canRedo: true, redoCount: 1 })), [
    "Nothing to undo: no turn of this conversation has a checkpoint of the workspace files."
  ]);
  assert.deepEqual(describeUnavailable("redo", status({ canUndo: true, undoCount: 1 })), [
    "Nothing to redo: no undone turn of this conversation is left."
  ]);

  const unsupported = status({ supported: false, reason: "The workspace is not inside a git work tree." });
  assert.deepEqual(describeUnavailable("undo", unsupported), [
    "/undo is not available for this session: The workspace is not inside a git work tree.",
    LIMITS
  ]);
  assert.deepEqual(describeUnavailable("redo", status({ supported: false })), [
    "/redo is not available for this session: its workspace has no checkpoints.",
    LIMITS
  ]);
});

test("describeRestore and listChangedFiles sum up what an undo or a redo did to the files", () => {
  assert.equal(describeRestore("undo", ["a.txt"]), "Restored 1 file to its state before the turn.");
  assert.equal(describeRestore("undo", ["a.txt", "b.txt"]), "Restored 2 files to their state before the turn.");
  assert.equal(describeRestore("redo", ["a.txt"]), "Restored 1 file to its state after the turn.");
  assert.equal(describeRestore("redo", ["a.txt", "b.txt", "c.txt"]), "Restored 3 files to their state after the turn.");
  assert.equal(describeRestore("undo", []), "The workspace files already were in their state before the turn; none was changed.");
  assert.equal(describeRestore("redo", []), "The workspace files already were in their state after the turn; none was changed.");

  const files = Array.from({ length: 11 }, (_, index) => `src/file-${index + 1}.ts`);
  assert.equal(listChangedFiles([]), "");
  assert.equal(listChangedFiles(files.slice(0, 2)), "src/file-1.ts, src/file-2.ts");
  assert.equal(listChangedFiles(files.slice(0, 8)), files.slice(0, 8).join(", "));
  assert.equal(listChangedFiles(files.slice(0, 9)), `${files.slice(0, 8).join(", ")} and 1 more`);
  assert.equal(listChangedFiles(files), `${files.slice(0, 8).join(", ")} and 3 more`);
});

test("promptForInputLine returns a prompt the line editor can hold, and previewPrompt the first lines of any prompt", () => {
  assert.equal(promptForInputLine("Refactor the parser"), "Refactor the parser");
  assert.equal(promptForInputLine("  Refactor the parser \n"), "Refactor the parser");
  assert.equal(promptForInputLine("x".repeat(2000)), "x".repeat(2000));
  // The line editor holds one line; a prompt of several, or a very long one, is only printed.
  assert.equal(promptForInputLine("Refactor the parser\nand add tests"), null);
  assert.equal(promptForInputLine("Refactor the parser\r\nand add tests"), null);
  assert.equal(promptForInputLine("x".repeat(2001)), null);
  assert.equal(promptForInputLine("   "), null);
  assert.equal(promptForInputLine(""), null);

  assert.deepEqual(previewPrompt("Refactor the parser"), ["Refactor the parser"]);
  assert.deepEqual(previewPrompt("\nRefactor the parser\r\n  and add tests\n"), ["Refactor the parser", "  and add tests"]);
  assert.deepEqual(previewPrompt("y".repeat(201)), [`${"y".repeat(200)}…`]);
  const many = Array.from({ length: 14 }, (_, index) => `line ${index + 1}`);
  assert.deepEqual(previewPrompt(many.join("\n")), [...many.slice(0, 12), "… (2 more lines)"]);
  assert.deepEqual(previewPrompt(many.slice(0, 13).join("\n")), [...many.slice(0, 12), "… (1 more line)"]);
});

type ChatRequest = Record<string, unknown>;
type ChatMessage = { role?: string; content?: unknown };

const textChunk = (text: string) => ({ choices: [{ delta: { content: text } }] });
const toolCallChunk = (id: string, name: string, args: Record<string, unknown>) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }]
});

/** The prompt a model request belongs to, and the answer of the tool the model called for it, if any. */
function readModelRequest(body: ChatRequest): { prompt: string; toolResult: string | null } {
  const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  const prompt = typeof messages[lastUser]?.content === "string" ? (messages[lastUser].content as string) : "";
  const results = messages.slice(lastUser + 1).filter((message) => message.role === "tool");
  return { prompt, toolResult: results.length > 0 ? String(results[results.length - 1].content) : null };
}

/**
 * The scripted model: a prompt whose last line is "write <file> <word>" makes it write that word
 * to that file, and once the tool has answered it says so. Any other prompt it only answers.
 */
function scriptedReply(request: { prompt: string; toolResult: string | null }, ordinal: number): unknown[] {
  if (request.toolResult !== null) return [textChunk(`Wrote it (${ordinal}).`)];
  const write = /^write (\S+) (\S+)$/.exec(request.prompt.split("\n").pop() ?? "");
  if (write) return [toolCallChunk(`call_${ordinal}`, "babel_fs_write", { path: write[1], content: `${write[2]}\n` })];
  return [textChunk(`Nothing to do (${ordinal}).`)];
}

/** What a test sees of the scripted model, and how it makes the model wait. */
interface ScriptedModel {
  /** Requests the model has received. */
  requests: number;
  /** Prompts the model was asked to act on, in the order they arrived. */
  prompts: string[];
  /** A request that arrives while this is set is answered only once the promise resolves. */
  hold: Promise<void> | null;
}

/** Makes the model wait with its replies to the requests that arrive from now on, until the returned function is called. */
function holdModel(model: ScriptedModel): () => void {
  let release = (): void => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  model.hold = hold;
  return () => {
    if (model.hold === hold) model.hold = null;
    release();
  };
}

/** Resolves once `condition` holds. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

interface PairedDaemon {
  url: string;
  /** A git repository with one commit, whose a.txt reads "alpha". */
  repo: string;
  /** A directory outside of any git repository. */
  plain: string;
  modelId: string;
  daemon: Awaited<ReturnType<typeof createBabelDaemon>>;
  model: ScriptedModel;
}

/** Runs `fn` against a daemon with a private home whose only model is the scripted one. */
async function withPairedDaemon(fn: (ctx: PairedDaemon) => Promise<void>): Promise<void> {
  const model: ScriptedModel = { requests: 0, prompts: [], hold: null };
  const provider = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const request = readModelRequest(JSON.parse(raw || "{}") as ChatRequest);
      model.requests += 1;
      if (request.toolResult === null) model.prompts.push(request.prompt);
      const chunks = scriptedReply(request, model.requests);
      void (model.hold ?? Promise.resolve()).then(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
  });
  const providerPort = await listen(provider);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-checkpoint-"));
  const repo = path.join(home, "repo");
  const plain = path.join(home, "plain");
  fs.mkdirSync(repo);
  fs.mkdirSync(plain);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\n");
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=Repo Owner", "-c", "user.email=owner@example.invalid", "commit", "-q", "-m", "Initial commit");

  const daemon = await createBabelDaemon({
    port: 0,
    bindHost: "127.0.0.1",
    babelHomeDir: home,
    sqlitePath: path.join(home, "babel.sqlite"),
    vaultKeyPath: path.join(home, "vault.key"),
    userModulesDir: path.join(home, "modules"),
    defaultWorkspaceDir: plain,
    staticDir: null,
    authToken: DAEMON_TOKEN
  });
  const registered = daemon.providers.upsert({
    name: "Scripted Provider",
    kind: "openai",
    baseUrl: `http://127.0.0.1:${providerPort}/v1`,
    apiKey: "scripted-key",
    defaultModels: ["scripted-model"]
  });
  const port = await daemon.listen();

  try {
    await fn({ url: `http://127.0.0.1:${port}`, repo, plain, modelId: `${registered.id}::scripted-model`, daemon, model });
  } finally {
    model.hold = null;
    await daemon.close();
    await closeServer(provider);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("the CLI client reports, undoes and redoes the file changes of a turn and passes on why the daemon refused", async () => {
  await withPairedDaemon(async (ctx) => {
    const client = await connectBabelClient({ url: ctx.url, token: DAEMON_TOKEN });
    try {
      const { session } = await client.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "full" });
      const turn = (prompt: string) => ctx.daemon.sessions.runSessionTurn({ sessionId: session.id, prompt, onEvent() {} });
      const file = (): string => fs.readFileSync(path.join(ctx.repo, "a.txt"), "utf8");

      assert.deepEqual(await client.getCheckpoints(session.id), status());
      await assert.rejects(() => client.undoSession(session.id), /^Error: Nothing to undo: no turn of this conversation has a checkpoint/);

      await turn("write a.txt first");
      assert.equal(file(), "first\n");
      assert.deepEqual(
        await client.getCheckpoints(session.id),
        status({ canUndo: true, undoCount: 1, latestUndoPrompt: "write a.txt first" })
      );

      assert.deepEqual(await client.undoSession(session.id), {
        ok: true,
        seq: 1,
        restoredPrompt: "write a.txt first",
        changedFiles: ["a.txt"],
        canUndo: false,
        canRedo: true
      });
      assert.equal(file(), "alpha\n");
      assert.deepEqual(await client.getCheckpoints(session.id), status({ canRedo: true, redoCount: 1 }));

      assert.deepEqual(await client.redoSession(session.id), {
        ok: true,
        seq: 1,
        changedFiles: ["a.txt"],
        canUndo: true,
        canRedo: false
      });
      assert.equal(file(), "first\n");
      await assert.rejects(() => client.redoSession(session.id), /^Error: Nothing to redo: no undone turn of this conversation is left\.$/);

      for (const call of [client.getCheckpoints, client.undoSession, client.redoSession]) {
        await assert.rejects(() => call("sess_missing"), /^Error: Session not found\.$/);
      }

      // While a turn of the session runs, the daemon answers 409 and the client rejects with its reason.
      const release = holdModel(ctx.model);
      const requestsBefore = ctx.model.requests;
      const running = turn("anything else?");
      running.catch(() => {});
      await until(() => ctx.model.requests === requestsBefore + 1, "the request of the running turn");
      const busy = new RegExp(`^Error: Session "${session.id}" already has an active turn running\\. Abort it first or wait for completion\\.$`);
      await assert.rejects(() => client.undoSession(session.id), busy);
      await assert.rejects(() => client.redoSession(session.id), busy);
      release();
      await running;
      assert.equal((await client.undoSession(session.id)).seq, 1);

      // A workspace outside of git has no checkpoints, which the client reports rather than rejects.
      const plain = await client.createSession({ workspaceDir: ctx.plain, modelId: ctx.modelId, permissionMode: "full" });
      const reason = "The workspace is not inside a git work tree.";
      assert.deepEqual(await client.getCheckpoints(plain.session.id), status({ supported: false, reason }));
      await assert.rejects(
        () => client.undoSession(plain.session.id),
        (err: Error) => err.message === `Checkpoints are not available for this session. ${reason} ${LIMITS}`
      );
    } finally {
      await client.close();
    }
  });
});

interface TuiProcess {
  /** What the TUI has printed on stdout, without control sequences. */
  stdout: () => string;
  /** Enters one line, as a person at the terminal would. */
  type: (line: string) => void;
  /** Sends keystrokes as a terminal delivers them, without a line end of its own. */
  key: (data: string) => void;
  /**
   * Resolves once the TUI has printed `text` at least `count` times on stdout. The control
   * sequences with which a line editor moves the cursor and clears the line are not text.
   */
  waitFor: (text: string, count?: number) => Promise<void>;
  /** Closes the terminal input and resolves with the exit code. */
  end: () => Promise<number | null>;
  stop: () => void;
}

/**
 * Preload that makes the pipes of a CLI process report as a terminal. The TUI then runs the code
 * it runs in a real terminal: its line editor echoes, completes on Tab and takes text to edit.
 */
const TERMINAL_PRELOAD = path.join(CLI_HOME, "as-terminal.mjs");
fs.writeFileSync(
  TERMINAL_PRELOAD,
  [
    "process.stdin.isTTY = true;",
    "process.stdout.isTTY = true;",
    "process.stderr.isTTY = true;",
    "process.stdout.columns = 100;",
    "process.stderr.columns = 100;",
    "process.stdin.setRawMode = () => process.stdin;",
    ""
  ].join("\n"),
  "utf8"
);

/**
 * Starts the interactive TUI of the built CLI in `cwd` with its terminal replaced by pipes. With
 * `terminal`, the TUI is made to treat those pipes as a terminal.
 */
function startTui(ctx: PairedDaemon, cwd: string, options: { terminal?: boolean } = {}): TuiProcess {
  const env = cliEnv();
  if (options.terminal) {
    env.TERM = "xterm-256color";
    env.NO_COLOR = "1";
  }
  const child = spawn(
    process.execPath,
    [
      ...(options.terminal ? ["--import", pathToFileURL(TERMINAL_PRELOAD).href] : []),
      CLI_ENTRY,
      "--mode",
      "auto",
      "--model",
      ctx.modelId,
      "--cwd",
      cwd,
      "--url",
      ctx.url,
      "--token",
      DAEMON_TOKEN
    ],
    { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  let stdout = "";
  let stderr = "";
  let exitCode: number | null | undefined;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      exitCode = code;
      resolve(code);
    });
  });

  const printed = (): string => stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

  return {
    stdout: printed,
    type: (line) => {
      child.stdin.write(`${line}\n`);
    },
    key: (data) => {
      child.stdin.write(data);
    },
    waitFor: (text, count = 1) =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 30_000;
        const check = (): void => {
          if (printed().split(text).length - 1 >= count) return resolve();
          if (exitCode !== undefined || Date.now() > deadline) {
            const why = exitCode !== undefined ? `exited with code ${exitCode}` : "did not answer in time";
            return reject(
              new Error(`The TUI ${why} before printing ${JSON.stringify(text)} ${count} time(s).\nstdout: ${stdout}\nstderr: ${stderr}`)
            );
          }
          setTimeout(check, 20);
        };
        check();
      }),
    end: () => {
      child.stdin.end();
      return new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`The TUI did not exit after its input was closed.\nstdout: ${stdout}\nstderr: ${stderr}`)),
          30_000
        );
        exited.then(resolve, reject).finally(() => clearTimeout(timer));
      });
    },
    stop: () => {
      if (exitCode === undefined) child.kill();
    }
  };
}

const TELLS_REVERTED = "The next turn tells the model that the files were reverted. /redo applies the changes again.";
const TELLS_RESTORED = "The next turn tells the model that the files were restored. /undo reverts them again.";

test("the TUI undoes and redoes the file changes of a turn with /undo and /redo and prints the prompt of the reverted turn", async () => {
  await withPairedDaemon(async (ctx) => {
    const file = (): string => fs.readFileSync(path.join(ctx.repo, "a.txt"), "utf8");
    const tui = startTui(ctx, ctx.repo);
    try {
      await tui.waitFor("/help for commands");

      tui.type("/help");
      await tui.waitFor("/undo              Revert the workspace files to before the latest turn that changed them, and bring back its prompt\n");
      await tui.waitFor("/redo              Reapply the file changes of the turn undone last (both: local git repositories only;\n");

      // Before a turn changed a file there is nothing to undo or to redo.
      tui.type("/undo");
      await tui.waitFor("Nothing to undo: no turn of this conversation has a checkpoint of the workspace files.\n\n");
      tui.type("/redo");
      await tui.waitFor("Nothing to redo: no undone turn of this conversation is left.\n\n");

      tui.type("write a.txt first");
      await tui.waitFor("Wrote it (2).");
      assert.equal(file(), "first\n");

      tui.type("/undo");
      await tui.waitFor(
        `✓ Restored 1 file to its state before the turn.\n  a.txt\n  ${TELLS_REVERTED}\n  Prompt of that turn:\n    write a.txt first\n\n`
      );
      assert.equal(file(), "alpha\n");
      assert.equal(tui.stdout().includes("It is in the input line"), false, "input that is no terminal has no line to edit");

      tui.type("/redo");
      await tui.waitFor(`✓ Restored 1 file to its state after the turn.\n  a.txt\n  ${TELLS_RESTORED}\n\n`);
      assert.equal(file(), "first\n");
      tui.type("/redo");
      await tui.waitFor("Nothing to redo: no undone turn of this conversation is left.\n\n", 2);

      // The command went to the daemon: the next turn tells the model what happened to the files.
      tui.type("anything else?");
      await tui.waitFor("Nothing to do (3).");
      assert.equal(
        ctx.model.prompts.at(-1),
        '[Workspace notice] The workspace files were restored to their state after the earlier turn that began with "write a.txt first".\n\nanything else?'
      );

      tui.type("/exit");
      assert.equal(await tui.end(), 0);
    } finally {
      tui.stop();
    }

    // In a folder without git the commands say that there are no checkpoints, and why.
    const plain = startTui(ctx, ctx.plain);
    try {
      await plain.waitFor("/help for commands");
      plain.type("/undo");
      await plain.waitFor(`/undo is not available for this session: The workspace is not inside a git work tree.\n  ${LIMITS}\n\n`);
      plain.type("/redo");
      await plain.waitFor(`/redo is not available for this session: The workspace is not inside a git work tree.\n  ${LIMITS}\n\n`);
      plain.type("/exit");
      assert.equal(await plain.end(), 0);
    } finally {
      plain.stop();
    }
  });
});

test("in a terminal the TUI completes /undo on Tab and puts the prompt of the reverted turn into the input line to edit and send again", async () => {
  await withPairedDaemon(async (ctx) => {
    const file = (): string => fs.readFileSync(path.join(ctx.repo, "a.txt"), "utf8");
    const tui = startTui(ctx, ctx.repo, { terminal: true });
    try {
      await tui.waitFor("/help for commands");

      tui.key("write a.txt first\r");
      await tui.waitFor("Wrote it (2).");
      assert.equal(file(), "first\n");

      // "/un" has one completion.
      tui.key("/un\t");
      await tui.waitFor("› /undo");
      tui.key("\r");
      await tui.waitFor("It is in the input line: edit it, or press Enter to send it again.");
      // The prompt was echoed when it was typed and is written a second time into the new input line.
      await tui.waitFor("› write a.txt first", 2);
      assert.equal(file(), "alpha\n");

      // The line is edited like any other: the last word is replaced and the prompt sent.
      tui.key("\x7f".repeat("first".length));
      tui.key("second\r");
      await tui.waitFor("Wrote it (4).");
      assert.equal(file(), "second\n");
      assert.equal(
        ctx.model.prompts.at(-1),
        '[Workspace notice] The workspace files were reverted to their state before the earlier turn that began with "write a.txt first". File changes made from that turn onward are no longer on disk.\n\nwrite a.txt second'
      );

      tui.key("/exit\r");
      assert.equal(await tui.end(), 0);
    } finally {
      tui.stop();
    }
  });
});
