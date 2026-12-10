#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline";
import type { ProviderKind, ProviderProtocol } from "@babel-harness/contracts";
import { c, ce, colorizeDiff, formatRelativeTime, prettifyModel } from "./ansi.js";
import { parseCliArgs, type ParsedCliArgs } from "./args.js";
import { connectBabelClient, readDiscoveryFile, type BabelClient } from "./client.js";
import { resolveLatestSessionForCwd, runHeadlessTurn, runSwarmCommand } from "./runner.js";
import { startInteractiveTui } from "./tui.js";

const VERSION = "0.1.0";

// Prevent EPIPE crash when piping into `head` or similar tools
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
});
process.stderr.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  process.stderr.write(`${ce.danger("Unhandled error:")} ${msg}\n`);
  process.exitCode = 1;
});

function printHelp() {
  process.stdout.write(`
${c.bold(c.white("▲ BABEL CLI"))} ${c.muted(`v${VERSION}`)} — Paired coding & multi-agent harness (aliases: babel, babel-cli)

${c.bold("Usage")}
  babel [initial prompt]                        Open interactive coding TUI (auto-pairs with Babel Desktop)
  babel run <prompt> [options]                  Run a single headless agent turn (alias: babel -p "<prompt>")
  babel swarm <goal> [options]                  Orchestrate multiple agents across models & worktrees
  babel models [filter]                         List all CCR & BYOK models + active runtimes
  babel sessions [--all|--archived]             List paired Desktop & CLI conversations
  babel nodes                                   List local & paired remote Babel Nodes
  babel providers [list|add|test|rm|enable|disable]  Manage BYOK & gateway providers
  babel diff [--session <id>|--stat|--json]     Show uncommitted changes in workspace or session worktree
  babel worktree [list|diff|merge|rm|prune]     Manage isolated git worktrees created by agents
  babel doctor                                  Diagnose Node, daemon pairing, Claude CLI, providers & worktrees
  babel status                                  Show daemon pairing, Claude CLI, providers & nodes status

${c.bold("Key Options")}
  -m, --model <hint>            Fuzzy model name or ID (fable, opus, sonnet, gpt-6.2, kimi, grok)
  -e, --effort <level>          low | medium | high | xhigh | max
  --mode <mode>                 review (read-only) | ask (asks before edits and commands) | auto (edits freely,
                                asks before commands) | full (never asks). babel run and babel swarm have nobody
                                to ask: there, whatever would ask is refused, and only full runs commands
  -C, --cwd <dir>               Workspace directory (default: current directory)
  -f, --prompt-file <path>      Read prompt from UTF-8/UTF-16 file (Windows multiline safe)
  -s, --resume <id>             Continue an existing Desktop or CLI session (preserves its settings)
  -c, --continue                Continue the most recent session in the current workspace
  -w, --worktree[=optional]     Run in an isolated git worktree (fail-closed unless =optional)
  --node <name|id>              Target a paired remote Babel Node (e.g. --node contabo)
  --timeout <seconds>           Hard execution timeout enforced daemon-side
  --max-rounds <n>              Max tool-calling rounds for HTTP adapters (default 20)
  --output-schema <path|json>   Require a final answer matching a JSON Schema (file path or inline JSON);
                                the validated value is returned as structuredOutput (babel run)
  --max-budget-usd <amount>     Stop the turn at a USD spend cap (Claude CLI runtime; babel run)
  --max-budget-tokens <count>   Stop the turn at a total token cap (HTTP runtimes; babel run)
  --allow-secrets               Bypass Secret Guard confirmation
  --redact-secrets              Auto-redact detected credentials before sending
  --json                        Emit structured JSON envelope (babel.run/v1 or babel.swarm/v1)
  --stream-json                 Stream NDJSON events with babel.init + babel.result lines
  -q, --quiet                   Print only the final assistant response text
  --no-tools / --no-stdin       Disable tools or ignore stdin
  --agent "role=R,model=M,task=T"  Define swarm worker (also accepts "Role|model|task")
  --agents-file <json>          Load swarm worker specs from JSON file
  --models "m1,m2,m3"           Fan out swarm across multiple models in parallel
  --preset <name>               build (staged pipeline) | review | research
  --staged                      Run swarm workers sequentially passing context forward
  --standalone                  Run embedded against ~/.babel without Desktop pairing

${c.bold("Examples")}
  babel -p "Explain daemon routing" --model fable --json
  babel run -f prompt.txt --model opus --effort max --mode full --worktree
  babel swarm "Audit auth & perf" --preset review --json
  babel worktree list  &&  babel worktree merge babel/agent-coder-a1b2c3
`);
}

