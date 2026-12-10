import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentToolResult } from "./types.js";

/**
 * File search behind `babel_fs_grep` and `babel_fs_glob`.
 *
 * Inside a git work tree the searches are delegated to `git grep` and `git ls-files`, which cover
 * tracked and untracked files and leave out everything excluded by .gitignore. Outside a work
 * tree, when git is missing, or when the requested location is itself ignored, a bounded directory
 * walk is used instead. Both paths are asynchronous and stop when the turn is aborted, and every
 * limit that cuts a result short is stated in the output.
 */

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", "release"]);

export const GREP_WALK_FILE_LIMIT = 2_000;
export const GLOB_WALK_FILE_LIMIT = 4_000;
export const GREP_MAX_LIMIT = 150;
export const GLOB_MAX_LIMIT = 200;

const GREP_WALK_MAX_FILE_BYTES = 512_000;
const GREP_LINE_PREVIEW_CHARS = 200;
const GREP_RECORD_MAX_BYTES = 16_384;
const PATH_RECORD_MAX_BYTES = 8_192;
const GLOB_MATCH_MEMORY_LIMIT = 50_000;
const GIT_TIMEOUT_MS = 30_000;
const GIT_KILL_GRACE_MS = 2_000;
const GIT_STDERR_MAX_CHARS = 2_000;

const GIT_GLOBAL_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "grep.fallbackToNoIndex=false",
  "--no-optional-locks",
  "--no-pager"
];

const ABORTED_RESULT: AgentToolResult = { ok: false, output: "[search aborted]" };

/** Overrides that let tests exercise the fallback paths and the scan limits. */
export interface SearchOverrides {
  /** Executable used for git; a name that does not resolve simulates a host without git. */
  gitCommand?: string;
  /** Replaces the number of files the directory walk may visit. */
  walkFileLimit?: number;
}

export interface GrepRequest extends SearchOverrides {
  /** Absolute workspace root; reported paths are relative to it. */
  root: string;
  /** Absolute path of the file or directory to search, already confined to the workspace. */
  target: string;
  /** The path as the caller wrote it, used in messages. */
  displayPath: string;
  query: string;
  regex: boolean;
  limit: number;
  signal?: AbortSignal;
}

export interface GlobRequest extends SearchOverrides {
  root: string;
  pattern: string;
  limit: number;
  signal?: AbortSignal;
}

type GitRunStatus = "completed" | "stopped" | "timeout" | "aborted" | "failed";

interface GitRun {
  status: GitRunStatus;
  exitCode: number | null;
  stderr: string;
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function toWorkspacePath(root: string, absolutePath: string): string {
  return path.relative(root, absolutePath).replace(/\\/g, "/");
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0]?.slice(0, 200) ?? "";
}

/**
 * Runs git without a shell. `onStdout` may return false to stop the process once enough output has
 * been read. The promise never rejects: every way a run can end is reported through `status`.
 */
