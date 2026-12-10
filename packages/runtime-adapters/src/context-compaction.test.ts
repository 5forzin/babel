import assert from "node:assert/strict";
import test from "node:test";
import {
  TOOL_RESULT_ELISION_KEEP_ROUNDS,
  TOOL_RESULT_ELISION_MIN_CHARS,
  TOOL_RESULT_ELISION_THRESHOLD,
  elideAnthropicToolResults,
  elideOpenAiToolResults,
  shouldElideToolResults,
  toolResultElisionMarker
} from "../dist/index.js";

const big = (label: string): string => `${label}:${"x".repeat(TOOL_RESULT_ELISION_MIN_CHARS + 500)}`;

test("shouldElideToolResults triggers only above 70% of a known context window", () => {
  assert.equal(TOOL_RESULT_ELISION_THRESHOLD, 0.7);
  assert.equal(TOOL_RESULT_ELISION_KEEP_ROUNDS, 3);

  assert.equal(shouldElideToolResults(6_999, 10_000), false);
  assert.equal(shouldElideToolResults(7_000, 10_000), false, "exactly 70% is not above it");
  assert.equal(shouldElideToolResults(7_001, 10_000), true);
  assert.equal(shouldElideToolResults(250_000, 200_000), true);

  assert.equal(shouldElideToolResults(9_000, undefined), false, "an unknown window never triggers");
  assert.equal(shouldElideToolResults(9_000, null), false);
  assert.equal(shouldElideToolResults(9_000, 0), false);
  assert.equal(shouldElideToolResults(9_000, Number.NaN), false);
  assert.equal(shouldElideToolResults(undefined, 10_000), false, "nothing is elided before the provider reported usage");
  assert.equal(shouldElideToolResults(0, 10_000), false);
});

test("toolResultElisionMarker names the tool and the size of what it replaces", () => {
  assert.equal(
    toolResultElisionMarker("babel_fs_read", 48_211),
    "[Tool result elided to save context: babel_fs_read returned 48211 characters. Call the tool again if its output is needed.]"
  );
});

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | Array<Record<string, unknown>>;
}

function anthropicConversation(): AnthropicMessage[] {
  const messages: AnthropicMessage[] = [{ role: "user", content: "Inspect the project." }];
  for (let round = 1; round <= 5; round += 1) {
    if (round === 2) {
      // One reply that issues three calls is a single round.
      messages.push({
        role: "assistant",
        content: [
          { type: "text", text: "Reading three files." },
          { type: "tool_use", id: "t2a", name: "babel_fs_read", input: { path: "a.ts" } },
          { type: "tool_use", id: "t2b", name: "babel_fs_read", input: { path: "b.ts" } },
          { type: "tool_use", id: "t2c", name: "babel_shell", input: { command: "pnpm test" } }
        ]
      });
      messages.push({
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t2a", is_error: false, content: big("a") },
          { type: "tool_result", tool_use_id: "t2b", is_error: false, content: "short" },
          { type: "tool_result", tool_use_id: "t2c", is_error: true, content: big("failed") }
        ]
      });
      continue;
    }
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `t${round}`, name: "babel_fs_read", input: { path: `file${round}.ts` } }]
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `t${round}`, is_error: false, content: big(`r${round}`) }]
    });
  }
  return messages;
}

test("elideAnthropicToolResults replaces the large results of all but the last three rounds", () => {
  const messages = anthropicConversation();
  const snapshot = structuredClone(messages);
  const elision = elideAnthropicToolResults(messages);

  assert.deepEqual(messages, snapshot, "the conversation passed in is not modified");
  assert.equal(elision.messages.length, messages.length);

  // Rounds 1 and 2 are older than the last three.
  assert.deepEqual(elision.messages[2], {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "t1",
        is_error: false,
        content: toolResultElisionMarker("babel_fs_read", big("r1").length)
      }
    ]
  });
  assert.deepEqual(elision.messages[4], {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "t2a",
        is_error: false,
        content: toolResultElisionMarker("babel_fs_read", big("a").length)
      },
      { type: "tool_result", tool_use_id: "t2b", is_error: false, content: "short" },
      {
        type: "tool_result",
        tool_use_id: "t2c",
        is_error: true,
        content: toolResultElisionMarker("babel_shell", big("failed").length)
      }
    ]
  });
  assert.equal(elision.elidedResults, 3);
  assert.equal(elision.elidedChars, big("r1").length + big("a").length + big("failed").length);

  // Everything else is the very object that was passed in: the prompt, every reply with its tool
  // calls, and the results of rounds 3 to 5.
  for (const index of [0, 1, 3, 5, 6, 7, 8, 9, 10]) {
    assert.equal(elision.messages[index], messages[index], `message ${index} is untouched`);
  }
});

