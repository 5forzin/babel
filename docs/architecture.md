# Babel Architecture

Babel is structured as a modular, local-first TypeScript monorepo:

- **Desktop Shell (`apps/desktop`)**: Electron + React 19 + Tailwind CSS v4 + Zustand studio interface featuring an inset sheet layout, embedded agentic browser (`WebContentsView` + CDP bridge), and integrated `xterm.js` terminal.
- **Core Daemon (`apps/daemon`)**: Node 22+ HTTP/SSE/WebSocket server backed by local SQLite (`node:sqlite` WAL + FTS5). Hosts the encrypted BYOK secret vault, Module Host, Living Library search engine, Playbooks & Tool Learning store, Babel Nodes Mesh Controller, and Modular Automations scheduler.
- **Remote Node Daemon (`apps/node`)**: Lightweight WebSocket daemon (`babel-node`) installable on remote Linux, macOS, Windows, or container hosts with workspace allowlists and bearer token pairing over LAN, Tailscale, TLS, or SSH tunnels.
- **Public Module SDK (`packages/sdk`)**: Unified manifest and lifecycle host (`@babel-harness/sdk`) for extending Babel with custom tools, knowledge sources, library packs, and automation sinks without modifying core code.
