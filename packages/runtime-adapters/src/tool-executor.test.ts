import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PARALLEL_READ_TOOL_CALLS,
  MAX_TOOL_RESULT_CHARS,
  SUBMIT_RESULT_TOOL_NAME,
  createSubmitResultTool,
  executeToolCalls,
  parseToolCallArguments
} from "../dist/index.js";
import type {
  AgentToolSpec,
  ToolCallRequest,
  ToolExecutionContext,
  ToolExecutionHooks,
  ToolHookInfo
} from "../dist/index.js";

type RecordedEvent = { type: string } & Record<string, unknown>;

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function createGate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Lets every microtask and timer-free continuation that is currently runnable finish. */
const settle = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

function call(callId: string, name: string, args: Record<string, unknown> = {}): ToolCallRequest {
  return { callId, name, args };
}

function createContext(
  tools: AgentToolSpec[],
  extra: { signal?: AbortSignal; hooks?: ToolExecutionHooks; outputSchema?: Record<string, unknown> } = {}
): { context: ToolExecutionContext; events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const context: ToolExecutionContext = {
    tools: new Map(tools.map((tool) => [tool.name, tool])),
    onEvent: (event) => events.push(event as RecordedEvent),
    ...extra
  };
  return { context, events };
}

/**
 * Tools whose calls stay in flight until the test opens their gate, so the test controls exactly
 * which calls overlap. `args.id` names the call.
 */
function createGatedTools() {
  const gates = new Map<string, Gate>();
  const started: string[] = [];
  const finished: string[] = [];
  let running = 0;
  let peak = 0;

  const build = (name: string, readOnly: boolean): AgentToolSpec => ({
    name,
    description: `${readOnly ? "Read-only" : "Mutating"} test tool`,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    ...(readOnly ? { readOnly: true } : {}),
    async execute(args) {
      const id = String(args.id);
      const gate = createGate();
      gates.set(id, gate);
      started.push(id);
      running += 1;
      peak = Math.max(peak, running);
      await gate.promise;
      running -= 1;
      finished.push(id);
      return { ok: true, output: `${name}:${id}` };
    }
  });

  return {
    readTool: build("read_tool", true),
    writeTool: build("write_tool", false),
    started,
    finished,
    running: () => running,
    peak: () => peak,
    async release(id: string) {
      const gate = gates.get(id);
      assert.ok(gate, `call ${id} has not started`);
      gate.open();
      await settle();
    }
  };
}

function pairedCallIds(events: RecordedEvent[]): { started: string[]; ended: string[] } {
  return {
    started: events.filter((event) => event.type === "tool.start").map((event) => String(event.callId)),
    ended: events.filter((event) => event.type === "tool.end").map((event) => String(event.callId))
  };
}

test("executeToolCalls runs consecutive read-only calls concurrently up to the cap and keeps call order", async () => {
  const tools = createGatedTools();
  const { context, events } = createContext([tools.readTool]);
  const ids = ["a", "b", "c", "d", "e", "f"];
  const calls = ids.map((id) => call(`call_${id}`, "read_tool", { id }));

  const pending = executeToolCalls(calls, context);
  await settle();
  assert.equal(MAX_PARALLEL_READ_TOOL_CALLS, 4);
  assert.deepEqual(tools.started, ["a", "b", "c", "d"], "only the first four calls may be in flight");
  assert.equal(tools.running(), 4);

  // Finishing out of order frees one lane at a time; the next queued call takes it.
  await tools.release("d");
  assert.deepEqual(tools.started, ["a", "b", "c", "d", "e"]);
  await tools.release("c");
  assert.deepEqual(tools.started, ["a", "b", "c", "d", "e", "f"]);
  await tools.release("f");
  await tools.release("b");
  await tools.release("e");
  await tools.release("a");

  const result = await pending;
  assert.equal(tools.peak(), 4, "the concurrency cap must never be exceeded");
  assert.deepEqual(tools.finished, ["d", "c", "f", "b", "e", "a"]);
  assert.deepEqual(
    result.outcomes.map((outcome) => outcome.callId),
    calls.map((entry) => entry.callId),
    "outcomes follow the order the calls were issued in, not the order they finished in"
  );
  assert.deepEqual(
    result.outcomes.map((outcome) => outcome.output),
    ids.map((id) => `read_tool:${id}`)
  );
  assert.equal(result.structuredOutput, undefined);

  const paired = pairedCallIds(events);
  assert.deepEqual([...paired.started].sort(), calls.map((entry) => entry.callId));
  assert.deepEqual([...paired.ended].sort(), calls.map((entry) => entry.callId));
});

