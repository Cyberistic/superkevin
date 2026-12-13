import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  ConversationStore,
  encodeLocalSessionId,
  formatRelativeAge,
  localChatSessionUriString,
  parseVsCodeSessionIndex,
} from "../conversations";

function createTestStateDb(dir: string, indexJson: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): void };
      close(): void;
    };
  };
  const dbPath = join(dir, "state.vscdb");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
    db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)").run(
      "chat.ChatSessionStore.index",
      indexJson,
    );
  } finally {
    db.close();
  }
  return dbPath;
}

test("localChatSessionUriString encodes session IDs as paddingless base64url", () => {
  const id = "4134e534-7e9e-4c9e-a0a3-390ea2a9e487";
  const encoded = encodeLocalSessionId(id);
  assert.equal(encoded.includes("="), false);
  assert.equal(Buffer.from(encoded, "base64url").toString("utf8"), id);
  assert.equal(localChatSessionUriString(id), `vscode-chat-session://local/${encoded}`);
});

test("parseVsCodeSessionIndex extracts active/idle status, mode hints, and skips empty sessions", () => {
  const raw = JSON.stringify({
    version: 1,
    entries: {
      empty: { sessionId: "empty", title: "Ignored", isEmpty: true, lastMessageDate: 999 },
      running: {
        sessionId: "sess-run",
        title: "Refactor auth retries",
        lastMessageDate: 2000,
        timing: { created: 1000, lastRequestStarted: 2000, lastRequestEnded: 1500 },
        hasPendingEdits: true,
        stats: { fileCount: 2, added: 15, removed: 4 },
      },
      idle: {
        sessionId: "sess-ask",
        title: "Explain caching",
        lastMessageDate: 1500,
        timing: { created: 1000, lastRequestStarted: 1400, lastRequestEnded: 1500 },
        hasPendingEdits: false,
      },
    },
  });

  const parsed = parseVsCodeSessionIndex(raw);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.sessionId, "sess-run");
  assert.equal(parsed[0]?.status, "running");
  assert.equal(parsed[0]?.modeHint, "agent");
  assert.match(parsed[0]?.summary ?? "", /2 files/);
  assert.equal(parsed[1]?.sessionId, "sess-ask");
  assert.equal(parsed[1]?.status, "idle");
  assert.equal(parsed[1]?.modeHint, "unknown");
});

