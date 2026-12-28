import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { RuntimeConfig } from "./config.js";
import { API_VERSION, type PrivacyMode, type ServiceFamily, type Warning } from "./contracts.js";
import { looksLikeHandle, normalizeHandle, UnifiedContactResolver, type ContactResolution } from "./contacts.js";
import { DatabaseContext, watermarkToken, type DatabaseRequest } from "./database.js";
import { MessageTextDecoder } from "./decoder.js";
import { ImessageMcpError } from "./errors.js";
import { effectivePrivacy } from "./privacy.js";
import { errorResult, successResult } from "./result.js";
import { analyze, type AnalyticsScope, type Metric } from "./repositories/analytics.js";
import {
  ConversationCatalog,
  canonicalChatMap,
  type ConversationLabel,
  labelConversations,
  listConversations,
  conversationChatIds,
  type ConversationFilters,
} from "./repositories/conversations.js";
import { getConversationEvents, listUnreadMessages, type TimelineEvent, type TimelineEventType } from "./repositories/messages.js";
import { serviceFamilyCase } from "./schema-sql.js";
import { MemorySearchIndex, type SemanticSearchScope } from "./search-index.js";
import { checkForUpdate } from "./update-check.js";
import { decodeCursor, encodeCursor, MAX_SYNC_CURSOR_LENGTH, positiveId } from "./references.js";
import { assertCursorLog, materializeChanges } from "./changes.js";
import { cacheDirectory } from "./cache.js";
import { compileDateBounds, defaultTimezone } from "./time.js";
import { conversationMembershipSummary, type ConversationMembershipSummary } from "./repositories/conversation-topology.js";
import { rankHybridHits, SemanticIndex, type SemanticHit } from "./semantic-index.js";
import { WorkerEmbedder } from "./semantic-embedding.js";
import { MAX_EVIDENCE_MESSAGES, MAX_MESSAGES_PER_HIT, readSemanticContext, type MessageEvent } from "./semantic-context.js";
import { planSemanticQuery } from "./semantic-query.js";

const dirnameHere = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(join(dirnameHere, "../package.json"), "utf8")) as { version: string };

type ToolParams = Record<string, unknown>;
type QueryLane = <T>(operation: () => T | Promise<T>) => Promise<T>;

function optionalString(params: ToolParams, key: string): string | undefined {
  return typeof params[key] === "string" ? params[key] : undefined;
}

function requestedPrivacy(config: RuntimeConfig, params: ToolParams): PrivacyMode {
  return effectivePrivacy(config.privacy_ceiling, optionalString(params, "privacy_mode") as PrivacyMode | undefined);
}

function dateInput(params: ToolParams): { date_from?: string; date_to?: string; timezone?: string } {
  return {
    date_from: optionalString(params, "date_from"),
    date_to: optionalString(params, "date_to"),
    timezone: optionalString(params, "timezone"),
  };
}

const LATEST_TEXT_CHARS = 280;

function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  const chars = [...text.slice(0, max * 2)];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

function semanticMessage(event: TimelineEvent) {
  return {
    event_type: "message" as const,
    message_id: event.message_id!,
    timestamp: event.timestamp,
    direction: event.direction,
    service_family: event.service_family,
    sender: event.sender,
    text: event.text === undefined ? undefined : clipText(event.text, 550),
    text_status: event.text_status,
    ...(event.receipt?.state === "failed" ? { send_failed: true } : {}),
    attachments: event.attachments?.slice(0, 8).map((attachment) => ({
      attachment_id: attachment.attachment_id,
      filename: attachment.filename === null ? null : clipText(attachment.filename, 120),
      mime_type: attachment.mime_type,
      bytes: attachment.bytes,
    })),
    reply_to_message_id: event.reply_to_message_id,
    row_status: event.row_status,
  };
}

function byMessageTime(a: TimelineEvent, b: TimelineEvent): number {
  return Date.parse(a.timestamp ?? "") - Date.parse(b.timestamp ?? "") || (a.message_id ?? 0) - (b.message_id ?? 0);
}

const PAGED_TOOLS = new Set(["list_conversations", "get_conversation", "list_unread_messages", "search_messages", "sync_messages"]);
// Claude Code moves a result over about 50 KB to a file, so stay well under it.
const RESULT_BUDGET_BYTES = 40_000;
// A named sender establishes whose messages to search. It does not make every
// weak text similarity from that sender evidence for the question.
const MIN_PERSON_TOPIC_SIMILARITY = 0.2;
const FOLLOW_UP_RADIUS_SECONDS = 86_400;

function resultBytes(result: CallToolResult): number {
  return result.content.reduce((total, block) => total + (block.type === "text" ? Buffer.byteLength(block.text, "utf8") : 0), 0);
}

function sizeInMegabytes(bytes: number): number {
  return Math.round(bytes / 100_000) / 10;
}

// Adds a warning to an already-built result, keeping the JSON text block, which
// clients that read only content rely on, identical to structuredContent.
function withWarning(result: CallToolResult, warning: { code: string; message: string }): CallToolResult {
  const structured = result.structuredContent as { warnings?: unknown[] } | undefined;
  if (!structured) return result;
  const updated = { ...structured, warnings: [...(structured.warnings ?? []), warning] };
  const [first, ...rest] = result.content;
  const json = first?.type === "text" ? [{ type: "text" as const, text: JSON.stringify(updated) }] : first ? [first] : [];
  return { ...result, structuredContent: updated, content: [...json, ...rest] };
}

