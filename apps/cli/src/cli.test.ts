import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCliArgs } from "../dist/args.js";
import { createMarkdownStream } from "../dist/markdown.js";
import { describeIncompleteTurn, expandAtFileMentions, loadOutputSchema, parseAgentSpec } from "../dist/runner.js";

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

test("parseCliArgs reads the turn guardrail flags of babel run", () => {
  const spaced = parseCliArgs([
    "run",
    "Summarize",
    "the",
    "report",
    "--output-schema",
    "schema.json",
    "--max-budget-usd",
    "0.25",
    "--max-budget-tokens",
    "50000"
  ]);
  assert.equal(spaced.command, "run");
  assert.equal(spaced.prompt, "Summarize the report");
  assert.equal(spaced.outputSchema, "schema.json");
  assert.equal(spaced.maxBudgetUsd, 0.25);
  assert.equal(spaced.maxBudgetTokens, 50000);

  // Only the first "=" separates a flag from its value, so inline JSON containing "=" stays intact.
  const inlineSchema = '{"type":"object","properties":{"a=b":{"type":"string"}},"required":["a=b"]}';
  const inline = parseCliArgs([
    "-p",
    "Summarize",
    `--output-schema=${inlineSchema}`,
    "--max-budget-usd=1e-3",
    "--max-budget-tokens=1"
  ]);
  assert.equal(inline.command, "run", "-p selects babel run");
  assert.equal(inline.outputSchema, inlineSchema);
  assert.equal(inline.maxBudgetUsd, 0.001);
  assert.equal(inline.maxBudgetTokens, 1);

  const separateValue = parseCliArgs(["run", "Summarize", "--output-schema", inlineSchema]);
  assert.equal(separateValue.outputSchema, inlineSchema);

  const plain = parseCliArgs(["run", "Summarize"]);
  assert.equal(plain.outputSchema, undefined);
  assert.equal(plain.maxBudgetUsd, undefined);
  assert.equal(plain.maxBudgetTokens, undefined);
});

test("parseCliArgs rejects malformed turn guardrail values", () => {
  for (const value of ["0", "-1", "abc", "", "Infinity", "NaN"]) {
    assert.throws(
      () => parseCliArgs(["run", "hi", "--max-budget-usd", value]),
      /^Error: Invalid --max-budget-usd value\. Expected an amount greater than 0\.$/,
      `--max-budget-usd ${JSON.stringify(value)}`
    );
  }
  for (const value of ["0", "-5", "1.5", "abc", "", "9007199254740993"]) {
    assert.throws(
      () => parseCliArgs(["run", "hi", "--max-budget-tokens", value]),
      /^Error: Invalid --max-budget-tokens value\. Expected a positive integer\.$/,
      `--max-budget-tokens ${JSON.stringify(value)}`
    );
  }
  for (const argv of [
    ["run", "hi", "--output-schema", "   "],
    ["run", "hi", "--output-schema="]
  ]) {
    assert.throws(
      () => parseCliArgs(argv),
      /^Error: Invalid --output-schema value\. Expected a file path or inline JSON\.$/,
      argv.join(" ")
    );
  }
  for (const flag of ["--output-schema", "--max-budget-usd", "--max-budget-tokens"]) {
    assert.throws(() => parseCliArgs(["run", "hi", flag]), new RegExp(`^Error: Missing value for flag ${flag}$`));
  }
});

test("parseCliArgs accepts turn guardrail flags only for babel run", () => {
  const onlyRun = /^Error: --output-schema, --max-budget-usd and --max-budget-tokens are only supported by "babel run"\.$/;
  assert.throws(() => parseCliArgs(["swarm", "Audit auth", "--max-budget-tokens", "1000"]), onlyRun);
  assert.throws(() => parseCliArgs(["models", "--max-budget-usd", "1"]), onlyRun);
  assert.throws(() => parseCliArgs(["fix the auth bug", "--output-schema", '{"type":"object"}']), onlyRun, "interactive TUI");
  assert.throws(() => parseCliArgs(["--max-budget-tokens", "1000"]), onlyRun, "no command");

  assert.equal(parseCliArgs(["run", "hi", "--max-budget-tokens", "1000"]).command, "run");
  assert.equal(parseCliArgs(["--prompt-file", "prompt.txt", "--max-budget-usd", "2"]).command, "run");
});

