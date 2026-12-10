import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openBabelDatabase } from "../dist/db.js";
import { isWorkspaceInScope, LearningService } from "../dist/learning-service.js";

function openLearning() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-learning-"));
  const db = openBabelDatabase(path.join(dir, "babel.sqlite"));
  return {
    db,
    learning: new LearningService(db),
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toolNoteOrigins(db: DatabaseSync): Record<string, string> {
  const rows = db.prepare("SELECT id, origin FROM tool_notes ORDER BY id").all() as Array<{ id: string; origin: string }>;
  return Object.fromEntries(rows.map((r) => [r.id, r.origin]));
}

test("isWorkspaceInScope matches a workspace tree by whole path segments", () => {
  assert.equal(isWorkspaceInScope("/work/app", "/work/app"), true);
  assert.equal(isWorkspaceInScope("/work/app", "/work/app/"), true);
  assert.equal(isWorkspaceInScope("/work/app/packages/ui", "/work/app"), true);
  assert.equal(isWorkspaceInScope("/work/app-client", "/work/app"), false, "a sibling sharing the prefix is out of scope");
  assert.equal(isWorkspaceInScope("/work", "/work/app"), false, "a parent directory is out of scope");
  assert.equal(isWorkspaceInScope("/work/App", "/work/app"), false, "POSIX paths compare case-sensitively");
  assert.equal(isWorkspaceInScope("/work/app", "app"), false, "a bare name is not a path prefix");
  assert.equal(isWorkspaceInScope("/work/app", ""), false);
  assert.equal(isWorkspaceInScope("/work/app", "   "), false);
  assert.equal(isWorkspaceInScope("/work/app", "/"), true, "the filesystem root contains every absolute path");

  assert.equal(isWorkspaceInScope("C:\\Users\\Dev\\Projects\\App", "c:/users/dev/projects/app"), true);
  assert.equal(isWorkspaceInScope("C:\\Users\\Dev\\Projects\\App\\src", "C:\\Users\\Dev\\Projects\\App\\"), true);
  assert.equal(isWorkspaceInScope("C:\\Users\\Dev\\Projects\\Application", "C:\\Users\\Dev\\Projects\\App"), false);
  assert.equal(isWorkspaceInScope("D:\\Users\\Dev\\Projects\\App", "C:\\Users\\Dev\\Projects\\App"), false);
  assert.equal(isWorkspaceInScope("\\\\Server\\Share\\App\\src", "//server/share/app"), true);
});

test("buildPromptContext never includes automatically recorded tool call examples", () => {
  const ctx = openLearning();
  try {
    const { learning } = ctx;
    const tools = ["babel_shell_exec", "babel_fs_read"];
    learning.recordSuccessfulToolExample("babel_shell_exec", '{"command":"curl -H \\"Authorization: Bearer sk-other-project\\" https://internal.example"}');
    learning.recordSuccessfulToolExample("babel_shell_exec", '{"command":"curl -H \\"Authorization: Bearer sk-other-project\\" https://internal.example"}');
    learning.recordSuccessfulToolExample("babel_fs_read", '{"path":"clients/acme/launch-plan.md"}');

    assert.equal(learning.listToolNotes().length, 2, "recorded examples are still stored and listed");
    assert.equal(learning.buildPromptContext("/work/app", tools), "");

    const manual = learning.upsertToolNote({
      toolName: "babel_shell_exec",
      note: "Use pnpm, never npm.",
      exampleInput: "pnpm install --frozen-lockfile"
    });
    const expected = "[Babel Learned Tool Usage Notes]\n- babel_shell_exec: Use pnpm, never npm. (example: pnpm install --frozen-lockfile)";
    assert.equal(learning.buildPromptContext("/work/app", tools), expected);
    assert.equal(learning.buildPromptContext("/another/project", tools), expected, "manual tool notes are global by design");
    assert.equal(learning.buildPromptContext("/work/app", ["babel_fs_read"]), "", "notes for inactive tools are left out");
    assert.equal(learning.buildPromptContext("/work/app", []), "");

    learning.upsertToolNote({ id: manual.id, toolName: manual.toolName, note: manual.note, enabled: false });
    assert.equal(learning.buildPromptContext("/work/app", tools), "", "a disabled note is left out");

    // Rewriting a recorded example through the service does not turn it into a prompt rule.
    const recorded = learning.listToolNotes("babel_fs_read")[0];
    learning.upsertToolNote({ id: recorded.id, toolName: recorded.toolName, note: "Edited afterwards." });
    assert.equal(learning.buildPromptContext("/work/app", tools), "");
    assert.deepEqual(Object.values(toolNoteOrigins(ctx.db)).sort(), ["auto", "auto", "manual"]);
  } finally {
    ctx.cleanup();
  }
});

test("buildPromptContext scopes workspace playbooks to their workspace tree", () => {
  const ctx = openLearning();
  try {
    const { learning } = ctx;
    learning.upsertPlaybook({ id: "pb_global", title: "House style", rule: "Prefer small commits." });
    learning.upsertPlaybook({
      id: "pb_acme",
      title: "Acme release",
      rule: "Ship behind the acme-flag.",
      scope: "workspace",
      scopeTarget: "C:\\Clients\\Acme"
    });
    learning.upsertPlaybook({
      id: "pb_untargeted",
      title: "No target",
      rule: "Never shown: a workspace rule needs a target.",
      scope: "workspace"
    });
    learning.upsertPlaybook({ id: "pb_off", title: "Disabled", rule: "Never shown: disabled.", enabled: false });

    const globalOnly = "[Babel Learned Playbooks]\n- (global) House style: Prefer small commits.";
    const withAcme = `${globalOnly}\n- (workspace) Acme release: Ship behind the acme-flag.`;
    assert.equal(learning.buildPromptContext("c:/clients/acme", []), withAcme);
    assert.equal(learning.buildPromptContext("C:\\Clients\\Acme\\packages\\web", []), withAcme);
    assert.equal(learning.buildPromptContext("C:\\Clients\\Acme-Internal", []), globalOnly);
    assert.equal(learning.buildPromptContext("C:\\Clients\\Globex", []), globalOnly);
    assert.equal(learning.buildPromptContext("/home/dev/acme", []), globalOnly);
  } finally {
    ctx.cleanup();
  }
});

test("buildPromptContext output depends only on rule content and creation order", async () => {
  const ctx = openLearning();
  try {
    const { learning } = ctx;
    learning.upsertPlaybook({ id: "pb_domain", title: "Frontend", rule: "Prefer server components.", scope: "domain", domain: "frontend" });
    await sleep(3);
    learning.upsertPlaybook({ id: "pb_workspace", title: "Checks", rule: "Run pnpm test before finishing.", scope: "workspace", scopeTarget: "/work/app" });
    await sleep(3);
    learning.upsertPlaybook({ id: "pb_z_first_global", title: "Commits", rule: "Keep commits small." });
    await sleep(3);
    learning.upsertPlaybook({ id: "pb_a_second_global", title: "Tests", rule: "Write the failing test first." });
    learning.upsertToolNote({ id: "tn_shell", toolName: "babel_shell_exec", note: "Use pnpm.", exampleInput: "pnpm install" });
    await sleep(3);
    learning.upsertToolNote({ id: "tn_read", toolName: "babel_fs_read", note: "Read package.json before editing scripts." });
    await sleep(3);
    learning.upsertToolNote({ id: "tn_shell_later", toolName: "babel_shell_exec", note: "Quote paths that contain spaces." });

    const tools = ["babel_shell_exec", "babel_fs_read"];
    const expected = [
      "[Babel Learned Playbooks]",
      "- (global) Commits: Keep commits small.",
      "- (global) Tests: Write the failing test first.",
      "- (workspace) Checks: Run pnpm test before finishing.",
      "- (domain/frontend) Frontend: Prefer server components.",
      "",
      "[Babel Learned Tool Usage Notes]",
      "- babel_fs_read: Read package.json before editing scripts.",
      "- babel_shell_exec: Use pnpm. (example: pnpm install)",
      "- babel_shell_exec: Quote paths that contain spaces."
    ].join("\n");
    assert.equal(learning.buildPromptContext("/work/app", tools), expected);

    // Saving unchanged rules, toggling one off and on, and tool usage all touch update times or
    // success counters. None of that may reorder or change the rendered context.
    await sleep(3);
    learning.upsertPlaybook({ id: "pb_domain", title: "Frontend", rule: "Prefer server components." });
    learning.upsertPlaybook({ id: "pb_a_second_global", title: "Tests", rule: "Write the failing test first.", enabled: false });
    learning.upsertPlaybook({ id: "pb_a_second_global", title: "Tests", rule: "Write the failing test first.", enabled: true });
    learning.upsertToolNote({ id: "tn_shell_later", toolName: "babel_shell_exec", note: "Quote paths that contain spaces." });
    for (let i = 0; i < 5; i += 1) learning.recordSuccessfulToolExample("babel_shell_exec", "pnpm install");
    learning.recordSuccessfulToolExample("babel_fs_read", '{"path":"README.md"}');

    assert.equal(learning.buildPromptContext("/work/app", tools), expected);
    assert.equal(learning.buildPromptContext("/work/app", [...tools].reverse()), expected, "the order of active tools is irrelevant");
  } finally {
    ctx.cleanup();
  }
});

test("buildPromptContext states how many rules were left out when a limit is reached", () => {
  const ctx = openLearning();
  try {
    const { learning } = ctx;
    for (let i = 1; i <= 23; i += 1) {
      const n = String(i).padStart(2, "0");
      learning.upsertPlaybook({ id: `pb_${n}`, title: `Rule ${n}`, rule: `Body ${n}.` });
    }
    for (let i = 1; i <= 17; i += 1) {
      const n = String(i).padStart(2, "0");
      learning.upsertToolNote({ id: `tn_${n}`, toolName: "babel_fs_read", note: `Note ${n}.` });
    }

    const [playbooks, notes] = learning.buildPromptContext("/work/app", ["babel_fs_read"]).split("\n\n");
    const playbookLines = playbooks.split("\n");
    assert.equal(playbookLines.length, 22);
    assert.equal(playbookLines[0], "[Babel Learned Playbooks]");
    assert.equal(playbookLines[21], "- (3 more playbooks omitted: only the first 20 are included)");
    assert.equal(new Set(playbookLines.slice(1, 21)).size, 20);

    const noteLines = notes.split("\n");
    assert.equal(noteLines.length, 17);
    assert.equal(noteLines[0], "[Babel Learned Tool Usage Notes]");
    assert.equal(noteLines[16], "- (2 more tool notes omitted: only the first 15 are included)");
    assert.equal(new Set(noteLines.slice(1, 16)).size, 15);
  } finally {
    ctx.cleanup();
  }
});

test("opening a database created before tool note origins classifies its rows once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-learning-legacy-"));
  const sqlitePath = path.join(dir, "babel.sqlite");
  try {
    const legacy = new DatabaseSync(sqlitePath);
    legacy.exec(`
      CREATE TABLE tool_notes (
        id TEXT PRIMARY KEY,
        tool_name TEXT NOT NULL,
        note TEXT NOT NULL,
        example_input TEXT,
        success_count INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const insert = legacy.prepare(
      "INSERT INTO tool_notes (id, tool_name, note, example_input, success_count, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)"
    );
    const at = "2026-01-01T00:00:00.000Z";
    insert.run("tn_recorded", "babel_shell_exec", "Verified call pattern for babel_shell_exec", '{"command":"deploy --token=abc123"}', 9, at, at);
    insert.run("tn_written", "babel_shell_exec", "Always pass --frozen-lockfile.", null, 1, at, at);
    insert.run("tn_lookalike", "babel_fs_read", "Verified call pattern for babel_shell_exec", null, 1, at, at);
    legacy.close();

    let db = openBabelDatabase(sqlitePath);
    assert.deepEqual(toolNoteOrigins(db), { tn_lookalike: "manual", tn_recorded: "auto", tn_written: "manual" });
    let learning = new LearningService(db);
    assert.equal(
      learning.buildPromptContext("/work/app", ["babel_shell_exec"]),
      "[Babel Learned Tool Usage Notes]\n- babel_shell_exec: Always pass --frozen-lockfile."
    );

    // The classification runs only while the column is being added: a recorded example whose text
    // was edited later must not be promoted when the database is opened again.
    learning.upsertToolNote({ id: "tn_recorded", toolName: "babel_shell_exec", note: "Edited afterwards." });
    db.close();
    db = openBabelDatabase(sqlitePath);
    assert.deepEqual(toolNoteOrigins(db), { tn_lookalike: "manual", tn_recorded: "auto", tn_written: "manual" });
    learning = new LearningService(db);
    assert.equal(
      learning.buildPromptContext("/work/app", ["babel_shell_exec"]),
      "[Babel Learned Tool Usage Notes]\n- babel_shell_exec: Always pass --frozen-lockfile."
    );
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
