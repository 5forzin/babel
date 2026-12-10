import { BABEL_STOP_REASONS, type ProviderProtocol, type RuntimeId } from "@babel-harness/contracts";
import { UnsupportedJsonSchemaError, compileJsonSchema } from "./json-schema.js";
import { SUBMIT_RESULT_TOOL_NAME, createSubmitResultTool, type ToolExecutionContext } from "./tool-executor.js";
import type { AdapterRunInput, AgentToolSpec, TurnUsageAccumulator } from "./types.js";

/**
 * Longest compact output schema handed to the Claude CLI as a `--json-schema` argument. The schema
 * shares the Windows command line (32,767 characters, quotes escaped) with the appended system
 * prompt, so it is bounded well below that limit on every platform.
 */
export const MAX_CLI_OUTPUT_SCHEMA_CHARS = 12_000;

/** Thrown before a turn starts when a guardrail is malformed or the runtime cannot enforce it. */
export class TurnGuardrailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnGuardrailError";
  }
}

export interface TurnGuardrails {
  outputSchema?: unknown;
  maxBudgetUsd?: unknown;
  maxBudgetTokens?: unknown;
}

/** `cli` runtimes run their own tool loop and report USD cost; `http` runtimes are driven by Babel. */
export type GuardrailRuntimeKind = "cli" | "http";

export function resolveGuardrailRuntimeKind(runtime: RuntimeId, protocol: ProviderProtocol): GuardrailRuntimeKind {
  return protocol === "cli" || runtime === "claude-code" ? "cli" : "http";
}

/**
 * Checks the guardrail values on their own, independent of the runtime: the output schema must be
 * an object-rooted schema within the supported subset, and budgets must be positive.
 */
export function assertTurnGuardrailValues(guardrails: TurnGuardrails): void {
  const { outputSchema, maxBudgetUsd, maxBudgetTokens } = guardrails;

  if (outputSchema !== undefined) {
    if (typeof outputSchema !== "object" || outputSchema === null || Array.isArray(outputSchema)) {
      throw new TurnGuardrailError("The output schema must be a JSON object.");
    }
    try {
      compileJsonSchema(outputSchema);
    } catch (err) {
      if (err instanceof UnsupportedJsonSchemaError) {
        throw new TurnGuardrailError(`The output schema cannot be used. ${err.message}`);
      }
      throw err;
    }
    if ((outputSchema as Record<string, unknown>).type !== "object") {
      throw new TurnGuardrailError(
        'The output schema must declare "type": "object" at its root, because a structured result is submitted as a JSON object.'
      );
    }
  }

  if (maxBudgetUsd !== undefined) {
    if (typeof maxBudgetUsd !== "number" || !Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
      throw new TurnGuardrailError("The USD budget (maxBudgetUsd) must be a number greater than 0.");
    }
  }

  if (maxBudgetTokens !== undefined) {
    if (typeof maxBudgetTokens !== "number" || !Number.isSafeInteger(maxBudgetTokens) || maxBudgetTokens <= 0) {
      throw new TurnGuardrailError("The token budget (maxBudgetTokens) must be a positive integer.");
    }
  }
}

/**
 * Checks the guardrail values and that the selected runtime can enforce each of them. A cap that
 * the runtime cannot enforce is refused rather than ignored.
 */
export function assertTurnGuardrails(kind: GuardrailRuntimeKind, guardrails: TurnGuardrails): void {
  assertTurnGuardrailValues(guardrails);

  if (guardrails.maxBudgetUsd !== undefined && kind !== "cli") {
    throw new TurnGuardrailError(
      "USD spend caps require a runtime that reports USD cost, such as the Claude CLI. The selected model runs over an HTTP API that reports token usage only; set a token budget instead (--max-budget-tokens / maxBudgetTokens)."
    );
  }

  if (kind !== "cli") return;

  if (guardrails.maxBudgetTokens !== undefined) {
    throw new TurnGuardrailError(
      "Token budgets are enforced between model requests, which the Claude CLI runtime does not expose. Set a USD budget instead (--max-budget-usd / maxBudgetUsd)."
    );
  }
  if (guardrails.outputSchema !== undefined) {
    const schemaChars = JSON.stringify(guardrails.outputSchema).length;
    if (schemaChars > MAX_CLI_OUTPUT_SCHEMA_CHARS) {
      throw new TurnGuardrailError(
        `The output schema is too large to pass to the Claude CLI on its command line (${schemaChars} characters; the limit is ${MAX_CLI_OUTPUT_SCHEMA_CHARS}).`
      );
    }
  }
}

