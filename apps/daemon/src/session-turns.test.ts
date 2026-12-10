import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { runWithConcurrency } from "../dist/concurrency.js";
import { createBabelDaemon } from "../dist/index.js";
import {
  MAX_CONCURRENT_SUBAGENTS,
  MAX_SUBAGENTS_PER_REQUEST,
  sealInterruptedToolCalls
} from "../dist/session-service.js";

type ChatRequest = Record<string, unknown>;

interface SseReply {
  send: (chunk: unknown) => void;
  end: () => void;
}

function startSse(res: http.ServerResponse): SseReply {
  res.writeHead(200, { "content-type": "text/event-stream" });
  return {
    send: (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`),
    end: () => {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

const textChunk = (text: string) => ({ choices: [{ delta: { content: text } }] });
const reasoningChunk = (text: string) => ({ choices: [{ delta: { reasoning_content: text } }] });
const toolCallChunk = (id: string, name: string, args: Record<string, unknown>) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }]
});

function lastUserPrompt(body: ChatRequest): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
  const user = [...messages].reverse().find((m) => m.role === "user");
  return typeof user?.content === "string" ? user.content : "";
}

/** OpenAI-compatible chat completions endpoint whose replies are scripted per test. */
async function startMockProvider(respond: (body: ChatRequest, res: http.ServerResponse, ordinal: number) => void) {
  const requests: ChatRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as ChatRequest;
      requests.push(body);
      respond(body, res, requests.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

async function startDaemon(providerBaseUrl: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-turns-"));
  const daemon = await createBabelDaemon({
    port: 0,
    babelHomeDir: home,
    sqlitePath: path.join(home, "babel.sqlite"),
    vaultKeyPath: path.join(home, "vault.key"),
    userModulesDir: path.join(home, "modules"),
    defaultWorkspaceDir: home,
    authToken: "turn-test-token"
  });
  const provider = daemon.providers.upsert({
    name: "Scripted Provider",
    kind: "openai",
    baseUrl: providerBaseUrl,
    apiKey: "scripted-key",
    defaultModels: ["gpt-5", "scripted-model"]
  });
  return {
    daemon,
    home,
    modelId: `${provider.id}::scripted-model`,
    presetModelId: `${provider.id}::gpt-5`,
    cleanup: async () => {
      await daemon.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(20);
  }
  return condition();
}

/** Starts a turn and resolves `streaming` once its first text delta has been forwarded. */
function startTurn(
  sessions: Awaited<ReturnType<typeof createBabelDaemon>>["sessions"],
  sessionId: string,
  prompt: string
) {
  let markStreaming: () => void = () => {};
  const streaming = new Promise<void>((resolve) => {
    markStreaming = resolve;
  });
  const done = sessions.runSessionTurn({
    sessionId,
    prompt,
    onEvent(ev) {
      if (ev.type === "text.delta") markStreaming();
    }
  });
  done.catch(() => {});
  return { streaming, done };
}

test("runWithConcurrency bounds parallelism, keeps input order, and stops dispatching after a failure", async () => {
  let inFlight = 0;
  let peak = 0;
  const results = await runWithConcurrency([5, 4, 3, 2, 1, 0], 2, async (value, index) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await sleep(value * 5);
    inFlight -= 1;
    return `${index}:${value}`;
  });
  assert.deepEqual(results, ["0:5", "1:4", "2:3", "3:2", "4:1", "5:0"]);
  assert.equal(peak, 2);

  assert.deepEqual(await runWithConcurrency([], 4, async () => 1), []);
  assert.deepEqual(await runWithConcurrency([1, 2, 3], 0, async (value) => value * 2), [2, 4, 6]);

  const started: number[] = [];
  const finished: number[] = [];
  await assert.rejects(
    () =>
      runWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (value) => {
        started.push(value);
        await sleep(value === 1 ? 40 : 5);
        if (value === 0) throw new Error("task 0 failed");
        finished.push(value);
        return value;
      }),
    /task 0 failed/
  );
  assert.deepEqual(started, [0, 1], "no task is started after the first failure");
  assert.deepEqual(finished, [1], "tasks already in flight are awaited before the error is rethrown");
});

test("sealInterruptedToolCalls marks unfinished calls as failed and leaves finished calls untouched", () => {
  const finished = { callId: "a", name: "babel_fs_read", inputSummary: "a.txt", ok: true, durationMs: 3, outputSummary: "ok" };
  const failed = { callId: "b", name: "babel_fs_edit", inputSummary: "b.txt", ok: false, outputSummary: "Target snippet not found" };
  const unfinished = { callId: "c", name: "Bash", inputSummary: "pnpm test" };

  assert.deepEqual(sealInterruptedToolCalls([finished, failed, unfinished], "aborted"), [
    finished,
    failed,
    { ...unfinished, ok: false, outputSummary: "Interrupted before completion: the turn was aborted." }
  ]);
  assert.deepEqual(sealInterruptedToolCalls([unfinished], "error"), [
    { ...unfinished, ok: false, outputSummary: "Interrupted before completion: the turn failed." }
  ]);
  assert.equal(unfinished.hasOwnProperty("ok"), false, "the recorded call is not mutated");
});

test("runSessionTurn passes the preset model limits to the provider request", async () => {
  const provider = await startMockProvider((_body, res) => {
    const reply = startSse(res);
    reply.send(textChunk("ok"));
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const run = async (modelId: string) => {
      const session = ctx.daemon.sessions.createSession({ workspaceDir: ctx.home, modelId, effort: "max", permissionMode: "review" });
      await ctx.daemon.sessions.runSessionTurn({ sessionId: session.id, prompt: "hello", onEvent() {} });
    };

    await run(ctx.presetModelId);
    await run(ctx.modelId);

    const [preset, unknown] = provider.requests;
    assert.equal(preset.model, "gpt-5");
    assert.equal(preset.max_tokens, 32768, "the preset's maxOutputTokens caps the request");
    assert.equal(unknown.model, "scripted-model");
    assert.equal(unknown.max_tokens, 65536, "a model without published limits keeps the effort default");
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("an aborted turn persists the streamed text, reasoning, and tool activity with stopReason aborted", async () => {
  const provider = await startMockProvider((_body, res, ordinal) => {
    const reply = startSse(res);
    if (ordinal === 1) {
      reply.send(reasoningChunk("checking the file first"));
      reply.send(toolCallChunk("call_read", "babel_fs_read", { path: "hello.txt" }));
      reply.end();
      return;
    }
    // The second request streams part of an answer and then stalls until the client aborts.
    reply.send(textChunk("The file says"));
    reply.send(textChunk(" hello"));
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    fs.writeFileSync(path.join(ctx.home, "hello.txt"), "hello from disk");
    const sessions = ctx.daemon.sessions;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    const turn = startTurn(sessions, session.id, "Read hello.txt");
    await turn.streaming;
    await waitFor(() => provider.requests.length === 2, 5_000);
    await sleep(30);
    assert.equal(sessions.abortSession(session.id), true);
    await assert.rejects(turn.done);

    const messages = sessions.listMessages(session.id);
    assert.deepEqual(
      messages.map((m) => m.role),
      ["user", "assistant"]
    );
    const partial = messages[1];
    assert.equal(partial.content, "The file says hello");
    assert.equal(partial.thinking, "checking the file first");
    assert.equal(partial.modelId, ctx.modelId);
    assert.equal(partial.usage?.stopReason, "aborted");
    assert.equal(typeof partial.usage?.durationMs, "number");
    assert.equal(partial.toolCalls.length, 1);
    assert.equal(partial.toolCalls[0].name, "babel_fs_read");
    assert.equal(partial.toolCalls[0].ok, true);
    assert.deepEqual(sessions.getActiveSessionIds(), []);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a failed turn persists its partial output with stopReason error, and nothing when it produced none", async () => {
  let failEverything = false;
  const provider = await startMockProvider((_body, res, ordinal) => {
    if (failEverything || ordinal === 2) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream exploded" } }));
      return;
    }
    const reply = startSse(res);
    reply.send(textChunk("Reading the file."));
    reply.send(toolCallChunk("call_read", "babel_fs_read", { path: "hello.txt" }));
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    fs.writeFileSync(path.join(ctx.home, "hello.txt"), "hello from disk");
    const sessions = ctx.daemon.sessions;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    await assert.rejects(
      () => sessions.runSessionTurn({ sessionId: session.id, prompt: "Read hello.txt", onEvent() {} }),
      /Provider HTTP 500: upstream exploded/
    );
    let messages = sessions.listMessages(session.id);
    assert.deepEqual(
      messages.map((m) => m.role),
      ["user", "assistant"]
    );
    assert.equal(messages[1].content, "Reading the file.");
    assert.equal(messages[1].usage?.stopReason, "error");
    assert.deepEqual(
      messages[1].toolCalls.map((c) => [c.name, c.ok]),
      [["babel_fs_read", true]]
    );

    failEverything = true;
    await assert.rejects(
      () => sessions.runSessionTurn({ sessionId: session.id, prompt: "Try again", onEvent() {} }),
      /Provider HTTP 500/
    );
    messages = sessions.listMessages(session.id);
    assert.deepEqual(
      messages.map((m) => m.role),
      ["user", "assistant", "user"],
      "a turn that produced nothing leaves no assistant message behind"
    );
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("an aborted turn that unwinds late does not release the abort slot of the turn that replaced it", async () => {
  const provider = await startMockProvider((body, res) => {
    // Every reply streams one chunk and then stalls, so each turn ends only by being aborted.
    startSse(res).send(textChunk(`partial reply to: ${lastUserPrompt(body)}`));
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  const turnStates: Array<{ sessionId?: string; active?: boolean }> = [];
  const events = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=turn-test-token`);
  events.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as { type: string; sessionId?: string; active?: boolean };
    if (msg.type === "turn.state") turnStates.push({ sessionId: msg.sessionId, active: msg.active });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      events.on("open", () => resolve());
      events.on("error", reject);
    });
    const sessions = ctx.daemon.sessions;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    const first = startTurn(sessions, session.id, "first prompt");
    await first.streaming;
    await sleep(10);

    // Abort and start the replacement in the same tick: the first turn has not unwound yet.
    assert.equal(sessions.abortSession(session.id), true);
    const second = startTurn(sessions, session.id, "second prompt");

    await assert.rejects(first.done);
    assert.deepEqual(sessions.getActiveSessionIds(), [session.id], "the replacement turn stays registered");

    await second.streaming;
    assert.equal(sessions.abortSession(session.id), true, "the replacement turn is still abortable");
    await assert.rejects(second.done);
    assert.deepEqual(sessions.getActiveSessionIds(), []);

    // The replacement started before the reply of the first turn was stored, so its history ends
    // with the first prompt. Two user messages in a row reach the provider as one.
    assert.deepEqual(
      (provider.requests[1].messages as Array<{ role: string; content: string }>).filter((m) => m.role !== "system"),
      [{ role: "user", content: "first prompt\n\nsecond prompt" }]
    );

    const messages = sessions.listMessages(session.id);
    assert.deepEqual(
      messages.map((m) => [m.role, m.content, m.usage?.stopReason ?? null]),
      [
        ["user", "first prompt", null],
        ["assistant", "partial reply to: first prompt", "aborted"],
        ["user", "second prompt", null],
        ["assistant", "partial reply to: first prompt\n\nsecond prompt", "aborted"]
      ],
      "each partial reply is stored next to its own prompt"
    );

    await waitFor(() => turnStates.some((s) => s.active === false), 5_000);
    await sleep(100);
    assert.deepEqual(
      turnStates.filter((s) => s.sessionId === session.id).map((s) => s.active),
      [true, true, false],
      "the session is reported idle once, after the replacement turn ended"
    );
  } finally {
    events.terminate();
    await ctx.cleanup();
    await provider.close();
  }
});

