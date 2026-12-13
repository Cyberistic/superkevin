import assert from "node:assert/strict";
import test from "node:test";
import { classifyRequest, isCodeComment, shouldReusePrevious } from "../decision";
import type { ResultMessage } from "../protocol";

function makeResult(overrides: Partial<ResultMessage> = {}): ResultMessage {
  return {
    type: "result",
    id: 1,
    action: {
      choice: "none",
      confidence: 0.2,
      probabilities: { none: 0.5, autocomplete: 0.3, chat: 0.2 },
    },
    autocomplete: 0.5,
    backgroundQuestion: 0.3,
    agentTask: 0.25,
    chatMode: {
      choice: "ask",
      confidence: 0.6,
      probabilities: { ask: 0.8, agent: 0.2 },
    },
    replaceCurrentLine: 0.3,
    stateTokens: 64,
    ...overrides,
  };
}

test("isCodeComment detects whole-line and inline code comments without penalizing Markdown or URLs", () => {
  assert.equal(isCodeComment("python", "    # Helper for multiplication"), true);
  assert.equal(isCodeComment("typescript", "  // Validate input credentials"), true);
  assert.equal(isCodeComment("typescript", "  /* Parse header bytes */"), true);
  assert.equal(isCodeComment("python", "    return x * y  # multiply inputs"), true);
  assert.equal(isCodeComment("python", "    return x * y  # note", "# note"), true);

  // Un-commented prompts, URLs, hex colors, and Markdown headings are NOT code comments.
  assert.equal(isCodeComment("python", "    return x + y explain what this is?", "explain what this is?"), false);
  assert.equal(isCodeComment("typescript", 'const url = "https://example.com";'), false);
  assert.equal(isCodeComment("typescript", 'const color = "#ffffff";'), false);
  assert.equal(isCodeComment("markdown", "# Caching"), false);
  assert.equal(isCodeComment("markdown", "## Eviction policy"), false);
});

test("classifyRequest heavily disfavors code comments while allowing unmistakable high-confidence prompts", () => {
  // Normal step comment ("# Sort in descending order by score") with slight autocomplete lead -> suppressed.
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "autocomplete",
          confidence: 0.05,
          probabilities: { none: 0.34, autocomplete: 0.39, chat: 0.27 },
        },
      }),
      undefined,
      { isComment: true },
    ),
    "none",
  );

  // TODO comment ("// TODO: refactor token refresh after v2 migration") with moderate agentTask -> suppressed.
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "none",
          confidence: 0.09,
          probabilities: { none: 0.4, autocomplete: 0.31, chat: 0.29 },
        },
        agentTask: 0.6,
        chatMode: { choice: "agent", confidence: 0.74, probabilities: { ask: 0.13, agent: 0.87 } },
      }),
      undefined,
      { isComment: true },
    ),
    "none",
  );

  // Explicit high-confidence comment command ("# insert formula 5 here") clears the higher bar.
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "autocomplete",
          confidence: 0.18,
          probabilities: { none: 0.27, autocomplete: 0.45, chat: 0.28 },
        },
      }),
      undefined,
      { isComment: true },
    ),
    "autocomplete",
  );

  // Explicit high-confidence comment question ("# explain what this function does?") clears the higher bar.
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "chat",
          confidence: 0.17,
          probabilities: { none: 0.29, autocomplete: 0.24, chat: 0.46 },
        },
      }),
      undefined,
      { isComment: true },
    ),
    "question",
  );
});

test("classifyRequest uses calibrated action probabilities without false-triggering on none", () => {
  assert.equal(classifyRequest(makeResult({ autocomplete: 0.75 }), undefined), "none");
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "none",
          confidence: 0.04,
          probabilities: { none: 0.38, autocomplete: 0.34, chat: 0.28 },
        },
      }),
      undefined,
    ),
    "none",
  );
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "none",
          confidence: 0.03,
          probabilities: { none: 0.4, autocomplete: 0.37, chat: 0.23 },
        },
      }),
      undefined,
    ),
    "autocomplete",
  );
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "none",
          confidence: 0.03,
          probabilities: { none: 0.41, autocomplete: 0.21, chat: 0.38 },
        },
      }),
      undefined,
    ),
    "question",
  );
});

