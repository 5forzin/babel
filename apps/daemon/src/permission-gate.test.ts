import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import {
  GATED_BABEL_TOOLS,
  PERMISSION_PROMPT_TOOL_NAME,
  PermissionGateService,
  classifyPermissionTool,
  createPermissionPromptTool,
  describePermissionSubject,
  permissionModeAllows,
  sanitizePreviewText,
  shellApprovalKey
} from "../dist/permission-gate.js";
import type { PermissionEvent } from "../dist/permission-gate.js";

type Mode = "review" | "ask" | "auto" | "full";

function createGate() {
  const broadcast: PermissionEvent[] = [];
  const gate = new PermissionGateService({ broadcast: (event) => broadcast.push(event) });
  return { gate, broadcast };
}

/** A call that asks the gate, as the hook of an attended turn does. */
function check(sessionId: string, permissionMode: Mode, toolName: string, args: Record<string, unknown>) {
  return { sessionId, permissionMode, interactive: true, toolName, args };
}

function onlyPending(gate: PermissionGateService, sessionId: string) {
  const pending = gate.listPending(sessionId);
  assert.equal(pending.length, 1, `expected exactly one pending request for ${sessionId}`);
  return pending[0];
}

test("shellApprovalKey groups the subcommands of known tools and keeps every other command exact", () => {
  assert.equal(shellApprovalKey("git status"), "prefix git status");
  assert.equal(shellApprovalKey("  git status --short -b  "), "prefix git status", "arguments do not change the family");
  assert.equal(shellApprovalKey("git.exe status"), "prefix git status");
  assert.notEqual(shellApprovalKey("git push origin main"), shellApprovalKey("git status"));
  assert.equal(shellApprovalKey("pnpm test --filter daemon"), "prefix pnpm test");

  // A subcommand that runs something else is approved together with what it runs.
  assert.equal(shellApprovalKey("npm run build -- --watch"), "prefix npm run build");
  assert.notEqual(shellApprovalKey("npm run deploy"), shellApprovalKey("npm run build"));
  assert.equal(shellApprovalKey("pnpm exec tsc --noEmit"), "prefix pnpm exec tsc");
  assert.equal(shellApprovalKey("cargo run --release"), "exact cargo run --release", "nothing names what is run");

  // Anything else is covered only when the same text is run again.
  assert.equal(shellApprovalKey("ls -la"), "exact ls -la");
  assert.equal(shellApprovalKey("rm build"), "exact rm build");
  assert.notEqual(shellApprovalKey("rm build -rf /"), shellApprovalKey("rm build"), "an operand is not a subcommand");
  assert.equal(shellApprovalKey("git -c core.pager=cat log"), "exact git -c core.pager=cat log");
  assert.equal(shellApprovalKey("/usr/bin/git status"), "exact /usr/bin/git status", "a path is not taken for the known tool");
  assert.equal(shellApprovalKey("GIT status"), "exact GIT status");
  assert.equal(shellApprovalKey("FOO=bar git status"), "exact FOO=bar git status");
});

test("shellApprovalKey never yields a key for a command that chains, substitutes or redirects", () => {
  const compound = [
    "git status; rm -rf build",
    "git status && git push",
    "git status || echo failed",
    "git log | head -n 5",
    "git status & ",
    "echo `whoami`",
    "echo $(whoami)",
    "git status > out.txt",
    "git status >> out.txt",
    "sort < in.txt",
    "git status\nrm -rf build",
    "git status\r\nrm -rf build",
    "git status\rrm -rf build",
    "(git status)",
    "git status { }",
    'git commit -m "a; b"',
    "git status\u0000",
    "git status\u001b[2K",
    `git status${String.fromCharCode(0x85)}rm -rf build`,
    `git status${String.fromCharCode(0x2028)}rm -rf build`,
    `git status${String.fromCharCode(0x2029)}rm -rf build`
  ];
  for (const command of compound) {
    assert.equal(shellApprovalKey(command), null, `must not be keyed: ${JSON.stringify(command)}`);
  }
  assert.equal(shellApprovalKey(""), null);
  assert.equal(shellApprovalKey("   "), null);
  assert.equal(shellApprovalKey(`echo ${"x".repeat(2_000)}`), null, "an overlong command is approved every time");
});

