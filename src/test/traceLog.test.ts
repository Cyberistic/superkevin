import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { expandTracePath, TraceLogger } from "../traceLog";

test("expandTracePath handles empty, relative, absolute, and tilde paths", () => {
  assert.equal(expandTracePath("", "/workspace"), undefined);
  assert.equal(expandTracePath("   ", "/workspace"), undefined);
  assert.equal(expandTracePath("traces.jsonl", "/workspace"), "/workspace/traces.jsonl");
  assert.equal(expandTracePath("/tmp/a.jsonl", "/workspace"), "/tmp/a.jsonl");
  assert.equal(expandTracePath("~/kev.jsonl", "/workspace"), join(homedir(), "kev.jsonl"));
});

test("TraceLogger appends JSONL entries when configured and is a no-op when unset", async () => {
  const errors: string[] = [];
  const noop = new TraceLogger(undefined, (msg) => errors.push(msg));
  noop.record({ event: "ignored" });
  assert.equal(errors.length, 0);

  const dir = await mkdtemp(join(tmpdir(), "superkevin-trace-"));
  const file = join(dir, "nested", "traces.jsonl");
  try {
    const logger = new TraceLogger(file, (msg) => errors.push(msg));
    logger.record({ event: "decision", kind: "question" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.event, "decision");
    assert.equal(parsed.kind, "question");
    assert.equal(typeof parsed.timestamp, "string");
    assert.equal(errors.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
