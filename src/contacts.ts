import { readAddressBook } from "./addressbook.js";
import { ImessageMcpError } from "./errors.js";

export interface ContactCandidate {
  name: string | null;
  handles: string[];
  match: "exact_handle" | "exact_name" | "partial_name";
}

export type ContactResolution<Candidate extends ContactCandidate = ContactCandidate> =
  | { status: "unique"; contact: Candidate }
  | { status: "ambiguous"; candidates: Candidate[] }
  | { status: "not_found" }
  | { status: "unavailable"; reason: string };

export type SemanticContactCandidate = ContactCandidate & { exactNickname?: true };

export interface NativeContact {
  identifier: string;
  name: string;
  phones: string[];
  emails: string[];
  nicknames?: string[];
}

interface IndexedContact extends NativeContact {
  nameKey: string;
  nicknameKeys: Set<string>;
  handleKeys: Map<string, string>;
}

const MAX_CONTACTS = 50_000;
const MAX_CONTACT_CANDIDATES = 20;
const MAX_HANDLES_PER_RESULT = 64;
const MAX_HANDLES_PER_CONTACT = 256;
const MAX_NICKNAMES_PER_CONTACT = 64;
const MAX_CONTACT_VALUE_BYTES = 4096;
const MAX_CONTACT_SOURCE_BYTES = 8 * 1024 * 1024;

function validContactValue(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= MAX_CONTACT_VALUE_BYTES;
}

function validateContactSource(source: unknown): source is NativeContact[] {
  if (!Array.isArray(source) || source.length > MAX_CONTACTS) return false;
  let bytes = 0;
  for (const contact of source) {
    if (!contact || typeof contact !== "object" || Array.isArray(contact)) return false;
    const value = contact as Record<string, unknown>;
    if (!validContactValue(value.identifier) || !validContactValue(value.name)) return false;
    const nicknames = value.nicknames === undefined ? [] : value.nicknames;
    if (!Array.isArray(value.phones) || !Array.isArray(value.emails) ||
        value.phones.length + value.emails.length > MAX_HANDLES_PER_CONTACT ||
        !value.phones.every(validContactValue) || !value.emails.every(validContactValue) ||
        !Array.isArray(nicknames) || nicknames.length > MAX_NICKNAMES_PER_CONTACT || !nicknames.every(validContactValue)) return false;
    bytes += Buffer.byteLength(value.identifier, "utf8") + Buffer.byteLength(value.name, "utf8");
    for (const entry of [...value.phones, ...value.emails, ...nicknames] as string[]) bytes += Buffer.byteLength(entry, "utf8");
    if (bytes > MAX_CONTACT_SOURCE_BYTES) return false;
  }
  return true;
}

export function normalizeName(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
}