test("the gated tools are classified by what they do, and each mode allows what its row says", () => {
  assert.deepEqual([...GATED_BABEL_TOOLS].sort(), ["babel_fs_edit", "babel_fs_write", "babel_remote_spawn", "babel_shell_exec"]);
  for (const name of ["babel_fs_edit", "babel_fs_write", "Edit", "Write", "NotebookEdit"]) {
    assert.equal(classifyPermissionTool(name), "edit", name);
  }
  for (const name of ["babel_shell_exec", "babel_remote_spawn", "Bash", "PowerShell"]) {
    assert.equal(classifyPermissionTool(name), "exec", name);
  }
  assert.equal(classifyPermissionTool("WebFetch"), "other");

  const matrix: Record<Mode, { edit: boolean; exec: boolean; other: boolean }> = {
    review: { edit: false, exec: false, other: false },
    ask: { edit: false, exec: false, other: false },
    auto: { edit: true, exec: false, other: false },
    full: { edit: true, exec: true, other: true }
  };
  for (const [mode, row] of Object.entries(matrix) as Array<[Mode, (typeof matrix)[Mode]]>) {
    for (const kind of ["edit", "exec", "other"] as const) {
      assert.equal(permissionModeAllows(mode, kind), row[kind], `${mode}/${kind}`);
    }
  }
});

test("describePermissionSubject shows the file or the command and names what an approval would cover", () => {
  const edit = describePermissionSubject("babel_fs_edit", { path: "src/app.ts", target: "old", replacement: "new" });
  assert.equal(edit.kind, "edit");
  assert.equal(edit.inputSummary, "src/app.ts");
  assert.equal(edit.detail, "target: old\nreplacement: new");
  assert.equal(edit.alwaysKey, "babel_fs_edit", "an approval for the session covers the tool");

  const write = describePermissionSubject("Write", { file_path: "C:\\work\\notes.md", content: "line one\nline two" });
  assert.equal(write.inputSummary, "C:\\work\\notes.md");
  assert.equal(write.detail, "content:\nline one\nline two");
  assert.equal(write.alwaysKey, "Write");

  const shell = describePermissionSubject("Bash", { command: "git status --short", description: "Show status" });
  assert.equal(shell.kind, "exec");
  assert.equal(shell.inputSummary, "git status --short");
  assert.equal(shell.detail, undefined, "a one-line command needs no second preview");
  assert.equal(shell.alwaysKey, "Bash\nprefix git status");
  assert.notEqual(
    describePermissionSubject("PowerShell", { command: "git status" }).alwaysKey,
    shell.alwaysKey,
    "an approval is kept per tool"
  );

  const script = describePermissionSubject("babel_shell_exec", { command: "git add -A\ngit commit -m wip" });
  assert.equal(script.inputSummary, "git add -A …");
  assert.equal(script.detail, "git add -A\ngit commit -m wip");
  assert.equal(script.alwaysKey, null, "a script of several lines is approved every time");

  const remote = describePermissionSubject("babel_remote_spawn", { nodeId: "node-a", command: "git status" });
  assert.equal(remote.inputSummary, "git status");
  assert.equal(remote.detail, "Babel Node: node-a\ngit status");
  assert.equal(remote.alwaysKey, "babel_remote_spawn\nnode-a\n\nprefix git status");
  assert.notEqual(
    describePermissionSubject("babel_remote_spawn", { nodeId: "node-b", command: "git status" }).alwaysKey,
    remote.alwaysKey,
    "an approval for one node does not cover another"
  );
  assert.equal(describePermissionSubject("babel_remote_spawn", { command: "git status" }).alwaysKey, null);
  assert.equal(describePermissionSubject("babel_shell_exec", {}).alwaysKey, null, "a call without a command cannot be remembered");

  const fetch = describePermissionSubject("WebFetch", { url: "https://example.com/docs", prompt: "Summarize" });
  assert.equal(fetch.kind, "other");
  assert.equal(fetch.inputSummary, "https://example.com/docs");
  assert.equal(fetch.alwaysKey, "WebFetch");
});

