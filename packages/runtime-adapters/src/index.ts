import { runAnthropicMessagesTurn } from "./anthropic-adapter.js";
import { detectCliBinary, killProcessTree, runClaudeCliTurn } from "./cli-adapters.js";
import { resolveGuardrailRuntimeKind } from "./guardrails.js";
import { runOpenAiChatTurn } from "./openai-adapter.js";
import type { AdapterRunInput, AdapterRunResult } from "./types.js";

export * from "./types.js";
export * from "./json-schema.js";
export * from "./tool-executor.js";
export * from "./guardrails.js";
export * from "./context-compaction.js";
export * from "./anthropic-adapter.js";
export * from "./openai-adapter.js";
export * from "./cli-adapters.js";
export * from "./workspace-tools.js";
export * from "./text-edit.js";
export * from "./tls-fetch.js";

export async function runAgentTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
  if (input.runtime === "codex" || input.runtime === "opencode") {
    throw new Error(
      `Runtime "${input.runtime}" is not supported yet. Select a model served by the Claude Code CLI, the Anthropic API, or an OpenAI-compatible endpoint.`
    );
  }
  if (resolveGuardrailRuntimeKind(input.runtime, input.protocol) === "cli") {
    return runClaudeCliTurn(input);
  }
  if (input.protocol === "anthropic" || input.runtime === "anthropic-api") {
    return runAnthropicMessagesTurn(input);
  }
  return runOpenAiChatTurn(input);
}

export { detectCliBinary, killProcessTree };
