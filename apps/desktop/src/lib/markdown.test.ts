import assert from "node:assert/strict";
import test from "node:test";
import { parseMarkdownBlocks, parseUnifiedDiffLines } from "./markdown.ts";

test("parseMarkdownBlocks parses GFM tables and fenced code blocks cleanly", () => {
  const md = [
    "| Pillar | Status |",
    "| :--- | ---: |",
    "| Living Library | Ready |",
    "",
    "```tsx",
    "export const Hero = () => <div />;",
    "```"
  ].join("\n");

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, "table");
  assert.equal(blocks[1].type, "code");
  if (blocks[1].type === "code") assert.equal(blocks[1].lang, "tsx");
});

test("parseUnifiedDiffLines classifies diff hunks and lines", () => {
  const lines = parseUnifiedDiffLines("@@ -1,1 +1,1 @@\n-old\n+new");
  assert.equal(lines[0].kind, "hunk");
  assert.equal(lines[1].kind, "del");
  assert.equal(lines[2].kind, "add");
});
