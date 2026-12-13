import assert from "node:assert/strict";
import test from "node:test";
import { buildState, clipContext, type EditorContext } from "../prompt";

test("clipContext keeps short editor context unchanged", () => {
  assert.deepEqual(clipContext("before", "after", 20), { before: "before", after: "after" });
});

test("clipContext favors code before the cursor and retains following code", () => {
  const result = clipContext("0123456789", "abcdefgh", 10);
  assert.equal(result.before.length + result.after.length, 10);
  assert.equal(result.after, "ab");
  assert.equal(result.before, "23456789");
});

test("buildState includes file metadata, current line, and surrounding code", () => {
  const context: EditorContext = {
    fileName: "example.py",
    languageId: "python",
    line: 4,
    column: 8,
    before: "def mul(x, y):\n",
    currentLine: "    # complete this for me",
    after: "\nprint(mul(2, 3))",
  };
  const state = buildState(context, 4000);
  assert.equal(state.currentLine, context.currentLine);
  assert.equal(state.codeBeforeCurrentLine, context.before);
  assert.equal(state.codeAfterCurrentLine, context.after);
  assert.deepEqual(state.file, { name: "example.py", language: "python" });
  assert.equal("previousRequest" in state, false);
});

test("buildState includes the previous request kind, context, and splits the context budget", () => {
  const current: EditorContext = {
    fileName: "example.py",
    languageId: "python",
    line: 4,
    column: 24,
    before: "a".repeat(200),
    currentLine: "   return x * y and this",
    after: "b".repeat(200),
  };
  const previous: EditorContext = {
    ...current,
    line: 1,
    column: 37,
    currentLine: "   return x + y explain what this is?",
  };
  const state = buildState(current, 100, { kind: "question", context: previous });
  const previousState = state.previousRequest as Record<string, unknown>;
  assert.equal(previousState.kind, "question");
  assert.equal(previousState.currentLine, "   return x + y explain what this is?");
  assert.equal(state.currentLine, current.currentLine);
  assert.equal(
    (state.codeBeforeCurrentLine as string).length + (state.codeAfterCurrentLine as string).length,
    50,
  );
  assert.equal(
    (previousState.codeBeforeCurrentLine as string).length +
      (previousState.codeAfterCurrentLine as string).length,
    50,
  );
});