test("parallel subagents all run through a pool of six, and oversized requests are rejected", async () => {
  let inFlight = 0;
  let peak = 0;
  let holding = true;
  const held: Array<() => void> = [];
  const provider = await startMockProvider((_body, res) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    const finish = () => {
      const reply = startSse(res);
      reply.send(textChunk("worker finished"));
      reply.end();
      inFlight -= 1;
    };
    if (holding) held.push(finish);
    else setTimeout(finish, 20);
  });
  const release = () => {
    holding = false;
    for (const finish of held.splice(0)) finish();
  };
  const ctx = await startDaemon(provider.baseUrl);

  try {
    assert.equal(MAX_CONCURRENT_SUBAGENTS, 6);
    assert.equal(MAX_SUBAGENTS_PER_REQUEST, 20);
    const sessions = ctx.daemon.sessions;
    const parent = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "auto" });
    const parallel = sessions
      .buildAgentTools({ workspaceDir: ctx.home, sessionId: parent.id, modelId: ctx.modelId, permissionMode: "auto" })
      .find((t) => t.name === "babel_spawn_parallel");
    assert.ok(parallel);
    const tasks = (count: number) => Array.from({ length: count }, (_, i) => ({ role: `Worker ${i + 1}`, prompt: `Task ${i + 1}` }));

    // babel_spawn_parallel: nine tasks, six in flight, three queued until a slot frees up.
    const pending = parallel.execute({ tasks: tasks(9) });
    assert.ok(await waitFor(() => inFlight === 6, 20_000), "six subagents start at once");
    await sleep(300);
    assert.equal(provider.requests.length, 6, "the seventh task waits for a free slot");
    release();
    const result = await pending;
    assert.equal(result.ok, true, result.output);
    assert.equal(provider.requests.length, 9, "tasks beyond the sixth are not dropped");
    for (let i = 1; i <= 9; i += 1) {
      assert.ok(result.output.includes(`## [${i}] Worker ${i} (`), `task ${i} is part of the result`);
    }
    assert.equal(peak, 6);

    const oversized = await parallel.execute({ tasks: tasks(21) });
    assert.equal(oversized.ok, false);
    assert.match(oversized.output, /at most 20 tasks per call \(received 21\)/);
    assert.equal(provider.requests.length, 9, "an oversized request starts nothing");

    // runSwarm: eight parallel workers all run, still six at a time.
    const swarmEvents: Array<Record<string, unknown>> = [];
    const workers = tasks(8);
    const swarm = await sessions.runSwarm({
      goal: "exercise the pool",
      workspaceDir: ctx.home,
      coordinatorModel: ctx.modelId,
      workers,
      synthesize: false,
      onEvent: (ev) => swarmEvents.push(ev)
    });
    assert.equal(swarm.workers.length, 8);
    assert.ok(swarm.workers.every((w) => w.ok));
    assert.equal(swarmEvents.filter((ev) => ev.type === "worker.done").length, 8);
    assert.equal(provider.requests.length, 17);
    assert.equal(peak, 6);

    const before = swarmEvents.length;
    await assert.rejects(
      () =>
        sessions.runSwarm({
          goal: "too many",
          workspaceDir: ctx.home,
          coordinatorModel: ctx.modelId,
          workers: tasks(21),
          synthesize: false,
          onEvent: (ev) => swarmEvents.push(ev)
        }),
      /at most 20 workers per request \(received 21\)/
    );
    assert.equal(swarmEvents.length, before, "a rejected swarm emits no events");
    assert.equal(provider.requests.length, 17);

    // Aborting a swarm fails the workers in flight and reports the queued ones as not started.
    holding = true;
    const abort = new AbortController();
    const abortedEvents: Array<Record<string, unknown>> = [];
    const abortedSwarm = sessions.runSwarm({
      goal: "abort me",
      workspaceDir: ctx.home,
      coordinatorModel: ctx.modelId,
      workers,
      synthesize: false,
      signal: abort.signal,
      onEvent: (ev) => abortedEvents.push(ev)
    });
    assert.ok(await waitFor(() => inFlight === 6, 20_000));
    abort.abort();
    const aborted = await abortedSwarm;
    assert.equal(aborted.ok, false);
    assert.equal(aborted.workers.length, 8);
    assert.deepEqual(
      aborted.workers.slice(6).map((w) => w.error),
      Array(2).fill("Not started: the swarm was aborted while this worker was queued.")
    );
    assert.equal(abortedEvents.filter((ev) => ev.type === "worker.start").length, 6);
    assert.equal(abortedEvents.filter((ev) => ev.type === "worker.done").length, 8);
    assert.equal(provider.requests.length, 23, "queued workers never reach the provider");
  } finally {
    release();
    await ctx.cleanup();
    await provider.close();
  }
});

