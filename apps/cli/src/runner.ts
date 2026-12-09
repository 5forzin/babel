import path from "node:path";
import type { EffortLevel, NormalizedAgentEvent, PermissionMode, RemoteNodeRecord } from "@babel-harness/contracts";
import type { SwarmWorkerSpec } from "@babel-harness/daemon";
import { c, createSpinner, formatDuration, prettifyModel } from "./ansi.js";
import type { ParsedCliArgs } from "./args.js";
import type { BabelClient } from "./client.js";

export async function readPipedStdin(hasCliPrompt: boolean): Promise<string> {
  if (process.stdin.isTTY) return "";

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let gotData = false;
    let settled = false;
    let idleTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onEnd);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!gotData) process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };

    const onData = (chunk: Buffer | string) => {
      gotData = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    };

    const onEnd = () => finish();

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onEnd);
    process.stdin.resume();

    // When a CLI prompt was already supplied, do not block forever on an open non-TTY stdin handle
    if (hasCliPrompt) {
      idleTimer = setTimeout(() => {
        if (!gotData) finish();
      }, 45);
    }
  });
}

export async function resolveNodeHint(client: BabelClient, hint?: string): Promise<RemoteNodeRecord | null> {
  if (!hint || hint.toLowerCase() === "local") return null;
  const nodes = await client.listNodes();
  const q = hint.toLowerCase();
  return (
    nodes.find((n) => n.id.toLowerCase() === q) ??
    nodes.find((n) => n.name.toLowerCase() === q) ??
    nodes.find((n) => n.name.toLowerCase().includes(q) || n.id.toLowerCase().includes(q)) ??
    null
  );
}

export async function resolveEffectiveModel(client: BabelClient, hint?: string): Promise<string> {
  if (hint?.trim()) {
    const resolved = await client.resolveModel(hint.trim());
    if (!resolved) {
      throw new Error(`No configured model matches "${hint}". Run "babel models" to see available models.`);
    }
    return resolved;
  }
  const { manifest, profile } = await client.bootstrap();
  const preferred = typeof profile.defaultModelId === "string" && profile.defaultModelId ? profile.defaultModelId : "";
  if (preferred && manifest.models.some((m) => m.id === preferred)) return preferred;
  const first = manifest.models[0]?.id;
  if (!first) {
    throw new Error(`No models configured yet. Run "babel providers add" or configure a provider in Babel Desktop.`);
  }
  return first;
}

