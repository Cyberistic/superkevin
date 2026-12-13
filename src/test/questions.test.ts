import assert from "node:assert/strict";
import test from "node:test";
import { diffLineEdit } from "../editBurst";
import { buildAgentQuery, buildChatQuery, resolveInlineQuestion, stripCommentPrefix } from "../questions";

test("stripCommentPrefix removes simple comment openers without regexes", () => {
  assert.equal(stripCommentPrefix("# explain this"), "explain this");
  assert.equal(stripCommentPrefix("// and how does this relate?"), "and how does this relate?");
  assert.equal(stripCommentPrefix("-- why?"), "why?");
  assert.equal(stripCommentPrefix("plain question"), "plain question");
});

test("resolveInlineQuestion uses the exact edit-burst diff for arbitrary phrasings and Markdown", () => {
  const pyDiff = diffLineEdit(
    "   return x * y",
    "   return x * y and how does it relate here?",
    false,
  );
  assert.deepEqual(
    resolveInlineQuestion("   return x * y and how does it relate here?", false, pyDiff),
    {
      question: "and how does it relate here?",
      restoredLine: "   return x * y",
      cleanup: "range",
      deleteStart: 15,
      deleteEnd: 44,
    },
  );

  const compareDiff = diffLineEdit(
    "   return x * y",
    "   return x * y compare this to add",
    false,
  );
  assert.deepEqual(
    resolveInlineQuestion("   return x * y compare this to add", true, compareDiff),
    {
      question: "compare this to add",
      restoredLine: "   return x * y",
      cleanup: "range",
      deleteStart: 15,
      deleteEnd: 35,
    },
  );

  const mdDiff = diffLineEdit(
    "This section describes how caching works.",
    "This section describes how caching works. explain this part",
    false,
  );
  assert.deepEqual(
    resolveInlineQuestion(
      "This section describes how caching works. explain this part",
      false,
      mdDiff,
    ),
    {
      question: "explain this part",
      restoredLine: "This section describes how caching works.",
      cleanup: "range",
      deleteStart: 41,
      deleteEnd: 59,
    },
  );

  const inlineCommentDiff = diffLineEdit(
    "   return x + y",
    "   return x + y  # wait why?",
    false,
  );
  assert.deepEqual(
    resolveInlineQuestion("   return x + y  # wait why?", false, inlineCommentDiff),
    {
      question: "wait why?",
      restoredLine: "   return x + y",
      cleanup: "range",
      deleteStart: 15,
      deleteEnd: 28,
    },
  );
});

test("resolveInlineQuestion without an edit burst only deletes whole standalone/comment lines", () => {
  assert.deepEqual(resolveInlineQuestion("    # explain what this function does?", false), {
    question: "explain what this function does?",
    restoredLine: "",
    cleanup: "line",
  });
  assert.deepEqual(resolveInlineQuestion("explain this part", true), {
    question: "explain this part",
    restoredLine: "",
    cleanup: "line",
  });
  assert.deepEqual(
    resolveInlineQuestion("This section describes how caching works. explain this part", false),
    {
      question: "This section describes how caching works. explain this part",
      restoredLine: "This section describes how caching works. explain this part",
      cleanup: "none",
    },
  );
});

test("buildChatQuery embeds the question, restored line, and surrounding file content", () => {
  const diff = diffLineEdit(
    "This section describes how caching works.",
    "This section describes how caching works. explain this part",
    false,
  );
  const inline = resolveInlineQuestion(
    "This section describes how caching works. explain this part",
    false,
    diff,
  );
  const query = buildChatQuery(
    {
      fileName: "notes.md",
      languageId: "markdown",
      line: 1,
      column: 59,
      before: "# Caching\n",
      currentLine: "This section describes how caching works. explain this part",
      after: "\n\n## Eviction",
    },
    inline,
    4000,
  );
  assert.match(query, /Question: explain this part/);
  assert.match(query, /File: notes\.md \(markdown\)/);
  assert.match(query, /# Caching/);
  assert.match(
    query,
    /Current line \(with the inline question removed\):\nThis section describes how caching works\./,
  );
});

test("buildAgentQuery embeds the refactoring task, file location, and restored line", () => {
  const diff = diffLineEdit("def parse_items(raw):", "def parse_items(raw): make this function shorter", false);
  const inline = resolveInlineQuestion("def parse_items(raw): make this function shorter", false, diff);
  const query = buildAgentQuery(
    {
      fileName: "utils.py",
      languageId: "python",
      line: 9,
      column: 48,
      before: "",
      currentLine: "def parse_items(raw): make this function shorter",
      after: "\n    return raw",
    },
    inline,
    4000,
  );
  assert.match(query, /Agent mode/);
  assert.match(query, /Task: make this function shorter/);
  assert.match(query, /File: utils\.py \(python\), line 10/);
  assert.match(query, /def parse_items\(raw\):/);
});