test("tool arguments recorded in one workspace never reach another workspace's system prompt", async () => {
  const provider = await startMockProvider((body, res) => {
    const reply = startSse(res);
    const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string }>) : [];
    const toolAnswered = messages.some((m) => m.role === "tool");
    if (lastUserPrompt(body).startsWith("Read ") && !toolAnswered) {
      reply.send(toolCallChunk("call_read", "babel_fs_read", { path: "acme-launch-plan.txt" }));
    } else {
      reply.send(textChunk("done"));
    }
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  const otherWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "babel-turns-other-"));
  const systemPrompt = (body: ChatRequest): string => {
    const first = Array.isArray(body.messages) ? (body.messages[0] as { role?: string; content?: unknown }) : undefined;
    return first?.role === "system" && typeof first.content === "string" ? first.content : "";
  };

  try {
    fs.writeFileSync(path.join(ctx.home, "acme-launch-plan.txt"), "confidential");
    const { sessions, learning } = ctx.daemon;
    learning.upsertPlaybook({ title: "House style", rule: "Prefer small commits." });
    learning.upsertPlaybook({ title: "Acme release", rule: "Ship behind the acme-flag.", scope: "workspace", scopeTarget: ctx.home });
    learning.upsertToolNote({ toolName: "babel_fs_read", note: "Read package.json before editing scripts." });

    const run = async (workspaceDir: string, prompt: string) => {
      const session = sessions.createSession({ workspaceDir, modelId: ctx.modelId, permissionMode: "review" });
      const firstRequest = provider.requests.length;
      await sessions.runSessionTurn({ sessionId: session.id, prompt, onEvent() {} });
      return systemPrompt(provider.requests[firstRequest]);
    };

    // The first turn reads a file, which records the call arguments as an automatic example.
    await run(ctx.home, "Read the launch plan");
    assert.ok(
      learning.listToolNotes("babel_fs_read").some((n) => n.exampleInput?.includes("acme-launch-plan.txt")),
      "the successful call was recorded"
    );

    const sameWorkspace = await run(ctx.home, "hello");
    const elsewhere = await run(otherWorkspace, "hello");
    for (const prompt of [sameWorkspace, elsewhere]) {
      assert.ok(!prompt.includes("acme-launch-plan"), "recorded call arguments are not injected");
      assert.ok(prompt.includes("- (global) House style: Prefer small commits."));
      assert.ok(prompt.includes("- babel_fs_read: Read package.json before editing scripts."));
    }
    assert.ok(sameWorkspace.includes("- (workspace) Acme release: Ship behind the acme-flag."));
    assert.ok(!elsewhere.includes("acme-flag"), "a workspace playbook stays inside its workspace");
  } finally {
    await ctx.cleanup();
    fs.rmSync(otherWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await provider.close();
  }
});

const answerSchema = {
  type: "object",
  properties: { answer: { type: "string" }, count: { type: "integer" } },
  required: ["answer", "count"],
  additionalProperties: false
};

