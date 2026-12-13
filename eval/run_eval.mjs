import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const { buildState } = require(join(root, "dist/prompt.js"));
const { classifyRequest, isCodeComment, shouldReusePrevious } = require(join(root, "dist/decision.js"));
const { diffLineEdit } = require(join(root, "dist/editBurst.js"));
const { resolveInlineQuestion } = require(join(root, "dist/questions.js"));
const { buildRouteRequest, chooseConversation } = require(join(root, "dist/routing.js"));
const { TinykevClient } = require(join(root, "dist/tinykevClient.js"));

function parseArgs(argv) {
  const opts = {
    casesPath: join(__dirname, "cases.json"),
    routingCasesPath: join(__dirname, "routing_cases.json"),
    tinykevPath: resolve(root, "../tinykev"),
    model: "jaredpalmer/kev-0.8b",
    pythonPath: "python3",
    maxContext: 2048,
    threshold: 0.38,
    filter: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--cases" && next) {
      opts.casesPath = resolve(next);
      i += 1;
    } else if (arg === "--routing-cases" && next) {
      opts.routingCasesPath = resolve(next);
      i += 1;
    } else if (arg === "--tinykev" && next) {
      opts.tinykevPath = resolve(next);
      i += 1;
    } else if (arg === "--model" && next) {
      opts.model = next;
      i += 1;
    } else if (arg === "--python" && next) {
      opts.pythonPath = next;
      i += 1;
    } else if (arg === "--threshold" && next) {
      opts.threshold = Number(next);
      i += 1;
    } else if (arg === "--filter" && next) {
      opts.filter = next;
      i += 1;
    }
  }
  return opts;
}

