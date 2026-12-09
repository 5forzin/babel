const useColor =
  !process.env.NO_COLOR &&
  (process.env.FORCE_COLOR === "1" || Boolean(process.stdout.isTTY));

const esc = (code: string) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

export const c = {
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
  bgPill: esc("48;5;236;38;5;254")
};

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

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface Spinner {
  update: (label: string) => void;
  stop: (finalLine?: string) => void;
}

export function createSpinner(initialLabel: string, enabled = Boolean(process.stderr.isTTY)): Spinner {
  let label = initialLabel;
  let frame = 0;
  let active = enabled;
  let timer: NodeJS.Timeout | null = null;

  const render = () => {
    if (!active) return;
    const ch = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
    frame += 1;
    process.stderr.write(`\r\x1b[2K${c.spark(ch)} ${c.muted(label)}`);
  };

  if (active) {
    render();
    timer = setInterval(render, 85);
  }

  return {
    update(nextLabel: string) {
      label = nextLabel;
      if (active) render();
    },
    stop(finalLine?: string) {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (active) {
        process.stderr.write("\r\x1b[2K");
      }
      active = false;
      if (finalLine) {
        process.stderr.write(`${finalLine}\n`);
      }
    }
  };
}
