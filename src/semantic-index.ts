import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { load } from "sqlite-vec";
import { readCacheFile, sourceHash, writeCacheFile } from "./cache.js";
import { normalizeHandle } from "./contacts.js";
import type { DatabaseContext } from "./database.js";
import type { MemorySearchIndex, SemanticSearchScope, SemanticSourceCursor, SemanticSourceGeneration, SemanticSourceRow } from "./search-index.js";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, EMBEDDING_REVISION, type SemanticEmbedder } from "./semantic-embedding.js";
import { sqliteCheckpointAvailable } from "./sqlite.js";
import { compareSqliteIntegers } from "./time.js";

const BUCKET_SECONDS = 30 * 60;
const WINDOW_MESSAGES = 8;
// English WordPiece tokens consume at least one byte before special tokens.
// Reserve room for those tokens and use a separate hard model truncation limit.
const WINDOW_BYTES = 240;
const MAX_BUCKET_WINDOWS = 32;
const MAX_WINDOWS = 150_000;
const SCAN_ROWS = 512;
const BUCKET_BATCH = 8;
const EMBEDDING_BATCH = 8;
const MAX_CHANGED_BUCKETS = 64;
const REFRESH_MS = 10_000;
const RETRY_MS = 30_000;
const CHECKPOINT_MS = 60_000;
const FORMAT = 2;
const RANK_DAMPING = 60;

export type SemanticSource = Pick<MemorySearchIndex, "semanticGeneration" | "semanticRows" | "semanticBucketRows" | "semanticRowsForIds" | "semanticChanges">;

export interface SemanticEvidence {
  messageId: number;
  guid: string;
  timestamp: string;
  fingerprint: string;
  keywordMatch?: true;
}

export interface SemanticHit {
  chatId: number;
  score: number;
  sources: SemanticEvidence[];
}

type Phase = "scan" | "embed" | "catch_up" | "ready";
type Progress = {
  phase: Phase;
  cursor: SemanticSourceCursor;
  throughMessageId: number;
  afterMessageId: number;
  partial: boolean;
  lastRefresh: string | null;
};
type Bucket = { chat_id: number; bucket: number };
type Window = { text: string; sources: EvidenceRow[]; vector?: Float32Array };
type EvidenceRow = SemanticEvidence & { epochMs: number; handle: string | null; isFromMe: boolean };
type BucketUpdate = { key: Bucket; windows: Window[]; partial: boolean };
type RankInput = SemanticSearchScope & { preferRecent: boolean; limit: number };

export function rankHybridHits(vectorHits: SemanticHit[], keywordRows: SemanticSourceRow[], scope: SemanticSearchScope): SemanticHit[] {
  if (!keywordRows.length) return vectorHits;
  const weight = (rank: number) => (RANK_DAMPING + 1) / (2 * (RANK_DAMPING + rank + 1));
  const candidates = vectorHits.map((hit, rank) => ({
    hit: { ...hit, sources: [...hit.sources] }, vector: weight(rank), keyword: 0,
  }));
  const byMessage = new Map<string, { candidate: typeof candidates[number]; sourceIndex: number }>();
  for (const candidate of candidates) {
    candidate.hit.sources.forEach((source, sourceIndex) => {
      byMessage.set(`${candidate.hit.chatId}:${source.messageId}`, { candidate, sourceIndex });
    });
  }
  const chatIds = scope.chatIds && new Set(scope.chatIds);
  keywordRows.forEach((row, rank) => {
    if (!row.timestamp) return;
    const source: SemanticEvidence = {
      messageId: row.messageId, guid: row.guid, timestamp: row.timestamp, fingerprint: row.textDigest, keywordMatch: true,
    };
    for (const chatId of row.chatIds) {
      if ((scope.chatId !== undefined && scope.chatId !== chatId) || (chatIds && !chatIds.has(chatId))) continue;
      const existing = byMessage.get(`${chatId}:${row.messageId}`);
      if (existing) {
        existing.candidate.keyword = Math.max(existing.candidate.keyword, weight(rank));
        existing.candidate.hit.sources[existing.sourceIndex] = source;
      } else {
        candidates.push({ hit: { chatId, score: 0, sources: [source] }, vector: 0, keyword: weight(rank) });
      }
    }
  });
  return candidates
    .sort((a, b) => (b.vector + b.keyword) - (a.vector + a.keyword) || b.keyword - a.keyword || b.hit.score - a.hit.score)
    .map(({ hit, vector, keyword }) => ({ ...hit, score: vector + keyword }));
}

