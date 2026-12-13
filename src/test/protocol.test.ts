import assert from "node:assert/strict";
import test from "node:test";
import { parseProtocolLine, PROTOCOL_PREFIX } from "../protocol";

test("non-protocol stdout is left for the log", () => {
  assert.equal(parseProtocolLine("tinygrad compiler output"), undefined);
});

test("ready messages are parsed", () => {
  assert.deepEqual(parseProtocolLine(`${PROTOCOL_PREFIX}{"type":"ready","model":"kev"}`), {
    type: "ready",
    model: "kev",
  });
});

test("action choice, chatMode, noul decisions, and token usage are parsed", () => {
  const message = {
    type: "result",
    id: 7,
    answers: {
      action: {
        type: "choice",
        choice: "autocomplete",
        confidence: 0.42,
        probabilities: { none: 0.2, autocomplete: 0.62, chat: 0.18 },
      },
      autocomplete: { type: "noul", noul: 0.91 },
      backgroundQuestion: { type: "noul", noul: 0.12 },
      agentTask: { type: "noul", noul: 0.25 },
      chatMode: {
        type: "choice",
        choice: "ask",
        confidence: 0.6,
        probabilities: { ask: 0.8, agent: 0.2 },
      },
      replaceCurrentLine: { type: "noul", noul: 0.87 },
    },
    usage: { stateTokens: 123 },
  };
  assert.deepEqual(parseProtocolLine(`${PROTOCOL_PREFIX}${JSON.stringify(message)}`), {
    type: "result",
    id: 7,
    action: {
      choice: "autocomplete",
      confidence: 0.42,
      probabilities: { none: 0.2, autocomplete: 0.62, chat: 0.18 },
    },
    autocomplete: 0.91,
    backgroundQuestion: 0.12,
    agentTask: 0.25,
    chatMode: {
      choice: "ask",
      confidence: 0.6,
      probabilities: { ask: 0.8, agent: 0.2 },
    },
    replaceCurrentLine: 0.87,
    stateTokens: 123,
  });
});

test("the optional previous-request override choice is parsed", () => {
  const message = {
    type: "result",
    id: 8,
    answers: {
      action: {
        type: "choice",
        choice: "chat",
        confidence: 0.31,
        probabilities: { none: 0.2, autocomplete: 0.29, chat: 0.51 },
      },
      autocomplete: { type: "noul", noul: 0.15 },
      backgroundQuestion: { type: "noul", noul: 0.2 },
      agentTask: { type: "noul", noul: 0.78 },
      chatMode: {
        type: "choice",
        choice: "agent",
        confidence: 0.7,
        probabilities: { ask: 0.15, agent: 0.85 },
      },
      replaceCurrentLine: { type: "noul", noul: 0.6 },
      overridePreviousRequest: {
        type: "choice",
        choice: "override",
        confidence: 0.48,
        probabilities: { reuse: 0.26, override: 0.74 },
      },
    },
    usage: { stateTokens: 200 },
  };
  const parsed = parseProtocolLine(`${PROTOCOL_PREFIX}${JSON.stringify(message)}`);
  assert.equal(parsed?.type, "result");
  if (parsed?.type === "result") {
    assert.deepEqual(parsed.overridePreviousRequest, {
      choice: "override",
      confidence: 0.48,
      overrideProbability: 0.74,
    });
    assert.equal(parsed.chatMode.choice, "agent");
    assert.equal(parsed.agentTask, 0.78);
  }
});

test("routeResult messages are parsed and validated", () => {
  const message = {
    type: "routeResult",
    id: 9,
    answer: {
      type: "choice",
      choice: "c0",
      confidence: 0.3,
      probabilities: { new: 0.34, c0: 0.52, c1: 0.14 },
    },
    usage: { stateTokens: 95 },
  };
  assert.deepEqual(parseProtocolLine(`${PROTOCOL_PREFIX}${JSON.stringify(message)}`), {
    type: "routeResult",
    id: 9,
    choice: "c0",
    confidence: 0.3,
    probabilities: { new: 0.34, c0: 0.52, c1: 0.14 },
    stateTokens: 95,
  });

  const missingNew = {
    type: "routeResult",
    id: 10,
    answer: { type: "choice", choice: "c0", confidence: 0.5, probabilities: { c0: 1 } },
  };
  assert.throws(
    () => parseProtocolLine(`${PROTOCOL_PREFIX}${JSON.stringify(missingNew)}`),
    /'new'/,
  );
});

test("fatal bridge errors retain their message", () => {
  assert.deepEqual(
    parseProtocolLine(`${PROTOCOL_PREFIX}{"type":"fatal","message":"model not found"}`),
    { type: "error", message: "model not found" },
  );
});

test("invalid action or probabilities are rejected", () => {
  const message = `${PROTOCOL_PREFIX}{"type":"result","id":1,"answers":{}}`;
  assert.throws(() => parseProtocolLine(message), /action choice/);

  const badOverride = {
    type: "result",
    id: 2,
    answers: {
      action: {
        type: "choice",
        choice: "none",
        confidence: 0.5,
        probabilities: { none: 0.6, autocomplete: 0.2, chat: 0.2 },
      },
      autocomplete: { type: "noul", noul: 0.1 },
      backgroundQuestion: { type: "noul", noul: 0.1 },
      agentTask: { type: "noul", noul: 0.1 },
      chatMode: {
        type: "choice",
        choice: "ask",
        confidence: 0.5,
        probabilities: { ask: 0.75, agent: 0.25 },
      },
      replaceCurrentLine: { type: "noul", noul: 0.1 },
      overridePreviousRequest: { type: "choice", choice: "invalid", confidence: 0.5, probabilities: {} },
    },
  };
  assert.throws(
    () => parseProtocolLine(`${PROTOCOL_PREFIX}${JSON.stringify(badOverride)}`),
    /override choice/,
  );
});
