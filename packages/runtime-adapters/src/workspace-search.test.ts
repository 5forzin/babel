import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWorkspaceTools } from "../dist/index.js";
import { globWorkspace, grepWorkspace, walkWorkspaceFiles } from "../dist/workspace-search.js";

const gitInstalled = spawnSync("git", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;
const requiresGit = gitInstalled ? false : "git is not installed";

/** An executable name that resolves nowhere, which makes the search behave as on a host without git. */
const MISSING_GIT = "babel-test-git-binary-that-does-not-exist";

const SAMPLE_FILES: Record<string, string | Buffer> = {
  ".gitignore": "generated/\n*.log\n",
  "README.md": "# Sample\nNothing to find here.\n",
  "assets/blob.bin": Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01, 0x02, 0x0a]),
  "debug.log": "needle in a log file\n",
  "docs/guide.md": "The guide mentions the Needle once.\n",
  "generated/out.ts": "needle in generated output\n",
  "src/deep/nested.ts": "// nothing to find\n",
  "src/tracked.ts": "export const first = 1;\nconst needle = first;\n",
  "src/untracked.ts": "export const NEEDLE_TWO = 2;\n"
};

/** Everything the sample workspace tracks; `src/untracked.ts` and the ignored files are left out. */
const TRACKED_FILES = [".gitignore", "README.md", "assets/blob.bin", "docs/guide.md", "src/deep/nested.ts", "src/tracked.ts"];

interface Workspace {
  dir: string;
  write: (relativePath: string, content: string | Buffer) => void;
  cleanup: () => void;
}

