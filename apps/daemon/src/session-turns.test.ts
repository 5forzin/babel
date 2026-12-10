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
