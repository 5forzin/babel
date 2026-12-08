import assert from "node:assert/strict";
import test from "node:test";
import { BabelModuleHost } from "@babel-harness/sdk";
import { cyberIntelModule } from "../dist/index.js";

test("cyberIntelModule registers NVD, GHSA, CISA KEV and Discourse sources", async () => {
  const host = new BabelModuleHost();
  await host.registerBuiltin(cyberIntelModule);
  const sources = host.getKnowledgeSources();
  assert.equal(sources.length, 4);
  assert.ok(sources.some((s) => s.id === "cyber.nvd"));
  assert.ok(sources.some((s) => s.id === "cyber.ghsa"));
  assert.ok(sources.some((s) => s.id === "cyber.cisa-kev"));
  assert.ok(sources.some((s) => s.id === "cyber.discourse-forum"));
});
