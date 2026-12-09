import { c, stdoutUseColor } from "./ansi.js";

const KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default",
  "delete", "do", "elif", "else", "enum", "export", "extends", "false", "finally", "fn",
  "for", "from", "func", "function", "if", "impl", "import", "in", "interface", "let",
  "match", "new", "nil", "none", "null", "package", "private", "protected", "pub", "public",
  "raise", "readonly", "return", "self", "static", "struct", "super", "switch", "this",
  "throw", "true", "try", "type", "typeof", "undefined", "use", "var", "void", "while", "with", "yield"
]);

function highlightCodeLine(line: string, lang: string, enabled: boolean): string {
  if (!enabled) return line;
  const lower = lang.toLowerCase();
  if (lower === "diff" || lower === "patch") {
    if (line.startsWith("+++") || line.startsWith("---")) return c.bold(c.ink(line));
    if (line.startsWith("@@")) return c.spark(line);
    if (line.startsWith("+")) return c.success(line);
    if (line.startsWith("-")) return c.danger(line);
    return c.muted(line);
  }

  // Single-line comment check
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
    return c.muted(line);
  }

  // Tokenize strings, inline comments, numbers, and keywords cleanly
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i];

    // Inline // comment
    if (ch === "/" && line[i + 1] === "/" && (i === 0 || line[i - 1] !== ":")) {
      out += c.muted(line.slice(i));
      break;
    }

    // String literals
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += c.success(line.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      if (KEYWORDS.has(word)) out += c.spark(word);
      else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) out += c.cyan(word);
      else out += c.ink(word);
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9._xXa-fA-F]/.test(line[j])) j += 1;
      out += c.warn(line.slice(i, j));
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function renderInlineMarkdown(line: string, enabled: boolean): string {
  if (!enabled) return line;
  // Preserve inline code spans first
  const parts = line.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
        return c.bgCode(` ${part.slice(1, -1)} `);
      }
      return part
        .replace(/\*\*([^*]+)\*\*/g, (_, inner: string) => c.bold(c.white(inner)))
        .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, (_, inner: string) => c.italic(inner))
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (_, label: string, url: string) => `${c.accent(label)} ${c.subtle(`(${url})`)}`);
    })
    .join("");
}

export interface MarkdownStream {
  push: (chunk: string) => void;
  flush: () => void;
}

/**
 * Streaming line-buffered terminal markdown & syntax-highlighted code-block renderer.
 * Automatically falls back to raw passthrough when stdout is not a TTY (pipe/JSON safe).
 */
export function createMarkdownStream(
  write: (text: string) => void = (t) => process.stdout.write(t),
  enabled = stdoutUseColor
): MarkdownStream {
  if (!enabled) {
    return {
      push(chunk: string) {
        write(chunk);
      },
      flush() {
        /* raw mode writes immediately */
      }
    };
  }

  let buffer = "";
  let inFence = false;
  let fenceLang = "";

  const emitLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, "");
    const fenceMatch = line.match(/^```([\w.+-]*)\s*$/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLang = fenceMatch[1] || "text";
        const width = Math.min(72, Math.max(36, (process.stdout.columns || 80) - 6));
        const header = `─ ${fenceLang} `;
        const rule = "─".repeat(Math.max(4, width - header.length));
        write(`${c.subtle(`┌${header}${rule}`)}\n`);
      } else {
        inFence = false;
        fenceLang = "";
        const width = Math.min(72, Math.max(36, (process.stdout.columns || 80) - 6));
        write(`${c.subtle(`└${"─".repeat(width)}`)}\n`);
      }
      return;
    }

    if (inFence) {
      write(`${c.subtle("│")} ${highlightCodeLine(line, fenceLang, true)}\n`);
      return;
    }

    // Headings
    const hMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const body = renderInlineMarkdown(hMatch[2], true);
      write(`${level <= 2 ? c.bold(c.white(body)) : c.bold(c.accent(body))}\n`);
      return;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      const width = Math.min(64, Math.max(24, (process.stdout.columns || 80) - 8));
      write(`${c.subtle("─".repeat(width))}\n`);
      return;
    }

    // Blockquote
    if (line.startsWith("> ")) {
      write(`${c.subtle("│")} ${c.italic(c.muted(renderInlineMarkdown(line.slice(2), true)))}\n`);
      return;
    }

    // Bullet lists
    const listMatch = line.match(/^(\s*)[-*•]\s+(.*)$/);
    if (listMatch) {
      write(`${listMatch[1]}${c.spark("•")} ${renderInlineMarkdown(listMatch[2], true)}\n`);
      return;
    }

    // Markdown table divider
    if (/^\s*\|?[\s:-]+\|[\s|:-]+\s*$/.test(line)) {
      write(`${c.subtle(line)}\n`);
      return;
    }

    write(`${renderInlineMarkdown(line, true)}\n`);
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        emitLine(line);
      }
    },
    flush() {
      if (buffer.length > 0) {
        const rem = buffer;
        buffer = "";
        if (inFence) {
          write(`${c.subtle("│")} ${highlightCodeLine(rem, fenceLang, true)}\n`);
        } else {
          write(`${renderInlineMarkdown(rem, true)}`);
        }
      }
      if (inFence) {
        inFence = false;
        const width = Math.min(72, Math.max(36, (process.stdout.columns || 80) - 6));
        write(`${c.subtle(`└${"─".repeat(width)}`)}\n`);
      }
    }
  };
}