export async function runHeadlessTurn(client: BabelClient, args: ParsedCliArgs): Promise<number> {
  const stdinContent = await readPipedStdin(Boolean(args.prompt.trim()));
  const prompt = [args.prompt.trim(), stdinContent ? `\n\nStdin input:\n${stdinContent}` : ""].join("").trim();
  if (!prompt) {
    throw new Error(`Missing prompt. Example: babel run "Explain src/index.ts" --model fable`);
  }

  const workspaceDir = path.resolve(args.cwd || process.cwd());
  const modelId = await resolveEffectiveModel(client, args.model);
  const effort: EffortLevel = args.effort ?? "high";
  const permissionMode: PermissionMode = args.mode ?? (args.noTools ? "review" : "auto");
  const targetNode = await resolveNodeHint(client, args.node);
  if (args.node && args.node.toLowerCase() !== "local" && !targetNode) {
    throw new Error(`Babel Node "${args.node}" not found. Run "babel nodes" to see paired machines.`);
  }
  const nodeId = targetNode?.id ?? "local";

  let sessionId = args.session?.trim() || "";
  let worktreeInfo: { created: boolean; worktreeDir: string; branch: string | null } | null = null;
  if (!sessionId) {
    const created = await client.createSession({
      title: args.title || prompt.replace(/\s+/g, " ").slice(0, 56),
      workspaceDir,
      modelId,
      nodeId,
      effort,
      permissionMode,
      worktree: args.worktree
    });
    sessionId = created.session.id;
    worktreeInfo = created.worktree ?? null;
  }

  const startedAt = Date.now();
  const structured = args.json || args.streamJson;
  const spinner = !structured && !args.quiet ? createSpinner(`${prettifyModel(modelId)} · connecting...`) : null;

  let runtime = "";
  let text = "";
  let thinking = "";
  let stopReason = "";
  let errorMsg: string | null = null;
  let usage: Record<string, unknown> = {};
  const toolCalls: Array<{ name: string; input: string; ok?: boolean; durationMs?: number }> = [];
  let wroteText = false;

  const ctrl = new AbortController();
  const onSigInt = () => {
    spinner?.stop(c.warn("Aborted by user (Ctrl+C)"));
    ctrl.abort();
    void client.abortSession(sessionId);
  };
  process.once("SIGINT", onSigInt);

  try {
    await client.streamTurn(
      sessionId,
      {
        prompt,
        modelId,
        effort,
        permissionMode,
        nodeId,
        enableTools: !args.noTools
      },
      (ev) => {
        if (args.streamJson) {
          process.stdout.write(`${JSON.stringify(ev)}\n`);
        }

        if (ev.type === "message.saved") return;
        const e = ev as NormalizedAgentEvent;

        if (e.type === "session.init") {
          runtime = e.runtime;
          spinner?.update(`${prettifyModel(modelId)} (${e.runtime}) · thinking...`);
          return;
        }
        if (e.type === "status") {
          if (e.status === "connecting") spinner?.update(`${prettifyModel(modelId)} · ${e.detail || "connecting..."}`);
          else if (e.status === "thinking") spinner?.update(`${prettifyModel(modelId)} · reasoning...`);
          else if (e.status === "running_tool") spinner?.update(`running ${e.detail || "tool"}...`);
          return;
        }
        if (e.type === "thinking.delta") {
          thinking += e.text;
          if (!structured && !args.quiet && args.showThinking) {
            spinner?.stop();
            process.stderr.write(c.dim(c.italic(e.text)));
          }
          return;
        }
        if (e.type === "tool.start") {
          toolCalls.push({ name: e.name, input: e.inputSummary });
          if (!structured && !args.quiet) {
            spinner?.stop();
            if (wroteText) {
              process.stdout.write("\n");
              wroteText = false;
            }
            process.stderr.write(`${c.accent("▸")} ${c.bold(e.name)} ${c.muted(e.inputSummary.slice(0, 90))}\n`);
          }
          return;
        }
        if (e.type === "tool.end") {
          const last = [...toolCalls].reverse().find((t) => t.name === e.name && t.ok === undefined);
          if (last) {
            last.ok = e.ok;
            last.durationMs = e.durationMs;
          }
          if (!structured && !args.quiet) {
            const mark = e.ok ? c.success("✓") : c.danger("✗");
            const dur = e.durationMs !== undefined ? c.muted(` ${formatDuration(e.durationMs)}`) : "";
            process.stderr.write(`  ${mark} ${c.muted(e.name)}${dur}\n`);
          }
          return;
        }
        if (e.type === "subagent.progress") {
          if (!structured && !args.quiet) {
            spinner?.stop();
            const glyph = e.status === "done" ? c.success("◈") : e.status === "error" ? c.danger("◈") : c.spark("◈");
            process.stderr.write(`${glyph} ${c.spark(`[${e.nodeName}]`)} ${c.muted(e.detail.slice(0, 110))}\n`);
          }
          return;
        }
        if (e.type === "text.delta") {
          text += e.text;
          if (!structured) {
            spinner?.stop();
            process.stdout.write(e.text);
            wroteText = true;
          }
          return;
        }
        if (e.type === "usage.update") {
          usage = {
            inputTokens: e.inputTokens,
            outputTokens: e.outputTokens,
            cacheReadTokens: e.cacheReadTokens,
            costUsd: e.costUsd,
            ttftMs: e.ttftMs,
            durationMs: e.durationMs
          };
          return;
        }
        if (e.type === "turn.complete") {
          stopReason = e.stopReason;
          return;
        }
        if (e.type === "error") {
          errorMsg = e.message;
        }
      },
      ctrl.signal
    );
  } catch (err) {
    if (!ctrl.signal.aborted) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  } finally {
    process.removeListener("SIGINT", onSigInt);
    spinner?.stop();
  }

  const durationMs = Date.now() - startedAt;

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: !errorMsg,
          sessionId,
          modelId,
          runtime,
          nodeId,
          workspaceDir: worktreeInfo?.worktreeDir ?? workspaceDir,
          worktree: worktreeInfo,
          text,
          thinking: args.showThinking ? thinking : undefined,
          toolCalls,
          usage,
          stopReason,
          durationMs,
          error: errorMsg
        },
        null,
        2
      )}\n`
    );
    return errorMsg ? 1 : 0;
  }

  if (args.streamJson) {
    return errorMsg ? 1 : 0;
  }

  if (wroteText && !text.endsWith("\n")) {
    process.stdout.write("\n");
  }

  if (errorMsg) {
    process.stderr.write(`${c.danger("Error:")} ${errorMsg}\n`);
    return 1;
  }

  if (!args.quiet) {
    const bits = [
      prettifyModel(modelId),
      runtime || null,
      formatDuration(durationMs),
      typeof usage.outputTokens === "number" && usage.outputTokens > 0 ? `${usage.outputTokens} tok` : null,
      worktreeInfo?.branch ? `branch:${worktreeInfo.branch}` : null,
      `session:${sessionId}`
    ].filter(Boolean);
    process.stderr.write(`\n${c.subtle(bits.join(" · "))}\n`);
  }

  return 0;
}

function parseAgentSpec(raw: string, fallbackPrompt: string, defaultWorktree: boolean): SwarmWorkerSpec {
  // Format: "Role|model|task" OR "Role|model" (uses main goal)
  const parts = raw.split("|").map((s) => s.trim());
  if (parts.length >= 3) {
    return { role: parts[0] || "Worker", model: parts[1] || undefined, prompt: parts.slice(2).join(" | "), worktree: defaultWorktree };
  }
  if (parts.length === 2) {
    return { role: parts[0] || "Worker", model: parts[1] || undefined, prompt: fallbackPrompt, worktree: defaultWorktree };
  }
  return { role: parts[0] || "Worker", prompt: fallbackPrompt, worktree: defaultWorktree };
}

export async function runSwarmCommand(client: BabelClient, args: ParsedCliArgs): Promise<number> {
  const goal = args.prompt.trim();
  if (!goal && args.agents.length === 0) {
    throw new Error(
      `Missing swarm goal. Example:\n  babel swarm "Audit auth & perf" --models "opus,fable,gpt-6.2"\n  babel swarm "Build CLI feature" --agent "Architect|opus|Design plan" --agent "Coder|fable|Implement it"`
    );
  }

  const workspaceDir = path.resolve(args.cwd || process.cwd());
  const effort: EffortLevel = args.effort ?? "high";
  const permissionMode: PermissionMode = args.mode ?? "auto";

  let workers: SwarmWorkerSpec[] = [];
  if (args.agents.length > 0) {
    workers = args.agents.map((a) => parseAgentSpec(a, goal, args.worktree));
  } else if (args.modelsList.length > 0) {
    workers = args.modelsList.map((m, idx) => ({
      role: `Agent ${idx + 1} (${m})`,
      model: m,
      prompt: goal,
      worktree: args.worktree
    }));
  } else if (args.preset === "review") {
    workers = [
      { role: "Security Reviewer", model: "opus", prompt: `Perform a strict security audit for:\n${goal}`, permissionMode: "review" },
      { role: "Architecture Reviewer", model: "fable", prompt: `Review architecture, edge cases, and maintainability for:\n${goal}`, permissionMode: "review" },
      { role: "Performance Reviewer", model: "gpt-6.2", prompt: `Identify bottlenecks, race conditions, and test gaps for:\n${goal}`, permissionMode: "review" }
    ];
  } else if (args.preset === "research") {
    workers = [
      { role: "Codebase Analyst", model: "sonnet", prompt: `Map relevant files and current behavior in this workspace for:\n${goal}`, permissionMode: "review" },
      { role: "Solution Designer", model: "opus", prompt: `Design the cleanest technical approach and tradeoffs for:\n${goal}`, permissionMode: "review" }
    ];
  } else {
    // Default build preset: Architect + Implementer + Reviewer
    workers = [
      { role: "Architect", model: "opus", prompt: `Analyze the workspace and design the minimal, cleanest plan for:\n${goal}`, permissionMode: "review" },
      { role: "Implementer", model: "fable", prompt: `Propose or implement the concrete code changes for:\n${goal}`, worktree: args.worktree, permissionMode },
      { role: "Reviewer", model: "sonnet", prompt: `Identify potential risks, regressions, and verification tests for:\n${goal}`, permissionMode: "review" }
    ];
  }

  const structured = args.json || args.streamJson;
  if (!structured) {
    process.stderr.write(
      `${c.spark("◈")} ${c.bold("Babel Swarm")} ${c.muted(`(${workers.length} parallel agents · ${client.mode})`)}\n`
    );
  }

  let finalPayload: Record<string, unknown> | null = null;
  let synthStarted = false;
  let errorMsg: string | null = null;

  await client.streamSwarm(
    {
      goal: goal || "Parallel multi-agent execution",
      workspaceDir,
      coordinatorModel: args.model,
      workers,
      synthesize: !args.noSynth,
      effort,
      permissionMode
    },
    (ev) => {
      if (args.streamJson) {
        process.stdout.write(`${JSON.stringify(ev)}\n`);
        return;
      }
      if (args.json) {
        if (ev.type === "swarm.complete") finalPayload = ev;
        if (ev.type === "error") errorMsg = String(ev.message ?? "Swarm error");
        return;
      }

      if (ev.type === "worker.start") {
        process.stderr.write(
          `  ${c.accent("●")} ${c.bold(String(ev.role))} ${c.muted(`(${String(ev.model)}${ev.worktree ? " · worktree" : ""})`)} started\n`
        );
      } else if (ev.type === "worker.progress") {
        process.stderr.write(`    ${c.subtle("↳")} ${c.muted(`[${String(ev.role)}] ${String(ev.detail ?? "").slice(0, 100)}`)}\n`);
      } else if (ev.type === "worker.done") {
        const mark = ev.ok ? c.success("✓") : c.danger("✗");
        const branchNote = ev.branch ? ` · branch:${String(ev.branch)}` : "";
        process.stderr.write(
          `  ${mark} ${c.bold(String(ev.role))} ${c.muted(`${prettifyModel(String(ev.modelId ?? ""))} · ${formatDuration(Number(ev.durationMs ?? 0))}${branchNote}`)}\n`
        );
      } else if (ev.type === "coordinator.start") {
        synthStarted = true;
        process.stderr.write(
          `\n${c.spark("◆")} ${c.bold("Coordinator Synthesis")} ${c.muted(`(${prettifyModel(String(ev.modelId ?? ""))})`)}\n\n`
        );
      } else if (ev.type === "coordinator.delta") {
        process.stdout.write(String(ev.text ?? ""));
      } else if (ev.type === "swarm.complete") {
        finalPayload = ev;
        if (synthStarted) process.stdout.write("\n");
        else if (Array.isArray(ev.workers)) {
          for (const w of ev.workers as Array<Record<string, unknown>>) {
            process.stdout.write(`\n### ${String(w.role)} (${prettifyModel(String(w.modelId ?? ""))})\n\n${String(w.ok ? w.text : w.error)}\n`);
          }
        }
      } else if (ev.type === "error") {
        errorMsg = String(ev.message ?? "Swarm error");
      }
    }
  );

  if (args.json) {
    process.stdout.write(`${JSON.stringify(finalPayload ?? { ok: false, error: errorMsg }, null, 2)}\n`);
    return errorMsg ? 1 : 0;
  }

  if (errorMsg) {
    process.stderr.write(`${c.danger("Error:")} ${errorMsg}\n`);
    return 1;
  }

  return 0;
}
