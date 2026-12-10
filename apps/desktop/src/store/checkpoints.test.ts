import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { CheckpointStatus, RedoResult, SessionRecord, UndoResult } from "../lib/api.ts";
import { CHECKPOINT_LIMITS, createCheckpointAvailability } from "../lib/checkpoints.ts";

// The store imports its siblings the way the bundler resolves them, without a file extension.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (/^\.{1,2}\//.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw err;
    }
  }
});

// Worded differently from the Desktop's own sentence, so that the tests tell the two apart.
const LIMITS = "Local git repositories only. Ignored files and submodules are left alone.";

interface Reply {
  status?: number;
  body?: unknown;
  /** Server-sent events of a turn, sent in place of a JSON body. */
  stream?: string;
}

function session(id: string): SessionRecord {
  return {
    id,
    title: `Conversation ${id}`,
    workspaceDir: "",
    projectId: null,
    nodeId: "local",
    modelId: "model-1",
    runtime: "custom-gateway",
    runtimeSessionId: null,
    effort: "high",
    permissionMode: "ask",
    pinned: false,
    unread: false,
    archivedAt: null,
    gitRepo: null,
    gitBranch: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function status(overrides: Partial<CheckpointStatus> = {}): CheckpointStatus {
  return { supported: true, limits: LIMITS, canUndo: false, canRedo: false, undoCount: 0, redoCount: 0, ...overrides };
}

function redone(overrides: Partial<RedoResult> = {}): RedoResult {
  return { ok: true, seq: 1, changedFiles: [], canUndo: false, canRedo: false, ...overrides };
}

function undone(overrides: Partial<UndoResult> = {}): UndoResult {
  return { ...redone(), restoredPrompt: "", ...overrides };
}

/** Stands in for the daemon: answers the routes the store calls and records the requests. */
class FakeDaemon {
  readonly requests: string[] = [];
  readonly statuses = new Map<string, CheckpointStatus>();
  /** Requests that are answered with an error of the daemon itself. */
  readonly failing = new Set<string>();
  sessions: SessionRecord[] = [];
  undo: Reply = { body: undone() };
  redo: Reply = { body: redone() };
  private readonly held = new Map<string, Promise<void>>();

  reset(sessions: SessionRecord[]): void {
    this.requests.length = 0;
    this.statuses.clear();
    this.failing.clear();
    this.held.clear();
    this.sessions = sessions;
    this.undo = { body: undone() };
    this.redo = { body: redone() };
  }

  count(request: string): number {
    return this.requests.filter((made) => made === request).length;
  }

  /**
   * Holds the answers to `request` back until the returned function is called. An answer says
   * what the daemon knew when the request arrived, however late it is delivered.
   */
  hold(request: string): () => void {
    let release: () => void = () => undefined;
    this.held.set(
      request,
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    return () => {
      this.held.delete(request);
      release();
    };
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
    this.requests.push(request);
    const reply = this.failing.has(request) ? { status: 500, body: { error: "The daemon failed." } } : this.reply(request);
    await this.held.get(request);
    if (reply.stream !== undefined) {
      return new Response(reply.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" }
    });
  };

  private reply(request: string): Reply {
    const ofSession = /^(?:GET|POST) \/api\/sessions\/([^/]+)\/([a-z]+)$/.exec(request);
    if (ofSession) {
      const id = ofSession[1] ?? "";
      switch (ofSession[2]) {
        case "messages":
          return { body: { session: this.sessions.find((known) => known.id === id) ?? null, messages: [] } };
        case "permissions":
          return { body: { pending: [] } };
        case "checkpoints":
          return { body: this.statuses.get(id) ?? status() };
        case "undo":
          return this.undo;
        case "redo":
          return this.redo;
        case "turns":
          return { stream: 'data: {"type":"status","status":"thinking"}\n\n' };
        default:
          break;
      }
    }
    switch (request) {
      case "GET /api/bootstrap":
        return {
          body: {
            manifest: { models: [{ id: "model-1", trustTier: "trusted" }], providers: [{ id: "provider-1" }], nodes: [], features: {} },
            profile: {
              name: "",
              workspaceName: "",
              defaultWorkspaceDir: "",
              defaultModelId: "model-1",
              permissionMode: "ask",
              theme: "dark",
              onboarded: true
            },
            cloud: null
          }
        };
      case "GET /api/sessions":
        return { body: { sessions: this.sessions } };
      case "POST /api/sessions": {
        const created = session("new");
        this.sessions = [created, ...this.sessions];
        return { body: { session: created } };
      }
      case "GET /api/projects":
        return { body: { projects: [] } };
      case "GET /api/library":
        return { body: { items: [] } };
      case "GET /api/playbooks":
        return { body: { playbooks: [], toolNotes: [] } };
      case "GET /api/modules":
        return { body: { modules: [], userModulesDir: "", knowledgeSources: [], sinks: [] } };
      case "GET /api/automations":
        return { body: { automations: [], runs: [] } };
      default:
        return { status: 404, body: { error: `The stand-in daemon has no route for ${request}.` } };
    }
  }
}

/** Stands in for the socket of /ws/events: the test delivers the events of the daemon itself. */
class FakeEventSocket {
  readonly url: string;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    eventSockets.push(this);
  }

  deliver(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

const daemon = new FakeDaemon();
const eventSockets: FakeEventSocket[] = [];

// What the store reaches for in a browser window. Timers of the window never fire, so a toast
// stays to be read and the event socket is not reconnected.
for (const [name, value] of Object.entries({
  window: { setTimeout: () => 0, babelDesktop: { serverUrl: "http://daemon.test", apiToken: "desktop-token" } },
  document: { documentElement: { dataset: {}, style: { setProperty: () => undefined } } },
  localStorage: { getItem: () => null, setItem: () => undefined },
  WebSocket: FakeEventSocket,
  fetch: daemon.fetch
})) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

const { useBabelStore } = await import("./useBabelStore.ts");
const store = () => useBabelStore.getState();

function reset(sessions: SessionRecord[]): void {
  daemon.reset(sessions);
  useBabelStore.setState({
    sessions,
    activeSessionId: null,
    messages: [],
    navHistory: [],
    navIndex: -1,
    workspaceDir: "",
    composerDraft: "",
    composerFocusRequests: 0,
    toastMessage: null,
    errorBanner: null,
    checkpoints: createCheckpointAvailability()
  });
}

async function waitFor(what: string, holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Gives every request that is under way the time to be answered and acted on. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function open(id: string): Promise<void> {
  await store().selectSession(id);
  await waitFor(`what the daemon says about ${id}`, () => store().checkpoints.sessionId === id);
}

test("opening a conversation asks the daemon what can be undone, and a late answer about another one is dropped", async () => {
  reset([session("a"), session("b"), session("c")]);
  daemon.statuses.set("a", status({ canUndo: true, undoCount: 1, latestUndoPrompt: "Refactor the parser" }));
  daemon.statuses.set("b", status({ supported: false, reason: "The workspace is not inside a git work tree." }));
  daemon.failing.add("GET /api/sessions/c/checkpoints");
  assert.deepEqual(store().checkpoints, createCheckpointAvailability());

  const answerAboutA = daemon.hold("GET /api/sessions/a/checkpoints");
  await store().selectSession("a");
  await open("b");
  assert.deepEqual(store().checkpoints, {
    sessionId: "b",
    supported: false,
    canUndo: false,
    canRedo: false,
    limits: LIMITS,
    reason: "The workspace is not inside a git work tree."
  });

  answerAboutA();
  await settled();
  assert.equal(store().checkpoints.sessionId, "b");

  await open("a");
  assert.deepEqual(store().checkpoints, { sessionId: "a", supported: true, canUndo: true, canRedo: false, limits: LIMITS, reason: null });

  // A daemon that does not answer leaves neither action offered, and the conversation says why.
  await open("c");
  assert.deepEqual(store().checkpoints, {
    sessionId: "c",
    supported: false,
    canUndo: false,
    canRedo: false,
    limits: CHECKPOINT_LIMITS,
    reason: "The Babel daemon did not answer the question whether this conversation has checkpoints."
  });

  await store().createNewSession();
  assert.equal(store().activeSessionId, "new");
  await waitFor("what the daemon says about the new conversation", () => store().checkpoints.sessionId === "new");
  assert.deepEqual(store().checkpoints, { sessionId: "new", supported: true, canUndo: false, canRedo: false, limits: LIMITS, reason: null });
});

test("the availability follows the turns, undos and redos the daemon reports", async () => {
  reset([session("a"), session("b")]);
  daemon.statuses.set("a", status());
  await store().initialize();
  await waitFor("what the daemon says about a", () => store().checkpoints.sessionId === "a");
  assert.deepEqual([store().checkpoints.canUndo, store().checkpoints.canRedo], [false, false]);
  const events = eventSockets.at(-1);
  assert.ok(events);
  assert.equal(events.url, "ws://daemon.test/ws/events?token=desktop-token");

  // Another client ran a turn of the viewed conversation that changed files.
  daemon.statuses.set("a", status({ canUndo: true, undoCount: 1 }));
  events.deliver({ type: "sessions.changed", sessionId: "a" });
  await waitFor("the undo of that turn", () => store().checkpoints.canUndo);

  // What changed in another conversation is not asked about.
  const asked = daemon.count("GET /api/sessions/a/checkpoints");
  events.deliver({ type: "sessions.changed", sessionId: "b" });
  await settled();
  assert.equal(daemon.count("GET /api/sessions/a/checkpoints"), asked);
  assert.equal(daemon.count("GET /api/sessions/b/checkpoints"), 0);

  // Another client undid the turn while the event socket was down.
  daemon.statuses.set("a", status({ canRedo: true, redoCount: 1 }));
  events.deliver({ type: "sync.init", activeSessionIds: [] });
  await waitFor("the redo of that turn", () => store().checkpoints.canRedo && !store().checkpoints.canUndo);

  // A turn of this window ends, and with it the redo.
  daemon.statuses.set("a", status({ canUndo: true, undoCount: 1 }));
  await store().sendPrompt("Rename the helper");
  await waitFor("the undo of the own turn", () => store().checkpoints.canUndo && !store().checkpoints.canRedo);
  assert.equal(daemon.count("POST /api/sessions/a/turns"), 1);
  assert.equal(store().errorBanner, null);
});

test("undo reports what can be done next and brings the prompt of the reverted turn back into an empty composer", async () => {
  reset([session("a")]);
  daemon.statuses.set("a", status({ canUndo: true, undoCount: 2, latestUndoPrompt: "Add a lexer" }));
  await open("a");

  daemon.undo = {
    body: undone({ seq: 2, restoredPrompt: "Add a lexer", changedFiles: ["src/lexer.ts", "src/parser.ts"], canUndo: true, canRedo: true })
  };
  const answer = daemon.hold("POST /api/sessions/a/undo");
  const restore = store().undoActiveSession();
  // Neither action is offered while the files are being restored.
  assert.equal(store().checkpoints.sessionId, null);
  answer();
  await restore;

  assert.deepEqual(store().checkpoints, { sessionId: "a", supported: true, canUndo: true, canRedo: true, limits: LIMITS, reason: null });
  assert.equal(store().composerDraft, "Add a lexer");
  assert.equal(store().composerFocusRequests, 1);
  assert.equal(store().toastMessage, "Restored 2 files to their state before the turn. Its prompt is back in the composer.");
  assert.equal(store().errorBanner, null);

  // A draft that is being written is not replaced by the prompt of the next reverted turn.
  store().setComposerDraft("Add a lexer, and keep the parser as it is");
  daemon.undo = { body: undone({ seq: 1, restoredPrompt: "Refactor the parser", changedFiles: ["src/parser.ts"], canUndo: false, canRedo: true }) };
  await store().undoActiveSession();
  assert.deepEqual([store().checkpoints.canUndo, store().checkpoints.canRedo], [false, true]);
  assert.equal(store().composerDraft, "Add a lexer, and keep the parser as it is");
  assert.equal(store().composerFocusRequests, 1);
  assert.equal(store().toastMessage, "Restored 1 file to its state before the turn.");
});

test("an answer the daemon gave before an undo does not replace what the undo reported", async () => {
  reset([session("a")]);
  daemon.statuses.set("a", status({ canUndo: true, undoCount: 1 }));
  await open("a");

  const lateAnswer = daemon.hold("GET /api/sessions/a/checkpoints");
  const asked = store().refreshCheckpoints();
  daemon.undo = { body: undone({ changedFiles: ["src/parser.ts"], canUndo: false, canRedo: true }) };
  await store().undoActiveSession();
  lateAnswer();
  await asked;
  assert.deepEqual(store().checkpoints, { sessionId: "a", supported: true, canUndo: false, canRedo: true, limits: LIMITS, reason: null });
});

test("redo reports what can be done next and leaves the composer alone", async () => {
  reset([session("a")]);
  daemon.statuses.set("a", status({ canRedo: true, redoCount: 1 }));
  await open("a");

  daemon.redo = { body: redone({ changedFiles: ["src/parser.ts"], canUndo: true, canRedo: false }) };
  const answer = daemon.hold("POST /api/sessions/a/redo");
  const restore = store().redoActiveSession();
  assert.equal(store().checkpoints.sessionId, null);
  answer();
  await restore;

  assert.deepEqual(store().checkpoints, { sessionId: "a", supported: true, canUndo: true, canRedo: false, limits: LIMITS, reason: null });
  assert.equal(store().composerDraft, "");
  assert.equal(store().composerFocusRequests, 0);
  assert.equal(store().toastMessage, "Restored 1 file to its state after the turn.");
  assert.equal(store().errorBanner, null);
});

test("a refused undo or redo shows the reason and asks the daemon again what can be done", async () => {
  reset([session("a")]);
  daemon.statuses.set("a", status({ canUndo: true, canRedo: true, undoCount: 1, redoCount: 1 }));
  await open("a");

  // Another client undid the turn in the meantime.
  daemon.statuses.set("a", status({ canRedo: true, redoCount: 2 }));
  const nothingToUndo = "Nothing to undo: no turn of this conversation has a checkpoint of the workspace files.";
  daemon.undo = { status: 400, body: { error: nothingToUndo, code: "nothing_to_undo" } };
  await store().undoActiveSession();
  assert.equal(store().errorBanner, nothingToUndo);
  assert.equal(store().toastMessage, null);
  assert.equal(store().composerDraft, "");
  await waitFor("what the daemon says after the refusal", () => store().checkpoints.sessionId === "a");
  assert.deepEqual([store().checkpoints.canUndo, store().checkpoints.canRedo], [false, true]);

  const busy = 'Session "a" already has an active turn running. Abort it first or wait for completion.';
  daemon.redo = { status: 409, body: { error: busy } };
  await store().redoActiveSession();
  assert.equal(store().errorBanner, busy);
  assert.equal(store().toastMessage, null);
  await waitFor("what the daemon says after the second refusal", () => store().checkpoints.sessionId === "a");
  assert.deepEqual([store().checkpoints.canUndo, store().checkpoints.canRedo], [false, true]);
});

test("an undo that ends after another conversation was opened leaves that conversation alone", async () => {
  reset([session("a"), session("b")]);
  daemon.statuses.set("a", status({ canUndo: true, undoCount: 1 }));
  daemon.statuses.set("b", status({ canRedo: true, redoCount: 1 }));
  await open("a");

  daemon.undo = { body: undone({ restoredPrompt: "Refactor the parser", changedFiles: ["src/parser.ts"], canUndo: false, canRedo: false }) };
  const answer = daemon.hold("POST /api/sessions/a/undo");
  const restore = store().undoActiveSession();
  await open("b");
  answer();
  await restore;

  assert.deepEqual(store().checkpoints, { sessionId: "b", supported: true, canUndo: false, canRedo: true, limits: LIMITS, reason: null });
  assert.equal(store().composerDraft, "");
  assert.equal(store().composerFocusRequests, 0);
  assert.equal(store().toastMessage, "Restored 1 file to its state before the turn.");
});