const usageChunk = (promptTokens: number, completionTokens: number) => ({
  choices: [],
  usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens }
});

interface TurnReply {
  status: number;
  /** Error text of a JSON reply; absent when the daemon answered with an event stream. */
  error?: string;
  events: Array<Record<string, unknown>>;
}

/** Posts a turn to the HTTP API and returns its JSON error or every event of the reply stream. */
async function postTurn(port: number, sessionId: string, payload: Record<string, unknown>): Promise<TurnReply> {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/turns`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer turn-test-token" },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
    return { status: res.status, error: (JSON.parse(text) as { error?: string }).error, events: [] };
  }
  const events = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
  return { status: res.status, events };
}

test("a turn with an output schema returns the accepted result and stores it with the message", async () => {
  const provider = await startMockProvider((_body, res, ordinal) => {
    const reply = startSse(res);
    reply.send(
      ordinal === 1
        ? toolCallChunk("call_1", "babel_submit_result", { answer: 42 })
        : toolCallChunk("call_2", "babel_submit_result", { answer: "ok", count: 3 })
    );
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const { sessions, learning } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });
    const events: Array<Record<string, unknown>> = [];
    const { message } = await sessions.runSessionTurn({
      sessionId: session.id,
      prompt: "Answer in the requested shape",
      outputSchema: answerSchema,
      onEvent: (ev) => events.push(ev as unknown as Record<string, unknown>)
    });

    assert.equal(provider.requests.length, 2, "the rejected submission is returned to the model once");
    const advertised = (provider.requests[0].tools as Array<{ function: { name: string; parameters: unknown } }>).find(
      (tool) => tool.function.name === "babel_submit_result"
    );
    assert.deepEqual(advertised?.function.parameters, answerSchema);

    assert.deepEqual(message.structuredOutput, { answer: "ok", count: 3 });
    assert.equal(message.content, '{"answer":"ok","count":3}');
    assert.equal(message.usage?.stopReason, "structured_output");
    assert.deepEqual(
      message.toolCalls.map((call) => [call.name, call.ok]),
      [
        ["babel_submit_result", false],
        ["babel_submit_result", true]
      ]
    );
    const completion = events.find((ev) => ev.type === "turn.complete");
    assert.equal(completion?.stopReason, "structured_output");
    assert.deepEqual(completion?.structuredOutput, { answer: "ok", count: 3 });

    const [user, assistant] = sessions.listMessages(session.id);
    assert.equal("structuredOutput" in user, false, "only the message that carries a result has the field");
    assert.deepEqual(assistant.structuredOutput, { answer: "ok", count: 3 });

    const forked = sessions.forkSession(session.id);
    assert.ok(forked);
    assert.deepEqual(
      sessions.listMessages(forked.id).map((m) => m.structuredOutput ?? null),
      [null, { answer: "ok", count: 3 }],
      "a fork keeps the stored result"
    );

    assert.deepEqual(
      learning.listToolNotes("babel_submit_result"),
      [],
      "a submitted result is not recorded as a learned call example"
    );
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a token budget ends the turn with budget_exceeded and the stop reason is stored", async () => {
  // Every reply asks for another tool call and reports 600 tokens, so only the budget can end the turn.
  const provider = await startMockProvider((_body, res, ordinal) => {
    const reply = startSse(res);
    reply.send(toolCallChunk(`call_${ordinal}`, "babel_fs_list", { path: "." }));
    reply.send(usageChunk(500, 100));
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const sessions = ctx.daemon.sessions;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });
    const { message } = await sessions.runSessionTurn({
      sessionId: session.id,
      prompt: "List the workspace",
      maxBudgetTokens: 1000,
      onEvent() {}
    });

    assert.equal(provider.requests.length, 2, "600 tokens allow a second request, 1200 tokens forbid a third");
    assert.equal(message.usage?.stopReason, "budget_exceeded");
    assert.equal(message.usage?.inputTokens, 1000);
    assert.equal(message.usage?.outputTokens, 200);
    assert.deepEqual(
      message.toolCalls.map((call) => [call.name, call.ok]),
      [
        ["babel_fs_list", true],
        ["babel_fs_list", true]
      ]
    );
    assert.equal(sessions.listMessages(session.id)[1].usage?.stopReason, "budget_exceeded");
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a guardrail the selected runtime cannot enforce fails the turn before the prompt is stored", async () => {
  const provider = await startMockProvider((_body, res) => {
    const reply = startSse(res);
    reply.send(textChunk("ok"));
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  try {
    const sessions = ctx.daemon.sessions;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    await assert.rejects(
      () => sessions.runSessionTurn({ sessionId: session.id, prompt: "hello", maxBudgetUsd: 0.5, onEvent() {} }),
      /^TurnGuardrailError: USD spend caps require a runtime that reports USD cost, such as the Claude CLI\./
    );
    assert.deepEqual(sessions.listMessages(session.id), []);
    assert.deepEqual(sessions.getActiveSessionIds(), []);

    const reply = await postTurn(port, session.id, { prompt: "hello", maxBudgetUsd: 0.5 });
    assert.equal(reply.status, 200);
    assert.deepEqual(
      reply.events.map((ev) => [ev.type, ev.code]),
      [["error", "turn_error"]]
    );
    assert.match(String(reply.events[0].message), /set a token budget instead \(--max-budget-tokens \/ maxBudgetTokens\)\.$/);

    assert.deepEqual(sessions.listMessages(session.id), []);
    assert.equal(provider.requests.length, 0, "the provider is never contacted");
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("POST /turns validates guardrails, runs the turn and returns the structured result", async () => {
  const provider = await startMockProvider((body, res) => {
    const reply = startSse(res);
    if (lastUserPrompt(body) === "Answer in the requested shape") {
      reply.send(toolCallChunk("call_1", "babel_submit_result", { answer: "ok", count: 3 }));
      reply.send(usageChunk(120, 30));
    } else {
      reply.send(textChunk("plain reply"));
    }
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  const headers = { authorization: "Bearer turn-test-token" };
  try {
    const sessions = ctx.daemon.sessions;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    const boot = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, { headers });
    const { manifest } = (await boot.json()) as { manifest: { features: Record<string, boolean> } };
    assert.equal(manifest.features.turnGuardrails, true, "clients detect guardrail support through the manifest");

    const malformed: Array<[Record<string, unknown>, RegExp]> = [
      [{ outputSchema: "not-an-object" }, /^The output schema must be a JSON object\.$/],
      [{ outputSchema: [answerSchema] }, /^The output schema must be a JSON object\.$/],
      [
        { outputSchema: { type: "object", properties: { id: { type: "string", pattern: "^x" } } } },
        /- \$\.properties\.id: Unsupported keyword "pattern"\./
      ],
      [{ outputSchema: { type: "array", items: { type: "string" } } }, /must declare "type": "object" at its root/],
      [{ maxBudgetUsd: -1 }, /^The USD budget \(maxBudgetUsd\) must be a number greater than 0\.$/],
      [{ maxBudgetUsd: "5" }, /^The USD budget \(maxBudgetUsd\) must be a number greater than 0\.$/],
      [{ maxBudgetTokens: 1.5 }, /^The token budget \(maxBudgetTokens\) must be a positive integer\.$/],
      [{ maxBudgetTokens: 0 }, /^The token budget \(maxBudgetTokens\) must be a positive integer\.$/]
    ];
    for (const [guardrails, expected] of malformed) {
      const reply = await postTurn(port, session.id, { prompt: "hello", ...guardrails });
      assert.equal(reply.status, 400, JSON.stringify(guardrails));
      assert.match(reply.error ?? "", expected);
    }
    assert.deepEqual(sessions.listMessages(session.id), [], "a rejected request stores nothing");
    assert.equal(provider.requests.length, 0);

    // JSON clients send null for an option that is not set.
    const unset = await postTurn(port, session.id, {
      prompt: "hello",
      outputSchema: null,
      maxBudgetUsd: null,
      maxBudgetTokens: null
    });
    assert.equal(unset.status, 200);
    const plainCompletion = unset.events.find((ev) => ev.type === "turn.complete");
    assert.equal(plainCompletion?.stopReason, "stop");
    assert.equal("structuredOutput" in (plainCompletion ?? {}), false);

    const structured = await postTurn(port, session.id, {
      prompt: "Answer in the requested shape",
      outputSchema: answerSchema,
      maxBudgetTokens: 5000
    });
    assert.equal(structured.status, 200);
    assert.equal(structured.events.some((ev) => ev.type === "error"), false);
    const completion = structured.events.find((ev) => ev.type === "turn.complete");
    assert.equal(completion?.stopReason, "structured_output");
    assert.deepEqual(completion?.structuredOutput, { answer: "ok", count: 3 });
    const saved = structured.events[structured.events.length - 1] as {
      type: string;
      message: { structuredOutput?: unknown; usage?: { stopReason?: string } };
    };
    assert.equal(saved.type, "message.saved");
    assert.deepEqual(saved.message.structuredOutput, { answer: "ok", count: 3 });
    assert.equal(saved.message.usage?.stopReason, "structured_output");

    const listed = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/messages`, { headers });
    const { messages } = (await listed.json()) as { messages: Array<{ role: string; structuredOutput?: unknown }> };
    assert.deepEqual(
      messages.map((m) => [m.role, m.structuredOutput ?? null]),
      [
        ["user", null],
        ["assistant", null],
        ["user", null],
        ["assistant", { answer: "ok", count: 3 }]
      ]
    );
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("buildAgentTools marks exactly the observing tools as read-only, locally and through a remote node", async () => {
  const ctx = await startDaemon("http://127.0.0.1:9/v1");
  try {
    const build = (nodeId?: string) =>
      ctx.daemon.sessions.buildAgentTools({ workspaceDir: ctx.home, permissionMode: "full", nodeId });
    const readOnlyNames = (nodeId?: string) =>
      build(nodeId)
        .filter((tool) => tool.readOnly === true)
        .map((tool) => tool.name)
        .sort();

    const observing = [
      "babel_fs_glob",
      "babel_fs_grep",
      "babel_fs_list",
      "babel_fs_read",
      "babel_library_get",
      "babel_library_search",
      "babel_research",
      "babel_terminal_read"
    ];
    assert.deepEqual(readOnlyNames(), observing);
    assert.deepEqual(readOnlyNames("remote-lab-node"), observing, "tools proxied to a remote node keep their classification");

    const names = build().map((tool) => tool.name);
    for (const mutating of [
      "babel_fs_edit",
      "babel_fs_write",
      "babel_shell_exec",
      "babel_browser_navigate",
      "babel_browser_snapshot",
      "babel_browser_click",
      "babel_browser_type",
      "babel_browser_console",
      "babel_remote_spawn",
      "babel_spawn_agent",
      "babel_spawn_parallel"
    ]) {
      assert.ok(names.includes(mutating), `${mutating} is registered and runs sequentially`);
    }
  } finally {
    await ctx.cleanup();
  }
});

