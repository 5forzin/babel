import assert from "node:assert/strict";
import test from "node:test";
import {
  AutomationSpecSchema,
  BABEL_STOP_REASONS,
  BootstrapManifestSchema,
  LibraryItemSchema,
  PermissionDecisionSchema,
  PermissionResolutionSchema,
  PlaybookRuleSchema,
  ProviderUpsertSchema,
  RemoteNodeSchema
} from "./index.ts";

test("ProviderUpsertSchema validates BYOK provider definitions", () => {
  const parsed = ProviderUpsertSchema.parse({
    name: "Anthropic Personal",
    kind: "anthropic",
    apiKey: "sk-ant-test-key",
    enabled: true
  });
  assert.equal(parsed.kind, "anthropic");
  assert.equal(parsed.enabled, true);
});

test("LibraryItemSchema, PlaybookRuleSchema, RemoteNodeSchema and AutomationSpecSchema parse cleanly", () => {
  const item = LibraryItemSchema.parse({
    id: "lib-1",
    title: "Glass Hero Card",
    code: "export function Hero() { return <section />; }",
    tags: ["react", "tailwind", "hero"],
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z"
  });
  assert.equal(item.packId, "user-library");

  const rule = PlaybookRuleSchema.parse({
    id: "pb-1",
    title: "Use pnpm only",
    rule: "Always run pnpm instead of npm or yarn.",
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z"
  });
  assert.equal(rule.scope, "global");

  const node = RemoteNodeSchema.parse({
    id: "node-vps",
    name: "Homelab VPS",
    endpoint: "ws://100.64.0.12:8790",
    transport: "tailscale",
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z"
  });
  assert.equal(node.status, "offline");

  const auto = AutomationSpecSchema.parse({
    id: "auto-1",
    name: "Morning CVE Digest",
    triggerKind: "cron",
    triggerConfig: { expression: "0 9 * * *" },
    prompt: "Summarize new KEV CVEs affecting Node.js.",
    modelId: "anthropic/claude-sonnet-4-5",
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z"
  });
  assert.equal(auto.nodeId, "local");
});

test("BootstrapManifestSchema validates schemaVersion 2 Babel manifest", () => {
  const parsed = BootstrapManifestSchema.parse({
    schemaVersion: 2,
    appName: "Babel",
    generatedAt: "2026-12-08T00:00:00Z",
    minAppVersion: "0.1.0",
    endpoints: {
      apiUrl: "http://127.0.0.1:8780",
      wsUrl: "ws://127.0.0.1:8780",
      mcpUrl: "http://127.0.0.1:8780/mcp"
    },
    providers: [],
    providerSummary: { configuredCount: 0, enabledCount: 0, modelCount: 0 },
    runtimes: {},
    models: [],
    modules: [],
    nodes: [],
    features: { browserPane: true, terminalPane: true, remoteNodes: true }
  });
  assert.equal(parsed.appName, "Babel");
});

test("PermissionResolutionSchema accepts the three decisions and bounds the reason", () => {
  assert.deepEqual(PermissionDecisionSchema.options, ["allow", "always", "deny"]);
  for (const decision of PermissionDecisionSchema.options) {
    assert.deepEqual(PermissionResolutionSchema.parse({ decision }), { decision });
  }
  assert.deepEqual(PermissionResolutionSchema.parse({ decision: "deny", reason: "Not in this repository." }), {
    decision: "deny",
    reason: "Not in this repository."
  });
  assert.equal(PermissionResolutionSchema.safeParse({ decision: "deny", reason: "x".repeat(2000) }).success, true);

  const invalid = [{}, { decision: "maybe" }, { decision: "allow", reason: 5 }, { decision: "deny", reason: "x".repeat(2001) }, null, "allow"];
  for (const body of invalid) {
    assert.equal(PermissionResolutionSchema.safeParse(body).success, false, JSON.stringify(body)?.slice(0, 60));
  }
});

test("BABEL_STOP_REASONS names the stop reasons that clients branch on", () => {
  assert.deepEqual(BABEL_STOP_REASONS, {
    maxToolRounds: "max_tool_rounds",
    budgetExceeded: "budget_exceeded",
    structuredOutput: "structured_output",
    structuredOutputMissing: "structured_output_missing"
  });
});
