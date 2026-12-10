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

    const messages = sessions.listMessages(session.id);
    assert.deepEqual(
      messages.map((m) => [m.role, m.content, m.usage?.stopReason ?? null]),
      [
        ["user", "first prompt", null],
        ["assistant", "partial reply to: first prompt", "aborted"],
        ["user", "second prompt", null],
        ["assistant", "partial reply to: second prompt", "aborted"]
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