function runGit(
  command: string,
  cwd: string,
  args: readonly string[],
  options: { signal?: AbortSignal; onStdout?: (chunk: Buffer) => boolean; literalPathspecs?: boolean }
): Promise<GitRun> {
  return new Promise<GitRun>((resolve) => {
    if (options.signal?.aborted) {
      resolve({ status: "aborted", exitCode: null, stderr: "" });
      return;
    }

    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
    // Keeps a file name such as "a[1].txt" from being read as a pathspec pattern.
    if (options.literalPathspecs) env.GIT_LITERAL_PATHSPECS = "1";

    let child: ChildProcess;
    try {
      child = spawn(command, [...GIT_GLOBAL_ARGS, ...args], {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err) {
      resolve({ status: "failed", exitCode: null, stderr: err instanceof Error ? err.message : String(err) });
      return;
    }

    let stderr = "";
    let settled = false;
    let halted: "stopped" | "timeout" | "aborted" | null = null;
    let graceTimer: NodeJS.Timeout | null = null;

    const finish = (run: GitRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(run);
    };

    const halt = (reason: "stopped" | "timeout" | "aborted"): void => {
      if (settled || halted) return;
      halted = reason;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      // Settle even if the process ignores termination, so a search can never hang the turn.
      graceTimer = setTimeout(() => finish({ status: reason, exitCode: null, stderr }), GIT_KILL_GRACE_MS);
    };

    const onAbort = (): void => halt("aborted");
    const timeoutTimer = setTimeout(() => halt("timeout"), GIT_TIMEOUT_MS);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || halted) return;
      if (options.onStdout && options.onStdout(chunk) === false) halt("stopped");
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < GIT_STDERR_MAX_CHARS) stderr = (stderr + chunk).slice(0, GIT_STDERR_MAX_CHARS);
    });
    child.on("error", (err) => finish({ status: "failed", exitCode: null, stderr: err.message }));
    child.on("close", (code) => finish({ status: halted ?? "completed", exitCode: code, stderr }));
  });
}

/**
 * Splits a byte stream into delimiter-terminated records while holding at most `maxBytes` of any
 * single record, so one enormous line cannot exhaust memory.
 */
class RecordSplitter {
  private parts: Buffer[] = [];
  private size = 0;
  private overflowed = false;

  constructor(
    private readonly delimiter: number,
    private readonly maxBytes: number,
    private readonly onRecord: (record: Buffer, truncated: boolean) => boolean
  ) {}

  /** Returns false once the consumer has asked for no more records. */
  push(chunk: Buffer): boolean {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(this.delimiter, start);
      this.append(chunk.subarray(start, end < 0 ? chunk.length : end));
      if (end < 0) break;
      if (!this.emit()) return false;
      start = end + 1;
    }
    return true;
  }

  finish(): void {
    if (this.size > 0) this.emit();
  }

  private append(piece: Buffer): void {
    const room = this.maxBytes - this.size;
    const kept = piece.length <= room ? piece : piece.subarray(0, Math.max(0, room));
    if (kept.length > 0) {
      this.parts.push(kept);
      this.size += kept.length;
    }
    if (kept.length < piece.length) this.overflowed = true;
  }

  private emit(): boolean {
    const record = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.size);
    const truncated = this.overflowed;
    this.parts = [];
    this.size = 0;
    this.overflowed = false;
    return this.onRecord(record, truncated);
  }
}

async function isInsideGitWorkTree(command: string, cwd: string, signal?: AbortSignal): Promise<boolean> {
  let stdout = "";
  const run = await runGit(command, cwd, ["rev-parse", "--is-inside-work-tree"], {
    signal,
    onStdout: (chunk) => {
      stdout += chunk.toString("utf8");
      return true;
    }
  });
  return run.status === "completed" && run.exitCode === 0 && stdout.trim() === "true";
}

/** True when git reports `pathspec`, resolved from `cwd`, as excluded by its ignore rules. */
async function isIgnoredByGit(command: string, cwd: string, pathspec: string, signal?: AbortSignal): Promise<boolean> {
  const run = await runGit(command, cwd, ["check-ignore", "-q", "--", pathspec], { signal });
  return run.status === "completed" && run.exitCode === 0;
}

/**
 * Explains a git failure when it happened inside a work tree. Outside one, or on a host without
 * git, falling back to the directory walk is the expected behaviour and needs no remark.
 */
async function describeGitFailure(
  tool: string,
  command: string,
  cwd: string,
  run: GitRun,
  signal?: AbortSignal
): Promise<string | null> {
  if (run.status === "failed") return null;
  if (!(await isInsideGitWorkTree(command, cwd, signal))) return null;
  const detail = firstLine(run.stderr) || `exit code ${run.exitCode ?? "unknown"}`;
  return `[${tool}: git could not run this search (${detail}); the directory walk was used instead and does not apply .gitignore.]`;
}