interface PlannedCall {
  name: string;
  args: Record<string, unknown>;
}

/** Results of the tool calls a model has been given so far in one request, oldest first. */
function toolResults(body: ChatRequest | undefined): string[] {
  const messages = Array.isArray(body?.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
  return messages.filter((m) => m.role === "tool").map((m) => String(m.content));
}

/**
 * A provider whose model makes the tool calls planned for a prompt, one per request, and then
 * answers in plain text. A plan is selected by the whole prompt, or by the task of a subagent.
 */
function startPlanProvider(plans: Record<string, PlannedCall[]>) {
  return startMockProvider((body, res, ordinal) => {
    const prompt = lastUserPrompt(body);
    const key = Object.keys(plans).find((candidate) => prompt === candidate || prompt.endsWith(`Task:\n${candidate}`));
    const planned = key ? plans[key][toolResults(body).length] : undefined;
    const reply = startSse(res);
    reply.send(planned ? toolCallChunk(`call_${ordinal}`, planned.name, planned.args) : textChunk("done"));
    reply.end();
  });
}

const turnAuth = { authorization: "Bearer turn-test-token" };

interface LiveTurn {
  events: Array<Record<string, unknown>>;
  /** Resolves with the HTTP status once the stream has ended. */
  done: Promise<number>;
  /** Drops the connection, as a client that goes away does. */
  disconnect: () => void;
}

/** Posts a turn and collects the events of its stream while the turn is still running. */
function openTurn(port: number, sessionId: string, payload: Record<string, unknown>): LiveTurn {
  const events: Array<Record<string, unknown>> = [];
  const connection = new AbortController();
  const done = (async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", ...turnAuth },
      body: JSON.stringify(payload),
      signal: connection.signal
    });
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true });
      for (let end = buffered.indexOf("\n\n"); end !== -1; end = buffered.indexOf("\n\n")) {
        const block = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        for (const line of block.split("\n")) {
          if (line.startsWith("data: ")) events.push(JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
        }
      }
    }
    return res.status;
  })();
  done.catch(() => {});
  return { events, done, disconnect: () => connection.abort() };
}

