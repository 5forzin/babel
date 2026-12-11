import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { killProcessTree } from "./cli-adapters.js";
import { applyLiteralEdit, buildEditDiff, renderUnifiedDiff } from "./text-edit.js";
import type { AgentToolResult, AgentToolSpec } from "./types.js";
import { GLOB_MAX_LIMIT, GREP_MAX_LIMIT, globWorkspace, grepWorkspace } from "./workspace-search.js";

function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isInsideDir(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveToolPath(workspaceDir: string, inputPath: string, allowOutsideWorkspace: boolean): string {
  const root = path.resolve(workspaceDir);
  const expanded = allowOutsideWorkspace ? expandHomePath(inputPath) : inputPath;
  const candidate = path.resolve(root, expanded);
  if (!allowOutsideWorkspace && !isInsideDir(root, candidate)) {
    throw new Error(`Path "${inputPath}" is outside workspace "${root}".`);
  }
  return candidate;
}

function readSearchLimit(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value))) : fallback;
}

const EDIT_OUTPUT_DIFF_MAX_LINES = 120;
const EDIT_OUTPUT_DIFF_MAX_LINE_CHARS = 400;
const EDIT_PREVIEW_DIFF_MAX_LINES = 2000;
const EDIT_PREVIEW_DIFF_MAX_LINE_CHARS = 2000;

const SHELL_DEFAULT_TIMEOUT_MS = 60_000;
const SHELL_MAX_TIMEOUT_MS = 180_000;
const SHELL_OUTPUT_HEAD_CHARS = 6_000;
const SHELL_OUTPUT_TAIL_CHARS = 10_000;
const SHELL_KILL_GRACE_MS = 3_000;

function splitFileLines(raw: string): string[] {
  if (raw.length === 0) return [];
  const lines = raw.split(/\r?\n/);
  if (raw.endsWith("\n")) lines.pop();
  return lines;
}

function readTruncationNotice(detail: string): string {
  return `\n[babel_fs_read truncated: ${detail} Do not edit or rewrite this file from a partial view.]`;
}

/**
 * Bounded capture that keeps the first and the last part of a stream, because build and test
 * failures are reported at the end of the output while the invocation context sits at the start.
 */
class HeadTailCapture {
  private head = "";
  private tail = "";
  private total = 0;

  constructor(
    private readonly headChars: number,
    private readonly tailChars: number
  ) {}

  push(chunk: string): void {
    this.total += chunk.length;
    let rest = chunk;
    if (this.head.length < this.headChars) {
      const room = this.headChars - this.head.length;
      this.head += rest.slice(0, room);
      rest = rest.slice(room);
    }
    if (rest.length > 0) {
      this.tail = (this.tail + rest).slice(-this.tailChars);
    }
  }

  render(): string {
    const omitted = this.total - this.head.length - this.tail.length;
    if (omitted <= 0) return (this.head + this.tail).trim();
    return `${this.head.trimStart()}\n[... ${omitted} chars omitted ...]\n${this.tail.trimEnd()}`;
  }
}

