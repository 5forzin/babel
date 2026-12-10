import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CONTEXT_TOKENS,
  EARLIER_CONVERSATION_CLOSE,
  EARLIER_CONVERSATION_OPEN,
  MAX_HISTORY_BUDGET_CHARS,
  TOOL_DIGEST_HEADER,
  buildBudgetedHistory,
  countReplayedMessages,
  renderCompactionSummary,
  renderToolDigest,
  resolveHistoryBudgetChars
} from "../dist/session-history.js";
import type { HistorySourceMessage } from "../dist/session-history.js";

/** Text of exactly 100 characters that starts with `label`. */
function hundred(label: string): string {
  return `${label}:${"x".repeat(99 - label.length)}`;
}

/** A conversation of `exchanges` user messages and their replies, 100 characters each: m1, m2, ... */
function conversation(exchanges: number): HistorySourceMessage[] {
  const messages: HistorySourceMessage[] = [];
  for (let index = 1; index <= exchanges; index += 1) {
    messages.push({ id: `m${messages.length + 1}`, role: "user", content: hundred(`question ${index}`) });
    messages.push({ id: `m${messages.length + 1}`, role: "assistant", content: hundred(`answer ${index}`) });
  }
  return messages;
}

function earlierConversation(openingRequest: string | null, summary: string | null): string {
  return [
    `${EARLIER_CONVERSATION_OPEN}\nMessages before this point are not replayed in full.`,
    ...(openingRequest ? [`Request that opened the conversation:\n${openingRequest}`] : []),
    ...(summary ? [`Summary of the compacted conversation:\n${summary}`] : []),
    EARLIER_CONVERSATION_CLOSE
  ].join("\n\n");
}

const plain = (messages: HistorySourceMessage[]) => messages.map((m) => ({ role: m.role, content: m.content }));

test("resolveHistoryBudgetChars follows the context window and falls back to a default", () => {
  assert.equal(resolveHistoryBudgetChars(200_000), 180_000);
  assert.equal(resolveHistoryBudgetChars(256_000), 230_400);
  assert.equal(resolveHistoryBudgetChars(1_000_000), MAX_HISTORY_BUDGET_CHARS, "a very large window is capped");
  assert.equal(MAX_HISTORY_BUDGET_CHARS, 400_000);

  const fallback = resolveHistoryBudgetChars(DEFAULT_CONTEXT_TOKENS);
  assert.equal(fallback, 115_200);
  for (const unknown of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(resolveHistoryBudgetChars(unknown), fallback, `window ${String(unknown)}`);
  }
});

test("renderToolDigest lists each call with its target and outcome", () => {
  assert.equal(renderToolDigest([]), "");
  assert.equal(
    renderToolDigest([
      { name: "babel_fs_edit", inputSummary: "src/app.ts", ok: true },
      { name: "babel_shell", inputSummary: "pnpm test\n  --filter daemon", ok: false },
      { name: "babel_fs_read", inputSummary: "" }
    ]),
    [
      TOOL_DIGEST_HEADER,
      "- babel_fs_edit src/app.ts (ok)",
      "- babel_shell pnpm test --filter daemon (failed)",
      "- babel_fs_read (no result)"
    ].join("\n")
  );

  const long = renderToolDigest([{ name: "babel_shell", inputSummary: "y".repeat(500), ok: true }]);
  assert.equal(long, `${TOOL_DIGEST_HEADER}\n- babel_shell ${"y".repeat(140)}... (ok)`);

  const many = Array.from({ length: 30 }, (_, index) => ({ name: "babel_fs_read", inputSummary: `file${index + 1}.ts`, ok: true }));
  const lines = renderToolDigest(many).split("\n");
  assert.equal(lines.length, 26, "the header, a note for the calls left out, and the last 24 calls");
  assert.equal(lines[1], "- (6 earlier calls not listed)");
  assert.equal(lines[2], "- babel_fs_read file7.ts (ok)");
  assert.equal(lines[25], "- babel_fs_read file30.ts (ok)");
});

