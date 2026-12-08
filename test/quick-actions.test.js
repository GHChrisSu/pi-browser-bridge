import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_SELECTION_CHARS,
  clearWaiting,
  createQueueState,
  isStale,
  normalizeSelection,
  pushAction,
  takeAction,
} from "../extension/quick-actions.js";

test("selection text is normalised and trimmed", () => {
  const selection = normalizeSelection("  hello \n  world  ");
  assert.equal(selection.text, "hello world");
  assert.equal(selection.truncated, false);
  assert.equal(selection.length, 11);
});

test("selection text is cut at the size limit", () => {
  const selection = normalizeSelection("x".repeat(MAX_SELECTION_CHARS + 500));
  assert.equal(selection.text.length, MAX_SELECTION_CHARS);
  assert.equal(selection.truncated, true);
});

test("an empty selection normalises to an empty text", () => {
  assert.equal(normalizeSelection("").text, "");
  assert.equal(normalizeSelection(null).text, "");
  assert.equal(normalizeSelection(undefined).truncated, false);
});

test("the queue keeps one record and counts the requests", () => {
  let state = createQueueState();
  state = pushAction(state, { action: "explain", text: "first", tab_id: 3, url: "https://example.com/" });
  assert.equal(state.action.action, "explain");
  assert.equal(state.action.state, "pending");
  assert.equal(state.count, 1);
  assert.equal(state.waiting, true);

  state = pushAction(state, { action: "translate", text: "second", tab_id: 3, url: "https://example.com/" });
  assert.equal(state.count, 2);
  assert.equal(state.action.action, "translate");
});

test("taking a record marks it taken and clears the waiting flag", () => {
  let state = pushAction(createQueueState(), { action: "explain", text: "text", tab_id: 7, url: "https://example.com/" });
  const taken = takeAction(state);
  assert.equal(taken.action.state, "taken");
  assert.equal(taken.action.action, "explain");
  assert.equal(taken.state.action, null);
  assert.equal(taken.state.waiting, false);
});

test("taking from an empty queue returns no action", () => {
  const taken = takeAction(createQueueState());
  assert.equal(taken.action, null);
  assert.equal(taken.state.waiting, false);
});

test("the waiting flag can be cleared without losing the record", () => {
  const state = pushAction(createQueueState(), { action: "translate", text: "text" });
  const cleared = clearWaiting(state);
  assert.equal(cleared.waiting, false);
  assert.equal(cleared.action.action, "translate");
});

test("a selection is stale when the tab, the URL, or the time changed", () => {
  const selection = { text: "hello", tab_id: 3, url: "https://example.com/a", captured_at: 1_000 };
  assert.equal(isStale(selection, { id: 3, url: "https://example.com/a" }, 2_000), false);
  assert.equal(isStale(selection, { id: 4, url: "https://example.com/a" }, 2_000), true);
  assert.equal(isStale(selection, { id: 3, url: "https://example.com/b" }, 2_000), true);
  assert.equal(isStale(selection, { id: 3, url: "https://example.com/a" }, 1_000 + 10 * 60 * 1000), true);
  assert.equal(isStale({ text: "   ", tab_id: 3, url: "https://example.com/a", captured_at: 1_000 }, { id: 3, url: "https://example.com/a" }, 2_000), true);
});

test("an unknown quick action is refused", () => {
  assert.throws(() => pushAction(createQueueState(), { action: "delete-everything", text: "x" }), /Unknown quick action/);
});
