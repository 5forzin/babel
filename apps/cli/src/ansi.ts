const noColor = Boolean(process.env.NO_COLOR);
const forceColor = process.env.FORCE_COLOR === "1";

export const stdoutUseColor = !noColor && (forceColor || Boolean(process.stdout.isTTY));
export const stderrUseColor = !noColor && (forceColor || Boolean(process.stderr.isTTY));

const makePalette = (enabled: boolean) => {
  const esc = (code: string) => (text: string) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : text);
  return {
    bold: esc("1"),
    dim: esc("2"),
    italic: esc("3"),
    underline: esc("4"),
    white: esc("97"),
    ink: esc("38;5;252"),
    muted: esc("38;5;244"),
    subtle: esc("38;5;239"),
    accent: esc("38;5;111"),
    spark: esc("38;5;141"),
    success: esc("38;5;114"),
    warn: esc("38;5;215"),
    danger: esc("38;5;203"),
    cyan: esc("38;5;81"),
    yellow: esc("38;5;221"),
    bgCode: esc("48;5;235;38;5;252"),
    bgPill: esc("48;5;236;38;5;254")
  };
};

export const c = makePalette(stdoutUseColor);
export const ce = makePalette(stderrUseColor);

export function prettifyModel(raw: string): string {
  const clean = raw
    .replace(/^[^:]+::/, "")
    .replace(/^[^/]+\//, "")
    .replace(/^~/, "")
    .trim();
  if (!clean) return raw;
  return clean
    .replace(/-/g, " ")
    .replace(/\b(\w)/g, (m) => m.toUpperCase())
    .replace(/\bGpt\b/g, "GPT")
    .replace(/\bCcr\b/g, "CCR")
    .replace(/\bApi\b/g, "API")
    .replace(/(\d) (\d)/g, "$1.$2");
}

export function formatDuration(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

export function formatRelativeTime(iso: string): string {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

/**
 * Prompt-cache figures of a run of turns: the prompt tokens the provider read from its cache and
 * wrote to it, followed by the share of all prompt tokens that was read from the cache when any
 * was. `inputTokens` counts the prompt tokens billed at the regular rate, which excludes both.
 */
export function formatCacheUsage(usage: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): string {
  const figures = `${usage.cacheReadTokens.toLocaleString()} read / ${usage.cacheWriteTokens.toLocaleString()} written`;
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (usage.cacheReadTokens <= 0 || promptTokens <= 0) return figures;
  const percent = Math.round((usage.cacheReadTokens / promptTokens) * 100);
  return `${figures} · ${percent === 0 ? "<1" : percent}% of prompt tokens read from cache`;
}

export function colorizeDiff(diff: string): string {
  if (!diff.trim()) return c.muted("(no uncommitted changes)");
  return diff
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) return c.bold(c.ink(line));
      if (line.startsWith("@@")) return c.spark(line);
      if (line.startsWith("+")) return c.success(line);
      if (line.startsWith("-")) return c.danger(line);
      if (line.startsWith("diff --git")) return c.bold(c.accent(line));
      return c.muted(line);
    })
    .join("\n");
}

export function truncateTerminal(text: string, maxCols: number): string {
  const clean = text.replace(/[\r\n\t]+/g, " ");
  if (clean.length <= maxCols) return clean;
  return `${clean.slice(0, Math.max(8, maxCols - 1))}…`;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface Spinner {
  start: (nextLabel?: string) => void;
  update: (nextLabel: string) => void;
  stop: (finalLine?: string) => void;
  isActive: () => boolean;
}

export function createSpinner(initialLabel: string, enabled = Boolean(process.stderr.isTTY)): Spinner {
  let label = initialLabel;
  let frame = 0;
  let active = false;
  let timer: NodeJS.Timeout | null = null;

  const render = () => {
    if (!active || !enabled) return;
    const cols = Math.max(40, (process.stderr.columns || 100) - 4);
    const ch = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
    frame += 1;
    process.stderr.write(`\r\x1b[2K${ce.spark(ch)} ${ce.muted(truncateTerminal(label, cols))}`);
  };

  const start = (nextLabel?: string) => {
    if (nextLabel !== undefined) label = nextLabel;
    if (!enabled) return;
    if (active) {
      render();
      return;
    }
    active = true;
    render();
    timer = setInterval(render, 90);
  };

  const stop = (finalLine?: string) => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (active && enabled) {
      process.stderr.write("\r\x1b[2K");
    }
    active = false;
    if (finalLine) {
      process.stderr.write(`${finalLine}\n`);
    }
  };

  if (enabled) start(initialLabel);

  return {
    start,
    update(nextLabel: string) {
      label = nextLabel;
      if (!enabled) return;
      if (!active) start(nextLabel);
      else render();
    },
    stop,
    isActive: () => active
  };
}