test("previews escape characters that could redraw or reorder an approval prompt", () => {
  const escape = String.fromCharCode(0x1b);
  const override = String.fromCharCode(0x202e);
  const zeroWidth = String.fromCharCode(0x200b);
  assert.equal(sanitizePreviewText(`a${escape}[2Kb`), "a\\u001b[2Kb");
  assert.equal(sanitizePreviewText(`safe${override}txt.exe`), "safe\\u202etxt.exe");
  assert.equal(sanitizePreviewText(`r${zeroWidth}m`), "r\\u200bm");
  assert.equal(sanitizePreviewText("one\r\ntwo\rthree\tend"), "one\ntwo\nthree\tend");
  assert.equal(sanitizePreviewText("relatório ✓ 日本語"), "relatório ✓ 日本語", "ordinary text outside ASCII is kept");

  const subject = describePermissionSubject("Bash", { command: `echo ok${escape}[1A${escape}[2K` });
  assert.equal(subject.inputSummary.includes(escape), false);
  assert.equal(subject.alwaysKey, null, "a command with control characters is approved every time");

  const long = describePermissionSubject("Bash", { command: `echo ${"x".repeat(5_000)}` });
  assert.ok(long.inputSummary.length <= 240);
  assert.match(long.detail ?? "", /more characters\)$/);
});

test("a request shows the name of its tool as one bounded, escaped line", async () => {
  const { gate, broadcast } = createGate();
  const escape = String.fromCharCode(0x1b);
  const override = String.fromCharCode(0x202e);

  const forged = gate.requestApproval({
    sessionId: "s1",
    toolName: `mcp__other__tool\n${escape}[2K  Allowed${override}`,
    inputSummary: "x",
    alwaysKey: null
  });
  const shown = onlyPending(gate, "s1");
  assert.equal(shown.toolName, "mcp__other__tool \\u001b[2K Allowed\\u202e");
  assert.equal(broadcast[0].type === "permission.request" && broadcast[0].toolName, shown.toolName);
  assert.equal(gate.resolve("s1", shown.requestId, "deny"), true);
  await forged;

  const long = gate.requestApproval({ sessionId: "s1", toolName: "t".repeat(500), inputSummary: "x", alwaysKey: null });
  const clipped = onlyPending(gate, "s1");
  assert.equal(clipped.toolName.length, 120);
  assert.match(clipped.toolName, /^t+…$/);
  assert.equal(gate.resolve("s1", clipped.requestId, "deny"), true);
  await long;

  const unnamed = gate.requestApproval({ sessionId: "s1", toolName: " \n ", inputSummary: "x", alwaysKey: null });
  assert.equal(onlyPending(gate, "s1").toolName, "(unnamed tool)");
  gate.close();
  assert.deepEqual(await unnamed, { decision: "deny", settledBy: "shutdown" });
});