function toContext(spec) {
  const before = spec.before ?? "";
  const currentLine = spec.currentLine ?? "";
  const after = spec.after ?? "";
  return {
    fileName: spec.fileName,
    languageId: spec.languageId,
    line: before.split("\n").length - 1,
    column: currentLine.length,
    before,
    currentLine,
    after,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allStage1 = JSON.parse(readFileSync(opts.casesPath, "utf8"));
  const allStage2 = JSON.parse(readFileSync(opts.routingCasesPath, "utf8"));
  const match = (c) =>
    !opts.filter || c.name.includes(opts.filter) || c.category.includes(opts.filter);
  const stage1Cases = allStage1.filter(match);
  const stage2Cases = allStage2.filter(match);

  if (stage1Cases.length === 0 && stage2Cases.length === 0) {
    console.error(`No eval cases matched filter "${opts.filter}".`);
    process.exit(1);
  }

  const client = new TinykevClient(
    {
      pythonPath: opts.pythonPath,
      bridgePath: join(root, "bridge/tinykev_bridge.py"),
      tinykevPath: opts.tinykevPath,
      model: opts.model,
      maxContext: opts.maxContext,
      requestTimeoutMs: 60000,
    },
    {
      log: () => {},
      fatal: (msg) => {
        console.error(`FATAL: ${msg}`);
        process.exit(1);
      },
    },
  );

  const startedAt = Date.now();
  let passed = 0;
  let total = 0;
  let totalLatencyMs = 0;
  const byCategory = new Map();
  const failures = [];

  const recordStats = (category, name, errs) => {
    total += 1;
    const ok = errs.length === 0;
    if (ok) {
      passed += 1;
    } else {
      failures.push({ name, errs });
    }
    const stats = byCategory.get(category) ?? { pass: 0, total: 0 };
    stats.total += 1;
    if (ok) stats.pass += 1;
    byCategory.set(category, stats);
    return ok;
  };

  try {
    if (stage1Cases.length > 0) {
      console.log("=== Stage 1: Action, Agent & Cleanup ===");
    }
    for (const c of stage1Cases) {
      const context = toContext(c);
      const previous = c.previous
        ? { kind: c.previous.kind, context: toContext(c.previous) }
        : undefined;
      const state = buildState(context, 4000, previous);

      const t0 = Date.now();
      const result = await client.decide(state);
      const dt = Date.now() - t0;
      totalLatencyMs += dt;

      const editDiff =
        c.baselineLine !== undefined
          ? diffLineEdit(c.baselineLine, c.currentLine, Boolean(c.createdLine))
          : undefined;
      const commentLine = isCodeComment(c.languageId, c.currentLine, editDiff?.addedText);
      const kind = classifyRequest(result, previous?.kind, { isComment: commentLine });
      const reused =
        previous && kind !== "none" ? shouldReusePrevious(result, previous.kind, kind) : false;
      const replace = result.replaceCurrentLine >= opts.threshold;
      const resolved =
        kind === "question" || kind === "agent"
          ? resolveInlineQuestion(c.currentLine, replace, editDiff)
          : undefined;

      const errs = [];
      if (kind !== c.expect.kind) {
        errs.push(`kind=${kind} (expected ${c.expect.kind})`);
      }
      if (c.expect.reuse !== undefined && reused !== c.expect.reuse) {
        errs.push(`reuse=${reused} (expected ${c.expect.reuse})`);
      }
      if (c.expect.replace !== undefined && replace !== c.expect.replace) {
        errs.push(`replace=${replace} (${result.replaceCurrentLine.toFixed(2)}, expected ${c.expect.replace})`);
      }
      if (c.expect.cleanup !== undefined && resolved?.cleanup !== c.expect.cleanup) {
        errs.push(`cleanup=${resolved?.cleanup} (expected ${c.expect.cleanup})`);
      }
      if (c.expect.restoredLine !== undefined && resolved?.restoredLine !== c.expect.restoredLine) {
        errs.push(`restoredLine=${JSON.stringify(resolved?.restoredLine)} (expected ${JSON.stringify(c.expect.restoredLine)})`);
      }
      if (c.expect.question !== undefined && resolved?.question !== c.expect.question) {
        errs.push(`question=${JSON.stringify(resolved?.question)} (expected ${JSON.stringify(c.expect.question)})`);
      }

      const ok = recordStats(c.category, c.name, errs);
      const p = result.action.probabilities;
      const ov = result.overridePreviousRequest
        ? `${result.overridePreviousRequest.choice}(${result.overridePreviousRequest.overrideProbability.toFixed(2)})`
        : "-";
      console.log(
        `${ok ? "PASS" : "FAIL"} ${c.name.padEnd(23)} kind=${kind.padEnd(12)} act=(${p.none.toFixed(2)}/${p.autocomplete.toFixed(2)}/${p.chat.toFixed(2)}) mode=${result.chatMode.choice}(${result.chatMode.probabilities.agent.toFixed(2)}) ag=${result.agentTask.toFixed(2)} ov=${ov.padEnd(14)} ${String(dt).padStart(5)}ms${ok ? "" : `  <- ${errs.join("; ")}`}`,
      );
    }

    if (stage2Cases.length > 0) {
      console.log("\n=== Stage 2: Conversation Routing ===");
    }
    const nowMs = 1_800_000_000_000;
    for (const c of stage2Cases) {
      const context = toContext(c);
      const conversations = c.conversations.map((item) => ({
        id: item.id,
        sessionId: item.sessionId,
        title: item.title,
        mode: item.mode,
        status: item.status,
        lastActiveMs: nowMs - item.ageSec * 1000,
        summary: item.summary,
        files: item.files ?? [],
        source: "vscode",
      }));
      const routeReq = buildRouteRequest(context, c.kind, c.prompt, conversations, 4000, nowMs);

      const t0 = Date.now();
      const routeRes = await client.route(routeReq.state, routeReq.candidates);
      const dt = Date.now() - t0;
      totalLatencyMs += dt;

      const decision = chooseConversation(routeRes, routeReq.optionMap);
      const errs = [];
      if (decision.target !== c.expect.target) {
        errs.push(`target=${decision.target} (expected ${c.expect.target})`);
      }
      if (
        c.expect.conversationId !== undefined &&
        (decision.target !== "existing" || decision.conversation.id !== c.expect.conversationId)
      ) {
        const gotId = decision.target === "existing" ? decision.conversation.id : "new";
        errs.push(`conversation=${gotId} (expected ${c.expect.conversationId})`);
      }

      const ok = recordStats(c.category, c.name, errs);
      const gotLabel = decision.target === "existing" ? decision.conversation.id : "new";
      const probs = Object.entries(routeRes.probabilities)
        .map(([k, v]) => `${k}:${v.toFixed(2)}`)
        .join(" ");
      console.log(
        `${ok ? "PASS" : "FAIL"} ${c.name.padEnd(28)} got=${gotLabel.padEnd(12)} (${probs}) ${String(dt).padStart(5)}ms${ok ? "" : `  <- ${errs.join("; ")}`}`,
      );
    }
  } finally {
    client.dispose();
  }

  console.log("\nCategory summary:");
  for (const [cat, stats] of byCategory.entries()) {
    console.log(`  ${cat.padEnd(20)} ${stats.pass}/${stats.total}`);
  }
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const avgMs = Math.round(totalLatencyMs / total);
  console.log(`\nTotal: ${passed}/${total} passed (${elapsedSec}s wall, ${avgMs}ms avg/case incl. model startup)`);

  if (failures.length > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
