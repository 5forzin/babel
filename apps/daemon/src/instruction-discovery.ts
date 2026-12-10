import fs from "node:fs";
import path from "node:path";
import { leadingChars } from "@babel-harness/runtime-adapters";

/**
 * Discovery of the instruction files a repository keeps for coding agents.
 *
 * The walk runs from the root of the git work tree that holds the workspace down to the workspace
 * itself, or covers the workspace alone when it is not inside a work tree. Each directory on the
 * way contributes at most one file. The result depends only on the files found: the same tree
 * always renders the same text.
 */

/** File names looked for in every directory, in order of precedence. */
export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;

/** Characters kept of a single instruction file. */
export const INSTRUCTION_FILE_MAX_CHARS = 16_000;

/** Characters kept of all instruction files together. */
export const INSTRUCTION_TOTAL_MAX_CHARS = 48_000;

/** A file that would be left with less than this is left out instead of being cut to a stub. */
const MIN_USEFUL_CHARS = 200;

/** Upper bound of the directories visited above the workspace while looking for the work tree root. */
const MAX_PARENT_LEVELS = 64;

export interface InstructionDiscoveryOptions {
  maxFileChars?: number;
  maxTotalChars?: number;
}

export interface DiscoveredInstructionFile {
  /** Absolute path of the file. */
  path: string;
  /** Path relative to the root of the walk, with forward slashes. */
  relativePath: string;
  /** Content as included, ending in a truncation marker when it was cut. */
  content: string;
  truncated: boolean;
}

export interface InstructionDiscovery {
  /** Directory the walk started at: the root of the git work tree, or the workspace itself. */
  rootDir: string;
  /** Files included, outermost directory first. */
  files: DiscoveredInstructionFile[];
  /** Relative paths of files left out because the total cap was used up. */
  omitted: string[];
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Root of the git work tree that contains `startDir`: the nearest directory, `startDir` included,
 * that holds a `.git` entry. A linked work tree and a submodule mark their root with a `.git`
 * file, a regular clone with a `.git` directory. Null when no directory on the way up has one.
 */
export function findGitWorkTreeRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let level = 0; level <= MAX_PARENT_LEVELS; level += 1) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** The directories from `rootDir` down to `workspaceDir`, both included, outermost first. */
function directoriesBetween(rootDir: string, workspaceDir: string): string[] {
  const relative = path.relative(rootDir, workspaceDir);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return [workspaceDir];
  const dirs = [rootDir];
  let current = rootDir;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    dirs.push(current);
  }
  return dirs;
}

/**
 * Reads at most `maxChars` characters of a text file. `totalChars` is the length of the whole file
 * when it was read in full, and null when only its beginning was read because of its size.
 */
function readLeadingText(filePath: string, maxChars: number): { text: string; totalChars: number | null } | null {
  // A character takes at most four bytes in UTF-8, so this many bytes always hold the first
  // `maxChars` characters in full.
  const maxBytes = maxChars * 4 + 4;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/, "");
    return { text, totalChars: size <= maxBytes ? text.length : null };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* nothing to release */
      }
    }
  }
}

function truncationMarker(keptChars: number, totalChars: number | null): string {
  return totalChars === null
    ? `[... truncated: only the first ${keptChars} characters of this file are included ...]`
    : `[... truncated: ${totalChars - keptChars} of ${totalChars} characters omitted ...]`;
}

interface Candidate {
  path: string;
  relativePath: string;
  text: string;
  totalChars: number | null;
}

/**
 * Finds the instruction files that apply to `workspaceDir`. In every directory the first existing,
 * non-empty file of `INSTRUCTION_FILE_NAMES` is taken. A file longer than the per-file cap is cut
 * at the cap. When all files together exceed the total cap, the files closest to the workspace are
 * served first, because they are the most specific ones; a file further out is cut or left out.
 */
export function discoverInstructionFiles(
  workspaceDir: string,
  options: InstructionDiscoveryOptions = {}
): InstructionDiscovery {
  const maxFileChars = Math.max(0, Math.floor(options.maxFileChars ?? INSTRUCTION_FILE_MAX_CHARS));
  const maxTotalChars = Math.max(0, Math.floor(options.maxTotalChars ?? INSTRUCTION_TOTAL_MAX_CHARS));
  const workspace = path.resolve(workspaceDir);
  const rootDir = findGitWorkTreeRoot(workspace) ?? workspace;

  const candidates: Candidate[] = [];
  for (const dir of directoriesBetween(rootDir, workspace)) {
    for (const name of INSTRUCTION_FILE_NAMES) {
      const filePath = path.join(dir, name);
      if (!isFile(filePath)) continue;
      const read = readLeadingText(filePath, maxFileChars);
      if (!read || !read.text.trim()) continue;
      candidates.push({
        path: filePath,
        relativePath: path.relative(rootDir, filePath).split(path.sep).join("/"),
        text: read.text,
        totalChars: read.totalChars
      });
      break;
    }
  }

  // The allowance is handed out from the workspace outwards; the files keep their top-down order.
  const allowances = new Array<number>(candidates.length).fill(0);
  let remaining = maxTotalChars;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const wanted = Math.min(candidates[index].text.length, maxFileChars);
    const granted = Math.min(wanted, remaining);
    allowances[index] = granted < wanted && granted < MIN_USEFUL_CHARS ? 0 : granted;
    remaining -= allowances[index];
  }

  const files: DiscoveredInstructionFile[] = [];
  const omitted: string[] = [];
  candidates.forEach((candidate, index) => {
    const allowance = allowances[index];
    if (allowance <= 0) {
      omitted.push(candidate.relativePath);
      return;
    }
    const complete = candidate.totalChars !== null && candidate.totalChars <= allowance;
    const kept = complete ? candidate.text : leadingChars(candidate.text, allowance);
    files.push({
      path: candidate.path,
      relativePath: candidate.relativePath,
      content: complete
        ? kept.trimEnd()
        : `${kept.trimEnd()}\n${truncationMarker(kept.length, candidate.totalChars)}`,
      truncated: !complete
    });
  });

  return { rootDir, files, omitted };
}

export const WORKSPACE_INSTRUCTIONS_HEADER = "[Workspace Instructions]";

/** The discovered files as one section of a system prompt; empty when none was found. */
export function renderInstructionFiles(discovery: InstructionDiscovery): string {
  if (discovery.files.length === 0) return "";
  const parts = [
    `${WORKSPACE_INSTRUCTIONS_HEADER}\n` +
      "Instruction files of this repository, from its root down to the workspace. Where two of them disagree, the later one, which is closer to the workspace, applies."
  ];
  for (const file of discovery.files) {
    parts.push(`--- ${file.relativePath} ---\n${file.content}`);
  }
  if (discovery.omitted.length > 0) {
    parts.push(`[... omitted because the size limit for instruction files was reached: ${discovery.omitted.join(", ")} ...]`);
  }
  return parts.join("\n\n");
}