test("an allowed request is announced on both channels, listed while it waits and settled once", async () => {
  const { gate, broadcast } = createGate();
  const stream: PermissionEvent[] = [];

  const outcome = gate.requestApproval({
    sessionId: "s1",
    toolName: "babel_shell_exec",
    inputSummary: "pnpm test",
    detail: "pnpm test --filter daemon",
    alwaysKey: "babel_shell_exec\nprefix pnpm test",
    emit: (event) => stream.push(event)
  });

  const pending = onlyPending(gate, "s1");
  assert.match(pending.requestId, /^perm_[0-9a-f]{16}$/);
  assert.equal(pending.sessionId, "s1");
  assert.equal(pending.toolName, "babel_shell_exec");
  assert.equal(pending.inputSummary, "pnpm test");
  assert.equal(pending.detail, "pnpm test --filter daemon");
  assert.equal(pending.canAlwaysAllow, true);
  assert.ok(!Number.isNaN(Date.parse(pending.createdAt)));
  assert.equal(gate.pendingCount, 1);
  assert.deepEqual(gate.listPending("other-session"), []);

  const request = {
    type: "permission.request",
    requestId: pending.requestId,
    sessionId: "s1",
    toolName: "babel_shell_exec",
    inputSummary: "pnpm test",
    detail: "pnpm test --filter daemon",
    canAlwaysAllow: true
  };
  assert.deepEqual(stream, [request]);
  assert.deepEqual(broadcast, [request]);

  assert.equal(gate.resolve("s1", pending.requestId, "allow"), true);
  assert.deepEqual(await outcome, { decision: "allow", settledBy: "client" });
  const resolved = { type: "permission.resolved", requestId: pending.requestId, sessionId: "s1", decision: "allow" };
  assert.deepEqual(stream[1], resolved);
  assert.deepEqual(broadcast[1], resolved);
  assert.equal(gate.pendingCount, 0);
  assert.deepEqual(gate.listPending("s1"), []);

  // A request is answered once: a second answer, a wrong session and an unknown id find nothing.
  assert.equal(gate.resolve("s1", pending.requestId, "deny"), false);
  assert.equal(gate.resolve("s2", pending.requestId, "allow"), false);
  assert.equal(gate.resolve("s1", "perm_unknown", "allow"), false);
  assert.equal(stream.length, 2, "a refused answer emits nothing");
});

test("a denied call is not executed and the model is told why", async () => {
  const { gate, broadcast } = createGate();

  const verdict = gate.authorize(check("s1", "ask", "babel_fs_write", { path: "README.md", content: "hello" }));
  const pending = onlyPending(gate, "s1");
  assert.equal(pending.inputSummary, "README.md");
  assert.equal(gate.resolve("s1", pending.requestId, "deny", "  Not this file.  "), true);

  const decision = await verdict;
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /^Permission denied by the user: "babel_fs_write" was not executed\. Reason: Not this file\./);
  assert.match(decision.reason, /Do not retry/);
  assert.deepEqual(broadcast.at(-1), {
    type: "permission.resolved",
    requestId: pending.requestId,
    sessionId: "s1",
    decision: "deny"
  });

  // A refusal is not remembered: the same call asks again.
  const again = gate.authorize(check("s1", "ask", "babel_fs_write", { path: "README.md", content: "hello" }));
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "allow");
  assert.deepEqual(await again, { allow: true });
});

test("always remembers a file tool for the session and for that session only", async () => {
  const { gate, broadcast } = createGate();

  const first = gate.authorize(check("s1", "ask", "babel_fs_edit", { path: "a.ts", target: "x", replacement: "y" }));
  const pending = onlyPending(gate, "s1");
  assert.equal(pending.canAlwaysAllow, true);
  gate.resolve("s1", pending.requestId, "always");
  assert.deepEqual(await first, { allow: true });
  assert.deepEqual(broadcast.at(-1), {
    type: "permission.resolved",
    requestId: pending.requestId,
    sessionId: "s1",
    decision: "always"
  });

  const eventsBefore = broadcast.length;
  assert.deepEqual(
    await gate.authorize(check("s1", "ask", "babel_fs_edit", { path: "another/file.ts", target: "p", replacement: "q" })),
    { allow: true },
    "the tool is approved whatever file it edits"
  );
  assert.equal(broadcast.length, eventsBefore, "a remembered approval asks nobody");

  // The approval covers that tool only, and that session only.
  const otherTool = gate.authorize(check("s1", "ask", "babel_fs_write", { path: "a.ts", content: "" }));
  assert.equal(onlyPending(gate, "s1").toolName, "babel_fs_write");
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "deny");
  assert.equal((await otherTool).allow, false);

  const otherSession = gate.authorize(check("s2", "ask", "babel_fs_edit", { path: "a.ts", target: "x", replacement: "y" }));
  assert.equal(onlyPending(gate, "s2").toolName, "babel_fs_edit");
  gate.resolve("s2", onlyPending(gate, "s2").requestId, "allow");
  assert.deepEqual(await otherSession, { allow: true });
});