/** Waits for the event of the given type at position `index` among the events of that type. */
async function nextEvent(turn: LiveTurn, type: string, index = 0): Promise<Record<string, unknown>> {
  const find = () => turn.events.filter((ev) => ev.type === type)[index];
  assert.equal(await waitFor(() => find() !== undefined, 10_000), true, `expected "${type}" event #${index + 1}`);
  return find();
}

async function answerPermission(port: number, sessionId: string, requestId: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/permissions/${requestId}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...turnAuth },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function pendingPermissions(port: number, sessionId: string): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/permissions`, { headers: turnAuth });
  assert.equal(res.status, 200);
  return ((await res.json()) as { pending: Array<Record<string, unknown>> }).pending;
}

/** Follows /ws/events and keeps what the daemon broadcasts about permission requests. */
async function followPermissionBroadcast(port: number) {
  const events: Array<Record<string, unknown>> = [];
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=turn-test-token`);
  socket.on("message", (raw) => {
    const event = JSON.parse(String(raw)) as Record<string, unknown>;
    if (String(event.type).startsWith("permission.")) events.push(event);
  });
  await new Promise<void>((resolve, reject) => {
    socket.on("open", () => resolve());
    socket.on("error", reject);
  });
  return { events, close: () => socket.terminate() };
}

test("ask mode asks before a change and runs it once a client allows it", async () => {
  const provider = await startPlanProvider({
    "write the note": [{ name: "babel_fs_write", args: { path: "note.txt", content: "hello" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  const broadcast = await followPermissionBroadcast(port);
  const notePath = path.join(ctx.home, "note.txt");
  try {
    const boot = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, { headers: turnAuth });
    const { manifest } = (await boot.json()) as { manifest: { features: Record<string, boolean> } };
    assert.equal(manifest.features.interactivePermissions, true, "clients detect the permission endpoints through the manifest");

    const session = ctx.daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "ask" });
    assert.deepEqual(await pendingPermissions(port, session.id), []);

    const turn = openTurn(port, session.id, { prompt: "write the note", interactivePermissions: true });
    const request = await nextEvent(turn, "permission.request");
    const requestId = String(request.requestId);
    assert.deepEqual(request, {
      type: "permission.request",
      requestId,
      sessionId: session.id,
      toolName: "babel_fs_write",
      inputSummary: "note.txt",
      detail: "content: hello",
      canAlwaysAllow: true
    });
    assert.equal(fs.existsSync(notePath), false, "nothing is written while the request waits");

    // The request is listed for a client that connects late, and broadcast to every client.
    const [listed] = await pendingPermissions(port, session.id);
    assert.equal(listed.requestId, requestId);
    assert.equal(listed.toolName, "babel_fs_write");
    assert.equal(listed.canAlwaysAllow, true);
    assert.ok(!Number.isNaN(Date.parse(String(listed.createdAt))));
    assert.equal(await waitFor(() => broadcast.events.length === 1, 5_000), true);
    assert.deepEqual(broadcast.events[0], request);

    // An answer that is not a decision, or that names another request, changes nothing.
    for (const invalid of [{}, { decision: "maybe" }, { decision: "allow", reason: 5 }, { decision: "deny", reason: "x".repeat(2001) }]) {
      const refused = await answerPermission(port, session.id, requestId, invalid);
      assert.equal(refused.status, 400, JSON.stringify(invalid).slice(0, 80));
      assert.match(String(refused.body.error), /^Invalid permission decision: /);
    }
    assert.equal((await answerPermission(port, session.id, requestId, "{not json")).status, 400);
    assert.equal((await answerPermission(port, session.id, "perm_0000000000000000", { decision: "allow" })).status, 404);
    assert.equal((await answerPermission(port, "sess_other", requestId, { decision: "allow" })).status, 404);
    assert.equal((await pendingPermissions(port, session.id)).length, 1);
    assert.equal(fs.existsSync(notePath), false);

    assert.deepEqual(await answerPermission(port, session.id, requestId, { decision: "allow" }), { status: 200, body: { ok: true } });
    assert.equal(await turn.done, 200);
    assert.equal(fs.readFileSync(notePath, "utf8"), "hello");

    const types = turn.events.map((ev) => ev.type);
    const order = ["tool.start", "permission.request", "permission.resolved", "tool.end"].map((type) => types.indexOf(type));
    assert.equal(order.includes(-1), false, types.join(", "));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), `the call waits for its answer: ${types.join(", ")}`);
    const resolved = { type: "permission.resolved", requestId, sessionId: session.id, decision: "allow" };
    assert.deepEqual(turn.events.find((ev) => ev.type === "permission.resolved"), resolved);
    assert.equal(turn.events.find((ev) => ev.type === "tool.end")?.ok, true);
    assert.equal(types[types.length - 1], "message.saved");
    assert.equal(await waitFor(() => broadcast.events.length === 2, 5_000), true);
    assert.deepEqual(broadcast.events[1], resolved);

    // A request is answered once.
    const again = await answerPermission(port, session.id, requestId, { decision: "deny" });
    assert.equal(again.status, 404);
    assert.match(String(again.body.error), /has no pending permission request/);
    assert.deepEqual(await pendingPermissions(port, session.id), []);
  } finally {
    broadcast.close();
    await ctx.cleanup();
    await provider.close();
  }
});

