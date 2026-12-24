import { createHash } from "node:crypto";
import type { UnifiedContactResolver } from "./contacts.js";
import type { Warning } from "./contracts.js";
import type { DatabaseContext } from "./database.js";
import type { MessageTextDecoder } from "./decoder.js";
import { ImessageMcpError } from "./errors.js";
import { conversationChatIds } from "./repositories/conversations.js";
import { getConversationEvents, type TimelineEvent } from "./repositories/messages.js";

const NEIGHBORS_PER_SIDE = 5;
const MAX_ANCHOR_READS = 8;
export const MAX_EVIDENCE_MESSAGES = 8;
export const MAX_MESSAGES_PER_HIT = 15;
const MAX_NEIGHBOR_GAP_MS = 30 * 60_000;

export type MessageEvent = TimelineEvent & { message_id: number };
type ContextPage = { events: MessageEvent[]; center: number };

export function semanticSourceFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

function eventTime(event: MessageEvent): number {
  return event.timestamp ? Date.parse(event.timestamp) : NaN;
}

function chronologically(left: MessageEvent, right: MessageEvent): number {
  return eventTime(left) - eventTime(right) || left.message_id - right.message_id;
}

function visitNeighbors(pages: ContextPage[], anchor: number, visit?: (neighbor: MessageEvent) => void): boolean {
  const covered = new Set<number>();
  for (const { events, center } of pages) {
    const index = events.findIndex((event) => event.message_id === anchor);
    if (index < 0) continue;
    for (const step of [-1, 1]) {
      const rowsFromCenter = step < 0 ? center : events.length - center - 1;
      if (center >= 0 && rowsFromCenter < NEIGHBORS_PER_SIDE) covered.add(step);
      let previous = events[index];
      for (let offset = 1; offset <= NEIGHBORS_PER_SIDE; offset += 1) {
        const next = events[index + step * offset];
        if (!next) break;
        if (!(Math.abs(eventTime(next) - eventTime(previous)) <= MAX_NEIGHBOR_GAP_MS)) {
          covered.add(step);
          break;
        }
        visit?.(next);
        previous = next;
        if (offset === NEIGHBORS_PER_SIDE) covered.add(step);
      }
    }
  }
  return covered.size === 2;
}

