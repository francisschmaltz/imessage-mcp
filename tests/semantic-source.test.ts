import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { UnifiedContactResolver } from "../src/contacts.js";
import { DatabaseContext } from "../src/database.js";
import { MessageTextDecoder } from "../src/decoder.js";
import { MemorySearchIndex, type SemanticSourceGeneration } from "../src/search-index.js";
import Database from "../src/sqlite.js";
import { appleNanoseconds, createFixture, foundationUnsentSummary, type Fixture } from "./fixture.js";

const cursorFor = ({ databaseId, logId, latestSeq, latestToken }: SemanticSourceGeneration) => ({
  databaseId, logId, seq: latestSeq, token: latestToken,
});

describe("semantic source snapshots", () => {
  let fixture: Fixture;
  let context: DatabaseContext;
  let index: MemorySearchIndex;
  let writer: Database;

  beforeEach(() => {
    fixture = createFixture();
    context = new DatabaseContext(fixture.databasePath, "copy");
    index = new MemorySearchIndex(context, new MessageTextDecoder(), new UnifiedContactResolver(false));
    writer = new Database(fixture.databasePath);
  });

  afterEach(() => {
    index.close();
    context.close();
    writer.close();
    fixture.cleanup();
  });

  it("pages decoded text and limits bucket reads to canonical membership and precise date bounds", async () => {
    writer.exec("INSERT INTO chat_message_join(chat_id, message_id) VALUES (2, 9), (3, 9)");
    const generation = await index.semanticGeneration();
    expect(generation).toMatchObject({ latestSeq: 0, maxMessageId: 20 });
    const first = await index.semanticRows(0, generation.maxMessageId, 2);
    const second = await index.semanticRows(first.nextMessageId!, generation.maxMessageId, 2);
    expect(first.generation).toEqual(generation);
    expect(second.generation).toEqual(generation);
    expect([...first.rows, ...second.rows].map((row) => row.messageId)).toEqual([1, 2, 3, 4]);

    const from = Date.parse("2026-03-09T04:00:00Z") / 1000;
    const bounds = { timezone: "UTC", from_unix_seconds: from, to_unix_seconds: from + 5 * 60 };
    const [decoded] = await index.semanticRowsForIds([7, 9, 11, 13]);
    expect(decoded).toMatchObject({
      messageId: 9, chatIds: [1, 3], text: "blob exact ✨\nsecond line", date: String(appleNanoseconds("2026-03-09T04:00:00Z")),
    });
    expect(await index.semanticRowsForIds([7, 11, 13])).toEqual([]);
    expect(await index.semanticBucketRows(1, bounds, 0, 1)).toEqual({ rows: [decoded], nextMessageId: null });
    expect(await index.semanticBucketRows(3, bounds, 0, 1)).toEqual({ rows: [decoded], nextMessageId: null });
    expect(await index.semanticBucketRows(4, bounds, 0, 1)).toEqual({ rows: [], nextMessageId: null });
  });

  it("advances on text, timestamp, membership and eligibility changes only", async () => {
    const newDate = appleNanoseconds("2026-03-10T08:15:00Z");
    writer.prepare("UPDATE message SET date_edited = ? WHERE ROWID = 2").run(newDate);
    const start = cursorFor(await index.semanticGeneration());
    writer.exec("UPDATE message SET is_read = 1 WHERE ROWID = 1; DELETE FROM message WHERE ROWID = 13");
    expect(await index.semanticChanges(start, 2)).toMatchObject({ seq: start.seq, token: start.token, changedMessageIds: [] });

    writer.prepare("UPDATE message SET text = 'replacement text' WHERE ROWID = 1").run();
    writer.prepare("UPDATE message SET message_summary_info = ? WHERE ROWID = 2").run(foundationUnsentSummary(1, [0]));
    writer.exec("DELETE FROM chat_message_join WHERE message_id = 3; DELETE FROM message WHERE ROWID = 3");
    writer.exec("UPDATE chat_message_join SET chat_id = 4 WHERE message_id = 10");
    writer.prepare("UPDATE message SET date = ? WHERE ROWID = 20").run(newDate);

    const first = await index.semanticChanges(start, 2);
    expect(first).toMatchObject({ seq: 2, changedMessageIds: [1, 2] });
    const second = await index.semanticChanges({ ...start, seq: first!.seq, token: first!.token }, 3);
    expect(second).toMatchObject({ seq: 5, changedMessageIds: [3, 10, 20] });
    expect(await index.semanticRowsForIds([1, 2, 3, 10, 20])).toEqual([
      expect.objectContaining({ messageId: 1, text: "replacement text" }),
      expect.objectContaining({ messageId: 10, chatIds: [4] }),
      expect.objectContaining({ messageId: 20, date: String(newDate) }),
    ]);
    expect(await index.semanticChanges({ ...start, seq: second!.seq + 1 }, 2)).toBeNull();
    expect(await index.semanticChanges({ ...start, logId: "rebuilt-generation" }, 2)).toBeNull();
  });

  it("bounds copied text while preserving full-content freshness", async () => {
    const prefix = "x".repeat(8 * 1024);
    const update = writer.prepare("UPDATE message SET text = ? WHERE ROWID = 1");
    update.run(`${prefix} old ending`);
    const start = cursorFor(await index.semanticGeneration());
    const [before] = await index.semanticRowsForIds([1]);
    expect(before.text).toBe(prefix);
    expect(before.textDigest).toBe(createHash("sha256").update(`${prefix} old ending`).digest("base64url"));

    update.run(`${prefix} new ending`);
    expect(await index.semanticChanges(start, 1)).toMatchObject({ changedMessageIds: [1] });
    const [after] = await index.semanticRowsForIds([1]);
    expect(after.text).toBe(before.text);
    expect(after.textDigest).not.toBe(before.textDigest);
  });
});