export class LocalToolRuntime {
  // Masks redacted handles consistently within this process and nowhere else.
  readonly maskingKey = randomBytes(32);
  readonly database: DatabaseContext;
  readonly contacts: UnifiedContactResolver;
  readonly decoder: MessageTextDecoder;
  readonly search: MemorySearchIndex;
  readonly semantic: SemanticIndex | undefined;
  readonly conversationCatalog: ConversationCatalog;
  private membershipSummaryCache: { watermark: string; summary: ConversationMembershipSummary } | null = null;
  private detectedServicesCache: { watermark: string; values: ServiceFamily[] } | null = null;

  constructor(
    readonly config: RuntimeConfig,
    onSearchBuild?: () => void,
  ) {
    this.database = new DatabaseContext(config.database_path, config.source_mode);
    this.contacts = new UnifiedContactResolver(config.contacts_mode === "live");
    this.decoder = new MessageTextDecoder();
    this.conversationCatalog = new ConversationCatalog(this.database);
    // The live archive gets an encrypted on-disk checkpoint; copies stay in memory.
    const cache = config.source_mode === "live" && process.env.IMESSAGE_CACHE !== "0" ? cacheDirectory() : undefined;
    this.search = new MemorySearchIndex(this.database, this.decoder, this.contacts, onSearchBuild, cache);
    if (config.privacy_ceiling === "full") {
      const modelCache = process.env.IMESSAGE_MODEL_CACHE || join(cacheDirectory(), "models");
      this.semantic = new SemanticIndex(this.search, new WorkerEmbedder(modelCache), this.database, cache);
    }
  }

  // Builds the in-memory search index ahead of the first search. Searches default
  // to a complete index, so warm that first; a complete build rejects early (from
  // its size estimate) when the archive has bodies it cannot index, and then the
  // partial index a caller would retry with is the useful one to have ready.
  async warmSearch(): Promise<void> {
    this.semantic?.start();
    try {
      await this.search.ensure(false);
    } catch {
      await this.search.ensure(true);
    }
  }

  close(): void {
    this.semantic?.close();
    this.search.close();
    this.database.close();
  }

  async prepare(): Promise<void> {
    const request = this.database.request();
    try {
      this.detectedServices(request);
    } finally {
      request.close();
    }
  }

  private detectedServices(request: DatabaseRequest): ServiceFamily[] {
    const currentWatermark = watermarkToken(request.asOf);
    if (this.detectedServicesCache?.watermark === currentWatermark) {
      return [...this.detectedServicesCache.values];
    }
    const messageColumns = request.capabilities.tables.message ?? [];
    const chatColumns = request.capabilities.tables.chat ?? [];
    const sources: string[] = [];
    if (messageColumns.includes("service")) {
      sources.push(`SELECT ${serviceFamilyCase("service")} AS family FROM message WHERE service IS NOT NULL`);
    }
    if (chatColumns.includes("service_name")) {
      sources.push(`SELECT ${serviceFamilyCase("service_name")} AS family FROM chat WHERE service_name IS NOT NULL`);
    }
    const values = sources.length
      ? (request.db.prepare(
          `SELECT family FROM (${sources.join(" UNION ALL ")}) GROUP BY family ORDER BY family LIMIT 4`,
        ).all() as Array<{ family: ServiceFamily }>).map((row) => row.family)
      : [];
    this.detectedServicesCache = { watermark: currentWatermark, values };
    return [...values];
  }

  // A paged result larger than the budget is fetched again with a smaller
  // limit, so it fits in any client's tool-result window and the cursor still
  // continues where it stopped. Claude Code, for one, moves a larger result to
  // a file the model then has to dig through.
  async call(tool: string, params: ToolParams, queryLane?: QueryLane): Promise<CallToolResult> {
    let result = await this.dispatch(tool, params, queryLane);
    if (!PAGED_TOOLS.has(tool) || result.isError) return result;
    const requested = Number(params.limit ?? 50);
    let limit = requested;
    for (let attempt = 0; attempt < 4 && limit > 1; attempt += 1) {
      const size = resultBytes(result);
      if (size <= RESULT_BUDGET_BYTES) break;
      limit = Math.max(1, Math.min(limit - 1, Math.floor((limit * RESULT_BUDGET_BYTES * 0.9) / size)));
      const smaller = await this.dispatch(tool, { ...params, limit });
      if (smaller.isError) break;
      result = smaller;
    }
    // A read around a message has no cursor, so point to the next anchor instead.
    const next = params.around_message_id === undefined
      ? "pass the cursor for more"
      : "for more, repeat with around_message_id set to the first or last returned message_id";
    return limit < requested ? withWarning(result, {
      code: "RESULT_TRIMMED",
      message: `returned ${limit} of the requested ${requested} to stay under ${RESULT_BUDGET_BYTES} bytes; ${next}`,
    }) : result;
  }

  private async dispatch(tool: string, params: ToolParams, queryLane?: QueryLane): Promise<CallToolResult> {
    let privacy = this.config.privacy_ceiling;
    try {
      privacy = requestedPrivacy(this.config, params);
      if (tool === "server_status") return await this.serverStatus(privacy);
      if (tool === "resolve_contact") return this.resolveContact(params, privacy);
      if (tool === "list_conversations") return await this.listConversations(params, privacy);
      if (tool === "get_conversation") return await this.getConversation(params, privacy);
      if (tool === "list_unread_messages") return await this.listUnreadMessages(params, privacy);
      if (tool === "search_messages") return await this.searchMessages(params, privacy);
      if (tool === "search_messages_semantic") return await this.searchMessagesSemantic(params, privacy, queryLane);
      if (tool === "analyze_communication") return this.analyzeCommunication(params, privacy);
      if (tool === "sync_messages") return await this.syncMessages(params, privacy);
      throw new ImessageMcpError("INVALID_INPUT", "unknown tool");
    } catch (error) {
      return errorResult(tool, error, privacy, this.maskingKey);
    }
  }

