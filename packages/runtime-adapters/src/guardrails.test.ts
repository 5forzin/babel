import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_CLI_OUTPUT_SCHEMA_CHARS,
  SUBMIT_RESULT_TOOL_NAME,
  TurnGuardrailError,
  TurnUsageAccumulator,
  assertTurnGuardrailValues,
  assertTurnGuardrails,
  isTokenBudgetExhausted,
  prepareHttpTurn,
  resolveGuardrailRuntimeKind,
  resolveHttpStopReason
} from "../dist/index.js";
import type { AdapterRunInput, AgentToolSpec } from "../dist/index.js";

const answerSchema = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false
};

function guardrailError(run: () => void): string {
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof TurnGuardrailError, `expected TurnGuardrailError, received ${String(err)}`);
    assert.equal(err.name, "TurnGuardrailError");
    return err.message;
  }
  assert.fail("expected the guardrails to be rejected");
}

function httpInput(extra: Partial<AdapterRunInput> = {}): AdapterRunInput {
  return {
    sessionId: "s1",
    runtime: "openai-api",
    protocol: "openai",
    modelId: "openai/gpt-test",
    prompt: "hello",
    workspaceDir: process.cwd(),
    baseUrl: "http://127.0.0.1:9",
    apiKey: "",
    onEvent() {},
    ...extra
  };
}

const lookupTool: AgentToolSpec = {
  name: "lookup_tool",
  description: "Looks something up",
  inputSchema: { type: "object" },
  readOnly: true,
  async execute() {
    return { ok: true, output: "found" };
  }
};

test("resolveGuardrailRuntimeKind separates the Claude CLI runtime from the HTTP runtimes", () => {
  assert.equal(resolveGuardrailRuntimeKind("claude-code", "cli"), "cli");
  assert.equal(resolveGuardrailRuntimeKind("claude-code", "anthropic"), "cli");
  assert.equal(resolveGuardrailRuntimeKind("anthropic-api", "anthropic"), "http");
  assert.equal(resolveGuardrailRuntimeKind("openai-api", "openai"), "http");
});

test("assertTurnGuardrailValues accepts absent and well-formed guardrails", () => {
  assert.doesNotThrow(() => assertTurnGuardrailValues({}));
  assert.doesNotThrow(() =>
    assertTurnGuardrailValues({ outputSchema: answerSchema, maxBudgetUsd: 0.25, maxBudgetTokens: 5000 })
  );
  assert.doesNotThrow(() => assertTurnGuardrailValues({ maxBudgetUsd: 1e-7, maxBudgetTokens: 1 }));
});

test("assertTurnGuardrailValues rejects malformed output schemas", () => {
  for (const notAnObject of [null, "schema", 7, true, [answerSchema]]) {
    assert.equal(
      guardrailError(() => assertTurnGuardrailValues({ outputSchema: notAnObject })),
      "The output schema must be a JSON object."
    );
  }

  const unsupported = guardrailError(() =>
    assertTurnGuardrailValues({
      outputSchema: { type: "object", properties: { email: { type: "string", format: "email" } } }
    })
  );
  assert.match(unsupported, /^The output schema cannot be used\. The JSON Schema uses features outside the supported subset:/);
  assert.match(unsupported, /- \$\.properties\.email: Unsupported keyword "format"\./);

  for (const root of [{ type: "array", items: { type: "string" } }, { type: ["object", "null"] }, { properties: {} }]) {
    assert.equal(
      guardrailError(() => assertTurnGuardrailValues({ outputSchema: root })),
      'The output schema must declare "type": "object" at its root, because a structured result is submitted as a JSON object.'
    );
  }
});

test("assertTurnGuardrailValues rejects budgets that are not positive numbers", () => {
  for (const amount of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
    assert.equal(
      guardrailError(() => assertTurnGuardrailValues({ maxBudgetUsd: amount })),
      "The USD budget (maxBudgetUsd) must be a number greater than 0."
    );
  }
  for (const count of [0, -5, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, "100", null]) {
    assert.equal(
      guardrailError(() => assertTurnGuardrailValues({ maxBudgetTokens: count })),
      "The token budget (maxBudgetTokens) must be a positive integer."
    );
  }
});

