export type TableAlign = "left" | "center" | "right";

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "blockquote"; text: string }
  | { type: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] }
  | { type: "hr" };

export type InlineToken =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong"; value: string }
  | { type: "em"; value: string }
  | { type: "link"; label: string; href: string };

const FENCE_OPEN_RE = /^\s*(`{3,})\s*([^\s`]*).*$/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const UL_RE = /^\s*[-*+]\s+(.+)$/;
const OL_RE = /^\s*\d+\.\s+(.+)$/;
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})\s*$/;
const TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  if (!line || (!line.includes("|") && !line.includes("-"))) return null;
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return null;
  const rawCells = splitTableRow(trimmed);
  if (rawCells.length === 0) return null;
  if (rawCells.length === 1 && !trimmed.includes("|")) return null;

  const alignments: TableAlign[] = [];
  for (const cell of rawCells) {
    const cleaned = cell.replace(/\s+/g, "");
    if (!TABLE_SEP_CELL_RE.test(cleaned)) return null;
    const left = cleaned.startsWith(":");
    const right = cleaned.endsWith(":");
    if (left && right) alignments.push("center");
    else if (right) alignments.push("right");
    else alignments.push("left");
  }
  return alignments;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  if (!lines[idx].includes("|")) return false;
  const sep = parseTableSeparator(lines[idx + 1]);
  if (!sep) return false;
  const headerCells = splitTableRow(lines[idx]);
  return headerCells.length >= 1 && headerCells.length === sep.length;
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  return (
    FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    /^>\s?/.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    HR_RE.test(line.trim()) ||
    isTableStart(lines, idx)
  );
}

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch && !line.trim().slice(fenceMatch[1].length).includes(fenceMatch[1])) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || "";
      const closeRe = new RegExp(`^\\s*${fence}\`*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && closeRe.test(lines[i])) i += 1;
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      const alignments = parseTableSeparator(lines[i + 1]) ?? headers.map(() => "left" as const);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        if (FENCE_OPEN_RE.test(rowLine) || HEADING_RE.test(rowLine) || HR_RE.test(rowLine.trim())) break;
        const cells = splitTableRow(rowLine);
        rows.push(headers.map((_, colIdx) => cells[colIdx] ?? ""));
        i += 1;
      }
      blocks.push({ type: "table", headers, alignments, rows });
      continue;
    }

    if (HR_RE.test(line.trim())) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: Math.min(3, headingMatch[1].length) as 1 | 2 | 3,
        text: headingMatch[2].trim()
      });
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "blockquote", text: quoteLines.join("\n") });
      continue;
    }

    const ulMatch = line.match(UL_RE);
    const olMatch = line.match(OL_RE);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: string[] = [];
      const itemRegex = ordered ? OL_RE : UL_RE;
      while (i < lines.length) {
        const m = lines[i].match(itemRegex);
        if (!m) break;
        items.push(m[1].trim());
        i += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "" && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }
  return blocks;
}

export function parseInlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) tokens.push({ type: "text", value: text.slice(lastIndex, match.index) });
    const raw = match[0];
    if (raw.startsWith("`") && raw.endsWith("`")) tokens.push({ type: "code", value: raw.slice(1, -1) });
    else if (raw.startsWith("**") && raw.endsWith("**")) tokens.push({ type: "strong", value: raw.slice(2, -2) });
    else if (raw.startsWith("*") && raw.endsWith("*")) tokens.push({ type: "em", value: raw.slice(1, -1) });
    else if (match[2] && match[3]) tokens.push({ type: "link", label: match[2], href: match[3] });
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) tokens.push({ type: "text", value: text.slice(lastIndex) });
  return tokens;
}

export interface DiffLine {
  kind: "header" | "hunk" | "add" | "del" | "ctx";
  text: string;
}

export function parseUnifiedDiffLines(diff: string): DiffLine[] {
  if (!diff.trim()) return [];
  return diff.replace(/\r\n/g, "\n").split("\n").map((line) => {
    if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("---") || line.startsWith("+++")) {
      return { kind: "header", text: line };
    }
    if (line.startsWith("@@")) return { kind: "hunk", text: line };
    if (line.startsWith("+")) return { kind: "add", text: line };
    if (line.startsWith("-")) return { kind: "del", text: line };
    return { kind: "ctx", text: line };
  });
}
