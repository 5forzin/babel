import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCliArgs } from "../dist/args.js";
import { createMarkdownStream } from "../dist/markdown.js";
import { expandAtFileMentions, parseAgentSpec } from "../dist/runner.js";

test("parseCliArgs supports --flag=value, new commands, typos, and rejects conflicting flags", () => {
  const runArgs = parseCliArgs([
    "run",
    "Fix",
    "tests",
    "--model=fable",
    "--effort=max",
    "--mode=full",
    "--worktree=optional",
    "--timeout=120",
    "--max-rounds=12",
    "--redact-secrets",
    "--json"
  ]);
  assert.equal(runArgs.command, "run");
  assert.equal(runArgs.prompt, "Fix tests");
  assert.equal(runArgs.model, "fable");
  assert.equal(runArgs.effort, "max");
  assert.equal(runArgs.mode, "full");
  assert.equal(runArgs.worktree, true);
  assert.equal(runArgs.worktreeOptional, true);
  assert.equal(runArgs.timeoutSec, 120);
  assert.equal(runArgs.maxRounds, 12);
  assert.equal(runArgs.redactSecrets, true);
  assert.equal(runArgs.json, true);

  assert.throws(() => parseCliArgs(["run", "hi", "--json", "--stream-json"]), /Cannot combine/);
  assert.throws(() => parseCliArgs(["doctr"]), /Did you mean "babel doctor"/);

  const initialPromptTui = parseCliArgs(["fix the auth bug"]);
  assert.equal(initialPromptTui.command, "tui");
  assert.equal(initialPromptTui.prompt, "fix the auth bug");

  const wtArgs = parseCliArgs(["worktree", "merge", "babel/agent-coder-123"]);
  assert.equal(wtArgs.command, "worktree");
  assert.deepEqual(wtArgs.positionals, ["merge", "babel/agent-coder-123"]);
});

test("parseAgentSpec supports Windows-safe key=value syntax and pipe syntax", () => {
  const kv = parseAgentSpec("role=Architect,model=opus,worktree=true,task=Design the API, carefully", "", {
    worktree: false,
    worktreeOptional: false
  });
  assert.equal(kv.role, "Architect");
  assert.equal(kv.model, "opus");
  assert.equal(kv.worktree, true);
  assert.equal(kv.prompt, "Design the API, carefully");

  const piped = parseAgentSpec("Coder|fable|Implement handler", "", {
    worktree: true,
    worktreeOptional: false
  });
  assert.equal(piped.role, "Coder");
  assert.equal(piped.model, "fable");
  assert.equal(piped.worktree, true);
  assert.equal(piped.prompt, "Implement handler");
});

test("expandAtFileMentions expands safe in-workspace files and ignores traversal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-at-"));
  try {
    fs.writeFileSync(path.join(tmp, "hello.ts"), "export const x = 42;\n", "utf8");
    const res = expandAtFileMentions("Review @hello.ts and @../outside.txt", tmp);
    assert.deepEqual(res.attached, ["hello.ts"]);
    assert.match(res.text, /<file path="hello.ts">/);
    assert.match(res.text, /export const x = 42;/);
    assert.doesNotMatch(res.text, /outside\.txt">/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createMarkdownStream renders headings and fenced code blocks cleanly in color mode and passes raw text when disabled", () => {
  let colorOut = "";
  const stream = createMarkdownStream((s) => {
    colorOut += s;
  }, true);
  stream.push("# Title\n```ts\nconst x = 1;\n```\n");
  stream.flush();
  assert.match(colorOut, /Title/);
  assert.match(colorOut, /┌─ ts/);
  assert.match(colorOut, /└─+/);

  let rawOut = "";
  const rawStream = createMarkdownStream((s) => {
    rawOut += s;
  }, false);
  rawStream.push("**raw** `code`");
  rawStream.flush();
  assert.equal(rawOut, "**raw** `code`");
});
