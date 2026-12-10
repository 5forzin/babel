import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { EffortLevel, NormalizedAgentEvent, PermissionDecision, PermissionMode } from "@babel-harness/contracts";
import { evaluateSendPolicy, redactSecrets } from "@babel-harness/secret-guard";
import {
  c,
  ce,
  colorizeDiff,
  createSpinner,
  formatCacheUsage,
  formatDuration,
  formatRelativeTime,
  prettifyModel,
  truncateTerminal
} from "./ansi.js";
import type { ParsedCliArgs } from "./args.js";
import { describeRestore, describeUnavailable, listChangedFiles, previewPrompt, promptForInputLine } from "./checkpoints.js";
import type { BabelClient } from "./client.js";
import { createMarkdownStream } from "./markdown.js";
import {
  PERMISSION_MODE_SUMMARY,
  PermissionPromptQueue,
  describePermissionOutcome,
  describePermissionPrompt,
  parsePermissionAnswer,
  type PermissionPromptRequest
} from "./permission-prompt.js";
import {
  expandAtFileMentions,
  resolveDefaultPermissionMode,
  resolveEffectiveModel,
  resolveLatestSessionForCwd,
  resolveNodeHint,
  runSwarmCommand
} from "./runner.js";

const SLASH_COMMANDS = [
  "/help",
  "/model",
  "/effort",
  "/mode",
  "/node",
  "/spawn",
  "/swarm",
  "/sessions",
  "/resume",
  "/fork",
  "/diff",
  "/review",
  "/worktree",
  "/cost",
  "/context",
  "/compact",
  "/undo",
  "/redo",
  "/new",
  "/status",
  "/exit"
];

function getHistoryPath(): string {
  const home = process.env.BABEL_HOME?.trim() || path.join(os.homedir(), ".babel");
  return path.join(home, "cli-history");
}

function loadHistory(): string[] {
  try {
    const file = getHistoryPath();
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-300)
      .reverse();
  } catch {
    return [];
  }
}

function appendHistory(line: string): void {
  const clean = line.replace(/[\r\n]+/g, " ").trim();
  if (!clean || clean.length < 2) return;
  try {
    const file = getHistoryPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${clean}\n`, "utf8");
  } catch {
    /* best effort */
  }
}

function listWorkspaceFilesForCompletion(cwd: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd,
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 1500);
  } catch {
    return [];
  }
}

function printBanner(info: {
  mode: "paired" | "embedded";
  baseUrl: string;
  workspaceDir: string;
  gitBranch: string | null;
  modelId: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  nodeName: string;
  sessionId: string;
}) {
  const pairBadge =
    info.mode === "paired"
      ? `${c.success("●")} ${c.ink("Paired with Babel Desktop")} ${c.muted(`(${info.baseUrl})`)}`
      : `${c.warn("○")} ${c.ink("Standalone")} ${c.muted("(~/.babel shared DB)")}`;
  const folder = path.basename(info.workspaceDir) || info.workspaceDir;
  const branch = info.gitBranch ? ` ${c.spark(`(${info.gitBranch})`)}` : "";

  process.stdout.write(
    `\n` +
      `  ${c.bold(c.white("▲ BABEL"))} ${c.muted("CLI v0.1.0")}   ${pairBadge}\n` +
      `  ${c.muted("Workspace:")} ${c.ink(folder)}${branch}  ${c.subtle("·")}  ${c.muted("Node:")} ${c.ink(info.nodeName)}\n` +
      `  ${c.muted("Model:")} ${c.accent(prettifyModel(info.modelId))}  ${c.subtle("·")}  ${c.muted("Effort:")} ${c.ink(info.effort)}  ${c.subtle("·")}  ${c.muted("Mode:")} ${c.ink(info.permissionMode)}\n` +
      `  ${c.subtle(`Session ${info.sessionId} · Tab to complete · @file to attach · Esc/Ctrl+C interrupts turn · /help for commands`)}\n\n`
  );
}

function printTuiHelp() {
  process.stdout.write(
    `\n${c.bold("Slash Commands")}\n` +
      `  ${c.accent("/model [hint]")}      List models or fuzzy-switch (e.g. /model fable, /model opus, /model gpt-6.2)\n` +
      `  ${c.accent("/effort <level>")}    Set reasoning effort: low | medium | high | xhigh | max\n` +
      `  ${c.accent("/mode <mode>")}       Set permissions: review (read-only) | ask (asks before edits and commands)\n` +
      `                     | auto (edits freely, asks before commands) | full (never asks; confirm to enable)\n` +
      `  ${c.accent("/node [name]")}       Switch execution node: local or paired remote node (e.g. /node contabo)\n` +
      `  ${c.accent("/spawn <role> ...")}  Spawn a worker: /spawn Reviewer --model opus [--worktree] <task>\n` +
      `  ${c.accent("/swarm <goal>")}      Multi-agent swarm (staged build or parallel --models opus,fable,sonnet)\n` +
      `  ${c.accent("/sessions")}          List Desktop & CLI sessions (current workspace first)\n` +
      `  ${c.accent("/resume <id|#n>")}    Resume any Desktop or CLI session in this terminal\n` +
      `  ${c.accent("/fork")}              Fork current conversation into a sibling branch\n` +
      `  ${c.accent("/diff")}              Show colorized git diff of the active session's workspace/worktree\n` +
      `  ${c.accent("/review [model]")}    Run Dual Review and save findings into the current conversation\n` +
      `  ${c.accent("/worktree [sub]")}    Manage isolated agent worktrees (list | prune)\n` +
      `  ${c.accent("/cost /context")}     Inspect session token usage, prompt-cache reads and writes, and cost\n` +
      `  ${c.accent("/compact")}           Replace the conversation replayed to the model by a summary to free context\n` +
      `  ${c.accent("/undo")}              Revert the workspace files to before the latest turn that changed them, and bring back its prompt\n` +
      `  ${c.accent("/redo")}              Reapply the file changes of the turn undone last (both: local git repositories only;\n` +
      `                     files ignored by git are not covered)\n` +
      `  ${c.accent("/new")}               Start a brand-new conversation\n` +
      `  ${c.accent("/status")}            Show pairing, active models, projects, and remote nodes\n` +
      `  ${c.accent("/exit")}              Exit Babel CLI\n\n`
  );
}

