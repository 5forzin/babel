import type { EffortLevel, PermissionMode } from "@babel-harness/contracts";

export type CliCommand =
  | "tui"
  | "run"
  | "swarm"
  | "models"
  | "sessions"
  | "nodes"
  | "providers"
  | "status"
  | "help"
  | "version";

export interface ParsedCliArgs {
  command: CliCommand;
  positionals: string[];
  prompt: string;
  model?: string;
  effort?: EffortLevel;
  mode?: PermissionMode;
  cwd?: string;
  session?: string;
  title?: string;
  node?: string;
  worktree: boolean;
  json: boolean;
  streamJson: boolean;
  quiet: boolean;
  noTools: boolean;
  noSynth: boolean;
  showThinking: boolean;
  all: boolean;
  archived: boolean;
  agents: string[];
  modelsList: string[];
  preset?: "build" | "review" | "research";
  url?: string;
  token?: string;
  standalone: boolean;
}

const KNOWN_COMMANDS = new Set<CliCommand>([
  "tui",
  "run",
  "swarm",
  "models",
  "sessions",
  "nodes",
  "providers",
  "status",
  "help",
  "version"
]);

const VALID_EFFORTS = new Set<EffortLevel>(["low", "medium", "high", "xhigh", "max"]);
const VALID_MODES = new Set<PermissionMode>(["review", "ask", "auto", "full"]);

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const out: ParsedCliArgs = {
    command: "tui",
    positionals: [],
    prompt: "",
    worktree: false,
    json: false,
    streamJson: false,
    quiet: false,
    noTools: false,
    noSynth: false,
    showThinking: false,
    all: false,
    archived: false,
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

    if (!explicitCommand && !arg.startsWith("-") && KNOWN_COMMANDS.has(arg as CliCommand)) {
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
      case "--title":
        out.title = nextVal();
        break;
      case "--node":
        out.node = nextVal();
        break;
      case "--worktree":
      case "-w":
        out.worktree = true;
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
      case "--no-synth":
      case "--no-synthesize":
        out.noSynth = true;
        break;
      case "--thinking":
      case "--show-thinking":
        out.showThinking = true;
        break;
      case "--all":
        out.all = true;
        break;
      case "--archived":
        out.archived = true;
        break;
      case "--agent":
      case "-a":
        out.agents.push(nextVal());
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

  if (!out.prompt && (out.command === "run" || out.command === "swarm") && out.positionals.length > 0) {
    out.prompt = out.positionals.join(" ");
  }

  return out;
}
