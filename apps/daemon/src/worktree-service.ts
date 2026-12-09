import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AgentWorktreeHandle {
  created: boolean;
  worktreeDir: string;
  repoRoot: string | null;
  branch: string | null;
  baseSha: string | null;
}

export interface WorktreeChangedFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface StructuredWorktreeDiff {
  baseSha: string | null;
  headSha: string | null;
  changedFiles: WorktreeChangedFile[];
  summary: string;
}

export interface ListedWorktree {
  worktreeDir: string;
  branch: string | null;
  headSha: string | null;
  isBabelManaged: boolean;
  dirtyCount: number;
}

function runGit(cwd: string, args: string[], timeout = 15_000): string {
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

function getWorktreesBaseDir(repoRoot: string): string {
  const home = process.env.BABEL_HOME?.trim() || path.join(os.homedir(), ".babel");
  const repoHash = crypto.createHash("sha256").update(path.resolve(repoRoot).toLowerCase()).digest("hex").slice(0, 10);
  const repoName = slugify(path.basename(repoRoot));
  return path.join(home, "worktrees", `${repoName}-${repoHash}`);
}

export function createAgentWorktree(
  workspaceDir: string,
  label: string,
  options?: { strict?: boolean }
): AgentWorktreeHandle {
  const strict = options?.strict !== false;
  const resolved = path.resolve(workspaceDir || process.cwd());
  try {
    const repoRoot = runGit(resolved, ["rev-parse", "--show-toplevel"]);
    if (!repoRoot || !fs.existsSync(repoRoot)) {
      if (strict) throw new Error(`"${resolved}" is not inside a git repository (cannot create isolated worktree).`);
      return { created: false, worktreeDir: resolved, repoRoot: null, branch: null, baseSha: null };
    }

    const baseSha = runGit(repoRoot, ["rev-parse", "HEAD"]);
    const suffix = crypto.randomBytes(3).toString("hex");
    const slug = slugify(label);
    const branch = `babel/agent-${slug}-${suffix}`;

    // Store worktrees outside the repo tree under ~/.babel/worktrees so tsc/eslint/rg never scan duplicate checkouts
    const worktreesRoot = getWorktreesBaseDir(repoRoot);
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const worktreeDir = path.join(worktreesRoot, `${slug}-${suffix}`);

    runGit(repoRoot, ["worktree", "add", "-b", branch, worktreeDir, baseSha], 25_000);
    return { created: true, worktreeDir, repoRoot, branch, baseSha };
  } catch (err) {
    if (strict) {
      throw new Error(
        `Failed to create isolated git worktree: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return { created: false, worktreeDir: resolved, repoRoot: null, branch: null, baseSha: null };
  }
}

export function getStructuredWorktreeDiff(worktreeDir: string, baseSha?: string | null): StructuredWorktreeDiff {
  try {
    const headSha = runGit(worktreeDir, ["rev-parse", "HEAD"]);
    const diffTarget = baseSha || headSha;
    const byPath = new Map<string, WorktreeChangedFile>();

    // Tracked changes (committed + staged + unstaged relative to baseSha)
    const numstat = runGit(worktreeDir, ["diff", "--numstat", diffTarget]);
    for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
      const [addRaw, delRaw, ...rest] = line.split("\t");
      const filePath = rest.join("\t").trim();
      if (!filePath) continue;
      byPath.set(filePath, {
        path: filePath,
        status: "M",
        additions: Number.parseInt(addRaw, 10) || 0,
        deletions: Number.parseInt(delRaw, 10) || 0
      });
    }

    const nameStatus = runGit(worktreeDir, ["diff", "--name-status", diffTarget]);
    for (const line of nameStatus.split(/\r?\n/).filter(Boolean)) {
      const [st, ...rest] = line.split("\t");
      const filePath = rest[rest.length - 1]?.trim();
      if (!filePath) continue;
      const existing = byPath.get(filePath);
      if (existing) existing.status = st.slice(0, 1) || "M";
      else byPath.set(filePath, { path: filePath, status: st.slice(0, 1) || "M", additions: 0, deletions: 0 });
    }

    // Untracked files
    const untracked = runGit(worktreeDir, ["ls-files", "--others", "--exclude-standard"]);
    for (const rel of untracked.split(/\r?\n/).filter(Boolean)) {
      if (byPath.has(rel)) continue;
      let additions = 0;
      try {
        additions = fs.readFileSync(path.join(worktreeDir, rel), "utf8").split(/\r?\n/).length;
      } catch {
        /* binary or unreadable */
      }
      byPath.set(rel, { path: rel, status: "?", additions, deletions: 0 });
    }

    const changedFiles = Array.from(byPath.values());
    const summary =
      changedFiles.length === 0
        ? "No file changes."
        : changedFiles
            .map((f) => `${f.status} ${f.path} (+${f.additions}/-${f.deletions})`)
            .join("\n");

    return { baseSha: baseSha ?? headSha, headSha, changedFiles, summary };
  } catch {
    return { baseSha: baseSha ?? null, headSha: null, changedFiles: [], summary: "" };
  }
}

export function summarizeWorktreeDiff(worktreeDir: string, baseSha?: string | null): string {
  return getStructuredWorktreeDiff(worktreeDir, baseSha).summary;
}

export function listAgentWorktrees(workspaceDir: string): ListedWorktree[] {
  try {
    const repoRoot = runGit(path.resolve(workspaceDir || process.cwd()), ["rev-parse", "--show-toplevel"]);
    const raw = runGit(repoRoot, ["worktree", "list", "--porcelain"]);
    const blocks = raw.split(/\r?\n\r?\n/).filter((b) => b.trim());
    const out: ListedWorktree[] = [];
    for (const b of blocks) {
      let wtPath = "";
      let headSha: string | null = null;
      let branch: string | null = null;
      for (const line of b.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) wtPath = line.slice(9).trim();
        else if (line.startsWith("HEAD ")) headSha = line.slice(5).trim();
        else if (line.startsWith("branch ")) branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
      }
      if (!wtPath) continue;
      const isBabelManaged = Boolean(branch?.startsWith("babel/agent-")) || wtPath.includes(`${path.sep}worktrees${path.sep}`);
      let dirtyCount = 0;
      if (fs.existsSync(wtPath)) {
        try {
          const st = runGit(wtPath, ["status", "--porcelain"]);
          dirtyCount = st ? st.split(/\r?\n/).filter(Boolean).length : 0;
        } catch {
          /* ignore */
        }
      }
      out.push({ worktreeDir: wtPath, branch, headSha, isBabelManaged, dirtyCount });
    }
    return out;
  } catch {
    return [];
  }
}

export function mergeAgentWorktree(
  workspaceDir: string,
  branch: string
): { ok: boolean; detail: string } {
  try {
    const repoRoot = runGit(path.resolve(workspaceDir || process.cwd()), ["rev-parse", "--show-toplevel"]);
    const list = listAgentWorktrees(repoRoot);
    const match = list.find((w) => w.branch === branch || path.resolve(w.worktreeDir) === path.resolve(branch));
    const targetBranch = match?.branch ?? branch;

    // Auto-commit uncommitted edits inside the managed worktree before merging
    if (match && match.dirtyCount > 0 && fs.existsSync(match.worktreeDir)) {
      runGit(match.worktreeDir, ["add", "-A"]);
      runGit(match.worktreeDir, ["commit", "-m", `chore: commit worktree changes from ${targetBranch}`]);
    }

    const mergeOut = runGit(repoRoot, ["merge", "--no-ff", targetBranch, "-m", `Merge ${targetBranch}`], 25_000);
    return { ok: true, detail: mergeOut || `Merged ${targetBranch} into ${repoRoot}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export function removeAgentWorktree(repoRoot: string, worktreeDir: string, branch?: string | null): void {
  try {
    runGit(repoRoot, ["worktree", "remove", "--force", worktreeDir]);
  } catch {
    try {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
      runGit(repoRoot, ["worktree", "prune"]);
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

export function pruneAgentWorktrees(workspaceDir: string): { removed: string[] } {
  const removed: string[] = [];
  try {
    const repoRoot = runGit(path.resolve(workspaceDir || process.cwd()), ["rev-parse", "--show-toplevel"]);
    runGit(repoRoot, ["worktree", "prune"]);
    const list = listAgentWorktrees(repoRoot).filter((w) => w.isBabelManaged);
    for (const wt of list) {
      if (wt.dirtyCount === 0) {
        removeAgentWorktree(repoRoot, wt.worktreeDir, wt.branch);
        removed.push(wt.branch || wt.worktreeDir);
      }
    }
  } catch {
    /* ignore */
  }
  return { removed };
}
