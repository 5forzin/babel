import type { NormalizedAgentEvent, PendingPermissionRequest } from "@babel-harness/contracts";

/** The two events with which the daemon announces a permission request and closes it. */
export type PermissionEvent = Extract<NormalizedAgentEvent, { type: "permission.request" | "permission.resolved" }>;

/** A tool call that waits for approval, as the Desktop shows it. */
export type PendingPermission = Pick<
  PendingPermissionRequest,
  "requestId" | "sessionId" | "toolName" | "inputSummary" | "detail" | "canAlwaysAllow"
>;

/**
 * The permission requests the Desktop knows about.
 *
 * A request can reach the Desktop three ways: on the stream of a turn the Desktop started, on the
 * daemon's event socket, and in the list fetched when a session is opened or the socket reconnects.
 * Nothing orders these against each other, so every transition below is idempotent, and a request
 * known to be over is remembered for a while: a late copy of its announcement must not bring it back.
 *
 * A request is recorded as over only on the daemon's word (its event, its answer to a decision, its
 * list, the end of the turn). A request that was wrongly taken for finished would stay hidden while
 * its turn waits for it.
 */
export interface PermissionState {
  /** Requests that wait for an answer, per session, oldest first. */
  bySession: ReadonlyMap<string, readonly PendingPermission[]>;
  /** Ids of requests that are over, oldest first, at most MAX_SETTLED_IDS of them. */
  settled: readonly string[];
}

export const MAX_SETTLED_IDS = 256;

// One shared list for every session without requests, so that a store selector returns the same
// value until something changes.
const NO_PENDING: readonly PendingPermission[] = Object.freeze([]);

export function createPermissionState(): PermissionState {
  return { bySession: new Map(), settled: [] };
}