test("executeToolCalls runs mutating calls alone and in order between read-only batches", async () => {
  const tools = createGatedTools();
  const { context } = createContext([tools.readTool, tools.writeTool]);
  const calls = [
    call("c1", "read_tool", { id: "r1" }),
    call("c2", "read_tool", { id: "r2" }),
    call("c3", "write_tool", { id: "w1" }),
    call("c4", "write_tool", { id: "w2" }),
    call("c5", "read_tool", { id: "r3" }),
    call("c6", "read_tool", { id: "r4" }),
    call("c7", "write_tool", { id: "w3" })
  ];

  const pending = executeToolCalls(calls, context);
  await settle();
  assert.deepEqual(tools.started, ["r1", "r2"], "the leading read-only calls start together");

  await tools.release("r2");
  assert.deepEqual(tools.started, ["r1", "r2"], "a mutating call waits for the whole read-only batch");
  await tools.release("r1");
  assert.deepEqual(tools.started, ["r1", "r2", "w1"]);
  assert.equal(tools.running(), 1);

  await tools.release("w1");
  assert.deepEqual(tools.started, ["r1", "r2", "w1", "w2"], "mutating calls never overlap each other");
  assert.equal(tools.running(), 1);

  await tools.release("w2");
  assert.deepEqual(tools.started, ["r1", "r2", "w1", "w2", "r3", "r4"], "read-only calls resume in parallel");
  await tools.release("r3");
  assert.deepEqual(tools.started.includes("w3"), false, "the last mutating call waits for r4");
  await tools.release("r4");
  assert.deepEqual(tools.started, ["r1", "r2", "w1", "w2", "r3", "r4", "w3"]);
  await tools.release("w3");

  const result = await pending;
  assert.deepEqual(
    result.outcomes.map((outcome) => `${outcome.callId}=${outcome.output}`),
    [
      "c1=read_tool:r1",
      "c2=read_tool:r2",
      "c3=write_tool:w1",
      "c4=write_tool:w2",
      "c5=read_tool:r3",
      "c6=read_tool:r4",
      "c7=write_tool:w3"
    ]
  );
});

test("executeToolCalls treats tools without a readOnly declaration as mutating", async () => {
  const tools = createGatedTools();
  const undeclared: AgentToolSpec = { ...tools.readTool, name: "undeclared_tool" };
  delete undeclared.readOnly;
  const explicitFalse: AgentToolSpec = { ...tools.readTool, name: "explicit_false_tool", readOnly: false };
  const { context } = createContext([undeclared, explicitFalse]);

  const pending = executeToolCalls(
    [
      call("c1", "undeclared_tool", { id: "u1" }),
      call("c2", "undeclared_tool", { id: "u2" }),
      call("c3", "explicit_false_tool", { id: "x1" })
    ],
    context
  );
  await settle();
  assert.deepEqual(tools.started, ["u1"]);
  await tools.release("u1");
  assert.deepEqual(tools.started, ["u1", "u2"]);
  await tools.release("u2");
  assert.deepEqual(tools.started, ["u1", "u2", "x1"]);
  await tools.release("x1");
  await pending;
  assert.equal(tools.peak(), 1);
});

test("executeToolCalls stops starting calls on abort, awaits calls in flight, then throws", async () => {
  const tools = createGatedTools();
  const controller = new AbortController();
  const { context, events } = createContext([tools.readTool], { signal: controller.signal });
  const calls = ["a", "b", "c", "d", "e", "f"].map((id) => call(`call_${id}`, "read_tool", { id }));

  let settled = false;
  const pending = executeToolCalls(calls, context);
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  await settle();
  assert.deepEqual(tools.started, ["a", "b", "c", "d"]);

  controller.abort();
  await settle();
  assert.equal(settled, false, "calls that are still running are awaited instead of being abandoned");

  for (const id of ["a", "b", "c", "d"]) await tools.release(id);
  await assert.rejects(pending, /^Error: Execution aborted by user\.$/);
  assert.deepEqual(tools.started, ["a", "b", "c", "d"], "no queued call starts after the abort");

  const paired = pairedCallIds(events);
  assert.deepEqual([...paired.started].sort(), ["call_a", "call_b", "call_c", "call_d"]);
  assert.deepEqual([...paired.ended].sort(), ["call_a", "call_b", "call_c", "call_d"]);
});