function bucketFor(timestamp: string): number {
  const seconds = Date.parse(timestamp) / 1000;
  return Math.floor(seconds / BUCKET_SECONDS) * BUCKET_SECONDS;
}

function prefix(text: string): string {
  let bytes = 0;
  let output = "";
  for (const char of text.trim()) {
    bytes += Buffer.byteLength(char);
    if (bytes > WINDOW_BYTES) break;
    output += char;
  }
  return output;
}

function groupRows(rows: SemanticSourceRow[]): Window[] {
  const windows: Window[] = [];
  let current: Window | undefined;
  for (const row of rows.sort((a, b) => compareSqliteIntegers(a.date, b.date) || a.messageId - b.messageId)) {
    if (!row.timestamp) continue;
    const text = prefix(row.text);
    if (!text) continue;
    if (!current || current.sources.length === WINDOW_MESSAGES || Buffer.byteLength(current.text) + 1 + Buffer.byteLength(text) > WINDOW_BYTES) {
      current = { text: "", sources: [] };
      windows.push(current);
    }
    current.text = current.text ? `${current.text}\n${text}` : text;
    current.sources.push({
      messageId: row.messageId,
      guid: row.guid,
      timestamp: row.timestamp,
      fingerprint: row.textDigest,
      epochMs: Date.parse(row.timestamp),
      handle: row.handle ? normalizeHandle(row.handle) : null,
      isFromMe: row.isFromMe,
    });
  }
  return windows;
}

