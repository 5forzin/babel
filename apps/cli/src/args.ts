import type { EffortLevel, PermissionMode } from "@babel-harness/contracts";

export type CliCommand =
  | "tui"
  | "run"
  | "swarm"
  | "models"
  | "sessions"
  | "nodes"
  | "providers"
  | "diff"
  | "doctor"
  | "worktree"
  | "status"
  | "help"
  | "version";

export interface ParsedCliArgs {
  command: CliCommand;
  positionals: string[];
  prompt: string;
  promptFile?: string;
  model?: string;
  effort?: EffortLevel;
  mode?: PermissionMode;
  cwd?: string;
  session?: string;
  continueLatest: boolean;
  title?: string;
  node?: string;
  worktree: boolean;
  worktreeOptional: boolean;
  json: boolean;
  streamJson: boolean;
  quiet: boolean;
  noTools: boolean;
  noStdin: boolean;
  noSynth: boolean;
  staged: boolean;
  showThinking: boolean;
  allowSecrets: boolean;
  redactSecrets: boolean;
  trustWorkspace: boolean;
  all: boolean;
  archived: boolean;
  stat: boolean;
  timeoutSec?: number;
  maxRounds?: number;
  /** Raw --output-schema value: a path to a JSON Schema file or an inline JSON Schema. */
  outputSchema?: string;
  maxBudgetUsd?: number;
  maxBudgetTokens?: number;
  agents: string[];
  agentsFile?: string;
  modelsList: string[];
  preset?: "build" | "review" | "research";
  url?: string;
  token?: string;
  standalone: boolean;
}

const KNOWN_COMMANDS: CliCommand[] = [
  "tui",
  "run",
  "swarm",
  "models",
  "sessions",
  "nodes",
  "providers",
  "diff",
  "doctor",
  "worktree",
  "status",
  "help",
  "version"
];

const KNOWN_SET = new Set<string>(KNOWN_COMMANDS);
const VALID_EFFORTS = new Set<EffortLevel>(["low", "medium", "high", "xhigh", "max"]);
const VALID_MODES = new Set<PermissionMode>(["review", "ask", "auto", "full"]);

function closestCommand(input: string): string | null {
  const a = input.toLowerCase();
  let best: { cmd: string; dist: number } | null = null;
  for (const cmd of KNOWN_COMMANDS) {
    const dp: number[][] = Array.from({ length: a.length + 1 }, () => Array(cmd.length + 1).fill(0));
    for (let i = 0; i <= a.length; i += 1) dp[i][0] = i;
    for (let j = 0; j <= cmd.length; j += 1) dp[0][j] = j;
    for (let i = 1; i <= a.length; i += 1) {
      for (let j = 1; j <= cmd.length; j += 1) {
        dp[i][j] = Math.min(
          dp[i - 1][j] + 1,
          dp[i][j - 1] + 1,
          dp[i - 1][j - 1] + (a[i - 1] === cmd[j - 1] ? 0 : 1)
        );
      }
    }
    const dist = dp[a.length][cmd.length];
    if (dist <= 2 && (!best || dist < best.dist)) best = { cmd, dist };
  }
  return best?.cmd ?? null;
}

/** Expand --flag=value into ["--flag", "value"] before main parse loop */
function normalizeArgv(raw: string[]): string[] {
  const out: string[] = [];
  let passthrough = false;
  for (const token of raw) {
    if (passthrough) {
      out.push(token);
      continue;
    }
    if (token === "--") {
      passthrough = true;
      out.push(token);
      continue;
    }
    if (token.startsWith("--") && token.includes("=")) {
      const eq = token.indexOf("=");
      out.push(token.slice(0, eq), token.slice(eq + 1));
      continue;
    }
    out.push(token);
  }
  return out;
}

