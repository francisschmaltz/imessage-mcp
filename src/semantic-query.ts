import { normalizeHandle, normalizeName, type ContactResolution, type SemanticContactCandidate } from "./contacts.js";
import { ImessageMcpError } from "./errors.js";

type ContactResolver = (name: string) => ContactResolution<SemanticContactCandidate>;
type PersonRole = "sender" | "recipient" | "participant";

export interface SemanticQueryPlan {
  query: string;
  semanticQuery: string;
  keywordPhrases: string[];
  person?: { role: PersonRole; handles: string[]; explicit: boolean; match: "name" | "nickname"; alternateHandles?: string[] };
}

const MAX_KEYWORD_PHRASES = 4;
const MAX_GIVEN_NAME_CANDIDATES = 4;
const SOURCE_CLAUSE = /^(?:(?:please\s+)?(?:find|show(?:\s+me)?|search(?:\s+for)?|look\s+for)\s+)?(?:my\s+)?(?:messages?|texts?|chats?|conversations?)\s+(from|to|with)\s+/iu;
const QUESTION_START = /^(?:(?:what|when|where|why|how)\s+)?(?:did|does|has|had|is|was|will|would|could|can)\s+/iu;
const ROLE_BY_PREPOSITION = { from: "sender", to: "recipient", with: "participant" } as const;
const NON_PERSON = new Set((
  "a an and any everyone he her his i it last latest me my newest nobody of or our recently she some someone that " +
  "the their them there these they this those today tomorrow us we who yesterday you your"
).split(" "));
const FILLER = new Set((
  "a an about after again ago all also am and any are as at back be because been before being between but by can cause chat chats " +
  "conversation conversations could did do does ever find finally follow found from get gets getting give got had has have " +
  "having he her hers him his how i if in into is it its last latest me message messages mine month months most my " +
  "newest no of on or our out please read recently regarding remember said say says search see send sent she show " +
  "some something still take tell text texts than that the their them then there these they this those time to today together told " +
  "tomorrow too up us was we week weeks were what when where whether which who why will with would yesterday you your"
).split(" "));
const QUESTION_PREDICATE = new Set((
  "actually already answer ask bring buy call check confirm decide do drive even ever explain finally fix forget forgets get " +
  "go happen hear just know leave like make mention need never not order pay pick plan promise put really receive repair reply respond " +
  "say see send share show start still suggest take talk tell text think want write"
).split(" "));

interface PersonClause {
  name: string;
  topic: string;
  role: PersonRole;
  explicit: boolean;
}

function personClauses(query: string): PersonClause[] {
  const source = SOURCE_CLAUSE.exec(query);
  if (source) {
    const remainder = query.slice(source[0].length);
    const separator = /\s+(?:about|regarding|mentioning)\s+/iu.exec(remainder);
    const name = separator ? remainder.slice(0, separator.index) : remainder;
    const topic = separator ? remainder.slice(separator.index + separator[0].length) : "";
    return [{
      name: name.trim().replace(/[.!?,]+$/u, ""),
      topic,
      role: ROLE_BY_PREPOSITION[source[1].toLowerCase() as keyof typeof ROLE_BY_PREPOSITION],
      explicit: true,
    }];
  }

  const start = QUESTION_START.exec(query);
  if (!start) return [];
  const afterStart = query.slice(start[0].length);
  const words = Array.from(afterStart.matchAll(/\S+/gu)).slice(0, 5);
  const predicate = words.findIndex(([word], index) => index > 0 && QUESTION_PREDICATE.has(normalizeName(word)));
  const lastNameWord = predicate > 0 ? predicate : words.length - 1;
  // A known predicate gives an upper bound. Try shorter spans for verb phrases
  // whose first word was not recognized above.
  return words.slice(1, lastNameWord + 1).reverse().map(({ index }) => ({
    name: afterStart.slice(0, index).trim(),
    topic: afterStart.slice(index),
    role: "sender",
    explicit: false,
  }));
}