export async function readSemanticContext(input: {
  context: DatabaseContext;
  contacts: UnifiedContactResolver;
  decoder: MessageTextDecoder;
  chatId: number;
  sources: Array<{ messageId: number; guid: string; timestamp: string; fingerprint: string }>;
  acceptsEvidence?: (event: MessageEvent) => boolean;
}): Promise<{ matched: MessageEvent[]; context: MessageEvent[]; warnings: Warning[] } | null> {
  const snapshot = input.context.request();
  try {
    let chatIds: number[];
    try {
      chatIds = conversationChatIds(snapshot, input.chatId);
    } catch (error) {
      if (error instanceof ImessageMcpError && error.reason === "INVALID_INPUT") return null;
      throw error;
    }
    if (chatIds[0] !== input.chatId) return null;

    const seen = new Map<number, { event: MessageEvent; guid: string | undefined }>();
    const checkedAnchors = new Set<number>();
    const warnings = new Map<string, Warning>();
    async function readAnchor(messageId: number, limit: number): Promise<MessageEvent[]> {
      if (checkedAnchors.size >= MAX_ANCHOR_READS || checkedAnchors.has(messageId)) return [];
      checkedAnchors.add(messageId);
      try {
        const page = await getConversationEvents({
          context: input.context, snapshot, includeSourceGuids: true, details: "replies",
          contacts: input.contacts, decoder: input.decoder, chatIds, bounds: { timezone: "UTC" },
          aroundMessage: messageId, limit, eventFilters: ["message"],
          allowPartial: true, privacy: "full", includeAttachmentPaths: false,
        });
        for (const warning of page.warnings) warnings.set(`${warning.code}:${warning.message}`, warning);
        const events = page.events.filter((event): event is MessageEvent => event.event_type === "message" && event.message_id !== undefined);
        for (const event of events) seen.set(event.message_id, { event, guid: page.sourceGuids?.get(event.message_id) });
        return events;
      } catch (error) {
        // The row may have disappeared or left this canonical conversation.
        if (error instanceof ImessageMcpError && error.reason === "INVALID_INPUT") return [];
        throw error;
      }
    }

    const pages: ContextPage[] = [];
    async function readNeighborhood(messageId: number): Promise<void> {
      const events = await readAnchor(messageId, 2 * NEIGHBORS_PER_SIDE + 1);
      const center = events.findIndex((event) => event.message_id === messageId);
      if (events.length) pages.push({ events, center });
    }
    for (const source of input.sources) {
      if (checkedAnchors.size === MAX_ANCHOR_READS) break;
      if (!seen.has(source.messageId)) await readNeighborhood(source.messageId);
    }
    const evidence = new Map<number, MessageEvent>();
    let stale = 0;
    let unchecked = 0;
    for (const source of input.sources) {
      const current = seen.get(source.messageId);
      const event = current?.event;
      if (event?.text !== undefined && (input.acceptsEvidence?.(event) ?? true) &&
          event.timestamp === source.timestamp && current?.guid === source.guid &&
          semanticSourceFingerprint(event.text) === source.fingerprint) {
        evidence.set(event.message_id, event);
      } else if (current || checkedAnchors.has(source.messageId)) {
        stale += 1;
      } else {
        unchecked += 1;
      }
    }
    if (!evidence.size) return null;
    if (stale) warnings.set("STALE_SEMANTIC_EVIDENCE", {
      code: "STALE_SEMANTIC_EVIDENCE", message: "Some indexed evidence changed before it could be verified against Messages.", skipped_count: stale,
    });

    const matched = [...evidence.values()].sort(chronologically).slice(0, MAX_EVIDENCE_MESSAGES);
    const omitted = unchecked + evidence.size - matched.length;
    if (omitted) warnings.set("SEMANTIC_EVIDENCE_LIMIT", {
      code: "SEMANTIC_EVIDENCE_LIMIT", message: "The hit exceeded the number of source messages that can be returned as evidence.", skipped_count: omitted,
    });

    const neighbors = new Map<number, MessageEvent>();
    const replies = new Set<number>();
    const includeNeighbor = (neighbor: MessageEvent) => {
      if (!evidence.has(neighbor.message_id)) neighbors.set(neighbor.message_id, neighbor);
    };
    async function includeReplyParents(events: MessageEvent[]): Promise<void> {
      for (const event of events) {
        const parent = event.reply_to_message_id;
        if (parent === undefined || evidence.has(parent)) continue;
        if (!seen.has(parent)) await readAnchor(parent, 1);
        const reply = seen.get(parent)?.event;
        if (reply) {
          replies.add(parent);
          neighbors.set(parent, reply);
        }
      }
    }
    for (const event of matched) visitNeighbors(pages, event.message_id, includeNeighbor);
    await includeReplyParents([...matched, ...neighbors.values()]);

    // A match can verify on someone else's page even when that page cuts off
    // its context. Give known reply parents priority under the same read cap.
    const knownNeighbors = new Set(neighbors.keys());
    const initialPageCount = pages.length;
    for (const event of [matched[matched.length - 1], ...matched.slice(0, -1)]) {
      if (checkedAnchors.size === MAX_ANCHOR_READS) break;
      if (checkedAnchors.has(event.message_id) || visitNeighbors(pages, event.message_id)) continue;
      try {
        await readNeighborhood(event.message_id);
      } catch (error) {
        if (!(error instanceof ImessageMcpError) || error.reason !== "QUERY_BUDGET_EXCEEDED") throw error;
        warnings.set("RESULT_TRIMMED", { code: "RESULT_TRIMMED", message: "Some surrounding messages exceeded the read budget." });
      }
    }
    if (pages.length > initialPageCount) {
      const extraPages = pages.slice(initialPageCount);
      for (const event of matched) visitNeighbors(extraPages, event.message_id, includeNeighbor);
      await includeReplyParents([...neighbors.values()].filter((event) => !knownNeighbors.has(event.message_id)));
    }
    const distance = (event: MessageEvent) => Math.min(...matched.map((match) => Math.abs(eventTime(event) - eventTime(match))));
    const context = [...neighbors.values()]
      .sort((a, b) => Number(replies.has(b.message_id)) - Number(replies.has(a.message_id)) ||
        Number(Boolean(b.attachments?.length)) - Number(Boolean(a.attachments?.length)) || distance(a) - distance(b) || chronologically(a, b))
      .slice(0, MAX_MESSAGES_PER_HIT - matched.length)
      .sort(chronologically);
    // Reply targets can resolve by GUID across the archive. Only expose a link
    // if the target was also read as a normal message in this conversation.
    const scoped = (event: MessageEvent): MessageEvent => {
      if (event.reply_to_message_id === undefined || seen.has(event.reply_to_message_id)) return event;
      const { reply_to_message_id: _outsideConversation, ...withoutReply } = event;
      return withoutReply;
    };
    return { matched: matched.map(scoped), context: context.map(scoped), warnings: [...warnings.values()] };
  } finally {
    snapshot.close();
  }
}
