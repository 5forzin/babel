export type LineEnding = "\r\n" | "\n";

export interface EditSite {
  /** Offsets into the original text; `end` is exclusive. */
  start: number;
  end: number;
  replacementLength: number;
}

export type LiteralEditOutcome =
  | { ok: true; updated: string; sites: EditSite[]; lineEnding: LineEnding }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "ambiguous"; occurrences: number; occurrencesCapped: boolean; lines: number[] };

export interface EditDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Unified-diff body lines, each prefixed with " ", "-", "+" or "\". */
  lines: string[];
}

export interface EditDiff {
  hunks: EditDiffHunk[];
  additions: number;
  deletions: number;
}

const AMBIGUITY_SCAN_CAP = 1000;
const AMBIGUITY_REPORTED_LINES = 5;
const LCS_CELL_BUDGET = 400_000;
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

/** Returns the dominant line ending of `text`; files without CRLF majority are treated as LF. */
export function detectLineEnding(text: string): LineEnding {
  let crlf = 0;
  let lf = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf += 1;
    else lf += 1;
  }
  return crlf > lf ? "\r\n" : "\n";
}

export function normalizeToLf(text: string): string {
  return text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text;
}

export function convertLineEndings(text: string, lineEnding: LineEnding): string {
  const lf = normalizeToLf(text);
  return lineEnding === "\n" ? lf : lf.replace(/\n/g, "\r\n");
}

function scanOccurrences(haystack: string, needle: string, overlapping: boolean, cap: number): number[] {
  const found: number[] = [];
  if (needle.length === 0) return found;
  const step = overlapping ? 1 : needle.length;
  for (let i = haystack.indexOf(needle); i !== -1 && found.length < cap; i = haystack.indexOf(needle, i + step)) {
    found.push(i);
  }
  return found;
}

/**
 * Maps offsets in the LF-normalized form of `raw` back to offsets in `raw`. A normalized "\n"
 * that came from "\r\n" maps to the "\r", so spans that start or end on a line break cover or
 * exclude the whole CRLF pair and never split it.
 */
