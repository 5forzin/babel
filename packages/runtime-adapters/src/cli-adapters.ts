import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { AdapterRunInput, AdapterRunResult } from "./types.js";

function findBinaryOnPath(names: string[], extraCandidates: string[] = []): string | null {
  for (const candidate of extraCandidates) {
    if (candidate && fs.existsSync(candidate)) return path.resolve(candidate);
  }
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  for (const name of names) {
    try {
      const out = execFileSync(cmd, [name], {
        encoding: "utf8",
        timeout: 2500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      });
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const preferred =
        process.platform === "win32"
          ? lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) ?? lines[0]
          : lines[0];
      if (preferred && fs.existsSync(preferred)) return path.resolve(preferred);
    } catch {
      // ignore
    }
  }
  return null;
}

const cliDetectCache = new Map<
  string,
  { checkedAt: number; result: { available: boolean; version: string; binaryPath: string | null } }
>();

export function detectCliBinary(
  cli: "claude" | "codex" | "opencode",
  explicitPath?: string
): { available: boolean; version: string; binaryPath: string | null } {
  const cacheKey = `${cli}::${explicitPath?.trim() || ""}`;
  const cached = cliDetectCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < 30_000) {
    return cached.result;
  }

  const home = os.homedir();
  const extras: string[] = [];
  if (explicitPath?.trim()) extras.push(explicitPath.trim());
  if (cli === "claude") {
    if (process.platform === "win32") {
      extras.push(
        path.join(home, ".local", "bin", "claude.exe"),
        path.join(home, "AppData", "Local", "Programs", "claude", "claude.exe")
      );
    } else {
      extras.push(path.join(home, ".local", "bin", "claude"), "/usr/local/bin/claude");
    }
  }

  const bin = findBinaryOnPath([cli], extras);
  if (!bin) {
    const res = { available: false, version: "not-installed", binaryPath: null };
    cliDetectCache.set(cacheKey, { checkedAt: Date.now(), result: res });
    return res;
  }

  try {
    const out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 3500, windowsHide: true });
    const match = out.match(/(\d+\.\d+\.\d+)/);
    const res = { available: true, version: match?.[1] ?? out.trim().slice(0, 32), binaryPath: bin };
    cliDetectCache.set(cacheKey, { checkedAt: Date.now(), result: res });
    return res;
  } catch {
    const res = { available: true, version: "installed", binaryPath: bin };
    cliDetectCache.set(cacheKey, { checkedAt: Date.now(), result: res });
    return res;
  }
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        process.kill(pid, "SIGTERM");
      }
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