test("buildBudgetedHistory replays a conversation that fits in full, with a tool digest on each reply", () => {
  const messages: HistorySourceMessage[] = [
    { id: "m1", role: "user", content: "  Build the parser  " },
    {
      id: "m2",
      role: "assistant",
      content: "Done.",
      toolCalls: [{ name: "babel_fs_write", inputSummary: "src/parser.ts", ok: true }]
    },
    { id: "m3", role: "system", content: "Transferred context to another model" },
    { id: "m4", role: "user", content: "Add tests" },
    // A reply that only called tools is still replayed, as the record of what it did.
    { id: "m5", role: "assistant", content: "", toolCalls: [{ name: "babel_shell", inputSummary: "pnpm test", ok: false }] },
    { id: "m6", role: "assistant", content: "   " }
  ];

  const replay = buildBudgetedHistory({ messages, floorMessageId: null, compactionSummary: null, budgetChars: 10_000 });
  assert.deepEqual(replay.history, [
    { role: "user", content: "Build the parser" },
    { role: "assistant", content: `Done.\n\n${TOOL_DIGEST_HEADER}\n- babel_fs_write src/parser.ts (ok)` },
    { role: "user", content: "Add tests" },
    { role: "assistant", content: `${TOOL_DIGEST_HEADER}\n- babel_shell pnpm test (failed)` }
  ]);
  assert.equal(replay.floorMessageId, null);
  assert.equal(replay.omittedMessages, 0);
});

test("buildBudgetedHistory keeps one prefix from turn to turn and moves its floor in halves", () => {
  const BUDGET = 2_000;
  let floor: string | null = null;
  const replayAfter = (exchanges: number) => {
    const replay = buildBudgetedHistory({
      messages: conversation(exchanges),
      floorMessageId: floor,
      compactionSummary: null,
      budgetChars: BUDGET
    });
    floor = replay.floorMessageId;
    return replay;
  };

  // Ten exchanges are 2000 characters and fit: every turn replays the turn before it and appends.
  let previous = replayAfter(1);
  for (let exchanges = 2; exchanges <= 10; exchanges += 1) {
    const current = replayAfter(exchanges);
    assert.equal(current.floorMessageId, null);
    assert.deepEqual(current.history, plain(conversation(exchanges)));
    assert.deepEqual(current.history.slice(0, previous.history.length), previous.history, `turn ${exchanges} extends turn ${exchanges - 1}`);
    previous = current;
  }

  // The eleventh exchange exceeds the budget. The floor moves to the first user message that has
  // at least half of the window before it, and the request that opened the session stays pinned.
  const opening = conversation(1)[0].content;
  const pinned = { role: "user", content: earlierConversation(opening, null), pinned: true };
  const stepped = replayAfter(11);
  assert.equal(stepped.floorMessageId, "m13");
  assert.equal(stepped.omittedMessages, 12);
  assert.deepEqual(stepped.history, [pinned, ...plain(conversation(11).slice(12))]);

  // The floor is persisted, so the following turns start at the same message: each one repeats
  // the turn before it, pinned entry included, and appends to it.
  previous = stepped;
  for (let exchanges = 12; exchanges <= 14; exchanges += 1) {
    const current = replayAfter(exchanges);
    assert.equal(current.floorMessageId, "m13", `turn ${exchanges} keeps the floor`);
    assert.deepEqual(current.history.slice(0, previous.history.length), previous.history, `turn ${exchanges} extends turn ${exchanges - 1}`);
    assert.equal(current.history.length, previous.history.length + 2);
    previous = current;
  }

  // Once the window is full again the floor moves by half of it, not by a single message.
  const steppedAgain = replayAfter(15);
  assert.equal(steppedAgain.floorMessageId, "m23");
  assert.equal(steppedAgain.omittedMessages, 22);
  assert.deepEqual(steppedAgain.history, [pinned, ...plain(conversation(15).slice(22))]);

  // The same transcript, floor and budget always give the same history.
  assert.deepEqual(replayAfter(15), steppedAgain);
});