  private databaseHandleResolution(query: string): ContactResolution {
    const request = this.database.request();
    try {
      const normalized = normalizeHandle(query);
      const count = Number((request.db.prepare("SELECT COUNT(*) AS count FROM handle").get() as { count: number }).count);
      if (count > 50_000) {
        throw new ImessageMcpError("QUERY_BUDGET_EXCEEDED", "database contains too many handles for bounded resolution", {
          match_count: count,
          retry: "use live unified Contacts or query through conversation references",
        });
      }
      request.db.function("mcp_normalize_handle", { deterministic: true }, normalizeHandle);
      const rows = request.db
        .prepare("SELECT DISTINCT id FROM handle WHERE mcp_normalize_handle(id) = @normalized LIMIT 21")
        .all({ normalized }) as Array<{ id: string }>;
      if (rows.length > 20) {
        throw new ImessageMcpError("QUERY_BUDGET_EXCEEDED", "exact handle matched too many database rows", {
          match_count: rows.length,
          retry: "provide the complete phone number or email address",
        });
      }
      const handles = [...new Set(rows.map((row) => row.id))].sort();
      return handles.length
        ? { status: "unique", contact: { name: null, handles, match: "exact_handle" } }
        : { status: "not_found" };
    } finally {
      request.close();
    }
  }

  private resolveContactQuery(query: string): ContactResolution {
    const cleaned = query.trim();
    if (!cleaned) throw new ImessageMcpError("INVALID_INPUT", "contact query must not be empty");
    const resolution = this.contacts.resolve(cleaned);
    const handleLike = looksLikeHandle(cleaned);
    if ((resolution.status === "unavailable" || resolution.status === "not_found") && handleLike) {
      return this.databaseHandleResolution(cleaned);
    }
    return resolution;
  }

  // An address selects a scope, not a person. Contacts may contain conflicting
  // labels or other addresses; neither should change an exact-address read.
  private resolveContactScope(query: string): ContactResolution {
    const cleaned = query.trim();
    return looksLikeHandle(cleaned)
      ? { status: "unique", contact: { name: null, handles: [cleaned], match: "exact_handle" } }
      : this.resolveContactQuery(cleaned);
  }

  private resolveContactHandles(query: string): { handles: string[]; resolution: Record<string, unknown> } {
    const resolution = this.resolveContactScope(query);
    if (resolution.status === "unique") return { handles: resolution.contact.handles, resolution };
    if (resolution.status === "ambiguous") {
      throw new ImessageMcpError("AMBIGUOUS_CONTACT", "contact matched more than one person; call resolve_contact with the same query to see them, then pass one of their handles as contact", {
        candidates: resolution.candidates,
      });
    }
    if (resolution.status === "unavailable") {
      throw new ImessageMcpError(
        "UNSUPPORTED_SCHEMA",
        "unified Contacts are unavailable for name resolution; use an exact phone number or email address",
        { capability: "contacts", state: "unavailable", retry: "use an exact phone number or email address" },
      );
    }
    return { handles: [], resolution };
  }

  private conversationFilters(params: ToolParams): ConversationFilters {
    const contact = optionalString(params, "contact");
    const resolved = contact ? this.resolveContactHandles(contact) : undefined;
    if (contact && resolved?.handles.length === 0) {
      return {
        handles: ["__no_such_handle__"],
        service: params.service_family as ServiceFamily | undefined,
        kind: params.kind as "direct" | "group" | undefined,
        replied: params.replied as boolean | undefined,
        bounds: compileDateBounds(dateInput(params)),
        order: params.order as "recent" | "most_messages" | undefined,
      };
    }
    return {
      ...(resolved ? { handles: resolved.handles } : {}),
      service: params.service_family as ServiceFamily | undefined,
      kind: params.kind as "direct" | "group" | undefined,
      replied: params.replied as boolean | undefined,
      order: params.order as "recent" | "most_messages" | undefined,
      bounds: compileDateBounds(dateInput(params)),
    };
  }

