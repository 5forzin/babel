import type { NormalizedAgentEvent } from "@babel-harness/contracts";
import { compileJsonSchema, type JsonSchemaIssue, type JsonSchemaValidator } from "./json-schema.js";
import {
  MAX_TOOL_RESULT_CHARS,
  clampHeadTail,
  summarizeToolArgs,
  type AgentToolDiffPreview,
  type AgentToolSpec,
  type ToolCallRequest,
  type ToolExecutionHooks,
  type ToolHookInfo
} from "./types.js";

/** Upper bound on read-only tool calls that execute at the same time within one batch. */
export const MAX_PARALLEL_READ_TOOL_CALLS = 4;

/** Reserved tool through which a model submits its final answer when an output schema is set. */
export const SUBMIT_RESULT_TOOL_NAME = "babel_submit_result";

const ABORT_MESSAGE = "Execution aborted by user.";

/**
 * Everything the seam needs to execute the tool calls of one turn. Create one context per turn and
 * pass the same object for every round: per-turn state, such as whether the first mutation has
 * been prepared, is tracked against the context object.
 */
export interface ToolExecutionContext {
  /** Tools available this turn, keyed by name. */
  tools: ReadonlyMap<string, AgentToolSpec>;
  onEvent: (event: NormalizedAgentEvent) => void;
  signal?: AbortSignal;
  hooks?: ToolExecutionHooks;
  /** When set, `babel_submit_result` calls are validated against this schema inside the seam. */
  outputSchema?: Record<string, unknown>;
}

export interface ToolCallOutcome {
  callId: string;
  name: string;
  ok: boolean;
  /** Tool output bounded by `MAX_TOOL_RESULT_CHARS`, ready to be forwarded to the model. */
  output: string;
}

export interface ToolBatchResult {
  /**
   * Outcomes in the order the model issued the calls. There is one per call unless
   * `structuredOutput` is set: the batch then ends at the accepted submission and any later call
   * is left unexecuted.
   */
  outcomes: ToolCallOutcome[];
  /** The `babel_submit_result` payload that satisfied the output schema, when one was accepted. */
  structuredOutput?: Record<string, unknown>;
}

interface TurnState {
  firstMutationPrepared: boolean;
  validateResult: JsonSchemaValidator | null;
}

const turnStates = new WeakMap<ToolExecutionContext, TurnState>();

