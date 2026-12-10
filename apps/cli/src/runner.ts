import fs from "node:fs";
import path from "node:path";
import {
  BABEL_STOP_REASONS,
  type EffortLevel,
  type NormalizedAgentEvent,
  type PermissionMode,
  type RemoteNodeRecord
} from "@babel-harness/contracts";
import type { SwarmWorkerSpec } from "@babel-harness/daemon";
import { redactSecrets } from "@babel-harness/secret-guard";
import { ce, createSpinner, formatDuration, prettifyModel } from "./ansi.js";
import type { ParsedCliArgs } from "./args.js";
import type { BabelClient, WorktreeDiffResult } from "./client.js";
import { createMarkdownStream } from "./markdown.js";

function decodeBufferSmart(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  return buf.toString("utf8");
}

function isPipedOrFileStdin(): boolean {
  try {
    const st = fs.fstatSync(0);
    return st.isFIFO() || st.isFile();
  } catch {
    return false;
  }
}

export async function readPipedStdin(opts: { hasCliPrompt: boolean; disabled: boolean }): Promise<string> {
  if (opts.disabled || process.stdin.isTTY) return "";

  const definitePipe = isPipedOrFileStdin();
  if (!definitePipe && opts.hasCliPrompt) {
    // Non-TTY console handle (e.g. subprocess without pipe): probe briefly for immediately buffered data only
    return new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      let gotData = false;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        process.stdin.removeListener("data", onData);
        process.stdin.removeListener("end", done);
        process.stdin.removeListener("error", done);
        if (!gotData) process.stdin.pause();
        resolve(decodeBufferSmart(Buffer.concat(chunks)).trim());
      };
      const onData = (chunk: Buffer | string) => {
        gotData = true;
        clearTimeout(timer);
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      };
      const timer = setTimeout(() => {
        if (!gotData) done();
      }, 45);
      process.stdin.on("data", onData);
      process.stdin.on("end", done);
      process.stdin.on("error", done);
      process.stdin.resume();
    });
  }

  // Genuine FIFO pipe or redirected file (or no CLI prompt at all): read cleanly to EOF
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return decodeBufferSmart(Buffer.concat(chunks)).trim();
}

/** Expand @relative/path file mentions safely inside workspaceDir with size caps. */
export function expandAtFileMentions(prompt: string, workspaceDir: string): { text: string; attached: string[] } {
  const root = path.resolve(workspaceDir);
  const matches = Array.from(prompt.matchAll(/(?:^|\s)@([A-Za-z0-9_./\\-]+)/g));
  if (matches.length === 0) return { text: prompt, attached: [] };

  const attached: string[] = [];
  const blocks: string[] = [];
  let totalBytes = 0;
  const seen = new Set<string>();

  for (const m of matches) {
    const rawRel = m[1].replace(/[.,;:!?)]+$/, "");
    if (!rawRel || seen.has(rawRel)) continue;
    const candidate = path.resolve(root, rawRel);
    const rel = path.relative(root, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    try {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      const buf = fs.readFileSync(candidate);
      if (buf.includes(0)) continue; // skip binary
      const content = buf.toString("utf8").slice(0, 24_000);
      if (totalBytes + content.length > 64_000) continue;
      totalBytes += content.length;
      seen.add(rawRel);
      const normRel = rel.replace(/\\/g, "/");
      attached.push(normRel);
      blocks.push(`<file path="${normRel}">\n${content}\n</file>`);
    } catch {
      /* skip unreadable */
    }
  }

  if (blocks.length === 0) return { text: prompt, attached: [] };
  return {
    text: `${prompt}\n\nAttached files:\n${blocks.join("\n\n")}`,
    attached
  };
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

export async function resolveLatestSessionForCwd(client: BabelClient, workspaceDir: string): Promise<string | null> {
  const sessions = (await client.listSessions()).filter((s) => !s.archivedAt);
  const norm = path.resolve(workspaceDir).toLowerCase();
  const sameDir = sessions.find((s) => path.resolve(s.workspaceDir || "").toLowerCase() === norm);
  return sameDir?.id ?? sessions[0]?.id ?? null;
}

export async function resolveDefaultPermissionMode(client: BabelClient, workspaceDir: string): Promise<PermissionMode> {
  try {
    const [profile, projects] = await Promise.all([client.getProfile(), client.listProjects()]);
    const norm = path.resolve(workspaceDir).toLowerCase();
    const matched = projects.find((p) => path.resolve(p.rootDir || "").toLowerCase() === norm);
    if (matched?.defaultPermissionMode) return matched.defaultPermissionMode;
    const pMode = profile.permissionMode;
    if (pMode === "review" || pMode === "ask" || pMode === "auto" || pMode === "full") return pMode;
  } catch {
    /* fallback */
  }
  return "ask";
}

function writeJsonLine(obj: unknown, asciiSafe = !process.stdout.isTTY): void {
  const raw = JSON.stringify(obj);
  const out = asciiSafe ? raw.replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`) : raw;
  process.stdout.write(`${out}\n`);
}

function writePrettyJson(obj: unknown, asciiSafe = !process.stdout.isTTY): void {
  const raw = JSON.stringify(obj, null, 2);
  const out = asciiSafe ? raw.replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`) : raw;
  process.stdout.write(`${out}\n`);
}

