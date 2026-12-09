import path from "node:path";
import readline from "node:readline";
import type { EffortLevel, NormalizedAgentEvent, PermissionMode } from "@babel-harness/contracts";
import { c, colorizeDiff, createSpinner, formatDuration, formatRelativeTime, prettifyModel } from "./ansi.js";
import type { ParsedCliArgs } from "./args.js";
import type { BabelClient } from "./client.js";
import { resolveEffectiveModel, resolveNodeHint, runSwarmCommand } from "./runner.js";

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
      `  ${c.subtle(`Session ${info.sessionId} · Type /help for commands, /model to switch, /swarm for multi-agent, Ctrl+C to abort`)}\n\n`
  );
}

function printTuiHelp() {
  process.stdout.write(
    `\n${c.bold("Slash Commands")}\n` +
      `  ${c.accent("/model [hint]")}      List models or fuzzy-switch (e.g. /model fable, /model opus, /model gpt-6.2)\n` +
      `  ${c.accent("/effort <level>")}    Set reasoning effort: low | medium | high | xhigh | max\n` +
      `  ${c.accent("/mode <mode>")}       Set permissions: review | ask | auto | full\n` +
      `  ${c.accent("/node [name]")}       Switch execution node: local or paired remote node (e.g. /node contabo)\n` +
      `  ${c.accent("/spawn <role> ...")}  Spawn a worker: /spawn Reviewer --model opus [--worktree] <task>\n` +
      `  ${c.accent("/swarm <goal>")}      Launch parallel multi-agent swarm (Architect + Implementer + Reviewer)\n` +
      `  ${c.accent("/sessions")}          List paired Desktop & CLI sessions\n` +
      `  ${c.accent("/resume <id|#n>")}    Resume any Desktop or CLI session in this terminal\n` +
      `  ${c.accent("/fork")}              Fork current conversation into a sibling branch\n` +
      `  ${c.accent("/diff")}              Show colorized git diff of workspace changes\n` +
      `  ${c.accent("/review [model]")}    Run Dual Review on uncommitted changes or last reply\n` +
      `  ${c.accent("/new")}               Start a brand-new conversation\n` +
      `  ${c.accent("/status")}            Show pairing, active models, projects, and remote nodes\n` +
      `  ${c.accent("/exit")}              Exit Babel CLI\n\n`
  );
}

