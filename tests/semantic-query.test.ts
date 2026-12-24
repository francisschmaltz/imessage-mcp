import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { readAddressBook } from "../src/addressbook.js";
import { UnifiedContactResolver } from "../src/contacts.js";
import { ImessageMcpError } from "../src/errors.js";
import { planSemanticQuery } from "../src/semantic-query.js";

function contacts(...names: string[]) {
  const resolver = new UnifiedContactResolver(false, names.map((name, index) => ({
    identifier: String(index),
    name,
    phones: [],
    emails: [`fixture-${index}@example.test`],
  })));
  return vi.fn((name: string) => resolver.resolveForSemanticQuery(name));
}

describe("semantic query planning", () => {
  it("resolves a unique clipped given name and keeps the topic in both retrieval inputs", () => {
    const query = "Did alexandra ever repair the umbrella stand?";
    const plan = planSemanticQuery(query, contacts("Alex Vale", "Taylor Gray"));

    expect(plan).toMatchObject({
      query,
      semanticQuery: "ever repair the umbrella stand?",
      person: { role: "sender", handles: ["fixture-0@example.test"], explicit: false, match: "nickname" },
    });
    expect(plan.keywordPhrases[0]).toBe("umbrella stand");
    expect(plan.keywordPhrases).not.toContain("alexandra");
  });

  it("prefers a direct given-name match and rejects a nickname with multiple possible contacts", () => {
    const query = "Did Alexandra repair the umbrella stand?";
    expect(planSemanticQuery(query, contacts("Alexandra Vale", "Alex Reyes")).person?.match).toBe("name");
    expect(planSemanticQuery(query, contacts("Alexa Merritt", "Alex Reyes"))).toMatchObject({ query, semanticQuery: query });
    expect(planSemanticQuery(query, contacts("Alexa Merritt", "Alex Reyes")).person).toBeUndefined();
  });

  it("uses topic evidence across exact given-name matches for questions only", () => {
    const resolve = contacts("Alexandra Vale", "Alexandra Reyes", "Morgan Alexandra");
    const plan = planSemanticQuery("Did Alexandra repair the umbrella stand?", resolve);
    expect(plan).toMatchObject({
      semanticQuery: "repair the umbrella stand?",
      person: { role: "sender", handles: ["fixture-1@example.test", "fixture-0@example.test"], explicit: false, match: "name" },
    });
    expect(planSemanticQuery("Find messages from Alexandra about the umbrella stand.", resolve).person).toBeUndefined();
  });

  it("preserves saved nicknames across linked cards and prefers them over a clipped name", () => {
    const directory = mkdtempSync(join(tmpdir(), "imessage-addressbook-fixture-"));
    const file = join(directory, "fixture.db");
    try {
      const writer = new DatabaseSync(file);
      try {
        writer.exec(`
          CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER, Z_NAME TEXT);
          CREATE TABLE ZABCDRECORD (
            Z_PK INTEGER, Z_ENT INTEGER, ZUNIQUEID TEXT, ZLINKID TEXT, ZTITLE TEXT,
            ZFIRSTNAME TEXT, ZMIDDLENAME TEXT, ZLASTNAME TEXT, ZSUFFIX TEXT, ZORGANIZATION TEXT, ZNICKNAME TEXT
          );
          CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER TEXT);
          CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESS TEXT);
          INSERT INTO Z_PRIMARYKEY VALUES (1, 'ABCDContact');
          INSERT INTO ZABCDRECORD (Z_PK, Z_ENT, ZUNIQUEID, ZLINKID, ZFIRSTNAME, ZLASTNAME, ZNICKNAME) VALUES
            (1, 1, 'first-card', 'linked', 'Riley', 'Vale', 'Mikaela'),
            (2, 1, 'second-card', 'linked', 'Riley', 'Vale', 'Lang'),
            (3, 1, 'decoy-card', NULL, 'Mika', 'Stone', NULL);
          INSERT INTO ZABCDEMAILADDRESS VALUES (1, 'first@example.test'), (2, 'second@example.test'), (3, 'decoy@example.test');
        `);
      } finally {
        writer.close();
      }
      const loaded = readAddressBook([file]);
      if (loaded.status !== "ok") throw new Error(loaded.reason);
      const resolver = new UnifiedContactResolver(false, loaded.contacts);
      for (const nickname of ["MIKAELA", "Lang"]) {
        const plan = planSemanticQuery(`Did ${nickname} repair the umbrella stand?`, (name) => resolver.resolveForSemanticQuery(name));
        expect(plan.person).toEqual({
          handles: ["first@example.test", "second@example.test"], role: "sender", explicit: false, match: "nickname",
        });
        expect(resolver.resolve(nickname)).toEqual({ status: "not_found" });
      }
      expect(resolver.nameForHandle("second@example.test")).toBe("Riley Vale");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("leaves a saved nickname unscoped when two people share it or it is someone else's given name", () => {
    const query = "Did River repair the umbrella stand?";
    const contact = { identifier: "alias", name: "Riley Vale", emails: ["riley@example.test"], phones: [], nicknames: ["River"] };
    for (const other of [{ name: "Morgan Vale", nicknames: ["River"] }, { name: "River Vale" }]) {
      const resolver = new UnifiedContactResolver(false, [contact, {
        identifier: "other", emails: ["other@example.test"], phones: [], ...other,
      }]);
      const plan = planSemanticQuery(query, (name) => resolver.resolveForSemanticQuery(name));
      expect(plan.person).toBeUndefined();
      expect(plan.semanticQuery).toBe(query);
    }
  });

  it("keeps a direct name primary and offers a unique clipped alternative only for an inferred subject", () => {
    const resolve = contacts("Alex", "Alexandra Vale");
    const query = "Did Alex repair the umbrella stand?";
    expect(planSemanticQuery(query, resolve).person).toEqual({
      role: "sender", handles: ["fixture-0@example.test"], alternateHandles: ["fixture-1@example.test"], explicit: false, match: "name",
    });
    expect(planSemanticQuery("Find messages from Alex about the umbrella stand.", resolve).person).toEqual({
      role: "sender", handles: ["fixture-0@example.test"], explicit: true, match: "name",
    });
    expect(planSemanticQuery(query, contacts("Alex", "Alexandra Vale", "Alexander Brooks")).person).toEqual({
      role: "sender", handles: ["fixture-0@example.test"], explicit: false, match: "name",
    });
  });

  it("retries shorter name spans when a verb phrase extends past the subject", () => {
    const query = "Did Alexandra manage to make it stop wobbling?";
    expect(planSemanticQuery(query, contacts("Alex Vale"))).toMatchObject({
      query,
      semanticQuery: "manage to make it stop wobbling?",
      person: { handles: ["fixture-0@example.test"], match: "nickname" },
    });
    expect(planSemanticQuery("Did Alex Vale tackle the adapter?", contacts("Alex Vale", "Alex Lee"))).toMatchObject({
      semanticQuery: "tackle the adapter?",
      person: { handles: ["fixture-0@example.test"], match: "name" },
    });
  });

  it("stops a shorter-name retry when the full name is ambiguous", () => {
    const query = "Did Jordan Blake manage to make it stop wobbling?";
    const resolve = contacts("Jordan Blake", "Jordan Blake", "Jordan");
    const plan = planSemanticQuery(query, resolve);

    expect(plan.semanticQuery).toBe(query);
    expect(plan.person).toBeUndefined();
    expect(resolve).toHaveBeenCalledWith("Jordan Blake");
    expect(resolve).not.toHaveBeenCalledWith("Jordan");
  });

  it.each([
    ["from", "sender"],
    ["to", "recipient"],
    ["with", "participant"],
  ] as const)("grounds an explicit %s clause without removing later topic words", (preposition, role) => {
    const plan = planSemanticQuery(`Find messages ${preposition} Alex Vale about a story about rain.`, contacts("Alex Vale"));
    expect(plan).toMatchObject({ semanticQuery: "a story about rain.", person: { role, explicit: true, match: "name" } });
  });

  it("keeps mentions and pronouns as text and preserves explicit quotes", () => {
    const resolve = contacts("Alex Vale");
    const query = 'Did they mention Alex in the "rail pass" discussion?';
    const plan = planSemanticQuery(query, resolve);

    expect(plan).toMatchObject({ query, semanticQuery: query });
    expect(plan.person).toBeUndefined();
    expect(plan.keywordPhrases[0]).toBe("rail pass");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("leaves missing or over-budget contacts in the natural-language query", () => {
    const query = "Did Robin find a trail camera a few months ago?";
    const budget = () => { throw new ImessageMcpError("QUERY_BUDGET_EXCEEDED", "synthetic contact lookup budget"); };
    for (const resolve of [contacts("Harley Vale"), budget]) {
      const plan = planSemanticQuery(query, resolve);
      expect(plan).toMatchObject({ query, semanticQuery: query, keywordPhrases: expect.arrayContaining(["trail camera"]) });
      expect(plan.person).toBeUndefined();
    }
  });

  it("keeps semantic-only paraphrases intact when contact resolution is disabled", () => {
    const query = "How did they stay dry in the downpour?";
    expect(planSemanticQuery(query)).toMatchObject({ query, semanticQuery: query });
  });

  it("keeps a shorter phrase when the question adds wording absent from messages", () => {
    const query = "Did Robin finally replace her cracked trail camera because it wouldn't start?";
    const plan = planSemanticQuery(query, contacts("Robin Arroyo"));

    expect(plan.person?.handles).toEqual(["fixture-0@example.test"]);
    expect(plan.keywordPhrases).toEqual(expect.arrayContaining(["cracked trail camera", "trail camera"]));
    expect(plan.keywordPhrases.length).toBeLessThanOrEqual(4);
  });
});