test("elideAnthropicToolResults is stable once applied and leaves short conversations alone", () => {
  const first = elideAnthropicToolResults(anthropicConversation());
  const second = elideAnthropicToolResults(first.messages);
  assert.equal(second.elidedResults, 0, "a marker is not replaced again");
  second.messages.forEach((message, index) => assert.equal(message, first.messages[index]));

  const threeRounds = anthropicConversation().slice(0, 7);
  const untouched = elideAnthropicToolResults(threeRounds);
  assert.equal(untouched.elidedResults, 0);
  untouched.messages.forEach((message, index) => assert.equal(message, threeRounds[index]));
});

test("elideAnthropicToolResults honours its options and skips what it cannot attribute", () => {
  const all = elideAnthropicToolResults(anthropicConversation(), { keepRounds: 0 });
  assert.equal(all.elidedResults, 6, "every large result of the five rounds");

  const includingShort = elideAnthropicToolResults(anthropicConversation(), { minChars: 3 });
  assert.equal(includingShort.elidedResults, 4, "with a lower size limit the short result of round 2 is replaced as well");

  const messages: AnthropicMessage[] = [
    { role: "user", content: "Start." },
    { role: "assistant", content: [{ type: "tool_use", id: "known", name: "babel_fs_read", input: {} }] },
    {
      role: "user",
      content: [
        // A result made of content blocks, and one whose call is not part of the conversation.
        { type: "tool_result", tool_use_id: "known", content: [{ type: "text", text: big("blocks") }] },
        { type: "tool_result", tool_use_id: "unknown", content: big("orphan") }
      ]
    }
  ];
  const skipped = elideAnthropicToolResults(messages, { keepRounds: 0 });
  assert.equal(skipped.elidedResults, 0);
  assert.equal(skipped.messages[2], messages[2]);
});

interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

function openAiConversation(): OpenAiMessage[] {
  const call = (id: string, name: string) => ({ id, type: "function" as const, function: { name, arguments: "{}" } });
  const messages: OpenAiMessage[] = [
    { role: "system", content: "Base instructions." },
    { role: "user", content: "Inspect the project." }
  ];
  for (let round = 1; round <= 5; round += 1) {
    if (round === 2) {
      messages.push({
        role: "assistant",
        content: "Reading two files.",
        tool_calls: [call("c2a", "babel_fs_read"), call("c2b", "babel_grep")]
      });
      messages.push({ role: "tool", tool_call_id: "c2a", content: big("a") });
      messages.push({ role: "tool", tool_call_id: "c2b", content: "short" });
      continue;
    }
    messages.push({ role: "assistant", content: null, tool_calls: [call(`c${round}`, "babel_fs_read")] });
    messages.push({ role: "tool", tool_call_id: `c${round}`, content: big(`r${round}`) });
  }
  return messages;
}

test("elideOpenAiToolResults replaces the large results of all but the last three rounds", () => {
  const messages = openAiConversation();
  const snapshot = structuredClone(messages);
  const elision = elideOpenAiToolResults(messages);

  assert.deepEqual(messages, snapshot, "the conversation passed in is not modified");
  assert.deepEqual(
    elision.messages.map((message) => [message.role, message.tool_call_id ?? null]),
    messages.map((message) => [message.role, message.tool_call_id ?? null]),
    "every message keeps its place, its role and its tool_call_id"
  );

  assert.deepEqual(elision.messages[3], {
    role: "tool",
    tool_call_id: "c1",
    content: toolResultElisionMarker("babel_fs_read", big("r1").length)
  });
  assert.deepEqual(elision.messages[5], {
    role: "tool",
    tool_call_id: "c2a",
    content: toolResultElisionMarker("babel_fs_read", big("a").length)
  });
  assert.equal(elision.elidedResults, 2);
  assert.equal(elision.elidedChars, big("r1").length + big("a").length);

  // The short result of round 2 and everything from round 3 on are the objects passed in.
  for (const index of [0, 1, 2, 4, 6, 7, 8, 9, 10, 11, 12]) {
    assert.equal(elision.messages[index], messages[index], `message ${index} is untouched`);
  }

  const again = elideOpenAiToolResults(elision.messages);
  assert.equal(again.elidedResults, 0, "a marker is not replaced again");
  again.messages.forEach((message, index) => assert.equal(message, elision.messages[index]));
});

test("elideOpenAiToolResults leaves a conversation of at most three rounds alone", () => {
  const threeRounds = openAiConversation().slice(0, 9);
  const elision = elideOpenAiToolResults(threeRounds);
  assert.equal(elision.elidedResults, 0);
  elision.messages.forEach((message, index) => assert.equal(message, threeRounds[index]));

  assert.equal(elideOpenAiToolResults(openAiConversation(), { keepRounds: 0 }).elidedResults, 5);
});