test("executeToolCalls does not start the next mutating call after an abort", async () => {
  const tools = createGatedTools();
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  const probe: AgentToolSpec = {
    ...tools.writeTool,
    name: "probe_tool",
    async execute(args, ctx) {
      receivedSignal = ctx?.signal;
      return tools.writeTool.execute(args, ctx);
    }
  };
  const { context, events } = createContext([probe, tools.writeTool], { signal: controller.signal });

  const pending = executeToolCalls(
    [call("c1", "probe_tool", { id: "w1" }), call("c2", "write_tool", { id: "w2" })],
    context
  );
  await settle();
  assert.equal(receivedSignal, controller.signal, "tools receive the turn signal");
  controller.abort();
  const rejection = assert.rejects(pending, /Execution aborted by user\./);
  await tools.release("w1");

  await rejection;
  assert.deepEqual(tools.started, ["w1"]);
  assert.deepEqual(pairedCallIds(events), { started: ["c1"], ended: ["c1"] });
});

test("executeToolCalls throws without running anything when the turn is already aborted", async () => {
  const tools = createGatedTools();
  const controller = new AbortController();
  controller.abort();
  const { context, events } = createContext([tools.readTool, tools.writeTool], { signal: controller.signal });

  await assert.rejects(
    executeToolCalls([call("c1", "read_tool", { id: "r1" }), call("c2", "write_tool", { id: "w1" })], context),
    /Execution aborted by user\./
  );
  assert.deepEqual(tools.started, []);
  assert.deepEqual(events, []);
});

test("executeToolCalls emits paired events, forwards diff previews and bounds tool results", async () => {
  const oversized = `${"h".repeat(60_000)}${"t".repeat(60_000)}`;
  const diff = { filePath: "a.txt", additions: 1, deletions: 2, unifiedDiff: "--- a/a.txt\n+++ b/a.txt" };
  const patchTool: AgentToolSpec = {
    name: "patch_tool",
    description: "Returns a diff preview and an oversized output",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    async execute() {
      return { ok: true, output: oversized, diff };
    }
  };
  const failingTool: AgentToolSpec = {
    name: "failing_tool",
    description: "Always throws",
    inputSchema: { type: "object" },
    async execute() {
      throw new Error("disk on fire");
    }
  };
  const { context, events } = createContext([patchTool, failingTool]);

  const result = await executeToolCalls(
    [call("c1", "patch_tool", { path: "a.txt" }), call("c2", "failing_tool"), call("c3", "missing_tool")],
    context
  );

  assert.deepEqual(
    events.map((event) => event.type),
    [
      "status",
      "tool.start",
      "diff.preview",
      "tool.end",
      "status",
      "tool.start",
      "tool.end",
      "status",
      "tool.start",
      "tool.end"
    ]
  );
  assert.deepEqual(events[0], { type: "status", status: "running_tool", detail: "patch_tool" });
  assert.deepEqual(events[1], { type: "tool.start", callId: "c1", name: "patch_tool", inputSummary: "a.txt" });
  assert.deepEqual(events[2], { type: "diff.preview", ...diff });
  assert.equal(events[3].callId, "c1");
  assert.equal(events[3].ok, true);
  assert.equal(typeof events[3].durationMs, "number");
  assert.equal(events[3].outputSummary, oversized.slice(0, 400));

  const [patched, failed, missing] = result.outcomes;
  const omitted = oversized.length - MAX_TOOL_RESULT_CHARS;
  assert.equal(patched.ok, true);
  assert.ok(patched.output.includes(`\n[... ${omitted} chars omitted ...]\n`));
  assert.ok(patched.output.startsWith("hhhh"));
  assert.ok(patched.output.endsWith("tttt"));
  assert.ok(patched.output.length < MAX_TOOL_RESULT_CHARS + 64);

  assert.deepEqual(failed, { callId: "c2", name: "failing_tool", ok: false, output: "disk on fire" });
  assert.deepEqual(missing, { callId: "c3", name: "missing_tool", ok: false, output: "Unknown tool: missing_tool" });
});