function createRawOffsetMapper(raw: string): (normalizedOffset: number) => number {
  const collapsedAt: number[] = [];
  for (let i = raw.indexOf("\r\n"); i !== -1; i = raw.indexOf("\r\n", i + 2)) {
    collapsedAt.push(i - collapsedAt.length);
  }
  if (collapsedAt.length === 0) return (offset) => offset;
  return (offset) => {
    let lo = 0;
    let hi = collapsedAt.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (collapsedAt[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    return offset + lo;
  };
}

function lineNumbersOf(text: string, offsets: number[]): number[] {
  const lines: number[] = [];
  let line = 1;
  let cursor = 0;
  for (const offset of offsets) {
    for (let i = text.indexOf("\n", cursor); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) {
      line += 1;
      cursor = i + 1;
    }
    lines.push(line);
  }
  return lines;
}

/**
 * Replaces `target` with `replacement` as literal text (no pattern or `$` substitution semantics).
 * Matching ignores CRLF/LF differences; untouched regions are preserved byte for byte and the
 * replacement is written with the file's dominant line ending. Without `replaceAll` the target
 * must occur exactly once, counting overlapping occurrences.
 */
export function applyLiteralEdit(
  content: string,
  target: string,
  replacement: string,
  options?: { replaceAll?: boolean }
): LiteralEditOutcome {
  const normalizedContent = normalizeToLf(content);
  const normalizedTarget = normalizeToLf(target);
  if (normalizedTarget.length === 0) return { ok: false, reason: "not_found" };

  let starts: number[];
  if (options?.replaceAll) {
    starts = scanOccurrences(normalizedContent, normalizedTarget, false, Number.POSITIVE_INFINITY);
    if (starts.length === 0) return { ok: false, reason: "not_found" };
  } else {
    starts = scanOccurrences(normalizedContent, normalizedTarget, true, AMBIGUITY_SCAN_CAP);
    if (starts.length === 0) return { ok: false, reason: "not_found" };
    if (starts.length > 1) {
      return {
        ok: false,
        reason: "ambiguous",
        occurrences: starts.length,
        occurrencesCapped: starts.length >= AMBIGUITY_SCAN_CAP,
        lines: lineNumbersOf(normalizedContent, starts.slice(0, AMBIGUITY_REPORTED_LINES))
      };
    }
  }

  const lineEnding = detectLineEnding(content);
  const replacementText = convertLineEndings(replacement, lineEnding);
  const toRaw = createRawOffsetMapper(content);

  const sites: EditSite[] = [];
  const pieces: string[] = [];
  let cursor = 0;
  for (const start of starts) {
    const rawStart = toRaw(start);
    const rawEnd = toRaw(start + normalizedTarget.length);
    pieces.push(content.slice(cursor, rawStart), replacementText);
    sites.push({ start: rawStart, end: rawEnd, replacementLength: replacementText.length });
    cursor = rawEnd;
  }
  pieces.push(content.slice(cursor));

  return { ok: true, updated: pieces.join(""), sites, lineEnding };
}

interface LineRecord {
  /** Raw line content without its terminating "\n" (a trailing "\r" is kept for comparison). */
  raw: string;
  terminated: boolean;
}

function indexLineStarts(text: string): number[] {
  const starts: number[] = [];
  if (text.length === 0) return starts;
  starts.push(0);
  for (let i = text.indexOf("\n"); i !== -1 && i + 1 < text.length; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

function lineIndexAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function readLine(text: string, starts: number[], index: number): LineRecord {
  const begin = starts[index];
  const end = index + 1 < starts.length ? starts[index + 1] : text.length;
  const terminated = end > begin && text.charCodeAt(end - 1) === 10;
  return { raw: text.slice(begin, terminated ? end - 1 : end), terminated };
}

function sameLine(a: LineRecord, b: LineRecord): boolean {
  return a.terminated === b.terminated && a.raw === b.raw;
}

function displayLine(line: LineRecord): string {
  return line.raw.endsWith("\r") ? line.raw.slice(0, -1) : line.raw;
}

/** Smallest offset >= `end` that sits on a line boundary in both the old and the new text. */
function alignRegionEnd(oldText: string, newText: string, end: number, delta: number): number {
  const nextBoundary = (from: number): number => {
    const newline = oldText.indexOf("\n", from);
    return newline === -1 ? oldText.length : newline + 1;
  };
  let aligned = end;
  if (aligned < oldText.length && oldText.charCodeAt(aligned - 1) !== 10) {
    aligned = nextBoundary(aligned);
  }
  const newEnd = aligned + delta;
  if (aligned < oldText.length && newEnd > 0 && newEnd < newText.length && newText.charCodeAt(newEnd - 1) !== 10) {
    aligned = nextBoundary(aligned);
  }
  return aligned;
}

interface ChangeBlock {
  /** Index of the first removed line in the old text, or the insertion point when nothing is removed. */
  oldIndex: number;
  removed: LineRecord[];
  added: LineRecord[];
}

function diffLineRange(oldLines: LineRecord[], newLines: LineRecord[], oldBase: number, blocks: ChangeBlock[]): void {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && sameLine(oldLines[prefix], newLines[prefix])) {
    prefix += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && sameLine(oldLines[oldEnd - 1], newLines[newEnd - 1])) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const n = oldEnd - prefix;
  const m = newEnd - prefix;
  if (n === 0 && m === 0) return;

  if (n === 0 || m === 0 || n * m > LCS_CELL_BUDGET) {
    blocks.push({
      oldIndex: oldBase + prefix,
      removed: oldLines.slice(prefix, oldEnd),
      added: newLines.slice(prefix, newEnd)
    });
    return;
  }

  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] = sameLine(oldLines[prefix + i], newLines[prefix + j])
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  let open: ChangeBlock | null = null;
  const ensureOpen = (): ChangeBlock => {
    if (!open) {
      open = { oldIndex: oldBase + prefix + i, removed: [], added: [] };
      blocks.push(open);
    }
    return open;
  };
  while (i < n || j < m) {
    if (i < n && j < m && sameLine(oldLines[prefix + i], newLines[prefix + j])) {
      open = null;
      i += 1;
      j += 1;
    } else if (i < n && (j >= m || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      ensureOpen().removed.push(oldLines[prefix + i]);
      i += 1;
    } else {
      ensureOpen().added.push(newLines[prefix + j]);
      j += 1;
    }
  }
}

/**
 * Builds a line-level diff from the exact replacement sites of an edit. `sites` must be sorted,
 * non-overlapping, and expressed in offsets of `oldText`; `newText` must be `oldText` with those
 * sites replaced.
 */
export function buildEditDiff(
  oldText: string,
  newText: string,
  sites: ReadonlyArray<EditSite>,
  contextLines = 2
): EditDiff {
  const oldStarts = indexLineStarts(oldText);
  const newStarts = indexLineStarts(newText);

  interface Region {
    oldStart: number;
    oldEnd: number;
    deltaBefore: number;
    deltaAfter: number;
  }
  const regions: Region[] = [];
  let delta = 0;
  let current: Region | null = null;
  for (const site of sites) {
    const lineStart = oldStarts.length > 0 ? oldStarts[lineIndexAt(oldStarts, site.start)] : 0;
    if (!current || lineStart >= current.oldEnd) {
      current = { oldStart: lineStart, oldEnd: site.end, deltaBefore: delta, deltaAfter: delta };
      regions.push(current);
    }
    delta += site.replacementLength - (site.end - site.start);
    current.oldEnd = alignRegionEnd(oldText, newText, Math.max(current.oldEnd, site.end), delta);
    current.deltaAfter = delta;
  }

  const collectLines = (text: string, starts: number[], from: number, to: number): { first: number; lines: LineRecord[] } => {
    if (from >= to || starts.length === 0) {
      return { first: starts.length === 0 || from >= text.length ? starts.length : lineIndexAt(starts, from), lines: [] };
    }
    const first = lineIndexAt(starts, from);
    const last = lineIndexAt(starts, to - 1);
    const lines: LineRecord[] = [];
    for (let index = first; index <= last; index += 1) lines.push(readLine(text, starts, index));
    return { first, lines };
  };

  const blocks: ChangeBlock[] = [];
  for (const region of regions) {
    const oldPart = collectLines(oldText, oldStarts, region.oldStart, region.oldEnd);
    const newPart = collectLines(
      newText,
      newStarts,
      region.oldStart + region.deltaBefore,
      region.oldEnd + region.deltaAfter
    );
    diffLineRange(oldPart.lines, newPart.lines, oldPart.first, blocks);
  }

  const context = Math.max(0, Math.floor(contextLines));
  const hunks: EditDiffHunk[] = [];
  let additions = 0;
  let deletions = 0;
  let lineShift = 0;
  let index = 0;
  while (index < blocks.length) {
    let last = index;
    while (
      last + 1 < blocks.length &&
      blocks[last + 1].oldIndex - (blocks[last].oldIndex + blocks[last].removed.length) <= context * 2
    ) {
      last += 1;
    }

    const firstBlock = blocks[index];
    const lastBlock = blocks[last];
    const hunkOldBegin = Math.max(0, firstBlock.oldIndex - context);
    const hunkOldEnd = Math.min(oldStarts.length, lastBlock.oldIndex + lastBlock.removed.length + context);

    const lines: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    const pushLine = (prefix: " " | "-" | "+", line: LineRecord): void => {
      lines.push(`${prefix}${displayLine(line)}`);
      if (!line.terminated) lines.push(NO_NEWLINE_MARKER);
    };

    let cursor = hunkOldBegin;
    for (let b = index; b <= last; b += 1) {
      const block = blocks[b];
      for (; cursor < block.oldIndex; cursor += 1) {
        pushLine(" ", readLine(oldText, oldStarts, cursor));
        oldCount += 1;
        newCount += 1;
      }
      for (const line of block.removed) {
        pushLine("-", line);
        oldCount += 1;
      }
      for (const line of block.added) {
        pushLine("+", line);
        newCount += 1;
      }
      cursor = block.oldIndex + block.removed.length;
      additions += block.added.length;
      deletions += block.removed.length;
    }
    for (; cursor < hunkOldEnd; cursor += 1) {
      pushLine(" ", readLine(oldText, oldStarts, cursor));
      oldCount += 1;
      newCount += 1;
    }

    const newBegin = hunkOldBegin + lineShift;
    hunks.push({
      oldStart: oldCount === 0 ? hunkOldBegin : hunkOldBegin + 1,
      oldLines: oldCount,
      newStart: newCount === 0 ? newBegin : newBegin + 1,
      newLines: newCount,
      lines
    });

    for (let b = index; b <= last; b += 1) {
      lineShift += blocks[b].added.length - blocks[b].removed.length;
    }
    index = last + 1;
  }

  return { hunks, additions, deletions };
}

/**
 * Renders hunks in unified-diff form. `maxLines` and `maxLineChars` bound the body for compact
 * previews; anything removed is replaced by an explicit marker.
 */
export function renderUnifiedDiff(
  diff: EditDiff,
  options?: { filePath?: string; maxLines?: number; maxLineChars?: number }
): string {
  const maxLineChars = options?.maxLineChars ?? Number.POSITIVE_INFINITY;
  const clip = (line: string): string =>
    line.length > maxLineChars ? `${line.slice(0, maxLineChars)} [... +${line.length - maxLineChars} chars]` : line;

  const body: string[] = [];
  for (const hunk of diff.hunks) {
    body.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) body.push(clip(line));
  }

  const maxLines = options?.maxLines ?? Number.POSITIVE_INFINITY;
  let rendered = body;
  if (body.length > maxLines) {
    const headCount = Math.max(1, Math.ceil(maxLines * 0.6));
    const tailCount = Math.max(0, Math.floor(maxLines) - headCount);
    const omitted = body.length - headCount - tailCount;
    rendered = [
      ...body.slice(0, headCount),
      `[... ${omitted} diff lines omitted ...]`,
      ...(tailCount > 0 ? body.slice(body.length - tailCount) : [])
    ];
  }

  const header = options?.filePath ? [`--- a/${options.filePath}`, `+++ b/${options.filePath}`] : [];
  return [...header, ...rendered].join("\n");
}