function turnStateFor(context: ToolExecutionContext): TurnState {
  let state = turnStates.get(context);
  if (!state) {
    state = {
      firstMutationPrepared: false,
      validateResult: context.outputSchema ? compileJsonSchema(context.outputSchema) : null
    };
    turnStates.set(context, state);
  }
  return state;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Parses the argument text a provider streamed for a tool call. Empty text means no arguments.
 * Text that is not a JSON object is preserved under `raw` and reported through `argsParseError`.
 */
export function parseToolCallArguments(raw: string): Pick<ToolCallRequest, "args" | "argsParseError"> {
  if (!raw.trim()) return { args: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { args: { raw }, argsParseError: describeError(err) };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { args: { raw }, argsParseError: "Tool arguments must be a JSON object." };
  }
  return { args: parsed as Record<string, unknown> };
}

/**
 * Describes the reserved structured-result tool to the model. Its input schema is the requested
 * output schema; calls are intercepted and validated by `executeToolCalls`.
 */
export function createSubmitResultTool(outputSchema: Record<string, unknown>): AgentToolSpec {
  return {
    name: SUBMIT_RESULT_TOOL_NAME,
    description:
      "Submit the final structured result of this turn. Call it once, after all other work is complete, with arguments that satisfy this schema. A rejected submission lists what to correct; an accepted submission ends the turn.",
    inputSchema: outputSchema,
    async execute() {
      return {
        ok: false,
        output: `${SUBMIT_RESULT_TOOL_NAME} is only available in a turn that requests structured output.`
      };
    }
  };
}

function formatSubmitResultRejection(issues: readonly JsonSchemaIssue[], truncated: boolean): string {
  return JSON.stringify(
    {
      accepted: false,
      errors: issues.map((issue) => ({ path: issue.path, message: issue.message })),
      ...(truncated ? { note: `Only the first ${issues.length} issues are listed.` } : {}),
      instruction: `Correct every listed issue and call ${SUBMIT_RESULT_TOOL_NAME} again with the complete result.`
    },
    null,
    2
  );
}

function announceToolCall(call: ToolCallRequest, context: ToolExecutionContext): void {
  context.onEvent({ type: "status", status: "running_tool", detail: call.name });
  context.onEvent({
    type: "tool.start",
    callId: call.callId,
    name: call.name,
    inputSummary: summarizeToolArgs(call.args)
  });
}

function concludeToolCall(
  call: ToolCallRequest,
  context: ToolExecutionContext,
  startedAt: number,
  ok: boolean,
  output: string
): ToolCallOutcome {
  context.onEvent({
    type: "tool.end",
    callId: call.callId,
    name: call.name,
    ok,
    durationMs: Date.now() - startedAt,
    outputSummary: output.slice(0, 400)
  });
  return { callId: call.callId, name: call.name, ok, output: clampHeadTail(output, MAX_TOOL_RESULT_CHARS) };
}

/**
 * Runs the hooks that guard a call and returns the message to report when the call must not be
 * executed, or `null` when it may proceed.
 */
async function resolveBlockReason(
  call: ToolCallRequest,
  tool: AgentToolSpec,
  context: ToolExecutionContext,
  state: TurnState
): Promise<string | null> {
  const hooks = context.hooks;
  const signal = call.signal ?? context.signal;
  const info: ToolHookInfo = { call, tool, signal };

  if (hooks?.beforeToolExecute) {
    try {
      const decision = await hooks.beforeToolExecute(info);
      if (decision && decision.allow === false) {
        const reason = typeof decision.reason === "string" ? decision.reason.trim() : "";
        return reason || `Tool call "${call.name}" was blocked.`;
      }
    } catch (err) {
      return `Tool call "${call.name}" was blocked because its pre-execution check failed: ${describeError(err)}`;
    }
  }

  // Mutating calls run strictly in sequence, so this flag is never raced.
  if (tool.readOnly !== true && hooks?.onBeforeFirstMutation && !state.firstMutationPrepared) {
    try {
      await hooks.onBeforeFirstMutation(info);
      state.firstMutationPrepared = true;
    } catch (err) {
      return `Tool call "${call.name}" was blocked because preparing the first mutation of this turn failed: ${describeError(err)}`;
    }
  }

  return signal?.aborted ? ABORT_MESSAGE : null;
}

async function runToolCall(
  call: ToolCallRequest,
  context: ToolExecutionContext,
  state: TurnState
): Promise<ToolCallOutcome> {
  const startedAt = Date.now();
  announceToolCall(call, context);

  let ok = false;
  let output = `Unknown tool: ${call.name}`;
  let diff: AgentToolDiffPreview | undefined;

  const tool = context.tools.get(call.name);
  if (tool) {
    const blockReason = await resolveBlockReason(call, tool, context, state);
    if (blockReason !== null) {
      output = blockReason;
    } else {
      try {
        const result = await tool.execute(call.args, { signal: call.signal ?? context.signal });
        ok = result.ok;
        output = result.output;
        diff = result.diff;
      } catch (err) {
        output = describeError(err);
      }
    }
  }

  if (diff) context.onEvent({ type: "diff.preview", ...diff });
  return concludeToolCall(call, context, startedAt, ok, output);
}

function runSubmitResultCall(
  call: ToolCallRequest,
  context: ToolExecutionContext,
  validate: JsonSchemaValidator
): { outcome: ToolCallOutcome; accepted: boolean } {
  const startedAt = Date.now();
  announceToolCall(call, context);

  let issues: JsonSchemaIssue[];
  let truncated = false;
  if (call.argsParseError) {
    issues = [
      { path: "$", message: `The submitted arguments could not be read as a JSON object: ${call.argsParseError}` }
    ];
  } else {
    const result = validate(call.args);
    issues = result.issues;
    truncated = result.truncated;
  }

  const accepted = issues.length === 0;
  const output = accepted ? "Structured result accepted." : formatSubmitResultRejection(issues, truncated);
  return { outcome: concludeToolCall(call, context, startedAt, accepted, output), accepted };
}

/**
 * Runs `calls` on a fixed number of lanes and returns their outcomes in call order. A lane stops
 * taking new calls once the turn is aborted, and calls already in flight are awaited before this
 * function settles, so nothing keeps running unobserved.
 */
async function runReadOnlyBatch(
  calls: readonly ToolCallRequest[],
  context: ToolExecutionContext,
  state: TurnState
): Promise<ToolCallOutcome[]> {
  const outcomes = new Array<ToolCallOutcome>(calls.length);
  let cursor = 0;

  const lane = async (): Promise<void> => {
    while (!context.signal?.aborted) {
      const position = cursor;
      if (position >= calls.length) return;
      cursor += 1;
      outcomes[position] = await runToolCall(calls[position], context, state);
    }
  };

  const lanes = Array.from({ length: Math.min(MAX_PARALLEL_READ_TOOL_CALLS, calls.length) }, () => lane());
  for (const settled of await Promise.allSettled(lanes)) {
    if (settled.status === "rejected") throw settled.reason;
  }
  return outcomes;
}

/**
 * The single place where tool calls requested by a model are executed.
 *
 * Consecutive calls to tools declared `readOnly` run concurrently, at most
 * `MAX_PARALLEL_READ_TOOL_CALLS` at a time; every other call runs alone and in order. Outcomes are
 * always returned in the order the model issued the calls. Each executed call emits a
 * `running_tool` status, `tool.start`, an optional `diff.preview` and `tool.end`, the last three
 * paired by `callId`.
 *
 * When the turn is aborted, no further call is started, calls in flight are awaited, and the
 * function then throws. A call that never started emits no events.
 */
export async function executeToolCalls(
  calls: readonly ToolCallRequest[],
  context: ToolExecutionContext
): Promise<ToolBatchResult> {
  const state = turnStateFor(context);
  const validateResult = state.validateResult;
  const isSubmission = (call: ToolCallRequest): boolean =>
    validateResult !== null && call.name === SUBMIT_RESULT_TOOL_NAME;
  const isReadOnly = (call: ToolCallRequest): boolean =>
    !isSubmission(call) && context.tools.get(call.name)?.readOnly === true;

  const outcomes: ToolCallOutcome[] = [];
  let structuredOutput: Record<string, unknown> | undefined;
  let index = 0;

  while (index < calls.length && !context.signal?.aborted) {
    const call = calls[index];

    if (validateResult !== null && call.name === SUBMIT_RESULT_TOOL_NAME) {
      const submission = runSubmitResultCall(call, context, validateResult);
      outcomes.push(submission.outcome);
      index += 1;
      if (submission.accepted) {
        structuredOutput = call.args;
        break;
      }
      continue;
    }

    if (isReadOnly(call)) {
      let end = index + 1;
      while (end < calls.length && isReadOnly(calls[end])) end += 1;
      outcomes.push(...(await runReadOnlyBatch(calls.slice(index, end), context, state)));
      index = end;
      continue;
    }

    outcomes.push(await runToolCall(call, context, state));
    index += 1;
  }

  if (context.signal?.aborted) throw new Error(ABORT_MESSAGE);
  return structuredOutput ? { outcomes, structuredOutput } : { outcomes };
}
