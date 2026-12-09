import assert from "node:assert/strict";
import test from "node:test";
import { parseCliArgs } from "./args.ts";

test("parseCliArgs parses headless run, swarm, and interactive TUI invocations cleanly", () => {
  const runArgs = parseCliArgs([
    "run",
    "Fix",
    "unit",
    "tests",
    "--model",
    "fable",
    "--effort",
    "max",
    "--mode",
    "full",
    "--worktree",
    "--json"
  ]);
  assert.equal(runArgs.command, "run");
  assert.equal(runArgs.prompt, "Fix unit tests");
  assert.equal(runArgs.model, "fable");
  assert.equal(runArgs.effort, "max");
  assert.equal(runArgs.mode, "full");
  assert.equal(runArgs.worktree, true);
  assert.equal(runArgs.json, true);

  const shortPrint = parseCliArgs(["-p", "Summarize repo", "-m", "opus", "-q"]);
  assert.equal(shortPrint.command, "run");
  assert.equal(shortPrint.prompt, "Summarize repo");
  assert.equal(shortPrint.model, "opus");
  assert.equal(shortPrint.quiet, true);

  const swarmArgs = parseCliArgs([
    "swarm",
    "Audit security",
    "--models",
    "opus,fable,gpt-6.2",
    "--preset",
    "review",
    "--agent",
    "QA|sonnet|Check edge cases"
  ]);
  assert.equal(swarmArgs.command, "swarm");
  assert.equal(swarmArgs.prompt, "Audit security");
  assert.deepEqual(swarmArgs.modelsList, ["opus", "fable", "gpt-6.2"]);
  assert.equal(swarmArgs.preset, "review");
  assert.deepEqual(swarmArgs.agents, ["QA|sonnet|Check edge cases"]);

  const defaultTui = parseCliArgs([]);
  assert.equal(defaultTui.command, "tui");
});