  private resolveConversation(params: { chat_id?: unknown; query?: unknown }): number[] {
    const queryValue = typeof params.query === "string" ? params.query : undefined;
    if (params.chat_id !== undefined && queryValue) {
      throw new ImessageMcpError("INVALID_INPUT", "provide chat_id or query, not both");
    }
    if (params.chat_id !== undefined) {
      const request = this.database.request();
      try {
        return conversationChatIds(request, params.chat_id);
      } finally {
        request.close();
      }
    }
    const query = queryValue?.trim();
    if (!query) throw new ImessageMcpError("INVALID_INPUT", "chat_id or a nonempty query is required");
    const contactResolution = this.resolveContactScope(query);
    if (contactResolution.status === "ambiguous") {
      throw new ImessageMcpError("AMBIGUOUS_CONTACT", "query matched more than one person; call resolve_contact with the same query to see them, then pass one of their handles as query, or a chat_id from list_conversations", {
        candidates: contactResolution.candidates,
      });
    }
    if (contactResolution.status === "unique") {
      // "My texts with Kapil" means the one-to-one chat; group chats he is in
      // are only a fallback when there is no single DM.
      const find = (kind?: "direct") => listConversations({
        context: this.database,
        contacts: this.contacts,
        filters: { handles: contactResolution.contact.handles, kind, bounds: compileDateBounds({}) },
        limit: 2,
        privacy: "full",
        catalog: this.conversationCatalog,
      }).conversations;
      const direct = find("direct");
      const found = direct.length === 1 ? direct : find();
      if (found.length === 1) {
        const request = this.database.request();
        try {
          return conversationChatIds(request, found[0].chat_id);
        } finally {
          request.close();
        }
      }
      if (found.length > 1) {
        throw new ImessageMcpError("AMBIGUOUS_CONTACT", "query matches multiple conversations; call list_conversations with the same contact, then pass the chosen chat_id", {
          match_count: found.length,
        });
      }
    }
    if (looksLikeHandle(query)) {
      throw new ImessageMcpError("INVALID_INPUT", "no conversation matched this exact address; for an address-like group title call search_messages with scopes: [conversation_names], then pass the selected chat_id");
    }
    const request = this.database.request();
    try {
      if (!(request.capabilities.tables.chat ?? []).includes("display_name")) {
        throw new ImessageMcpError("UNSUPPORTED_SCHEMA", "conversation-name lookup is unavailable in this Messages schema");
      }
      const exact = request.db
        .prepare("SELECT ROWID AS id FROM chat WHERE display_name = ? COLLATE NOCASE LIMIT 21")
        .all(query) as Array<{ id: number }>;
      const rows = exact.length
        ? exact
        : request.db
            .prepare("SELECT ROWID AS id FROM chat WHERE display_name LIKE ? ESCAPE '\\' LIMIT 21")
            .all(`%${query.replace(/[\\%_]/gu, "\\$&")}%`) as Array<{ id: number }>;
      if (rows.length === 0) throw new ImessageMcpError("INVALID_INPUT", "conversation query did not resolve");
      if (rows.length > 20) {
        throw new ImessageMcpError("QUERY_BUDGET_EXCEEDED", "conversation query matched too many chats", {
          match_count: rows.length,
          retry: "provide a more specific name or a chat_id",
        });
      }
      const canonical = canonicalChatMap(request);
      if (rows.length > 1) {
        const roots = new Set(rows.map((row) => canonical.get(row.id) ?? row.id));
        if (roots.size > 1) {
          throw new ImessageMcpError("AMBIGUOUS_CONTACT", "query matched more than one conversation; call list_conversations and pass the chosen chat_id", {
            match_count: roots.size,
          });
        }
      }
      const root = canonical.get(rows[0].id) ?? rows[0].id;
      const component = [...canonical.entries()]
        .filter(([, canonicalId]) => canonicalId === root)
        .map(([chatId]) => chatId)
        .sort((a, b) => a - b);
      return component.length ? component : [rows[0].id];
    } finally {
      request.close();
    }
  }

  private async serverStatus(privacy: PrivacyMode): Promise<CallToolResult> {
    // An uncached npm lookup must not hold up this tool's shared query lane.
    const update = await checkForUpdate(packageJson.version, { waitMs: 0 });
    const request = this.database.request();
    try {
      const detectedServices = this.detectedServices(request);
      const index = this.search.state();
      const semantic = privacy === "full" ? this.semantic?.status() : undefined;
      return successResult({
        tool: "server_status",
        privacy,
        maskingKey: this.maskingKey,
        effectiveScope: { privacy_mode: privacy },
        data: {
          api_version: API_VERSION,
          package_version: packageJson.version,
          privacy_ceiling: this.config.privacy_ceiling,
          source_mode: this.config.source_mode,
          detected_services: detectedServices,
          schema_capabilities: request.capabilities,
          conversation_membership: this.membershipStatus(request),
          contacts: this.contacts.status(),
          index_state: {
            ...index,
            memory_used_mb: sizeInMegabytes(index.memory_used_bytes),
            memory_limit_mb: sizeInMegabytes(index.memory_limit_bytes),
          },
          ...(semantic ? {
            semantic_index: { ...semantic, index_mb: sizeInMegabytes(semantic.index_bytes) },
          } : {}),
          as_of: watermarkToken(request.asOf),
          update,
        },
      });
    } finally {
      request.close();
    }
  }

  private membershipStatus(request: DatabaseRequest): Record<string, unknown> {
    const watermark = watermarkToken(request.asOf);
    try {
      if (this.membershipSummaryCache?.watermark !== watermark) {
        this.membershipSummaryCache = { watermark, summary: conversationMembershipSummary(request) };
      }
      return { state: "available", ...this.membershipSummaryCache.summary };
    } catch (error) {
      // Relationship diagnostics must not take down the status tool itself.
      return { state: "unavailable", reason: error instanceof ImessageMcpError ? error.reason : "DATABASE_UNAVAILABLE" };
    }
  }

  private resolveContact(params: ToolParams, privacy: PrivacyMode): CallToolResult {
    const cleaned = optionalString(params, "query")?.trim() ?? "";
    if (!cleaned) throw new ImessageMcpError("INVALID_INPUT", "contact query must not be empty");
    const resolution = this.resolveContactQuery(cleaned);
    return successResult({
      tool: "resolve_contact",
      privacy,
      maskingKey: this.maskingKey,
      effectiveScope: { privacy_mode: privacy },
      data: resolution.status === "unique"
        ? { status: "unique", contact: resolution.contact }
        : resolution.status === "ambiguous"
          ? { status: "ambiguous", candidates: resolution.candidates }
          : resolution,
    });
  }