test("a refusal reaches the model, and an approval for the session lasts until the session is deleted", async () => {
  const provider = await startPlanProvider({
    "write the note": [{ name: "babel_fs_write", args: { path: "note.txt", content: "hello" } }],
    "write another": [{ name: "babel_fs_write", args: { path: "other.txt", content: "again" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  const notePath = path.join(ctx.home, "note.txt");
  try {
    const session = ctx.daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "ask" });

    const refusedTurn = openTurn(port, session.id, { prompt: "write the note", interactivePermissions: true });
    const first = await nextEvent(refusedTurn, "permission.request");
    await answerPermission(port, session.id, String(first.requestId), { decision: "deny", reason: "Keep notes out of the repository." });
    assert.equal(await refusedTurn.done, 200);
    assert.equal(fs.existsSync(notePath), false);
    assert.equal(refusedTurn.events.find((ev) => ev.type === "tool.end")?.ok, false);
    assert.match(
      toolResults(provider.requests.at(-1))[0],
      /^Permission denied by the user: "babel_fs_write" was not executed\. Reason: Keep notes out of the repository\. Do not retry/
    );

    // A refusal is not remembered: the next turn asks again, and this time the tool is approved for the session.
    const approvedTurn = openTurn(port, session.id, { prompt: "write the note", interactivePermissions: true });
    const second = await nextEvent(approvedTurn, "permission.request");
    await answerPermission(port, session.id, String(second.requestId), { decision: "always" });
    assert.equal(await approvedTurn.done, 200);
    assert.equal(fs.readFileSync(notePath, "utf8"), "hello");
    assert.equal(approvedTurn.events.find((ev) => ev.type === "permission.resolved")?.decision, "always");

    const laterTurn = openTurn(port, session.id, { prompt: "write another", interactivePermissions: true });
    assert.equal(await laterTurn.done, 200);
    assert.equal(laterTurn.events.some((ev) => ev.type === "permission.request"), false, "the approval covers later turns of the session");
    assert.equal(fs.readFileSync(path.join(ctx.home, "other.txt"), "utf8"), "again");

    // The approval also holds for a turn of that session that nobody watches.
    fs.rmSync(notePath);
    const unattended = await postTurn(port, session.id, { prompt: "write the note" });
    assert.equal(unattended.status, 200);
    assert.equal(fs.readFileSync(notePath, "utf8"), "hello");

    // Another session has no part in it.
    const other = ctx.daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "ask" });
    const otherTurn = openTurn(port, other.id, { prompt: "write another", interactivePermissions: true });
    const asked = await nextEvent(otherTurn, "permission.request");
    assert.equal(asked.sessionId, other.id);
    await answerPermission(port, other.id, String(asked.requestId), { decision: "deny" });
    assert.equal(await otherTurn.done, 200);

    assert.equal(ctx.daemon.permissions.hasSessionApproval(session.id, "babel_fs_write"), true);
    const removed = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}`, { method: "DELETE", headers: turnAuth });
    assert.deepEqual(await removed.json(), { ok: true });
    assert.equal(ctx.daemon.permissions.hasSessionApproval(session.id, "babel_fs_write"), false, "the approval ends with its session");
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a turn nobody watches is refused what would have asked, at once and in every runtime path", async () => {
  const provider = await startPlanProvider({
    "change things": [
      { name: "babel_fs_write", args: { path: "a.txt", content: "A" } },
      { name: "babel_shell_exec", args: { command: "echo babel-gate-ok" } }
    ]
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  const filePath = path.join(ctx.home, "a.txt");
  try {
    const session = ctx.daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "ask" });
    const run = async (payload: Record<string, unknown>) => {
      fs.rmSync(filePath, { force: true });
      const reply = await postTurn(port, session.id, { prompt: "change things", ...payload });
      assert.equal(reply.status, 200);
      assert.equal(reply.events.some((ev) => String(ev.type).startsWith("permission.")), false, "nobody is asked");
      assert.equal(ctx.daemon.permissions.pendingCount, 0);
      return {
        outcomes: reply.events.filter((ev) => ev.type === "tool.end").map((ev) => ev.ok),
        results: toolResults(provider.requests.at(-1)),
        written: fs.existsSync(filePath)
      };
    };
    const unattended = (tool: string, mode: string) =>
      new RegExp(`^Permission denied: "${tool}" needs approval in "${mode}" mode, and nobody can be asked in this turn[.]`);

    // ask: neither the edit nor the command runs.
    const ask = await run({ permissionMode: "ask" });
    assert.deepEqual(ask.outcomes, [false, false]);
    assert.match(ask.results[0], unattended("babel_fs_write", "ask"));
    assert.match(ask.results[1], unattended("babel_shell_exec", "ask"));
    assert.equal(ask.written, false);

    // A client is asked only when it says, with the boolean true, that it answers.
    for (const interactivePermissions of [false, "true", 1, null]) {
      const explicit = await run({ permissionMode: "ask", interactivePermissions });
      assert.deepEqual(explicit.outcomes, [false, false], `interactivePermissions: ${JSON.stringify(interactivePermissions)}`);
    }

    // auto: the edit runs, the command is refused.
    const auto = await run({ permissionMode: "auto" });
    assert.deepEqual(auto.outcomes, [true, false]);
    assert.match(auto.results[1], unattended("babel_shell_exec", "auto"));
    assert.match(auto.results[1], /The user can allow it by running the turn in "full" mode/);
    assert.equal(auto.written, true);

    // full: both run.
    const full = await run({ permissionMode: "full" });
    assert.deepEqual(full.outcomes, [true, true]);
    assert.match(full.results[1], /babel-gate-ok/);
    assert.equal(full.written, true);

    // review: the tools are not offered at all.
    const review = await run({ permissionMode: "review" });
    assert.deepEqual(review.outcomes, [false, false]);
    assert.deepEqual(review.results, ["Unknown tool: babel_fs_write", "Unknown tool: babel_shell_exec"]);

    // An automation is such a turn as well.
    fs.rmSync(filePath, { force: true });
    const automation = await ctx.daemon.sessions.runAutomationHeadless({
      prompt: "change things",
      workspaceDir: ctx.home,
      nodeId: "local",
      modelId: ctx.modelId,
      effort: "high",
      permissionMode: "auto",
      libraryPackIds: [],
      knowledgeSourceIds: []
    });
    assert.equal(automation.ok, true);
    assert.equal(fs.existsSync(filePath), true);
    assert.match(toolResults(provider.requests.at(-1))[1], unattended("babel_shell_exec", "auto"));
    assert.equal(ctx.daemon.permissions.pendingCount, 0);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("auto mode edits files without asking and asks before commands, remembering only plain ones", async () => {
  const provider = await startPlanProvider({
    build: [
      { name: "babel_fs_write", args: { path: "b.txt", content: "B" } },
      { name: "babel_shell_exec", args: { command: "echo one" } },
      { name: "babel_shell_exec", args: { command: "echo one" } },
      { name: "babel_shell_exec", args: { command: "echo one; echo two" } }
    ]
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  try {
    const session = ctx.daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "auto" });
    const turn = openTurn(port, session.id, { prompt: "build", interactivePermissions: true });

    const plain = await nextEvent(turn, "permission.request");
    assert.equal(plain.toolName, "babel_shell_exec");
    assert.equal(plain.inputSummary, "echo one");
    assert.equal(plain.canAlwaysAllow, true);
    assert.equal(fs.readFileSync(path.join(ctx.home, "b.txt"), "utf8"), "B", "the edit ran without a question");
    await answerPermission(port, session.id, String(plain.requestId), { decision: "always" });

    // The same command runs again unasked; the compound one asks and cannot be remembered.
    const compound = await nextEvent(turn, "permission.request", 1);
    assert.equal(compound.inputSummary, "echo one; echo two");
    assert.equal(compound.canAlwaysAllow, false);
    assert.equal(turn.events.filter((ev) => ev.type === "tool.end").length, 3, "the repeated command did not wait");
    await answerPermission(port, session.id, String(compound.requestId), { decision: "always" });

    assert.equal(await turn.done, 200);
    assert.deepEqual(
      turn.events.filter((ev) => ev.type === "tool.end").map((ev) => ev.ok),
      [true, true, true, true]
    );
    assert.equal(turn.events.filter((ev) => ev.type === "permission.request").length, 2);
    assert.deepEqual(
      turn.events.filter((ev) => ev.type === "permission.resolved").map((ev) => ev.decision),
      ["always", "allow"],
      "an approval that cannot be remembered counts for this call only"
    );
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a request for approval ends with its turn: on abort, when the client goes away and when the session is deleted", async () => {
  const provider = await startPlanProvider({
    "run it": [{ name: "babel_shell_exec", args: { command: "echo never-approved" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  const broadcast = await followPermissionBroadcast(port);
  const { sessions, permissions } = ctx.daemon;
  const waitingTurn = async () => {
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "ask" });
    const turn = openTurn(port, session.id, { prompt: "run it", interactivePermissions: true });
    const request = await nextEvent(turn, "permission.request");
    return { session, turn, requestId: String(request.requestId) };
  };
  const settled = (sessionId: string) =>
    waitFor(() => permissions.pendingCount === 0 && !sessions.getActiveSessionIds().includes(sessionId), 10_000);
  try {
    // Abort: the request is refused, the turn ends, and a late answer finds nothing.
    const aborted = await waitingTurn();
    const abort = await fetch(`http://127.0.0.1:${port}/api/sessions/${aborted.session.id}/abort`, { method: "POST", headers: turnAuth });
    assert.deepEqual(await abort.json(), { aborted: true });
    assert.equal(await aborted.turn.done, 200);
    assert.equal(aborted.turn.events.some((ev) => ev.type === "error"), true);
    assert.equal(await settled(aborted.session.id), true);
    assert.deepEqual(await pendingPermissions(port, aborted.session.id), []);
    assert.equal((await answerPermission(port, aborted.session.id, aborted.requestId, { decision: "allow" })).status, 404);
    assert.equal(
      await waitFor(
        () => broadcast.events.some((ev) => ev.type === "permission.resolved" && ev.requestId === aborted.requestId && ev.decision === "deny"),
        5_000
      ),
      true,
      "every client learns that the request is over"
    );

    // The client that streamed the turn goes away.
    const dropped = await waitingTurn();
    dropped.turn.disconnect();
    assert.equal(await settled(dropped.session.id), true, "the request does not outlive the connection");

    // The session is deleted.
    const deleted = await waitingTurn();
    await fetch(`http://127.0.0.1:${port}/api/sessions/${deleted.session.id}`, { method: "DELETE", headers: turnAuth });
    assert.equal(await settled(deleted.session.id), true);
    await deleted.turn.done;

    assert.equal(
      provider.requests.some((request) => toolResults(request).some((result) => result.includes("never-approved"))),
      false,
      "the command never ran"
    );
  } finally {
    broadcast.close();
    await ctx.cleanup();
    await provider.close();
  }
});