function joinOutput(output: string, status: string): string {
  return output ? `${output}\n${status}` : status;
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<AgentToolResult> {
  return new Promise<AgentToolResult>((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, output: "[command not started: the turn was already aborted]" });
      return;
    }

    const isWindows = process.platform === "win32";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        isWindows ? "powershell.exe" : "/bin/sh",
        isWindows ? ["-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command],
        {
          cwd,
          shell: false,
          windowsHide: true,
          // A dedicated process group lets killProcessTree signal every descendant on POSIX.
          detached: !isWindows,
          stdio: ["ignore", "pipe", "pipe"]
        }
      );
    } catch (err) {
      resolve({ ok: false, output: `Failed to start shell: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }

    const capture = new HeadTailCapture(SHELL_OUTPUT_HEAD_CHARS, SHELL_OUTPUT_TAIL_CHARS);
    let settled = false;
    let stopReason: "timeout" | "abort" | null = null;
    let forceTimer: NodeJS.Timeout | null = null;

    const stopStatus = (): string =>
      stopReason === "timeout"
        ? `[command timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated]`
        : "[command aborted; process tree terminated]";

    const finish = (result: AgentToolResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const stop = (reason: "timeout" | "abort"): void => {
      if (settled || stopReason) return;
      stopReason = reason;
      killProcessTree(child);
      // If the tree ignores termination or a descendant keeps the pipes open, escalate and
      // settle anyway so the turn is never blocked on an unkillable command.
      forceTimer = setTimeout(() => {
        if (!isWindows && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
          }
        }
        finish({ ok: false, output: joinOutput(capture.render(), stopStatus()) });
      }, SHELL_KILL_GRACE_MS);
    };

    const onAbort = (): void => stop("abort");
    const timeoutTimer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => capture.push(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => capture.push(chunk));

    child.on("error", (err) => {
      finish({ ok: false, output: `Failed to start shell: ${err.message}` });
    });

    child.on("close", (code, closeSignal) => {
      const output = capture.render();
      if (stopReason) {
        finish({ ok: false, output: joinOutput(output, stopStatus()) });
        return;
      }
      if (code === 0) {
        finish({ ok: true, output: output || "(exit 0, no output)" });
        return;
      }
      const status = code !== null ? `[exit code ${code}]` : `[terminated by signal ${closeSignal ?? "unknown"}]`;
      finish({ ok: false, output: joinOutput(output, status) });
    });
  });
}

export function createWorkspaceTools(
  workspaceDir: string,
  options?: { allowWrite?: boolean; allowExec?: boolean; allowOutsideWorkspace?: boolean }
): AgentToolSpec[] {
  const root = path.resolve(workspaceDir);
  const allowOutside = options?.allowOutsideWorkspace === true;
  const pathScopeHint = allowOutside
    ? "Relative path inside workspace, or any absolute / ~ path on this machine (e.g. ~/Desktop)."
    : "Relative path inside workspace";

  const tools: AgentToolSpec[] = [
    {
      name: "babel_fs_list",
      description: allowOutside
        ? "List files and directories inside the active workspace or any directory on this machine (supports absolute and ~ paths)."
        : "List files and directories inside the active workspace.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: `${pathScopeHint} (defaults to '.')` }
        }
      },
      async execute(args) {
        const sub = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
        const target = resolveToolPath(root, sub, allowOutside);
        if (!fs.existsSync(target)) return { ok: false, output: `Not found: ${sub}` };
        const entries = fs
          .readdirSync(target, { withFileTypes: true })
          .filter((e) => e.name !== "node_modules" && e.name !== ".git")
          .slice(0, 150)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return { ok: true, output: entries.join("\n") || "(empty directory)" };
      }
    },
    {
      name: "babel_fs_glob",
      description: allowOutside
        ? "Find files matching a glob pattern (e.g. 'src/**/*.ts' or '*.txt') inside the workspace or a specified directory on this machine, ignoring case. Inside a git repository the listing covers tracked and untracked files and leaves out files excluded by .gitignore, unless the pattern starts with an ignored directory."
        : "Find files matching a glob pattern (e.g. 'src/**/*.ts' or '*.json') inside the workspace, ignoring case. Inside a git repository the listing covers tracked and untracked files and leaves out files excluded by .gitignore, unless the pattern starts with an ignored directory. Results are sorted, and a listing cut short by a limit ends with an explicit truncation notice.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern relative to the target directory" },
          path: { type: "string", description: `Optional base directory (${pathScopeHint})` },
          limit: { type: "number", description: `Max matching files (default 80, max ${GLOB_MAX_LIMIT})` }
        },
        required: ["pattern"]
      },
      async execute(args, ctx) {
        const pattern = typeof args.pattern === "string" && args.pattern.trim() ? args.pattern.trim() : "**/*";
        const baseSub = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
        const searchRoot = resolveToolPath(root, baseSub, allowOutside);
        return globWorkspace({
          root: searchRoot,
          pattern,
          limit: readSearchLimit(args.limit, 80, GLOB_MAX_LIMIT),
          signal: ctx?.signal
        });
      }
    },
    {
      name: "babel_fs_grep",
      description: allowOutside
        ? "Search for a text or regex pattern across files in the active workspace or any path on this machine, one line at a time and ignoring case."
        : "Search for a text or regex pattern across files in the active workspace, one line at a time and ignoring case. Inside a git repository the search covers tracked and untracked files and skips files excluded by .gitignore, unless path points at an ignored file or directory. A search cut short by a limit ends with an explicit truncation notice.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal substring or regex pattern to search for" },
          path: { type: "string", description: `Optional subdirectory or file to scope search (${pathScopeHint})` },
          regex: { type: "boolean", description: "Treat query as regular expression (default false)" },
          limit: { type: "number", description: `Max matching lines (default 60, max ${GREP_MAX_LIMIT})` }
        },
        required: ["query"]
      },
      async execute(args, ctx) {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query) return { ok: false, output: "Missing query argument." };
        const sub = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
        const target = resolveToolPath(root, sub, allowOutside);
        const searchRoot = isInsideDir(root, target)
          ? root
          : fs.existsSync(target) && fs.statSync(target).isFile()
            ? path.dirname(target)
            : target;
        return grepWorkspace({
          root: searchRoot,
          target,
          displayPath: sub,
          query,
          regex: args.regex === true,
          limit: readSearchLimit(args.limit, 60, GREP_MAX_LIMIT),
          signal: ctx?.signal
        });
      }
    },
    {
      name: "babel_fs_read",
      description: allowOutside
        ? "Read a UTF-8 file inside the active workspace or anywhere on this machine (supports absolute and ~ paths), optionally sliced by line range."
        : "Read a UTF-8 file inside the active workspace, optionally sliced by line range. Output that exceeds maxChars ends with an explicit truncation notice stating the file's total size.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: pathScopeHint },
          startLine: { type: "number", description: "Optional 1-based start line" },
          endLine: { type: "number", description: "Optional 1-based inclusive end line" },
          maxChars: { type: "number", description: "Optional max characters to read (default 24000, max 64000)" }
        },
        required: ["path"]
      },
      async execute(args) {
        const rel = typeof args.path === "string" ? args.path.trim() : "";
        if (!rel) return { ok: false, output: "Missing path argument." };
        const target = resolveToolPath(root, rel, allowOutside);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          return { ok: false, output: `File not found: ${rel}` };
        }
        const limit = typeof args.maxChars === "number" ? Math.min(64000, Math.max(256, args.maxChars)) : 24000;
        const raw = fs.readFileSync(target, "utf8");
        const lines = splitFileLines(raw);
        const totals = `${lines.length} lines, ${raw.length} chars`;

        if (typeof args.startLine === "number" || typeof args.endLine === "number") {
          const start = Math.max(1, Math.floor(typeof args.startLine === "number" ? args.startLine : 1));
          const requestedEnd = Math.floor(typeof args.endLine === "number" ? args.endLine : lines.length);
          const end = Math.min(lines.length, requestedEnd);
          if (start > end) {
            return { ok: true, output: `(no lines in range ${start}-${requestedEnd}; file has ${totals})` };
          }

          const shown: string[] = [];
          let used = 0;
          let lastShown = start - 1;
          for (let lineNo = start; lineNo <= end; lineNo += 1) {
            const entry = `${lineNo}: ${lines[lineNo - 1]}`;
            const cost = entry.length + (shown.length > 0 ? 1 : 0);
            if (used + cost > limit) break;
            shown.push(entry);
            used += cost;
            lastShown = lineNo;
          }
          if (lastShown === end) return { ok: true, output: shown.join("\n") };

          if (shown.length === 0) {
            const entry = `${start}: ${lines[start - 1]}`;
            return {
              ok: true,
              output:
                entry.slice(0, limit) +
                readTruncationNotice(
                  `line ${start} is cut after ${limit} of ${entry.length} chars and exceeds maxChars; lines ${start}-${end} were requested (file has ${totals}).`
                )
            };
          }
          return {
            ok: true,
            output:
              shown.join("\n") +
              readTruncationNotice(
                `showing lines ${start}-${lastShown} of requested ${start}-${end} (file has ${totals}). Continue with startLine=${lastShown + 1}.`
              )
          };
        }

        if (raw.length <= limit) return { ok: true, output: raw };

        const lastBreak = raw.lastIndexOf("\n", limit - 1);
        if (lastBreak < 0) {
          return {
            ok: true,
            output:
              raw.slice(0, limit) +
              readTruncationNotice(
                `showing the first ${limit} of ${raw.length} chars; line 1 is cut mid-line and exceeds maxChars (file has ${totals}).`
              )
          };
        }
        const visible = raw.slice(0, lastBreak + 1);
        const shownLines = splitFileLines(visible).length;
        return {
          ok: true,
          output:
            visible.replace(/\r?\n$/, "") +
            readTruncationNotice(
              `showing lines 1-${shownLines} of ${lines.length} (${visible.length} of ${raw.length} chars). Continue with startLine=${shownLines + 1}.`
            )
        };
      }
    }
  ];

  if (options?.allowWrite) {
    tools.push(
      {
        name: "babel_fs_edit",
        description: allowOutside
          ? "Replace an exact target snippet inside an existing file in the workspace or anywhere on this machine (supports absolute and ~ paths). The target is matched as literal text and must occur exactly once unless replaceAll is true; CRLF/LF differences are ignored and line endings are preserved."
          : "Replace an exact target snippet inside an existing workspace file. The target is matched as literal text and must occur exactly once unless replaceAll is true; CRLF/LF differences are ignored and the file's line endings are preserved. Returns a contextual diff of the change.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: pathScopeHint },
            target: { type: "string", description: "Exact existing text to replace" },
            replacement: { type: "string", description: "Replacement text" },
            replaceAll: {
              type: "boolean",
              description: "Replace every occurrence of target (default false: the target must match exactly once)"
            }
          },
          required: ["path", "target", "replacement"]
        },
        async execute(args) {
          const rel = typeof args.path === "string" ? args.path.trim() : "";
          const targetText = typeof args.target === "string" ? args.target : "";
          const replacement = typeof args.replacement === "string" ? args.replacement : "";
          if (!rel || !targetText) return { ok: false, output: "Both path and target are required." };
          const abs = resolveToolPath(root, rel, allowOutside);
          if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
            return { ok: false, output: `File not found: ${rel}` };
          }
          const current = fs.readFileSync(abs, "utf8");
          const outcome = applyLiteralEdit(current, targetText, replacement, { replaceAll: args.replaceAll === true });
          if (!outcome.ok) {
            if (outcome.reason === "not_found") {
              return {
                ok: false,
                output: `Target snippet not found in ${rel}. The target must match the file text exactly, including indentation and whitespace (CRLF/LF differences are ignored). Re-read the file and retry.`
              };
            }
            const count = `${outcome.occurrences}${outcome.occurrencesCapped ? "+" : ""}`;
            const more = outcome.occurrences > outcome.lines.length ? ", ..." : "";
            return {
              ok: false,
              output: `Target snippet matches ${count} locations in ${rel} (lines ${outcome.lines.join(", ")}${more}). Nothing was changed. Add surrounding context to make the target unique, or pass replaceAll: true to replace every occurrence.`
            };
          }
          if (outcome.updated === current) {
            return { ok: true, output: `No changes written to ${rel}: the replacement is identical to the matched text.` };
          }

          fs.writeFileSync(abs, outcome.updated, "utf8");

          const diff = buildEditDiff(current, outcome.updated, outcome.sites);
          const filePath = rel.replace(/\\/g, "/");
          const replacements = `${outcome.sites.length} replacement${outcome.sites.length === 1 ? "" : "s"}`;
          const eolNote = outcome.lineEnding === "\r\n" ? " (CRLF line endings preserved)" : "";
          const summary = `Patched ${filePath}: ${replacements}, +${diff.additions} -${diff.deletions} lines${eolNote}`;
          return {
            ok: true,
            output: `${summary}\n${renderUnifiedDiff(diff, {
              maxLines: EDIT_OUTPUT_DIFF_MAX_LINES,
              maxLineChars: EDIT_OUTPUT_DIFF_MAX_LINE_CHARS
            })}`,
            diff: {
              filePath,
              additions: diff.additions,
              deletions: diff.deletions,
              unifiedDiff: renderUnifiedDiff(diff, {
                filePath,
                maxLines: EDIT_PREVIEW_DIFF_MAX_LINES,
                maxLineChars: EDIT_PREVIEW_DIFF_MAX_LINE_CHARS
              })
            }
          };
        }
      },
      {
        name: "babel_fs_write",
        description: allowOutside
          ? "Create or overwrite a UTF-8 file inside the workspace or anywhere on this machine (supports absolute and ~ paths)."
          : "Create or overwrite a UTF-8 file inside the active workspace.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: pathScopeHint },
            content: { type: "string", description: "Full file contents" }
          },
          required: ["path", "content"]
        },
        async execute(args) {
          const rel = typeof args.path === "string" ? args.path.trim() : "";
          const content = typeof args.content === "string" ? args.content : "";
          if (!rel) return { ok: false, output: "Missing path argument." };
          const target = resolveToolPath(root, rel, allowOutside);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, "utf8");
          return { ok: true, output: `Wrote ${content.length} chars to ${rel}` };
        }
      }
    );
  }

  if (options?.allowExec) {
    tools.push({
      name: "babel_shell_exec",
      description: allowOutside
        ? "Execute a shell command on this machine (defaults to workspaceDir, or pass cwd to run in another directory such as ~/Desktop). Runs through PowerShell (powershell.exe -NoProfile -NonInteractive -Command) on Windows hosts and /bin/sh -c on POSIX hosts."
        : "Execute a scoped shell command (e.g. tests, build, typecheck, git status) inside the active workspace. Runs through PowerShell (powershell.exe -NoProfile -NonInteractive -Command) on Windows hosts and /bin/sh -c on POSIX hosts. Long output keeps its head and tail with an explicit omission marker.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute" },
          cwd: { type: "string", description: `Optional working directory (${pathScopeHint})` },
          timeoutMs: { type: "number", description: "Optional timeout in ms (default 60000, max 180000)" }
        },
        required: ["command"]
      },
      async execute(args, ctx) {
        const command = typeof args.command === "string" ? args.command.trim() : "";
        if (!command) return { ok: false, output: "Missing command argument." };
        const cwdArg = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : ".";
        const execCwd = resolveToolPath(root, cwdArg, allowOutside);
        const timeout =
          typeof args.timeoutMs === "number"
            ? Math.min(SHELL_MAX_TIMEOUT_MS, Math.max(1000, args.timeoutMs))
            : SHELL_DEFAULT_TIMEOUT_MS;
        return runShellCommand(command, execCwd, timeout, ctx?.signal);
      }
    });
  }

  return tools;
}