test("classifyRequest distinguishes agent editing tasks from read-only questions", () => {
  assert.equal(
    classifyRequest(
      makeResult({
        agentTask: 0.62,
        chatMode: { choice: "agent", confidence: 0.74, probabilities: { ask: 0.13, agent: 0.87 } },
      }),
      undefined,
    ),
    "agent",
  );

  // Markdown concise rewrite caught via calibrated soft agent threshold.
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "none",
          confidence: 0.18,
          probabilities: { none: 0.46, autocomplete: 0.27, chat: 0.28 },
        },
        agentTask: 0.44,
        chatMode: { choice: "ask", confidence: 0.0, probabilities: { ask: 0.5, agent: 0.5 } },
      }),
      undefined,
    ),
    "agent",
  );

  // Normal code line near a TODO comment below (none ~0.50, auto > chat) must NOT false-trigger agent.
  assert.equal(
    classifyRequest(
      makeResult({
        action: {
          choice: "none",
          confidence: 0.23,
          probabilities: { none: 0.4968, autocomplete: 0.2619, chat: 0.2413 },
        },
        agentTask: 0.4783,
        chatMode: { choice: "agent", confidence: 0.6, probabilities: { ask: 0.2, agent: 0.8 } },
      }),
      undefined,
    ),
    "none",
  );

  // Follow-up agent task ("and this one as well") on another function.
  const followupAgent = makeResult({
    action: {
      choice: "none",
      confidence: 0.05,
      probabilities: { none: 0.41, autocomplete: 0.22, chat: 0.37 },
    },
    agentTask: 0.46,
    chatMode: { choice: "agent", confidence: 0.6, probabilities: { ask: 0.2, agent: 0.8 } },
    overridePreviousRequest: { choice: "override", confidence: 0.4, overrideProbability: 0.7 },
  });
  assert.equal(classifyRequest(followupAgent, "agent"), "agent");
});

test("classifyRequest promotes clear background questions and overriding follow-ups", () => {
  assert.equal(
    classifyRequest(makeResult({ backgroundQuestion: 0.55 }), undefined),
    "question",
  );

  const followup = makeResult({
    action: {
      choice: "none",
      confidence: 0.06,
      probabilities: { none: 0.42, autocomplete: 0.22, chat: 0.36 },
    },
    backgroundQuestion: 0.42,
    overridePreviousRequest: {
      choice: "override",
      confidence: 0.5,
      overrideProbability: 0.77,
    },
  });
  assert.equal(classifyRequest(followup, "question"), "question");
  assert.equal(classifyRequest(followup, "autocomplete"), "none");
  assert.equal(classifyRequest(followup, undefined), "none");

  const normalCodeAfterQuestion = makeResult({
    action: {
      choice: "none",
      confidence: 0.2,
      probabilities: { none: 0.5, autocomplete: 0.28, chat: 0.22 },
    },
    overridePreviousRequest: {
      choice: "override",
      confidence: 0.5,
      overrideProbability: 0.8,
    },
  });
  assert.equal(classifyRequest(normalCodeAfterQuestion, "question"), "none");

  // Follow-up question on another function in the same file where autocomplete barely edges out chat.
  const tightFollowup = makeResult({
    action: {
      choice: "none",
      confidence: 0.02,
      probabilities: { none: 0.354, autocomplete: 0.332, chat: 0.314 },
    },
    chatMode: { choice: "ask", confidence: 0.3, probabilities: { ask: 0.65, agent: 0.35 } },
    overridePreviousRequest: { choice: "override", confidence: 0.6, overrideProbability: 0.8 },
  });
  assert.equal(classifyRequest(tightFollowup, "question"), "question");

  // A clear autocomplete prompt after a question still stays autocomplete.
  const autoAfterQuestion = makeResult({
    action: {
      choice: "autocomplete",
      confidence: 0.29,
      probabilities: { none: 0.24, autocomplete: 0.53, chat: 0.23 },
    },
    chatMode: { choice: "agent", confidence: 0.5, probabilities: { ask: 0.25, agent: 0.75 } },
    overridePreviousRequest: { choice: "override", confidence: 0.6, overrideProbability: 0.8 },
  });
  assert.equal(classifyRequest(autoAfterQuestion, "question"), "autocomplete");
});

test("shouldReusePrevious only reuses matching request kinds when Kev chooses reuse", () => {
  const reuse = makeResult({
    overridePreviousRequest: {
      choice: "reuse",
      confidence: 0.5,
      overrideProbability: 0.25,
    },
  });
  const override = makeResult({
    overridePreviousRequest: {
      choice: "override",
      confidence: 0.4,
      overrideProbability: 0.7,
    },
  });
  assert.equal(shouldReusePrevious(reuse, "autocomplete", "autocomplete"), true);
  assert.equal(shouldReusePrevious(reuse, "question", "question"), true);
  assert.equal(shouldReusePrevious(reuse, "agent", "agent"), true);
  assert.equal(shouldReusePrevious(reuse, "agent", "question"), false);
  assert.equal(shouldReusePrevious(override, "agent", "agent"), false);
  assert.equal(shouldReusePrevious(makeResult(), "autocomplete", "autocomplete"), false);
});