test("buildBudgetedHistory honours a persisted floor and ignores one that names no message", () => {
  const messages = conversation(6);
  const opening = messages[0].content;

  // Everything would fit, but the floor stays where it was persisted: moving it back would change
  // the prefix the provider has cached.
  const kept = buildBudgetedHistory({ messages, floorMessageId: "m9", compactionSummary: null, budgetChars: 100_000 });
  assert.equal(kept.floorMessageId, "m9");
  assert.equal(kept.omittedMessages, 8);
  assert.deepEqual(kept.history, [
    { role: "user", content: earlierConversation(opening, null), pinned: true },
    ...plain(messages.slice(8))
  ]);

  const unknown = buildBudgetedHistory({ messages, floorMessageId: "gone", compactionSummary: null, budgetChars: 100_000 });
  assert.equal(unknown.floorMessageId, null);
  assert.deepEqual(unknown.history, plain(messages));
});

test("buildBudgetedHistory puts the compaction summary at the start of the replayed window", () => {
  const before = conversation(3);
  const marker: HistorySourceMessage = { id: "marker", role: "system", content: "Compacted 6 messages into a summary" };
  const after: HistorySourceMessage[] = [
    { id: "n1", role: "user", content: "Continue with the exporter" },
    { id: "n2", role: "assistant", content: "Exporter started." }
  ];
  const summary = "Goal:\nBuild the importer";
  const expectedPinned = {
    role: "user",
    content: earlierConversation(before[0].content, summary),
    pinned: true
  };

  // Right after the compaction nothing but the summary is replayed.
  const fresh = buildBudgetedHistory({
    messages: [...before, marker],
    floorMessageId: "marker",
    compactionSummary: summary,
    budgetChars: 100_000
  });
  assert.deepEqual(fresh.history, [expectedPinned]);
  assert.equal(fresh.floorMessageId, "marker");
  assert.equal(fresh.omittedMessages, 6);

  // Later turns follow the summary; none of the compacted messages comes back.
  const later = buildBudgetedHistory({
    messages: [...before, marker, ...after],
    floorMessageId: "marker",
    compactionSummary: `  ${summary}\n`,
    budgetChars: 100_000
  });
  assert.deepEqual(later.history, [expectedPinned, ...plain(after)]);
  assert.equal(later.history.some((entry) => entry.content.includes("answer 2")), false);
});

test("buildBudgetedHistory bounds a single oversized message and never drops the newest request", () => {
  const huge = `${"h".repeat(3_000)}${"t".repeat(3_000)}`;
  const messages: HistorySourceMessage[] = [
    { id: "m1", role: "user", content: "Summarize the log" },
    { id: "m2", role: "assistant", content: huge },
    { id: "m3", role: "user", content: "Shorter please" }
  ];

  // With a budget of 2000 characters one message may take 500 of them.
  const replay = buildBudgetedHistory({ messages, floorMessageId: null, compactionSummary: null, budgetChars: 2_000 });
  assert.deepEqual(replay.history, [
    { role: "user", content: "Summarize the log" },
    { role: "assistant", content: `${"h".repeat(250)}\n[... 5500 chars omitted ...]\n${"t".repeat(250)}` },
    { role: "user", content: "Shorter please" }
  ]);

  // A window that cannot be shortened any further is replayed although it exceeds the budget.
  const tight = buildBudgetedHistory({ messages, floorMessageId: null, compactionSummary: null, budgetChars: 100 });
  assert.equal(tight.floorMessageId, "m3");
  assert.equal(tight.history[tight.history.length - 1].content, "Shorter please");
  assert.equal(tight.history[0].pinned, true);
});

test("buildBudgetedHistory starts with a user message when nothing stands in for earlier conversation", () => {
  const messages: HistorySourceMessage[] = [
    { id: "m1", role: "assistant", content: "Welcome back." },
    { id: "m2", role: "user", content: "Hello" },
    { id: "m3", role: "assistant", content: "Hi." }
  ];
  const replay = buildBudgetedHistory({ messages, floorMessageId: null, compactionSummary: null, budgetChars: 10_000 });
  assert.deepEqual(replay.history, [
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi." }
  ]);
});