test("ConversationStore caches SQLite reads, invalidates on file changes, and merges local turns", () => {
  const dir = mkdtempSync(join(tmpdir(), "superkevin-conv-"));
  try {
    const initial = JSON.stringify({
      version: 1,
      entries: {
        s1: {
          sessionId: "s1",
          title: "Shorten parse_items",
          lastMessageDate: 10_000,
          timing: { created: 9000, lastRequestStarted: 9500, lastRequestEnded: 10_000 },
          hasPendingEdits: true,
        },
      },
    });
    const dbPath = createTestStateDb(dir, initial);

    const store = new ConversationStore({
      workspaceStorageDir: dir,
      enableWatch: false,
      minStatIntervalMs: 0,
    });
    try {
      // First read hits SQLite once.
      const first = store.getConversations(20_000);
      assert.equal(first.length, 1);
      assert.equal(first[0]?.title, "Shorten parse_items");
      assert.equal(store.getCacheStats().dbReads, 1);

      // Repeated reads without DB changes do NOT re-open SQLite.
      for (let i = 0; i < 20; i += 1) {
        const cached = store.getConversations(20_000 + i);
        assert.equal(cached.length, 1);
      }
      assert.equal(store.getCacheStats().dbReads, 1);
      assert.equal(store.getCacheStats().statHits, 20);

      // Recording a Superkevin turn makes it immediately visible before SQLite updates.
      const localId = store.recordTurn({
        targetSessionId: undefined,
        targetLocalId: undefined,
        mode: "ask",
        title: "Explain caching",
        prompt: "explain this part",
        fileName: "notes.md",
        timestampMs: 25_000,
      });
      const withLocal = store.getConversations(25_100);
      assert.equal(withLocal.length, 2);
      assert.equal(withLocal[0]?.id, localId);
      assert.equal(withLocal[0]?.source, "superkevin");

      // Once VS Code flushes a new session to state.vscdb, cache invalidates and links it.
      const updated = JSON.stringify({
        version: 1,
        entries: {
          s1: {
            sessionId: "s1",
            title: "Shorten parse_items",
            lastMessageDate: 10_000,
            hasPendingEdits: true,
          },
          s2: {
            sessionId: "s2",
            title: "Explain caching in notes.md",
            lastMessageDate: 25_200,
            hasPendingEdits: false,
          },
        },
      });
      createTestStateDb(dir, updated);
      // Ensure mtime advances even on coarse filesystems.
      const future = new Date(Date.now() + 5000);
      utimesSync(dbPath, future, future);

      const afterFlush = store.getConversations(26_000);
      assert.equal(store.getCacheStats().dbReads, 2);
      assert.equal(afterFlush.length, 2);
      assert.equal(afterFlush[0]?.sessionId, "s2");
      assert.equal(afterFlush[0]?.source, "merged");
      assert.equal(afterFlush[0]?.mode, "ask");
      assert.match(afterFlush[0]?.summary ?? "", /explain this part/);

      // WAL change also invalidates the stat signature.
      writeFileSync(`${dbPath}-wal`, "wal-change");
      store.getConversations(27_000);
      assert.equal(store.getCacheStats().dbReads, 3);
    } finally {
      store.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ConversationStore performance: 1000 cached lookups complete in <25ms with 1 DB read", () => {
  const dir = mkdtempSync(join(tmpdir(), "superkevin-conv-perf-"));
  try {
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 100; i += 1) {
      entries[`sess-${i}`] = {
        sessionId: `sess-${i}`,
        title: `Conversation topic ${i} about module_${i}.ts`,
        lastMessageDate: 1_700_000_000_000 + i * 60_000,
        timing: { created: 1_700_000_000_000, lastRequestStarted: 1_700_000_000_000 + i * 60_000, lastRequestEnded: 1_700_000_000_000 + i * 60_000 },
        hasPendingEdits: i % 2 === 0,
        stats: { fileCount: i % 4, added: i * 3, removed: i },
      };
    }
    createTestStateDb(dir, JSON.stringify({ version: 1, entries }));

    const store = new ConversationStore({
      workspaceStorageDir: dir,
      maxConversations: 8,
      enableWatch: true,
      minStatIntervalMs: 5000,
    });
    try {
      const tCold0 = performance.now();
      const first = store.getConversations(1_800_000_000_000);
      const coldMs = performance.now() - tCold0;
      assert.equal(first.length, 8);
      assert.equal(coldMs < 100, true, `Cold index read took too long: ${coldMs.toFixed(2)}ms`);

      const tHot0 = performance.now();
      for (let i = 0; i < 1000; i += 1) {
        const list = store.getConversations(1_800_000_000_000 + i);
        assert.equal(list.length, 8);
      }
      const hotMs = performance.now() - tHot0;
      const stats = store.getCacheStats();
      assert.equal(stats.dbReads, 1);
      assert.equal(stats.memoryHits, 1000);
      assert.equal(hotMs < 25, true, `1000 cached lookups took ${hotMs.toFixed(2)}ms (expected <25ms)`);
    } finally {
      store.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatRelativeAge formats human-readable timestamps", () => {
  assert.equal(formatRelativeAge(1000, 20_000), "just now");
  assert.equal(formatRelativeAge(0, 120_000), "2m ago");
  assert.equal(formatRelativeAge(0, 7_200_000), "2h ago");
  assert.equal(formatRelativeAge(0, 172_800_000), "2d ago");
});