function asBlob(vector: Float32Array): Uint8Array {
  if (vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) throw new Error("invalid semantic vector");
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function sameLog(progress: Progress, generation: SemanticSourceGeneration): boolean {
  return progress.cursor.databaseId === generation.databaseId && progress.cursor.logId === generation.logId;
}

export class SemanticIndex {
  private db: DatabaseSync | undefined;
  private progress: Progress | undefined;
  private timer: NodeJS.Timeout | undefined;
  private refreshing = false;
  private unavailable = false;
  private validated = false;
  private closed = false;
  private windowCount = 0;
  private lastCheckpoint = 0;
  private checkpointDirty = false;
  private readonly checkpointPath: string | undefined;

  constructor(
    private readonly source: SemanticSource,
    private readonly embedder: SemanticEmbedder,
    private readonly context: DatabaseContext,
    cache?: string,
  ) {
    if (cache && sqliteCheckpointAvailable()) this.checkpointPath = join(cache, `${sourceHash(context.canonicalPath)}.semantic-index`);
  }

  status() {
    return {
      state: this.unavailable ? "unavailable" as const : this.validated && this.progress?.phase === "ready" ? "ready" as const : "building" as const,
      windows: this.validated ? this.windowCount : 0,
      last_successful_refresh: this.validated ? this.progress?.lastRefresh ?? null : null,
      partial_coverage: this.progress?.partial ?? false,
      index_bytes: this.db ? Number(this.db.prepare("PRAGMA page_count").get()?.page_count ?? 0) * 4096 : 0,
    };
  }

  start(): void {
    if (!this.timer && !this.refreshing && !this.closed) this.schedule(0);
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, ms);
    this.timer.unref();
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    const db = new DatabaseSync(":memory:", { allowExtension: true });
    try {
      load(db);
      db.enableLoadExtension(false);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA page_size=4096;");
      if (this.checkpointPath) {
        const request = this.context.request({ connection: "semantic" });
        try {
          const cached = readCacheFile({ path: this.checkpointPath, source: request.db, schemaVersion: FORMAT, sourceHash: sourceHash(this.context.canonicalPath) });
          if (cached) {
            db.deserialize(cached);
            const meta = db.prepare("SELECT descriptor, progress FROM state").get();
            if (meta?.descriptor === this.descriptor()) this.progress = JSON.parse(String(meta.progress)) as Progress;
          }
        } catch {
          this.progress = undefined;
        } finally {
          request.close();
        }
      }
      if (!this.progress) this.initializeTables(db);
      this.windowCount = Number(db.prepare("SELECT COUNT(*) AS count FROM windows").get()?.count);
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      this.progress = undefined;
      throw error;
    }
  }

  private initializeTables(db: DatabaseSync): void {
    db.exec(`
      DROP TABLE IF EXISTS evidence;
      DROP TABLE IF EXISTS windows;
      DROP TABLE IF EXISTS pending;
      DROP TABLE IF EXISTS state;
      CREATE TABLE state (descriptor TEXT NOT NULL, progress TEXT NOT NULL);
      CREATE TABLE pending (chat_id INTEGER NOT NULL, bucket INTEGER NOT NULL, PRIMARY KEY (bucket DESC, chat_id)) WITHOUT ROWID;
      CREATE TABLE windows (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, bucket INTEGER NOT NULL, vector BLOB NOT NULL);
      CREATE INDEX windows_chat_bucket ON windows (chat_id, bucket);
      CREATE TABLE evidence (
        window_id INTEGER NOT NULL REFERENCES windows(id) ON DELETE CASCADE,
        message_id INTEGER NOT NULL, guid TEXT NOT NULL, timestamp TEXT NOT NULL, epoch_ms INTEGER NOT NULL,
        fingerprint TEXT NOT NULL, handle TEXT, is_from_me INTEGER NOT NULL,
        PRIMARY KEY (window_id, message_id)
      ) WITHOUT ROWID;
      CREATE INDEX evidence_message ON evidence (message_id);
    `);
    this.windowCount = 0;
  }

  private descriptor(): string {
    return JSON.stringify({ model: EMBEDDING_MODEL, revision: EMBEDDING_REVISION, dimensions: EMBEDDING_DIMENSIONS, format: FORMAT });
  }

  private commit(db: DatabaseSync, progress: Progress, update: () => void): void {
    if (this.closed) return;
    db.exec("BEGIN");
    try {
      update();
      db.exec("DELETE FROM state");
      db.prepare("INSERT INTO state VALUES (?, ?)").run(this.descriptor(), JSON.stringify(progress));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      this.windowCount = Number(db.prepare("SELECT COUNT(*) AS count FROM windows").get()?.count);
      throw error;
    }
    this.progress = progress;
    this.checkpointDirty = true;
  }

  private checkpoint(force = false): void {
    const db = this.db;
    if (!db || !this.checkpointPath || !this.checkpointDirty || (!force && Date.now() - this.lastCheckpoint < CHECKPOINT_MS)) return;
    this.lastCheckpoint = Date.now();
    try {
      const request = this.context.request({ connection: "semantic" });
      try {
        writeCacheFile({ path: this.checkpointPath, plaintext: Buffer.from(db.serialize()), source: request.db, schemaVersion: FORMAT, sourceHash: sourceHash(this.context.canonicalPath) });
        this.checkpointDirty = false;
      } finally {
        request.close();
      }
    } catch {
      // Keep serving the in-memory index and retry on a later checkpoint.
    }
  }

  private async refresh(): Promise<void> {
    this.refreshing = true;
    let delay = REFRESH_MS;
    try {
      const db = this.open();
      delay = await this.advance(db);
      if (!this.closed) this.unavailable = false;
    } catch {
      this.unavailable = true;
      delay = RETRY_MS;
    } finally {
      this.refreshing = false;
      if (!this.closed) this.schedule(delay);
    }
  }

  private async advance(db: DatabaseSync): Promise<number> {
    const progress = this.progress;
    if (!progress) {
      this.reset(db, await this.source.semanticGeneration());
      return 0;
    }
    if (!this.validated || progress.phase === "catch_up" || progress.phase === "ready") {
      const page = await this.source.semanticChanges(progress.cursor, 8);
      if (this.closed) return REFRESH_MS;
      if (!page) {
        this.reset(db, await this.source.semanticGeneration());
        return 0;
      }
      this.validated = true;
      if (progress.phase === "ready" || progress.phase === "catch_up") {
        const updates = await this.changedBuckets(db, page.changedMessageIds);
        if (this.closed) return REFRESH_MS;
        if (!updates) {
          this.reset(db, page.generation);
          return 0;
        }
        const caughtUp = page.seq === page.generation.latestSeq;
        if (updates.length || progress.phase !== "ready" || progress.cursor.seq !== page.seq || (page.generation.partial && !progress.partial)) {
          const next: Progress = {
            ...progress,
            phase: caughtUp || progress.phase === "ready" ? "ready" : "catch_up",
            cursor: { ...progress.cursor, seq: page.seq, token: page.token },
            partial: progress.partial || page.generation.partial || updates.some((update) => update.partial),
            lastRefresh: new Date().toISOString(),
          };
          this.commit(db, next, () => {
            const clipped = this.replaceBuckets(db, updates);
            next.partial ||= clipped;
          });
          this.checkpoint(progress.phase === "catch_up" && caughtUp);
        } else {
          progress.lastRefresh = new Date().toISOString();
          this.checkpoint();
        }
        return caughtUp ? REFRESH_MS : 0;
      }
    }
    if (progress.phase === "scan") {
      const page = await this.source.semanticRows(progress.afterMessageId, progress.throughMessageId, SCAN_ROWS);
      if (this.closed) return REFRESH_MS;
      if (!sameLog(progress, page.generation)) {
        this.reset(db, page.generation);
        return 0;
      }
      this.commit(db, {
        ...progress,
        phase: page.nextMessageId === null ? "embed" : "scan",
        afterMessageId: page.nextMessageId ?? progress.throughMessageId,
        partial: progress.partial || page.generation.partial,
      }, () => {
        const add = db.prepare("INSERT OR IGNORE INTO pending VALUES (?, ?)");
        for (const row of page.rows) {
          if (!row.timestamp || !row.text.trim()) continue;
          for (const chatId of row.chatIds) add.run(chatId, bucketFor(row.timestamp));
        }
      });
    } else {
      const keys = db.prepare("SELECT chat_id, bucket FROM pending ORDER BY bucket DESC, chat_id LIMIT ?").all(BUCKET_BATCH) as Bucket[];
      const updates = await this.buildBuckets(keys);
      if (this.closed) return REFRESH_MS;
      const next: Progress = {
        ...progress,
        phase: keys.length ? "embed" : "catch_up",
        partial: progress.partial || updates.some((update) => update.partial),
      };
      this.commit(db, next, () => {
        const clipped = this.replaceBuckets(db, updates);
        next.partial ||= clipped;
        const remove = db.prepare("DELETE FROM pending WHERE bucket=? AND chat_id=?");
        for (const key of keys) remove.run(key.bucket, key.chat_id);
        if (this.windowCount >= MAX_WINDOWS) {
          const discarded = Number(db.prepare("DELETE FROM pending").run().changes);
          next.partial ||= discarded > 0;
        }
      });
    }
    this.checkpoint();
    return 0;
  }

  private reset(db: DatabaseSync, generation: SemanticSourceGeneration): void {
    if (this.closed) return;
    this.validated = true;
    this.commit(db, {
      phase: "scan",
      cursor: { databaseId: generation.databaseId, logId: generation.logId, seq: generation.latestSeq, token: generation.latestToken },
      throughMessageId: generation.maxMessageId,
      afterMessageId: 0,
      partial: generation.partial,
      lastRefresh: null,
    }, () => this.initializeTables(db));
  }

  private async changedBuckets(db: DatabaseSync, ids: number[]): Promise<BucketUpdate[] | null> {
    if (!ids.length) return [];
    const rows = await this.source.semanticRowsForIds(ids);
    if (this.closed) return [];
    const keys = new Map<string, Bucket>();
    const remember = (key: Bucket) => keys.set(`${key.chat_id}:${key.bucket}`, key);
    const before = db.prepare(`SELECT DISTINCT w.chat_id, w.bucket FROM evidence e JOIN windows w ON w.id=e.window_id
      WHERE e.message_id IN (${ids.map(() => "?").join(",")}) LIMIT ?`).all(...ids, MAX_CHANGED_BUCKETS + 1) as Bucket[];
    for (const key of before) remember(key);
    for (const row of rows) {
      if (!row.timestamp) continue;
      for (const chat of row.chatIds) remember({ chat_id: chat, bucket: bucketFor(row.timestamp) });
    }
    // A broad topology rewrite can invalidate far more buckets than one
    // refresh transaction should materialize. Rebuild in regular batches.
    if (keys.size > MAX_CHANGED_BUCKETS) return null;
    return this.buildBuckets([...keys.values()]);
  }

  private async buildBuckets(keys: Bucket[]): Promise<BucketUpdate[]> {
    const updates: BucketUpdate[] = [];
    for (const key of keys) {
      if (this.closed) return [];
      const page = await this.source.semanticBucketRows(key.chat_id, {
        timezone: "UTC",
        from_unix_seconds: key.bucket,
        to_unix_seconds: key.bucket + BUCKET_SECONDS,
      }, 0, MAX_BUCKET_WINDOWS * WINDOW_MESSAGES);
      const windows = groupRows(page.rows);
      updates.push({ key, windows: windows.slice(0, MAX_BUCKET_WINDOWS), partial: windows.length > MAX_BUCKET_WINDOWS || page.nextMessageId !== null });
    }
    const windows = updates.flatMap((update) => update.windows);
    for (let i = 0; i < windows.length && !this.closed; i += EMBEDDING_BATCH) {
      const batch = windows.slice(i, i + EMBEDDING_BATCH);
      const vectors = await this.embedder.embed(batch.map((window) => window.text), false);
      if (vectors.length !== batch.length) throw new Error("invalid semantic vector batch");
      batch.forEach((window, index) => { window.vector = vectors[index]; });
      await yieldTurn();
    }
    return updates;
  }

  private replaceBuckets(db: DatabaseSync, updates: BucketUpdate[]): boolean {
    const remove = db.prepare("DELETE FROM windows WHERE chat_id=? AND bucket=?");
    for (const { key } of updates) this.windowCount -= Number(remove.run(key.chat_id, key.bucket).changes);
    const add = db.prepare("INSERT INTO windows (chat_id, bucket, vector) VALUES (?, ?, ?)");
    const source = db.prepare("INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const { key, windows } of updates) {
      for (const window of windows) {
        if (this.windowCount === MAX_WINDOWS) return true;
        if (!window.vector) throw new Error("missing semantic vector");
        const { lastInsertRowid } = add.run(key.chat_id, key.bucket, asBlob(window.vector));
        for (const row of window.sources) {
          source.run(lastInsertRowid, row.messageId, row.guid, row.timestamp, row.epochMs, row.fingerprint, row.handle, Number(row.isFromMe));
        }
        this.windowCount += 1;
      }
    }
    return false;
  }

  async search(query: string, input: RankInput): Promise<SemanticHit[]> {
    this.start();
    if (!this.db || !this.validated || this.unavailable || !this.windowCount ||
        input.handles?.length === 0 || input.chatIds?.length === 0) return [];
    const [vector] = await this.embedder.embed([query], true);
    if (!this.db || !this.validated || this.unavailable || this.closed) return [];
    const db = this.db;
    const scope: string[] = [];
    const binds: SQLInputValue[] = [];
    if (input.bounds.from_unix_seconds !== undefined) {
      scope.push("e.epoch_ms >= ?");
      binds.push(input.bounds.from_unix_seconds * 1000);
    }
    if (input.bounds.to_unix_seconds !== undefined) {
      scope.push("e.epoch_ms < ?");
      binds.push(input.bounds.to_unix_seconds * 1000);
    }
    if (input.handles) {
      scope.push(`e.handle IN (${input.handles.map(() => "?").join(",")})`);
      binds.push(...input.handles.map(normalizeHandle));
    }
    const fromMe = input.handles ? false : input.fromMe;
    if (fromMe !== undefined) {
      scope.push("e.is_from_me = ?");
      binds.push(Number(fromMe));
    }
    const evidenceFilter = scope.length ? ` AND ${scope.join(" AND ")}` : "";
    const eligible: string[] = [];
    const chatBinds: SQLInputValue[] = [];
    if (input.chatId !== undefined) {
      eligible.push("w.chat_id = ?");
      chatBinds.push(input.chatId);
    }
    if (input.chatIds) {
      eligible.push("w.chat_id IN (SELECT value FROM json_each(?))");
      chatBinds.push(JSON.stringify(input.chatIds));
    }
    if (scope.length) eligible.push(`EXISTS (SELECT 1 FROM evidence e WHERE e.window_id=w.id${evidenceFilter})`);
    // Bounds select eligible windows and eligible evidence before scoring.
    const rank = db.prepare(`WITH scored AS MATERIALIZED (
      SELECT w.id, w.chat_id, w.bucket, 1.0 - vec_distance_cosine(w.vector, ?) AS score
      FROM windows w ${eligible.length ? `WHERE ${eligible.join(" AND ")}` : ""}
    ) SELECT id, chat_id, score FROM scored WHERE score >= 0.1
      ORDER BY score ${input.preferRecent ? "+ 0.04 * max(0, 1 - max(0, unixepoch() - bucket) / 7776000.0)" : ""} DESC, id LIMIT ?`);
    const ranked = rank.all(asBlob(vector), ...chatBinds, ...binds, input.limit) as Array<{ id: number; chat_id: number; score: number }>;
    const evidence = db.prepare(`SELECT e.message_id AS messageId, e.guid, e.timestamp, e.fingerprint FROM evidence e
      WHERE e.window_id=?${evidenceFilter} ORDER BY e.epoch_ms, e.message_id`);
    return ranked.map((row) => ({ chatId: row.chat_id, score: row.score, sources: evidence.all(row.id, ...binds) as unknown as SemanticEvidence[] }));
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.embedder.close();
    if (this.validated) this.checkpoint(true);
    this.db?.close();
    this.db = undefined;
  }
}
