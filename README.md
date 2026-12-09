# Babel

**Babel** is an open-source, local-first, modular AI agent harness designed to evolve with you over time.

Instead of locking you into one provider, one machine, or hand-authored skill files, Babel brings together:

- **BYOK Multi-Provider Engine**: Connect Anthropic, OpenAI, OpenRouter, xAI, Moonshot, Ollama, any OpenAI/Anthropic-compatible custom gateway, or local CLI runtimes (`claude`, `codex`, `opencode`) with locally encrypted credentials.
- **Modular Plugin SDK (`@babel-harness/sdk`)**: Extend Babel with providers, tools, knowledge sources, UI component library packs, automation triggers, and notification sinks without editing core code.
- **Living Component Library & Zero-Friction Playbooks**: Save reusable code or UI components directly from chat (or import local folders and Git repos) into an instant SQLite FTS5 search index. Capture corrections with 1-click **Remember rule** toggle cards and automatic per-tool usage learning.
- **Integrated Workspace Panels**: Work alongside your agent using the built-in **Embedded Agentic Web Browser** (Electron `WebContentsView` + CDP bridge) and **Integrated Interactive Terminal** (`xterm.js` over WebSocket).
- **Babel Nodes (Multi-Machine Remote Control)**: Pair a lightweight `babel-node` daemon on any VPS, homelab, macOS, Linux, or Windows machine over Tailscale, LAN, or SSH tunnel to run remote sessions, remote terminals, and spawn remote subagents (`babel_remote_spawn`).
- **Modular Automations**: Schedule recurring or event-driven agent runs (`cron`, `interval`, `file-watch`, `git-event`, `webhook`, `manual`) targeting any connected node, model, effort level, and library pack.

## Quick Start

Requires **Node.js >= 22** and **pnpm >= 10**.

```bash
pnpm install
pnpm run build
pnpm run test
pnpm run dev
```

To launch the native Electron desktop shell (with embedded WebContentsView browser):

```bash
pnpm run dev:electron
```

### Babel CLI (Paired Terminal & Multi-Agent Harness)

Babel includes a paired coding CLI (`babel` / `babel-cli`) that automatically connects to your running Babel Desktop daemon (syncing sessions, diffs, and running agents live to the Desktop sidebar) or runs standalone against `~/.babel`.

```bash
babel                                                         # Interactive TUI with Tab completion, @file, markdown & /swarm
babel run "Fix failing tests" --model fable --mode full -w    # Headless run in an isolated git worktree
babel -p "Audit auth" --model opus --effort max --json        # Structured babel.run/v1 JSON envelope for agent spawning
babel swarm "Build feature X" --preset build --worktree       # Staged Architect -> Implementer -> Reviewer multi-agent pipeline
babel worktree list                                           # Inspect, diff, merge, or prune isolated agent worktrees
babel providers add                                           # Configure BYOK or custom gateway providers interactively
babel doctor                                                  # Verify Node.js, daemon pairing, Claude CLI, providers & worktrees
```

To pair a remote machine as a Babel Node:

```bash
node apps/node/dist/cli.js init
node apps/node/dist/cli.js start
```

## Workspace Structure

```text
babel/
  packages/
    contracts/         # Shared Zod schemas, events, and protocol types
    sdk/               # Public module/plugin SDK and module host loader
    secret-guard/      # Pre-flight credential detection and redaction
    runtime-adapters/  # Streaming provider & CLI execution adapters with tool loops
  modules/
    pack-frontend-ui/  # Reference curated React + Tailwind UI component library pack
    source-cyber-intel/# Reference security intelligence knowledge source (NVD, GHSA, CISA KEV)
    source-docs-git/   # Reference documentation & RSS/Atom knowledge source
  apps/
    cli/               # Paired interactive TUI, headless runner & multi-agent swarm CLI (babel / babel-cli)
    cloud/             # Optional self-hosted Babel Hub (Auth, Registry Sync & Relay)
    daemon/            # Local-first HTTP + SSE + WebSocket core server with SQLite FTS5
    node/              # Lightweight remote machine daemon & CLI (babel-node)
    desktop/           # Electron + React + Tailwind studio desktop application
```

## License

[MIT](./LICENSE)