interface WalkResult {
  files: string[];
  /** True when the walk stopped because more than `limit` files exist under the start directory. */
  truncated: boolean;
}

/**
 * Lists regular files under `startDir` as workspace-relative paths, visiting directory entries in
 * name order. Dependency, build-output and VCS directories are never entered.
 */
export async function walkWorkspaceFiles(
  root: string,
  startDir: string,
  limit: number,
  signal?: AbortSignal
): Promise<WalkResult> {
  const files: string[] = [];
  let truncated = false;

  const visit = async (dir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => comparePaths(left.name, right.name));
    for (const entry of entries) {
      if (truncated || signal?.aborted) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile()) {
        if (files.length >= limit) {
          truncated = true;
          return;
        }
        files.push(toWorkspacePath(root, full));
      }
    }
  };

  await visit(startDir);
  return { files, truncated };
}

function formatGrepHit(file: string, line: number | string, text: string): string {
  return `${file}:${line}: ${text.trim().slice(0, GREP_LINE_PREVIEW_CHARS)}`;
}

interface GrepFindings {
  hits: string[];
  /** True when at least one more matching line exists beyond `hits`. */
  moreMatches: boolean;
  notices: string[];
}

function renderGrep(findings: GrepFindings, limit: number): AgentToolResult {
  const notices = [...findings.notices];
  if (findings.moreMatches) {
    notices.unshift(
      `[babel_fs_grep truncated: showing the first ${limit} matching lines; more matches exist. Narrow the query or path, or raise limit (max ${GREP_MAX_LIMIT}).]`
    );
  }
  const body = findings.hits.join("\n") || "(no matches)";
  return { ok: true, output: notices.length > 0 ? `${body}\n${notices.join("\n")}` : body };
}

type GitSearchOutcome<T> =
  | { kind: "found"; findings: T }
  | { kind: "aborted" }
  | { kind: "unavailable"; notice: string | null };

async function grepWithGit(
  request: GrepRequest,
  cwd: string,
  pathspec: string | null
): Promise<GitSearchOutcome<GrepFindings>> {
  const command = request.gitCommand ?? "git";
  const hits: string[] = [];
  let moreMatches = false;

  const splitter = new RecordSplitter(0x0a, GREP_RECORD_MAX_BYTES, (record) => {
    // Each record is `<path>\0<line number>\0<line text>`.
    const pathEnd = record.indexOf(0);
    const lineEnd = pathEnd > 0 ? record.indexOf(0, pathEnd + 1) : -1;
    if (lineEnd < 0) return true;
    const lineNumber = record.subarray(pathEnd + 1, lineEnd).toString("latin1");
    if (!/^\d+$/.test(lineNumber)) return true;
    if (hits.length >= request.limit) {
      moreMatches = true;
      return false;
    }
    const file = toWorkspacePath(request.root, path.resolve(cwd, record.subarray(0, pathEnd).toString("utf8")));
    hits.push(formatGrepHit(file, lineNumber, record.subarray(lineEnd + 1).toString("utf8")));
    return true;
  });

  const args = [
    "grep",
    "-nI",
    "--untracked",
    "-z",
    "-i",
    "--no-color",
    "--no-column",
    "--no-full-name",
    "--no-recurse-submodules",
    request.regex ? "-P" : "-F",
    "-e",
    request.query
  ];
  if (pathspec !== null) args.push("--", pathspec);

  const run = await runGit(command, cwd, args, {
    signal: request.signal,
    literalPathspecs: true,
    onStdout: (chunk) => splitter.push(chunk)
  });
  if (run.status === "aborted") return { kind: "aborted" };
  if (run.status === "completed") splitter.finish();

  // git grep exits 0 when lines matched and 1 when nothing matched; anything else is a failure.
  const succeeded = run.status === "completed" && (run.exitCode === 0 || run.exitCode === 1);
  if (run.status === "failed" || (run.status === "completed" && !succeeded)) {
    return {
      kind: "unavailable",
      notice: await describeGitFailure("babel_fs_grep", command, cwd, run, request.signal)
    };
  }

  if (hits.length === 0 && succeeded && (await isIgnoredByGit(command, cwd, pathspec ?? ".", request.signal))) {
    // The caller pointed at an ignored location on purpose; search it directly.
    return { kind: "unavailable", notice: null };
  }

  const notices: string[] = [];
  if (run.status === "timeout") {
    notices.push(
      `[babel_fs_grep truncated: git grep was stopped after ${GIT_TIMEOUT_MS / 1000}s, so the search is incomplete. Narrow the path.]`
    );
  }
  return { kind: "found", findings: { hits, moreMatches, notices } };
}