test("beforeToolExecute can deny a call, and a failing gate blocks the call", async () => {
  const executed: string[] = [];
  const echo = (name: string, readOnly: boolean): AgentToolSpec => ({
    name,
    description: "Records its execution",
    inputSchema: { type: "object" },
    readOnly,
    async execute(args) {
      executed.push(`${name}:${String(args.id)}`);
      return { ok: true, output: "done" };
    }
  });
  const seen: ToolHookInfo[] = [];
  const controller = new AbortController();
  const { context, events } = createContext([echo("read_tool", true), echo("write_tool", false)], {
    signal: controller.signal,
    hooks: {
      beforeToolExecute(info) {
        seen.push(info);
        if (info.call.args.id === "denied") return { allow: false, reason: "Writes are not permitted in review mode." };
        if (info.call.args.id === "broken") throw new Error("policy store unavailable");
        if (info.call.args.id === "explicit") return { allow: true };
        return undefined;
      }
    }
  });

  const result = await executeToolCalls(
    [
      call("c1", "write_tool", { id: "denied" }),
      call("c2", "write_tool", { id: "broken" }),
      call("c3", "write_tool", { id: "explicit" }),
      call("c4", "read_tool", { id: "implicit" }),
      call("c5", "unregistered_tool", { id: "unknown" })
    ],
    context
  );

  assert.deepEqual(executed, ["write_tool:explicit", "read_tool:implicit"]);
  assert.deepEqual(
    result.outcomes.map((outcome) => [outcome.callId, outcome.ok, outcome.output]),
    [
      ["c1", false, "Writes are not permitted in review mode."],
      [
        "c2",
        false,
        'Tool call "write_tool" was blocked because its pre-execution check failed: policy store unavailable'
      ],
      ["c3", true, "done"],
      ["c4", true, "done"],
      ["c5", false, "Unknown tool: unregistered_tool"]
    ]
  );

  assert.deepEqual(
    seen.map((info) => info.call.callId),
    ["c1", "c2", "c3", "c4"],
    "the gate runs for every registered tool and never for an unknown one"
  );
  assert.equal(seen[0].tool.name, "write_tool");
  assert.equal(seen[0].signal, controller.signal);

  const paired = pairedCallIds(events);
  assert.deepEqual(paired.started, ["c1", "c2", "c3", "c4", "c5"], "a denied call still reports its start");
  assert.deepEqual(paired.ended, ["c1", "c2", "c3", "c4", "c5"], "and a matching end");
  const deniedEnd = events.find((event) => event.type === "tool.end" && event.callId === "c1");
  assert.equal(deniedEnd?.ok, false);
});

test("onBeforeFirstMutation runs once per turn, before the first mutating call only", async () => {
  const order: string[] = [];
  const tool = (name: string, readOnly: boolean): AgentToolSpec => ({
    name,
    description: "Records its execution",
    inputSchema: { type: "object" },
    readOnly,
    async execute(args) {
      order.push(`execute:${String(args.id)}`);
      return { ok: true, output: "done" };
    }
  });
  const tools = [tool("read_tool", true), tool("write_tool", false)];
  const hooks: ToolExecutionHooks = {
    beforeToolExecute(info) {
      order.push(`gate:${String(info.call.args.id)}`);
      if (info.call.args.id === "denied") return { allow: false, reason: "denied" };
      return undefined;
    },
    onBeforeFirstMutation(info) {
      order.push(`checkpoint:${String(info.call.args.id)}`);
    }
  };
  const { context } = createContext(tools, { hooks });

  await executeToolCalls(
    [
      call("c1", "read_tool", { id: "r1" }),
      call("c2", "write_tool", { id: "denied" }),
      call("c3", "write_tool", { id: "w1" }),
      call("c4", "write_tool", { id: "w2" })
    ],
    context
  );
  assert.deepEqual(order, [
    "gate:r1",
    "execute:r1",
    "gate:denied",
    "gate:w1",
    "checkpoint:w1",
    "execute:w1",
    "gate:w2",
    "execute:w2"
  ]);

  // A later round of the same turn reuses the context and must not announce a first mutation again.
  order.length = 0;
  await executeToolCalls([call("c5", "write_tool", { id: "w3" })], context);
  assert.deepEqual(order, ["gate:w3", "execute:w3"]);

  // A new turn has its own context and therefore its own first mutation.
  order.length = 0;
  const nextTurn = createContext(tools, { hooks });
  await executeToolCalls([call("c6", "write_tool", { id: "w4" })], nextTurn.context);
  assert.deepEqual(order, ["gate:w4", "checkpoint:w4", "execute:w4"]);
});

