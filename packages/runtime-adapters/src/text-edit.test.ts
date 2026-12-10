import assert from "node:assert/strict";
import test from "node:test";
import {
  applyLiteralEdit,
  buildEditDiff,
  clampHeadTail,
  detectLineEnding,
  normalizeToLf,
  renderUnifiedDiff
} from "../dist/index.js";

interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

function displayLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** Applies unified hunks to the old lines and validates every header against the body it describes. */
function applyHunks(oldLines: string[], hunks: Hunk[]): string[] {
  const out: string[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    const begin = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    assert.ok(begin >= cursor, "hunks must be ordered and must not overlap");
    while (cursor < begin) out.push(oldLines[cursor++]);
    assert.equal(out.length, hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1, "new-side hunk start");

    let oldCount = 0;
    let newCount = 0;
    for (const line of hunk.lines) {
      if (line.startsWith("\\")) continue;
      const body = line.slice(1);
      if (line[0] === " ") {
        assert.equal(oldLines[cursor], body, "context line must match the old text");
        out.push(body);
        cursor += 1;
        oldCount += 1;
        newCount += 1;
      } else if (line[0] === "-") {
        assert.equal(oldLines[cursor], body, "removed line must match the old text");
        cursor += 1;
        oldCount += 1;
      } else {
        assert.equal(line[0], "+");
        out.push(body);
        newCount += 1;
      }
    }
    assert.equal(oldCount, hunk.oldLines, "old-side hunk length");
    assert.equal(newCount, hunk.newLines, "new-side hunk length");
  }
  while (cursor < oldLines.length) out.push(oldLines[cursor++]);
  return out;
}

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("applyLiteralEdit inserts replacement text verbatim, including $ substitution patterns", () => {
  const replacement = "$& $' $` $$ $1 $<name>";
  const outcome = applyLiteralEdit("const price = OLD;\n", "OLD", replacement);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.updated, `const price = ${replacement};\n`);
  assert.deepEqual(outcome.sites, [{ start: 14, end: 17, replacementLength: replacement.length }]);

  const literalTarget = applyLiteralEdit("x = a.b(c) + aXb(c);\n", "a.b(c)", "call()");
  assert.equal(literalTarget.ok, true);
  if (literalTarget.ok) assert.equal(literalTarget.updated, "x = call() + aXb(c);\n");
});

test("applyLiteralEdit matches across CRLF/LF differences and preserves the file's line endings", () => {
  const crlfFile = "line one\r\nline two\r\nline three\r\n";
  const crlf = applyLiteralEdit(crlfFile, "line one\nline two\n", "first\nsecond\nextra\n");
  assert.equal(crlf.ok, true);
  if (!crlf.ok) return;
  assert.equal(crlf.updated, "first\r\nsecond\r\nextra\r\nline three\r\n");
  assert.equal(crlf.lineEnding, "\r\n");

  const lfFile = "line one\nline two\nline three\n";
  const lf = applyLiteralEdit(lfFile, "line one\r\nline two", "first\r\nsecond");
  assert.equal(lf.ok, true);
  if (!lf.ok) return;
  assert.equal(lf.updated, "first\nsecond\nline three\n");
  assert.equal(lf.lineEnding, "\n");

  // A match that ends right before a CRLF pair must leave the pair intact.
  const inner = applyLiteralEdit("alpha\r\nbeta\r\n", "alpha", "ALPHA");
  assert.equal(inner.ok && inner.updated, "ALPHA\r\nbeta\r\n");

  assert.equal(detectLineEnding("a\r\nb\r\nc\n"), "\r\n");
  assert.equal(detectLineEnding("a\nb\nc\r\n"), "\n");
  assert.equal(detectLineEnding("no line breaks"), "\n");
});