async function grepWithWalker(
  request: GrepRequest,
  targetIsFile: boolean,
  matcher: (line: string) => boolean
): Promise<GrepFindings | null> {
  const fileLimit = request.walkFileLimit ?? GREP_WALK_FILE_LIMIT;
  const walk: WalkResult = targetIsFile
    ? { files: [toWorkspacePath(request.root, request.target)], truncated: false }
    : await walkWorkspaceFiles(request.root, request.target, fileLimit, request.signal);

  const hits: string[] = [];
  let moreMatches = false;
  let oversizedFiles = 0;

  scan: for (const file of walk.files) {
    if (request.signal?.aborted) return null;
    const absolute = path.join(request.root, file);
    let content: Buffer;
    try {
      const stat = await fs.promises.stat(absolute);
      if (stat.size > GREP_WALK_MAX_FILE_BYTES) {
        oversizedFiles += 1;
        continue;
      }
      content = await fs.promises.readFile(absolute);
    } catch {
      continue;
    }
    if (content.includes(0)) continue;

    const lines = content.toString("utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (!matcher(lines[index])) continue;
      if (hits.length >= request.limit) {
        moreMatches = true;
        break scan;
      }
      hits.push(formatGrepHit(file, index + 1, lines[index]));
    }
  }
  if (request.signal?.aborted) return null;

  const notices: string[] = [];
  if (walk.truncated) {
    notices.push(
      `[babel_fs_grep truncated: only the first ${fileLimit} files under "${request.displayPath}" were scanned, so the search is incomplete. Narrow the path.]`
    );
  }
  if (oversizedFiles > 0) {
    notices.push(
      `[babel_fs_grep: ${oversizedFiles} file${oversizedFiles === 1 ? "" : "s"} larger than ${GREP_WALK_MAX_FILE_BYTES} bytes ${oversizedFiles === 1 ? "was" : "were"} not searched.]`
    );
  }
  return { hits, moreMatches, notices };
}

/** Searches file contents line by line, ignoring case. */
export async function grepWorkspace(request: GrepRequest): Promise<AgentToolResult> {
  if (/[\r\n\0]/.test(request.query)) {
    return {
      ok: false,
      output:
        "The query contains a line break or NUL character. babel_fs_grep matches one line at a time; search for a single-line fragment instead."
    };
  }

  let matcher: (line: string) => boolean;
  if (request.regex) {
    let expression: RegExp;
    try {
      expression = new RegExp(request.query, "i");
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
    matcher = (line) => expression.test(line);
  } else {
    const needle = request.query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(needle);
  }

  let targetIsFile: boolean;
  try {
    targetIsFile = (await fs.promises.stat(request.target)).isFile();
  } catch {
    return { ok: false, output: `Not found: ${request.displayPath}` };
  }

  const cwd = targetIsFile ? path.dirname(request.target) : request.target;
  const viaGit = await grepWithGit(request, cwd, targetIsFile ? path.basename(request.target) : null);
  if (viaGit.kind === "aborted") return ABORTED_RESULT;
  if (viaGit.kind === "found") return renderGrep(viaGit.findings, request.limit);

  const viaWalk = await grepWithWalker(request, targetIsFile, matcher);
  if (!viaWalk) return ABORTED_RESULT;
  if (viaGit.notice) viaWalk.notices.push(viaGit.notice);
  return renderGrep(viaWalk, request.limit);
}

// Translates a glob into a case-insensitive expression over workspace-relative paths. A double
// star followed by a slash spans any number of whole directories, a bare double star spans any
// characters, and a single star or question mark stays within one path segment. The pattern is
// translated in one pass so that no rule can rewrite a fragment emitted by another.
function globToRegex(pattern: string): RegExp {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") {
      const spansDirectories = pattern[index + 2] === "/";
      source += spansDirectories ? "(?:.+/)?" : ".*";
      index += spansDirectories ? 3 : 2;
    } else if (char === "*") {
      source += "[^/]*";
      index += 1;
    } else if (char === "?") {
      source += "[^/]";
      index += 1;
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      index += 1;
    }
  }
  return new RegExp(`^${source}$`, "i");
}

