import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BabelModuleHost } from "@babel-harness/sdk";
import { docsAndSinksModule } from "../dist/index.js";

test("docsAndSinksModule searches local markdown folders cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-docs-test-"));
  fs.writeFileSync(path.join(tmp, "ssrf-guide.md"), "# SSRF Notes\nAlways validate URL hostnames against RFC1918 ranges.");
  try {
    const host = new BabelModuleHost({
      stateStore: {
        isEnabled: () => true,
        getSettings: () => ({ docsFolders: tmp })
      }
    });
    await host.registerBuiltin(docsAndSinksModule);
    const src = host.getKnowledgeSources().find((s) => s.id === "docs.local-markdown")!;
    const results = await src.search("RFC1918", {
      limit: 5,
      getSetting: host.getSettingGetter("babel.source-docs-git")
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].title, "ssrf-guide.md");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
