# Contributing to Babel

Thank you for your interest in contributing to **Babel**!

## Philosophy

Babel is designed to be extended through **modules** rather than monolithic core changes. Before modifying core daemon or desktop code, consider whether your feature fits cleanly as a `@babel-harness/sdk` module:

- **Providers**: Add a new LLM API or local model runtime.
- **Tools & Knowledge Sources**: Connect documentation repos, security advisories, RSS feeds, REST APIs, or MCP servers.
- **Library Packs**: Bundle reusable UI components, shaders, templates, or domain boilerplates indexed automatically by SQLite FTS5.
- **Automation Triggers & Sinks**: Add event triggers or delivery targets (Discord, Slack, webhooks, email).

## Development Setup

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run test
pnpm run dev
```

## Commit Convention

Babel uses **Conventional Commits** strictly in English:

- `feat(sdk): add automation sink registration API`
- `fix(browser): restore viewport resize sync on split pane toggle`
- `refactor(daemon): isolate sqlite FTS5 library search queries`
- `docs: add custom knowledge source module guide`
- `test(node): verify remote workspace allowlist path traversal guard`

## Pull Request Checklist

- All workspace builds, typechecks, and unit tests pass (`pnpm run build && pnpm run typecheck && pnpm run test`).
- New modules include a valid `BabelModuleManifest` and unit tests.
- No hardcoded secrets, credentials, or environment-specific paths.