test("always remembers a plain command by its family and never a compound one", async () => {
  const { gate } = createGate();
  const run = (command: string) => gate.authorize(check("s1", "auto", "babel_shell_exec", { command }));

  const first = run("git status");
  assert.equal(onlyPending(gate, "s1").canAlwaysAllow, true);
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "always");
  assert.deepEqual(await first, { allow: true });

  // The same family passes without a question.
  assert.deepEqual(await run("git status --short"), { allow: true });
  assert.deepEqual(await run("  git status -b  "), { allow: true });
  assert.equal(gate.pendingCount, 0);

  // Another subcommand, and the approved one inside a compound command, still ask.
  const compound = [
    "git push",
    "git status; rm -rf build",
    "git status && git push --force",
    "git status || true",
    "git status | tee log.txt",
    "git status `id`",
    "git status $(id)",
    "git status > log.txt",
    "git status < input.txt",
    "git status\nrm -rf build",
    "git status\rrm -rf build"
  ];
  for (const command of compound) {
    const verdict = run(command);
    const pending = onlyPending(gate, "s1");
    assert.equal(pending.canAlwaysAllow, command === "git push", `canAlwaysAllow of ${JSON.stringify(command)}`);
    // "always" on a request that cannot be remembered counts as a single approval.
    gate.resolve("s1", pending.requestId, command === "git push" ? "allow" : "always");
    assert.deepEqual(await verdict, { allow: true });
  }

  // Nothing was remembered from the compound commands: each of them asks again.
  const repeated = run("git status; rm -rf build");
  assert.equal(onlyPending(gate, "s1").canAlwaysAllow, false);
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "deny");
  assert.equal((await repeated).allow, false);

  // The approval belongs to the tool it was given for.
  const otherTool = gate.authorize(check("s1", "auto", "babel_remote_spawn", { nodeId: "node-a", command: "git status" }));
  assert.equal(onlyPending(gate, "s1").toolName, "babel_remote_spawn");
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "deny");
  assert.equal((await otherTool).allow, false);
});

test("an approval for the session also settles the requests it covers that were already waiting", async () => {
  const { gate, broadcast } = createGate();
  const first = gate.authorize(check("s1", "auto", "babel_shell_exec", { command: "pnpm test" }));
  const second = gate.authorize(check("s1", "auto", "babel_shell_exec", { command: "pnpm test --filter cli" }));
  const unrelated = gate.authorize(check("s1", "auto", "babel_shell_exec", { command: "pnpm build" }));
  const [a, b, c] = gate.listPending("s1");
  assert.equal(gate.pendingCount, 3);

  gate.resolve("s1", a.requestId, "always");
  assert.deepEqual(await first, { allow: true });
  assert.deepEqual(await second, { allow: true });
  assert.deepEqual(
    broadcast.filter((event) => event.type === "permission.resolved"),
    [
      { type: "permission.resolved", requestId: a.requestId, sessionId: "s1", decision: "always" },
      { type: "permission.resolved", requestId: b.requestId, sessionId: "s1", decision: "allow" }
    ]
  );
  assert.deepEqual(gate.listPending("s1").map((request) => request.requestId), [c.requestId]);

  gate.resolve("s1", c.requestId, "deny");
  assert.equal((await unrelated).allow, false);
});