  private async listConversations(params: ToolParams, privacy: PrivacyMode): Promise<CallToolResult> {
    const filters = this.conversationFilters(params);
    const listed = listConversations({
      context: this.database,
      contacts: this.contacts,
      filters,
      limit: Number(params.limit ?? 50),
      cursor: optionalString(params, "cursor"),
      privacy,
      catalog: this.conversationCatalog,
    });
    // Only full and redacted lists expose previews. Aggregate counts come
    // from the conversation summaries and need no additional message reads.
    const conversations = [];
    let incompletePreviews = 0;
    for (const [index, conversation] of listed.conversations.entries()) {
      if (privacy === "aggregate") {
        conversations.push(conversation);
        continue;
      }
      const preview = await getConversationEvents({
        context: this.database,
        contacts: this.contacts,
        decoder: this.decoder,
        chatIds: listed.chatIds[index],
        limit: 1,
        bounds: filters.bounds,
        service: filters.service,
        eventFilters: ["message"],
        allowPartial: true,
        privacy,
        includeAttachmentPaths: false,
      }).catch(() => undefined);
      const latest = preview?.events.at(-1);
      if (!preview || preview.warnings.length || latest?.row_status === "partial") incompletePreviews += 1;
      conversations.push(latest ? {
        ...conversation,
        latest_message: {
          message_id: latest.message_id,
          timestamp: latest.timestamp,
          direction: latest.direction,
          sender: latest.sender,
          ...(latest.text !== undefined ? { text: clipText(latest.text, LATEST_TEXT_CHARS) } : {}),
          ...(latest.receipt?.state === "failed" ? { send_failed: true } : {}),
          ...(latest.attachments?.length ? { attachment_count: latest.attachments.length } : {}),
        },
      } : conversation);
    }
    return successResult({
      tool: "list_conversations",
      privacy,
      maskingKey: this.maskingKey,
      effectiveScope: {
        privacy_mode: privacy,
        timezone: filters.bounds.timezone,
        service_family: params.service_family ?? "all",
      },
      data: { conversations },
      page: { next_cursor: listed.nextCursor, has_more: listed.hasMore, as_of: listed.asOf },
      warnings: incompletePreviews > 0
        ? [{ code: "PARTIAL_PREVIEWS", message: "some latest message previews could not be fully read", skipped_count: incompletePreviews }]
        : undefined,
    });
  }

  private async getConversation(params: ToolParams, privacy: PrivacyMode): Promise<CallToolResult> {
    const chatIds = this.resolveConversation(params);
    const bounds = compileDateBounds(dateInput(params));
    const result = await getConversationEvents({
      context: this.database,
      contacts: this.contacts,
      decoder: this.decoder,
      chatIds,
      limit: Number(params.limit ?? 50),
      bounds,
      service: params.service_family as ServiceFamily | undefined,
      eventFilters: params.event_types as TimelineEventType[] | undefined,
      aroundMessage: typeof params.around_message_id === "number" ? params.around_message_id : undefined,
      cursor: optionalString(params, "cursor"),
      allowPartial: Boolean(params.allow_partial),
      privacy,
      includeAttachmentPaths: false,
    });
    return successResult({
      tool: "get_conversation",
      privacy,
      maskingKey: this.maskingKey,
      effectiveScope: {
        privacy_mode: privacy,
        timezone: bounds.timezone,
        service_family: params.service_family ?? "all",
      },
      data: { conversation: this.labelFor(chatIds), events: result.events },
      page: { next_cursor: result.nextCursor, has_more: result.hasMore, as_of: result.asOf },
      warnings: result.warnings,
    });
  }

  private async listUnreadMessages(params: ToolParams, privacy: PrivacyMode): Promise<CallToolResult> {
    const bounds = compileDateBounds(dateInput(params));
    const contact = optionalString(params, "contact");
    const result = await listUnreadMessages({
      context: this.database,
      contacts: this.contacts,
      decoder: this.decoder,
      chatId: params.chat_id === undefined ? undefined : positiveId(params.chat_id, "chat_id"),
      senderHandles: contact ? this.resolveContactHandles(contact).handles : undefined,
      limit: Number(params.limit ?? 50),
      cursor: optionalString(params, "cursor"),
      bounds,
      privacy,
    });
    return successResult({
      tool: "list_unread_messages",
      privacy,
      maskingKey: this.maskingKey,
      effectiveScope: { privacy_mode: privacy, timezone: bounds.timezone },
      data: { messages: result.messages },
      page: { next_cursor: result.nextCursor, has_more: result.hasMore, as_of: result.asOf },
      warnings: result.warnings,
    });
  }

  // Every result names its conversation the way the user would, so an
  // assistant never has to describe a chat by its number.
  private withConversationLabels<T extends { chat_id?: number; chat_ids?: number[] }>(hits: T[]): Array<T & { conversation?: ConversationLabel; conversations?: Array<ConversationLabel & { chat_id: number }> }> {
    const labels = labelConversations({
      context: this.database,
      contacts: this.contacts,
      catalog: this.conversationCatalog,
      chatIds: hits.flatMap((hit) => hit.chat_ids ?? (typeof hit.chat_id === "number" ? [hit.chat_id] : [])),
    });
    return hits.map((hit) => {
      const label = typeof hit.chat_id === "number" ? labels.get(hit.chat_id) : undefined;
      if (label) return { ...hit, conversation: label };
      const conversations = (hit.chat_ids ?? []).flatMap((chat_id) => {
        const entry = labels.get(chat_id);
        return entry ? [{ chat_id, ...entry }] : [];
      });
      return conversations.length ? { ...hit, conversations } : hit;
    });
  }

