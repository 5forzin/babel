import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_SETTLED_IDS,
  applyPermissionEvent,
  createPermissionState,
  pendingPermissionsFor,
  permissionRequested,
  permissionSettled,
  permissionsLimitedTo,
  permissionsReconciled,
  readPermissionEvent,
  sessionPermissionsCleared
} from "./permissions.ts";
import type { PendingPermission, PermissionEvent, PermissionState } from "./permissions.ts";

function request(requestId: string, sessionId = "s1", extra: Partial<PendingPermission> = {}): PendingPermission {
  return { requestId, sessionId, toolName: "babel_shell_exec", inputSummary: "pnpm test", canAlwaysAllow: true, ...extra };
}

function announced(item: PendingPermission): PermissionEvent {
  return { type: "permission.request", ...item };
}

function resolved(item: PendingPermission, decision: "allow" | "always" | "deny" = "allow"): PermissionEvent {
  return { type: "permission.resolved", requestId: item.requestId, sessionId: item.sessionId, decision };
}

function ids(state: PermissionState, sessionId: string): string[] {
  return pendingPermissionsFor(state, sessionId).map((item) => item.requestId);
}

test("a request announced on the turn stream and on the event socket is tracked once", () => {
  const first = request("perm_a", "s1", { detail: "pnpm test --filter daemon" });
  const fromStream = applyPermissionEvent(createPermissionState(), announced(first));
  assert.deepEqual(pendingPermissionsFor(fromStream, "s1"), [first]);

  const fromSocket = applyPermissionEvent(fromStream, announced(first));
  assert.equal(fromSocket, fromStream, "the second copy leaves the state as it is");

  const second = applyPermissionEvent(fromSocket, announced(request("perm_b")));
  assert.deepEqual(ids(second, "s1"), ["perm_a", "perm_b"], "requests stay in the order they arrived");
  assert.equal("type" in pendingPermissionsFor(second, "s1")[0], false, "only the fields of the request are kept");
});

test("requests are kept per session, and a session without any always yields the same empty list", () => {
  let state = createPermissionState();
  state = permissionRequested(state, request("perm_a", "s1"));
  state = permissionRequested(state, request("perm_b", "s2"));
  state = permissionRequested(state, request("perm_c", "__proto__"));

  assert.deepEqual(ids(state, "s1"), ["perm_a"]);
  assert.deepEqual(ids(state, "s2"), ["perm_b"]);
  assert.deepEqual(ids(state, "__proto__"), ["perm_c"], "a session id is never read as a property name");
  assert.deepEqual(ids(state, "constructor"), []);

  const none = pendingPermissionsFor(state, "unknown");
  assert.deepEqual(none, []);
  assert.equal(pendingPermissionsFor(state, null), none);
  assert.equal(pendingPermissionsFor(createPermissionState(), "s1"), none);
  assert.equal(pendingPermissionsFor(state, "s1"), pendingPermissionsFor(state, "s1"), "an unchanged list keeps its identity");
});

test("a resolved request is removed, and a late copy of its announcement does not bring it back", () => {
  const first = request("perm_a");
  const second = request("perm_b");
  let state = applyPermissionEvent(createPermissionState(), announced(first));
  state = applyPermissionEvent(state, announced(second));

  state = applyPermissionEvent(state, resolved(first, "deny"));
  assert.deepEqual(ids(state, "s1"), ["perm_b"]);
  assert.equal(applyPermissionEvent(state, resolved(first, "deny")), state, "the second copy of the resolution changes nothing");
  assert.equal(applyPermissionEvent(state, announced(first)), state);

  state = applyPermissionEvent(state, resolved(second, "always"));
  assert.deepEqual(ids(state, "s1"), []);
  assert.equal(state.bySession.has("s1"), false, "a session without requests is not kept");
});

test("a resolution that overtakes its announcement leaves nothing to answer", () => {
  const overtaken = request("perm_a");
  let state = applyPermissionEvent(createPermissionState(), resolved(overtaken));
  assert.deepEqual(state.settled, ["perm_a"]);

  state = applyPermissionEvent(state, announced(overtaken));
  assert.deepEqual(ids(state, "s1"), []);

  // An answer the daemon accepted, or no longer knew, closes the request the same way.
  state = permissionRequested(state, request("perm_b"));
  state = permissionSettled(state, "s1", "perm_b");
  assert.deepEqual(ids(state, "s1"), []);
  assert.equal(permissionRequested(state, request("perm_b")), state);
});