function askLine(promptText: string, hidden = false): Promise<string> {
  return new Promise<string>((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
    if (hidden && process.stdin.isTTY) {
      const origWrite = (rl as unknown as { _writeToOutput?: (s: string) => void })._writeToOutput;
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
        if (s.includes(promptText)) origWrite?.call(rl, s);
        else if (s === "\r\n" || s === "\n") process.stdout.write("\n");
        else process.stdout.write("*");
      };
    }
    rl.question(promptText, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function handleProvidersCommand(client: BabelClient, args: ParsedCliArgs): Promise<number> {
  const sub = (args.positionals[0] || "list").toLowerCase();
  const target = args.positionals[1] || "";

  if (sub === "list") {
    const providers = await client.listProviders();
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ providers }, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`\n${c.bold(`Providers (${providers.length})`)}\n`);
    for (const p of providers) {
      const st = p.enabled ? c.success("enabled ") : c.muted("disabled");
      process.stdout.write(`  ${c.ink(p.name.padEnd(20))} ${c.muted(p.id.padEnd(16))} ${c.muted(p.kind.padEnd(15))} ${st} ${c.subtle(p.baseUrl || "cli")}\n`);
    }
    process.stdout.write(`\n${c.muted("Manage: babel providers add | test <id> | rm <id> | enable <id> | disable <id>")}\n\n`);
    return 0;
  }

  if (sub === "test") {
    const providers = await client.listProviders();
    const list = target ? providers.filter((p) => p.id === target || p.name.toLowerCase().includes(target.toLowerCase())) : providers;
    if (list.length === 0) throw new Error(`No provider matches "${target}".`);
    const results = await Promise.all(list.map(async (p) => ({ id: p.id, name: p.name, ...(await client.testProvider(p.id)) })));
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`);
      return results.every((r) => r.ok) ? 0 : 1;
    }
    for (const r of results) {
      const mark = r.ok ? c.success("✓") : c.danger("✗");
      process.stdout.write(`  ${mark} ${c.ink(r.name.padEnd(20))} ${c.muted(r.detail)}\n`);
    }
    return results.every((r) => r.ok) ? 0 : 1;
  }

  if (sub === "rm" || sub === "delete" || sub === "remove") {
    if (!target) throw new Error("Usage: babel providers rm <providerId>");
    const ok = await client.deleteProvider(target);
    if (!ok) throw new Error(`Provider "${target}" not found.`);
    process.stdout.write(`${c.success("✓")} Removed provider ${target}\n`);
    return 0;
  }

  if (sub === "enable" || sub === "disable") {
    if (!target) throw new Error(`Usage: babel providers ${sub} <providerId>`);
    const existing = (await client.listProviders()).find((p) => p.id === target);
    if (!existing) throw new Error(`Provider "${target}" not found.`);
    await client.upsertProvider({
      id: existing.id,
      name: existing.name,
      kind: existing.kind,
      protocol: existing.protocol,
      baseUrl: existing.baseUrl,
      enabled: sub === "enable"
    });
    process.stdout.write(`${c.success("✓")} Provider "${existing.name}" ${sub === "enable" ? "enabled" : "disabled"}\n`);
    return 0;
  }

  if (sub === "add") {
    if (!process.stdin.isTTY) {
      throw new Error("Interactive 'babel providers add' requires a TTY (never pass API keys in argv).");
    }
    const kindChoices = ["custom-gateway", "anthropic", "openai", "openrouter", "xai", "moonshot", "ollama", "claude-code"];
    process.stdout.write(`\n${c.bold("Add Babel Provider")} ${c.muted(`(${kindChoices.join(" | ")})`)}\n`);
    const kindRaw = (await askLine("Kind [custom-gateway]: ")) || "custom-gateway";
    if (!kindChoices.includes(kindRaw)) throw new Error(`Invalid provider kind "${kindRaw}".`);
    const kind = kindRaw as ProviderKind;
    const protocol: ProviderProtocol = kind === "anthropic" ? "anthropic" : kind === "claude-code" ? "cli" : "openai";
    const name = (await askLine(`Display name [${kind}]: `)) || kind;
    const baseUrl = kind === "claude-code" ? "" : await askLine("Base URL (e.g. https://.../v1): ");
    const apiKey = kind === "ollama" || kind === "claude-code" ? "" : await askLine("API Key / Token (hidden): ", true);
    const caCertPath = kind === "custom-gateway" ? await askLine("Optional custom CA PEM path (Enter to skip): ") : "";

    const saved = await client.upsertProvider({
      name,
      kind,
      protocol,
      baseUrl,
      apiKey,
      caCertPath: caCertPath || null
    });
    const check = await client.testProvider(saved.id);
    const mark = check.ok ? c.success("✓") : c.warn("!");
    process.stdout.write(`${mark} Saved "${saved.name}" (${saved.id}) — ${check.detail}\n\n`);
    return check.ok ? 0 : 1;
  }

  throw new Error(`Unknown providers subcommand "${sub}". Expected: list, add, test, rm, enable, disable.`);
}

async function handleWorktreeCommand(client: BabelClient, args: ParsedCliArgs, cwd: string): Promise<number> {
  const sub = (args.positionals[0] || "list").toLowerCase();
  const target = args.positionals[1] || "";

  if (sub === "list" || sub === "ls") {
    const worktrees = await client.listWorktrees(cwd);
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ worktrees }, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`\n${c.bold(`Git Worktrees (${worktrees.length})`)}\n`);
    for (const w of worktrees) {
      const tag = w.isBabelManaged ? c.spark("[babel]") : c.subtle("[repo] ");
      const dirty = w.dirtyCount > 0 ? c.warn(`${w.dirtyCount} dirty`) : c.muted("clean");
      process.stdout.write(`  ${tag} ${c.ink((w.branch || "detached").padEnd(32))} ${dirty.padEnd(10)} ${c.subtle(w.worktreeDir)}\n`);
    }
    process.stdout.write("\n");
    return 0;
  }

  if (sub === "diff") {
    const worktrees = await client.listWorktrees(cwd);
    const match = target
      ? worktrees.find((w) => w.branch === target || w.worktreeDir === target || w.branch?.includes(target))
      : worktrees.find((w) => w.isBabelManaged);
    if (!match) throw new Error(target ? `Worktree "${target}" not found.` : "No Babel-managed worktrees found.");
    const res = await client.getWorktreeDiff(match.worktreeDir);
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ worktree: match, ...res }, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`\n${c.bold(match.branch || match.worktreeDir)}\n${res.structured.summary}\n\n${args.stat ? "" : `${colorizeDiff(res.diff)}\n`}`);
    return 0;
  }

  if (sub === "merge") {
    if (!target) throw new Error("Usage: babel worktree merge <branch-name>");
    const res = await client.mergeWorktree(cwd, target);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.ok ? 0 : 1;
    }
    process.stdout.write(`${res.ok ? c.success("✓") : c.danger("✗")} ${res.detail}\n`);
    return res.ok ? 0 : 1;
  }

  if (sub === "prune") {
    const res = await client.pruneWorktrees(cwd);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      res.removed.length > 0
        ? `${c.success("✓")} Pruned ${res.removed.length} clean worktree(s): ${res.removed.join(", ")}\n`
        : `${c.muted("No clean Babel worktrees to prune.")}\n`
    );
    return 0;
  }

  if (sub === "rm" || sub === "remove") {
    if (!target) throw new Error("Usage: babel worktree rm <branch-or-path>");
    const worktrees = await client.listWorktrees(cwd);
    const match = worktrees.find((w) => w.branch === target || w.worktreeDir === target || w.branch?.includes(target));
    if (!match) throw new Error(`Worktree "${target}" not found.`);
    if (!match.isBabelManaged) throw new Error(`Refusing to delete non-Babel-managed worktree "${match.worktreeDir}".`);
    await client.removeWorktree(cwd, match.worktreeDir, match.branch);
    process.stdout.write(`${c.success("✓")} Removed worktree ${match.branch || match.worktreeDir}\n`);
    return 0;
  }

  throw new Error(`Unknown worktree subcommand "${sub}". Expected: list, diff, merge, rm, prune.`);
}

async function handleDoctorCommand(client: BabelClient, args: ParsedCliArgs, cwd: string): Promise<number> {
  const report = await client.doctor(cwd);
  const disc = readDiscoveryFile();
  const nodeParts = process.versions.node.split(".").map(Number);
  const nodeOk = nodeParts[0] > 22 || (nodeParts[0] === 22 && nodeParts[1] >= 5);
  const claudeRt = report.runtimes["claude-code"];

  const checks = [
    { name: "Node.js (node:sqlite)", ok: nodeOk, detail: `v${process.versions.node} ${nodeOk ? "(native node:sqlite supported)" : "(requires >= 22.5.0)"}` },
    { name: "Daemon Connection", ok: true, detail: `${client.mode} · ${client.baseUrl} (pid ${report.pid}, auth=${report.authEnabled ? "on" : "off"})` },
    { name: "Discovery File", ok: !disc.stale, detail: disc.stale ? `Stale PID in ${disc.filePath}` : disc.info ? `Live (${disc.filePath})` : "Not present (standalone)" },
    { name: "Claude Code CLI", ok: Boolean(claudeRt?.available), detail: claudeRt?.available ? `v${claudeRt.version} (${claudeRt.binaryPath})` : "Not found on PATH (optional unless using Claude Code OAuth)" },
    ...report.providers.map((p) => ({ name: `Provider: ${p.name}`, ok: p.ok, detail: p.detail })),
    { name: "Managed Worktrees", ok: true, detail: `${report.worktrees.length} Babel worktree(s) in this repo` }
  ];

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ok: checks.every((x) => x.ok), checks, report }, null, 2)}\n`);
    return checks.every((x) => x.ok) ? 0 : 1;
  }

  process.stdout.write(`\n${c.bold("▲ Babel Doctor")}\n`);
  for (const ch of checks) {
    const mark = ch.ok ? c.success("✓") : c.warn("!");
    process.stdout.write(`  ${mark} ${c.ink(ch.name.padEnd(24))} ${c.muted(ch.detail)}\n`);
  }
  process.stdout.write("\n");
  return checks.every((x) => x.ok) ? 0 : 1;
}