  private labelFor(chatIds: number[]): ConversationLabel | undefined {
    const labels = labelConversations({ context: this.database, contacts: this.contacts, catalog: this.conversationCatalog, chatIds });
    return chatIds.map((id) => labels.get(id)).find(Boolean);
  }

  private searchInput(params: ToolParams, privacy: PrivacyMode): Parameters<MemorySearchIndex["search"]>[0] {
    const query = optionalString(params, "query") ?? "";
    if (!query.length) throw new ImessageMcpError("INVALID_INPUT", "search query must not be empty");
    const bounds = compileDateBounds(dateInput(params));
    return {
      query,
      mode: params.mode as "substring" | "exact" | "token" | "phrase",
      scopes: params.scopes as Array<"text" | "conversation_names" | "attachment_filenames">,
      order: params.order as "newest" | "relevance",
      bounds,
      service: params.service_family as ServiceFamily | undefined,
      fromMe: typeof params.from_me === "boolean" ? params.from_me : undefined,
      limit: Number(params.limit ?? 50),
      cursor: optionalString(params, "cursor"),
      allowPartial: Boolean(params.allow_partial),
      privacy,
    };
  }

  async prepareColdSearch(params: ToolParams): Promise<CallToolResult | undefined> {
    let privacy = this.config.privacy_ceiling;
    try {
      privacy = requestedPrivacy(this.config, params);
      await this.search.prepareColdSearch(this.searchInput(params, privacy));
    } catch (error) {
      return errorResult("search_messages", error, privacy, this.maskingKey);
    }
  }

  private async searchMessages(params: ToolParams, privacy: PrivacyMode): Promise<CallToolResult> {
    const input = this.searchInput(params, privacy);
    const result = await this.search.search(input);
    return successResult({
      tool: "search_messages",
      privacy,
      maskingKey: this.maskingKey,
      effectiveScope: {
        privacy_mode: privacy,
        timezone: input.bounds.timezone,
        scopes: params.scopes,
        service_family: params.service_family ?? "all",
        from_me: typeof params.from_me === "boolean" ? params.from_me : "all",
      },
      data: { total_matches: result.total, results: this.withConversationLabels(result.hits) },
      page: { next_cursor: result.nextCursor, has_more: result.hasMore, as_of: result.asOf },
      warnings: result.warnings,
    });
  }