const STRUCTURED_RESULT_INSTRUCTION = [
  "[Structured Result]",
  `This turn must end with a structured result. When all other work is complete, call the \`${SUBMIT_RESULT_TOOL_NAME}\` tool once with the final answer as its arguments.`,
  "The arguments must satisfy the tool's input schema. If the tool reports validation errors, correct them and call it again.",
  `Do not give the final answer as a normal text reply: only an accepted \`${SUBMIT_RESULT_TOOL_NAME}\` call completes the turn.`
].join("\n");

export interface HttpTurnSetup {
  /** Tools advertised to the model, including the structured-result tool when a schema is set. */
  tools: AgentToolSpec[];
  /** The context to pass to `executeToolCalls` for every round of the turn. */
  toolContext: ToolExecutionContext;
  /** System prompt, with the structured-result instruction appended when a schema is set. */
  systemContext: string;
}

/**
 * Validates the guardrails of an HTTP-runtime turn and derives what both HTTP adapters share: the
 * advertised tool list, the tool execution context and the system prompt.
 */
export function prepareHttpTurn(input: AdapterRunInput): HttpTurnSetup {
  assertTurnGuardrails("http", input);

  const baseTools = input.enableTools === false ? [] : (input.tools ?? []);
  let tools = baseTools;
  let systemContext = input.systemContext?.trim() ?? "";

  if (input.outputSchema) {
    if (baseTools.some((tool) => tool.name === SUBMIT_RESULT_TOOL_NAME)) {
      throw new TurnGuardrailError(
        `A registered tool already uses the reserved name "${SUBMIT_RESULT_TOOL_NAME}", so structured output cannot be requested for this turn.`
      );
    }
    tools = [...baseTools, createSubmitResultTool(input.outputSchema)];
    systemContext = systemContext
      ? `${systemContext}\n\n${STRUCTURED_RESULT_INSTRUCTION}`
      : STRUCTURED_RESULT_INSTRUCTION;
  }

  return {
    tools,
    systemContext,
    toolContext: {
      tools: new Map(tools.map((tool) => [tool.name, tool])),
      onEvent: input.onEvent,
      signal: input.signal,
      hooks: input.toolHooks,
      outputSchema: input.outputSchema
    }
  };
}

/**
 * Decides, between two model requests, whether `maxBudgetTokens` forbids the next one. Throws when
 * the provider reported no usage for the turn so far, because the cap could then never trigger.
 */
export function isTokenBudgetExhausted(
  usage: Pick<TurnUsageAccumulator, "totalTokens">,
  maxBudgetTokens: number | undefined
): boolean {
  if (maxBudgetTokens === undefined) return false;
  if (usage.totalTokens === 0) {
    throw new Error(
      "The provider reported no token usage for this turn, so the token budget cannot be enforced. Remove the budget or select a model whose endpoint reports usage."
    );
  }
  return usage.totalTokens >= maxBudgetTokens;
}

/** Picks the stop reason an HTTP adapter reports once its round loop has ended. */
export function resolveHttpStopReason(outcome: {
  providerStopReason: string;
  roundsExhausted: boolean;
  budgetExhausted: boolean;
  structuredOutputAccepted: boolean;
  outputSchemaRequested: boolean;
}): string {
  if (outcome.structuredOutputAccepted) return BABEL_STOP_REASONS.structuredOutput;
  if (outcome.budgetExhausted) return BABEL_STOP_REASONS.budgetExceeded;
  if (outcome.roundsExhausted) return BABEL_STOP_REASONS.maxToolRounds;
  if (outcome.outputSchemaRequested) return BABEL_STOP_REASONS.structuredOutputMissing;
  return outcome.providerStopReason;
}