test("a failing onBeforeFirstMutation blocks the mutation and is retried for the next one", async () => {
  const executed: string[] = [];
  let attempts = 0;
  const writeTool: AgentToolSpec = {
    name: "write_tool",
    description: "Records its execution",
    inputSchema: { type: "object" },
    async execute(args) {
      executed.push(String(args.id));
      return { ok: true, output: "written" };
    }
  };
  const { context } = createContext([writeTool], {
    hooks: {
      onBeforeFirstMutation() {
        attempts += 1;
        if (attempts === 1) throw new Error("checkpoint repository is locked");
      }
    }
  });

  const result = await executeToolCalls(
    [call("c1", "write_tool", { id: "w1" }), call("c2", "write_tool", { id: "w2" }), call("c3", "write_tool", { id: "w3" })],
    context
  );

  assert.equal(attempts, 2, "the hook runs again after a failure and not again once it has succeeded");
  assert.deepEqual(executed, ["w2", "w3"]);
  assert.deepEqual(result.outcomes[0], {
    callId: "c1",
    name: "write_tool",
    ok: false,
    output:
      'Tool call "write_tool" was blocked because preparing the first mutation of this turn failed: checkpoint repository is locked'
  });
  assert.equal(result.outcomes[1].ok, true);
  assert.equal(result.outcomes[2].ok, true);
});

test("executeToolCalls validates babel_submit_result and ends the batch on an accepted result", async () => {
  const outputSchema = {
    type: "object",
    properties: { answer: { type: "string" }, count: { type: "integer" } },
    required: ["answer", "count"],
    additionalProperties: false
  };
  const executed: string[] = [];
  const gated: string[] = [];
  const writeTool: AgentToolSpec = {
    name: "write_tool",
    description: "Records its execution",
    inputSchema: { type: "object" },
    async execute(args) {
      executed.push(String(args.id));
      return { ok: true, output: "written" };
    }
  };
  const tools = [writeTool, createSubmitResultTool(outputSchema)];
  const { context, events } = createContext(tools, {
    outputSchema,
    hooks: {
      beforeToolExecute(info) {
        gated.push(info.call.name);
        return undefined;
      }
    }
  });

  const rejected = await executeToolCalls(
    [call("c1", SUBMIT_RESULT_TOOL_NAME, { answer: 42, extra: true }), call("c2", "write_tool", { id: "after-rejection" })],
    context
  );
  assert.equal(rejected.structuredOutput, undefined);
  assert.equal(rejected.outcomes.length, 2, "a rejected submission does not end the batch");
  assert.equal(rejected.outcomes[0].ok, false);
  assert.deepEqual(JSON.parse(rejected.outcomes[0].output), {
    accepted: false,
    errors: [
      { path: "$", message: 'Missing required property "count".' },
      { path: "$.answer", message: "Expected type string but received number." },
      { path: "$", message: 'Unexpected property "extra"; the schema allows no additional properties.' }
    ],
    instruction: "Correct every listed issue and call babel_submit_result again with the complete result."
  });
  assert.deepEqual(executed, ["after-rejection"]);

  const malformed = await executeToolCalls(
    [{ callId: "c3", name: SUBMIT_RESULT_TOOL_NAME, ...parseToolCallArguments('{"answer": ') }],
    context
  );
  assert.equal(malformed.outcomes[0].ok, false);
  assert.match(
    (JSON.parse(malformed.outcomes[0].output) as { errors: Array<{ message: string }> }).errors[0].message,
    /^The submitted arguments could not be read as a JSON object: /
  );

  const accepted = await executeToolCalls(
    [
      call("c4", "write_tool", { id: "before-acceptance" }),
      call("c5", SUBMIT_RESULT_TOOL_NAME, { answer: "ok", count: 3 }),
      call("c6", "write_tool", { id: "after-acceptance" })
    ],
    context
  );
  assert.deepEqual(accepted.structuredOutput, { answer: "ok", count: 3 });
  assert.deepEqual(
    accepted.outcomes.map((outcome) => [outcome.callId, outcome.ok, outcome.output]),
    [
      ["c4", true, "written"],
      ["c5", true, "Structured result accepted."]
    ],
    "the batch ends at the accepted submission"
  );
  assert.deepEqual(executed, ["after-rejection", "before-acceptance"], "calls after the accepted result never run");
  assert.deepEqual(gated, ["write_tool", "write_tool"], "the reserved result tool is not subject to the tool gate");

  const paired = pairedCallIds(events);
  assert.deepEqual(paired.started, ["c1", "c2", "c3", "c4", "c5"]);
  assert.deepEqual(paired.ended, ["c1", "c2", "c3", "c4", "c5"]);
});

