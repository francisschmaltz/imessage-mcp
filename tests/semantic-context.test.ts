import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UnifiedContactResolver } from "../src/contacts.js";
import { DatabaseContext } from "../src/database.js";
import { MessageTextDecoder } from "../src/decoder.js";
import { readSemanticContext, semanticSourceFingerprint } from "../src/semantic-context.js";
import Database from "../src/sqlite.js";
import { appleNanoseconds, createFixture, type Fixture } from "./fixture.js";

describe("semantic live evidence", () => {
  let fixture: Fixture;
  let context: DatabaseContext;
  let writer: Database;

  const primary = {
    messageId: 6, guid: "m6", timestamp: "2026-03-09T02:00:00.000Z",
    fingerprint: semanticSourceFingerprint("group hello"),
  };
  const followup = {
    messageId: 21, guid: "m21", timestamp: "2026-03-09T02:02:00.000Z",
    fingerprint: semanticSourceFingerprint("the spare was in the cupboard"),
  };

  beforeEach(() => {
    fixture = createFixture();
    writer = new Database(fixture.databasePath);
    for (const [id, text, timestamp, parent] of [
      [21, "the spare was in the cupboard", followup.timestamp, "m23"],
      [22, "new topic later", "2026-03-09T03:10:00Z", null],
      [23, "earlier context reached by reply", "2026-03-09T00:10:00Z", null],
    ] as const) {
      const date = appleNanoseconds(timestamp);
      writer.prepare("INSERT INTO message(ROWID,guid,text,handle_id,date,reply_to_guid,service) VALUES (?,?,?,1,?,?,'RCS')")
        .run(id, `m${id}`, text, date, parent);
      writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date) VALUES (4,?,?)").run(id, date);
    }
    writer.prepare("UPDATE message SET date = ? WHERE ROWID = 8").run(appleNanoseconds("2026-03-09T02:00:01Z"));
    writer.exec("UPDATE message SET reply_to_guid = 'm8' WHERE ROWID = 6");
    context = new DatabaseContext(fixture.databasePath);
  });

  afterEach(() => {
    context?.close();
    writer?.close();
    fixture?.cleanup();
  });

  const read = (sources = [primary, followup]) => readSemanticContext({
    context, contacts: new UnifiedContactResolver(false), decoder: new MessageTextDecoder(), chatId: 4, sources,
  });

  it("keeps chronological evidence separate and finds an attachment plus the same-chat reply parent", async () => {
    const result = await read();
    expect(result?.matched.map((event) => event.message_id)).toEqual([6, 21]);
    expect(result?.matched[0]).not.toHaveProperty("reply_to_message_id");
    expect(result?.matched[1]).toMatchObject({ reply_to_message_id: 23 });
    expect(result?.context.map((event) => event.message_id)).toEqual([23, 7]);
    expect(result?.context[1]).toMatchObject({ text_status: "absent", attachments: [{ attachment_id: 1 }] });
    expect(result?.warnings).toEqual([]);
  });

  it.each([false, true])("completes context at the edge of an evidence page (reversed sources: %s)", async (reversed) => {
    const burst = ["I found", "the", "missing", "part", "by", "the door"].map((text, index) => ({
      messageId: 31 + index, guid: `m${31 + index}`, timestamp: `2026-03-09T05:0${index + 1}:00.000Z`,
      text, fingerprint: semanticSourceFingerprint(text),
    }));
    const insert = writer.prepare("INSERT INTO message(ROWID,guid,text,handle_id,date,service) VALUES (?,?,?,1,?,'RCS')");
    const join = writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date) VALUES (?,?,?)");
    for (const [id, text, timestamp, chatId] of [
      [30, "Any luck?", "2026-03-09T05:00:00Z", 4],
      ...burst.map(({ messageId, text, timestamp }) => [messageId, text, timestamp, 4] as const),
      [37, null, "2026-03-09T05:07:00Z", 4],
      [38, "here", "2026-03-09T05:08:00Z", 4],
      [39, "new topic", "2026-03-09T05:39:00Z", 4],
      [40, "other chat", "2026-03-09T05:06:30Z", 5],
    ] as const) {
      const date = appleNanoseconds(timestamp);
      insert.run(id, `m${id}`, text, date);
      join.run(chatId, id, date);
    }
    writer.exec("INSERT INTO message_attachment_join(message_id,attachment_id) VALUES (37,1)");

    const result = await read(reversed ? [...burst].reverse() : burst);
    expect(result?.matched.map((event) => event.message_id)).toEqual([31, 32, 33, 34, 35, 36]);
    expect(result?.context.map((event) => event.message_id)).toEqual([30, 37, 38]);
    expect(result?.context[1]).toMatchObject({ text_status: "absent", attachments: [{ attachment_id: 1 }] });
  });

  it("checks the full live body and drops unsent evidence", async () => {
    const leadingText = "x".repeat(8_192);
    writer.prepare("UPDATE message SET text = ? WHERE ROWID = 6").run(`${leadingText} edited tail`);
    const indexed = { ...primary, fingerprint: semanticSourceFingerprint(`${leadingText} previous tail`) };
    const edited = await read([indexed, followup]);
    expect(edited?.matched.map((event) => event.message_id)).toEqual([21]);
    expect(edited?.warnings).toContainEqual(expect.objectContaining({ code: "STALE_SEMANTIC_EVIDENCE", skipped_count: 1 }));
    writer.prepare("UPDATE message SET date_retracted = date WHERE ROWID = 21").run();
    expect(await read([indexed, followup])).toBeNull();
  });

  it("drops replaced, moved, and deleted source identities", async () => {
    writer.exec("UPDATE message SET guid = 'replacement' WHERE ROWID = 6");
    expect((await read())?.matched.map((event) => event.message_id)).toEqual([21]);
    writer.exec("UPDATE chat_message_join SET chat_id = 5 WHERE message_id = 21");
    expect(await read()).toBeNull();
    writer.exec("DELETE FROM message WHERE ROWID = 6");
    expect(await read([primary])).toBeNull();
  });

  it("requires the indexed root to still identify the canonical conversation", async () => {
    writer.exec("INSERT INTO chat_lookup(identifier,domain,chat) VALUES ('linked-alice','RCS',4)");
    expect(await read()).toBeNull();
  });
});