test("loadOutputSchema reads a schema file or inline JSON and rejects anything that is not a JSON object", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-schema-"));
  const schema = {
    type: "object",
    properties: { answer: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
    required: ["answer"]
  };
  try {
    const plainFile = path.join(tmp, "schema.json");
    fs.writeFileSync(plainFile, JSON.stringify(schema, null, 2), "utf8");
    assert.deepEqual(loadOutputSchema(plainFile), schema);

    const bomFile = path.join(tmp, "schema-bom.json");
    fs.writeFileSync(bomFile, `﻿${JSON.stringify(schema)}`, "utf8");
    assert.deepEqual(loadOutputSchema(bomFile), schema, "a UTF-8 byte order mark is ignored");

    const utf16File = path.join(tmp, "schema-utf16.json");
    fs.writeFileSync(utf16File, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify(schema), "utf16le")]));
    assert.deepEqual(loadOutputSchema(utf16File), schema, "UTF-16 files written by Windows shells are decoded");

    assert.deepEqual(loadOutputSchema(JSON.stringify(schema)), schema);
    assert.deepEqual(loadOutputSchema(`\n  ${JSON.stringify(schema, null, 2)}\n`), schema);

    const brokenFile = path.join(tmp, "broken.json");
    fs.writeFileSync(brokenFile, "{ not json", "utf8");
    assert.throws(
      () => loadOutputSchema(brokenFile),
      (err: unknown) =>
        err instanceof Error && err.message.startsWith(`--output-schema file "${brokenFile}" does not contain valid JSON: `)
    );

    const neither = /^Error: --output-schema is neither an existing file nor valid inline JSON: /;
    assert.throws(() => loadOutputSchema(path.join(tmp, "missing.json")), neither);
    assert.throws(() => loadOutputSchema("{ not json"), neither);
    assert.throws(() => loadOutputSchema(tmp), neither, "a directory is not a schema file");

    const notAnObject = /^Error: --output-schema must be a JSON object describing a JSON Schema\.$/;
    for (const value of ["[]", "42", '"text"', "true", "null"]) {
      assert.throws(() => loadOutputSchema(value), notAnObject, value);
    }
    const arrayFile = path.join(tmp, "array.json");
    fs.writeFileSync(arrayFile, JSON.stringify([schema]), "utf8");
    assert.throws(() => loadOutputSchema(arrayFile), notAnObject);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("describeIncompleteTurn explains each way a turn can end without finishing its work", () => {
  const finished = { sawTerminal: true, stopReason: "stop", schemaRequested: false, hasStructuredOutput: false };

  assert.equal(describeIncompleteTurn(finished), null);
  assert.equal(
    describeIncompleteTurn({ ...finished, stopReason: "structured_output", schemaRequested: true, hasStructuredOutput: true }),
    null
  );

  assert.equal(
    describeIncompleteTurn({ ...finished, sawTerminal: false }),
    "Turn did not finish cleanly (missing terminal event)."
  );
  assert.equal(
    describeIncompleteTurn({ ...finished, stopReason: "budget_exceeded" }),
    "Turn stopped before completion: the budget was reached (budget_exceeded)."
  );
  assert.equal(
    describeIncompleteTurn({ ...finished, stopReason: "max_tool_rounds" }),
    "Turn did not finish cleanly (max_tool_rounds)."
  );
  assert.equal(
    describeIncompleteTurn({ ...finished, stopReason: "structured_output_missing", schemaRequested: true }),
    "Turn did not finish cleanly (structured_output_missing)."
  );
  assert.equal(
    describeIncompleteTurn({ ...finished, stopReason: "end_turn", schemaRequested: true }),
    "Turn ended without a structured result matching --output-schema.",
    "a runtime that stops normally without a result still leaves the request unfulfilled"
  );
});