export function parseCliArgs(rawArgv: string[]): ParsedCliArgs {
  const argv = normalizeArgv(rawArgv);
  const out: ParsedCliArgs = {
    command: "tui",
    positionals: [],
    prompt: "",
    continueLatest: false,
    worktree: false,
    worktreeOptional: false,
    json: false,
    streamJson: false,
    quiet: false,
    noTools: false,
    noStdin: false,
    noSynth: false,
    staged: false,
    showThinking: false,
    allowSecrets: false,
    redactSecrets: false,
    trustWorkspace: false,
    all: false,
    archived: false,
    stat: false,
    agents: [],
    modelsList: [],
    standalone: false
  };

  let explicitCommand = false;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--") {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }

    if (!explicitCommand && !arg.startsWith("-") && KNOWN_SET.has(arg)) {
      out.command = arg as CliCommand;
      explicitCommand = true;
      i += 1;
      continue;
    }

    const nextVal = () => {
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`Missing value for flag ${arg}`);
      i += 1;
      return val;
    };

    switch (arg) {
      case "-h":
      case "--help":
        out.command = "help";
        explicitCommand = true;
        break;
      case "-v":
      case "--version":
        out.command = "version";
        explicitCommand = true;
        break;
      case "-p":
      case "--print":
      case "--prompt":
        if (!explicitCommand) {
          out.command = "run";
          explicitCommand = true;
        }
        out.prompt = nextVal();
        break;
      case "-f":
      case "--prompt-file":
        if (!explicitCommand) {
          out.command = "run";
          explicitCommand = true;
        }
        out.promptFile = nextVal();
        break;
      case "-m":
      case "--model":
        out.model = nextVal();
        break;
      case "-e":
      case "--effort": {
        const val = nextVal().toLowerCase() as EffortLevel;
        if (!VALID_EFFORTS.has(val)) {
          throw new Error(`Invalid effort "${val}". Expected: low, medium, high, xhigh, max`);
        }
        out.effort = val;
        break;
      }
      case "--mode":
      case "--permission-mode": {
        const val = nextVal().toLowerCase() as PermissionMode;
        if (!VALID_MODES.has(val)) {
          throw new Error(`Invalid mode "${val}". Expected: review, ask, auto, full`);
        }
        out.mode = val;
        break;
      }
      case "-C":
      case "--cwd":
      case "--dir":
        out.cwd = nextVal();
        break;
      case "-s":
      case "--session":
      case "-r":
      case "--resume":
        out.session = nextVal();
        break;
      case "-c":
      case "--continue":
        out.continueLatest = true;
        break;
      case "--title":
        out.title = nextVal();
        break;
      case "--node":
        out.node = nextVal();
        break;
      case "--worktree":
      case "-w": {
        out.worktree = true;
        if (argv[i + 1] === "optional") {
          out.worktreeOptional = true;
          i += 1;
        }
        break;
      }
      case "--worktree-optional":
        out.worktree = true;
        out.worktreeOptional = true;
        break;
      case "--json":
        out.json = true;
        break;
      case "--stream-json":
        out.streamJson = true;
        break;
      case "-q":
      case "--quiet":
        out.quiet = true;
        break;
      case "--no-tools":
        out.noTools = true;
        break;
      case "--no-stdin":
        out.noStdin = true;
        break;
      case "--no-synth":
      case "--no-synthesize":
        out.noSynth = true;
        break;
      case "--staged":
        out.staged = true;
        break;
      case "--thinking":
      case "--show-thinking":
        out.showThinking = true;
        break;
      case "--allow-secrets":
        out.allowSecrets = true;
        break;
      case "--redact-secrets":
        out.redactSecrets = true;
        break;
      case "--trust-workspace":
        out.trustWorkspace = true;
        break;
      case "--all":
        out.all = true;
        break;
      case "--archived":
        out.archived = true;
        break;
      case "--stat":
        out.stat = true;
        break;
      case "--timeout": {
        const sec = Number(nextVal());
        if (!Number.isFinite(sec) || sec <= 0) throw new Error(`Invalid --timeout value. Expected positive seconds.`);
        out.timeoutSec = sec;
        break;
      }
      case "--max-rounds":
      case "--max-turns": {
        const n = Number.parseInt(nextVal(), 10);
        if (!Number.isFinite(n) || n < 1) throw new Error(`Invalid --max-rounds value. Expected positive integer.`);
        out.maxRounds = n;
        break;
      }
      case "--output-schema": {
        const value = nextVal();
        if (!value.trim()) throw new Error(`Invalid --output-schema value. Expected a file path or inline JSON.`);
        out.outputSchema = value;
        break;
      }
      case "--max-budget-usd": {
        const amount = Number(nextVal());
        if (!Number.isFinite(amount) || amount <= 0) {
          throw new Error(`Invalid --max-budget-usd value. Expected an amount greater than 0.`);
        }
        out.maxBudgetUsd = amount;
        break;
      }
      case "--max-budget-tokens": {
        const count = Number(nextVal());
        if (!Number.isSafeInteger(count) || count < 1) {
          throw new Error(`Invalid --max-budget-tokens value. Expected a positive integer.`);
        }
        out.maxBudgetTokens = count;
        break;
      }
      case "--agent":
      case "-a":
        out.agents.push(nextVal());
        break;
      case "--agents-file":
        out.agentsFile = nextVal();
        break;
      case "--models":
        out.modelsList.push(
          ...nextVal()
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        );
        break;
      case "--preset": {
        const val = nextVal().toLowerCase();
        if (val !== "build" && val !== "review" && val !== "research") {
          throw new Error(`Invalid preset "${val}". Expected: build, review, research`);
        }
        out.preset = val;
        break;
      }
      case "--url":
        out.url = nextVal();
        break;
      case "--token":
        out.token = nextVal();
        break;
      case "--standalone":
        out.standalone = true;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown flag: ${arg}. Run "babel --help" for usage.`);
        }
        out.positionals.push(arg);
        break;
    }

    i += 1;
  }

  if (out.json && out.streamJson) {
    throw new Error(`Cannot combine --json and --stream-json. Pick one output format.`);
  }

  const usesGuardrail =
    out.outputSchema !== undefined || out.maxBudgetUsd !== undefined || out.maxBudgetTokens !== undefined;
  if (usesGuardrail && out.command !== "run") {
    throw new Error(
      `--output-schema, --max-budget-usd and --max-budget-tokens are only supported by "babel run".`
    );
  }

  if (!explicitCommand && out.positionals.length > 0) {
    // Detect single-word command typos like "babel doctr" or "babel modelz" instead of silently launching TUI
    if (out.positionals.length === 1 && !/\s/.test(out.positionals[0])) {
      const suggestion = closestCommand(out.positionals[0]);
      if (suggestion) {
        throw new Error(`Unknown command "${out.positionals[0]}". Did you mean "babel ${suggestion}"?`);
      }
    }
    // Otherwise treat positional sentence (e.g. `babel "fix the bug"`) as initial TUI prompt
    out.prompt = out.positionals.join(" ");
  } else if (!out.prompt && (out.command === "run" || out.command === "swarm") && out.positionals.length > 0) {
    out.prompt = out.positionals.join(" ");
  }

  return out;
}