  private async searchMessagesSemantic(
    params: ToolParams,
    privacy: PrivacyMode,
    queryLane: QueryLane = async (operation) => operation(),
  ): Promise<CallToolResult> {
    if (privacy !== "full" || !this.semantic) {
      throw new ImessageMcpError("PRIVACY_RESTRICTED", "semantic search requires the full privacy mode");
    }
    const semantic = this.semantic;
    const query = optionalString(params, "query")?.trim();
    if (!query || query.length > 1024) throw new ImessageMcpError("INVALID_INPUT", "provide a semantic query of 1 to 1024 characters");
    const limit = Math.max(1, Math.min(6, Number(params.limit ?? 4)));
    const bounds = compileDateBounds(dateInput(params));
    const contact = optionalString(params, "contact");
    const participantChatIds = (handles: string[]) => {
      const request = this.database.request();
      try {
        const keys = new Set(handles.map(normalizeHandle));
        return this.conversationCatalog.rows(request, { bounds: { timezone: bounds.timezone } }, request.asOf)
          .filter((chat) => chat.handles.some((handle) => keys.has(normalizeHandle(handle))))
          .map((chat) => Math.min(...chat.chatIds));
      } finally {
        request.close();
      }
    };
    const { plan, scope } = await queryLane(() => {
      const rawChat = params.chat_id;
      const scope: SemanticSearchScope = { bounds };
      if (rawChat !== undefined) {
        const request = this.database.request();
        try {
          scope.chatId = conversationChatIds(request, rawChat)[0];
        } finally {
          request.close();
        }
      }
      const plan = planSemanticQuery(query, contact ? undefined : (name) => this.contacts.resolveForSemanticQuery(name));
      if (contact) {
        scope.handles = this.resolveContactHandles(contact).handles;
      } else if (plan.person?.role === "sender") {
        scope.handles = plan.person.handles;
      } else if (plan.person) {
        scope.chatIds = participantChatIds(plan.person.handles);
        if (plan.person.role === "recipient") scope.fromMe = true;
      }
      return { plan, scope };
    });
    const warnings = new Map<string, Warning>();
    const warn = (code: string, message: string) => warnings.set(code, { code, message });
    const candidateLimit = limit * 4;
    const keywordSearch = (keywordScope: SemanticSearchScope, count: number, phrases = plan.keywordPhrases) =>
      this.search.semanticKeywordRows(phrases, keywordScope, count).catch((error: unknown) => {
        if (!(error instanceof ImessageMcpError)) throw error;
        warn("SEMANTIC_KEYWORD_UNAVAILABLE", "Keyword matches could not be checked against the current search index.");
        return [];
      });
    const inferredPerson = plan.person?.explicit === false ? plan.person : undefined;
    const vectorSearch = (vectorScope: SemanticSearchScope, count: number, preferRecent = false) =>
      semantic.search(plan.semanticQuery, { ...vectorScope, preferRecent, limit: count }).then((hits) =>
        inferredPerson ? hits.filter((hit) => hit.score >= MIN_PERSON_TOPIC_SIMILARITY) : hits,
      ).catch(() => {
        warn("SEMANTIC_UNAVAILABLE", "The local embedding model could not answer this query. Returning available keyword matches.");
        return [];
      });
    const searchHits = async (searchScope: SemanticSearchScope) => {
      const [vectors, words] = await Promise.all([
        vectorSearch(searchScope, candidateLimit, /\b(?:latest|newest|most recent|recently|this week|past (?:day|week))\b/iu.test(query)),
        keywordSearch(searchScope, candidateLimit),
      ]);
      return rankHybridHits(vectors, words, searchScope).slice(0, candidateLimit);
    };
    const groups: Array<{
      chat_id: number; score: number; matched: MessageEvent[]; context: MessageEvent[]; keywords: Set<number>;
    }> = [];
    const collectEvidence = async (hits: SemanticHit[], searchScope: SemanticSearchScope) => {
      const handles = searchScope.handles && new Set(searchScope.handles.map(normalizeHandle));
      let followUpChat: number | undefined;
      const followUpIds = new Set<number>();
      for (let i = 0; i < Math.min(hits.length, candidateLimit); i += 1) {
        const hit = hits[i];
        const keywordIds = new Set(hit.sources.filter((source) => source.keywordMatch).map((source) => source.messageId));
        if (groups.length >= limit && (!keywordIds.size || !groups.some((group) => group.chat_id === hit.chatId))) continue;
        const live = await queryLane(() => readSemanticContext({
          context: this.database, contacts: this.contacts, decoder: this.decoder, chatId: hit.chatId, sources: hit.sources,
          acceptsEvidence: (event) => {
            if (searchScope.fromMe && event.direction !== "outgoing") return false;
            if (!handles || (hit.chatId === followUpChat && followUpIds.has(event.message_id))) return true;
            const handle = event.sender?.handle;
            return event.direction === "incoming" && !!handle && handles.has(normalizeHandle(handle));
          },
        })).catch((error: unknown) => {
          if (!(error instanceof ImessageMcpError) || !["DATABASE_CHANGED", "QUERY_BUDGET_EXCEEDED"].includes(error.reason)) throw error;
          return null;
        });
        if (!live) {
          warn("STALE_SEMANTIC_EVIDENCE", "Some indexed windows could not be verified against the live conversation.");
          continue;
        }
        for (const warning of live.warnings) warnings.set(warning.code, warning);
        const keywords = new Set(live.matched.map((event) => event.message_id)
          .filter((id) => keywordIds.has(id)));
        const incomingIds = new Set([...live.matched, ...live.context].map((event) => event.message_id));
        const overlap = groups.find((group) => group.chat_id === hit.chatId &&
          [...group.matched, ...group.context].some((event) => incomingIds.has(event.message_id)));
        if (overlap) {
          for (const id of keywords) overlap.keywords.add(id);
          const evidence = new Map([...overlap.matched, ...live.matched].map((event) => [event.message_id, event]));
          // A matching phrase is evidence even when both windows' vector
          // sources would otherwise fill the response before it gets a slot.
          overlap.matched = [...evidence.values()]
            .sort((a, b) => Number(overlap.keywords.has(b.message_id)) - Number(overlap.keywords.has(a.message_id)))
            .slice(0, MAX_EVIDENCE_MESSAGES).sort(byMessageTime);
          const retained = new Set(overlap.matched.map((event) => event.message_id));
          const neighbors = new Map([...overlap.context, ...live.context, ...evidence.values()].map((event) => [event.message_id, event]));
          overlap.context = [...neighbors.values()].filter((event) => !retained.has(event.message_id))
            .sort((a, b) => Number(Boolean(b.attachments?.length)) - Number(Boolean(a.attachments?.length)) || byMessageTime(a, b))
            .slice(0, MAX_MESSAGES_PER_HIT - overlap.matched.length).sort(byMessageTime);
        } else if (groups.length < limit) {
          groups.push({ chat_id: hit.chatId, score: Number(hit.score.toFixed(4)), matched: live.matched, context: live.context, keywords });
        }
        // A different participant may explain the outcome. Expand only around a
        // verified hit, and keep this additional search inside its conversation.
        if (!inferredPerson || !handles || followUpChat !== undefined || groups.length >= limit) continue;
        const anchor = live.matched.find((event) => keywords.has(event.message_id)) ?? live.matched[0];
        const anchorTime = Math.floor(Date.parse(anchor?.timestamp ?? "") / 1000);
        if (!Number.isFinite(anchorTime)) continue;
        followUpChat = hit.chatId;
        const followUpScope = { chatId: followUpChat, bounds: {
          timezone: bounds.timezone,
          from_unix_seconds: Math.max(bounds.from_unix_seconds ?? -Infinity, anchorTime - FOLLOW_UP_RADIUS_SECONDS),
          to_unix_seconds: Math.min(bounds.to_unix_seconds ?? Infinity, anchorTime + FOLLOW_UP_RADIUS_SECONDS),
        } };
        const [relatedVectors, relatedWords] = await Promise.all([
          vectorSearch(followUpScope, limit * 2), keywordSearch(followUpScope, limit * 2),
        ]);
        const rankedSources = hits.filter((candidate) => candidate.chatId === followUpChat)
          .flatMap((candidate) => candidate.sources);
        const alreadyRanked = new Set(rankedSources.map((source) => source.messageId));
        const rankedKeywords = new Set(rankedSources.filter((source) => source.keywordMatch).map((source) => source.messageId));
        const related = rankHybridHits(relatedVectors, relatedWords, followUpScope).flatMap((candidate) => {
          const sources = candidate.sources.filter((source) =>
            !alreadyRanked.has(source.messageId) || (source.keywordMatch && !rankedKeywords.has(source.messageId)));
          return sources.length ? [{ ...candidate, sources }] : [];
        });
        for (const candidate of related) for (const source of candidate.sources) followUpIds.add(source.messageId);
        // Keep the anchored result first, then rank the remaining candidates by
        // their scores. The supplemental list has a separate, narrower scope.
        const tail = [...hits.splice(i + 1), ...related];
        tail.sort((a, b) => b.score - a.score);
        hits.push(...tail);
      }
    };
    await collectEvidence(await searchHits(scope), scope);
    if (!groups.length && inferredPerson?.alternateHandles?.length) {
      const alternateScope = { ...scope, handles: inferredPerson.alternateHandles };
      await collectEvidence(await searchHits(alternateScope), alternateScope);
    }
    if (!groups.length && inferredPerson) {
      // The question may be about the person even when someone else wrote
      // the message. Require a topic phrase in a chat they actually joined.
      const phrases = plan.keywordPhrases.filter((phrase) => phrase.includes(" "));
      if (phrases.length) {
        const handles = [...inferredPerson.handles, ...(inferredPerson.alternateHandles ?? [])];
        const chatIds = await queryLane(() => participantChatIds(handles));
        const fallback = { bounds, chatId: scope.chatId, chatIds };
        const words = await keywordSearch(fallback, candidateLimit, phrases);
        await collectEvidence(rankHybridHits([], words, fallback), fallback);
      }
    }
    const status = semantic.status();
    if (status.state === "building") warn("SEMANTIC_BUILDING", "The semantic index is building. Search coverage is incomplete; retry shortly.");
    if (status.state === "unavailable") warn("SEMANTIC_UNAVAILABLE", "The semantic index is unavailable. It will retry in the background; keyword search is still available.");
    if (status.partial_coverage) warn("SEMANTIC_PARTIAL_COVERAGE", "Some archived messages could not be indexed or exceeded the semantic index's coverage limits.");
    const results = await queryLane(() => this.withConversationLabels(groups.map(({ chat_id, score, matched, context }) => ({
      chat_id, score, matched_messages: matched.map(semanticMessage), context: context.map(semanticMessage),
    }))));
    const resultFor = () => successResult({
      tool: "search_messages_semantic", privacy, maskingKey: this.maskingKey,
      effectiveScope: { privacy_mode: privacy, timezone: bounds.timezone, chat_id: scope.chatId },
      data: { index_status: status, results }, warnings: [...warnings.values()],
    });
    let result = resultFor();
    while (resultBytes(result) > RESULT_BUDGET_BYTES && results.length) {
      const last = results.at(-1)!;
      if (last.context.length) last.context.pop();
      else results.pop();
      warn("RESULT_TRIMMED", "Some results or context were omitted to stay within the result size limit.");
      result = resultFor();
    }
    return result;
  }