test("a call's own signal replaces the turn signal for its hooks and its tool, and cancels that call alone", async () => {
  const turn = new AbortController();
  const first = new AbortController();
  const seenByTool: Array<AbortSignal | undefined> = [];
  const seenByHook: Array<AbortSignal | undefined> = [];
  const gate = createGate();
  const waitTool: AgentToolSpec = {
    name: "wait_tool",
    description: "Waits until it is released or cancelled",
    inputSchema: { type: "object", properties: {} },
    async execute(_args, ctx) {
      seenByTool.push(ctx?.signal);
      const cancelled = new Promise<void>((resolve) => ctx?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      await Promise.race([gate.promise, cancelled]);
      return ctx?.signal?.aborted ? { ok: false, output: "cancelled" } : { ok: true, output: "done" };
    }
  };
  const { context } = createContext([waitTool], {
    signal: turn.signal,
    hooks: {
      beforeToolExecute: (info: ToolHookInfo) => {
        seenByHook.push(info.signal);
      }
    }
  });

  const pending = executeToolCalls([{ ...call("c1", "wait_tool"), signal: first.signal }], context);
  await settle();
  first.abort();
  const cancelled = await pending;
  assert.deepEqual(
    cancelled.outcomes.map((outcome) => [outcome.ok, outcome.output]),
    [[false, "cancelled"]],
    "cancelling one call does not make the batch throw"
  );
  assert.equal(seenByTool[0], first.signal);
  assert.equal(seenByHook[0], first.signal);
  assert.equal(turn.signal.aborted, false);

  // The turn is still alive: a later call on the same context runs, under the turn signal.
  gate.open();
  const next = await executeToolCalls([call("c2", "wait_tool")], context);
  assert.deepEqual(next.outcomes.map((outcome) => [outcome.ok, outcome.output]), [[true, "done"]]);
  assert.equal(seenByTool[1], turn.signal);

  // A call whose own signal has already fired is reported as aborted and never reaches the tool.
  const fired = new AbortController();
  fired.abort();
  const skipped = await executeToolCalls([{ ...call("c3", "wait_tool"), signal: fired.signal }], context);
  assert.deepEqual(skipped.outcomes.map((outcome) => [outcome.ok, outcome.output]), [[false, "Execution aborted by user."]]);
  assert.equal(seenByTool.length, 2);
});

test("babel_submit_result is an ordinary failing tool when the turn requested no output schema", async () => {
  const { context } = createContext([createSubmitResultTool({ type: "object" })]);
  const result = await executeToolCalls([call("c1", SUBMIT_RESULT_TOOL_NAME, { answer: "ok" })], context);
  assert.equal(result.structuredOutput, undefined);
  assert.deepEqual(result.outcomes, [
    {
      callId: "c1",
      name: SUBMIT_RESULT_TOOL_NAME,
      ok: false,
      output: "babel_submit_result is only available in a turn that requests structured output."
    }
  ]);
});

test("parseToolCallArguments accepts JSON objects and reports everything else", () => {
  assert.deepEqual(parseToolCallArguments(""), { args: {} });
  assert.deepEqual(parseToolCallArguments("   "), { args: {} });
  assert.deepEqual(parseToolCallArguments('{"path":"a.txt","limit":2}'), { args: { path: "a.txt", limit: 2 } });

  const truncated = parseToolCallArguments('{"path": ');
  assert.deepEqual(truncated.args, { raw: '{"path": ' });
  assert.equal(typeof truncated.argsParseError, "string");

  for (const notAnObject of ["null", "[1,2]", '"text"', "7"]) {
    assert.deepEqual(parseToolCallArguments(notAnObject), {
      args: { raw: notAnObject },
      argsParseError: "Tool arguments must be a JSON object."
    });
  }
});
