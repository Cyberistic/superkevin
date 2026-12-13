import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationEntry } from "../conversations";
import { buildRouteRequest, chooseConversation } from "../routing";

const CONVS: readonly ConversationEntry[] = [
  {
    id: "sess-1",
    sessionId: "sess-1",
    title: "Make parse_items shorter",
    mode: "agent",
    status: "idle",
    lastActiveMs: 100_000,
    summary: "Shortened parse_items in utils.py",
    files: ["utils.py"],
    source: "merged",
  },
  {
    id: "sess-2",
    sessionId: "sess-2",
    title: "Explain lazy sweep caching",
    mode: "ask",
    status: "idle",
    lastActiveMs: 60_000,
    summary: "Explained caching TTL in notes.md",
    files: ["notes.md"],
    source: "vscode",
  },
];

test("buildRouteRequest maps conversations to compact c0/c1 option IDs", () => {
  const payload = buildRouteRequest(
    {
      fileName: "utils.py",
      languageId: "python",
      line: 8,
      column: 20,
      before: "def normalize_keys(d):\n    return d\n",
      currentLine: "and this one as well",
      after: "",
    },
    "agent",
    "and this one as well",
    CONVS,
    4000,
    220_000,
  );
  assert.equal(payload.candidates.length, 2);
  assert.equal(payload.candidates[0]?.id, "c0");
  assert.match(payload.candidates[0]?.description ?? "", /Make parse_items shorter/);
  assert.match(payload.candidates[0]?.description ?? "", /2m ago/);
  assert.equal(payload.optionMap.get("c0")?.sessionId, "sess-1");
  assert.equal(payload.optionMap.get("c1")?.sessionId, "sess-2");
});

test("chooseConversation selects an existing conversation when clearly matched or within the calibrated new prior", () => {
  const optionMap = new Map<string, ConversationEntry>([
    ["c0", CONVS[0]!],
    ["c1", CONVS[1]!],
  ]);

  const clearExisting = chooseConversation(
    {
      type: "routeResult",
      id: 1,
      choice: "c0",
      confidence: 0.3,
      probabilities: { new: 0.34, c0: 0.5, c1: 0.16 },
      stateTokens: 80,
    },
    optionMap,
  );
  assert.equal(clearExisting.target, "existing");
  if (clearExisting.target === "existing") {
    assert.equal(clearExisting.conversation.id, "sess-1");
  }

  // Within the calibrated prior offset against "new" (0.37 > 0.52 - 0.18, and >= 0.30).
  const calibratedExisting = chooseConversation(
    {
      type: "routeResult",
      id: 2,
      choice: "new",
      confidence: 0.15,
      probabilities: { new: 0.52, c0: 0.11, c1: 0.37 },
      stateTokens: 80,
    },
    optionMap,
  );
  assert.equal(calibratedExisting.target, "existing");
  if (calibratedExisting.target === "existing") {
    assert.equal(calibratedExisting.conversation.id, "sess-2");
  }

  // Flat uncertain probabilities stay "new" even when "new" isn't dominant.
  const flatUncertain = chooseConversation(
    {
      type: "routeResult",
      id: 4,
      choice: "new",
      confidence: 0.1,
      probabilities: { new: 0.44, c0: 0.28, c1: 0.28 },
      stateTokens: 80,
    },
    optionMap,
  );
  assert.equal(flatUncertain.target, "new");

  // Unrelated topic strongly favors "new".
  const unrelatedNew = chooseConversation(
    {
      type: "routeResult",
      id: 3,
      choice: "new",
      confidence: 0.6,
      probabilities: { new: 0.78, c0: 0.12, c1: 0.1 },
      stateTokens: 80,
    },
    optionMap,
  );
  assert.equal(unrelatedNew.target, "new");
});
