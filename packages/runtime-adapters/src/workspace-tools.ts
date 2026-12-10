import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { killProcessTree } from "./cli-adapters.js";
import { applyLiteralEdit, buildEditDiff, renderUnifiedDiff } from "./text-edit.js";
import type { AgentToolResult, AgentToolSpec } from "./types.js";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", "release"]);

function resolveInsideWorkspace(workspaceDir: string, relativePath: string): string {
  const root = path.resolve(workspaceDir);
  const candidate = path.resolve(root, relativePath);
  const rel = path.relative(root, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path "${relativePath}" is outside workspace "${root}".`);
  }
  return candidate;
}

function walkFiles(root: string, dir: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(root, full, out, limit);
    } else if (e.isFile()) {
      out.push(path.relative(root, full).replace(/\\/g, "/"));
    }
  }
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.+/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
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
  options?: { allowWrite?: boolean; allowExec?: boolean }
): AgentToolSpec[] {
  const root = path.resolve(workspaceDir);

  const tools: AgentToolSpec[] = [
    {
      name: "babel_fs_list",
      description: "List files and directories inside the active workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative subdirectory path (defaults to '.')" }
        }
      },
      async execute(args) {
        const sub = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
        const target = resolveInsideWorkspace(root, sub);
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
      description: "Find files matching a glob pattern (e.g. 'src/**/*.ts' or '*.json') inside the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern relative to workspace root" },
          limit: { type: "number", description: "Max matching files (default 80)" }
        },
        required: ["pattern"]
      },
      async execute(args) {
        const pattern = typeof args.pattern === "string" && args.pattern.trim() ? args.pattern.trim() : "**/*";
        const limit = typeof args.limit === "number" ? Math.min(200, Math.max(1, args.limit)) : 80;
        const all: string[] = [];
        walkFiles(root, root, all, 4000);
        const rx = globToRegex(pattern.replace(/\\/g, "/"));
        const matches = all.filter((f) => rx.test(f)).slice(0, limit);
        return { ok: true, output: matches.join("\n") || "(no matching files)" };
      }
    },
    {
      name: "babel_fs_grep",
      description: "Search for a text or regex pattern across files in the active workspace.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal substring or regex pattern to search for" },
          path: { type: "string", description: "Optional relative subdirectory or file to scope search" },
          regex: { type: "boolean", description: "Treat query as regular expression (default false)" },
          limit: { type: "number", description: "Max matching lines (default 60)" }
        },
        required: ["query"]
      },
      async execute(args) {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query) return { ok: false, output: "Missing query argument." };
        const sub = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
        const target = resolveInsideWorkspace(root, sub);
        if (!fs.existsSync(target)) return { ok: false, output: `Not found: ${sub}` };
        const limit = typeof args.limit === "number" ? Math.min(150, Math.max(1, args.limit)) : 60;

        let matcher: (line: string) => boolean;
        if (args.regex === true) {
          const rx = new RegExp(query, "i");
          matcher = (line) => rx.test(line);
        } else {
          const qLower = query.toLowerCase();
          matcher = (line) => line.toLowerCase().includes(qLower);
        }

        const files: string[] = [];
        if (fs.statSync(target).isFile()) {
          files.push(path.relative(root, target).replace(/\\/g, "/"));
        } else {
          walkFiles(root, target, files, 2000);
        }

        const hits: string[] = [];
        for (const rel of files) {
          if (hits.length >= limit) break;
          const abs = path.join(root, rel);
          try {
            const stat = fs.statSync(abs);
            if (stat.size > 512_000) continue;
            const buf = fs.readFileSync(abs);
            if (buf.includes(0)) continue; // skip binary files
            const lines = buf.toString("utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length; i += 1) {
              if (matcher(lines[i])) {
                hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
                if (hits.length >= limit) break;
              }
            }
          } catch {
            /* skip unreadable */
          }
        }
        return { ok: true, output: hits.join("\n") || "(no matches)" };
      }
    },
    {
      name: "babel_fs_read",
      description:
        "Read a UTF-8 file inside the active workspace, optionally sliced by line range. Output that exceeds maxChars ends with an explicit truncation notice stating the file's total size.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside workspace" },
          startLine: { type: "number", description: "Optional 1-based start line" },
          endLine: { type: "number", description: "Optional 1-based inclusive end line" },
          maxChars: { type: "number", description: "Optional max characters to read (default 24000, max 64000)" }
        },
        required: ["path"]
      },
      async execute(args) {
        const rel = typeof args.path === "string" ? args.path.trim() : "";
        if (!rel) return { ok: false, output: "Missing path argument." };
        const target = resolveInsideWorkspace(root, rel);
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
        description:
          "Replace an exact target snippet inside an existing workspace file. The target is matched as literal text and must occur exactly once unless replaceAll is true; CRLF/LF differences are ignored and the file's line endings are preserved. Returns a contextual diff of the change.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path inside workspace" },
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
          const abs = resolveInsideWorkspace(root, rel);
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
        description: "Create or overwrite a UTF-8 file inside the active workspace.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path inside workspace" },
            content: { type: "string", description: "Full file contents" }
          },
          required: ["path", "content"]
        },
        async execute(args) {
          const rel = typeof args.path === "string" ? args.path.trim() : "";
          const content = typeof args.content === "string" ? args.content : "";
          if (!rel) return { ok: false, output: "Missing path argument." };
          const target = resolveInsideWorkspace(root, rel);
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
      description:
        "Execute a scoped shell command (e.g. tests, build, typecheck, git status) inside the active workspace. Runs through PowerShell (powershell.exe -NoProfile -NonInteractive -Command) on Windows hosts and /bin/sh -c on POSIX hosts. Long output keeps its head and tail with an explicit omission marker.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute inside workspaceDir" },
          timeoutMs: { type: "number", description: "Optional timeout in ms (default 60000, max 180000)" }
        },
        required: ["command"]
      },
      async execute(args, ctx) {
        const command = typeof args.command === "string" ? args.command.trim() : "";
        if (!command) return { ok: false, output: "Missing command argument." };
        const timeout =
          typeof args.timeoutMs === "number"
            ? Math.min(SHELL_MAX_TIMEOUT_MS, Math.max(1000, args.timeoutMs))
            : SHELL_DEFAULT_TIMEOUT_MS;
        return runShellCommand(command, root, timeout, ctx?.signal);
      }
    });
  }

  return tools;
}
