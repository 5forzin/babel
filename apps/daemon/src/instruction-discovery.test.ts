import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  INSTRUCTION_FILE_MAX_CHARS,
  INSTRUCTION_TOTAL_MAX_CHARS,
  WORKSPACE_INSTRUCTIONS_HEADER,
  discoverInstructionFiles,
  findGitWorkTreeRoot,
  renderInstructionFiles
} from "../dist/instruction-discovery.js";

const INTRODUCTION =
  "Instruction files of this repository, from its root down to the workspace. Where two of them disagree, the later one, which is closer to the workspace, applies.";

/**
 * Creates a directory tree in a fresh temporary directory, which lies outside this repository, and
 * returns its root. A key that ends in "/" creates a directory, any other key a file.
 */
function createTree(entries: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "babel-instructions-"));
  for (const [relative, content] of Object.entries(entries)) {
    const target = path.join(root, ...relative.split("/").filter(Boolean));
    if (relative.endsWith("/")) {
      fs.mkdirSync(target, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  }
  return root;
}

function removeTree(root: string): void {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// On a machine whose temporary directory lies inside a git work tree, a tree created there is
// never outside one, so the cases that need that are skipped.
const tmpInsideWorkTree = findGitWorkTreeRoot(os.tmpdir()) !== null;

test("discoverInstructionFiles walks from the root of the git work tree down to the workspace", () => {
  const root = createTree({
    ".git/": "",
    "AGENTS.md": "Root rules\n",
    "packages/CLAUDE.md": "Packages rules",
    "packages/app/AGENTS.md": "\uFEFFApp rules\r\n\r\n",
    "packages/app/CLAUDE.md": "Not read: AGENTS.md takes precedence in its directory",
    "packages/app/src/": "",
    "packages/other/AGENTS.md": "Not read: not on the way to the workspace",
    "packages/app/src/deeper/AGENTS.md": "Not read: below the workspace"
  });
  try {
    const workspace = path.join(root, "packages", "app", "src");
    const discovery = discoverInstructionFiles(workspace);

    assert.equal(discovery.rootDir, path.resolve(root));
    assert.deepEqual(discovery.omitted, []);
    assert.deepEqual(discovery.files, [
      { path: path.join(root, "AGENTS.md"), relativePath: "AGENTS.md", content: "Root rules", truncated: false },
      {
        path: path.join(root, "packages", "CLAUDE.md"),
        relativePath: "packages/CLAUDE.md",
        content: "Packages rules",
        truncated: false
      },
      {
        path: path.join(root, "packages", "app", "AGENTS.md"),
        relativePath: "packages/app/AGENTS.md",
        content: "App rules",
        truncated: false
      }
    ]);

    const rendered = renderInstructionFiles(discovery);
    assert.equal(
      rendered,
      [
        `${WORKSPACE_INSTRUCTIONS_HEADER}\n${INTRODUCTION}`,
        "--- AGENTS.md ---\nRoot rules",
        "--- packages/CLAUDE.md ---\nPackages rules",
        "--- packages/app/AGENTS.md ---\nApp rules"
      ].join("\n\n")
    );
    assert.equal(renderInstructionFiles(discoverInstructionFiles(workspace)), rendered, "the same tree renders the same text");

    // The root of the work tree as the workspace reads that one directory.
    assert.deepEqual(
      discoverInstructionFiles(root).files.map((file) => file.relativePath),
      ["AGENTS.md"]
    );
  } finally {
    removeTree(root);
  }
});

test("discoverInstructionFiles takes the nearest work tree root, whether .git is a directory or a file", () => {
  const root = createTree({
    ".git/": "",
    "AGENTS.md": "Outer repository",
    // A submodule or a linked work tree marks its root with a .git file.
    "vendor/lib/.git": "gitdir: ../../.git/modules/lib\n",
    "vendor/lib/CLAUDE.md": "Inner repository",
    "vendor/lib/src/": ""
  });
  try {
    const inner = path.join(root, "vendor", "lib");
    assert.equal(findGitWorkTreeRoot(path.join(inner, "src")), path.resolve(inner));
    assert.equal(findGitWorkTreeRoot(path.join(root, "vendor")), path.resolve(root));

    const discovery = discoverInstructionFiles(path.join(inner, "src"));
    assert.equal(discovery.rootDir, path.resolve(inner));
    assert.deepEqual(
      discovery.files.map((file) => [file.relativePath, file.content]),
      [["CLAUDE.md", "Inner repository"]],
      "the files of the outer repository do not apply to the inner one"
    );
  } finally {
    removeTree(root);
  }
});

test("discoverInstructionFiles reads only the workspace outside a git work tree", { skip: tmpInsideWorkTree }, () => {
  const root = createTree({
    "AGENTS.md": "Parent directory, not part of any repository",
    "workspace/CLAUDE.md": "Workspace rules",
    "empty/": ""
  });
  try {
    const workspace = path.join(root, "workspace");
    assert.equal(findGitWorkTreeRoot(workspace), null);

    const discovery = discoverInstructionFiles(workspace);
    assert.equal(discovery.rootDir, path.resolve(workspace));
    assert.deepEqual(
      discovery.files.map((file) => [file.relativePath, file.content]),
      [["CLAUDE.md", "Workspace rules"]]
    );

    const none = discoverInstructionFiles(path.join(root, "empty"));
    assert.deepEqual(none.files, []);
    assert.equal(renderInstructionFiles(none), "", "nothing is rendered when no file was found");
    assert.deepEqual(discoverInstructionFiles(path.join(root, "missing")).files, [], "a workspace that does not exist has none");
  } finally {
    removeTree(root);
  }
});

test("discoverInstructionFiles passes over an empty file and over a directory of that name", () => {
  const root = createTree({
    ".git/": "",
    "AGENTS.md": "  \n\t\n",
    "CLAUDE.md": "Root rules from CLAUDE.md",
    "app/AGENTS.md/": "",
    "app/CLAUDE.md": "App rules from CLAUDE.md"
  });
  try {
    assert.deepEqual(
      discoverInstructionFiles(path.join(root, "app")).files.map((file) => [file.relativePath, file.content]),
      [
        ["CLAUDE.md", "Root rules from CLAUDE.md"],
        ["app/CLAUDE.md", "App rules from CLAUDE.md"]
      ]
    );
  } finally {
    removeTree(root);
  }
});

test("discoverInstructionFiles cuts a long file at the per-file cap and says how much it left out", () => {
  const root = createTree({
    ".git/": "",
    "AGENTS.md": `${"a".repeat(200)}${"b".repeat(300)}`,
    "big/AGENTS.md": "c".repeat(5_000),
    "default/CLAUDE.md": `${"d".repeat(INSTRUCTION_FILE_MAX_CHARS)}${"e".repeat(4_000)}`
  });
  try {
    const [small] = discoverInstructionFiles(root, { maxFileChars: 200 }).files;
    assert.equal(small.truncated, true);
    assert.equal(small.content, `${"a".repeat(200)}\n[... truncated: 300 of 500 characters omitted ...]`);

    // Of a file far beyond the cap only the beginning is read, so its full length is not known.
    const [, big] = discoverInstructionFiles(path.join(root, "big"), { maxFileChars: 200 }).files;
    assert.equal(big.truncated, true);
    assert.equal(
      big.content,
      `${"c".repeat(200)}\n[... truncated: only the first 200 characters of this file are included ...]`
    );

    assert.equal(INSTRUCTION_FILE_MAX_CHARS, 16_000);
    const [, byDefault] = discoverInstructionFiles(path.join(root, "default")).files;
    assert.equal(
      byDefault.content,
      `${"d".repeat(INSTRUCTION_FILE_MAX_CHARS)}\n[... truncated: 4000 of 20000 characters omitted ...]`
    );

    assert.match(
      renderInstructionFiles(discoverInstructionFiles(root, { maxFileChars: 200 })),
      /--- AGENTS\.md ---\na{200}\n\[\.\.\. truncated: 300 of 500 characters omitted \.\.\.\]$/
    );
  } finally {
    removeTree(root);
  }
});

test("discoverInstructionFiles spends the total cap on the files closest to the workspace", () => {
  const root = createTree({
    ".git/": "",
    "AGENTS.md": "r".repeat(300),
    "a/AGENTS.md": "a".repeat(300),
    "a/b/AGENTS.md": "b".repeat(300)
  });
  try {
    const workspace = path.join(root, "a", "b");
    assert.equal(INSTRUCTION_TOTAL_MAX_CHARS, 48_000);

    // 850 characters: the two nearest files in full, and 250 characters of the outermost one.
    const partial = discoverInstructionFiles(workspace, { maxTotalChars: 850 });
    assert.deepEqual(partial.omitted, []);
    assert.deepEqual(
      partial.files.map((file) => [file.relativePath, file.truncated, file.content]),
      [
        ["AGENTS.md", true, `${"r".repeat(250)}\n[... truncated: 50 of 300 characters omitted ...]`],
        ["a/AGENTS.md", false, "a".repeat(300)],
        ["a/b/AGENTS.md", false, "b".repeat(300)]
      ],
      "the files keep their order from the root down"
    );

    // 700 characters would leave the outermost file a stub of 100; it is left out and named instead.
    const dropped = discoverInstructionFiles(workspace, { maxTotalChars: 700 });
    assert.deepEqual(dropped.omitted, ["AGENTS.md"]);
    assert.deepEqual(
      dropped.files.map((file) => file.relativePath),
      ["a/AGENTS.md", "a/b/AGENTS.md"]
    );
    assert.equal(
      renderInstructionFiles(dropped),
      [
        `${WORKSPACE_INSTRUCTIONS_HEADER}\n${INTRODUCTION}`,
        `--- a/AGENTS.md ---\n${"a".repeat(300)}`,
        `--- a/b/AGENTS.md ---\n${"b".repeat(300)}`,
        "[... omitted because the size limit for instruction files was reached: AGENTS.md ...]"
      ].join("\n\n")
    );

    const everything = discoverInstructionFiles(workspace);
    assert.deepEqual(
      everything.files.map((file) => file.truncated),
      [false, false, false]
    );
  } finally {
    removeTree(root);
  }
});