/** What a turn does for the permission prompt while requests of it wait for an answer. */
interface PermissionTurnHooks {
  /** Stops the turn's own output, so that the prompt has the terminal to itself. */
  pause: () => void;
  /** Lets the turn write again once no request is left. `turnEnded` is true when the turn is over. */
  resume: (turnEnded: boolean) => void;
}

const PERMISSION_INPUT_CLOSED_REASON = "The terminal that could answer this request was closed.";

/**
 * Shows the permission requests of the running turn one at a time and sends the typed answers to
 * the daemon. Answers are read through the line editor of the TUI, which stays active while a turn
 * runs: a line entered while a request is on screen is its answer and never a queued prompt.
 */
function createPermissionPrompter(options: {
  rl: readline.Interface;
  isTty: boolean;
  client: BabelClient;
  /** Prompt label of the line editor outside a permission prompt. */
  idlePrompt: () => string;
}) {
  const { rl, isTty, client } = options;
  const queue = new PermissionPromptQueue();
  let turn: PermissionTurnHooks | null = null;
  /** Answer sent for the request on screen that the daemon has not confirmed yet. */
  let sent: PermissionDecision | null = null;
  /** Text that was being typed when a request appeared; it is handed back once the prompt is gone. */
  let stashedInput = "";
  let inputClosed = false;

  const write = (text: string): void => {
    process.stdout.write(text);
  };

  const emptyLineEditor = (): void => {
    rl.setPrompt("");
    rl.write(null, { ctrl: true, name: "e" });
    rl.write(null, { ctrl: true, name: "u" });
  };

  /** Takes text typed ahead of the prompt out of the line editor, so that it is not read as the answer. */
  const stashTypeAhead = (): void => {
    if (!isTty || rl.line.length === 0) return;
    stashedInput += rl.line;
    // The line editor redraws from the row on which it believes the input began. Without these
    // line feeds, typed-ahead text that had wrapped would take the rows above the cursor with it.
    write("\n".repeat(rl.getCursorPos().rows));
    emptyLineEditor();
  };

  /** Removes the answer line from the screen when its request ended without an answer entered here. */
  const eraseAnswerLine = (): void => {
    if (!isTty) {
      write("\n");
      return;
    }
    if (rl.line.length > 0) emptyLineEditor();
    write("\r\x1b[2K");
  };

  const show = (): void => {
    const request = queue.current;
    if (!request) return;
    const view = describePermissionPrompt(request, { columns: process.stdout.columns || 100 });
    const waiting = queue.waiting > 0 ? c.muted(`  (${queue.waiting} more waiting)`) : "";
    const choices = view.choices.replace(/\[(\w)\]/g, (_match, key: string) => c.accent(`[${key}]`));
    const hints = isTty ? "· d <reason> tells the model why · Esc aborts the turn" : "· d <reason> tells the model why";
    write(
      `${c.warn("?")} ${c.bold("Permission required")} ${c.subtle("·")} ${c.accent(view.toolName)}${waiting}\n` +
        `    ${c.ink(view.summary)}\n` +
        view.detail.map((line) => `    ${c.muted(line)}\n`).join("") +
        `  ${choices}  ${c.subtle(hints)}\n`
    );
    sent = null;
    rl.setPrompt(`  ${c.warn("›")} `);
    rl.prompt();
  };

  /** Puts typed-ahead text back into the line editor. After a turn it returns with the next prompt. */
  const restoreInput = (): void => {
    if (!stashedInput || inputClosed) return;
    const typed = stashedInput;
    stashedInput = "";
    rl.write(typed);
  };

  /** Shows the next request, or hands the terminal back to the turn when none is left. */
  const advance = (turnEnded: boolean): void => {
    if (!turnEnded && queue.current) {
      show();
      return;
    }
    rl.setPrompt(options.idlePrompt());
    turn?.resume(turnEnded);
    if (!turnEnded) restoreInput();
  };

  /** A request ended: by the answer entered here, by another client, or because it was cancelled. */
  const settled = (requestId: string, decision: PermissionDecision): void => {
    if (queue.remove(requestId) !== "current") return;
    const answeredHere = sent === decision;
    if (sent === null) eraseAnswerLine();
    sent = null;
    const mark = decision === "deny" ? c.danger("✗") : c.success("✓");
    write(`  ${mark} ${c.muted(describePermissionOutcome(decision, answeredHere))}\n`);
    advance(false);
  };

  const refuse = (request: PermissionPromptRequest): void => {
    void client.resolvePermission(request.sessionId, request.requestId, "deny", PERMISSION_INPUT_CLOSED_REASON).catch(() => {});
  };

  return {
    isOpen: (): boolean => queue.current !== null,
    restoreInput,
    settled,

    /** A request arrived in the turn stream. */
    offer(request: PermissionPromptRequest, hooks: PermissionTurnHooks): void {
      if (inputClosed) {
        refuse(request);
        return;
      }
      turn = hooks;
      const idle = queue.current === null;
      if (!queue.add(request) || !idle) return;
      hooks.pause();
      stashTypeAhead();
      show();
    },

    /** A line was entered while a request is on screen. */
    answer(line: string): void {
      const request = queue.current;
      if (!request || sent !== null) return;
      if (!isTty) write("\n");
      const parsed = parsePermissionAnswer(line, request.canAlwaysAllow);
      if (parsed.kind === "unclear") {
        write(`  ${c.muted(parsed.hint)}\n`);
        rl.prompt();
        return;
      }
      sent = parsed.decision;
      const stillOnScreen = (): boolean => queue.current?.requestId === request.requestId;
      client.resolvePermission(request.sessionId, request.requestId, parsed.decision, parsed.reason).then(
        (accepted) => {
          // The turn stream usually reports the outcome first; nothing is left to do here then.
          if (!stillOnScreen()) return;
          if (accepted) {
            settled(request.requestId, parsed.decision);
            return;
          }
          queue.remove(request.requestId);
          sent = null;
          write(`  ${c.muted("This request was answered already, or its turn has ended.")}\n`);
          advance(false);
        },
        (err: unknown) => {
          if (!stillOnScreen()) return;
          write(`  ${c.danger("The answer could not be sent:")} ${err instanceof Error ? err.message : String(err)}\n`);
          show();
        }
      );
    },

    /** The turn is over: the daemon has cancelled whatever request was still shown or queued. */
    endTurn(): void {
      if (queue.clear().length > 0) {
        if (sent === null) eraseAnswerLine();
        sent = null;
        advance(true);
      }
      turn = null;
    },

    /** The terminal input ended: nobody can answer here any more, so open and later requests are refused. */
    closeInput(): void {
      inputClosed = true;
      stashedInput = "";
      const open = queue.clear();
      for (const request of open) refuse(request);
      if (open.length > 0) {
        sent = null;
        turn?.resume(false);
      }
    }
  };
}