test("a request is refused the moment its signal fires and leaves nothing behind", async () => {
  const { gate, broadcast } = createGate();
  const controller = new AbortController();

  const verdict = gate.authorize({
    ...check("s1", "ask", "babel_shell_exec", { command: "pnpm test" }),
    signal: controller.signal
  });
  const pending = onlyPending(gate, "s1");
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);

  controller.abort();
  assert.deepEqual(await verdict, { allow: false, reason: "Execution aborted by user." });
  assert.equal(gate.pendingCount, 0);
  assert.deepEqual(broadcast.at(-1), {
    type: "permission.resolved",
    requestId: pending.requestId,
    sessionId: "s1",
    decision: "deny"
  });
  assert.equal(gate.resolve("s1", pending.requestId, "allow"), false, "a cancelled request cannot be answered");

  // A signal that has already fired refuses the call without announcing a request.
  const eventsBefore = broadcast.length;
  assert.deepEqual(
    await gate.authorize({ ...check("s1", "ask", "babel_shell_exec", { command: "pnpm test" }), signal: controller.signal }),
    { allow: false, reason: "Execution aborted by user." }
  );
  assert.equal(broadcast.length, eventsBefore);

  // An answered request no longer listens to its signal.
  const later = new AbortController();
  const answered = gate.authorize({ ...check("s1", "ask", "babel_shell_exec", { command: "pnpm test" }), signal: later.signal });
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "allow");
  assert.deepEqual(await answered, { allow: true });
  assert.equal(getEventListeners(later.signal, "abort").length, 0);
});

test("clearing a session refuses what it waits for and forgets its approvals", async () => {
  const { gate, broadcast } = createGate();
  const granted = gate.authorize(check("s1", "ask", "babel_fs_write", { path: "a.txt", content: "" }));
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "always");
  await granted;
  assert.equal(gate.hasSessionApproval("s1", "babel_fs_write"), true);

  const waiting = gate.authorize(check("s1", "ask", "babel_shell_exec", { command: "pnpm test" }));
  const otherSession = gate.authorize(check("s2", "ask", "babel_shell_exec", { command: "pnpm test" }));
  const pending = onlyPending(gate, "s1");

  gate.clearSession("s1");
  const decision = await waiting;
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /^Permission request cancelled: the session was closed/);
  assert.deepEqual(broadcast.at(-1), {
    type: "permission.resolved",
    requestId: pending.requestId,
    sessionId: "s1",
    decision: "deny"
  });
  assert.equal(gate.hasSessionApproval("s1", "babel_fs_write"), false);
  assert.deepEqual(gate.listPending("s1"), []);

  // The session asks again for what it had approved, and other sessions are untouched.
  const asked = gate.authorize(check("s1", "ask", "babel_fs_write", { path: "a.txt", content: "" }));
  assert.equal(onlyPending(gate, "s1").toolName, "babel_fs_write");
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "deny");
  await asked;
  assert.equal(gate.pendingCount, 1);
  gate.resolve("s2", onlyPending(gate, "s2").requestId, "allow");
  assert.deepEqual(await otherSession, { allow: true });
});

test("closing the gate refuses every pending request and every later one", async () => {
  const { gate } = createGate();
  const granted = gate.authorize(check("s1", "ask", "babel_fs_write", { path: "a.txt", content: "" }));
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "always");
  await granted;

  const first = gate.authorize(check("s1", "ask", "babel_shell_exec", { command: "pnpm test" }));
  const second = gate.authorize(check("s2", "ask", "babel_shell_exec", { command: "pnpm test" }));
  gate.close();
  assert.equal((await first).allow, false);
  assert.equal((await second).allow, false);
  assert.equal(gate.pendingCount, 0);
  assert.equal(gate.hasSessionApproval("s1", "babel_fs_write"), false);

  const late = await gate.requestApproval({ sessionId: "s1", toolName: "Bash", inputSummary: "ls", alwaysKey: null });
  assert.deepEqual(late, { decision: "deny", settledBy: "shutdown" });
  assert.equal(gate.pendingCount, 0);
});

