import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface AgentWorktreeHandle {
  created: boolean;
  worktreeDir: string;
  repoRoot: string | null;
  branch: string | null;
}

function runGit(cwd: string, args: string[], timeout = 12_000): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "worker"
  );
}

export function createAgentWorktree(workspaceDir: string, label: string): AgentWorktreeHandle {
  const resolved = path.resolve(workspaceDir || process.cwd());
  try {
    const repoRoot = runGit(resolved, ["rev-parse", "--show-toplevel"]);
    if (!repoRoot || !fs.existsSync(repoRoot)) {
      return { created: false, worktreeDir: resolved, repoRoot: null, branch: null };
    }

    // Ensure .babel/worktrees is ignored locally without mutating tracked .gitignore
    try {
      const gitCommon = runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
      const excludeFile = path.resolve(repoRoot, gitCommon, "info", "exclude");
      if (fs.existsSync(excludeFile)) {
        const cur = fs.readFileSync(excludeFile, "utf8");
        if (!cur.includes(".babel/worktrees")) {
          fs.appendFileSync(excludeFile, "\n.babel/worktrees/\n", "utf8");
        }
      }
    } catch {
      /* best effort */
    }

    const suffix = crypto.randomBytes(3).toString("hex");
    const slug = slugify(label);
    const branch = `babel/agent-${slug}-${suffix}`;
    const worktreesRoot = path.join(repoRoot, ".babel", "worktrees");
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const worktreeDir = path.join(worktreesRoot, `${slug}-${suffix}`);

    runGit(repoRoot, ["worktree", "add", "-b", branch, worktreeDir, "HEAD"], 20_000);
    return { created: true, worktreeDir, repoRoot, branch };
  } catch {
    return { created: false, worktreeDir: resolved, repoRoot: null, branch: null };
  }
}

export function summarizeWorktreeDiff(worktreeDir: string): string {
  try {
    const status = runGit(worktreeDir, ["status", "--short"]);
    const stat = runGit(worktreeDir, ["diff", "--stat"]);
    const parts = [status ? `Status:\n${status}` : "", stat ? `Diff stat:\n${stat}` : ""].filter(Boolean);
    return parts.join("\n\n") || "No file changes.";
  } catch {
    return "";
  }
}

export function removeAgentWorktree(repoRoot: string, worktreeDir: string, branch?: string | null): void {
  try {
    runGit(repoRoot, ["worktree", "remove", "--force", worktreeDir]);
  } catch {
    try {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  if (branch) {
    try {
      runGit(repoRoot, ["branch", "-D", branch]);
    } catch {
      /* ignore */
    }
  }
}