test("applyLiteralEdit rejects missing and ambiguous targets unless replaceAll is set", () => {
  const content = "foo();\nbar();\nfoo();\nbaz(foo());\n";

  const missing = applyLiteralEdit(content, "qux", "x");
  assert.deepEqual(missing, { ok: false, reason: "not_found" });
  assert.deepEqual(applyLiteralEdit(content, "", "x"), { ok: false, reason: "not_found" });

  const ambiguous = applyLiteralEdit(content, "foo()", "x");
  assert.equal(ambiguous.ok, false);
  if (ambiguous.ok || ambiguous.reason !== "ambiguous") assert.fail("expected an ambiguous outcome");
  assert.equal(ambiguous.occurrences, 3);
  assert.equal(ambiguous.occurrencesCapped, false);
  assert.deepEqual(ambiguous.lines, [1, 3, 4]);

  // Overlapping occurrences still make a target ambiguous.
  const overlapping = applyLiteralEdit("aaa\n", "aa", "b");
  assert.equal(!overlapping.ok && overlapping.reason === "ambiguous" && overlapping.occurrences, 2);

  const all = applyLiteralEdit(content, "foo()", "qux()", { replaceAll: true });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.updated, "qux();\nbar();\nqux();\nbaz(qux());\n");
  assert.equal(all.sites.length, 3);
});

test("buildEditDiff reports line ranges with context and renders unified hunks", () => {
  const oldText = ["one", "two", "three", "four", "five", "six", "seven", ""].join("\n");
  const outcome = applyLiteralEdit(oldText, "four", "FOUR\nfour-and-a-half");
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  const diff = buildEditDiff(oldText, outcome.updated, outcome.sites);
  assert.equal(diff.additions, 2);
  assert.equal(diff.deletions, 1);
  assert.deepEqual(diff.hunks, [
    {
      oldStart: 2,
      oldLines: 5,
      newStart: 2,
      newLines: 6,
      lines: [" two", " three", "-four", "+FOUR", "+four-and-a-half", " five", " six"]
    }
  ]);
  assert.equal(
    renderUnifiedDiff(diff, { filePath: "src/numbers.txt" }),
    [
      "--- a/src/numbers.txt",
      "+++ b/src/numbers.txt",
      "@@ -2,5 +2,6 @@",
      " two",
      " three",
      "-four",
      "+FOUR",
      "+four-and-a-half",
      " five",
      " six"
    ].join("\n")
  );
});