/**
 * Resolves the --output-schema value: the contents of the file it names when that file exists,
 * otherwise the value itself as inline JSON. The result must be a JSON object.
 */
export function loadOutputSchema(value: string): Record<string, unknown> {
  const filePath = path.resolve(value);
  let isFile = false;
  try {
    isFile = fs.statSync(filePath).isFile();
  } catch {
    isFile = false;
  }

  const text = isFile ? decodeBufferSmart(fs.readFileSync(filePath)) : value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      isFile
        ? `--output-schema file "${value}" does not contain valid JSON: ${detail}`
        : `--output-schema is neither an existing file nor valid inline JSON: ${detail}`
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`--output-schema must be a JSON object describing a JSON Schema.`);
  }
  return parsed as Record<string, unknown>;
}

/** Stop reasons that end a turn before the requested work is done. */
const INCOMPLETE_STOP_REASONS = new Set<string>([
  BABEL_STOP_REASONS.maxToolRounds,
  BABEL_STOP_REASONS.budgetExceeded,
  BABEL_STOP_REASONS.structuredOutputMissing
]);

/**
 * Explains why a turn that ended without an error still counts as incomplete, or returns null
 * when it completed.
 */
export function describeIncompleteTurn(state: {
  sawTerminal: boolean;
  stopReason: string;
  schemaRequested: boolean;
  hasStructuredOutput: boolean;
}): string | null {
  if (!state.sawTerminal) return "Turn did not finish cleanly (missing terminal event).";
  if (state.stopReason === BABEL_STOP_REASONS.budgetExceeded) {
    return "Turn stopped before completion: the budget was reached (budget_exceeded).";
  }
  if (INCOMPLETE_STOP_REASONS.has(state.stopReason)) return `Turn did not finish cleanly (${state.stopReason}).`;
  if (state.schemaRequested && !state.hasStructuredOutput) {
    return "Turn ended without a structured result matching --output-schema.";
  }
  return null;
}