test("without a client that answers, a call that would have asked is refused at once", async () => {
  const { gate, broadcast } = createGate();
  const unattended = (permissionMode: Mode, toolName: string, args: Record<string, unknown>) =>
    gate.authorize({ sessionId: "s1", permissionMode, interactive: false, toolName, args });

  const shell = await unattended("auto", "babel_shell_exec", { command: "pnpm test" });
  assert.equal(shell.allow, false);
  assert.match(shell.reason, /^Permission denied: "babel_shell_exec" needs approval in "auto" mode, and nobody can be asked in this turn\./);
  assert.match(shell.reason, /"full" mode/);
  const write = await unattended("ask", "babel_fs_write", { path: "a.txt", content: "" });
  assert.equal(write.allow, false);
  assert.match(write.reason, /needs approval in "ask" mode/);
  assert.equal(broadcast.length, 0, "nothing is announced and nothing waits");
  assert.equal(gate.pendingCount, 0);

  // What the mode allows by itself does not depend on a client.
  assert.deepEqual(await unattended("auto", "babel_fs_write", { path: "a.txt", content: "" }), { allow: true });
  assert.deepEqual(await unattended("full", "babel_shell_exec", { command: "rm -rf build; pnpm build" }), { allow: true });
  assert.deepEqual(await unattended("full", "babel_remote_spawn", { nodeId: "node-a", command: "uptime" }), { allow: true });

  // A review turn is never given these tools; a call that reaches the gate anyway is refused.
  const review = await gate.authorize(check("s1", "review", "babel_fs_write", { path: "a.txt", content: "" }));
  assert.equal(review.allow, false);
  assert.match(review.reason, /not available in "review" mode/);
  assert.equal(gate.pendingCount, 0);

  // An approval the session was given earlier still applies when nobody is there to ask.
  const granted = gate.authorize(check("s1", "auto", "babel_shell_exec", { command: "pnpm test" }));
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "always");
  await granted;
  assert.deepEqual(await unattended("auto", "babel_shell_exec", { command: "pnpm test --filter cli" }), { allow: true });
  assert.equal((await unattended("auto", "babel_shell_exec", { command: "pnpm build" })).allow, false);
});

test("a call the runtime escalated asks even where the mode would allow it, and names who asked", async () => {
  const { gate } = createGate();

  // In auto mode an edit passes by itself, unless the runtime has already decided to ask.
  assert.deepEqual(await gate.authorize(check("s1", "auto", "Write", { file_path: "a.txt", content: "" })), { allow: true });
  const escalated = gate.authorize({
    ...check("s1", "auto", "Write", { file_path: "/etc/hosts", content: "127.0.0.1 example.test" }),
    escalated: true,
    requestedBy: 'subagent "Backend Engineer"'
  });
  const pending = onlyPending(gate, "s1");
  assert.equal(pending.toolName, "Write");
  assert.equal(pending.inputSummary, "/etc/hosts");
  assert.equal(pending.detail, 'Requested by subagent "Backend Engineer".\ncontent: 127.0.0.1 example.test');
  gate.resolve("s1", pending.requestId, "allow");
  assert.deepEqual(await escalated, { allow: true });

  // A turn that works on a remote node says so, and its approval stays with that node.
  const remote = gate.authorize({ ...check("s1", "ask", "babel_shell_exec", { command: "git status" }), remoteNodeId: "node-a" });
  assert.equal(onlyPending(gate, "s1").detail, "Runs on Babel Node node-a.");
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "always");
  assert.deepEqual(await remote, { allow: true });
  assert.deepEqual(
    await gate.authorize({ ...check("s1", "ask", "babel_shell_exec", { command: "git status -s" }), remoteNodeId: "node-a" }),
    { allow: true }
  );
  const local = gate.authorize(check("s1", "ask", "babel_shell_exec", { command: "git status" }));
  assert.equal(gate.pendingCount, 1, "the approval given for the node does not cover this machine");
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "deny");
  assert.equal((await local).allow, false);
});

test("a listener that throws does not decide a request", async () => {
  const gate = new PermissionGateService({
    broadcast: () => {
      throw new Error("socket closed");
    }
  });
  const verdict = gate.authorize({
    ...check("s1", "ask", "babel_shell_exec", { command: "pnpm test" }),
    emit: () => {
      throw new Error("stream closed");
    }
  });
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "allow");
  assert.deepEqual(await verdict, { allow: true });
});