/**
 * Returns the leading directory segments of `pattern` that contain no wildcard (`src/lib` when
 * the next segment is the first one with a wildcard), or an empty string when there are none.
 */
function literalGlobPrefix(pattern: string): string {
  const segments = pattern.split("/");
  const literal: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    if (!segment || segment === "." || segment === ".." || /[*?]/.test(segment)) break;
    literal.push(segment);
  }
  return literal.join("/");
}

/**
 * Resolves the literal directory prefix of a glob one segment at a time, comparing names the way
 * the glob does (ignoring case), and reports the directory as it is spelled on disk. Returns null
 * when a segment matches no directory or more than one name; the whole workspace then has to be
 * listed for the result to stay complete.
 */
async function resolveWorkspaceDirectory(
  root: string,
  relative: string
): Promise<{ dir: string; relative: string } | null> {
  let dir = root;
  const spelled: string[] = [];
  for (const segment of relative.split("/")) {
    const matcher = globToRegex(segment);
    try {
      const names = (await fs.promises.readdir(dir)).filter((name) => matcher.test(name));
      if (names.length !== 1) return null;
      const next = path.join(dir, names[0]);
      if (!(await fs.promises.stat(next)).isDirectory()) return null;
      dir = next;
      spelled.push(names[0]);
    } catch {
      return null;
    }
  }
  return { dir, relative: spelled.join("/") };
}

interface GlobFindings {
  /** Matching workspace-relative paths, sorted. */
  matches: string[];
  /** True when more files matched than `matches` can hold. */
  overflowed: boolean;
  notices: string[];
}

async function globWithGit(
  request: GlobRequest,
  startDir: string,
  prefix: string,
  matcher: RegExp
): Promise<GitSearchOutcome<GlobFindings>> {
  const command = request.gitCommand ?? "git";
  const matches = new Set<string>();
  let overflowed = false;

  const splitter = new RecordSplitter(0x00, PATH_RECORD_MAX_BYTES, (record, truncated) => {
    if (truncated || record.length === 0) return true;
    const listed = record.toString("utf8");
    const file = prefix ? `${prefix}/${listed}` : listed;
    if (!matcher.test(file)) return true;
    if (matches.size >= GLOB_MATCH_MEMORY_LIMIT) {
      overflowed = true;
      return true;
    }
    matches.add(file);
    return true;
  });

  const run = await runGit(command, startDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    signal: request.signal,
    onStdout: (chunk) => splitter.push(chunk)
  });
  if (run.status === "aborted") return { kind: "aborted" };
  if (run.status === "completed") splitter.finish();

  if (run.status === "failed" || (run.status === "completed" && run.exitCode !== 0)) {
    return {
      kind: "unavailable",
      notice: await describeGitFailure("babel_fs_glob", command, startDir, run, request.signal)
    };
  }

  if (matches.size === 0 && run.status === "completed" && (await isIgnoredByGit(command, startDir, ".", request.signal))) {
    // The pattern points into an ignored directory on purpose; list it directly.
    return { kind: "unavailable", notice: null };
  }

  const notices: string[] = [];
  if (run.status === "timeout") {
    notices.push(
      `[babel_fs_glob truncated: git ls-files was stopped after ${GIT_TIMEOUT_MS / 1000}s, so the listing is incomplete. Narrow the pattern to a subdirectory.]`
    );
  }
  return { kind: "found", findings: { matches: [...matches].sort(comparePaths), overflowed, notices } };
}

