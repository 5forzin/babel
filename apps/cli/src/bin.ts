#!/usr/bin/env node
import path from "node:path";
import { c, formatRelativeTime, prettifyModel } from "./ansi.js";
import { parseCliArgs } from "./args.js";
import { connectBabelClient } from "./client.js";
import { runHeadlessTurn, runSwarmCommand } from "./runner.js";
import { startInteractiveTui } from "./tui.js";

const VERSION = "0.1.0";

function printHelp() {
  process.stdout.write(`
${c.bold(c.white("▲ BABEL CLI"))} ${c.muted(`v${VERSION}`)} — Paired coding & multi-agent harness

${c.bold("Usage")}
  babel                                         Open interactive coding TUI (auto-pairs with Babel Desktop)
  babel run <prompt> [options]                  Run a single headless agent turn (alias: babel -p "<prompt>")
  babel swarm <goal> [options]                  Orchestrate multiple parallel agents across models & worktrees
  babel models [filter]                         List all CCR & BYOK models + active runtimes
  babel sessions [--all|--archived]             List paired Desktop & CLI conversations
  babel nodes                                   List local & paired remote Babel Nodes
  babel providers                               List configured providers
  babel status                                  Show daemon pairing, Claude CLI, providers & nodes status

${c.bold("Key Options")}
  -m, --model <hint>        Fuzzy model name or ID (e.g. fable, opus, sonnet, gpt-6.2, kimi, grok)
  -e, --effort <level>      low | medium | high | xhigh | max
  --mode <mode>             review | ask | auto | full
  -C, --cwd <dir>           Workspace directory (default: current directory)
  -s, --resume <id>         Continue an existing Desktop or CLI session
  -w, --worktree            Run in an isolated git worktree branch
  --node <name|id>          Target a paired remote Babel Node (e.g. --node contabo)
  --json                    Print structured JSON result (ideal for agent-to-agent spawning)
  --stream-json             Stream NDJSON events line-by-line
  -q, --quiet               Print only the final assistant text
  --no-tools                Disable tool execution (pure reasoning/review)
  --agent "Role|model|task" Define explicit worker in "babel swarm" (repeatable)
  --models "m1,m2,m3"       Fan out "babel swarm" across multiple models in parallel
  --preset <name>           Swarm preset: build | review | research
  --standalone              Skip Desktop daemon pairing and run embedded against ~/.babel

${c.bold("Examples")}
  babel -p "Explain the daemon routing" --model fable --json
  babel run "Fix failing tests" --model opus --effort max --mode full --worktree
  babel swarm "Audit auth & perf" --models "opus,fable,gpt-6.2" --preset review
  babel swarm "Build API" --agent "Architect|opus|Design endpoints" --agent "Coder|fable|Implement" -w
`);
}

async function main(): Promise<number> {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.command === "help") {
    printHelp();
    return 0;
  }
  if (args.command === "version") {
    process.stdout.write(`babel ${VERSION}\n`);
    return 0;
  }

  const client = await connectBabelClient({
    url: args.url,
    token: args.token,
    standalone: args.standalone,
    workspaceDir: path.resolve(args.cwd || process.cwd())
  });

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

      case "providers": {
        const providers = await client.listProviders();
        if (args.json) {
          process.stdout.write(`${JSON.stringify({ providers }, null, 2)}\n`);
          return 0;
        }
        process.stdout.write(`\n${c.bold(`Providers (${providers.length})`)}\n`);
        for (const p of providers) {
          const st = p.enabled ? c.success("enabled") : c.muted("disabled");
          process.stdout.write(`  ${c.ink(p.name.padEnd(20))} ${c.muted(p.kind.padEnd(16))} ${st}  ${c.subtle(p.baseUrl || "cli")}\n`);
        }
        process.stdout.write("\n");
        return 0;
      }

      case "run":
        return await runHeadlessTurn(client, args);

      case "swarm":
        return await runSwarmCommand(client, args);

      case "tui":
      default:
        return await startInteractiveTui(client, args);
    }
  } finally {
    await client.close();
  }
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    process.stderr.write(`${c.danger("Error:")} ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
