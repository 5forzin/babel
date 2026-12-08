import fs from "node:fs";
import path from "node:path";
import type { AgentToolSpec } from "./types.js";

function resolveInsideWorkspace(workspaceDir: string, relativePath: string): string {
  const root = path.resolve(workspaceDir);
  const candidate = path.resolve(root, relativePath);
  const rel = path.relative(root, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path "${relativePath}" is outside workspace "${root}".`);
  }
  return candidate;
}

export function createWorkspaceTools(
  workspaceDir: string,
  options?: { allowWrite?: boolean }
): AgentToolSpec[] {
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
        const target = resolveInsideWorkspace(workspaceDir, sub);
        if (!fs.existsSync(target)) return { ok: false, output: `Not found: ${sub}` };
        const entries = fs
          .readdirSync(target, { withFileTypes: true })
          .filter((e) => e.name !== "node_modules" && e.name !== ".git")
          .slice(0, 120)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return { ok: true, output: entries.join("\n") || "(empty directory)" };
      }
    },
    {
      name: "babel_fs_read",
      description: "Read a UTF-8 file inside the active workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside workspace" },
          maxChars: { type: "number", description: "Optional max characters to read (default 16000)" }
        },
        required: ["path"]
      },
      async execute(args) {
        const rel = typeof args.path === "string" ? args.path.trim() : "";
        if (!rel) return { ok: false, output: "Missing path argument." };
        const target = resolveInsideWorkspace(workspaceDir, rel);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          return { ok: false, output: `File not found: ${rel}` };
        }
        const limit = typeof args.maxChars === "number" ? Math.min(48000, Math.max(256, args.maxChars)) : 16000;
        const content = fs.readFileSync(target, "utf8");
        return { ok: true, output: content.slice(0, limit) };
      }
    }
  ];

  if (options?.allowWrite) {
    tools.push({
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
        const target = resolveInsideWorkspace(workspaceDir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf8");
        return { ok: true, output: `Wrote ${content.length} chars to ${rel}` };
      }
    });
  }

  return tools;
}
