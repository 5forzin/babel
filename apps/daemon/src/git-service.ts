import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkspaceGitInfo } from "@babel-harness/contracts";

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "diff.external=", "--no-optional-locks", ...args],
      {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      }
    );
  } catch {
    return null;
  }
}

function isPathInside(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function parseGitRemoteOrgRepo(remoteUrl: string): { org: string | null; repo: string | null } {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, "");
  const sshMatch = trimmed.match(/[:/]([^/:]+)\/([^/:]+)$/);
  if (!sshMatch) return { org: null, repo: null };
  return { org: sshMatch[1], repo: `${sshMatch[1]}/${sshMatch[2]}` };
}

export function inspectWorkspaceGit(workspaceDir: string): WorkspaceGitInfo {
  const resolved = path.resolve(workspaceDir);
  const empty: WorkspaceGitInfo = {
    path: resolved,
    isGitRepo: false,
    org: null,
    repo: null,
    branch: null,
    isWorktree: false,
    changedFiles: [],
    diffStat: ""
  };
  if (!fs.existsSync(resolved)) return empty;

  const isInside = runGit(resolved, ["rev-parse", "--is-inside-work-tree"]);
  if (isInside?.trim() !== "true") return empty;

  const branch = runGit(resolved, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() ?? null;
  const remoteUrl = runGit(resolved, ["config", "--get", "remote.origin.url"])?.trim() ?? "";
  const { org, repo } = parseGitRemoteOrgRepo(remoteUrl);

  const gitDir = runGit(resolved, ["rev-parse", "--git-dir"])?.trim() ?? "";
  const gitCommonDir = runGit(resolved, ["rev-parse", "--git-common-dir"])?.trim() ?? "";
  const isWorktree = Boolean(
    gitDir && gitCommonDir && path.resolve(resolved, gitDir) !== path.resolve(resolved, gitCommonDir)
  );

  const statusOut = runGit(resolved, ["status", "--porcelain=v1"]) ?? "";
  const numstatOut = runGit(resolved, ["diff", "--numstat", "HEAD"]) ?? runGit(resolved, ["diff", "--numstat"]) ?? "";
  const statsMap = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstatOut.split(/\r?\n/)) {
    const parts = line.split("\t");
    if (parts.length >= 3) {
      const additions = Number.parseInt(parts[0], 10);
      const deletions = Number.parseInt(parts[1], 10);
      statsMap.set(parts[2].trim(), {
        additions: Number.isFinite(additions) ? additions : 0,
        deletions: Number.isFinite(deletions) ? deletions : 0
      });
    }
  }

  const changedFiles: WorkspaceGitInfo["changedFiles"] = [];
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2).trim() || "M";
    const filePath = line.slice(3).trim();
    const st = statsMap.get(filePath) ?? { additions: 0, deletions: 0 };
    changedFiles.push({ status, path: filePath, additions: st.additions, deletions: st.deletions });
  }

  const diffStat = (runGit(resolved, ["diff", "--stat", "HEAD"]) ?? runGit(resolved, ["diff", "--stat"]) ?? "").trim();

  return {
    path: resolved,
    isGitRepo: true,
    org,
    repo,
    branch,
    isWorktree,
    changedFiles: changedFiles.slice(0, 80),
    diffStat
  };
}

export function getWorkspaceDiff(workspaceDir: string, filePath?: string): string {
  const resolved = path.resolve(workspaceDir);
  const fileArgs: string[] = [];
  if (filePath?.trim()) {
    const candidate = path.resolve(resolved, filePath);
    if (!isPathInside(resolved, candidate)) {
      throw new Error("File path is outside workspace.");
    }
    fileArgs.push("--", filePath);
  }
  const diff =
    runGit(resolved, ["diff", "--no-ext-diff", "--no-textconv", "HEAD", ...fileArgs]) ??
    runGit(resolved, ["diff", "--no-ext-diff", "--no-textconv", ...fileArgs]) ??
    "";
  return diff.slice(0, 120_000);
}
