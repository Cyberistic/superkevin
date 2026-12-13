import { statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

export type ConversationMode = "ask" | "agent" | "unknown";
export type ConversationStatus = "idle" | "running";

export interface ConversationEntry {
  /** Stable key passed to Kev as a choice option (e.g. "c0", "c1" or sessionId). */
  readonly id: string;
  /** Real VS Code local session UUID when backed by VS Code's ChatSessionStore. */
  readonly sessionId: string | undefined;
  readonly title: string;
  readonly mode: ConversationMode;
  readonly status: ConversationStatus;
  readonly lastActiveMs: number;
  readonly summary: string;
  readonly files: readonly string[];
  readonly source: "vscode" | "superkevin" | "merged";
}

export interface ConversationCacheStats {
  readonly memoryHits: number;
  readonly statHits: number;
  readonly dbReads: number;
  readonly invalidations: number;
}

export interface RecordedConversationTurn {
  readonly targetSessionId: string | undefined;
  readonly targetLocalId: string | undefined;
  readonly mode: "ask" | "agent";
  readonly title: string;
  readonly prompt: string;
  readonly fileName: string;
  readonly timestampMs?: number;
}

interface LocalSessionRecord {
  localId: string;
  sessionId: string | undefined;
  title: string;
  mode: "ask" | "agent";
  createdAtMs: number;
  lastActiveMs: number;
  knownVsIdsAtCreation: ReadonlySet<string>;
  prompts: string[];
  files: string[];
}

interface VsCodeIndexEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly lastActiveMs: number;
  readonly status: ConversationStatus;
  readonly modeHint: ConversationMode;
  readonly summary: string;
}

interface SqliteDatabaseLike {
  prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean; open?: boolean }) => SqliteDatabaseLike;
}

const INDEX_KEY = "chat.ChatSessionStore.index";
const MAX_LOCAL_PROMPTS = 3;
const MAX_LOCAL_FILES = 5;
const MAX_LOCAL_SESSIONS = 16;
const LINK_WINDOW_MS = 120_000;

/**
 * Matches VS Code's local chat session URI encoding:
 * `vscode-chat-session://local/<base64url-without-padding(sessionId)>`.
 */
export function encodeLocalSessionId(sessionId: string): string {
  return Buffer.from(sessionId, "utf8").toString("base64url");
}

export function localChatSessionUriString(sessionId: string): string {
  return `vscode-chat-session://local/${encodeLocalSessionId(sessionId)}`;
}

export function formatRelativeAge(timestampMs: number, nowMs = Date.now()): string {
  const deltaSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (deltaSec < 45) {
    return "just now";
  }
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) {
    return `${deltaMin}m ago`;
  }
  const deltaHr = Math.floor(deltaMin / 60);
  if (deltaHr < 24) {
    return `${deltaHr}h ago`;
  }
  const deltaDays = Math.floor(deltaHr / 24);
  return `${deltaDays}d ago`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse VS Code's `chat.ChatSessionStore.index` JSON blob safely. */
export function parseVsCodeSessionIndex(rawJson: string): VsCodeIndexEntry[] {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isRecord(parsed) || !isRecord(parsed.entries)) {
    return [];
  }

  const out: VsCodeIndexEntry[] = [];
  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (!isRecord(entry) || entry.isEmpty === true) {
      continue;
    }
    const sessionId = typeof entry.sessionId === "string" && entry.sessionId ? entry.sessionId : key;
    const rawTitle = typeof entry.title === "string" ? entry.title.trim() : "";
    if (!rawTitle) {
      continue;
    }

    const timing = isRecord(entry.timing) ? entry.timing : {};
    const started = typeof timing.lastRequestStarted === "number" ? timing.lastRequestStarted : undefined;
    const ended = typeof timing.lastRequestEnded === "number" ? timing.lastRequestEnded : undefined;
    const created = typeof timing.created === "number" ? timing.created : 0;
    const lastActiveMs =
      typeof entry.lastMessageDate === "number"
        ? entry.lastMessageDate
        : Math.max(started ?? 0, ended ?? 0, created);

    const status: ConversationStatus =
      started !== undefined && (ended === undefined || started > ended) ? "running" : "idle";

    const stats = isRecord(entry.stats) ? entry.stats : {};
    const fileCount = typeof stats.fileCount === "number" ? stats.fileCount : 0;
    const added = typeof stats.added === "number" ? stats.added : 0;
    const removed = typeof stats.removed === "number" ? stats.removed : 0;
    const hasPendingEdits = entry.hasPendingEdits === true;
    const modeHint: ConversationMode = hasPendingEdits || fileCount > 0 ? "agent" : "unknown";

    const details: string[] = [];
    if (fileCount > 0) {
      details.push(`${fileCount} file${fileCount === 1 ? "" : "s"} (+${added}/-${removed})`);
    }
    if (hasPendingEdits) {
      details.push("pending edits");
    }

    out.push({
      sessionId,
      title: rawTitle,
      lastActiveMs,
      status,
      modeHint,
      summary: details.length > 0 ? `${rawTitle} (${details.join(", ")})` : rawTitle,
    });
  }

  out.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
  return out;
}