test("assertTurnGuardrails refuses a cap the selected runtime cannot enforce", () => {
  assert.doesNotThrow(() => assertTurnGuardrails("http", { outputSchema: answerSchema, maxBudgetTokens: 1000 }));
  assert.doesNotThrow(() => assertTurnGuardrails("cli", { outputSchema: answerSchema, maxBudgetUsd: 0.5 }));

  const usdOnHttp = guardrailError(() => assertTurnGuardrails("http", { maxBudgetUsd: 0.5 }));
  assert.match(usdOnHttp, /^USD spend caps require a runtime that reports USD cost, such as the Claude CLI\./);
  assert.match(usdOnHttp, /--max-budget-tokens/);

  const tokensOnCli = guardrailError(() => assertTurnGuardrails("cli", { maxBudgetTokens: 1000 }));
  assert.match(tokensOnCli, /^Token budgets are enforced between model requests, which the Claude CLI runtime does not expose\./);
  assert.match(tokensOnCli, /--max-budget-usd/);

  // A value error is reported before a runtime mismatch.
  assert.equal(
    guardrailError(() => assertTurnGuardrails("http", { maxBudgetUsd: 0 })),
    "The USD budget (maxBudgetUsd) must be a number greater than 0."
  );
});

test("assertTurnGuardrails bounds the schema passed on the Claude CLI command line", () => {
  const properties: Record<string, unknown> = {};
  for (let index = 0; JSON.stringify({ type: "object", properties }).length <= MAX_CLI_OUTPUT_SCHEMA_CHARS; index += 1) {
    properties[`property_number_${index}`] = { type: "string", description: "x".repeat(200) };
  }
  const oversized = { type: "object", properties };
  const length = JSON.stringify(oversized).length;

  assert.equal(
    guardrailError(() => assertTurnGuardrails("cli", { outputSchema: oversized })),
    `The output schema is too large to pass to the Claude CLI on its command line (${length} characters; the limit is ${MAX_CLI_OUTPUT_SCHEMA_CHARS}).`
  );
  assert.doesNotThrow(() => assertTurnGuardrails("http", { outputSchema: oversized }));
});

test("prepareHttpTurn leaves a turn without guardrails unchanged", () => {
  const events: unknown[] = [];
  const controller = new AbortController();
  const hooks = { beforeToolExecute: () => undefined };
  const setup = prepareHttpTurn(
    httpInput({
      tools: [lookupTool],
      systemContext: "  Be brief.  ",
      signal: controller.signal,
      toolHooks: hooks,
      onEvent: (event) => events.push(event)
    })
  );

  assert.deepEqual(setup.tools, [lookupTool]);
  assert.equal(setup.systemContext, "Be brief.");
  assert.deepEqual([...setup.toolContext.tools.keys()], ["lookup_tool"]);
  assert.equal(setup.toolContext.signal, controller.signal);
  assert.equal(setup.toolContext.hooks, hooks);
  assert.equal(setup.toolContext.outputSchema, undefined);
  setup.toolContext.onEvent({ type: "status", status: "streaming" });
  assert.deepEqual(events, [{ type: "status", status: "streaming" }]);

  assert.deepEqual(prepareHttpTurn(httpInput({ tools: [lookupTool], enableTools: false })).tools, []);
  assert.equal(prepareHttpTurn(httpInput()).systemContext, "");
});

