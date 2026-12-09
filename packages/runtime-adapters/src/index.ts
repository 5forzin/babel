import { runAnthropicMessagesTurn } from "./anthropic-adapter.js";
import { detectCliBinary, killProcessTree, runClaudeCliTurn } from "./cli-adapters.js";
import { runOpenAiChatTurn } from "./openai-adapter.js";
import type { AdapterRunInput, AdapterRunResult } from "./types.js";

export * from "./types.js";
export * from "./anthropic-adapter.js";
export * from "./openai-adapter.js";
export * from "./cli-adapters.js";
export * from "./workspace-tools.js";
export * from "./tls-fetch.js";

export async function runAgentTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
  if (input.protocol === "cli" || input.runtime === "claude-code") {
    return runClaudeCliTurn(input);
  }
  if (input.protocol === "anthropic" || input.runtime === "anthropic-api") {
    return runAnthropicMessagesTurn(input);
  }
  return runOpenAiChatTurn(input);
}

export { detectCliBinary, killProcessTree };