let cachedNodeSqlite: NodeSqliteModule | null | undefined;

function loadNodeSqlite(): NodeSqliteModule | undefined {
  if (cachedNodeSqlite !== undefined) {
    return cachedNodeSqlite ?? undefined;
  }
  try {
    // Load lazily so older Electron runtimes without node:sqlite degrade gracefully.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("node:sqlite") as NodeSqliteModule;
    cachedNodeSqlite = mod?.DatabaseSync ? mod : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite ?? undefined;
}

export function readVsCodeIndexFromSqlite(dbPath: string): string | undefined {
  const sqlite = loadNodeSqlite();
  if (!sqlite) {
    return undefined;
  }
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(INDEX_KEY);
    if (!row) {
      return undefined;
    }
    if (typeof row.value === "string") {
      return row.value;
    }
    if (row.value instanceof Uint8Array) {
      return Buffer.from(row.value).toString("utf8");
    }
    return undefined;
  } finally {
    db.close();
  }
}

function statSignature(dbPath: string): string | undefined {
  try {
    const main = statSync(dbPath);
    let walPart = "none";
    try {
      const wal = statSync(`${dbPath}-wal`);
      walPart = `${wal.mtimeMs}:${wal.size}`;
    } catch {
      // No active WAL file.
    }
    return `${main.mtimeMs}:${main.size}|${walPart}`;
  } catch {
    return undefined;
  }
}

export interface ConversationStoreOptions {
  readonly workspaceStorageDir: string | undefined;
  readonly maxConversations?: number;
  readonly minStatIntervalMs?: number;
  readonly enableWatch?: boolean;
  readonly readIndex?: (dbPath: string) => string | undefined;
  readonly onLog?: (message: string) => void;
}

/**
 * Lazily caches the workspace's VS Code Chat conversations using fs.watch + mtime/size checks,
 * avoiding continuous SQLite probing unless state.vscdb actually changed, and merges in-memory
 * Superkevin turns so newly opened sessions are immediately routable.
 */
export class ConversationStore {
  private readonly dbPath: string | undefined;
  private readonly maxConversations: number;
  private readonly minStatIntervalMs: number;
  private readonly readIndex: (dbPath: string) => string | undefined;
  private readonly onLog: (message: string) => void;

  private watcher: FSWatcher | undefined;
  private dirty = true;
  private lastSignature: string | undefined;
  private lastStatCheckMs = 0;
  private cachedVsCodeEntries: VsCodeIndexEntry[] = [];
  private readonly localSessions: LocalSessionRecord[] = [];
  private nextLocalId = 1;

  private memoryHits = 0;
  private statHits = 0;
  private dbReads = 0;
  private invalidations = 0;

  public constructor(options: ConversationStoreOptions) {
    this.dbPath = options.workspaceStorageDir
      ? join(options.workspaceStorageDir, "state.vscdb")
      : undefined;
    this.maxConversations = options.maxConversations ?? 8;
    this.minStatIntervalMs = options.minStatIntervalMs ?? 2000;
    this.readIndex = options.readIndex ?? readVsCodeIndexFromSqlite;
    this.onLog = options.onLog ?? (() => {});

    if (options.workspaceStorageDir && options.enableWatch !== false) {
      this.startWatcher(options.workspaceStorageDir);
    }
  }

