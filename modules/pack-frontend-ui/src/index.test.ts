import assert from "node:assert/strict";
import test from "node:test";
import { BabelModuleHost } from "@babel-harness/sdk";
import { frontendUiPackModule } from "../dist/index.js";

test("frontendUiPackModule registers curated components", async () => {
  const host = new BabelModuleHost();
  await host.registerBuiltin(frontendUiPackModule);
  const packs = host.getLibraryPacks();
  assert.equal(packs.length, 1);
  assert.ok(packs[0].items.length >= 4);
});