test("the list fetched for a session replaces what was known before it and keeps what arrived since", () => {
  let state = createPermissionState();
  state = permissionRequested(state, request("perm_a"));
  state = permissionRequested(state, request("perm_b"));
  state = permissionRequested(state, request("perm_other", "s2"));
  const knownBefore = ids(state, "s1");

  // While the list is on its way, one request is announced and another is resolved.
  state = permissionRequested(state, request("perm_d"));
  const listed = [
    { ...request("perm_b"), createdAt: "2026-01-01T00:00:00.000Z" },
    { ...request("perm_c"), createdAt: "2026-01-01T00:00:01.000Z" },
    { ...request("perm_e"), createdAt: "2026-01-01T00:00:02.000Z" },
    { ...request("perm_c"), createdAt: "2026-01-01T00:00:01.000Z" },
    { ...request("perm_foreign", "s3"), createdAt: "2026-01-01T00:00:03.000Z" },
    "not a request"
  ];
  state = permissionSettled(state, "s1", "perm_e");

  const synced = permissionsReconciled(state, "s1", listed, knownBefore);
  assert.deepEqual(ids(synced, "s1"), ["perm_b", "perm_c", "perm_d"]);
  assert.equal("createdAt" in pendingPermissionsFor(synced, "s1")[1], false);
  assert.deepEqual(ids(synced, "s2"), ["perm_other"], "other sessions are left alone");
  assert.deepEqual(ids(synced, "s3"), []);

  // perm_a was known before the list was asked for and is not on it: it is over for good.
  assert.equal(permissionRequested(synced, request("perm_a")), synced);
  // perm_e was resolved while the list, which still had it, was on its way.
  assert.equal(synced.settled.includes("perm_e"), true);

  const same = permissionsReconciled(synced, "s1", [request("perm_b"), request("perm_c"), request("perm_d")], ids(synced, "s1"));
  assert.equal(same, synced, "a list that matches the state leaves it as it is");

  // The same list, asked for when perm_d was already known, says that perm_d is over.
  const later = permissionsReconciled(synced, "s1", listed, ids(synced, "s1"));
  assert.deepEqual(ids(later, "s1"), ["perm_b", "perm_c"]);
  assert.equal(permissionRequested(later, request("perm_d")), later);

  const empty = permissionsReconciled(synced, "s1", [], ids(synced, "s1"));
  assert.deepEqual(ids(empty, "s1"), []);
  assert.deepEqual(ids(empty, "s2"), ["perm_other"]);
});

test("a session whose turn ended keeps no request, and only running sessions keep theirs", () => {
  let state = createPermissionState();
  state = permissionRequested(state, request("perm_a", "s1"));
  state = permissionRequested(state, request("perm_b", "s1"));
  state = permissionRequested(state, request("perm_c", "s2"));
  state = permissionRequested(state, request("perm_d", "s3"));

  const ended = sessionPermissionsCleared(state, "s1");
  assert.deepEqual(ids(ended, "s1"), []);
  assert.deepEqual(ids(ended, "s2"), ["perm_c"]);
  assert.equal(permissionRequested(ended, request("perm_a", "s1")), ended, "a late announcement of an ended turn is ignored");
  assert.equal(sessionPermissionsCleared(ended, "s1"), ended);
  assert.equal(sessionPermissionsCleared(ended, "unknown"), ended);

  const running = permissionsLimitedTo(state, ["s2", "s9"]);
  assert.deepEqual(ids(running, "s1"), []);
  assert.deepEqual(ids(running, "s2"), ["perm_c"]);
  assert.deepEqual(ids(running, "s3"), []);
  assert.equal(permissionRequested(running, request("perm_d", "s3")), running);
  assert.equal(permissionsLimitedTo(state, ["s1", "s2", "s3"]), state);
});

test("the memory of finished requests is bounded and keeps the most recent ones", () => {
  let state = createPermissionState();
  for (let index = 0; index < MAX_SETTLED_IDS + 40; index += 1) {
    state = permissionSettled(state, "s1", `perm_${index}`);
  }
  assert.equal(state.settled.length, MAX_SETTLED_IDS);
  assert.equal(state.settled[0], "perm_40");
  assert.equal(state.settled.at(-1), `perm_${MAX_SETTLED_IDS + 39}`);
  assert.equal(permissionRequested(state, request(`perm_${MAX_SETTLED_IDS + 39}`)), state);
});

test("readPermissionEvent recognizes the two permission events among the messages of the event socket", () => {
  const item = request("perm_a", "s1", { detail: "pnpm test --filter daemon", canAlwaysAllow: false });
  assert.deepEqual(readPermissionEvent(JSON.parse(JSON.stringify(announced(item)))), announced(item));
  assert.deepEqual(readPermissionEvent(announced(request("perm_b"))), announced(request("perm_b")));
  assert.deepEqual(readPermissionEvent({ ...resolved(item, "always"), extra: 1 }), resolved(item, "always"));

  for (const other of [
    null,
    "permission.request",
    [],
    { type: "turn.state", sessionId: "s1", active: false },
    { type: "sync.init", activeSessionIds: ["s1"] },
    { type: "permission.request", sessionId: "s1", toolName: "Bash", inputSummary: "ls", canAlwaysAllow: true },
    { type: "permission.request", requestId: "", sessionId: "s1", toolName: "Bash", inputSummary: "ls", canAlwaysAllow: true },
    { type: "permission.request", requestId: "perm_a", sessionId: 7, toolName: "Bash", inputSummary: "ls", canAlwaysAllow: true },
    { type: "permission.resolved", requestId: "perm_a", sessionId: "s1", decision: "maybe" },
    { type: "permission.resolved", requestId: "perm_a", decision: "allow" }
  ]) {
    assert.equal(readPermissionEvent(other), null, JSON.stringify(other));
  }

  // A request can be answered with its two ids alone, so it is shown even when the rest is missing.
  assert.deepEqual(readPermissionEvent({ type: "permission.request", requestId: "perm_c", sessionId: "s1", canAlwaysAllow: "yes" }), {
    type: "permission.request",
    requestId: "perm_c",
    sessionId: "s1",
    toolName: "",
    inputSummary: "",
    canAlwaysAllow: false
  });
});