test("buildEditDiff handles deletions, missing final newlines, and distant sites", () => {
  const removal = applyLiteralEdit("a\nb\nc\n", "b\n", "");
  assert.equal(removal.ok, true);
  if (!removal.ok) return;
  const removalDiff = buildEditDiff("a\nb\nc\n", removal.updated, removal.sites, 1);
  assert.deepEqual(removalDiff.hunks, [
    { oldStart: 1, oldLines: 3, newStart: 1, newLines: 2, lines: [" a", "-b", " c"] }
  ]);

  const unterminated = applyLiteralEdit("a\nlast", "last", "final");
  assert.equal(unterminated.ok, true);
  if (!unterminated.ok) return;
  const unterminatedDiff = buildEditDiff("a\nlast", unterminated.updated, unterminated.sites, 0);
  assert.deepEqual(unterminatedDiff.hunks[0].lines, [
    "-last",
    "\\ No newline at end of file",
    "+final",
    "\\ No newline at end of file"
  ]);

  const lines = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`);
  const spread = `${lines.join("\n")}\n`;
  const far = applyLiteralEdit(spread.replace("row 3\n", "mark\n").replace("row 30\n", "mark\n"), "mark", "done", {
    replaceAll: true
  });
  assert.equal(far.ok, true);
  if (!far.ok) return;
  const before = spread.replace("row 3\n", "mark\n").replace("row 30\n", "mark\n");
  const farDiff = buildEditDiff(before, far.updated, far.sites);
  assert.equal(farDiff.hunks.length, 2);
  assert.equal(farDiff.hunks[0].oldStart, 1);
  assert.equal(farDiff.hunks[1].oldStart, 28);
  assert.equal(farDiff.additions, 2);
  assert.equal(farDiff.deletions, 2);
});

test("renderUnifiedDiff bounds long diffs with an explicit omission marker", () => {
  const oldText = `${Array.from({ length: 60 }, (_, i) => `old ${i}`).join("\n")}\n`;
  const newText = `${Array.from({ length: 60 }, (_, i) => `new ${i}`).join("\n")}\n`;
  const diff = buildEditDiff(oldText, newText, [{ start: 0, end: oldText.length, replacementLength: newText.length }]);
  assert.equal(diff.additions, 60);
  assert.equal(diff.deletions, 60);

  const rendered = renderUnifiedDiff(diff, { maxLines: 20, maxLineChars: 6 }).split("\n");
  assert.equal(rendered.length, 21);
  assert.equal(rendered[0], "@@ -1,60 +1,60 @@");
  assert.equal(rendered[1], "-old 0");
  assert.equal(rendered[11], "-old 1 [... +1 chars]");
  assert.equal(rendered[12], "[... 101 diff lines omitted ...]");
  assert.equal(rendered[20], "+new 5 [... +1 chars]");
});

test("buildEditDiff output always patches the old text into the new text", () => {
  const random = createRandom(0x5eed1234);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const lineAlphabet = ["a", "b", "c", "", "ab", "b c", "  a"];
  const targetAlphabet = ["a", "b", "c", "ab", "\n", "a\n", "\nb", "b\nc", " ", "a\n\n"];
  const replacementAlphabet = ["", "a", "x", "x\ny", "\n", "y\n", "\nz", "a\nb\nc", "b", "\n\n"];

  let applied = 0;
  for (let round = 0; round < 4000; round += 1) {
    const lineCount = Math.floor(random() * 12);
    const eolMode = pick(["lf", "crlf", "mixed"] as const);
    let content = "";
    for (let i = 0; i < lineCount; i += 1) {
      const eol = eolMode === "lf" ? "\n" : eolMode === "crlf" ? "\r\n" : pick(["\n", "\r\n"]);
      const terminated = i < lineCount - 1 || random() < 0.7;
      content += pick(lineAlphabet) + (terminated ? eol : "");
    }
    const target = pick(targetAlphabet);
    const replacement = pick(replacementAlphabet);

    const outcome = applyLiteralEdit(content, target, replacement, { replaceAll: random() < 0.7 });
    if (!outcome.ok) continue;
    applied += 1;

    const context = `round ${round}: ${JSON.stringify({ content, target, replacement })}`;
    if (outcome.sites.length > 1 || normalizeToLf(content).split(target).length === 2) {
      assert.equal(normalizeToLf(outcome.updated), normalizeToLf(content).split(target).join(replacement), context);
    }

    for (const contextLines of [0, 2]) {
      const diff = buildEditDiff(content, outcome.updated, outcome.sites, contextLines);
      const patched = applyHunks(displayLines(content), diff.hunks);
      assert.deepEqual(patched, displayLines(outcome.updated), context);

      const bodies = diff.hunks.flatMap((hunk) => hunk.lines);
      assert.equal(bodies.filter((line) => line.startsWith("+")).length, diff.additions, context);
      assert.equal(bodies.filter((line) => line.startsWith("-")).length, diff.deletions, context);
    }
  }
  assert.ok(applied > 1000, `expected most generated edits to apply, got ${applied}`);
});

test("clampHeadTail keeps both ends and states how much was removed", () => {
  assert.equal(clampHeadTail("short", 10), "short");
  assert.equal(clampHeadTail(`${"a".repeat(10)}${"b".repeat(10)}`, 10), "aaaaa\n[... 10 chars omitted ...]\nbbbbb");
  assert.equal(clampHeadTail("0123456789", 4, 0.25), "012\n[... 6 chars omitted ...]\n9");
});