export async function startInteractiveTui(client: BabelClient, args: ParsedCliArgs): Promise<number> {
  const workspaceDir = path.resolve(args.cwd || process.cwd());
  let modelId = await resolveEffectiveModel(client, args.model);
  let effort: EffortLevel = args.effort ?? "high";
  let permissionMode: PermissionMode = args.mode ?? "auto";
  const initialNode = await resolveNodeHint(client, args.node);
  let nodeId = initialNode?.id ?? "local";
  let nodeName = initialNode?.name ?? "Local";

  const wsInfo = await client.getWorkspace(workspaceDir).catch(() => ({ dir: workspaceDir, git: { branch: null } }));
  let sessionId = args.session?.trim() || "";

  if (sessionId) {
    const { session, messages } = await client.getSessionMessages(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    modelId = args.model ? modelId : session.modelId || modelId;
    effort = args.effort ?? session.effort;
    permissionMode = args.mode ?? session.permissionMode;
    nodeId = session.nodeId || "local";
    printBanner({
      mode: client.mode,
      baseUrl: client.baseUrl,
      workspaceDir: session.workspaceDir || workspaceDir,
      gitBranch: wsInfo.git.branch ?? null,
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
      title: args.title || `CLI · ${path.basename(workspaceDir) || "workspace"}`,
      workspaceDir,
      modelId,
      nodeId,
      effort,
      permissionMode,
      worktree: args.worktree
    });
    sessionId = created.session.id;
    printBanner({
      mode: client.mode,
      baseUrl: client.baseUrl,
      workspaceDir: created.worktree?.worktreeDir ?? workspaceDir,
      gitBranch: created.worktree?.branch ?? wsInfo.git.branch ?? null,
      modelId,
      effort,
      permissionMode,
      nodeName,
      sessionId
    });
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    historySize: 200,
    terminal: Boolean(process.stdin.isTTY)
  });

  let activeTurnCtrl: AbortController | null = null;
  let lastIdleCtrlC = 0;
  let pendingMultiline: string[] = [];
  let cachedSessionList: Array<{ id: string; title: string; updatedAt: string; modelId: string }> = [];

  const promptLabel = () => {
    const shortModel = prettifyModel(modelId).replace(/^Claude\s+/i, "");
    const tag = pendingMultiline.length > 0 ? c.muted("... ") : `${c.spark("babel")}${c.subtle(`[${shortModel}]`)}${c.white(" › ")}`;
    return tag;
  };

  rl.on("SIGINT", () => {
    if (activeTurnCtrl) {
      activeTurnCtrl.abort();
      void client.abortSession(sessionId);
      process.stdout.write(`\n${c.warn("Aborted current turn.")}\n`);
      return;
    }
    const now = Date.now();
    if (now - lastIdleCtrlC < 1500) {
      process.stdout.write(`\n${c.muted("Goodbye.")}\n`);
      rl.close();
      return;
    }
    lastIdleCtrlC = now;
    pendingMultiline = [];
    process.stdout.write(`\n${c.muted("Press Ctrl+C again to exit, or type /exit.")}\n`);
    rl.setPrompt(promptLabel());
    rl.prompt();
  });

  const handleTurn = async (promptText: string) => {
    const ctrl = new AbortController();
    activeTurnCtrl = ctrl;
    const spinner = createSpinner(`${prettifyModel(modelId)} · thinking...`);
    const startedAt = Date.now();
    let wroteText = false;
    let lastUsage = "";

    try {
      await client.streamTurn(
        sessionId,
        { prompt: promptText, modelId, effort, permissionMode, nodeId },
        (ev) => {
          if (ev.type === "message.saved") return;
          const e = ev as NormalizedAgentEvent;
          if (e.type === "session.init") {
            spinner.update(`${prettifyModel(modelId)} (${e.runtime}) · thinking...`);
          } else if (e.type === "status") {
            if (e.status === "thinking") spinner.update(`${prettifyModel(modelId)} · reasoning...`);
            else if (e.status === "running_tool") spinner.update(`running ${e.detail || "tool"}...`);
          } else if (e.type === "tool.start") {
            spinner.stop();
            if (wroteText) {
              process.stdout.write("\n");
              wroteText = false;
            }
            process.stdout.write(`${c.accent("▸")} ${c.bold(e.name)} ${c.muted(e.inputSummary.slice(0, 96))}\n`);
          } else if (e.type === "tool.end") {
            const mark = e.ok ? c.success("✓") : c.danger("✗");
            const dur = e.durationMs !== undefined ? c.muted(` ${formatDuration(e.durationMs)}`) : "";
            process.stdout.write(`  ${mark} ${c.muted(e.name)}${dur}\n`);
          } else if (e.type === "subagent.progress") {
            spinner.stop();
            const glyph = e.status === "done" ? c.success("◈") : e.status === "error" ? c.danger("◈") : c.spark("◈");
            process.stdout.write(`${glyph} ${c.spark(`[${e.nodeName}]`)} ${c.muted(e.detail.slice(0, 110))}\n`);
          } else if (e.type === "text.delta") {
            spinner.stop();
            process.stdout.write(e.text);
            wroteText = true;
          } else if (e.type === "usage.update") {
            const bits = [
              formatDuration(e.durationMs ?? Date.now() - startedAt),
              e.outputTokens ? `${e.outputTokens} tok` : null,
              typeof e.costUsd === "number" ? `$${e.costUsd.toFixed(4)}` : null
            ].filter(Boolean);
            lastUsage = bits.join(" · ");
          } else if (e.type === "error") {
            spinner.stop();
            process.stdout.write(`\n${c.danger("Error:")} ${e.message}\n`);
          }
        },
        ctrl.signal
      );
      spinner.stop();
      if (wroteText) process.stdout.write("\n");
      if (lastUsage) process.stdout.write(`${c.subtle(`  ${prettifyModel(modelId)} · ${lastUsage}`)}\n\n`);
    } catch (err) {
      spinner.stop();
      if (!ctrl.signal.aborted) {
        process.stdout.write(`${c.danger("Error:")} ${err instanceof Error ? err.message : String(err)}\n\n`);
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
        process.stdout.write(`\n${c.muted("Tip: /model fable  |  /model opus  |  /model gpt-6.2  |  /model kimi")}\n\n`);
        return false;
      }
      const resolved = await client.resolveModel(arg);
      if (!resolved) {
        process.stdout.write(`${c.danger(`No model matching "${arg}".`)}\n`);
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
        process.stdout.write(`${c.muted(`Current effort: ${effort}. Usage: /effort low|medium|high|xhigh|max`)}\n`);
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
        process.stdout.write(`${c.muted(`Current mode: ${permissionMode}. Usage: /mode review|ask|auto|full`)}\n`);
        return false;
      }
      permissionMode = next;
      await client.updateSession(sessionId, { permissionMode });
      process.stdout.write(`${c.success("✓")} Permission mode set to ${c.ink(permissionMode)}\n\n`);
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
          process.stdout.write(`${c.danger(`Node "${arg}" not found.`)}\n`);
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
      const list = (await client.listSessions()).filter((s) => !s.archivedAt).slice(0, 15);
      cachedSessionList = list;
      process.stdout.write(`\n${c.bold("Recent Conversations (Desktop + CLI)")}\n`);
      list.forEach((s, idx) => {
        const mark = s.id === sessionId ? c.success("●") : c.subtle(`${idx + 1}.`);
        process.stdout.write(
          `  ${mark.padEnd(4)} ${c.ink(s.title.slice(0, 44).padEnd(45))} ${c.muted(formatRelativeTime(s.updatedAt).padEnd(5))} ${c.subtle(s.id)}\n`
        );
      });
      process.stdout.write(`\n${c.muted("Resume any session with: /resume 1  or  /resume sess_...")}\n\n`);
      return false;
    }
    if (cmd === "resume") {
      if (!arg) {
        process.stdout.write(`${c.muted("Usage: /resume <sessionId | #index from /sessions>")}\n`);
        return false;
      }
      let targetId = arg;
      if (/^\d+$/.test(arg)) {
        if (cachedSessionList.length === 0) {
          cachedSessionList = (await client.listSessions()).filter((s) => !s.archivedAt).slice(0, 15);
        }
        const picked = cachedSessionList[Number(arg) - 1];
        if (!picked) {
          process.stdout.write(`${c.danger(`No session at index ${arg}.`)}\n`);
          return false;
        }
        targetId = picked.id;
      }
      const { session, messages } = await client.getSessionMessages(targetId);
      if (!session) {
        process.stdout.write(`${c.danger(`Session "${targetId}" not found.`)}\n`);
        return false;
      }
      sessionId = session.id;
      if (session.modelId) modelId = session.modelId;
      effort = session.effort;
      permissionMode = session.permissionMode;
      nodeId = session.nodeId || "local";
      process.stdout.write(`${c.success("✓")} Resumed "${session.title}" ${c.muted(`(${messages.length} msgs · ${prettifyModel(modelId)})`)}\n\n`);
      return false;
    }
    if (cmd === "new" || cmd === "clear") {
      const created = await client.createSession({
        title: `CLI · ${path.basename(workspaceDir) || "workspace"}`,
        workspaceDir,
        modelId,
        nodeId,
        effort,
        permissionMode
      });
      sessionId = created.session.id;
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
      const diff = await client.getDiff(workspaceDir);
      process.stdout.write(`\n${colorizeDiff(diff)}\n\n`);
      return false;
    }
    if (cmd === "review") {
      const revModel = arg ? await resolveEffectiveModel(client, arg) : modelId;
      const spinner = createSpinner(`Dual Review (${prettifyModel(revModel)})...`);
      let wrote = false;
      await client.streamDualReview(sessionId, revModel, (ev) => {
        if (ev.type === "text.delta") {
          spinner.stop();
          process.stdout.write(ev.text);
          wrote = true;
        } else if (ev.type === "error") {
          spinner.stop();
          process.stdout.write(`${c.danger("Review error:")} ${ev.message}\n`);
        }
      });
      spinner.stop();
      if (wrote) process.stdout.write("\n\n");
      return false;
    }
    if (cmd === "spawn") {
      // /spawn Role [--model fable] [--worktree] task prompt...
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
        process.stdout.write(`${c.muted("Usage: /spawn <Role> [--model fable] [--worktree] <task>")}\n`);
        return false;
      }
      await runSwarmCommand(client, {
        ...args,
        command: "swarm",
        prompt: task,
        agents: [`${role}|${workerModel || ""}|${task}`],
        worktree: wt,
        noSynth: true,
        json: false,
        streamJson: false,
        cwd: workspaceDir,
        effort,
        mode: permissionMode
      });
      process.stdout.write("\n");
      return false;
    }
    if (cmd === "swarm") {
      if (!arg) {
        process.stdout.write(`${c.muted("Usage: /swarm [--models opus,fable,sonnet] [--worktree] <goal>")}\n`);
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
        cwd: workspaceDir,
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
          `  Model:      ${prettifyModel(modelId)} (${modelId})\n` +
          `  Providers:  ${manifest.providers.length} configured · ${manifest.models.length} models\n` +
          `  Projects:   ${projects.map((p) => p.name).join(", ") || "none"}\n` +
          `  Nodes:      ${nodes.map((n) => `${n.name} (${n.status})`).join(", ")}\n\n`
      );
      return false;
    }

    process.stdout.write(`${c.warn(`Unknown command "/${cmd}". Type /help for commands.`)}\n`);
    return false;
  };

  return new Promise<number>((resolve) => {
    rl.setPrompt(promptLabel());
    rl.prompt();

    rl.on("line", (rawLine) => {
      void (async () => {
        if (rawLine.endsWith("\\")) {
          pendingMultiline.push(rawLine.slice(0, -1));
          rl.setPrompt(promptLabel());
          rl.prompt();
          return;
        }

        const fullInput = [...pendingMultiline, rawLine].join("\n").trim();
        pendingMultiline = [];
        if (!fullInput) {
          rl.setPrompt(promptLabel());
          rl.prompt();
          return;
        }

        rl.pause();
        try {
          if (fullInput.startsWith("/")) {
            const shouldExit = await handleSlash(fullInput);
            if (shouldExit) return;
          } else {
            await handleTurn(fullInput);
          }
        } finally {
          rl.resume();
          rl.setPrompt(promptLabel());
          rl.prompt();
        }
      })();
    });

    rl.on("close", () => resolve(0));
  });
}