export async function runClaudeCliTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
  const detected = detectCliBinary("claude", input.cliBinaryPath);
  if (!detected.binaryPath) {
    throw new Error("Claude Code CLI was not found on this machine.");
  }

  const normalizedCwd = path.resolve(input.workspaceDir);
  const modelToSend = input.upstreamModelId || input.modelId;
  const args: string[] = [
    "--print",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", modelToSend
  ];
  if (input.effort) {
    args.push("--effort", input.effort);
  }
  if (input.runtimeSessionId) {
    args.push("--resume", input.runtimeSessionId);
  }
  if (input.systemContext?.trim()) {
    // Cap appended system prompt length safely for Windows CreateProcess limits
    args.push("--append-system-prompt", input.systemContext.trim().slice(0, 8000));
  }
  if (input.enableTools === false) {
    args.push(
      "--permission-mode",
      "dontAsk",
      "--disallowedTools",
      "Bash,PowerShell,Edit,Write,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch,Task,Agent,Skill,ToolSearch"
    );
  } else if (input.permissionMode === "review") {
    // True read-only review mode (never enters interactive plan mode requiring ExitPlanMode)
    args.push("--permission-mode", "dontAsk", "--disallowedTools", "Edit,Write,NotebookEdit,Bash,PowerShell");
  } else {
    const cliPerm = input.permissionMode === "full" ? "bypassPermissions" : "acceptEdits";
    args.push("--permission-mode", cliPerm);
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("ELECTRON_")) delete childEnv[key];
  }
  if (input.baseUrl) {
    // Claude Code CLI appends /v1/messages itself, so strip any OpenAI-style /v1 suffix
    const cleanBase = input.baseUrl
      .trim()
      .replace(/\/v1(\/(messages|chat\/completions))?\/?$/i, "")
      .replace(/\/+$/, "");
    if (cleanBase) childEnv.ANTHROPIC_BASE_URL = cleanBase;
  }
  if (input.apiKey) childEnv.ANTHROPIC_AUTH_TOKEN = input.apiKey;
  if (input.caCertPath) childEnv.NODE_EXTRA_CA_CERTS = input.caCertPath;

  // If continuing a conversation that started on a different model/runtime, carry prior turns into stdin
  let promptToSend = input.prompt;
  if (!input.runtimeSessionId && input.history && input.history.length > 0) {
    const recent = input.history
      .slice(-10)
      .filter((m) => m.content.trim())
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.trim().slice(0, 3000)}`)
      .join("\n\n");
    if (recent) {
      promptToSend = `Prior conversation context:\n${recent}\n\nCurrent user message:\n${input.prompt}`;
    }
  }

  const startedAt = Date.now();
  let firstTokenAt: number | undefined;
  let sawThinkingStatus = false;
  let sawStreamingStatus = false;
  let needParagraphBreak = false;
  let runtimeSessionId: string | undefined;
  let streamedText = "";
  let streamedThinking = "";
  let finalText = "";
  let stopReason = "end_turn";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd: number | undefined;
  let ttftMs: number | undefined;
  let durationMs: number | undefined;
  let sawResult = false;
  let isError = false;
  let errorMessage: string | undefined;
  let stderrBuffer = "";
  const activeTools = new Map<string, { name: string; startedAt: number }>();

  input.onEvent({ type: "status", status: "connecting", detail: `Starting Claude CLI (${modelToSend})` });

  return new Promise<AdapterRunResult>((resolve, reject) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(detected.binaryPath!);
    const spawnCmd = isWinBatch ? (process.env.ComSpec || "cmd.exe") : detected.binaryPath!;
    const spawnArgs = isWinBatch ? ["/d", "/s", "/c", detected.binaryPath!, ...args] : args;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: normalizedCwd,
      env: childEnv,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const onAbort = () => killProcessTree(child);
    if (input.signal) {
      if (input.signal.aborted) {
        killProcessTree(child);
        return reject(new Error("Execution aborted by user."));
      }
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrBuffer = (stderrBuffer + chunk).slice(-16384);
    });

    child.stdout.setEncoding("utf8");
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.replace(/\r$/, "").trim();
      if (!trimmed.startsWith("{")) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.session_id === "string") runtimeSessionId = msg.session_id;

      if (msg.type === "system" && msg.subtype === "init") {
        input.onEvent({
          type: "session.init",
          sessionId: input.sessionId,
          runtimeSessionId,
          runtime: "claude-code",
          model: typeof msg.model === "string" ? msg.model : input.modelId
        });
        return;
      }

      if (msg.type === "stream_event" && msg.event && typeof msg.event === "object") {
        const ev = msg.event as Record<string, unknown>;
        if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
          const d = ev.delta as Record<string, unknown>;
          if (d.type === "thinking_delta" && typeof d.thinking === "string") {
            if (!firstTokenAt) firstTokenAt = Date.now();
            if (!sawThinkingStatus) {
              sawThinkingStatus = true;
              input.onEvent({ type: "status", status: "thinking", detail: "Reasoning" });
            }
            streamedThinking += d.thinking;
            input.onEvent({ type: "thinking.delta", text: d.thinking });
          } else if (d.type === "text_delta" && typeof d.text === "string") {
            if (!firstTokenAt) firstTokenAt = Date.now();
            if (!sawStreamingStatus) {
              sawStreamingStatus = true;
              input.onEvent({ type: "status", status: "streaming" });
            }
            if (needParagraphBreak && streamedText.length > 0 && !streamedText.endsWith("\n\n")) {
              const sep = streamedText.endsWith("\n") ? "\n" : "\n\n";
              streamedText += sep;
              input.onEvent({ type: "text.delta", text: sep });
            }
            needParagraphBreak = false;
            streamedText += d.text;
            input.onEvent({ type: "text.delta", text: d.text });
          }
        }
        return;
      }

      if (msg.type === "assistant" && msg.message && typeof msg.message === "object") {
        const content = Array.isArray((msg.message as Record<string, unknown>).content)
          ? ((msg.message as Record<string, unknown>).content as Array<Record<string, unknown>>)
          : [];
        for (const b of content) {
          if (b.type === "text" && typeof b.text === "string") finalText = b.text;
          if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
            needParagraphBreak = true;
            if (!activeTools.has(b.id)) {
              activeTools.set(b.id, { name: b.name, startedAt: Date.now() });
              input.onEvent({ type: "status", status: "running_tool", detail: b.name });
              input.onEvent({
                type: "tool.start",
                callId: b.id,
                name: b.name,
                inputSummary: JSON.stringify(b.input ?? {}).slice(0, 120)
              });
            }
          }
        }
        return;
      }

      if (msg.type === "user" && msg.message && typeof msg.message === "object") {
        const content = Array.isArray((msg.message as Record<string, unknown>).content)
          ? ((msg.message as Record<string, unknown>).content as Array<Record<string, unknown>>)
          : [];
        for (const b of content) {
          if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            const meta = activeTools.get(b.tool_use_id);
            input.onEvent({
              type: "tool.end",
              callId: b.tool_use_id,
              name: meta?.name ?? "tool",
              ok: b.is_error !== true,
              durationMs: meta ? Date.now() - meta.startedAt : undefined,
              outputSummary: typeof b.content === "string" ? b.content.slice(0, 240) : undefined
            });
            activeTools.delete(b.tool_use_id);
          }
        }
        return;
      }

      if (msg.type === "result") {
        sawResult = true;
        isError = msg.is_error === true || msg.subtype !== "success";
        if (typeof msg.stop_reason === "string") stopReason = msg.stop_reason;
        if (typeof msg.total_cost_usd === "number") costUsd = msg.total_cost_usd;
        if (typeof msg.ttft_ms === "number") ttftMs = msg.ttft_ms;
        if (typeof msg.duration_ms === "number") durationMs = msg.duration_ms;
        if (msg.usage && typeof msg.usage === "object") {
          const u = msg.usage as Record<string, unknown>;
          if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
          if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
          if (typeof u.cache_read_input_tokens === "number") cacheReadTokens = u.cache_read_input_tokens;
          if (typeof u.cache_creation_input_tokens === "number") cacheWriteTokens = u.cache_creation_input_tokens;
        }
        if (isError) {
          errorMessage = typeof msg.result === "string" ? msg.result : "Claude CLI returned an error.";
        } else {
          const rText = typeof msg.result === "string" ? msg.result : finalText;
          if (!streamedText && rText) {
            streamedText = rText;
            input.onEvent({ type: "text.delta", text: rText });
          }
          const finalOutput = rText || finalText || streamedText;
          input.onEvent({
            type: "usage.update",
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            costUsd,
            ttftMs: ttftMs ?? (firstTokenAt ? firstTokenAt - startedAt : undefined),
            durationMs
          });
          input.onEvent({
            type: "turn.complete",
            stopReason,
            resultText: finalOutput,
            runtimeSessionId
          });
        }
      }
    });

    child.stdin.write(promptToSend, "utf8");
    child.stdin.end();

    child.on("error", (err) => {
      input.signal?.removeEventListener("abort", onAbort);
      rl.close();
      reject(err);
    });

    child.on("close", (code) => {
      input.signal?.removeEventListener("abort", onAbort);
      rl.close();
      if (input.signal?.aborted) return reject(new Error("Execution aborted by user."));
      if (!sawResult) {
        return reject(new Error(stderrBuffer.trim().slice(0, 400) || `Claude CLI exited with code ${code ?? -1}`));
      }
      if (isError) return reject(new Error(errorMessage || "Claude CLI failed."));
      resolve({
        runtime: "claude-code",
        runtimeSessionId,
        text: streamedText || finalText,
        thinking: streamedThinking,
        stopReason,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd,
        ttftMs: ttftMs ?? (firstTokenAt ? firstTokenAt - startedAt : undefined),
        durationMs: durationMs ?? Date.now() - startedAt
      });
    });
  });
}
