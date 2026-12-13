import assert from "node:assert/strict";
import test from "node:test";
import { diffLineEdit, EditBurstTracker } from "../editBurst";

test("diffLineEdit recovers exact appended text for arbitrary phrasings", () => {
  const diff = diffLineEdit(
    "   return x * y",
    "   return x * y and how does it relate here?",
    false,
  );
  assert.deepEqual(diff, {
    addedText: "and how does it relate here?",
    cleanup: "range",
    restoredLine: "   return x * y",
    deleteStart: 15,
    deleteEnd: 44,
  });

  const md = diffLineEdit(
    "This section describes how caching works.",
    "This section describes how caching works. explain this part",
    false,
  );
  assert.deepEqual(md, {
    addedText: "explain this part",
    cleanup: "range",
    restoredLine: "This section describes how caching works.",
    deleteStart: 41,
    deleteEnd: 59,
  });
});

test("diffLineEdit handles mid-line insertions without disturbing surrounding text", () => {
  const diff = diffLineEdit(
    "return compute(a, b)",
    "return compute(a, wait why b?, b)",
    false,
  );
  assert.equal(diff?.cleanup, "range");
  assert.equal(diff?.addedText, "wait why b?,");
  assert.equal(diff?.restoredLine, "return compute(a, b)");
  const restored =
    "return compute(a, wait why b?, b)".slice(0, diff?.deleteStart) +
    "return compute(a, wait why b?, b)".slice(diff?.deleteEnd);
  assert.equal(restored, "return compute(a, b)");
});

test("diffLineEdit marks newly created or previously empty lines for full-line removal", () => {
  assert.deepEqual(diffLineEdit("", "    explain this part", true), {
    addedText: "explain this part",
    cleanup: "line",
    restoredLine: "",
  });
  assert.deepEqual(diffLineEdit("    ", "    and how does this relate?", false), {
    addedText: "and how does this relate?",
    cleanup: "line",
    restoredLine: "",
  });
});

test("diffLineEdit stays conservative when large pre-existing text was deleted", () => {
  const diff = diffLineEdit(
    "const total = items.reduce((a, b) => a + b, 0);",
    "const total = explain this?",
    false,
  );
  assert.equal(diff?.cleanup, "none");
  assert.equal(diff?.addedText, "explain this?");
});

test("EditBurstTracker tracks typing across keystrokes, typos, and Enter newlines", () => {
  const tracker = new EditBurstTracker();
  const uri = "file:///notes.md";

  // Existing line: move cursor, type a question with a backspace mid-burst.
  tracker.onCursorLine(uri, 1, "This section describes how caching works.");
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 1, startCharacter: 41, endLine: 1, endCharacter: 41, rangeLength: 0, text: " explian" }],
    () => "This section describes how caching works. explian",
  );
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 1, startCharacter: 46, endLine: 1, endCharacter: 49, rangeLength: 3, text: "ain this part" }],
    () => "This section describes how caching works. explain this part",
  );
  const inlineDiff = tracker.diff(uri, 1, "This section describes how caching works. explain this part");
  assert.equal(inlineDiff?.addedText, "explain this part");
  assert.equal(inlineDiff?.cleanup, "range");
  assert.equal(inlineDiff?.restoredLine, "This section describes how caching works.");

  // Enter creates a fresh line; typing on it marks full-line cleanup.
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 1, startCharacter: 41, endLine: 1, endCharacter: 41, rangeLength: 0, text: "\n" }],
    (line) => (line === 2 ? "" : "This section describes how caching works."),
  );
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 2, startCharacter: 0, endLine: 2, endCharacter: 0, rangeLength: 0, text: "and how does this relate?" }],
    (line) => (line === 2 ? "and how does this relate?" : undefined),
  );
  assert.deepEqual(tracker.diff(uri, 2, "and how does this relate?"), {
    addedText: "and how does this relate?",
    cleanup: "line",
    restoredLine: "",
  });
});

test("EditBurstTracker commits new lines after a none decision but keeps existing-line bursts open", () => {
  const tracker = new EditBurstTracker();
  const uri = "file:///notes.md";

  // User types a fresh paragraph on a new line, pauses (Kev says none), then appends a question.
  tracker.onCursorLine(uri, 0, "");
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 0, rangeLength: 0, text: "The cache uses LRU." }],
    () => "The cache uses LRU.",
  );
  tracker.onDecisionNone(uri, 0, "The cache uses LRU.");
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 0, startCharacter: 19, endLine: 0, endCharacter: 19, rangeLength: 0, text: " explain this" }],
    () => "The cache uses LRU. explain this",
  );
  assert.equal(tracker.diff(uri, 0, "The cache uses LRU. explain this")?.addedText, "explain this");
  assert.equal(
    tracker.diff(uri, 0, "The cache uses LRU. explain this")?.restoredLine,
    "The cache uses LRU.",
  );

  // User starts appending to an existing line, pauses mid-phrase (Kev says none), then finishes.
  tracker.onCursorLine(uri, 3, "   return x * y");
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 3, startCharacter: 15, endLine: 3, endCharacter: 15, rangeLength: 0, text: " and " }],
    () => "   return x * y and ",
  );
  tracker.onDecisionNone(uri, 3, "   return x * y and ");
  tracker.onDocumentChanged(
    uri,
    [{ startLine: 3, startCharacter: 20, endLine: 3, endCharacter: 20, rangeLength: 0, text: "how does it relate?" }],
    () => "   return x * y and how does it relate?",
  );
  const fullDiff = tracker.diff(uri, 3, "   return x * y and how does it relate?");
  assert.equal(fullDiff?.addedText, "and how does it relate?");
  assert.equal(fullDiff?.restoredLine, "   return x * y");
});