export async function startInteractiveTui(client: BabelClient, args: ParsedCliArgs): Promise<number> {
  const launchDir = path.resolve(args.cwd || process.cwd());
  let activeWorkspaceDir = launchDir;
  let modelId = await resolveEffectiveModel(client, args.model);
  let effort: EffortLevel = args.effort ?? "high";
  let permissionMode: PermissionMode = args.mode ?? (await resolveDefaultPermissionMode(client, launchDir));
  const initialNode = await resolveNodeHint(client, args.node);
  let nodeId = initialNode?.id ?? "local";
  let nodeName = initialNode?.name ?? "Local";

  let sessionId = args.session?.trim() || "";
  if (!sessionId && args.continueLatest) {
    sessionId = (await resolveLatestSessionForCwd(client, launchDir)) || "";
  }

  let gitBranch: string | null = (await client.getWorkspace(launchDir).catch(() => ({ git: { branch: null } }))).git.branch ?? null;

  if (sessionId) {
    const { session, messages } = await client.getSessionMessages(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    activeWorkspaceDir = session.workspaceDir || launchDir;
    modelId = args.model ? modelId : session.modelId || modelId;
    effort = args.effort ?? session.effort;
    permissionMode = args.mode ?? session.permissionMode;
    nodeId = session.nodeId || "local";
    gitBranch = session.gitBranch ?? gitBranch;
    printBanner({
      mode: client.mode,
      baseUrl: client.baseUrl,
      workspaceDir: activeWorkspaceDir,
      gitBranch,
      modelId,
      effort,
      permissionMode,
      nodeName,
      sessionId: session.id
    });
    if (messages.length > 0) {
      process.stdout.write(`${c.muted(`── Resumed "${session.title}" (${messages.length} messages) ──`)}\n`);
      for (const m of messages.slice(-4)) {
        const who = m.role === "user" ? c.bold(c.white("you")) : c.bold(c.spark("babel"));
        const snippet = m.content.trim().slice(0, 260).replace(/\n/g, "\n    ");
        process.stdout.write(`  ${who}: ${snippet}${m.content.length > 260 ? "…" : ""}\n`);
      }
      process.stdout.write("\n");
    }
  } else {
    const created = await client.createSession({
      title: args.title || `CLI · ${path.basename(launchDir) || "workspace"}`,
      workspaceDir: launchDir,
      modelId,
      nodeId,
      effort,
      permissionMode,
      worktree: args.worktree,
      worktreeOptional: args.worktreeOptional
    });
    sessionId = created.session.id;
    if (created.worktree?.created) {
      activeWorkspaceDir = created.worktree.worktreeDir;
      gitBranch = created.worktree.branch;
    }
    printBanner({
      mode: client.mode,
      baseUrl: client.baseUrl,
      workspaceDir: activeWorkspaceDir,
      gitBranch,
      modelId,
      effort,
      permissionMode,
      nodeName,
      sessionId
    });
  }

  // Preload completion caches asynchronously so Tab completion is instant
  let cachedModels: string[] = [];
  let cachedNodes: string[] = ["local"];
  let cachedFiles: string[] = listWorkspaceFilesForCompletion(activeWorkspaceDir);
  void client.bootstrap().then(({ manifest }) => {
    cachedModels = manifest.models.map((m) => m.id.replace(/^[^:]+::/, ""));
    cachedNodes = ["local", ...manifest.nodes.filter((n) => !n.isLocal).map((n) => n.name)];
  }).catch(() => {});

  // Session telemetry accumulators
  let sessionCostUsd = 0;
  let sessionInputTokens = 0;
  let sessionOutputTokens = 0;
  let sessionCacheReadTokens = 0;
  let sessionCacheWriteTokens = 0;
  let sessionTurns = 0;

  const isTty = Boolean(process.stdin.isTTY);
  const completer: readline.Completer = (line: string) => {
    if (line.startsWith("/model ")) {
      const sub = line.slice(7).toLowerCase();
      const hits = cachedModels.filter((m) => m.toLowerCase().includes(sub)).map((m) => `/model ${m}`);
      return [hits.slice(0, 15), line];
    }
    if (line.startsWith("/effort ")) {
      const sub = line.slice(8).toLowerCase();
      const hits = ["low", "medium", "high", "xhigh", "max"].filter((x) => x.startsWith(sub)).map((x) => `/effort ${x}`);
      return [hits, line];
    }
    if (line.startsWith("/mode ")) {
      const sub = line.slice(6).toLowerCase();
      const hits = ["review", "ask", "auto", "full"].filter((x) => x.startsWith(sub)).map((x) => `/mode ${x}`);
      return [hits, line];
    }
    if (line.startsWith("/node ")) {
      const sub = line.slice(6).toLowerCase();
      const hits = cachedNodes.filter((n) => n.toLowerCase().includes(sub)).map((n) => `/node ${n}`);
      return [hits, line];
    }
    if (line.startsWith("/") && !line.includes(" ")) {
      const hits = SLASH_COMMANDS.filter((cmd) => cmd.startsWith(line.toLowerCase()));
      return [hits, line];
    }
    // @file completion anywhere in the prompt
    const atMatch = line.match(/@([A-Za-z0-9_./\\-]*)$/);
    if (atMatch) {
      const partial = atMatch[1].toLowerCase();
      const hits = cachedFiles.filter((f) => f.toLowerCase().includes(partial)).slice(0, 15).map((f) => `@${f}`);
      return [hits, `@${atMatch[1]}`];
    }
    return [[], line];
  };

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    historySize: 300,
    terminal: isTty,
    completer
  });

  // Pre-seed persisted input history
  const hist = loadHistory();
  if (hist.length > 0 && Array.isArray((rl as unknown as { history?: string[] }).history)) {
    (rl as unknown as { history: string[] }).history.push(...hist);
  }

  // Enable bracketed paste so multi-line pastes buffer cleanly instead of triggering N concurrent turns
  if (isTty) {
    process.stdout.write("\x1b[?2004h");
    readline.emitKeypressEvents(process.stdin, rl);
  }

  let closed = false;
  let busy = false;
  let activeTurnCtrl: AbortController | null = null;
  let lastIdleCtrlC = 0;
  let pendingMultiline: string[] = [];
  let inBracketedPaste = false;
  let pasteBuffer: string[] = [];
  let confirmResolver: ((answer: string) => void) | null = null;
  /** The prompt of a turn /undo reverted, to be put into the input line with the next idle prompt. */
  let inputLinePrefill: string | null = null;
  const submissionQueue: string[] = [];
  let cachedSessionList: Array<{ id: string; title: string; updatedAt: string; modelId: string; workspaceDir: string }> = [];

  const promptLabel = () => {
    const shortModel = prettifyModel(modelId).replace(/^Claude\s+/i, "");
    if (pendingMultiline.length > 0) return c.muted("... ");
    return `${c.spark("babel")}${c.subtle(`[${shortModel}]`)}${c.white(" › ")}`;
  };

  const permissionPrompter = createPermissionPrompter({ rl, isTty, client, idlePrompt: promptLabel });

  const safePrompt = () => {
    if (closed || busy || confirmResolver) return;
    rl.setPrompt(promptLabel());
    rl.prompt();
    permissionPrompter.restoreInput();
    // Only an empty input line is filled: what was typed while the command ran stays as it is.
    const prefill = inputLinePrefill;
    inputLinePrefill = null;
    if (prefill !== null && rl.line.length === 0) rl.write(prefill);
  };

  const askConfirm = (question: string): Promise<string> =>
    new Promise<string>((resolve) => {
      confirmResolver = resolve;
      process.stdout.write(`${c.warn("?")} ${question} `);
    });

  const interruptActiveTurn = () => {
    if (!activeTurnCtrl) return;
    const ctrl = activeTurnCtrl;
    activeTurnCtrl = null;
    ctrl.abort();
    void client.abortSession(sessionId);
    process.stderr.write(`\n${ce.warn("Interrupting turn...")}\n`);
  };

  // Live keypress listener (works EVEN while a turn is running because we NEVER pause readline!)
  const onKeypress = (_str: string, key?: { name?: string; ctrl?: boolean }) => {
    if (!key) return;
    if (busy && (key.name === "escape" || (key.ctrl && key.name === "c"))) {
      interruptActiveTurn();
    }
  };
  if (isTty) {
    process.stdin.on("keypress", onKeypress);
  }

  rl.on("SIGINT", () => {
    if (confirmResolver) {
      const r = confirmResolver;
      confirmResolver = null;
      process.stdout.write("\n");
      r("");
      return;
    }
    if (busy) {
      interruptActiveTurn();
      return;
    }
    const now = Date.now();
    if (now - lastIdleCtrlC < 1500) {
      process.stdout.write(`\n${c.muted("Goodbye.")}\n`);
      closed = true;
      rl.close();
      return;
    }
    lastIdleCtrlC = now;
    pendingMultiline = [];
    process.stdout.write(`\n${c.muted("Press Ctrl+C again to exit, or type /exit.")}\n`);
    safePrompt();
  });

  const handleTurn = async (rawPrompt: string) => {
    const expanded = expandAtFileMentions(rawPrompt, activeWorkspaceDir);
    if (expanded.attached.length > 0) {
      process.stderr.write(`${ce.subtle(`  attached: ${expanded.attached.join(", ")}`)}\n`);
    }

    let promptToSend = expanded.text;
    let allowWithFindings = args.allowSecrets;

    // Interactive Secret Guard check before sending
    const policy = evaluateSendPolicy(promptToSend, "trusted");
    if ((!policy.allowed || policy.requiresConfirmation) && !allowWithFindings) {
      if (args.redactSecrets) {
        promptToSend = redactSecrets(promptToSend).redacted;
      } else {
        process.stdout.write(
          `\n${c.warn("Secret Guard detected potential credentials:")} ${policy.findings.map((f) => f.label).join(", ")}\n`
        );
        const ans = (await askConfirm("Send [r]edacted, send [y]es anyway, or [N] cancel?")).trim().toLowerCase();
        if (ans === "r") {
          promptToSend = redactSecrets(promptToSend).redacted;
        } else if (ans === "y" || ans === "yes") {
          allowWithFindings = true;
        } else {
          process.stdout.write(`${c.muted("Cancelled.")}\n\n`);
          return;
        }
      }
    }

    const ctrl = new AbortController();
    activeTurnCtrl = ctrl;
    const spinner = createSpinner(`${prettifyModel(modelId)} · thinking...`);
    const mdStream = createMarkdownStream();
    const startedAt = Date.now();
    let wroteText = false;
    let turnCost = 0;
    let turnOutTok = 0;
    let turnInTok = 0;
    let turnCacheReadTok = 0;
    let turnCacheWriteTok = 0;

    const renderEvent = (e: NormalizedAgentEvent): void => {
      if (e.type === "session.init") {
        spinner.update(`${prettifyModel(modelId)} (${e.runtime}) · thinking...`);
      } else if (e.type === "status") {
        if (e.status === "thinking") spinner.update(`${prettifyModel(modelId)} · reasoning...`);
        else if (e.status === "running_tool") spinner.update(`running ${e.detail || "tool"}...`);
      } else if (e.type === "thinking.delta") {
        if (args.showThinking) {
          spinner.stop();
          process.stderr.write(ce.dim(ce.italic(e.text)));
        }
      } else if (e.type === "tool.start") {
        mdStream.flush();
        spinner.stop();
        if (wroteText) {
          process.stdout.write("\n");
          wroteText = false;
        }
        process.stderr.write(`${ce.accent("▸")} ${ce.bold(e.name)} ${ce.muted(e.inputSummary.slice(0, 96))}\n`);
        spinner.start(`running ${e.name}...`);
      } else if (e.type === "tool.end") {
        spinner.stop();
        const mark = e.ok ? ce.success("✓") : ce.danger("✗");
        const dur = e.durationMs !== undefined ? ce.muted(` ${formatDuration(e.durationMs)}`) : "";
        process.stderr.write(`  ${mark} ${ce.muted(e.name)}${dur}\n`);
        spinner.start(`${prettifyModel(modelId)} · thinking...`);
      } else if (e.type === "subagent.progress") {
        spinner.stop();
        const glyph = e.status === "done" ? ce.success("◈") : e.status === "error" ? ce.danger("◈") : ce.spark("◈");
        process.stderr.write(`${glyph} ${ce.spark(`[${e.nodeName}]`)} ${ce.muted(e.detail.slice(0, 110))}\n`);
      } else if (e.type === "text.delta") {
        spinner.stop();
        mdStream.push(e.text);
        wroteText = true;
      } else if (e.type === "usage.update") {
        turnInTok = e.inputTokens ?? 0;
        turnOutTok = e.outputTokens ?? 0;
        turnCacheReadTok = e.cacheReadTokens ?? 0;
        turnCacheWriteTok = e.cacheWriteTokens ?? 0;
        turnCost = typeof e.costUsd === "number" ? e.costUsd : 0;
      } else if (e.type === "error") {
        mdStream.flush();
        spinner.stop();
        process.stderr.write(`\n${ce.danger("Error:")} ${e.message}\n`);
      }
    };

    // Whatever the turn reports while a permission request is on screen is shown once it is answered.
    const heldEvents: NormalizedAgentEvent[] = [];
    let spinnerWasActive = false;
    const permissionHooks: PermissionTurnHooks = {
      pause() {
        mdStream.flush();
        spinnerWasActive = spinner.isActive();
        spinner.stop();
        if (wroteText) {
          process.stdout.write("\n");
          wroteText = false;
        }
      },
      resume(turnEnded) {
        const held = heldEvents.splice(0);
        for (const event of held) renderEvent(event);
        if (!turnEnded && held.length === 0 && spinnerWasActive) spinner.start();
      }
    };

    try {
      try {
        await client.streamTurn(
          sessionId,
          {
            prompt: promptToSend,
            modelId,
            effort,
            permissionMode,
            nodeId,
            allowWithFindings,
            interactivePermissions: true
          },
          (ev) => {
            if (ev.type === "message.saved") return;
            const e = ev as NormalizedAgentEvent;
            if (e.type === "permission.request") permissionPrompter.offer(e, permissionHooks);
            else if (e.type === "permission.resolved") permissionPrompter.settled(e.requestId, e.decision);
            else if (permissionPrompter.isOpen()) heldEvents.push(e);
            else renderEvent(e);
          },
          ctrl.signal
        );
      } finally {
        permissionPrompter.endTurn();
      }

      mdStream.flush();
      spinner.stop();
      if (wroteText) process.stdout.write("\n");
      sessionTurns += 1;
      sessionInputTokens += turnInTok;
      sessionOutputTokens += turnOutTok;
      sessionCacheReadTokens += turnCacheReadTok;
      sessionCacheWriteTokens += turnCacheWriteTok;
      sessionCostUsd += turnCost;

      const statusBits = [
        prettifyModel(modelId),
        permissionMode,
        gitBranch ? `git:${gitBranch}` : null,
        formatDuration(Date.now() - startedAt),
        turnOutTok > 0 ? `${turnOutTok} tok` : null,
        turnCost > 0 ? `$${turnCost.toFixed(4)}` : null,
        sessionCostUsd > 0 && sessionTurns > 1 ? `total $${sessionCostUsd.toFixed(4)}` : null
      ].filter(Boolean);
      process.stderr.write(`${ce.subtle(`  ${statusBits.join(" · ")}`)}\n\n`);
    } catch (err) {
      mdStream.flush();
      spinner.stop();
      if (!ctrl.signal.aborted) {
        process.stderr.write(`${ce.danger("Error:")} ${err instanceof Error ? err.message : String(err)}\n\n`);
      } else {
        process.stderr.write(`${ce.warn("Turn aborted.")}\n\n`);
      }
    } finally {
      activeTurnCtrl = null;
    }
  };

  const handleSlash = async (line: string): Promise<boolean> => {
    const [cmdRaw, ...rest] = line.slice(1).trim().split(/\s+/);
    const cmd = (cmdRaw || "").toLowerCase();
    const arg = rest.join(" ").trim();

    if (cmd === "exit" || cmd === "quit" || cmd === "q") {
      closed = true;
      rl.close();
      return true;
    }
    if (cmd === "help" || cmd === "?") {
      printTuiHelp();
      return false;
    }
    if (cmd === "model" || cmd === "m") {
      if (!arg) {
        const { manifest } = await client.bootstrap();
        process.stdout.write(`\n${c.bold(`Models (${manifest.models.length})`)}\n`);
        for (const m of manifest.models) {
          const active = m.id === modelId ? c.success("●") : c.subtle("·");
          process.stdout.write(`  ${active} ${c.ink(prettifyModel(m.label).padEnd(28))} ${c.muted(m.id)} ${c.subtle(`[${m.defaultRuntime}]`)}\n`);
        }
        process.stdout.write(`\n${c.muted("Tip: /model fable  |  /model opus  |  /model gpt-6.2  |  /model grok")}\n\n`);
        return false;
      }
      const resolved = await client.resolveModel(arg);
      if (!resolved) {
        process.stdout.write(`${c.danger(`No model matching "${arg}".`)}\n\n`);
        return false;
      }
      modelId = resolved;
      await client.updateSession(sessionId, { modelId });
      process.stdout.write(`${c.success("✓")} Switched model to ${c.accent(prettifyModel(modelId))} ${c.muted(`(${modelId})`)}\n\n`);
      return false;
    }
    if (cmd === "effort" || cmd === "e") {
      const next = arg.toLowerCase() as EffortLevel;
      if (!["low", "medium", "high", "xhigh", "max"].includes(next)) {
        process.stdout.write(`${c.muted(`Current effort: ${effort}. Usage: /effort low|medium|high|xhigh|max`)}\n\n`);
        return false;
      }
      effort = next;
      await client.updateSession(sessionId, { effort });
      process.stdout.write(`${c.success("✓")} Effort set to ${c.ink(effort)}\n\n`);
      return false;
    }
    if (cmd === "mode") {
      const next = arg.toLowerCase() as PermissionMode;
      if (!["review", "ask", "auto", "full"].includes(next)) {
        process.stdout.write(`${c.muted(`Current mode: ${permissionMode}. Usage: /mode review|ask|auto|full`)}\n\n`);
        return false;
      }
      if (next === "full" && permissionMode !== "full") {
        const ans = (await askConfirm("Enable Turbo (full autonomous edits + shell execution)? [y/N]")).trim().toLowerCase();
        if (ans !== "y" && ans !== "yes") {
          process.stdout.write(`${c.muted("Kept permission mode:")} ${permissionMode}\n\n`);
          return false;
        }
      }
      permissionMode = next;
      await client.updateSession(sessionId, { permissionMode });
      process.stdout.write(
        `${c.success("✓")} Permission mode set to ${c.ink(permissionMode)} ${c.muted(`(${PERMISSION_MODE_SUMMARY[permissionMode]})`)}\n\n`
      );
      return false;
    }
    if (cmd === "node") {
      if (!arg) {
        const nodes = await client.listNodes();
        process.stdout.write(`\n${c.bold("Babel Nodes")}\n`);
        for (const n of nodes) {
          const active = n.id === nodeId ? c.success("●") : c.subtle("·");
          const status = n.status === "online" ? c.success(n.status) : c.muted(n.status);
          process.stdout.write(`  ${active} ${c.ink(n.name.padEnd(20))} ${c.muted(n.id.padEnd(18))} ${status}\n`);
        }
        process.stdout.write("\n");
        return false;
      }
      if (arg.toLowerCase() === "local") {
        nodeId = "local";
        nodeName = "Local";
      } else {
        const found = await resolveNodeHint(client, arg);
        if (!found) {
          process.stdout.write(`${c.danger(`Node "${arg}" not found.`)}\n\n`);
          return false;
        }
        nodeId = found.id;
        nodeName = found.name;
      }
      await client.updateSession(sessionId, { nodeId });
      process.stdout.write(`${c.success("✓")} Execution target set to ${c.accent(nodeName)} ${c.muted(`(${nodeId})`)}\n\n`);
      return false;
    }
    if (cmd === "sessions" || cmd === "ls") {
      const all = (await client.listSessions()).filter((s) => !s.archivedAt);
      const norm = path.resolve(activeWorkspaceDir).toLowerCase();
      // Prioritize sessions belonging to the current workspace
      const sorted = [
        ...all.filter((s) => path.resolve(s.workspaceDir || "").toLowerCase() === norm),
        ...all.filter((s) => path.resolve(s.workspaceDir || "").toLowerCase() !== norm)
      ].slice(0, 15);
      cachedSessionList = sorted;
      process.stdout.write(`\n${c.bold("Recent Conversations (Desktop + CLI)")}\n`);
      sorted.forEach((s, idx) => {
        const mark = s.id === sessionId ? c.success("●") : c.subtle(`${idx + 1}.`);
        const otherDir =
          path.resolve(s.workspaceDir || "").toLowerCase() !== norm
            ? c.warn(` [${path.basename(s.workspaceDir || "")}]`)
            : "";
        process.stdout.write(
          `  ${mark.padEnd(4)} ${c.ink(s.title.slice(0, 42).padEnd(43))} ${c.muted(formatRelativeTime(s.updatedAt).padEnd(5))} ${c.subtle(s.id)}${otherDir}\n`
        );
      });
      process.stdout.write(`\n${c.muted("Resume any session with: /resume 1  or  /resume sess_...")}\n\n`);
      return false;
    }
    if (cmd === "resume") {
      if (!arg) {
        process.stdout.write(`${c.muted("Usage: /resume <sessionId | #index from /sessions>")}\n\n`);
        return false;
      }
      let targetId = arg;
      if (/^\d+$/.test(arg)) {
        if (cachedSessionList.length === 0) {
          cachedSessionList = (await client.listSessions()).filter((s) => !s.archivedAt).slice(0, 15);
        }
        const picked = cachedSessionList[Number(arg) - 1];
        if (!picked) {
          process.stdout.write(`${c.danger(`No session at index ${arg}.`)}\n\n`);
          return false;
        }
        targetId = picked.id;
      }
      const { session, messages } = await client.getSessionMessages(targetId);
      if (!session) {
        process.stdout.write(`${c.danger(`Session "${targetId}" not found.`)}\n\n`);
        return false;
      }
      const prevDir = path.resolve(activeWorkspaceDir).toLowerCase();
      const nextDir = path.resolve(session.workspaceDir || launchDir);
      if (nextDir.toLowerCase() !== prevDir) {
        process.stdout.write(`${c.warn("Note:")} Switched workspace context to ${c.ink(nextDir)}\n`);
      }
      sessionId = session.id;
      activeWorkspaceDir = nextDir;
      gitBranch = session.gitBranch ?? null;
      cachedFiles = listWorkspaceFilesForCompletion(activeWorkspaceDir);
      if (session.modelId) modelId = session.modelId;
      effort = session.effort;
      permissionMode = session.permissionMode;
      nodeId = session.nodeId || "local";
      process.stdout.write(`${c.success("✓")} Resumed "${session.title}" ${c.muted(`(${messages.length} msgs · ${prettifyModel(modelId)})`)}\n\n`);
      return false;
    }
    if (cmd === "new" || cmd === "clear") {
      activeWorkspaceDir = launchDir;
      const created = await client.createSession({
        title: `CLI · ${path.basename(launchDir) || "workspace"}`,
        workspaceDir: launchDir,
        modelId,
        nodeId,
        effort,
        permissionMode
      });
      sessionId = created.session.id;
      gitBranch = created.session.gitBranch ?? null;
      cachedFiles = listWorkspaceFilesForCompletion(activeWorkspaceDir);
      sessionCostUsd = 0;
      sessionInputTokens = 0;
      sessionOutputTokens = 0;
      sessionCacheReadTokens = 0;
      sessionCacheWriteTokens = 0;
      sessionTurns = 0;
      process.stdout.write(`${c.success("✓")} Started new conversation ${c.muted(`(${sessionId})`)}\n\n`);
      return false;
    }
    if (cmd === "fork") {
      const forked = await client.forkSession(sessionId);
      sessionId = forked.id;
      process.stdout.write(`${c.success("✓")} Forked into "${forked.title}" ${c.muted(`(${forked.id})`)}\n\n`);
      return false;
    }
    if (cmd === "diff") {
      const diff = await client.getDiff(activeWorkspaceDir);
      process.stdout.write(`\n${colorizeDiff(diff)}\n\n`);
      return false;
    }
    if (cmd === "review") {
      const revModel = arg ? await resolveEffectiveModel(client, arg) : modelId;
      const ctrl = new AbortController();
      activeTurnCtrl = ctrl;
      const spinner = createSpinner(`Dual Review (${prettifyModel(revModel)})...`);
      const md = createMarkdownStream();
      let wrote = false;
      try {
        await client.streamDualReview(
          sessionId,
          revModel,
          (ev) => {
            if (ev.type === "text.delta") {
              spinner.stop();
              md.push(ev.text);
              wrote = true;
            } else if (ev.type === "error") {
              spinner.stop();
              process.stderr.write(`${ce.danger("Review error:")} ${ev.message}\n`);
            }
          },
          ctrl.signal
        );
      } finally {
        activeTurnCtrl = null;
        md.flush();
        spinner.stop();
      }
      if (wrote) process.stdout.write(`\n${c.subtle("  Review saved into conversation history.")}\n\n`);
      return false;
    }
    if (cmd === "worktree") {
      if (arg === "prune") {
        const res = await client.pruneWorktrees(activeWorkspaceDir);
        process.stdout.write(
          res.removed.length > 0
            ? `${c.success("✓")} Pruned ${res.removed.length} clean worktree(s): ${res.removed.join(", ")}\n\n`
            : `${c.muted("No clean managed worktrees to prune.")}\n\n`
        );
        return false;
      }
      const list = await client.listWorktrees(activeWorkspaceDir);
      process.stdout.write(`\n${c.bold(`Worktrees (${list.length})`)}\n`);
      for (const w of list) {
        const tag = w.isBabelManaged ? c.spark("[babel]") : c.subtle("[main] ");
        const dirty = w.dirtyCount > 0 ? c.warn(` (${w.dirtyCount} dirty)`) : c.muted(" (clean)");
        process.stdout.write(`  ${tag} ${c.ink((w.branch || "detached").padEnd(32))} ${c.muted(w.worktreeDir)}${dirty}\n`);
      }
      process.stdout.write("\n");
      return false;
    }
    if (cmd === "cost" || cmd === "context") {
      const { messages } = await client.getSessionMessages(sessionId);
      const totalChars = messages.reduce((acc, m) => acc + m.content.length, 0);
      const estTokens = Math.round(totalChars / 4);
      process.stdout.write(
        `\n${c.bold("Session Telemetry")}\n` +
          `  Session:    ${sessionId}\n` +
          `  Workspace:  ${activeWorkspaceDir}${gitBranch ? ` (${gitBranch})` : ""}\n` +
          `  Messages:   ${messages.length} (~${estTokens.toLocaleString()} est. tokens in transcript)\n` +
          `  This CLI:   ${sessionTurns} turn(s) · ${sessionInputTokens.toLocaleString()} in / ${sessionOutputTokens.toLocaleString()} out · $${sessionCostUsd.toFixed(4)}\n` +
          `  Cache:      ${formatCacheUsage({ inputTokens: sessionInputTokens, cacheReadTokens: sessionCacheReadTokens, cacheWriteTokens: sessionCacheWriteTokens })}\n\n`
      );
      return false;
    }
    if (cmd === "compact") {
      const compaction = await client.compactSession(sessionId);
      if (compaction.compactedMessages === 0) {
        process.stdout.write(
          `${c.muted("Nothing to compact: no messages were exchanged since the conversation started or was last compacted.")}\n\n`
        );
        return false;
      }
      const count = compaction.compactedMessages;
      // The summary on one line: a separator between its sections, a space between their lines.
      const preview = truncateTerminal(
        compaction.summaryPreview.trim().replace(/\n{2,}/g, " · "),
        Math.max(40, (process.stdout.columns || 100) - 4)
      );
      process.stdout.write(
        `${c.success("✓")} Compacted ${count} ${count === 1 ? "message" : "messages"} into a summary. The next turn continues from it.\n` +
          (preview ? `  ${c.muted(preview)}\n` : "") +
          "\n"
      );
      return false;
    }
    if (cmd === "undo" || cmd === "redo") {
      const unavailable = describeUnavailable(cmd, await client.getCheckpoints(sessionId));
      if (unavailable) {
        const [reason, ...notes] = unavailable;
        process.stdout.write(`${c.muted(reason)}\n${notes.map((note) => `  ${c.subtle(note)}\n`).join("")}\n`);
        return false;
      }
      const summarize = (changedFiles: string[]): string => {
        const files = listChangedFiles(changedFiles);
        return (
          `${c.success("✓")} ${describeRestore(cmd, changedFiles)}\n` +
          (files ? `  ${c.muted(truncateTerminal(files, Math.max(40, (process.stdout.columns || 100) - 4)))}\n` : "")
        );
      };
      if (cmd === "redo") {
        const redone = await client.redoSession(sessionId);
        process.stdout.write(
          `${summarize(redone.changedFiles)}  ${c.subtle("The next turn tells the model that the files were restored. /undo reverts them again.")}\n\n`
        );
        return false;
      }
      const undone = await client.undoSession(sessionId);
      // The conversation keeps the reverted turn; its prompt comes back for another attempt, unless
      // input that was typed meanwhile is already waiting to run.
      const prefill = isTty && submissionQueue.length === 0 ? promptForInputLine(undone.restoredPrompt) : null;
      process.stdout.write(
        `${summarize(undone.changedFiles)}` +
          `  ${c.subtle("The next turn tells the model that the files were reverted. /redo applies the changes again.")}\n` +
          `  ${c.muted("Prompt of that turn:")}\n` +
          previewPrompt(undone.restoredPrompt)
            .map((line) => `    ${line}\n`)
            .join("") +
          (prefill !== null ? `  ${c.subtle("It is in the input line: edit it, or press Enter to send it again.")}\n` : "") +
          "\n"
      );
      inputLinePrefill = prefill;
      return false;
    }
    if (cmd === "spawn") {
      const tokens = arg.split(/\s+/).filter(Boolean);
      const role = tokens.shift() || "Specialist";
      let workerModel: string | undefined;
      let wt = false;
      const taskParts: string[] = [];
      for (let i = 0; i < tokens.length; i += 1) {
        if ((tokens[i] === "--model" || tokens[i] === "-m") && tokens[i + 1]) {
          workerModel = tokens[i + 1];
          i += 1;
        } else if (tokens[i] === "--worktree" || tokens[i] === "-w") {
          wt = true;
        } else {
          taskParts.push(tokens[i]);
        }
      }
      const task = taskParts.join(" ").trim();
      if (!task) {
        process.stdout.write(`${c.muted("Usage: /spawn <Role> [--model fable] [--worktree] <task>")}\n\n`);
        return false;
      }
      await runSwarmCommand(client, {
        ...args,
        command: "swarm",
        prompt: task,
        agents: [`role=${role},model=${workerModel || ""},task=${task}`],
        worktree: wt,
        noSynth: true,
        json: false,
        streamJson: false,
        cwd: activeWorkspaceDir,
        effort,
        mode: permissionMode
      });
      process.stdout.write("\n");
      return false;
    }
    if (cmd === "swarm") {
      if (!arg) {
        process.stdout.write(`${c.muted("Usage: /swarm [--models opus,fable,sonnet] [--worktree] <goal>")}\n\n`);
        return false;
      }
      const tokens = arg.split(/\s+/).filter(Boolean);
      const modelsList: string[] = [];
      let wt = false;
      const goalParts: string[] = [];
      for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i] === "--models" && tokens[i + 1]) {
          modelsList.push(...tokens[i + 1].split(",").map((s) => s.trim()).filter(Boolean));
          i += 1;
        } else if (tokens[i] === "--worktree" || tokens[i] === "-w") {
          wt = true;
        } else {
          goalParts.push(tokens[i]);
        }
      }
      await runSwarmCommand(client, {
        ...args,
        command: "swarm",
        prompt: goalParts.join(" "),
        modelsList,
        agents: [],
        worktree: wt,
        noSynth: false,
        json: false,
        streamJson: false,
        cwd: activeWorkspaceDir,
        effort,
        mode: permissionMode,
        model: modelId
      });
      process.stdout.write("\n");
      return false;
    }
    if (cmd === "status") {
      const [{ manifest }, nodes, projects] = await Promise.all([
        client.bootstrap(),
        client.listNodes(),
        client.listProjects()
      ]);
      process.stdout.write(
        `\n${c.bold("Babel Status")}\n` +
          `  Connection: ${client.mode === "paired" ? c.success(`Paired (${client.baseUrl})`) : c.warn(`Standalone (${client.baseUrl})`)}\n` +
          `  Session:    ${sessionId}\n` +
          `  Workspace:  ${activeWorkspaceDir}${gitBranch ? ` (${gitBranch})` : ""}\n` +
          `  Model:      ${prettifyModel(modelId)} (${modelId})\n` +
          `  Providers:  ${manifest.providers.length} configured · ${manifest.models.length} models\n` +
          `  Projects:   ${projects.map((p) => p.name).join(", ") || "none"}\n` +
          `  Nodes:      ${nodes.map((n) => `${n.name} (${n.status})`).join(", ")}\n\n`
      );
      return false;
    }

    process.stdout.write(`${c.warn(`Unknown command "/${cmd}". Type /help for commands.`)}\n\n`);
    return false;
  };

  const drainQueue = async () => {
    if (busy || closed) return;
    while (submissionQueue.length > 0 && !closed) {
      const next = submissionQueue.shift()!;
      busy = true;
      try {
        if (next.startsWith("/")) {
          const shouldExit = await handleSlash(next);
          if (shouldExit) return;
        } else {
          await handleTurn(next);
        }
      } catch (err) {
        process.stderr.write(`${ce.danger("Error:")} ${err instanceof Error ? err.message : String(err)}\n\n`);
      } finally {
        busy = false;
      }
    }
    safePrompt();
  };

  return new Promise<number>((resolve) => {
    if (args.prompt.trim()) {
      submissionQueue.push(args.prompt.trim());
      void drainQueue();
    } else {
      safePrompt();
    }

    rl.on("line", (rawLine) => {
      if (confirmResolver) {
        const fn = confirmResolver;
        confirmResolver = null;
        fn(rawLine);
        return;
      }

      // A line entered while a permission request is on screen answers it. Pasted text never does.
      if (permissionPrompter.isOpen() && !inBracketedPaste && !rawLine.includes("\x1b[200~")) {
        permissionPrompter.answer(rawLine);
        return;
      }

      // Handle bracketed paste markers (\x1b[200~ ... \x1b[201~)
      let line = rawLine;
      if (line.includes("\x1b[200~")) {
        inBracketedPaste = true;
        pasteBuffer = [];
        line = line.replace(/\x1b\[200~/g, "");
      }
      if (inBracketedPaste) {
        if (line.includes("\x1b[201~")) {
          inBracketedPaste = false;
          pasteBuffer.push(line.replace(/\x1b\[201~/g, ""));
          const pasted = pasteBuffer.join("\n").trim();
          pasteBuffer = [];
          if (pasted) {
            const lineCount = pasted.split(/\r?\n/).length;
            if (lineCount > 1) {
              process.stderr.write(`${ce.subtle(`  [pasted ${lineCount} lines]`)}\n`);
            }
            appendHistory(pasted);
            submissionQueue.push(pasted);
            void drainQueue();
          } else {
            safePrompt();
          }
          return;
        }
        pasteBuffer.push(line);
        return;
      }

      if (line.endsWith("\\") && !/[A-Za-z]:\\/.test(line.slice(-4))) {
        pendingMultiline.push(line.slice(0, -1));
        safePrompt();
        return;
      }

      const fullInput = [...pendingMultiline, line].join("\n").trim();
      pendingMultiline = [];
      if (!fullInput) {
        safePrompt();
        return;
      }

      appendHistory(fullInput);
      if (busy) {
        submissionQueue.push(fullInput);
        process.stderr.write(`${ce.subtle(`  [queued — will run after current turn; press Esc/Ctrl+C to abort current]`)}\n`);
        return;
      }

      submissionQueue.push(fullInput);
      void drainQueue();
    });

    rl.on("close", () => {
      closed = true;
      permissionPrompter.closeInput();
      if (isTty) {
        process.stdin.removeListener("keypress", onKeypress);
        process.stdout.write("\x1b[?2004l");
      }
      resolve(0);
    });
  });
}