export function pendingPermissionsFor(state: PermissionState, sessionId: string | null): readonly PendingPermission[] {
  return (sessionId !== null && state.bySession.get(sessionId)) || NO_PENDING;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads a request from data the daemon sent. Only the two ids are required, because they are what
 * an answer needs: a request with a missing display field is still shown, and can still be refused.
 */
function readPendingPermission(value: unknown): PendingPermission | null {
  if (!isRecord(value)) return null;
  const { requestId, sessionId, toolName, inputSummary, detail, canAlwaysAllow } = value;
  if (typeof requestId !== "string" || !requestId || typeof sessionId !== "string" || !sessionId) return null;
  return {
    requestId,
    sessionId,
    toolName: typeof toolName === "string" ? toolName : "",
    inputSummary: typeof inputSummary === "string" ? inputSummary : "",
    ...(typeof detail === "string" && detail ? { detail } : {}),
    canAlwaysAllow: canAlwaysAllow === true
  };
}

/** Recognizes a permission event among the messages of the daemon's event socket. */
export function readPermissionEvent(value: unknown): PermissionEvent | null {
  if (!isRecord(value)) return null;
  if (value.type === "permission.request") {
    const request = readPendingPermission(value);
    return request ? { type: "permission.request", ...request } : null;
  }
  if (value.type !== "permission.resolved") return null;
  const { requestId, sessionId, decision } = value;
  if (typeof requestId !== "string" || !requestId || typeof sessionId !== "string" || !sessionId) return null;
  if (decision !== "allow" && decision !== "always" && decision !== "deny") return null;
  return { type: "permission.resolved", requestId, sessionId, decision };
}

function withSessionRequests(
  bySession: PermissionState["bySession"],
  sessionId: string,
  requests: readonly PendingPermission[]
): PermissionState["bySession"] {
  const next = new Map(bySession);
  if (requests.length > 0) next.set(sessionId, requests);
  else next.delete(sessionId);
  return next;
}

function withSettled(settled: readonly string[], requestIds: readonly string[]): readonly string[] {
  const added = requestIds.filter((id, index) => !settled.includes(id) && requestIds.indexOf(id) === index);
  return added.length === 0 ? settled : [...settled, ...added].slice(-MAX_SETTLED_IDS);
}

/** Records a request that waits for an answer. A copy of a known or finished request changes nothing. */
export function permissionRequested(state: PermissionState, request: PendingPermission): PermissionState {
  const incoming = readPendingPermission(request);
  if (!incoming || state.settled.includes(incoming.requestId)) return state;
  const known = pendingPermissionsFor(state, incoming.sessionId);
  if (known.some((item) => item.requestId === incoming.requestId)) return state;
  return { ...state, bySession: withSessionRequests(state.bySession, incoming.sessionId, [...known, incoming]) };
}

/** Records that a request is over: answered here or elsewhere, or cancelled with its turn. */
export function permissionSettled(state: PermissionState, sessionId: string, requestId: string): PermissionState {
  const known = pendingPermissionsFor(state, sessionId);
  const remaining = known.filter((item) => item.requestId !== requestId);
  const settled = withSettled(state.settled, [requestId]);
  if (remaining.length === known.length && settled === state.settled) return state;
  return {
    bySession: remaining.length === known.length ? state.bySession : withSessionRequests(state.bySession, sessionId, remaining),
    settled
  };
}

export function applyPermissionEvent(state: PermissionState, event: PermissionEvent): PermissionState {
  return event.type === "permission.request"
    ? permissionRequested(state, event)
    : permissionSettled(state, event.sessionId, event.requestId);
}

/**
 * Brings the requests of one session in line with the list the daemon returned for it.
 *
 * `knownBefore` names the requests the state held for the session when the list was asked for. One
 * of those that the list no longer has is over. A request that is in the state but neither on the
 * list nor in `knownBefore` was announced while the list was on its way, and stays. A request that
 * was closed in the meantime stays closed even if the list, being older, still has it.
 */
export function permissionsReconciled(
  state: PermissionState,
  sessionId: string,
  listed: readonly unknown[],
  knownBefore: readonly string[]
): PermissionState {
  const current = pendingPermissionsFor(state, sessionId);
  const onList: PendingPermission[] = [];
  for (const entry of listed) {
    const request = readPendingPermission(entry);
    if (!request || request.sessionId !== sessionId) continue;
    if (!onList.some((item) => item.requestId === request.requestId)) onList.push(request);
  }
  const isListed = (requestId: string): boolean => onList.some((item) => item.requestId === requestId);

  const over = current.filter((item) => knownBefore.includes(item.requestId) && !isListed(item.requestId));
  const settled = withSettled(
    state.settled,
    over.map((item) => item.requestId)
  );
  const next = [
    ...onList
      .filter((item) => !settled.includes(item.requestId))
      .map((item) => current.find((known) => known.requestId === item.requestId) ?? item),
    ...current.filter((item) => !isListed(item.requestId) && !knownBefore.includes(item.requestId))
  ];

  const unchanged = next.length === current.length && next.every((item, index) => item === current[index]);
  if (unchanged && settled === state.settled) return state;
  return { bySession: unchanged ? state.bySession : withSessionRequests(state.bySession, sessionId, next), settled };
}

/** Closes every request of a session: its turn has ended, or the session is gone. */
export function sessionPermissionsCleared(state: PermissionState, sessionId: string): PermissionState {
  const known = pendingPermissionsFor(state, sessionId);
  if (known.length === 0) return state;
  return {
    bySession: withSessionRequests(state.bySession, sessionId, []),
    settled: withSettled(
      state.settled,
      known.map((item) => item.requestId)
    )
  };
}

/** Keeps the requests of the named sessions, the ones with a turn in progress, and closes the rest. */
export function permissionsLimitedTo(state: PermissionState, sessionIds: readonly string[]): PermissionState {
  let next = state;
  for (const sessionId of state.bySession.keys()) {
    if (!sessionIds.includes(sessionId)) next = sessionPermissionsCleared(next, sessionId);
  }
  return next;
}
