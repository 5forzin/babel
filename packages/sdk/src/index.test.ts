import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BabelModuleHost, defineBabelModule } from "../dist/index.js";

test("BabelModuleHost registers built-in module and toggles lifecycle cleanly", async () => {
  const host = new BabelModuleHost();
  let deactivated = false;

  await host.registerBuiltin(
    defineBabelModule({
      manifest: {
        id: "test.hello",
        name: "Hello Module",
        version: "1.0.0",
        description: "Test tool and knowledge module",
        capabilities: ["tool", "knowledge-source"]
      },
      activate(ctx) {
        ctx.registerTool({
          name: "hello_world",
          description: "Returns greeting",
          inputSchema: { type: "object", properties: {} },
          async execute() {
            return { ok: true, output: "hello" };
          }
        });
      },
      deactivate() {
        deactivated = true;
      }
    })
  );

  assert.equal(host.getTools().length, 1);
  assert.equal(host.listSummaries()[0].toolCount, 1);

  await host.setEnabled("test.hello", false);
  assert.equal(deactivated, true);
  assert.equal(host.getTools().length, 0);

  await host.setEnabled("test.hello", true);
  assert.equal(host.getTools().length, 1);
});

test("BabelModuleHost discovers declarative zero-JS Library Pack folders from disk", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-sdk-test-"));
  const modDir = path.join(tmpDir, "my-ui-pack");
  const compDir = path.join(modDir, "components");
  fs.mkdirSync(compDir, { recursive: true });

  fs.writeFileSync(
    path.join(modDir, "babel.module.json"),
    JSON.stringify({
      id: "community.my-ui",
      name: "My UI Pack",
      version: "0.1.0",
      description: "Declarative React pack",
      capabilities: ["library-pack"],
      libraryFolder: "./components",
      libraryFramework: "react",
      libraryTags: ["ui", "tailwind"]
    })
  );
  fs.writeFileSync(
    path.join(compDir, "SpotlightCard.tsx"),
    "export function SpotlightCard() { return <div className='rounded-xl' />; }\n"
  );

  try {
    const host = new BabelModuleHost();
    const ids = await host.discoverFromDirectory(tmpDir, "user");
    assert.deepEqual(ids, ["community.my-ui"]);
    const packs = host.getLibraryPacks();
    assert.equal(packs.length, 1);
    assert.equal(packs[0].items.length, 1);
    assert.equal(packs[0].items[0].title, "SpotlightCard");
    assert.ok(packs[0].items[0].tags.includes("tailwind"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
