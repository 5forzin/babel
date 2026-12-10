import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWorkspaceTools } from "../dist/index.js";

function createWorkspace(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-ws-tools-"));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  };
}

function findTool(dir: string, name: string) {
  const tool = createWorkspaceTools(dir, { allowWrite: true, allowExec: true }).find((t) => t.name === name);
  assert.ok(tool, `tool ${name} must be registered`);
  return tool;
}

/** Invocation of the current Node binary that is valid in both PowerShell and POSIX sh. */
function nodeCommand(script: string, ...args: string[]): string {
  const prefix = process.platform === "win32" ? "& " : "";
  return `${prefix}"${process.execPath}" ${[script, ...args].join(" ")}`;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return condition();
}

test("createWorkspaceTools marks only the observing tools as read-only", () => {
  const ws = createWorkspace();
  try {
    const flags = (options?: { allowWrite?: boolean; allowExec?: boolean }): Record<string, boolean> =>
      Object.fromEntries(createWorkspaceTools(ws.dir, options).map((tool) => [tool.name, tool.readOnly === true]));

    assert.deepEqual(flags({ allowWrite: true, allowExec: true }), {
      babel_fs_list: true,
      babel_fs_glob: true,
      babel_fs_grep: true,
      babel_fs_read: true,
      babel_fs_edit: false,
      babel_fs_write: false,
      babel_shell_exec: false
    });
    assert.deepEqual(flags(), {
      babel_fs_list: true,
      babel_fs_glob: true,
      babel_fs_grep: true,
      babel_fs_read: true
    });
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_edit writes $ substitution patterns literally", async () => {
  const ws = createWorkspace();
  try {
    const file = path.join(ws.dir, "price.ts");
    fs.writeFileSync(file, "const label = PLACEHOLDER;\nconst other = 1;\n");
    const edit = findTool(ws.dir, "babel_fs_edit");

    const replacement = "\"$& costs $$5 ($' / $`)\"";
    const res = await edit.execute({ path: "price.ts", target: "PLACEHOLDER", replacement });
    assert.equal(res.ok, true, res.output);
    assert.equal(fs.readFileSync(file, "utf8"), `const label = ${replacement};\nconst other = 1;\n`);
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_edit matches LF targets in CRLF files and keeps CRLF on disk", async () => {
  const ws = createWorkspace();
  try {
    const file = path.join(ws.dir, "windows.txt");
    fs.writeFileSync(file, "alpha\r\nbeta\r\ngamma\r\n");
    const edit = findTool(ws.dir, "babel_fs_edit");

    const res = await edit.execute({ path: "windows.txt", target: "alpha\nbeta\n", replacement: "one\ntwo\nthree\n" });
    assert.equal(res.ok, true, res.output);
    assert.equal(fs.readFileSync(file, "utf8"), "one\r\ntwo\r\nthree\r\ngamma\r\n");
    assert.match(res.output, /CRLF line endings preserved/);
    assert.doesNotMatch(res.output, /\r/);
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_edit rejects missing and ambiguous targets and honors replaceAll", async () => {
  const ws = createWorkspace();
  try {
    const file = path.join(ws.dir, "calls.ts");
    const original = "run();\nwait();\nrun();\nrun();\n";
    fs.writeFileSync(file, original);
    const edit = findTool(ws.dir, "babel_fs_edit");

    const missing = await edit.execute({ path: "calls.ts", target: "stop();", replacement: "x" });
    assert.equal(missing.ok, false);
    assert.match(missing.output, /Target snippet not found in calls\.ts/);
    assert.equal(fs.readFileSync(file, "utf8"), original);

    const ambiguous = await edit.execute({ path: "calls.ts", target: "run();", replacement: "start();" });
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.output, /matches 3 locations in calls\.ts \(lines 1, 3, 4\)/);
    assert.match(ambiguous.output, /Nothing was changed/);
    assert.match(ambiguous.output, /replaceAll: true/);
    assert.equal(fs.readFileSync(file, "utf8"), original);

    const all = await edit.execute({ path: "calls.ts", target: "run();", replacement: "start();", replaceAll: true });
    assert.equal(all.ok, true, all.output);
    assert.match(all.output, /^Patched calls\.ts: 3 replacements, \+3 -3 lines/);
    assert.equal(fs.readFileSync(file, "utf8"), "start();\nwait();\nstart();\nstart();\n");
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_edit returns a contextual diff and a structured diff preview", async () => {
  const ws = createWorkspace();
  try {
    fs.mkdirSync(path.join(ws.dir, "src"));
    const file = path.join(ws.dir, "src", "list.txt");
    fs.writeFileSync(file, "one\ntwo\nthree\nfour\nfive\nsix\n");
    const edit = findTool(ws.dir, "babel_fs_edit");

    const res = await edit.execute({ path: "src/list.txt", target: "four", replacement: "FOUR\n4.5" });
    assert.equal(res.ok, true, res.output);
    assert.equal(
      res.output,
      [
        "Patched src/list.txt: 1 replacement, +2 -1 lines",
        "@@ -2,5 +2,6 @@",
        " two",
        " three",
        "-four",
        "+FOUR",
        "+4.5",
        " five",
        " six"
      ].join("\n")
    );
    assert.ok(res.diff, "a structured diff preview is expected");
    assert.equal(res.diff.filePath, "src/list.txt");
    assert.equal(res.diff.additions, 2);
    assert.equal(res.diff.deletions, 1);
    assert.match(res.diff.unifiedDiff, /^--- a\/src\/list\.txt\n\+\+\+ b\/src\/list\.txt\n@@ -2,5 \+2,6 @@\n/);

    const noop = await edit.execute({ path: "src/list.txt", target: "one", replacement: "one" });
    assert.equal(noop.ok, true);
    assert.match(noop.output, /No changes written/);
    assert.equal(noop.diff, undefined);
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_read appends an explicit truncation notice with file totals", async () => {
  const ws = createWorkspace();
  try {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`);
    const content = `${lines.join("\n")}\n`;
    fs.writeFileSync(path.join(ws.dir, "big.txt"), content);
    fs.writeFileSync(path.join(ws.dir, "small.txt"), "first\nsecond\n");
    fs.writeFileSync(path.join(ws.dir, "wide.txt"), "x".repeat(5000));
    const read = findTool(ws.dir, "babel_fs_read");

    const untouched = await read.execute({ path: "small.txt" });
    assert.equal(untouched.output, "first\nsecond\n");

    const full = await read.execute({ path: "big.txt", maxChars: 256 });
    assert.equal(full.ok, true);
    const [body, notice] = full.output.split("\n[babel_fs_read truncated: ");
    assert.ok(notice, "a truncated read must end with the truncation notice");
    const shown = body.split("\n");
    assert.deepEqual(shown, lines.slice(0, shown.length), "only whole lines are shown");
    assert.ok(body.length <= 256);
    assert.equal(
      notice,
      `showing lines 1-${shown.length} of 500 (${body.length + 1} of ${content.length} chars). Continue with startLine=${shown.length + 1}. Do not edit or rewrite this file from a partial view.]`
    );

    const ranged = await read.execute({ path: "big.txt", startLine: 10, endLine: 400, maxChars: 256 });
    const [rangedBody, rangedNotice] = ranged.output.split("\n[babel_fs_read truncated: ");
    const rangedLines = rangedBody.split("\n");
    assert.equal(rangedLines[0], "10: line 10");
    const lastShown = 10 + rangedLines.length - 1;
    assert.equal(rangedLines[rangedLines.length - 1], `${lastShown}: line ${lastShown}`);
    assert.equal(
      rangedNotice,
      `showing lines 10-${lastShown} of requested 10-400 (file has 500 lines, ${content.length} chars). Continue with startLine=${lastShown + 1}. Do not edit or rewrite this file from a partial view.]`
    );

    const fits = await read.execute({ path: "big.txt", startLine: 499, endLine: 900 });
    assert.equal(fits.output, "499: line 499\n500: line 500");

    const beyond = await read.execute({ path: "big.txt", startLine: 600, endLine: 700 });
    assert.equal(beyond.output, `(no lines in range 600-700; file has 500 lines, ${content.length} chars)`);

    const wide = await read.execute({ path: "wide.txt", maxChars: 300 });
    assert.ok(wide.output.startsWith("x".repeat(300)));
    assert.match(wide.output, /truncated: showing the first 300 of 5000 chars; line 1 is cut mid-line/);
    assert.match(wide.output, /file has 1 lines, 5000 chars/);
  } finally {
    ws.cleanup();
  }
});

test("babel_shell_exec keeps the head and tail of long output and reports exit codes", async () => {
  const ws = createWorkspace();
  try {
    fs.writeFileSync(
      path.join(ws.dir, "emit.mjs"),
      [
        'process.stdout.write("HEAD-MARKER\\n");',
        "for (let i = 0; i < 2000; i += 1) process.stdout.write(`filler line ${i} ${\"x\".repeat(20)}\\n`);",
        'process.stdout.write("TAIL-MARKER\\n");'
      ].join("\n")
    );
    fs.writeFileSync(path.join(ws.dir, "fail.mjs"), 'console.error("boom"); process.exit(3);\n');
    const exec = findTool(ws.dir, "babel_shell_exec");

    const long = await exec.execute({ command: nodeCommand("emit.mjs") });
    assert.equal(long.ok, true, long.output);
    assert.ok(long.output.startsWith("HEAD-MARKER"), "the head of the output is kept");
    assert.ok(long.output.endsWith("TAIL-MARKER"), "the tail of the output is kept");
    const marker = long.output.match(/\n\[\.\.\. (\d+) chars omitted \.\.\.\]\n/);
    assert.ok(marker, "an explicit omission marker separates head and tail");
    assert.ok(Number(marker[1]) > 40_000, `omitted count should reflect the dropped middle, got ${marker[1]}`);
    assert.ok(long.output.length < 17_000, `output must stay bounded, got ${long.output.length}`);

    const short = await exec.execute({ command: nodeCommand("-e", "\"console.log('ready')\"") });
    assert.equal(short.ok, true, short.output);
    assert.equal(short.output, "ready");

    const failed = await exec.execute({ command: nodeCommand("fail.mjs") });
    assert.equal(failed.ok, false);
    assert.match(failed.output, /boom/);
    assert.match(failed.output, /\[exit code [1-9]\d*\]$/);
  } finally {
    ws.cleanup();
  }
});

test("babel_shell_exec terminates the whole process tree on abort and on timeout", async () => {
  const ws = createWorkspace();
  const spawned: number[] = [];
  try {
    fs.writeFileSync(
      path.join(ws.dir, "tree.mjs"),
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'console.log("tree started");',
        // The pid file is published after the log line has had time to reach the captured pipe.
        "setTimeout(() => {",
        "  fs.writeFileSync(process.argv[2], JSON.stringify({ parent: process.pid, child: child.pid }));",
        "}, 300);",
        "setInterval(() => {}, 1000);"
      ].join("\n")
    );
    const exec = findTool(ws.dir, "babel_shell_exec");

    const readPids = (file: string): { parent: number; child: number } | null => {
      try {
        return JSON.parse(fs.readFileSync(path.join(ws.dir, file), "utf8")) as { parent: number; child: number };
      } catch {
        return null;
      }
    };

    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = exec.execute(
      { command: nodeCommand("tree.mjs", "abort-pids.json"), timeoutMs: 120_000 },
      { signal: controller.signal }
    );
    assert.ok(await waitFor(() => readPids("abort-pids.json") !== null, 20_000), "the command tree must start");
    const abortPids = readPids("abort-pids.json")!;
    spawned.push(abortPids.parent, abortPids.child);
    assert.ok(isProcessAlive(abortPids.child), "the grandchild runs before the abort");

    controller.abort();
    const aborted = await pending;
    assert.equal(aborted.ok, false);
    assert.match(aborted.output, /tree started/);
    assert.match(aborted.output, /\[command aborted; process tree terminated\]$/);
    assert.ok(Date.now() - startedAt < 60_000, "abort must not wait for the command timeout");
    assert.ok(
      await waitFor(() => !isProcessAlive(abortPids.parent) && !isProcessAlive(abortPids.child), 10_000),
      "every process of the aborted command must be gone"
    );

    const timedOut = await exec.execute({ command: nodeCommand("tree.mjs", "timeout-pids.json"), timeoutMs: 2000 });
    const timeoutPids = readPids("timeout-pids.json");
    if (timeoutPids) spawned.push(timeoutPids.parent, timeoutPids.child);
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.output, /\[command timed out after 2s; process tree terminated\]$/);
    if (timeoutPids) {
      assert.ok(
        await waitFor(() => !isProcessAlive(timeoutPids.parent) && !isProcessAlive(timeoutPids.child), 10_000),
        "every process of the timed-out command must be gone"
      );
    }

    const preAborted = await exec.execute({ command: nodeCommand("tree.mjs", "never.json") }, { signal: controller.signal });
    assert.equal(preAborted.ok, false);
    assert.match(preAborted.output, /command not started/);
    assert.equal(fs.existsSync(path.join(ws.dir, "never.json")), false);
  } finally {
    for (const pid of spawned) {
      try {
        process.kill(pid);
      } catch {
        /* already terminated */
      }
    }
    ws.cleanup();
  }
});