function usableName(name: string): boolean {
  const words = normalizeName(name).split(" ");
  return name.length <= 80 && words.length <= 4 && words.every((word) =>
    /^[\p{L}\p{M}]+(?:[’'-][\p{L}\p{M}]+)*$/u.test(word) &&
    [...word].length >= 2 && !/[’']s$/u.test(word) && !NON_PERSON.has(word));
}

function contactCandidates(name: string, resolve: ContactResolver): SemanticContactCandidate[] | "unavailable" {
  try {
    const resolution = resolve(name);
    if (resolution.status === "unique") return [resolution.contact];
    if (resolution.status === "ambiguous") return resolution.candidates;
    return resolution.status === "unavailable" ? "unavailable" : [];
  } catch (error) {
    if (error instanceof ImessageMcpError && error.reason === "QUERY_BUDGET_EXCEEDED") return "unavailable";
    throw error;
  }
}

type PersonMatch = Pick<NonNullable<SemanticQueryPlan["person"]>, "handles" | "match" | "alternateHandles">;

function firstName(candidate: SemanticContactCandidate): string {
  return normalizeName(candidate.name ?? "").split(" ", 1)[0];
}

function clippedNames(key: string, candidates: SemanticContactCandidate[], resolve: ContactResolver): SemanticContactCandidate[] | "unavailable" {
  const letters = [...key];
  const clipped = candidates.filter((candidate) => letters.length >= 4 && letters.length <= 5 &&
    firstName(candidate).startsWith(key) && [...firstName(candidate)].length >= letters.length + 2);
  for (const length of [5, 4]) {
    if (letters.length - length < 2) continue;
    const prefix = letters.slice(0, length).join("");
    const shorter = contactCandidates(prefix, resolve);
    if (shorter === "unavailable") return shorter;
    clipped.push(...shorter.filter((candidate) => firstName(candidate) === prefix));
  }
  return clipped;
}

function resolvePerson(clause: PersonClause, resolve: ContactResolver): PersonMatch | "ambiguous" | "unavailable" | undefined {
  const key = normalizeName(clause.name);
  const candidates = contactCandidates(clause.name, resolve);
  if (candidates === "unavailable") return candidates;
  const hasMatchingName = (candidate: SemanticContactCandidate) => normalizeName(candidate.name ?? "") === key || firstName(candidate) === key;
  const exact = candidates.filter((candidate) => hasMatchingName(candidate) || candidate.exactNickname);
  if (exact.length > 1) {
    if (clause.explicit || key.includes(" ") || exact.length > MAX_GIVEN_NAME_CANDIDATES ||
        !exact.every((candidate) => firstName(candidate) === key)) return "ambiguous";
    // A first-name question can use topical evidence to find the relevant
    // contact. Keep all plausible senders in scope without asserting identity.
    const handles = new Map(exact.flatMap((candidate) => candidate.handles.map((handle) => [normalizeHandle(handle), handle] as const)));
    return handles.size ? { handles: [...handles.values()], match: "name" } : "unavailable";
  }
  const direct = exact[0];
  if (direct && !direct.handles.length) return "unavailable";
  const primary: PersonMatch | undefined = direct
    ? { handles: direct.handles, match: hasMatchingName(direct) ? "name" : "nickname" }
    : undefined;
  if (key.includes(" ") || (primary && (clause.explicit || direct.exactNickname))) return primary;

  const clipped = clippedNames(key, candidates, resolve);
  if (clipped === "unavailable") return primary ?? clipped;
  if (clipped.length > 1) return primary ?? "ambiguous";
  const alternative = clipped[0]?.handles;
  if (!alternative?.length) return primary;
  if (!primary) return { handles: alternative, match: "nickname" };

  // A clipped name can guide a second look when an inferred direct name has no evidence.
  const handles = new Set(primary.handles.map(normalizeHandle));
  return alternative.some((handle) => handles.has(normalizeHandle(handle)))
    ? primary
    : { ...primary, alternateHandles: alternative };
}

function keywordPhrases(query: string): string[] {
  const quoted = [...query.matchAll(/"([^"\n]+)"|“([^”\n]+)”/gu)].map((match) => normalizeName(match[1] ?? match[2]));
  const groups: string[][] = [[]];
  for (const [word] of normalizeName(query).matchAll(/[\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}’' -]+/gu)) {
    if (word.length < 2 || !/^[\p{L}\p{N}]/u.test(word) || FILLER.has(word)) {
      if (groups.at(-1)!.length) groups.push([]);
    } else {
      groups.at(-1)!.push(word);
    }
  }
  const ranked = groups.filter((group) => group.length).sort((a, b) => Math.min(b.length, 4) - Math.min(a.length, 4))
    .flatMap((phrase) => {
      if (phrase.length <= 2) return [phrase.join(" ")];
      return [phrase.slice(-4).join(" "), phrase.slice(-2).join(" "), phrase.slice(0, 2).join(" ")];
    });
  return [...new Set([...quoted, ...ranked])].filter((phrase) => phrase.length <= 80 && /[\p{L}\p{N}]/u.test(phrase)).slice(0, MAX_KEYWORD_PHRASES);
}

export function planSemanticQuery(query: string, resolveContact?: ContactResolver): SemanticQueryPlan {
  if (resolveContact) {
    for (const clause of personClauses(query.trim())) {
      if (!usableName(clause.name)) continue;
      const resolved = resolvePerson(clause, resolveContact);
      if (typeof resolved === "string") break;
      if (!resolved) continue;
      const topic = clause.topic.trim();
      return {
        query,
        semanticQuery: topic || query,
        keywordPhrases: keywordPhrases(topic),
        person: { ...resolved, role: clause.role, explicit: clause.explicit },
      };
    }
  }
  return { query, semanticQuery: query, keywordPhrases: keywordPhrases(query) };
}
