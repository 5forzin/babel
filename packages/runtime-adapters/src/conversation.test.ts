import assert from "node:assert/strict";
import test from "node:test";
import { clampHeadTail, foldConversation, leadingChars, wellFormedText } from "../dist/index.js";
import type { ConversationMessage } from "../dist/index.js";

const HIGH = "\ud83d";
const LOW = "\ude00";
const EMOJI = `${HIGH}${LOW}`;
const REPLACEMENT = "\uFFFD";

function isWellFormed(text: string): boolean {
  return wellFormedText(text) === text;
}

test("foldConversation appends the prompt, drops empty messages and joins neighbours of one role", () => {
  const history: ConversationMessage[] = [
    { role: "user", content: "[Earlier conversation]\nsummary", pinned: true },
    { role: "user", content: "  First question  " },
    { role: "assistant", content: "First answer" },
    { role: "assistant", content: "   " },
    { role: "user", content: "" },
    { role: "assistant", content: "Second answer" }
  ];

  assert.deepEqual(foldConversation(history, " Next question\n"), [
    { role: "user", content: "[Earlier conversation]\nsummary\n\nFirst question" },
    { role: "assistant", content: "First answer\n\nSecond answer" },
    { role: "user", content: "Next question" }
  ]);

  assert.deepEqual(foldConversation(undefined, "Only the prompt"), [{ role: "user", content: "Only the prompt" }]);
  assert.deepEqual(foldConversation([{ role: "user", content: "Unanswered" }], "Again"), [
    { role: "user", content: "Unanswered\n\nAgain" }
  ]);
  assert.deepEqual(foldConversation([], "   "), [], "an empty prompt adds no message");
  assert.equal(history.length, 6, "the history passed in is not modified");
  assert.equal(history[1].content, "  First question  ");
});

test("foldConversation of a turn is the prefix of the next turn's conversation", () => {
  const history: ConversationMessage[] = [
    { role: "user", content: "[Earlier conversation]\nsummary", pinned: true },
    { role: "user", content: "First question" },
    { role: "assistant", content: "First answer" }
  ];
  const thisTurn = foldConversation(history, "Second question");
  const nextTurn = foldConversation(
    [...history, { role: "user", content: "Second question" }, { role: "assistant", content: "Second answer" }],
    "Third question"
  );

  assert.deepEqual(nextTurn.slice(0, thisTurn.length), thisTurn);
  assert.deepEqual(nextTurn.slice(thisTurn.length), [
    { role: "assistant", content: "Second answer" },
    { role: "user", content: "Third question" }
  ]);
});

test("foldConversation never emits half of a surrogate pair", () => {
  const folded = foldConversation([{ role: "user", content: `cut here ${HIGH}` }], `${LOW} and here, but not ${EMOJI}`);
  assert.deepEqual(folded, [
    { role: "user", content: `cut here ${REPLACEMENT}\n\n${REPLACEMENT} and here, but not ${EMOJI}` }
  ]);
  // A request body with a lone surrogate is what a provider refuses to parse.
  assert.equal(isWellFormed(folded[0].content), true);
});

test("wellFormedText replaces lone surrogates and returns well-formed text as it is", () => {
  const clean = `plain ${EMOJI} text`;
  assert.equal(wellFormedText(clean), clean);
  assert.equal(wellFormedText(""), "");
  assert.equal(wellFormedText(`a${HIGH}b`), `a${REPLACEMENT}b`);
  assert.equal(wellFormedText(`a${LOW}b`), `a${REPLACEMENT}b`);
  assert.equal(wellFormedText(`${LOW}${HIGH}`), `${REPLACEMENT}${REPLACEMENT}`, "a pair in the wrong order is two lone halves");
  assert.equal(wellFormedText(`${HIGH}${EMOJI}${LOW}`), `${REPLACEMENT}${EMOJI}${REPLACEMENT}`);
  // The same input gives the same result on every call.
  assert.equal(wellFormedText(`a${HIGH}b`), wellFormedText(`a${HIGH}b`));
});

test("leadingChars never ends inside a surrogate pair", () => {
  const text = `ab${EMOJI}cd`;
  assert.equal(leadingChars(text, 10), text);
  assert.equal(leadingChars(text, 6), text);
  assert.equal(leadingChars(text, 4), `ab${EMOJI}`);
  assert.equal(leadingChars(text, 3), "ab", "a cut between the halves of a pair drops the whole pair");
  assert.equal(leadingChars(text, 2), "ab");
  assert.equal(leadingChars(text, 0), "");
  assert.equal(leadingChars(text, -5), "");
});

test("clampHeadTail cuts around surrogate pairs and still accounts for every omitted character", () => {
  // Both cut points of a 10-character budget fall between the halves of a pair.
  const text = `${"a".repeat(4)}${EMOJI}${"m".repeat(20)}${EMOJI}${"z".repeat(4)}`;
  const clamped = clampHeadTail(text, 10);

  assert.equal(isWellFormed(clamped), true);
  const match = /^(a*)\n\[\.\.\. (\d+) chars omitted \.\.\.\]\n(z*)$/.exec(clamped);
  assert.ok(match, clamped);
  const [, head, omitted, tail] = match;
  assert.equal(head, "aaaa");
  assert.equal(tail, "zzzz");
  assert.equal(head.length + Number(omitted) + tail.length, text.length);

  // Text without such pairs is cut exactly as before.
  assert.equal(clampHeadTail(`${"a".repeat(10)}${"b".repeat(10)}`, 10), "aaaaa\n[... 10 chars omitted ...]\nbbbbb");
  assert.equal(clampHeadTail("0123456789", 4, 0.25), "012\n[... 6 chars omitted ...]\n9");
  assert.equal(clampHeadTail("short", 10), "short");
  assert.equal(clampHeadTail("0123456789", 4, 0), "0123\n[... 6 chars omitted ...]\n");
});