test("the permission prompt tool answers the Claude CLI in the format the CLI accepts", async () => {
  const { gate } = createGate();
  const stream: PermissionEvent[] = [];
  const turn = new AbortController();
  const tool = createPermissionPromptTool({
    gate,
    sessionId: "s1",
    permissionMode: "auto",
    signal: turn.signal,
    emit: (event) => stream.push(event)
  });
  assert.equal(tool.name, PERMISSION_PROMPT_TOOL_NAME);
  assert.equal(tool.name, "babel_approve");
  assert.equal(tool.readOnly, true, "the prompt never waits behind the mutating calls of the bridge");

  // Allowed: the input is handed back unchanged.
  const bashInput = { command: "pnpm test", description: "Run the tests" };
  const allowed = tool.execute({ tool_name: "Bash", input: bashInput, tool_use_id: "toolu_01" });
  const pending = onlyPending(gate, "s1");
  assert.equal(pending.toolName, "Bash");
  assert.equal(pending.inputSummary, "pnpm test");
  assert.equal(pending.canAlwaysAllow, true);
  assert.equal(stream[0]?.type, "permission.request");
  gate.resolve("s1", pending.requestId, "always");
  const allowedResult = await allowed;
  assert.equal(allowedResult.ok, true);
  assert.deepEqual(JSON.parse(allowedResult.output), { behavior: "allow", updatedInput: bashInput });

  // Remembered: the same family is allowed without a question.
  const remembered = await tool.execute({ tool_name: "Bash", input: { command: "pnpm test --filter cli" } });
  assert.deepEqual(JSON.parse(remembered.output), { behavior: "allow", updatedInput: { command: "pnpm test --filter cli" } });
  assert.equal(gate.pendingCount, 0);

  // The CLI asked, so the call is shown even though auto mode lets Babel's own edits pass.
  const escalated = tool.execute({ tool_name: "Write", input: { file_path: "/etc/hosts", content: "x" } });
  assert.equal(onlyPending(gate, "s1").toolName, "Write");
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "deny", "Outside the project.");
  const denied = await escalated;
  assert.equal(denied.ok, true, "a refusal is an answer, not a failed tool call");
  const deniedAnswer = JSON.parse(denied.output);
  assert.equal(deniedAnswer.behavior, "deny");
  assert.match(deniedAnswer.message, /^Permission denied by the user: "Write" was not executed\. Reason: Outside the project\./);
  assert.deepEqual(Object.keys(deniedAnswer).sort(), ["behavior", "message"]);

  // A request that names no tool or carries no input is refused without asking.
  for (const args of [{}, { tool_name: "Bash" }, { tool_name: "  ", input: {} }, { tool_name: "Bash", input: "ls" }, { tool_name: "Bash", input: ["ls"] }]) {
    const malformed = JSON.parse((await tool.execute(args)).output);
    assert.equal(malformed.behavior, "deny", JSON.stringify(args));
  }
  assert.equal(gate.pendingCount, 0);

  // An input too large to be repeated in a bridge result is confirmed without being repeated.
  const large = tool.execute({ tool_name: "Write", input: { file_path: "big.txt", content: "x".repeat(80_000) } });
  gate.resolve("s1", onlyPending(gate, "s1").requestId, "allow");
  assert.deepEqual(JSON.parse((await large).output), { behavior: "allow" });

  // The call is cancelled with its own signal and with the end of the turn.
  const call = new AbortController();
  const cancelled = tool.execute({ tool_name: "Bash", input: { command: "pnpm build" } }, { signal: call.signal });
  assert.equal(gate.pendingCount, 1);
  call.abort();
  assert.deepEqual(JSON.parse((await cancelled).output), { behavior: "deny", message: "Execution aborted by user." });

  const open = tool.execute({ tool_name: "Bash", input: { command: "pnpm build" } });
  assert.equal(gate.pendingCount, 1);
  turn.abort();
  assert.deepEqual(JSON.parse((await open).output), { behavior: "deny", message: "Execution aborted by user." });
  assert.equal(gate.pendingCount, 0);
});