test("prepareHttpTurn adds the result tool and its instruction when an output schema is set", () => {
  const setup = prepareHttpTurn(httpInput({ tools: [lookupTool], systemContext: "Be brief.", outputSchema: answerSchema }));

  assert.deepEqual(
    setup.tools.map((tool) => tool.name),
    ["lookup_tool", SUBMIT_RESULT_TOOL_NAME]
  );
  const submitTool = setup.tools[1];
  assert.equal(submitTool.inputSchema, answerSchema, "the result tool advertises the requested schema itself");
  assert.notEqual(submitTool.readOnly, true);
  assert.deepEqual([...setup.toolContext.tools.keys()], ["lookup_tool", SUBMIT_RESULT_TOOL_NAME]);
  assert.equal(setup.toolContext.outputSchema, answerSchema);

  const [base, instruction] = setup.systemContext.split("\n\n");
  assert.equal(base, "Be brief.");
  assert.match(instruction, /^\[Structured Result\]\n/);
  assert.match(instruction, /call the `babel_submit_result` tool once with the final answer as its arguments/);

  // The result tool stays available when the turn's ordinary tools are switched off.
  const toolless = prepareHttpTurn(httpInput({ tools: [lookupTool], enableTools: false, outputSchema: answerSchema }));
  assert.deepEqual(
    toolless.tools.map((tool) => tool.name),
    [SUBMIT_RESULT_TOOL_NAME]
  );
  assert.match(toolless.systemContext, /^\[Structured Result\]\n/);
});

test("prepareHttpTurn rejects unusable guardrails and a reserved tool name", () => {
  assert.match(
    guardrailError(() => prepareHttpTurn(httpInput({ maxBudgetUsd: 1 }))),
    /^USD spend caps require a runtime that reports USD cost/
  );
  assert.match(
    guardrailError(() => prepareHttpTurn(httpInput({ outputSchema: { type: "object", oneOf: [] } }))),
    /Unsupported keyword "oneOf"\./
  );

  const impostor: AgentToolSpec = { ...lookupTool, name: SUBMIT_RESULT_TOOL_NAME };
  assert.equal(
    guardrailError(() => prepareHttpTurn(httpInput({ tools: [impostor], outputSchema: answerSchema }))),
    'A registered tool already uses the reserved name "babel_submit_result", so structured output cannot be requested for this turn.'
  );
  assert.doesNotThrow(
    () => prepareHttpTurn(httpInput({ tools: [impostor] })),
    "the name is reserved only for turns that request structured output"
  );
});

test("isTokenBudgetExhausted compares the turn total with the cap and fails closed without usage", () => {
  const usage = new TurnUsageAccumulator();
  assert.equal(isTokenBudgetExhausted(usage, undefined), false, "no cap means no check, even without usage");
  assert.throws(() => isTokenBudgetExhausted(usage, 100), /reported no token usage for this turn, so the token budget cannot be enforced/);

  usage.commitRequest({ inputTokens: 40, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 19 });
  assert.equal(usage.totalTokens, 99);
  assert.equal(isTokenBudgetExhausted(usage, 100), false);

  usage.commitRequest({ inputTokens: 0, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(usage.totalTokens, 100);
  assert.equal(isTokenBudgetExhausted(usage, 100), true, "reaching the cap exhausts it");
  assert.equal(isTokenBudgetExhausted(usage, 101), false);
});

test("resolveHttpStopReason ranks the ways a turn can end", () => {
  const base = {
    providerStopReason: "end_turn",
    roundsExhausted: false,
    budgetExhausted: false,
    structuredOutputAccepted: false,
    outputSchemaRequested: false
  };
  assert.equal(resolveHttpStopReason(base), "end_turn");
  assert.equal(resolveHttpStopReason({ ...base, roundsExhausted: true }), "max_tool_rounds");
  assert.equal(resolveHttpStopReason({ ...base, budgetExhausted: true }), "budget_exceeded");
  assert.equal(resolveHttpStopReason({ ...base, outputSchemaRequested: true }), "structured_output_missing");
  assert.equal(
    resolveHttpStopReason({ ...base, outputSchemaRequested: true, structuredOutputAccepted: true }),
    "structured_output"
  );
  assert.equal(
    resolveHttpStopReason({ ...base, outputSchemaRequested: true, budgetExhausted: true }),
    "budget_exceeded",
    "a budget stop explains a missing result better than the missing result itself"
  );
  assert.equal(
    resolveHttpStopReason({ ...base, outputSchemaRequested: true, roundsExhausted: true }),
    "max_tool_rounds"
  );
});