async function main(): Promise<number> {
  const rawArgv = process.argv.slice(2);
  const wantsJson = rawArgv.includes("--json");

  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(rawArgv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stdout.write(`${JSON.stringify({ schema: "babel.run/v1", ok: false, status: "error", exitCode: 2, error: msg }, null, 2)}\n`);
    } else {
      process.stderr.write(`${ce.danger("Error:")} ${msg}\n`);
    }
    return 2;
  }

  if (args.command === "help") {
    printHelp();
    return 0;
  }
  if (args.command === "version") {
    process.stdout.write(`babel ${VERSION}\n`);
    return 0;
  }

  const cwd = path.resolve(args.cwd || process.cwd());
  let client: BabelClient;
  try {
    client = await connectBabelClient({
      url: args.url,
      token: args.token,
      standalone: args.standalone,
      trustWorkspace: args.trustWorkspace,
      workspaceDir: cwd
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ schema: "babel.run/v1", ok: false, status: "error", exitCode: 1, error: msg }, null, 2)}\n`);
    } else {
      process.stderr.write(`${ce.danger("Error:")} ${msg}\n`);
    }
    return 1;
  }

  try {
    switch (args.command) {
      case "status": {
        const [{ manifest }, nodes, projects, activeIds] = await Promise.all([
          client.bootstrap(),
          client.listNodes(),
          client.listProjects(),
          client.getActiveSessionIds().catch(() => [])
        ]);
        if (args.json) {
          process.stdout.write(
            `${JSON.stringify({ mode: client.mode, baseUrl: client.baseUrl, providers: manifest.providers, modelCount: manifest.models.length, runtimes: manifest.runtimes, projects, nodes, activeSessionIds: activeIds }, null, 2)}\n`
          );
          return 0;
        }
        const claudeRt = manifest.runtimes["claude-code"];
        process.stdout.write(
          `\n${c.bold("▲ Babel CLI Status")}\n` +
            `  Pairing:    ${client.mode === "paired" ? c.success(`Paired with Desktop (${client.baseUrl})`) : c.warn(`Standalone (${client.baseUrl})`)}\n` +
            `  Claude CLI: ${claudeRt?.available ? c.success(`v${claudeRt.version} (${claudeRt.binaryPath})`) : c.muted("not installed")}\n` +
            `  Providers:  ${manifest.providers.map((p) => `${p.name} (${p.kind})`).join(", ") || "none"}\n` +
            `  Models:     ${manifest.models.length} discovered\n` +
            `  Projects:   ${projects.map((p) => p.name).join(", ") || "none"}\n` +
            `  Nodes:      ${nodes.map((n) => `${n.name} [${n.status}]`).join(", ")}\n` +
            `  Running:    ${activeIds.length} active turn(s)\n\n`
        );
        return 0;
      }

      case "doctor":
        return await handleDoctorCommand(client, args, cwd);

      case "diff": {
        let targetDir = cwd;
        let sid = args.session?.trim() || "";
        if (!sid && args.continueLatest) sid = (await resolveLatestSessionForCwd(client, cwd)) || "";
        if (sid) {
          const { session } = await client.getSessionMessages(sid);
          if (!session) throw new Error(`Session "${sid}" not found.`);
          targetDir = session.workspaceDir || cwd;
        }
        const res = await client.getWorktreeDiff(targetDir);
        if (args.json) {
          process.stdout.write(`${JSON.stringify({ dir: targetDir, ...res }, null, 2)}\n`);
          return 0;
        }
        if (args.stat) {
          process.stdout.write(`${res.structured.summary}\n`);
          return 0;
        }
        process.stdout.write(`\n${colorizeDiff(res.diff)}\n\n`);
        return 0;
      }

      case "worktree":
        return await handleWorktreeCommand(client, args, cwd);

      case "models": {
        const { manifest } = await client.bootstrap();
        const filter = args.positionals.join(" ").trim().toLowerCase();
        const list = manifest.models.filter(
          (m) => !filter || m.id.toLowerCase().includes(filter) || m.label.toLowerCase().includes(filter)
        );
        if (args.json) {
          process.stdout.write(`${JSON.stringify({ models: list }, null, 2)}\n`);
          return 0;
        }
        process.stdout.write(`\n${c.bold(`Models (${list.length})`)}\n`);
        for (const m of list) {
          const rt = m.defaultRuntime === "claude-code" ? c.spark(m.defaultRuntime) : c.muted(m.defaultRuntime);
          process.stdout.write(`  ${c.ink(prettifyModel(m.label).padEnd(28))} ${c.muted(m.id.padEnd(42))} ${rt}\n`);
        }
        process.stdout.write("\n");
        return 0;
      }

      case "sessions": {
        const [sessions, activeIds] = await Promise.all([
          client.listSessions(),
          client.getActiveSessionIds().catch(() => [])
        ]);
        const activeSet = new Set(activeIds);
        const filtered = sessions.filter((s) => {
          if (args.all) return true;
          return args.archived ? Boolean(s.archivedAt) : !s.archivedAt;
        });
        if (args.json) {
          process.stdout.write(`${JSON.stringify({ sessions: filtered, activeSessionIds: activeIds }, null, 2)}\n`);
          return 0;
        }
        process.stdout.write(`\n${c.bold(`Sessions (${filtered.length})`)}\n`);
        for (const s of filtered.slice(0, 30)) {
          const dot = activeSet.has(s.id) ? c.accent("●") : s.pinned ? c.spark("★") : c.subtle("·");
          process.stdout.write(
            `  ${dot} ${c.ink(s.title.slice(0, 42).padEnd(43))} ${c.muted(formatRelativeTime(s.updatedAt).padEnd(5))} ${c.subtle(s.id)} ${c.muted(prettifyModel(s.modelId))}\n`
          );
        }
        process.stdout.write("\n");
        return 0;
      }

      case "nodes": {
        const nodes = await client.listNodes();
        if (args.json) {
          process.stdout.write(`${JSON.stringify({ nodes }, null, 2)}\n`);
          return 0;
        }
        process.stdout.write(`\n${c.bold(`Babel Nodes (${nodes.length})`)}\n`);
        for (const n of nodes) {
          const st = n.status === "online" ? c.success("online ") : c.muted(n.status.padEnd(7));
          process.stdout.write(`  ${st} ${c.ink(n.name.padEnd(22))} ${c.muted(n.id.padEnd(18))} ${c.subtle(n.transport)}\n`);
        }
        process.stdout.write("\n");
        return 0;
      }

      case "providers":
        return await handleProvidersCommand(client, args);

      case "run":
        return await runHeadlessTurn(client, args);

      case "swarm":
        return await runSwarmCommand(client, args);

      case "tui":
      default:
        return await startInteractiveTui(client, args);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify({ schema: args.command === "swarm" ? "babel.swarm/v1" : "babel.run/v1", ok: false, status: "error", exitCode: 1, error: msg }, null, 2)}\n`
      );
    } else {
      process.stderr.write(`${ce.danger("Error:")} ${msg}\n`);
    }
    return 1;
  } finally {
    await client.close();
  }
}

main()
  .then((code) => {
    // Use process.exitCode so piped stdout drains cleanly without truncation
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`${ce.danger("Error:")} ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
