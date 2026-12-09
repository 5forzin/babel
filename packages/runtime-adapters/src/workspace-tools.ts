import { exec } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentToolSpec } from "./types.js";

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
      description: "Read a UTF-8 file inside the active workspace, optionally sliced by line range.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside workspace" },
          startLine: { type: "number", description: "Optional 1-based start line" },
          endLine: { type: "number", description: "Optional 1-based inclusive end line" },
          maxChars: { type: "number", description: "Optional max characters to read (default 24000)" }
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
        if (typeof args.startLine === "number" || typeof args.endLine === "number") {
          const lines = raw.split(/\r?\n/);
          const start = Math.max(1, Math.floor(typeof args.startLine === "number" ? args.startLine : 1));
          const end = Math.min(lines.length, Math.floor(typeof args.endLine === "number" ? args.endLine : lines.length));
          const sliced = lines
            .slice(start - 1, end)
            .map((l, idx) => `${start + idx}: ${l}`)
            .join("\n");
          return { ok: true, output: sliced.slice(0, limit) };
        }
        return { ok: true, output: raw.slice(0, limit) };
      }
    }
  ];

  if (options?.allowWrite) {
    tools.push(
      {
        name: "babel_fs_edit",
        description: "Replace an exact target snippet inside an existing workspace file.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path inside workspace" },
            target: { type: "string", description: "Exact existing text to replace" },
            replacement: { type: "string", description: "Replacement text" }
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
          if (!current.includes(targetText)) {
            return { ok: false, output: `Target snippet not found in ${rel}.` };
          }
          const updated = current.replace(targetText, replacement);
          fs.writeFileSync(abs, updated, "utf8");
          return { ok: true, output: `Patched ${rel} (${replacement.length - targetText.length >= 0 ? "+" : ""}${replacement.length - targetText.length} chars)` };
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
      description: "Execute a scoped shell command (e.g. tests, build, typecheck, git status) inside the active workspace.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute inside workspaceDir" },
          timeoutMs: { type: "number", description: "Optional timeout in ms (default 60000, max 180000)" }
        },
        required: ["command"]
      },
      async execute(args) {
        const command = typeof args.command === "string" ? args.command.trim() : "";
        if (!command) return { ok: false, output: "Missing command argument." };
        const timeout = typeof args.timeoutMs === "number" ? Math.min(180_000, Math.max(1000, args.timeoutMs)) : 60_000;
        return new Promise<{ ok: boolean; output: string }>((resolve) => {
          exec(
            command,
            {
              cwd: root,
              timeout,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true
            },
            (err, stdout, stderr) => {
              const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
              if (err) {
                resolve({
                  ok: false,
                  output: combined.slice(0, 16000) || err.message
                });
                return;
              }
              resolve({ ok: true, output: combined.slice(0, 16000) || "(exit 0, no output)" });
            }
          );
        });
      }
    });
  }

  return tools;
}