function createWorkspace(files: Record<string, string | Buffer> = SAMPLE_FILES): Workspace {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-ws-search-"));
  const write = (relativePath: string, content: string | Buffer): void => {
    const target = path.join(dir, ...relativePath.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  for (const [relativePath, content] of Object.entries(files)) write(relativePath, content);
  return {
    dir,
    write,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  };
}

function git(dir: string, ...args: string[]): void {
  const run = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  assert.equal(run.status, 0, `git ${args.join(" ")} failed: ${run.stderr}`);
}

/** The sample workspace as a git repository with one tracked file that was deleted from disk. */
function createRepository(): Workspace {
  const ws = createWorkspace();
  ws.write("src/removed.ts", "const needle = 'deleted from the work tree';\n");
  git(ws.dir, "init", "--quiet");
  git(ws.dir, "add", "--", ...TRACKED_FILES, "src/removed.ts");
  fs.rmSync(path.join(ws.dir, "src", "removed.ts"));
  return ws;
}

/**
 * Keeps git from discovering a repository above `dir`, so a plain directory is treated as one even
 * when the temporary directory of the host happens to live inside a work tree.
 */
function hideEnclosingRepositories(dir: string): () => void {
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
  return () => {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  };
}

function findTool(dir: string, name: string) {
  const tool = createWorkspaceTools(dir).find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} must be registered`);
  return tool;
}

function splitOutput(output: string): { lines: string[]; notices: string[] } {
  const all = output.split("\n");
  return {
    lines: all.filter((line) => !line.startsWith("[babel_fs_")),
    notices: all.filter((line) => line.startsWith("[babel_fs_"))
  };
}

const GREP_MATCH_LIMIT_NOTICE = (limit: number): string =>
  `[babel_fs_grep truncated: showing the first ${limit} matching lines; more matches exist. Narrow the query or path, or raise limit (max 150).]`;

const GLOB_MATCH_LIMIT_NOTICE = (shown: number, total: number): string =>
  `[babel_fs_glob truncated: showing the first ${shown} of ${total} matching files. Narrow the pattern, or raise limit (max 200).]`;

const WALK_HITS = [
  "debug.log:1: needle in a log file",
  "docs/guide.md:1: The guide mentions the Needle once.",
  "generated/out.ts:1: needle in generated output",
  "src/tracked.ts:2: const needle = first;",
  "src/untracked.ts:1: export const NEEDLE_TWO = 2;"
];

test("babel_fs_grep in a git repository respects .gitignore and finds untracked files", { skip: requiresGit }, async () => {
  const ws = createRepository();
  try {
    const grep = findTool(ws.dir, "babel_fs_grep");

    const everywhere = await grep.execute({ query: "needle" });
    assert.equal(everywhere.ok, true, everywhere.output);
    assert.deepEqual(everywhere.output.split("\n").sort(), [
      "docs/guide.md:1: The guide mentions the Needle once.",
      "src/tracked.ts:2: const needle = first;",
      "src/untracked.ts:1: export const NEEDLE_TWO = 2;"
    ]);

    const scoped = await grep.execute({ query: "needle", path: "src" });
    assert.deepEqual(scoped.output.split("\n").sort(), [
      "src/tracked.ts:2: const needle = first;",
      "src/untracked.ts:1: export const NEEDLE_TWO = 2;"
    ]);

    const oneFile = await grep.execute({ query: "NEEDLE", path: "src/tracked.ts" });
    assert.equal(oneFile.output, "src/tracked.ts:2: const needle = first;");

    const pattern = await grep.execute({ query: "needle\\s*=\\s*\\w+;$", regex: true });
    assert.equal(pattern.output, "src/tracked.ts:2: const needle = first;");

    const nothing = await grep.execute({ query: "no-such-text-anywhere" });
    assert.deepEqual(nothing, { ok: true, output: "(no matches)" });
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_grep searches an ignored location when the path points at it", { skip: requiresGit }, async () => {
  const ws = createRepository();
  try {
    const grep = findTool(ws.dir, "babel_fs_grep");

    const ignoredDirectory = await grep.execute({ query: "needle", path: "generated" });
    assert.deepEqual(ignoredDirectory, { ok: true, output: "generated/out.ts:1: needle in generated output" });

    const ignoredFile = await grep.execute({ query: "needle", path: "debug.log" });
    assert.deepEqual(ignoredFile, { ok: true, output: "debug.log:1: needle in a log file" });
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_grep states when the match limit cut a git-backed search short", { skip: requiresGit }, async () => {
  const ws = createRepository();
  try {
    const grep = findTool(ws.dir, "babel_fs_grep");

    const limited = splitOutput((await grep.execute({ query: "needle", limit: 2 })).output);
    assert.equal(limited.lines.length, 2);
    assert.deepEqual(limited.notices, [GREP_MATCH_LIMIT_NOTICE(2)]);

    const exact = splitOutput((await grep.execute({ query: "needle", limit: 3 })).output);
    assert.equal(exact.lines.length, 3);
    assert.deepEqual(exact.notices, [], "a result that holds every match carries no notice");
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_grep reports when git cannot run a pattern and the directory walk took over", { skip: requiresGit }, async () => {
  const ws = createRepository();
  try {
    const grep = findTool(ws.dir, "babel_fs_grep");

    // Valid for JavaScript, rejected by git's Perl-compatible expression engine.
    const result = await grep.execute({ query: "\\u006eeedle", regex: true });
    assert.equal(result.ok, true, result.output);
    const { lines, notices } = splitOutput(result.output);
    assert.deepEqual(lines, WALK_HITS, "the walk also covers files that .gitignore excludes");
    assert.equal(notices.length, 1);
    assert.match(
      notices[0],
      /^\[babel_fs_grep: git could not run this search \(.+\); the directory walk was used instead and does not apply \.gitignore\.\]$/
    );
  } finally {
    ws.cleanup();
  }
});

test("babel_fs_glob in a git repository lists tracked and untracked files and leaves out ignored ones", { skip: requiresGit }, async () => {
  const ws = createRepository();
  try {
    const glob = findTool(ws.dir, "babel_fs_glob");
    const list = async (pattern: string, limit?: number): Promise<string[]> => {
      const result = await glob.execute(limit === undefined ? { pattern } : { pattern, limit });
      assert.equal(result.ok, true, result.output);
      return result.output.split("\n");
    };

    assert.deepEqual(await list("**/*"), [
      ".gitignore",
      "README.md",
      "assets/blob.bin",
      "docs/guide.md",
      "src/deep/nested.ts",
      "src/tracked.ts",
      "src/untracked.ts"
    ]);
    assert.deepEqual(
      await list("**/*.ts"),
      ["src/deep/nested.ts", "src/tracked.ts", "src/untracked.ts"],
      "a tracked file deleted from the work tree is neither listed nor counted"
    );
    assert.deepEqual(await list("src/*.ts"), ["src/tracked.ts", "src/untracked.ts"]);
    assert.deepEqual(await list("src/**"), ["src/deep/nested.ts", "src/tracked.ts", "src/untracked.ts"]);
    assert.deepEqual(await list("*.md"), ["README.md"], "a single star stays within one directory");
    assert.deepEqual(await list("**/*.md"), ["README.md", "docs/guide.md"]);
    assert.deepEqual(await list("SRC/*.TS"), ["src/tracked.ts", "src/untracked.ts"], "matching ignores case");
    assert.deepEqual(await list("**/*.py"), ["(no matching files)"]);

    assert.deepEqual(await list("generated/*.ts"), ["generated/out.ts"], "an ignored directory can be listed on request");

    assert.deepEqual(await list("**/*.ts", 2), ["src/deep/nested.ts", "src/tracked.ts", GLOB_MATCH_LIMIT_NOTICE(2, 3)]);
    assert.deepEqual(await list("**/*.ts", 3), ["src/deep/nested.ts", "src/tracked.ts", "src/untracked.ts"]);
  } finally {
    ws.cleanup();
  }
});

test("the search tools fall back to a directory walk outside a git repository", async () => {
  const ws = createWorkspace();
  ws.write("node_modules/pkg/index.ts", "const needle = 'dependency';\n");
  ws.write("dist/bundle.ts", "const needle = 'build output';\n");
  const restore = hideEnclosingRepositories(ws.dir);
  try {
    const grep = await findTool(ws.dir, "babel_fs_grep").execute({ query: "needle" });
    assert.deepEqual(grep, { ok: true, output: WALK_HITS.join("\n") });

    const glob = await findTool(ws.dir, "babel_fs_glob").execute({ pattern: "**/*.ts" });
    assert.deepEqual(glob, {
      ok: true,
      output: ["generated/out.ts", "src/deep/nested.ts", "src/tracked.ts", "src/untracked.ts"].join("\n")
    });
  } finally {
    restore();
    ws.cleanup();
  }
});

test("grepWorkspace walks the directory tree when git is unavailable and reports every limit it hits", async () => {
  const ws = createWorkspace();
  ws.write("node_modules/pkg/index.ts", "const needle = 'dependency';\n");
  try {
    const request = {
      root: ws.dir,
      target: ws.dir,
      displayPath: ".",
      query: "needle",
      regex: false,
      limit: 60,
      gitCommand: MISSING_GIT
    };

    assert.deepEqual(await grepWorkspace(request), { ok: true, output: WALK_HITS.join("\n") });

    assert.deepEqual(await grepWorkspace({ ...request, query: "^const\\s+needle", regex: true }), {
      ok: true,
      output: "src/tracked.ts:2: const needle = first;"
    });

    assert.deepEqual(await grepWorkspace({ ...request, limit: 2 }), {
      ok: true,
      output: [...WALK_HITS.slice(0, 2), GREP_MATCH_LIMIT_NOTICE(2)].join("\n")
    });
    assert.deepEqual(
      await grepWorkspace({ ...request, limit: WALK_HITS.length }),
      { ok: true, output: WALK_HITS.join("\n") },
      "a result that holds every match carries no notice"
    );

    assert.deepEqual(await grepWorkspace({ ...request, walkFileLimit: 4 }), {
      ok: true,
      output: [
        WALK_HITS[0],
        '[babel_fs_grep truncated: only the first 4 files under "." were scanned, so the search is incomplete. Narrow the path.]'
      ].join("\n")
    });
    assert.deepEqual(
      await grepWorkspace({ ...request, target: path.join(ws.dir, "src"), displayPath: "src", walkFileLimit: 1 }),
      {
        ok: true,
        output:
          '(no matches)\n[babel_fs_grep truncated: only the first 1 files under "src" were scanned, so the search is incomplete. Narrow the path.]'
      }
    );

    ws.write("logs/huge.txt", `needle\n${"x".repeat(600_000)}\n`);
    assert.deepEqual(await grepWorkspace(request), {
      ok: true,
      output: [...WALK_HITS, "[babel_fs_grep: 1 file larger than 512000 bytes was not searched.]"].join("\n")
    });
  } finally {
    ws.cleanup();
  }
});

test("globWorkspace walks the directory tree when git is unavailable and reports every limit it hits", async () => {
  const ws = createWorkspace();
  ws.write("node_modules/pkg/index.ts", "export {};\n");
  try {
    const request = { root: ws.dir, pattern: "**/*.ts", limit: 80, gitCommand: MISSING_GIT };
    const walked = ["generated/out.ts", "src/deep/nested.ts", "src/tracked.ts", "src/untracked.ts"];

    assert.deepEqual(await globWorkspace(request), { ok: true, output: walked.join("\n") });
    assert.deepEqual(await globWorkspace({ ...request, pattern: "src/**/*.ts" }), {
      ok: true,
      output: walked.slice(1).join("\n")
    });
    assert.deepEqual(await globWorkspace({ ...request, pattern: "s?c/*.ts" }), {
      ok: true,
      output: "src/tracked.ts\nsrc/untracked.ts"
    });
    assert.deepEqual(await globWorkspace({ ...request, pattern: "*.ts" }), { ok: true, output: "(no matching files)" });

    assert.deepEqual(await globWorkspace({ ...request, limit: 1 }), {
      ok: true,
      output: [walked[0], GLOB_MATCH_LIMIT_NOTICE(1, 4)].join("\n")
    });

    assert.deepEqual(await globWorkspace({ ...request, walkFileLimit: 2 }), {
      ok: true,
      output:
        '(no matching files)\n[babel_fs_glob truncated: only the first 2 files under "." were scanned, so further matches may exist. Narrow the pattern to a subdirectory.]'
    });
    assert.deepEqual(await globWorkspace({ ...request, pattern: "src/**/*.ts", walkFileLimit: 1 }), {
      ok: true,
      output:
        'src/deep/nested.ts\n[babel_fs_glob truncated: only the first 1 files under "src" were scanned, so further matches may exist. Narrow the pattern to a subdirectory.]'
    });
  } finally {
    ws.cleanup();
  }
});

test("globWorkspace narrows the listing to a literal directory prefix only when one directory matches it", async () => {
  const ws = createWorkspace({ "Docs/guide.md": "upper\n", "notes/a.md": "a\n", "notes/sub/b.md": "b\n" });
  try {
    // A case-sensitive file system keeps this as a second directory next to "Docs"; elsewhere the
    // file lands inside "Docs".
    ws.write("docs/intro.md", "lower\n");
    const twoDirectories = fs.readdirSync(ws.dir).filter((name) => name.toLowerCase() === "docs").length === 2;

    const list = async (pattern: string): Promise<string> =>
      (await globWorkspace({ root: ws.dir, pattern, limit: 80, gitCommand: MISSING_GIT })).output;

    assert.equal(
      await list("DOCS/*.md"),
      twoDirectories ? "Docs/guide.md\ndocs/intro.md" : "Docs/guide.md\nDocs/intro.md",
      "every directory the prefix matches is listed, under the name it has on disk"
    );
    assert.equal(await list("NOTES/SUB/*.md"), "notes/sub/b.md");
    assert.equal(await list("notes/**/*.md"), "notes/a.md\nnotes/sub/b.md");
    assert.equal(await list("notes/a.md/*.md"), "(no matching files)", "a file is not a directory prefix");
    assert.equal(await list("missing/*.md"), "(no matching files)");
    assert.equal(await list("../*.md"), "(no matching files)", "a pattern cannot leave the workspace");
  } finally {
    ws.cleanup();
  }
});

test("walkWorkspaceFiles lists files in name order, skips dependency and build directories and flags a cut", async () => {
  const ws = createWorkspace();
  ws.write("node_modules/pkg/index.ts", "export {};\n");
  ws.write("dist/bundle.js", "export {};\n");
  ws.write(".git/config", "[core]\n");
  try {
    const everything = Object.keys(SAMPLE_FILES).sort();
    assert.deepEqual(await walkWorkspaceFiles(ws.dir, ws.dir, 100), { files: everything, truncated: false });
    assert.deepEqual(await walkWorkspaceFiles(ws.dir, ws.dir, everything.length), { files: everything, truncated: false });
    assert.deepEqual(await walkWorkspaceFiles(ws.dir, ws.dir, 3), { files: everything.slice(0, 3), truncated: true });
    assert.deepEqual(await walkWorkspaceFiles(ws.dir, path.join(ws.dir, "src"), 100), {
      files: ["src/deep/nested.ts", "src/tracked.ts", "src/untracked.ts"],
      truncated: false
    });

    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await walkWorkspaceFiles(ws.dir, ws.dir, 100, controller.signal), { files: [], truncated: false });
  } finally {
    ws.cleanup();
  }
});

test("the search tools reject unusable queries and stop when the turn is aborted", async () => {
  const ws = createWorkspace();
  try {
    const grep = findTool(ws.dir, "babel_fs_grep");
    const glob = findTool(ws.dir, "babel_fs_glob");

    assert.deepEqual(await grep.execute({}), { ok: false, output: "Missing query argument." });
    const multiline = await grep.execute({ query: "first\nsecond" });
    assert.equal(multiline.ok, false);
    assert.match(multiline.output, /^The query contains a line break or NUL character\./);

    const badPattern = await grep.execute({ query: "(", regex: true });
    assert.equal(badPattern.ok, false);
    assert.match(badPattern.output, /Invalid regular expression/);

    assert.deepEqual(await grep.execute({ query: "needle", path: "missing-directory" }), {
      ok: false,
      output: "Not found: missing-directory"
    });
    await assert.rejects(() => grep.execute({ query: "needle", path: "../outside" }), /outside workspace/i);

    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await grep.execute({ query: "needle" }, { signal: controller.signal }), {
      ok: false,
      output: "[search aborted]"
    });
    assert.deepEqual(await glob.execute({ pattern: "**/*.ts" }, { signal: controller.signal }), {
      ok: false,
      output: "[search aborted]"
    });
  } finally {
    ws.cleanup();
  }
});