  public dispose(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  public invalidate(): void {
    this.dirty = true;
    this.invalidations += 1;
  }

  public getCacheStats(): ConversationCacheStats {
    return {
      memoryHits: this.memoryHits,
      statHits: this.statHits,
      dbReads: this.dbReads,
      invalidations: this.invalidations,
    };
  }

  public getConversations(nowMs = Date.now()): ConversationEntry[] {
    const vsEntries = this.loadVsCodeEntries(nowMs);
    this.linkLocalSessions(vsEntries);
    return this.mergeEntries(vsEntries).slice(0, this.maxConversations);
  }

  /** Record a prompt Superkevin just sent so routing sees it immediately even before SQLite flushes. */
  public recordTurn(turn: RecordedConversationTurn): string {
    const nowMs = turn.timestampMs ?? Date.now();
    let record: LocalSessionRecord | undefined;

    if (turn.targetSessionId) {
      record = this.localSessions.find((item) => item.sessionId === turn.targetSessionId);
    }
    if (!record && turn.targetLocalId) {
      record = this.localSessions.find((item) => item.localId === turn.targetLocalId);
    }

    if (record) {
      record.mode = turn.mode;
      record.lastActiveMs = nowMs;
      record.prompts = [...record.prompts.slice(-(MAX_LOCAL_PROMPTS - 1)), turn.prompt];
      if (!record.files.includes(turn.fileName)) {
        record.files = [...record.files.slice(-(MAX_LOCAL_FILES - 1)), turn.fileName];
      }
    } else {
      const localId = `sk-${this.nextLocalId++}`;
      record = {
        localId,
        sessionId: turn.targetSessionId,
        title: turn.title.slice(0, 80),
        mode: turn.mode,
        createdAtMs: nowMs,
        lastActiveMs: nowMs,
        knownVsIdsAtCreation: new Set(this.cachedVsCodeEntries.map((entry) => entry.sessionId)),
        prompts: [turn.prompt],
        files: [turn.fileName],
      };
      this.localSessions.unshift(record);
      if (this.localSessions.length > MAX_LOCAL_SESSIONS) {
        this.localSessions.length = MAX_LOCAL_SESSIONS;
      }
    }

    // Mark dirty so the next trigger picks up the persisted VS Code sessionId once flushed.
    this.dirty = true;
    return record.localId;
  }

  private startWatcher(workspaceStorageDir: string): void {
    try {
      this.watcher = watch(workspaceStorageDir, (_eventType, filename) => {
        if (
          !filename ||
          filename === "state.vscdb" ||
          filename === "state.vscdb-wal" ||
          filename === "state.vscdb-journal" ||
          filename === "chatSessions"
        ) {
          this.invalidate();
        }
      });
      this.watcher.on("error", (error) => {
        this.onLog(`ConversationStore watcher error: ${error.message}`);
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // Directory may not exist yet; stat-based cache still works cleanly.
      this.watcher = undefined;
    }
  }

  private loadVsCodeEntries(nowMs: number): readonly VsCodeIndexEntry[] {
    if (!this.dbPath) {
      return [];
    }

    // Fast path: watcher active, not dirty, and within the stat-check window -> pure memory hit.
    if (
      !this.dirty &&
      this.watcher !== undefined &&
      nowMs - this.lastStatCheckMs < this.minStatIntervalMs
    ) {
      this.memoryHits += 1;
      return this.cachedVsCodeEntries;
    }

    const sig = statSignature(this.dbPath);
    this.lastStatCheckMs = nowMs;
    if (sig === undefined) {
      this.dirty = false;
      this.lastSignature = undefined;
      this.cachedVsCodeEntries = [];
      return this.cachedVsCodeEntries;
    }

    if (sig === this.lastSignature) {
      this.dirty = false;
      this.statHits += 1;
      return this.cachedVsCodeEntries;
    }

    try {
      const raw = this.readIndex(this.dbPath);
      this.cachedVsCodeEntries = raw ? parseVsCodeSessionIndex(raw) : [];
      this.lastSignature = sig;
      this.dirty = false;
      this.dbReads += 1;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.onLog(`Could not read VS Code chat session index: ${detail}`);
    }
    return this.cachedVsCodeEntries;
  }

  private linkLocalSessions(vsEntries: readonly VsCodeIndexEntry[]): void {
    const claimed = new Set(
      this.localSessions.map((s) => s.sessionId).filter((id): id is string => Boolean(id)),
    );
    for (const local of this.localSessions) {
      if (local.sessionId) {
        continue;
      }
      const match = vsEntries.find(
        (vs) =>
          !claimed.has(vs.sessionId) &&
          !local.knownVsIdsAtCreation.has(vs.sessionId) &&
          vs.lastActiveMs >= local.createdAtMs - 5000 &&
          vs.lastActiveMs - local.lastActiveMs <= LINK_WINDOW_MS,
      );
      if (match) {
        local.sessionId = match.sessionId;
        claimed.add(match.sessionId);
      }
    }
  }

  private mergeEntries(vsEntries: readonly VsCodeIndexEntry[]): ConversationEntry[] {
    const localBySession = new Map<string, LocalSessionRecord>();
    const unlinkedLocals: LocalSessionRecord[] = [];
    for (const local of this.localSessions) {
      if (local.sessionId) {
        localBySession.set(local.sessionId, local);
      } else {
        unlinkedLocals.push(local);
      }
    }

    const merged: ConversationEntry[] = [];
    for (const vs of vsEntries) {
      const local = localBySession.get(vs.sessionId);
      if (local) {
        localBySession.delete(vs.sessionId);
        const recent = local.prompts.join(" | ");
        const fileNote = local.files.length > 0 ? ` [${local.files.join(", ")}]` : "";
        merged.push({
          id: vs.sessionId,
          sessionId: vs.sessionId,
          title: vs.title || local.title,
          mode: local.mode,
          status: vs.status,
          lastActiveMs: Math.max(vs.lastActiveMs, local.lastActiveMs),
          summary: `${vs.summary}${fileNote}; recent: ${recent}`,
          files: local.files,
          source: "merged",
        });
      } else {
        merged.push({
          id: vs.sessionId,
          sessionId: vs.sessionId,
          title: vs.title,
          mode: vs.modeHint,
          status: vs.status,
          lastActiveMs: vs.lastActiveMs,
          summary: vs.summary,
          files: [],
          source: "vscode",
        });
      }
    }

    for (const local of [...localBySession.values(), ...unlinkedLocals]) {
      const fileNote = local.files.length > 0 ? ` [${local.files.join(", ")}]` : "";
      merged.push({
        id: local.sessionId ?? local.localId,
        sessionId: local.sessionId,
        title: local.title,
        mode: local.mode,
        status: "idle",
        lastActiveMs: local.lastActiveMs,
        summary: `${local.prompts.join(" | ")}${fileNote}`,
        files: local.files,
        source: "superkevin",
      });
    }

    merged.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
    return merged;
  }
}