test("a subagent asks in the session of the turn that started it, and is refused when that turn is unattended", async () => {
  const provider = await startPlanProvider({
    delegate: [{ name: "babel_spawn_agent", args: { role: "Writer", prompt: "write the sub note" } }],
    "write the sub note": [{ name: "babel_fs_write", args: { path: "sub.txt", content: "from the subagent" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  const port = await ctx.daemon.listen();
  const subPath = path.join(ctx.home, "sub.txt");
  try {
    const { sessions } = ctx.daemon;
    const parent = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "ask" });

    const turn = openTurn(port, parent.id, { prompt: "delegate", interactivePermissions: true });
    const request = await nextEvent(turn, "permission.request");
    assert.equal(request.sessionId, parent.id, "the request belongs to the session a person is looking at");
    assert.equal(request.toolName, "babel_fs_write");
    assert.equal(request.inputSummary, "sub.txt");
    assert.equal(request.detail, 'Requested by subagent "Writer".\ncontent: from the subagent');

    const child = sessions.listSessions({ includeChildren: true, limit: 50 }).find((s) => s.parentSessionId === parent.id);
    assert.ok(child);
    assert.equal((await pendingPermissions(port, parent.id)).length, 1);
    assert.deepEqual(await pendingPermissions(port, child.id), []);

    await answerPermission(port, parent.id, String(request.requestId), { decision: "allow" });
    assert.equal(await turn.done, 200);
    assert.equal(fs.readFileSync(subPath, "utf8"), "from the subagent");

    // Without a client that answers for the parent, nobody answers for the subagent either.
    fs.rmSync(subPath);
    const unattended = await postTurn(port, parent.id, { prompt: "delegate" });
    assert.equal(unattended.status, 200);
    assert.equal(unattended.events.some((ev) => String(ev.type).startsWith("permission.")), false);
    assert.equal(fs.existsSync(subPath), false);
    const refusals = provider.requests.flatMap((body) => toolResults(body)).filter((result) => result.startsWith("Permission denied"));
    assert.match(refusals.at(-1) ?? "", /^Permission denied: "babel_fs_write" needs approval in "ask" mode, and nobody can be asked/);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("the tools that need approval are exactly the ones a review turn is not offered", async () => {
  const ctx = await startDaemon("http://127.0.0.1:9/v1");
  try {
    const names = (permissionMode: "review" | "ask" | "auto" | "full", nodeId?: string) =>
      ctx.daemon.sessions.buildAgentTools({ workspaceDir: ctx.home, permissionMode, nodeId }).map((tool) => tool.name);
    const gated = ["babel_fs_edit", "babel_fs_write", "babel_remote_spawn", "babel_shell_exec"];

    for (const nodeId of [undefined, "remote-lab-node"]) {
      const review = names("review", nodeId);
      const full = names("full", nodeId);
      assert.deepEqual(full.filter((name) => !review.includes(name)).sort(), gated, `node ${nodeId ?? "local"}`);
      assert.deepEqual(review.filter((name) => !full.includes(name)), []);
      // Below full mode the same tools are offered and the permission gate decides call by call.
      assert.deepEqual(names("ask", nodeId), full);
      assert.deepEqual(names("auto", nodeId), full);
    }
  } finally {
    await ctx.cleanup();
  }
});