  private analyzeCommunication(params: ToolParams, privacy: PrivacyMode): CallToolResult {
    const scopeName = params.scope as "global" | "contact" | "conversation";
    const scope: AnalyticsScope = scopeName === "global"
      ? { kind: "global" }
      : scopeName === "contact"
        ? { kind: "contact", handles: this.resolveContactHandles(optionalString(params, "contact") ?? "").handles }
        : { kind: "conversation", chatIds: this.resolveConversation({ chat_id: params.chat_id }) };
    const bounds = compileDateBounds(dateInput(params));
    const result = analyze({
      context: this.database,
      scope,
      metric: params.metric as Metric,
      bounds,
      sessionGapHours: Number(params.session_gap_hours ?? 8),
    });
    return successResult({
      tool: "analyze_communication",
      privacy,
      maskingKey: this.maskingKey,
      effectiveScope: { privacy_mode: privacy, scope: scopeName, timezone: bounds.timezone },
      data: result,
    });
  }

  private async syncMessages(params: ToolParams, privacy: PrivacyMode): Promise<CallToolResult> {
    await this.search.ensure(true);
    const log = this.search.changeLog();
    const cursorFor = (seq: number) => encodeCursor("sync", { v: 3, seq, log: log.logId, db: log.databaseId });
    const cursor = optionalString(params, "cursor");
    if (cursor === undefined) {
      return successResult({
        tool: "sync_messages",
        privacy,
        maskingKey: this.maskingKey,
        effectiveScope: { privacy_mode: privacy, timezone: defaultTimezone() },
        data: { changes: [], cursor: cursorFor(log.latestSeq) },
        page: { next_cursor: null, has_more: false, as_of: log.logId },
      });
    }
    const afterSeq = assertCursorLog(decodeCursor("sync", cursor, MAX_SYNC_CURSOR_LENGTH), log.logId, log.databaseId, log.oldestSeq);
    const limit = Number(params.limit ?? 50);
    const rows = log.read(afterSeq, limit + 1);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const request = this.database.request();
    let changes: Awaited<ReturnType<typeof materializeChanges>>;
    try {
      changes = await materializeChanges({ request, contacts: this.contacts, decoder: this.decoder, rows: page });
    } finally {
      request.close();
    }
    const partial = changes.filter((change) => change.row_status === "partial").length;
    const next = cursorFor(page.at(-1)?.seq ?? afterSeq);
    return successResult({
      tool: "sync_messages",
      privacy,
      maskingKey: this.maskingKey,
      effectiveScope: { privacy_mode: privacy, timezone: defaultTimezone() },
      data: { changes, cursor: next },
      page: { next_cursor: hasMore ? next : null, has_more: hasMore, as_of: log.logId },
      warnings: partial > 0
        ? [{ code: "PARTIAL_ROWS", message: "some changed rows could not be fully read (undecodable body, unknown sender, or a message deleted since)", skipped_count: partial }]
        : [],
    });
  }
}