export async function runHeadlessTurn(client: BabelClient, args: ParsedCliArgs): Promise<number> {
  let cliPrompt = args.prompt.trim();
  if (args.promptFile) {
    const pFile = path.resolve(args.promptFile);
    if (!fs.existsSync(pFile)) throw new Error(`Prompt file not found: ${args.promptFile}`);
    const fileContent = decodeBufferSmart(fs.readFileSync(pFile)).trim();
    cliPrompt = cliPrompt ? `${cliPrompt}\n\n${fileContent}` : fileContent;
  }

  const stdinContent = await readPipedStdin({ hasCliPrompt: Boolean(cliPrompt), disabled: args.noStdin });
  let prompt = cliPrompt && stdinContent ? `${cliPrompt}\n\n${stdinContent}` : cliPrompt || stdinContent;
  if (!prompt) {
    throw new Error(`Missing prompt. Example: babel run "Explain src/index.ts" --model fable  (or pipe via stdin / --prompt-file)`);
  }

  const workspaceDir = path.resolve(args.cwd || process.cwd());
  const expanded = expandAtFileMentions(prompt, workspaceDir);
  prompt = expanded.text;
  if (args.redactSecrets) {
    prompt = redactSecrets(prompt).redacted;
  }

  const outputSchema = args.outputSchema !== undefined ? loadOutputSchema(args.outputSchema) : undefined;
  if (outputSchema !== undefined || args.maxBudgetUsd !== undefined || args.maxBudgetTokens !== undefined) {
    // An older daemon would accept the request and ignore the guardrail, so its support is confirmed first.
    const { manifest } = await client.bootstrap();
    if (manifest.features?.turnGuardrails !== true) {
      throw new Error(
        "The connected Babel daemon does not support --output-schema, --max-budget-usd or --max-budget-tokens. Restart it on the current build and retry."
      );
    }
  }

  const isResuming = Boolean(args.session?.trim() || args.continueLatest);
  let sessionId = args.session?.trim() || "";
  if (!sessionId && args.continueLatest) {
    const latest = await resolveLatestSessionForCwd(client, workspaceDir);
    if (!latest) throw new Error("No previous conversation found to --continue.");
    sessionId = latest;
  }

  let effectiveModelId: string | undefined = args.model ? await resolveEffectiveModel(client, args.model) : undefined;
  let effectiveEffort: EffortLevel | undefined = args.effort;
  let effectiveMode: PermissionMode | undefined = args.mode ?? (args.noTools ? "review" : undefined);
  let effectiveNodeId: string | undefined;
  if (args.node) {
    if (args.node.toLowerCase() === "local") {
      effectiveNodeId = "local";
    } else {
      const targetNode = await resolveNodeHint(client, args.node);
      if (!targetNode) throw new Error(`Babel Node "${args.node}" not found. Run "babel nodes" to see paired machines.`);
      effectiveNodeId = targetNode.id;
    }
  }

  let effectiveWorkspaceDir = workspaceDir;
  let worktreeInfo: { created: boolean; worktreeDir: string; branch: string | null; baseSha: string | null } | null = null;

  if (isResuming) {
    const existing = await client.getSessionMessages(sessionId);
    if (!existing.session) throw new Error(`Session "${sessionId}" not found.`);
    effectiveWorkspaceDir = existing.session.workspaceDir || workspaceDir;
    if (!effectiveModelId) effectiveModelId = existing.session.modelId;
    if (!effectiveNodeId) effectiveNodeId = existing.session.nodeId;
    if (args.worktree && !args.json && !args.streamJson) {
      process.stderr.write(`${ce.warn("Note:")} --worktree only applies when starting a new session; ignored on --resume.\n`);
    }
  } else {
    const createModel = effectiveModelId ?? (await resolveEffectiveModel(client));
    effectiveModelId = createModel;
    const createMode = effectiveMode ?? (await resolveDefaultPermissionMode(client, workspaceDir));
    effectiveMode = createMode;
    const createEffort = effectiveEffort ?? "high";
    effectiveEffort = createEffort;
    const createNode = effectiveNodeId ?? "local";
    effectiveNodeId = createNode;

    const created = await client.createSession({
      title: args.title || prompt.replace(/\s+/g, " ").slice(0, 56),
      workspaceDir,
      modelId: createModel,
      nodeId: createNode,
      effort: createEffort,
      permissionMode: createMode,
      worktree: args.worktree,
      worktreeOptional: args.worktreeOptional
    });
    sessionId = created.session.id;
    worktreeInfo = created.worktree ?? null;
    if (worktreeInfo?.created) effectiveWorkspaceDir = worktreeInfo.worktreeDir;
  }

  const startedAt = Date.now();
  const structured = args.json || args.streamJson;
  const spinner = !structured && !args.quiet ? createSpinner(`${prettifyModel(effectiveModelId || "")} · connecting...`) : null;
  const mdStream = !structured && !args.quiet ? createMarkdownStream() : null;

  if (args.streamJson) {
    writeJsonLine({
      type: "babel.init",
      schema: "babel.run/v1",
      sessionId,
      modelId: effectiveModelId,
      nodeId: effectiveNodeId ?? "local",
      workspaceDir: effectiveWorkspaceDir,
      worktree: worktreeInfo
    });
  }

  let runtime = "";
  let streamedText = "";
  let finalResultText = "";
  let thinking = "";
  let stopReason = "";
  let structuredOutput: unknown;
  let sawTerminal = false;
  let aborted = false;
  let errorMsg: string | null = null;
  let usage: Record<string, unknown> = {};
  const toolCalls: Array<{ callId: string; name: string; inputSummary: string; ok?: boolean; durationMs?: number }> = [];
  let wroteText = false;

  const ctrl = new AbortController();
  let timeoutHandle: NodeJS.Timeout | null = null;
  if (args.timeoutSec) {
    timeoutHandle = setTimeout(() => {
      errorMsg = `Timed out after ${args.timeoutSec}s.`;
      ctrl.abort();
      void client.abortSession(sessionId);
    }, args.timeoutSec * 1000);
  }

  let abortPromise: Promise<void> | null = null;
  const handleSignal = () => {
    aborted = true;
    spinner?.stop(ce.warn("Aborting turn..."));
    ctrl.abort();
    abortPromise = client.abortSession(sessionId);
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  try {
    await client.streamTurn(
      sessionId,
      {
        prompt,
        // On resume, pass ONLY flags the user explicitly supplied so existing session settings stay intact
        modelId: isResuming ? (args.model ? effectiveModelId : undefined) : effectiveModelId,
        effort: isResuming ? args.effort : effectiveEffort,
        permissionMode: isResuming ? (args.mode ?? (args.noTools ? "review" : undefined)) : effectiveMode,
        nodeId: isResuming ? (args.node ? effectiveNodeId : undefined) : effectiveNodeId,
        enableTools: !args.noTools,
        maxToolRounds: args.maxRounds,
        timeoutMs: args.timeoutSec ? args.timeoutSec * 1000 : undefined,
        allowWithFindings: args.allowSecrets,
        outputSchema,
        maxBudgetUsd: args.maxBudgetUsd,
        maxBudgetTokens: args.maxBudgetTokens
      },
      (ev) => {
        if (args.streamJson) {
          writeJsonLine(ev);
        }

        if (ev.type === "message.saved") {
          sawTerminal = true;
          return;
        }
        const e = ev as NormalizedAgentEvent;

        if (e.type === "session.init") {
          runtime = e.runtime;
          spinner?.update(`${prettifyModel(effectiveModelId || e.model)} (${e.runtime}) · thinking...`);
          return;
        }
        if (e.type === "status") {
          if (e.status === "connecting") spinner?.update(`${prettifyModel(effectiveModelId || "")} · ${e.detail || "connecting..."}`);
          else if (e.status === "thinking") spinner?.update(`${prettifyModel(effectiveModelId || "")} · reasoning...`);
          else if (e.status === "running_tool") spinner?.update(`running ${e.detail || "tool"}...`);
          return;
        }
        if (e.type === "thinking.delta") {
          thinking += e.text;
          if (!structured && !args.quiet && args.showThinking) {
            spinner?.stop();
            process.stderr.write(ce.dim(ce.italic(e.text)));
          }
          return;
        }
        if (e.type === "tool.start") {
          toolCalls.push({ callId: e.callId, name: e.name, inputSummary: e.inputSummary });
          if (!structured && !args.quiet) {
            mdStream?.flush();
            spinner?.stop();
            if (wroteText) {
              process.stdout.write("\n");
              wroteText = false;
            }
            process.stderr.write(`${ce.accent("▸")} ${ce.bold(e.name)} ${ce.muted(e.inputSummary.slice(0, 96))}\n`);
            spinner?.start(`running ${e.name}...`);
          }
          return;
        }
        if (e.type === "tool.end") {
          const found = toolCalls.find((t) => t.callId === e.callId);
          if (found) {
            found.ok = e.ok;
            found.durationMs = e.durationMs;
          }
          if (!structured && !args.quiet) {
            spinner?.stop();
            const mark = e.ok ? ce.success("✓") : ce.danger("✗");
            const dur = e.durationMs !== undefined ? ce.muted(` ${formatDuration(e.durationMs)}`) : "";
            process.stderr.write(`  ${mark} ${ce.muted(e.name)}${dur}\n`);
            spinner?.start(`${prettifyModel(effectiveModelId || "")} · thinking...`);
          }
          return;
        }
        if (e.type === "subagent.progress") {
          if (!structured && !args.quiet) {
            spinner?.stop();
            const glyph = e.status === "done" ? ce.success("◈") : e.status === "error" ? ce.danger("◈") : ce.spark("◈");
            process.stderr.write(`${glyph} ${ce.spark(`[${e.nodeName}]`)} ${ce.muted(e.detail.slice(0, 110))}\n`);
          }
          return;
        }
        if (e.type === "text.delta") {
          streamedText += e.text;
          if (!structured && !args.quiet) {
            spinner?.stop();
            mdStream?.push(e.text);
            wroteText = true;
          }
          return;
        }
        if (e.type === "usage.update") {
          usage = {
            inputTokens: e.inputTokens,
            outputTokens: e.outputTokens,
            // Reported as numbers whenever usage is: a runtime that names no cache figures read and
            // wrote none.
            cacheReadTokens: e.cacheReadTokens ?? 0,
            cacheWriteTokens: e.cacheWriteTokens ?? 0,
            costUsd: e.costUsd,
            ttftMs: e.ttftMs,
            durationMs: e.durationMs
          };
          return;
        }
        if (e.type === "turn.complete") {
          sawTerminal = true;
          stopReason = e.stopReason;
          if (e.resultText) finalResultText = e.resultText;
          if (e.structuredOutput !== undefined) structuredOutput = e.structuredOutput;
          return;
        }
        if (e.type === "error") {
          errorMsg = e.message;
        }
      },
      ctrl.signal
    );
  } catch (err) {
    if (!aborted && !errorMsg) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    if (abortPromise) await abortPromise;
    spinner?.stop();
    mdStream?.flush();
  }

  let wtDiff: WorktreeDiffResult["structured"] | null = null;
  if (worktreeInfo?.created) {
    try {
      const d = await client.getWorktreeDiff(worktreeInfo.worktreeDir, worktreeInfo.baseSha);
      wtDiff = d.structured;
    } catch {
      /* best effort */
    }
  }

  const durationMs = Date.now() - startedAt;
  const result = finalResultText || streamedText;
  const incompleteReason =
    aborted || errorMsg
      ? null
      : describeIncompleteTurn({
          sawTerminal,
          stopReason,
          schemaRequested: outputSchema !== undefined,
          hasStructuredOutput: structuredOutput !== undefined
        });
  const isIncomplete = incompleteReason !== null;
  const status: "completed" | "incomplete" | "aborted" | "error" = aborted
    ? "aborted"
    : errorMsg
      ? "error"
      : isIncomplete
        ? "incomplete"
        : "completed";
  const exitCode = status === "completed" ? 0 : status === "aborted" ? 130 : status === "incomplete" ? 2 : 1;

  const envelope = {
    schema: "babel.run/v1",
    ok: status === "completed",
    status,
    exitCode,
    sessionId,
    model: { id: effectiveModelId || "", runtime },
    modelId: effectiveModelId || "",
    runtime,
    node: effectiveNodeId ?? "local",
    workspace: {
      dir: effectiveWorkspaceDir,
      worktree: worktreeInfo?.created
        ? {
            branch: worktreeInfo.branch,
            dir: worktreeInfo.worktreeDir,
            baseSha: wtDiff?.baseSha ?? worktreeInfo.baseSha,
            headSha: wtDiff?.headSha ?? null,
            changedFiles: wtDiff?.changedFiles ?? []
          }
        : null
    },
    result,
    text: streamedText || result,
    structuredOutput,
    thinking: args.showThinking ? thinking : undefined,
    toolCalls,
    usage,
    stopReason,
    durationMs,
    error: errorMsg ?? incompleteReason
  };

  if (args.json) {
    writePrettyJson(envelope);
    return exitCode;
  }

  if (args.streamJson) {
    writeJsonLine({ type: "babel.result", ...envelope });
    return exitCode;
  }

  if (args.quiet) {
    if (result) process.stdout.write(result.endsWith("\n") ? result : `${result}\n`);
    if (errorMsg) process.stderr.write(`${ce.danger("Error:")} ${errorMsg}\n`);
    return exitCode;
  }

  if (wroteText && !streamedText.endsWith("\n")) {
    process.stdout.write("\n");
  }
  // The accepted result is streamed as text only when the model wrote nothing else.
  if (structuredOutput !== undefined && streamedText.trim() !== finalResultText.trim()) {
    process.stdout.write(`${JSON.stringify(structuredOutput, null, 2)}\n`);
  }

  if (errorMsg) {
    process.stderr.write(`${ce.danger("Error:")} ${errorMsg}\n`);
    return exitCode;
  }
  if (isIncomplete) {
    process.stderr.write(`${ce.warn("Warning:")} ${envelope.error}\n`);
  }

  const bits = [
    prettifyModel(effectiveModelId || ""),
    runtime || null,
    formatDuration(durationMs),
    typeof usage.outputTokens === "number" && usage.outputTokens > 0 ? `${usage.outputTokens} tok` : null,
    typeof usage.costUsd === "number" && usage.costUsd > 0 ? `$${usage.costUsd.toFixed(4)}` : null,
    worktreeInfo?.branch ? `branch:${worktreeInfo.branch}` : null,
    wtDiff && wtDiff.changedFiles.length > 0 ? `${wtDiff.changedFiles.length} file(s)` : null,
    `session:${sessionId}`
  ].filter(Boolean);
  process.stderr.write(`\n${ce.subtle(bits.join(" · "))}\n`);

  return exitCode;
}

/**
 * Supports Windows-safe key=value syntax ("role=Architect,model=opus,task=Design plan")
 * as well as pipe syntax ("Architect|opus|Design plan").
 */
export function parseAgentSpec(
  raw: string,
  fallbackPrompt: string,
  defaults: { worktree: boolean; worktreeOptional: boolean; nodeId?: string; enableTools?: boolean }
): SwarmWorkerSpec {
  const trimmed = raw.trim();
  if (/^role=/i.test(trimmed)) {
    const fields: Record<string, string> = {};
    // Parse role=...,model=...,worktree=true,task=... (task consumes remainder cleanly)
    const taskIdx = trimmed.search(/,\s*task=/i);
    const head = taskIdx >= 0 ? trimmed.slice(0, taskIdx) : trimmed;
    const taskVal = taskIdx >= 0 ? trimmed.slice(taskIdx).replace(/^,\s*task=/i, "").trim() : "";
    for (const pair of head.split(",")) {
      const eq = pair.indexOf("=");
      if (eq > 0) fields[pair.slice(0, eq).trim().toLowerCase()] = pair.slice(eq + 1).trim();
    }
    return {
      role: fields.role || "Worker",
      model: fields.model || undefined,
      prompt: taskVal || fallbackPrompt,
      worktree: fields.worktree ? fields.worktree === "true" : defaults.worktree,
      worktreeOptional: defaults.worktreeOptional,
      nodeId: fields.node || defaults.nodeId,
      enableTools: defaults.enableTools
    };
  }

  const parts = trimmed.split("|").map((s) => s.trim());
  if (parts.length >= 3) {
    return {
      role: parts[0] || "Worker",
      model: parts[1] || undefined,
      prompt: parts.slice(2).join(" | "),
      worktree: defaults.worktree,
      worktreeOptional: defaults.worktreeOptional,
      nodeId: defaults.nodeId,
      enableTools: defaults.enableTools
    };
  }
  if (parts.length === 2) {
    return {
      role: parts[0] || "Worker",
      model: parts[1] || undefined,
      prompt: fallbackPrompt,
      worktree: defaults.worktree,
      worktreeOptional: defaults.worktreeOptional,
      nodeId: defaults.nodeId,
      enableTools: defaults.enableTools
    };
  }
  return {
    role: parts[0] || "Worker",
    prompt: fallbackPrompt,
    worktree: defaults.worktree,
    worktreeOptional: defaults.worktreeOptional,
    nodeId: defaults.nodeId,
    enableTools: defaults.enableTools
  };
}

export async function runSwarmCommand(client: BabelClient, args: ParsedCliArgs): Promise<number> {
  let goal = args.prompt.trim();
  if (args.promptFile) {
    const pFile = path.resolve(args.promptFile);
    if (!fs.existsSync(pFile)) throw new Error(`Prompt file not found: ${args.promptFile}`);
    const content = decodeBufferSmart(fs.readFileSync(pFile)).trim();
    goal = goal ? `${goal}\n\n${content}` : content;
  }

  const workspaceDir = path.resolve(args.cwd || process.cwd());
  const effort: EffortLevel = args.effort ?? "high";
  const permissionMode: PermissionMode = args.mode ?? (args.noTools ? "review" : "auto");
  const targetNode = await resolveNodeHint(client, args.node);
  if (args.node && args.node.toLowerCase() !== "local" && !targetNode) {
    throw new Error(`Babel Node "${args.node}" not found.`);
  }
  const nodeId = targetNode?.id ?? "local";

  let workers: SwarmWorkerSpec[] = [];
  let staged = args.staged;

  if (args.agentsFile) {
    const af = path.resolve(args.agentsFile);
    if (!fs.existsSync(af)) throw new Error(`Agents file not found: ${args.agentsFile}`);
    const parsed = JSON.parse(fs.readFileSync(af, "utf8")) as SwarmWorkerSpec[];
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("Agents file must contain a non-empty JSON array.");
    workers = parsed.map((w) => ({
      ...w,
      worktree: w.worktree ?? args.worktree,
      worktreeOptional: args.worktreeOptional,
      nodeId: w.nodeId ?? nodeId,
      enableTools: args.noTools ? false : w.enableTools
    }));
  } else if (args.agents.length > 0) {
    workers = args.agents.map((a) =>
      parseAgentSpec(a, goal, {
        worktree: args.worktree,
        worktreeOptional: args.worktreeOptional,
        nodeId,
        enableTools: !args.noTools
      })
    );
  } else if (args.modelsList.length > 0) {
    if (!goal) throw new Error(`Missing swarm goal for --models.`);
    workers = args.modelsList.map((m, idx) => ({
      role: `Agent ${idx + 1} (${m})`,
      model: m,
      prompt: goal,
      worktree: args.worktree,
      worktreeOptional: args.worktreeOptional,
      nodeId,
      enableTools: !args.noTools
    }));
  } else if (goal) {
    const preset = args.preset ?? "build";
    if (preset === "review") {
      workers = [
        { role: "Security Reviewer", model: "opus", prompt: `Perform a strict security audit for:\n${goal}`, permissionMode: "review", nodeId, enableTools: !args.noTools },
        { role: "Architecture Reviewer", model: "fable", prompt: `Review architecture, edge cases, and maintainability for:\n${goal}`, permissionMode: "review", nodeId, enableTools: !args.noTools },
        { role: "Performance Reviewer", model: "gpt-6.2", prompt: `Identify bottlenecks, race conditions, and test gaps for:\n${goal}`, permissionMode: "review", nodeId, enableTools: !args.noTools }
      ];
    } else if (preset === "research") {
      workers = [
        { role: "Codebase Analyst", model: "sonnet", prompt: `Map relevant files and current behavior in this workspace for:\n${goal}`, permissionMode: "review", nodeId, enableTools: !args.noTools },
        { role: "Solution Designer", model: "opus", prompt: `Design the cleanest technical approach and tradeoffs for:\n${goal}`, permissionMode: "review", nodeId, enableTools: !args.noTools }
      ];
    } else {
      // Staged build pipeline: Architect -> Implementer -> Reviewer
      staged = true;
      workers = [
        { role: "Architect", model: "opus", prompt: `Analyze the workspace and design the minimal, cleanest implementation plan for:\n${goal}`, permissionMode: "review", nodeId, enableTools: !args.noTools },
        { role: "Implementer", model: "fable", prompt: `Implement the concrete code changes following the plan for:\n${goal}`, worktree: args.worktree, worktreeOptional: args.worktreeOptional, permissionMode, nodeId, enableTools: !args.noTools },
        { role: "Reviewer", model: "sonnet", prompt: `Inspect the implementation for regressions, bugs, and missing tests for:\n${goal}`, permissionMode: "review", nodeId, enableTools: !args.noTools }
      ];
    }
  } else {
    throw new Error(
      `Missing swarm goal. Example:\n  babel swarm "Audit auth & perf" --models "opus,fable,gpt-6.2"\n  babel swarm "Build API" --agent "role=Architect,model=opus,task=Design plan" --agent "role=Coder,model=fable,task=Implement it"`
    );
  }

  const structured = args.json || args.streamJson;
  const mdStream = !structured && !args.quiet ? createMarkdownStream() : null;

  if (args.streamJson) {
    writeJsonLine({ type: "babel.init", schema: "babel.swarm/v1", goal, workerCount: workers.length, staged });
  } else if (!structured && !args.quiet) {
    process.stderr.write(
      `${ce.spark("◈")} ${ce.bold("Babel Swarm")} ${ce.muted(`(${workers.length} ${staged ? "staged" : "parallel"} agents · ${client.mode})`)}\n`
    );
  }

  const ctrl = new AbortController();
  let aborted = false;
  const onSig = () => {
    aborted = true;
    ctrl.abort();
    if (!structured) process.stderr.write(`\n${ce.warn("Swarm aborted (Ctrl+C).")}\n`);
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);

  let finalPayload: Record<string, unknown> | null = null;
  let synthStarted = false;
  let synthText = "";
  let errorMsg: string | null = null;

  try {
    await client.streamSwarm(
      {
        goal: goal || "Multi-agent execution",
        workspaceDir,
        coordinatorModel: args.model,
        workers,
        synthesize: !args.noSynth,
        staged,
        effort,
        permissionMode,
        timeoutMs: args.timeoutSec ? args.timeoutSec * 1000 : undefined,
        maxToolRounds: args.maxRounds
      },
      (ev) => {
        if (args.streamJson) {
          writeJsonLine(ev);
          if (ev.type === "swarm.complete") finalPayload = ev;
          if (ev.type === "error") errorMsg = String(ev.message ?? "Swarm error");
          return;
        }
        if (args.json) {
          if (ev.type === "swarm.complete") finalPayload = ev;
          if (ev.type === "error") errorMsg = String(ev.message ?? "Swarm error");
          return;
        }

        if (ev.type === "worker.start") {
          if (!args.quiet) {
            process.stderr.write(
              `  ${ce.accent("●")} ${ce.bold(String(ev.role))} ${ce.muted(`(${String(ev.model)}${ev.worktree ? " · worktree" : ""})`)} started\n`
            );
          }
        } else if (ev.type === "worker.progress") {
          if (!args.quiet) {
            process.stderr.write(`    ${ce.subtle("↳")} ${ce.muted(`[${String(ev.role)}] ${String(ev.detail ?? "").slice(0, 100)}`)}\n`);
          }
        } else if (ev.type === "worker.done") {
          if (!args.quiet) {
            const mark = ev.ok ? ce.success("✓") : ce.danger("✗");
            const branchNote = ev.branch ? ` · branch:${String(ev.branch)}` : "";
            process.stderr.write(
              `  ${mark} ${ce.bold(String(ev.role))} ${ce.muted(`${prettifyModel(String(ev.modelId ?? ""))} · ${formatDuration(Number(ev.durationMs ?? 0))}${branchNote}`)}\n`
            );
          }
        } else if (ev.type === "coordinator.start") {
          synthStarted = true;
          if (!args.quiet) {
            process.stderr.write(
              `\n${ce.spark("◆")} ${ce.bold("Coordinator Synthesis")} ${ce.muted(`(${prettifyModel(String(ev.modelId ?? ""))})`)}\n\n`
            );
          }
        } else if (ev.type === "coordinator.delta") {
          const chunk = String(ev.text ?? "");
          synthText += chunk;
          if (args.quiet) process.stdout.write(chunk);
          else mdStream?.push(chunk);
        } else if (ev.type === "swarm.complete") {
          finalPayload = ev;
          mdStream?.flush();
          if (synthStarted) {
            if (!synthText.endsWith("\n")) process.stdout.write("\n");
          } else if (Array.isArray(ev.workers)) {
            for (const w of ev.workers as Array<Record<string, unknown>>) {
              const header = `\n### ${String(w.role)} (${prettifyModel(String(w.modelId ?? ""))})\n\n`;
              const body = `${String(w.ok ? w.text : w.error)}\n`;
              if (args.quiet) process.stdout.write(body);
              else {
                const m = createMarkdownStream();
                m.push(header + body);
                m.flush();
              }
            }
          }
          if (ev.synthesisError && !args.quiet) {
            process.stderr.write(`${ce.warn("Synthesis error:")} ${String(ev.synthesisError)}\n`);
          }
        } else if (ev.type === "error") {
          errorMsg = String(ev.message ?? "Swarm error");
        }
      },
      ctrl.signal
    );
  } catch (err) {
    if (!aborted) errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
    mdStream?.flush();
  }

  const completedPayload = finalPayload as Record<string, unknown> | null;
  const swarmOk = !aborted && !errorMsg && Boolean(completedPayload?.ok);
  const exitCode = aborted ? 130 : swarmOk ? 0 : 1;
  const envelope = {
    schema: "babel.swarm/v1",
    ok: swarmOk,
    status: aborted ? "aborted" : swarmOk ? "completed" : "error",
    exitCode,
    ...(completedPayload ?? { goal, workers: [], synthesis: null, synthesisError: null }),
    error: errorMsg
  };

  if (args.json) {
    writePrettyJson(envelope);
    return exitCode;
  }
  if (args.streamJson) {
    writeJsonLine({ type: "babel.result", ...envelope });
    return exitCode;
  }
  if (errorMsg) {
    process.stderr.write(`${ce.danger("Error:")} ${errorMsg}\n`);
  }
  return exitCode;
}