/**
 * Keeps the first `limit` candidates that are regular files on disk. git also lists tracked files
 * that were deleted from the work tree and submodule directories, neither of which can be read.
 */
async function selectExistingFiles(
  root: string,
  candidates: readonly string[],
  limit: number,
  signal?: AbortSignal
): Promise<{ shown: string[]; rejected: number }> {
  const shown: string[] = [];
  let rejected = 0;
  for (const candidate of candidates) {
    if (shown.length >= limit || signal?.aborted) break;
    try {
      if ((await fs.promises.stat(path.join(root, candidate))).isFile()) {
        shown.push(candidate);
        continue;
      }
    } catch {
      /* missing from the work tree */
    }
    rejected += 1;
  }
  return { shown, rejected };
}

function renderGlob(shown: string[], totalMatches: number, overflowed: boolean, notices: string[]): AgentToolResult {
  const all = [...notices];
  if (overflowed || totalMatches > shown.length) {
    const total = overflowed ? `more than ${GLOB_MATCH_MEMORY_LIMIT}` : String(totalMatches);
    all.unshift(
      `[babel_fs_glob truncated: showing the first ${shown.length} of ${total} matching files. Narrow the pattern, or raise limit (max ${GLOB_MAX_LIMIT}).]`
    );
  }
  const body = shown.join("\n") || "(no matching files)";
  return { ok: true, output: all.length > 0 ? `${body}\n${all.join("\n")}` : body };
}

/** Lists workspace files whose relative path matches a glob pattern, ignoring case. */
export async function globWorkspace(request: GlobRequest): Promise<AgentToolResult> {
  const pattern = request.pattern.replace(/\\/g, "/");
  const matcher = globToRegex(pattern);

  // Start as deep as the literal part of the pattern allows, so less of the tree has to be listed.
  let prefix = literalGlobPrefix(pattern);
  let startDir = request.root;
  if (prefix) {
    const resolved = await resolveWorkspaceDirectory(request.root, prefix);
    startDir = resolved?.dir ?? request.root;
    prefix = resolved?.relative ?? "";
  }

  const viaGit = await globWithGit(request, startDir, prefix, matcher);
  if (viaGit.kind === "aborted") return ABORTED_RESULT;
  if (viaGit.kind === "found") {
    const { matches, overflowed, notices } = viaGit.findings;
    const selected = await selectExistingFiles(request.root, matches, request.limit, request.signal);
    if (request.signal?.aborted) return ABORTED_RESULT;
    return renderGlob(selected.shown, matches.length - selected.rejected, overflowed, notices);
  }

  const fileLimit = request.walkFileLimit ?? GLOB_WALK_FILE_LIMIT;
  const walk = await walkWorkspaceFiles(request.root, startDir, fileLimit, request.signal);
  if (request.signal?.aborted) return ABORTED_RESULT;

  const matches = walk.files.filter((file) => matcher.test(file)).sort(comparePaths);
  const notices: string[] = [];
  if (walk.truncated) {
    notices.push(
      `[babel_fs_glob truncated: only the first ${fileLimit} files under "${prefix || "."}" were scanned, so further matches may exist. Narrow the pattern to a subdirectory.]`
    );
  }
  if (viaGit.notice) notices.push(viaGit.notice);
  return renderGlob(matches.slice(0, request.limit), matches.length, false, notices);
}