test("countReplayedMessages counts the user and assistant messages at or above the floor", () => {
  const messages: HistorySourceMessage[] = [
    ...conversation(2),
    { id: "marker", role: "system", content: "Compacted 4 messages into a summary" },
    { id: "n1", role: "user", content: "Next" }
  ];
  assert.equal(countReplayedMessages(messages, null), 5);
  assert.equal(countReplayedMessages(messages, "m3"), 3);
  assert.equal(countReplayedMessages(messages, "marker"), 1);
  assert.equal(countReplayedMessages(messages.slice(0, 5), "marker"), 0);
  assert.equal(countReplayedMessages(messages, "gone"), 5, "an unknown floor counts from the first message");
  assert.equal(countReplayedMessages([], null), 0);
});

test("renderCompactionSummary states the goal, later requests, touched files and recent progress", () => {
  const editSummary = '{"file_path":"C:\\\\repo\\\\src\\\\quote.ts","old_string":"a"';
  const messages: HistorySourceMessage[] = [
    { id: "m1", role: "user", content: "Build a CSV parser\nwith streaming support" },
    {
      id: "m2",
      role: "assistant",
      content: "Created the parser.",
      toolCalls: [
        { name: "babel_fs_write", inputSummary: "src/parser.ts", ok: true },
        { name: "babel_shell", inputSummary: "pnpm test", ok: false }
      ]
    },
    { id: "m3", role: "system", content: "Transferred context to another model" },
    { id: "m4", role: "user", content: "Handle quoted   fields\ntoo" },
    {
      id: "m5",
      role: "assistant",
      content: "Quoted fields\nwork now.",
      toolCalls: [
        // The Claude CLI summarizes a call by the start of its JSON arguments.
        { name: "Edit", inputSummary: editSummary, ok: true },
        { name: "babel_fs_edit", inputSummary: "src/broken.ts", ok: false }
      ]
    }
  ];
  const input = { messages, packet: { touchedFiles: ["src/parser.ts", "README.md"], gitBranch: "feature/csv" } };

  const summary = renderCompactionSummary(input);
  assert.equal(
    summary,
    [
      "Goal:\nBuild a CSV parser\nwith streaming support",
      "Requests and decisions since, oldest first:\n- Handle quoted fields too",
      // Files changed in git, then files written by a successful call; a failed edit changed nothing.
      "Files touched:\n- src/parser.ts\n- README.md\n- C:\\repo\\src\\quote.ts",
      [
        "Recent progress, oldest first:",
        "- Created the parser.",
        "- Quoted fields work now.",
        "Most recent tool calls:",
        "- babel_fs_write src/parser.ts (ok)",
        "- babel_shell pnpm test (failed)",
        `- Edit ${editSummary} (ok)`,
        "- babel_fs_edit src/broken.ts (failed)"
      ].join("\n"),
      "Git branch: feature/csv"
    ].join("\n\n")
  );
  assert.equal(renderCompactionSummary(input), summary, "the same transcript gives the same summary");
  assert.equal(renderCompactionSummary({ messages: [], packet: { touchedFiles: [], gitBranch: null } }), "");
});

test("renderCompactionSummary keeps the most recent requests and replies of a long conversation", () => {
  const messages: HistorySourceMessage[] = [];
  for (let index = 1; index <= 20; index += 1) {
    messages.push({ id: `u${index}`, role: "user", content: `request ${index}` });
    messages.push({ id: `a${index}`, role: "assistant", content: `reply ${index}` });
  }
  const sections = renderCompactionSummary({ messages, packet: { touchedFiles: [], gitBranch: null } }).split("\n\n");

  assert.deepEqual(sections, [
    "Goal:\nrequest 1",
    ["Requests and decisions since, oldest first:", ...Array.from({ length: 12 }, (_, index) => `- request ${index + 9}`)].join("\n"),
    "Recent progress, oldest first:\n- reply 18\n- reply 19\n- reply 20"
  ]);
});