export function normalizeHandle(value: string): string {
  const cleaned = value.normalize("NFKC").trim();
  if (cleaned.includes("@")) return `email:${cleaned.toLocaleLowerCase("en-US")}`;
  const digits = cleaned.replace(/\D/gu, "");
  // A leading plus states the country code. Ten digits without one are read as a US number.
  const international = /^[\s(]*\+/u.test(cleaned);
  if ((digits.length === 10 && !international) || (digits.length === 11 && digits.startsWith("1"))) {
    return `phone:us:${digits.slice(-10)}`;
  }
  if (digits) return `phone:${digits}`;
  return `other:${cleaned.toLocaleLowerCase("en-US")}`;
}

export function looksLikeHandle(value: string): boolean {
  const cleaned = value.normalize("NFKC").trim();
  if (/^\S+@\S+$/u.test(cleaned)) return true;
  return /^[+\d\s().-]+$/u.test(cleaned) && (cleaned.match(/\d/gu)?.length ?? 0) >= 3;
}

function isClippedName(clippedName: string, fullName: string): boolean {
  const clipped = /^(\p{L}{4,5}) (.+)$/u.exec(clippedName);
  if (!clipped) return false;
  const [givenName] = fullName.split(" ", 1);
  return givenName.startsWith(clipped[1]) && /^\p{L}{2,}$/u.test(givenName.slice(clipped[1].length)) &&
    fullName.slice(givenName.length + 1) === clipped[2];
}

// Allow a clipped given name only when every card on the phone agrees with
// the same full name. This avoids folding two people together via a nickname.
function fullNameForSharedPhone(contacts: IndexedContact[]): IndexedContact | undefined {
  let fullest = contacts[0];
  for (const contact of contacts) {
    if (contact.nameKey.length > fullest.nameKey.length) fullest = contact;
  }
  let hasVariant = false;
  for (const contact of contacts) {
    if (contact.nameKey === fullest.nameKey) continue;
    if (!isClippedName(contact.nameKey, fullest.nameKey)) return undefined;
    hasVariant = true;
  }
  return hasVariant ? fullest : undefined;
}

// The same person often has several unlinked cards, one per synced account.
function mergeDuplicateCards<T extends { contact: IndexedContact }>(
  matches: T[],
  fullNameForPhone: (key: string) => IndexedContact | undefined,
): T[] {
  const merged: T[] = [];
  for (const entry of matches) {
    const same = merged.find(({ contact }) => [...entry.contact.handleKeys.keys()].some((key) => {
      if (!contact.handleKeys.has(key)) return false;
      if (contact.nameKey === entry.contact.nameKey) return true;
      const full = fullNameForPhone(key)?.nameKey;
      if (!full) return false;
      return [contact.nameKey, entry.contact.nameKey].every((name) => name === full || isClippedName(name, full));
    }));
    if (!same) {
      merged.push({ ...entry, contact: {
        ...entry.contact, handleKeys: new Map(entry.contact.handleKeys), nicknameKeys: new Set(entry.contact.nicknameKeys),
      } });
      continue;
    }
    if (entry.contact.nameKey.length > same.contact.nameKey.length) {
      same.contact.name = entry.contact.name;
      same.contact.nameKey = entry.contact.nameKey;
    }
    for (const [key, handle] of entry.contact.handleKeys) {
      if (!same.contact.handleKeys.has(key)) same.contact.handleKeys.set(key, handle);
    }
    for (const key of entry.contact.nicknameKeys) same.contact.nicknameKeys.add(key);
  }
  return merged;
}

export class UnifiedContactResolver {
  private loaded = false;
  private unavailable: string | null = null;
  private contacts: IndexedContact[] = [];
  private byHandle = new Map<string, IndexedContact[]>();
  private fullNamesByPhone = new Map<string, IndexedContact>();

  constructor(
    private readonly enabled: boolean,
    private readonly testContacts?: NativeContact[],
  ) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (this.testContacts) {
      this.index(this.testContacts);
      return;
    }
    if (!this.enabled || process.platform !== "darwin") {
      this.unavailable = "contacts_not_paired";
      return;
    }
    const result = readAddressBook();
    if (result.status !== "ok") {
      this.unavailable = result.reason;
      return;
    }
    this.index(result.contacts);
  }

  private index(source: NativeContact[]): void {
    if (!validateContactSource(source)) {
      this.unavailable = "contacts_budget_exceeded";
      return;
    }
    this.contacts = source.map((contact) => {
      const handleKeys = new Map<string, string>();
      for (const handle of [...contact.phones, ...contact.emails]) {
        const key = normalizeHandle(handle);
        if (!handleKeys.has(key)) handleKeys.set(key, handle);
      }
      return { ...contact, nameKey: normalizeName(contact.name), nicknameKeys: new Set(contact.nicknames?.map(normalizeName)), handleKeys };
    });
    this.contacts.sort((a, b) => a.nameKey.localeCompare(b.nameKey) || a.identifier.localeCompare(b.identifier));
    for (const contact of this.contacts) {
      for (const key of contact.handleKeys.keys()) {
        const candidates = this.byHandle.get(key) ?? [];
        candidates.push(contact);
        this.byHandle.set(key, candidates);
      }
    }
    for (const [key, contacts] of this.byHandle) {
      if (!key.startsWith("phone:") || contacts.length < 2) continue;
      const full = fullNameForSharedPhone(contacts);
      if (full) this.fullNamesByPhone.set(key, full);
    }
  }

  status(): { state: "available" | "unavailable"; count: number; reason?: string } {
    this.load();
    return this.unavailable
      ? { state: "unavailable", count: 0, reason: this.unavailable }
      : { state: "available", count: this.contacts.length };
  }

  nameForHandle(handle: string): string | null {
    this.load();
    const key = normalizeHandle(handle);
    const full = this.fullNamesByPhone.get(key);
    if (full) return full.name;
    const matches = this.byHandle.get(key) ?? [];
    // The same person often sits in several accounts without a link; name the
    // handle when every contact holding it agrees on the name.
    if (matches.length === 0 || !matches[0].name) return null;
    return matches.every((contact) => contact.nameKey === matches[0].nameKey) ? matches[0].name : null;
  }

  resolve(query: string): ContactResolution {
    return this.resolveCandidates(query, false);
  }

  resolveForSemanticQuery(query: string): ContactResolution<SemanticContactCandidate> {
    return this.resolveCandidates(query, true);
  }

  private resolveCandidates(query: string, includeNicknames: boolean): ContactResolution<SemanticContactCandidate> {
    this.load();
    if (this.unavailable) return { status: "unavailable", reason: this.unavailable };
    const cleaned = query.trim();
    if (!cleaned) return { status: "not_found" };
    const handleLike = looksLikeHandle(cleaned);
    const handleKey = handleLike ? normalizeHandle(cleaned) : undefined;
    let matches: Array<{ contact: IndexedContact; match: ContactCandidate["match"] }> = [];
    if (handleKey) {
      matches = (this.byHandle.get(handleKey) ?? [])
        .slice(0, MAX_CONTACT_CANDIDATES + 1)
        .map((contact) => ({ contact, match: "exact_handle" }));
    } else if (includeNicknames) {
      const key = normalizeName(cleaned);
      for (const contact of this.contacts) {
        const exactName = contact.nameKey === key;
        const givenName = contact.nameKey.split(" ", 1)[0];
        if (exactName || contact.nicknameKeys.has(key) || (!key.includes(" ") && givenName.startsWith(key))) {
          matches.push({ contact, match: exactName ? "exact_name" : "partial_name" });
          if (matches.length > MAX_CONTACT_CANDIDATES) break;
        }
      }
    } else {
      const key = normalizeName(cleaned);
      const exact: IndexedContact[] = [];
      for (const contact of this.contacts) {
        if (contact.nameKey === key) {
          exact.push(contact);
          if (exact.length > MAX_CONTACT_CANDIDATES) break;
        }
      }
      if (exact.length) {
        matches = exact.map((contact) => ({ contact, match: "exact_name" }));
      } else {
        if (key.length < 2) {
          throw new ImessageMcpError("QUERY_BUDGET_EXCEEDED", "partial contact queries require at least two characters", {
            retry: "provide a longer name or an exact handle",
          });
        }
        for (const contact of this.contacts) {
          if (contact.nameKey.includes(key)) {
            matches.push({ contact, match: "partial_name" });
            if (matches.length > MAX_CONTACT_CANDIDATES) break;
          }
        }
      }
    }
    if (matches.length > MAX_CONTACT_CANDIDATES) {
      throw new ImessageMcpError("QUERY_BUDGET_EXCEEDED", "contact query matched too many candidates", {
        match_count: matches.length,
        retry: "provide a more specific name or an exact handle",
      });
    }
    const nicknameKey = includeNicknames && !handleLike ? normalizeName(cleaned) : "";
    // The semantic name planner uses each card's given name as query evidence.
    const fullNameForPhone = (key: string) => (handleKey ? key === handleKey : !includeNicknames)
      ? this.fullNamesByPhone.get(key) : undefined;
    const candidates = mergeDuplicateCards(matches, fullNameForPhone).map(({ contact, match }): SemanticContactCandidate => {
      const handles = [...contact.handleKeys.values()].sort();
      if (handles.length > MAX_HANDLES_PER_RESULT) {
        throw new ImessageMcpError("QUERY_BUDGET_EXCEEDED", "a contact has too many handles to return safely", {
          match_count: handles.length,
          retry: "query one exact phone number or email address",
        });
      }
      return { name: contact.name, handles, match, ...(nicknameKey && contact.nicknameKeys.has(nicknameKey) ? { exactNickname: true } : {}) };
    });
    if (candidates.length === 0) return { status: "not_found" };
    if (candidates.length === 1) return { status: "unique", contact: candidates[0] };
    return { status: "ambiguous", candidates };
  }
}
