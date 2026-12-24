import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { UnifiedContactResolver } from "../src/contacts.js";
import { DatabaseContext } from "../src/database.js";
import { MessageTextDecoder } from "../src/decoder.js";
import { MemorySearchIndex } from "../src/search-index.js";
import { readSemanticContext } from "../src/semantic-context.js";
import { EMBEDDING_DIMENSIONS, type SemanticEmbedder } from "../src/semantic-embedding.js";
import { SemanticIndex } from "../src/semantic-index.js";
import Database, { sqliteCheckpointAvailable } from "../src/sqlite.js";
import { compileDateBounds } from "../src/time.js";
import { appleNanoseconds, createFixture, type Fixture } from "./fixture.js";

class StubEmbedder implements SemanticEmbedder {
  readonly background: string[][] = [];

  constructor(private readonly beforeBackground?: (batch: number) => Promise<void> | undefined) {}

  async embed(texts: string[], interactive: boolean): Promise<Float32Array[]> {
    if (!interactive) {
      this.background.push(texts);
      await this.beforeBackground?.(this.background.length);
    }
    return texts.map((text) => {
      const vector = new Float32Array(EMBEDDING_DIMENSIONS);
      const topic = /rain|umbrella|downpour/iu.test(text) ? 0 : /paint|canvas|artwork/iu.test(text) ? 1 : 2;
      vector[topic] = 1;
      return vector;
    });
  }

  close(): void {}
}

describe("semantic index", () => {
  let fixture: Fixture;
  let context: DatabaseContext;
  let writer: Database;
  let keyword: MemorySearchIndex;
  let contacts: UnifiedContactResolver;
  let decoder: MessageTextDecoder;
  let index: SemanticIndex | undefined;

  const add = (id: number, chatId: number, time: string, text: string | null) => {
    const date = appleNanoseconds(time);
    writer.prepare("INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service) VALUES (?,?,?,1,?,0,'iMessage')")
      .run(id, `semantic-${id}`, text, date);
    writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state) VALUES (?,?,?,0)").run(chatId, id, date);
  };

  const start = (embedder: SemanticEmbedder, cache?: string) => {
    const semantic = new SemanticIndex(keyword, embedder, context, cache);
    index = semantic;
    semantic.start();
    return semantic;
  };

  const ready = (semantic: SemanticIndex) => vi.waitFor(() => expect(semantic.status().state).toBe("ready"));
  const bounds = compileDateBounds({ date_from: "2026-04-08", date_to: "2026-04-08", timezone: "UTC" });
  const searchInput = { bounds, preferRecent: false, limit: 6 };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fixture = createFixture();
    context = new DatabaseContext(fixture.databasePath, "copy");
    writer = new Database(fixture.databasePath);
    contacts = new UnifiedContactResolver(false);
    decoder = new MessageTextDecoder();
    keyword = new MemorySearchIndex(context, decoder, contacts);
  });

  afterEach(() => {
    index?.close();
    index = undefined;
    keyword.close();
    context.close();
    writer.close();
    fixture.cleanup();
    vi.useRealTimers();
  });

  it("ranks a paraphrase within date bounds, keeps live reads responsive and replays changed windows", async () => {
    add(30, 1, "2026-04-08T12:01:00Z", "The rain started when we left the market");
    add(31, 1, "2026-04-08T12:02:00Z", null);
    writer.exec("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (31, 1)");
    add(32, 1, "2026-04-08T12:04:00Z", "Sam pulled an umbrella from the trunk");
    add(33, 3, "2026-04-08T12:05:00Z", "That red umbrella broke");
    add(34, 1, "2026-04-07T12:05:00Z", "An umbrella was on the shelf yesterday");

    const gate = Promise.withResolvers<void>();
    const embedder = new StubEmbedder((batch) => batch === 1 ? gate.promise : undefined);
    const semantic = start(embedder);
    await vi.waitFor(() => expect(embedder.background).toHaveLength(1));
    try {
      expect(semantic.status().state).toBe("building");
      const keywordResult = await keyword.search({
        query: "market", mode: "substring", scopes: ["text"], order: "newest", bounds,
        limit: 5, allowPartial: true, privacy: "full",
      });
      expect(keywordResult.hits.map((hit) => hit.message_id)).toEqual([30]);
      const request = context.request();
      try {
        expect(request.db.prepare("SELECT text FROM message WHERE ROWID=32").get()).toEqual({ text: "Sam pulled an umbrella from the trunk" });
      } finally {
        request.close();
      }
    } finally {
      gate.resolve();
    }

    await ready(semantic);
    const query = "Were they protected from the downpour?";
    const results = await semantic.search(query, searchInput);
    const hit = results.find((match) => match.chatId === 1)!;
    expect(results.flatMap((match) => match.sources.map((source) => source.messageId)).sort((a, b) => a - b)).toEqual([30, 32, 33]);
    const live = await readSemanticContext({ context, contacts, decoder, chatId: hit.chatId, sources: hit.sources });
    expect(live?.matched.map((event) => event.message_id)).toEqual([30, 32]);
    expect(live?.context).toEqual([expect.objectContaining({ message_id: 31, attachments: [expect.objectContaining({ attachment_id: 1 })] })]);
    expect(semantic.status()).toMatchObject({ index_bytes: expect.any(Number), last_successful_refresh: expect.any(String) });

    writer.exec(`
      UPDATE message SET text = 'The paint dried on the canvas' WHERE ROWID = 30;
      UPDATE chat_message_join SET chat_id = 3 WHERE message_id = 32;
      UPDATE message SET date_retracted = date + 1 WHERE ROWID = 33;
      DELETE FROM chat_message_join WHERE message_id = 34;
      DELETE FROM message WHERE ROWID = 34;
    `);
    expect(await readSemanticContext({ context, contacts, decoder, chatId: hit.chatId, sources: hit.sources })).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(async () => {
      const updated = await semantic.search(query, { ...searchInput, bounds: { timezone: "UTC" } });
      expect(updated.map((match) => [match.chatId, match.sources.map((source) => source.messageId)])).toEqual([[3, [32]]]);
    });
    const edited = await semantic.search("Did they finish the artwork?", searchInput);
    expect(edited.map((match) => [match.chatId, match.sources.map((source) => source.messageId)])).toEqual([[1, [30]]]);
  });

  it.skipIf(!sqliteCheckpointAvailable())("resumes after interruption without embedding a completed batch again", async () => {
    const cache = join(fixture.directory, "semantic-cache");
    for (let day = 1; day <= 12; day += 1) {
      add(100 + day, 1, `2026-05-${String(day).padStart(2, "0")}T12:00:00Z`, `checkpoint window ${day}`);
    }
    const gate = Promise.withResolvers<void>();
    const first = new StubEmbedder((batch) => batch === 2 ? gate.promise : undefined);
    const semantic = start(first, cache);
    await vi.waitFor(() => expect(first.background).toHaveLength(2));
    const committed = first.background[0];
    expect(committed).toHaveLength(8);
    semantic.close();
    gate.resolve();
    expect(readdirSync(cache)).toEqual([expect.stringMatching(/\.semantic-index$/u)]);

    const restarted = new StubEmbedder();
    const restored = start(restarted, cache);
    await ready(restored);
    const embedded = restarted.background.flat();
    expect(embedded).toContain(first.background[1][0]);
    expect(embedded.filter((text) => committed.includes(text))).toEqual([]);
    expect(restored.status().windows).toBeGreaterThan(12);
  });
});
