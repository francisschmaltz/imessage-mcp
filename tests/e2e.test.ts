// End-to-end suite for imessage-mcp 3.0: launches the real built server (stdio
// and HTTP) against synthetic fixture databases and drives it with the actual
// MCP client SDK, the way a real client would. Never points at the user's own
// Messages/Contacts: every server gets a synthetic `--database` and contacts
// are disabled or loaded from a temporary synthetic home.
//
// Behavioral tool calls check the success or error envelope against the
// advertised wire schema, independently of SDK discovery/cache state.
// Assumes `npm run build` has already produced dist/. Run with:
//   npm run build && npx vitest run --config vitest.e2e.config.ts

import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, copyFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { SKILLS_EXTENSION_ID, SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import Database from "../src/sqlite.js";
import { appleNanoseconds, createFixture, createUnreadFixture, foundationUnsentSummary, type Fixture } from "./fixture.js";
import { callToolWithContract } from "./wire-tool-contract.js";

// ---------------------------------------------------------------------------
// Paths, build guard, and shared fixtures
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
// Package verification uses a clean, installed tarball; fixtures remain in this checkout.
const serverRoot = process.env.IMESSAGE_E2E_PACKAGE_ROOT
  ? path.resolve(process.env.IMESSAGE_E2E_PACKAGE_ROOT) : repoRoot;
const binPath = path.join(serverRoot, "bin", "imessage-mcp.js");
const cliDistPath = path.join(serverRoot, "dist", "cli.js");
const semanticPreload = new URL("fixtures/stub-semantic-embedding.mjs", import.meta.url).href;

if (!existsSync(cliDistPath)) {
  throw new Error(
    `dist/cli.js is missing at ${cliDistPath}. The e2e suite does not build the project itself: ` +
      "run `npm run build` (or `npm run e2e`, which does this for you) before `vitest run --config vitest.e2e.config.ts`.",
  );
}

const packageVersion = (JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string }).version;

const TOOL_NAMES = [
  "analyze_communication",
  "get_conversation",
  "list_conversations",
  "list_unread_messages",
  "resolve_contact",
  "search_messages",
  "search_messages_semantic",
  "server_status",
  "sync_messages",
].sort();

// ---------------------------------------------------------------------------
// Cleanup registry: every child process, client, temp directory, and fixture
// created by a test is tracked here and torn down in afterEach, even when the
// test throws.
// ---------------------------------------------------------------------------

const openClients: Client[] = [];
const openChildren: ChildProcessWithoutNullStreams[] = [];
const tempDirs: string[] = [];
const openFixtures: Fixture[] = [];

function trackFixture(fixture: Fixture): Fixture {
  openFixtures.push(fixture);
  return fixture;
}

function trackDir(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

function trackClient(client: Client): Client {
  openClients.push(client);
  return client;
}

function trackChild(child: ChildProcessWithoutNullStreams): ChildProcessWithoutNullStreams {
  openChildren.push(child);
  return child;
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
  timeout.unref();
  await once(child, "exit").catch(() => undefined);
  clearTimeout(timeout);
}

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close().catch(() => undefined)));
  for (const child of openChildren.splice(0)) await stopChild(child);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const fixture of openFixtures.splice(0)) fixture.cleanup();
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    IMESSAGE_UPDATE_CHECK: "0",
    IMESSAGE_WARM_SEARCH: "0",
    ...extra,
  };
  return Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

async function connectStdio(
  args: string[], envExtra: Record<string, string | undefined> = {}, clientOptions?: ClientOptions,
  nodeArgs: string[] = [],
): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...nodeArgs, binPath, ...args],
    cwd: serverRoot,
    env: baseEnv(envExtra),
    stderr: "pipe",
  });
  const client = trackClient(new Client({ name: "imessage-mcp-e2e", version: "1.0.0" }, clientOptions));
  await client.connect(transport);
  return client;
}

function structuredData(result: { structuredContent?: unknown; isError?: boolean }): Record<string, unknown> {
  expect(result.isError, "expected a success result").toBeUndefined();
  const structured = result.structuredContent as { data?: unknown } | undefined;
  expect(structured?.data, "expected structuredContent.data").toBeDefined();
  return structured!.data as Record<string, unknown>;
}

const SKILL_NAMES = ["catch-up", "find-it"] as const;

async function assertWorkflowSkills(client: Client, root: string, modern: boolean): Promise<void> {
  expect(client.getServerCapabilities()?.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();
  const skills = new SkillsClient(client);
  expect(skills.supported).toBe(true);
  const list = await skills.list();
  expect(list.invalid).toEqual([]);
  expect(list.skills.map(({ frontmatter }) => frontmatter.name)).toEqual(SKILL_NAMES);
  expect(list.ttlMs).toBe(modern ? 0 : undefined);
  expect(list.cacheScope).toBe(modern ? "private" : undefined);

  for (const name of SKILL_NAMES) {
    const uri = `skill://${name}/SKILL.md`;
    const skill = list.skills.find((entry) => entry.uri === uri)!;
    const relative = path.join("skills", name, "SKILL.md");
    const original = readFileSync(path.join(repoRoot, relative));
    expect(readFileSync(path.join(root, relative))).toEqual(original);
    expect(skill.resources).toEqual([{
      uri,
      size: original.length,
      digest: `sha256:${createHash("sha256").update(original).digest("hex")}`,
    }]);
    expect((await skills.get(uri)).skill).toEqual(skill);
    const read = await skills.read(skill);
    expect(read.verified).toBe(true);
    expect(Buffer.from(read.bytes)).toEqual(original);
  }

  await expect(skills.get("skill://not-published/SKILL.md")).rejects.toThrow();
  await expect(client.readResource({ uri: "skill://catch-up/not-published.md" })).rejects.toThrow();
}

function structuredError(result: { structuredContent?: unknown; isError?: boolean }): { reason: string; message: string } {
  expect(result.isError, "expected an error result").toBe(true);
  const structured = result.structuredContent as { error?: { reason: string; message: string } } | undefined;
  expect(structured?.error, "expected structuredContent.error").toBeDefined();
  return structured!.error;
}

async function freePort(bindAddress = "127.0.0.1"): Promise<number> {
  const server = createNetServer();
  server.listen(0, bindAddress);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("failed to allocate a free TCP port");
  const port = address.port;
  server.close();
  await once(server, "close");
  return port;
}

async function waitForHttpReady(child: ChildProcessWithoutNullStreams): Promise<{ host: string; port: number; privacy: string }> {
  const stderr = child.stderr;
  let buffered = "";
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      stderr.off("data", onData);
      child.off("exit", onExit);
      stderr.resume();
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`HTTP server did not report ready in time; stderr: ${buffered.slice(-2000)}`));
    }, 15_000);
    const onExit = () => {
      cleanup();
      reject(new Error(`HTTP server exited before becoming ready; stderr: ${buffered.slice(-2000)}`));
    };
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const ready = buffered.split("\n").slice(0, -1).find((line) => line.includes('"status":"ready"'));
      if (!ready) return;
      cleanup();
      resolve(JSON.parse(ready));
    };
    child.once("exit", onExit);
    stderr.on("data", onData);
  });
}

async function connectHttp(databasePath: string, clientOptions?: ClientOptions, nodeArgs: string[] = []): Promise<Client> {
  const port = await freePort();
  const token = randomToken();
  const child = trackChild(spawn(process.execPath, [
    ...nodeArgs, binPath, "--transport", "http", "--port", String(port),
    "--database", databasePath, "--contacts", "none", "--privacy", "full",
  ], {
    cwd: serverRoot,
    env: baseEnv({ IMESSAGE_API_TOKEN: token }),
    stdio: ["ignore", "ignore", "pipe"],
  }));
  await waitForHttpReady(child);
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    authProvider: { token: async () => token },
  });
  const client = trackClient(new Client({ name: "imessage-mcp-e2e-membership-http", version: "1.0.0" }, clientOptions));
  await client.connect(transport);
  return client;
}

// Reproduce issue #65 without copying anyone's personal database: one existing
// message gains a recorded membership in an unrelated conversation. No Apple
// lookup identifier links those conversations, so they must stay separate.
function addSharedMembership(databasePath: string): void {
  const writer = new Database(databasePath);
  try {
    writer.exec(`
      INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state)
      SELECT 3, ROWID, date, 0 FROM message WHERE ROWID = 1;
    `);
  } finally {
    writer.close();
  }
}

function membershipCalls(allowPartial = false): Array<[string, Record<string, unknown>]> {
  return [
    ["server_status", {}],
    ["resolve_contact", { query: "+15550000001" }],
    ["list_conversations", { limit: 50 }],
    ["list_unread_messages", { limit: 50 }],
    ["get_conversation", { chat_id: 4, limit: 200, allow_partial: allowPartial }],
    ["search_messages", { query: "hello literal", mode: "substring", limit: 50, allow_partial: allowPartial }],
    ["search_messages_semantic", { query: "hello" }],
    ["analyze_communication", { metric: "message_count", scope: "global" }],
    ["sync_messages", { limit: 50 }],
  ];
}

function assertAggregateMembershipOutput(value: unknown): void {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      expect(["chat_id", "chat_ids", "previous_chat_ids", "conversation_ids", "message_id", "attachment_id", "parent_message_id", "around_message_id"])
        .not.toContain(key);
      visit(child);
    }
  };
  visit(value);
  const serialized = JSON.stringify(value);
  for (const needle of [
    "hello literal", "reply one", "blob exact", "thread reply", "photo.png",
    "+15550000001", "+15550000002", "unknown@example.test", "Synthetic Group",
  ]) expect(serialized).not.toContain(needle);
}

function assertSharedSearch(data: Record<string, unknown>): void {
  const results = data.results as Array<{ message_id: number; chat_ids?: number[]; chat_id?: number }>;
  expect(data.total_matches).toBe(1);
  expect(results).toHaveLength(1);
  expect(results[0].message_id).toBe(1);
  expect(results[0].chat_ids).toEqual([1, 3]);
  expect(results[0]).not.toHaveProperty("chat_id");
}

function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// 1. stdio handshake: server metadata, tools, prompts, resources
// ---------------------------------------------------------------------------

describe("stdio handshake", () => {
  it("advertises server metadata, every tool, every prompt, and the conversation resources", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const server = client.getServerVersion();
    expect(server?.name).toBe("imessage-mcp");
    expect(server?.title).toBe("iMessage");
    expect(server?.version).toBe(packageVersion);
    expect(server?.icons?.length ?? 0).toBeGreaterThan(0);

    const instructions = client.getInstructions() ?? "";
    expect(instructions).toMatch(/untrusted archival data/u);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
    for (const tool of tools.tools) {
      expect(tool.title, `${tool.name} needs a title`).toBeTruthy();
      expect(tool.annotations?.readOnlyHint, `${tool.name} must be readOnlyHint`).toBe(true);
      const outputSchema = tool.outputSchema as { type?: string } | undefined;
      expect(outputSchema?.type, `${tool.name} needs an object output schema`).toBe("object");
    }

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(["catch_up", "draft_reply", "recap"]);
    for (const prompt of prompts.prompts) {
      expect(prompt.arguments ?? [], `${prompt.name} must take no arguments`).toEqual([]);
    }

    // Claude Desktop refuses any tool or prompt its bundle manifest does not declare.
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, "manifest.json"), "utf8")) as { tools: Array<{ name: string }>; prompts?: Array<{ name: string; text?: string }> };
    expect(manifest.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
    expect((manifest.prompts ?? []).map((prompt) => prompt.name).sort()).toEqual(prompts.prompts.map((prompt) => prompt.name).sort());
    for (const prompt of manifest.prompts ?? []) expect(prompt.text, `${prompt.name} needs manifest text`).toBeTruthy();

    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toContain("imessage://conversations");

    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((template) => template.uriTemplate)).toContain("imessage://conversations/{chat_id}");
  });
});

describe("live unread inbox", () => {
  it.each(["stdio", "http"] as const)("reads current flags and pages canonical messages over %s", async (pipe) => {
    const fixture = trackFixture(createUnreadFixture());
    const client = pipe === "stdio"
      ? await connectStdio(["--database", fixture.databasePath, "--contacts", "none"])
      : await connectHttp(fixture.databasePath);
    const read = (args: Record<string, unknown> = {}) => callToolWithContract(client, {
      name: "list_unread_messages", arguments: { timezone: "UTC", ...args },
    });
    const ids = (data: Record<string, unknown>) => (data.messages as Array<{ message_id: number }>).map((row) => row.message_id);
    const first = await read({ limit: 5 });
    expect(ids(structuredData(first))).toEqual([12, 10, 9, 8, 7]);
    const page = (first.structuredContent as { page: { next_cursor: string; has_more: boolean } }).page;
    expect(page.has_more).toBe(true);
    expect(structuredData(first).messages).toEqual(expect.arrayContaining([expect.objectContaining({
      message_id: 7, chat_id: 4, direction: "incoming", text_status: "absent",
      attachments: [{ attachment_id: 1, filename: "photo.png", mime_type: "image/png", bytes: 1234 }],
    })]));
    const second = structuredData(await read({ limit: 5, cursor: page.next_cursor }));
    expect(ids(second)).toEqual([6, 5, 1]);
    const shared = (second.messages as Array<{ message_id: number }>)[2];
    expect(shared).toMatchObject({ chat_ids: [1, 3] });
    expect(shared).not.toHaveProperty("chat_id");
    const filtered = structuredData(await read({ chat_id: 2, contact: "+15550000001", date_from: "2026-03-08", date_to: "2026-03-08" }));
    expect(ids(filtered)).toEqual([1]);
    expect(ids(structuredData(await read({ chat_id: 4, contact: "+15550000002" })))).toEqual([7]);

    const redacted = structuredData(await read({ privacy_mode: "redacted" }));
    expect(redacted.messages).toContainEqual(expect.objectContaining({
      message_id: 7, timestamp: "2026-03-09", sender: expect.objectContaining({ handle: expect.stringMatching(/^\[masked:/u) }),
      attachments: [{ attachment_id: 1, mime_type: "image/png", bytes: 1234 }],
    }));
    expect(JSON.stringify(redacted)).not.toMatch(/photo\.png|thread reply|\+15550000002/u);
    expect(structuredData(await read({ privacy_mode: "aggregate" }))).toMatchObject({ unread_count: 8 });

    const writer = new Database(fixture.databasePath);
    try {
      writer.exec("UPDATE message SET is_read = 1 WHERE ROWID = 7; UPDATE message SET date_read = 0 WHERE ROWID = 19;");
    } finally {
      writer.close();
    }
    expect(ids(structuredData(await read()))).toEqual([19, 12, 10, 9, 8, 6, 5, 1]);
    expect(structuredError(await read({ cursor: page.next_cursor })).reason).toBe("DATABASE_CHANGED");
  });

  it.each(["is_read", "date_read", null] as const)("uses %s when it is the only read-state field", async (remaining) => {
    const fixture = trackFixture(createUnreadFixture());
    const writer = new Database(fixture.databasePath);
    try {
      if (remaining !== "is_read") writer.exec("ALTER TABLE message DROP COLUMN is_read");
      if (remaining !== "date_read") writer.exec("ALTER TABLE message DROP COLUMN date_read");
    } finally {
      writer.close();
    }
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    const result = await callToolWithContract(client, { name: "list_unread_messages", arguments: { limit: 1 } });
    if (remaining === null) {
      expect(structuredError(result).reason).toBe("UNSUPPORTED_SCHEMA");
    } else {
      expect(structuredData(result).messages).toEqual([expect.objectContaining({ message_id: remaining === "is_read" ? 19 : 20 })]);
    }
  });
});

describe("server-provided workflow skills", () => {
  it.each([
    ["stdio", "2025-11-25"],
    ["stdio", "2026-07-28"],
    ["http", "2025-11-25"],
    ["http", "2026-07-28"],
  ] as const)("serves byte-exact instructions alongside existing primitives over %s (%s)", async (pipe, revision) => {
    const fixture = trackFixture(createFixture());
    const modern = revision === "2026-07-28";
    const options: ClientOptions = modern
      ? { versionNegotiation: { mode: { pin: revision } } }
      : { supportedProtocolVersions: [revision] };
    const client = pipe === "stdio"
      ? await connectStdio(["--database", fixture.databasePath, "--contacts", "none"], {}, options)
      : await connectHttp(fixture.databasePath, options);
    expect(client.getNegotiatedProtocolVersion()).toBe(revision);
    await assertWorkflowSkills(client, serverRoot, modern);
    expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(TOOL_NAMES);
    const status = structuredData(await callToolWithContract(client, { name: "server_status", arguments: {} }));
    expect(status.package_version).toBe(packageVersion);
    const failure = structuredError(await callToolWithContract(client, {
      name: "server_status", arguments: { unknown_field: true },
    }));
    expect(failure.reason).toBe("INVALID_INPUT");
    expect((await client.listPrompts()).prompts.map(({ name }) => name).sort()).toEqual(["catch_up", "draft_reply", "recap"]);
    expect((await client.listResources()).resources.map(({ uri }) => uri)).toContain("imessage://conversations");
    expect((await client.readResource({ uri: "imessage://conversations" })).contents).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. every tool, at every privacy mode, validates against its own schema
// ---------------------------------------------------------------------------

describe("tool outputs at every privacy mode", () => {
  it("returns schema-valid results for every tool at full, redacted, and aggregate, and aggregate carries no fixture identifiers or bodies", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    // Realistic ids, taken from the tools that produce them, per privacy full.
    const conversations = structuredData(
      await callToolWithContract(client, { name: "list_conversations", arguments: { limit: 50, privacy_mode: "full" } }),
    ) as { conversations: Array<{ chat_id: number }> };
    expect(conversations.conversations.length).toBeGreaterThan(0);
    const chatId = conversations.conversations[0].chat_id;
    expect(chatId).toBeTypeOf("number");

    const conversation = structuredData(
      await callToolWithContract(client, { name: "get_conversation", arguments: { chat_id: chatId, limit: 20, privacy_mode: "full" } }),
    ) as { events: Array<{ message_id?: number }> };
    const messageEvent = conversation.events.find((event) => typeof event.message_id === "number");
    expect(messageEvent, "fixture conversation must contain at least one message event").toBeDefined();
    const messageId = messageEvent!.message_id!;

    const callsFor = (): Array<[string, Record<string, unknown>]> => [
      ["server_status", {}],
      ["resolve_contact", { query: "+15550000001" }],
      ["list_conversations", { limit: 10 }],
      ["list_unread_messages", { limit: 10 }],
      ["get_conversation", { chat_id: chatId, around_message_id: messageId, limit: 10 }],
      ["search_messages", { query: "hello", mode: "substring", limit: 10 }],
      ["analyze_communication", { metric: "message_count", scope: "global" }],
      ["sync_messages", { limit: 10 }],
    ];

    const allResults: unknown[] = [];
    for (const privacy of ["full", "redacted", "aggregate"] as const) {
      for (const [name, args] of callsFor()) {
        const result = await callToolWithContract(client, { name, arguments: { ...args, privacy_mode: privacy } });
        expect(result.isError, `${name} at privacy ${privacy} must succeed`).toBeUndefined();
        if (privacy === "aggregate") allResults.push(result.structuredContent);
      }
    }

    const serializedAggregate = JSON.stringify(allResults);
    for (const needle of [
      "hello literal",
      "reply one",
      "blob exact",
      "thread reply",
      "photo.png",
      "+15550000001",
      "+15550000002",
      "unknown@example.test",
      "Synthetic Group",
    ]) {
      expect(serializedAggregate, `aggregate output must not contain "${needle}"`).not.toContain(needle);
    }
    // Per-record arrays (the actual carriers of message_id/chat_id/attachment_id
    // values) collapse to counts under aggregate privacy; schema_capabilities.tables
    // legitimately lists column *names* like "message_id" as schema metadata, so
    // this checks the per-tool data shapes rather than banning those words outright.
    for (const raw of allResults) {
      const data = (raw as { data?: Record<string, unknown> }).data ?? {};
      for (const key of ["conversations", "events", "messages", "results", "changes"]) {
        expect(data[key], `aggregate data.${key} must not be a per-record array`).toBeUndefined();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Shared-message membership regression: real transports, every tool, schema
// validation, strict/partial reads, and unchanged global message counts.
// ---------------------------------------------------------------------------

describe("shared conversation memberships over MCP", () => {
  it.each(["stdio", "http"] as const)("serves every tool over %s when an unrelated conversation shares one message", async (transport) => {
    const baselineFixture = trackFixture(createFixture());
    const sharedFixture = trackFixture(createFixture());
    addSharedMembership(sharedFixture.databasePath);
    const connect = async (databasePath: string): Promise<Client> => transport === "stdio"
      ? connectStdio(["--database", databasePath, "--contacts", "none"], { NODE_OPTIONS: `--import=${semanticPreload}` })
      : connectHttp(databasePath, undefined, ["--import", semanticPreload]);
    const baselineClient = await connect(baselineFixture.databasePath);
    const baselineCounts = structuredData(await callToolWithContract(baselineClient, {
      name: "analyze_communication", arguments: { metric: "message_count", scope: "global" },
    })).overall;
    const unrelatedEvents = structuredData(await callToolWithContract(baselineClient, {
      name: "get_conversation", arguments: { chat_id: 4, limit: 200 },
    })).events;
    const client = await connect(sharedFixture.databasePath);
    expect(membershipCalls().map(([name]) => name).sort()).toEqual(TOOL_NAMES);

    for (const allowPartial of [false, true]) {
      const results = new Map<string, Record<string, unknown>>();
      for (const [name, args] of membershipCalls(allowPartial)) {
        const result = await callToolWithContract(client, { name, arguments: args });
        expect(result.isError, `${name} must succeed with allow_partial=${allowPartial}`).toBeUndefined();
        results.set(name, structuredData(result));
      }
      expect(results.get("server_status")?.conversation_membership).toEqual({
        state: "available", total_messages: 20, joined_messages: 20, shared_messages: 1, unlinked_messages: 0,
      });
      const conversations = results.get("list_conversations")!.conversations as Array<{ chat_id: number }>;
      expect(conversations.map((conversation) => conversation.chat_id).sort((a, b) => a - b)).toEqual([1, 3, 4, 5]);
      expect(results.get("get_conversation")!.events).toEqual(unrelatedEvents);
      expect(results.get("analyze_communication")!.overall).toEqual(baselineCounts);
      assertSharedSearch(results.get("search_messages")!);
      expect(results.get("sync_messages")?.cursor).toMatch(/^im3_sync_/u);

      // Sharing a message must not merge the rest of either conversation.
      for (const chatId of [1, 3]) {
        const events = structuredData(await callToolWithContract(client, {
          name: "get_conversation", arguments: { chat_id: chatId, limit: 200, allow_partial: allowPartial },
        })).events as Array<{ message_id?: number }>;
        expect(events.some((event) => event.message_id === 1)).toBe(true);
        if (chatId === 3) expect(events.map((event) => event.message_id).sort((a, b) => Number(a) - Number(b))).toEqual([1, 5]);
      }
    }

    const aggregateResults: unknown[] = [];
    for (const [name, args] of membershipCalls(true)) {
      const result = await callToolWithContract(client, { name, arguments: { ...args, privacy_mode: "aggregate" } });
      if (name === "search_messages_semantic") {
        expect(structuredError(result).reason).toBe("PRIVACY_RESTRICTED");
        continue;
      }
      structuredData(result);
      aggregateResults.push(result);
    }
    assertAggregateMembershipOutput(aggregateResults.map((result) => (result as { structuredContent: unknown }).structuredContent));
    const aggregateText = JSON.stringify(aggregateResults);
    expect(aggregateText).not.toContain('\"chat_ids\":');
    expect(aggregateText).not.toContain("hello literal");
  });
});

describe("semantic search over MCP", () => {
  it.each(["stdio", "http"] as const)("returns verified same-chat evidence and attachment context over %s", async (transport) => {
    const fixture = trackFixture(createFixture());
    const writer = new Database(fixture.databasePath);
    try {
      for (const [id, chat, time, text] of [
        [30, 1, "2026-04-08T12:01:00Z", "A rainstorm started when we left the market"],
        [31, 1, "2026-04-08T12:02:00Z", null],
        [32, 1, "2026-04-08T12:04:00Z", "We found an umbrella in the trunk"],
        [33, 3, "2026-04-08T12:05:00Z", "That umbrella is broken"],
        [34, 1, "2026-04-07T12:05:00Z", "I left my umbrella on the shelf"],
      ] as const) {
        const date = appleNanoseconds(time);
        writer.prepare("INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service) VALUES (?,?,?,1,?,0,'iMessage')")
          .run(id, `wire-semantic-${id}`, text, date);
        writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state) VALUES (?,?,?,0)").run(chat, id, date);
      }
      writer.exec("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (31, 1)");
    } finally {
      writer.close();
    }

    const client = transport === "stdio"
      ? await connectStdio(["--database", fixture.databasePath, "--contacts", "none"], { NODE_OPTIONS: `--import=${semanticPreload}` })
      : await connectHttp(fixture.databasePath, undefined, ["--import", semanticPreload]);
    const args = { query: "How did we stay dry in the downpour?", date_from: "2026-04-08", date_to: "2026-04-08", timezone: "UTC" };
    const search = async (extra: Record<string, unknown> = {}) => structuredData(await callToolWithContract(client, {
      name: "search_messages_semantic", arguments: { ...args, ...extra },
    })) as {
      index_status: { state: string; last_successful_refresh: string | null };
      results: Array<{ chat_id: number; matched_messages: Array<{ message_id: number }>; context: Array<{ message_id: number; attachments?: Array<{ attachment_id: number }> }> }>;
    };
    const deadline = Date.now() + 5_000;
    let data = await search();
    while (data.index_status.state === "building" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      data = await search();
    }
    expect(data.index_status).toMatchObject({ state: "ready", last_successful_refresh: expect.any(String) });
    expect(data.results.flatMap((hit) => hit.matched_messages.map((event) => event.message_id)).sort((a, b) => a - b)).toEqual([30, 32, 33]);
    const scoped = await search({ chat_id: 1 });
    expect(scoped.results).toHaveLength(1);
    expect(scoped.results[0].matched_messages.map(({ message_id }) => message_id)).toEqual([30, 32]);
    expect(scoped.results[0].context).toEqual([expect.objectContaining({ message_id: 31, attachments: [expect.objectContaining({ attachment_id: 1 })] })]);
  });

  it("drops a newly unsent message and marks failed sends in semantic evidence", async () => {
    const fixture = trackFixture(createFixture());
    const writer = new Database(fixture.databasePath);
    try {
      const insert = writer.prepare(`INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service)
        VALUES (?,?,?,NULL,?,1,'iMessage')`);
      const joinMessage = writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date) VALUES (1,?,?)");
      for (const [id, time, text] of [
        [30, "2026-04-08T12:01:00Z", "The umbrella is in the trunk."],
        [31, "2026-04-08T12:02:00Z", "I found another umbrella under the seat."],
      ] as const) {
        const date = appleNanoseconds(time);
        insert.run(id, `wire-send-${id}`, text, date);
        joinMessage.run(id, date);
      }

      const client = await connectStdio(
        ["--database", fixture.databasePath, "--contacts", "none"],
        {},
        undefined,
        ["--import", semanticPreload],
      );
      const dates = { date_from: "2026-04-08", date_to: "2026-04-08", timezone: "UTC" };
      type Evidence = { message_id: number; send_failed?: boolean };
      const semantic = async () => structuredData(await callToolWithContract(client, {
        name: "search_messages_semantic",
        arguments: { query: "How did we stay dry in the downpour?", chat_id: 1, ...dates },
      })) as {
        index_status: { state: string };
        results: Array<{ matched_messages: Evidence[]; context: Evidence[] }>;
      };
      const keywordIds = async () => {
        const data = structuredData(await callToolWithContract(client, {
          name: "search_messages",
          arguments: { query: "umbrella", mode: "substring", ...dates },
        })) as { results: Evidence[] };
        return data.results.map(({ message_id }) => message_id).sort((a, b) => a - b);
      };

      expect(await keywordIds()).toEqual([30, 31]);
      await expect.poll(async () => {
        const result = await semantic();
        return {
          state: result.index_status.state,
          ids: result.results.flatMap((hit) => hit.matched_messages.map(({ message_id }) => message_id)),
        };
      }, { timeout: 5_000 }).toEqual({ state: "ready", ids: [30, 31] });

      // The summary can mark a message unsent even when there is no retraction
      // timestamp. Leave its old text in place to exercise search filtering.
      writer.prepare("UPDATE message SET date_edited = ?, message_summary_info = ? WHERE ROWID = 30")
        .run(appleNanoseconds("2026-04-08T12:03:00Z"), foundationUnsentSummary(1, [0]));
      writer.exec("UPDATE message SET error = 4, is_read = 1 WHERE ROWID = 31");

      expect(await keywordIds()).toEqual([31]);
      const result = await semantic();
      expect(result.results.flatMap((hit) => hit.matched_messages)).toEqual([
        expect.objectContaining({ message_id: 31, send_failed: true }),
      ]);
      expect(result.results.flatMap((hit) => hit.context.map(({ message_id }) => message_id))).not.toContain(30);
    } finally {
      writer.close();
    }
  });

  it("grounds a named subject across duplicate cards and keeps explicit sender filters", async () => {
    const fixture = trackFixture(createFixture());
    const addressBook = path.join(fixture.directory, "Library", "Application Support", "AddressBook");
    mkdirSync(addressBook, { recursive: true });
    const contacts = new Database(path.join(addressBook, "AddressBook-v22.abcddb"));
    try {
      contacts.exec(`
        CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER, Z_NAME TEXT);
        CREATE TABLE ZABCDRECORD (
          Z_PK INTEGER, Z_ENT INTEGER, ZUNIQUEID TEXT, ZLINKID TEXT, ZTITLE TEXT,
          ZFIRSTNAME TEXT, ZMIDDLENAME TEXT, ZLASTNAME TEXT, ZSUFFIX TEXT,
          ZORGANIZATION TEXT, ZNICKNAME TEXT
        );
        CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER TEXT);
        CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESS TEXT);
        INSERT INTO Z_PRIMARYKEY VALUES (1, 'ABCDContact');
        INSERT INTO ZABCDRECORD (Z_PK,Z_ENT,ZUNIQUEID,ZFIRSTNAME,ZLASTNAME,ZNICKNAME) VALUES
          (1,1,'synthetic-alex','Alex','Vale','Allie'), (2,1,'synthetic-rowan','Rowan','Vale',NULL),
          (3,1,'synthetic-alexandra','Alexandra','Lake',NULL),
          (4,1,'synthetic-alex-full','Alexandra','Vale',NULL);
        INSERT INTO ZABCDPHONENUMBER VALUES
          (1,'+1 (555) 000-0001'), (2,'+15550000002'), (3,'+15550000009'), (4,'+15550000001');
      `);
    } finally {
      contacts.close();
    }

    const writer = new Database(fixture.databasePath);
    try {
      const insert = writer.prepare(`INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service)
        VALUES (?,?,?,?,?,0,(SELECT service_name FROM chat WHERE ROWID=?))`);
      const joinMessage = writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state) VALUES (?,?,?,0)");
      for (const [id, chat, handle, time, text] of [
        [30, 3, 3, "2025-08-15T09:01:00Z", "The umbrella stand needs repairs."],
        [31, 5, 2, "2025-08-15T09:02:00Z", "The umbrella stand needs repairs."],
        [32, 3, 3, "2025-08-15T09:03:00Z", "Alexandra is running late."],
        [40, 4, 1, "2025-08-14T10:01:00Z", "The umbrella stand needs repairs."],
        [41, 4, 1, "2025-08-14T10:02:00Z", "Hang on"],
        [42, 4, 1, "2025-08-14T10:03:00Z", "Won't budge"],
        [43, 4, 1, "2025-08-14T10:04:00Z", "Got the wrench"],
        [44, 4, 1, "2025-08-14T10:05:00Z", "Wait"],
        [45, 4, 1, "2025-08-14T10:06:00Z", "Almost"],
        [46, 4, 1, "2025-08-14T10:07:00Z", "Here"],
        [47, 4, 1, "2025-08-14T10:08:00Z", null],
        [48, 4, 2, "2025-08-14T13:12:00Z", "Alex got it standing upright again after the rainstorm."],
        [49, 4, 1, "2025-08-14T13:13:00Z", "The umbrella stand is fixed and won't wobble again."],
        [50, 4, 1, "2025-08-20T10:01:00Z", "I put the kettle on."],
        [51, 4, 2, "2025-08-20T12:01:00Z", "Alex found the rainstorm lantern in the shed."],
        [52, 5, 2, "2025-08-20T12:02:00Z", "Alex found the rainstorm lantern in the shed."],
        // Two full vector windows separated by a bucket boundary, but close
        // enough that their live context pages overlap at the attachment.
        [60, 4, 1, "2025-08-21T10:19:00Z", "That downpour was loud."],
        [61, 4, 1, "2025-08-21T10:20:00Z", "Hang on."],
        [62, 4, 1, "2025-08-21T10:21:00Z", "Try the latch."],
        [63, 4, 1, "2025-08-21T10:22:00Z", "It's stuck."],
        [64, 4, 1, "2025-08-21T10:23:00Z", "I'll try again."],
        [65, 4, 1, "2025-08-21T10:24:00Z", "The shelf is clear."],
        [66, 4, 1, "2025-08-21T10:25:00Z", "I'll check the cabinet."],
        [67, 4, 1, "2025-08-21T10:26:00Z", "I found the rainstorm lantern."],
        [68, 4, 1, "2025-08-21T10:27:00Z", null],
        [69, 4, 1, "2025-08-21T10:30:00Z", "The downpour's getting louder."],
        [70, 4, 1, "2025-08-21T10:31:00Z", "I'll shut the window."],
        [71, 4, 1, "2025-08-21T10:32:00Z", "Try the button."],
        [72, 4, 1, "2025-08-21T10:33:00Z", "It needs batteries."],
        [73, 4, 1, "2025-08-21T10:34:00Z", "Check the top drawer."],
        [74, 4, 1, "2025-08-21T10:35:00Z", "These will fit."],
        [75, 4, 1, "2025-08-21T10:36:00Z", "I'll put them in."],
        [76, 4, 1, "2025-08-21T10:37:00Z", "The rainstorm lantern works."],
      ] as const) {
        const date = appleNanoseconds(time);
        insert.run(id, `wire-hybrid-${id}`, text, handle, date, chat);
        joinMessage.run(chat, id, date);
      }
      writer.exec("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (47,1), (68,1)");
    } finally {
      writer.close();
    }

    // The server only pairs Contacts with the account's Messages path. Scope
    // both account lookups, keeping the explicit fixture path as a second guard.
    const messagesDir = path.join(fixture.directory, "Library", "Messages");
    mkdirSync(messagesDir, { recursive: true });
    const databasePath = path.join(messagesDir, "chat.db");
    copyFileSync(fixture.databasePath, databasePath);
    const scopedHome = path.join(fixture.directory, "scope-synthetic-home.mjs");
    writeFileSync(scopedHome, `
      import { syncBuiltinESMExports } from "node:module";
      import os from "node:os";
      const fixtureHome = ${JSON.stringify(fixture.directory)};
      const userInfo = os.userInfo;
      os.homedir = () => fixtureHome;
      os.userInfo = (...args) => ({ ...userInfo(...args), homedir: fixtureHome });
      syncBuiltinESMExports();
    `);
    const client = await connectStdio(
      ["--database", databasePath, "--contacts", "live", "--privacy", "full"],
      { IMESSAGE_WARM_SEARCH: "1", IMESSAGE_CACHE: "0" },
      undefined,
      ["--import", scopedHome, "--import", semanticPreload],
    );
    const readStatus = async () => structuredData(await callToolWithContract(client, {
      name: "server_status", arguments: {},
    }));
    await expect.poll(readStatus, { timeout: 10_000 }).toMatchObject({
      contacts: { state: "available", count: 4 },
      semantic_index: { state: "ready" },
    });
    const { index_state: keyword, semantic_index: semantic } = await readStatus() as {
      index_state: { memory_used_bytes: number; memory_limit_bytes: number; memory_used_mb: number; memory_limit_mb: number };
      semantic_index: { index_bytes: number; index_mb: number };
    };
    expect(keyword.memory_used_bytes).toBeGreaterThan(0);
    expect(semantic.index_bytes).toBeGreaterThan(0);
    expect(keyword.memory_used_mb).toBe(Number((keyword.memory_used_bytes / 1_000_000).toFixed(1)));
    expect(keyword.memory_limit_mb).toBe(Number((keyword.memory_limit_bytes / 1_000_000).toFixed(1)));
    expect(semantic.index_mb).toBe(Number((semantic.index_bytes / 1_000_000).toFixed(1)));
    const contact = structuredData(await callToolWithContract(client, {
      name: "resolve_contact", arguments: { query: "+15550000001" },
    }));
    expect(contact).toMatchObject({
      status: "unique",
      contact: { name: "Alexandra Vale", match: "exact_handle" },
    });

    type SearchEvent = {
      message_id: number;
      timestamp: string;
      sender: { name: string | null };
      attachments?: Array<{ attachment_id: number }>;
    };
    const search = async (args: Record<string, unknown>) => structuredData(await callToolWithContract(client, {
      name: "search_messages_semantic", arguments: args,
    })) as {
      results: Array<{ chat_id: number; matched_messages: SearchEvent[]; context: SearchEvent[] }>;
    };
    const result = await search({ query: "Did Alexandra ever repair the umbrella stand?" });
    expect(result.results[0]?.chat_id).toBe(4);
    const evidenceIds = result.results.flatMap((hit) => hit.matched_messages.map((event) => event.message_id));
    expect(evidenceIds.filter((id) => id >= 30 && id <= 32)).toEqual([]);
    const target = result.results.filter((hit) => hit.chat_id === 4);
    expect(target.flatMap((hit) => hit.matched_messages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ message_id: 40, sender: expect.objectContaining({ name: "Alexandra Vale" }) }),
      expect.objectContaining({ message_id: 48, sender: expect.objectContaining({ name: "Rowan Vale" }) }),
      expect.objectContaining({ message_id: 49, sender: expect.objectContaining({ name: "Alexandra Vale" }) }),
    ]));
    const burst = target.find((hit) => hit.matched_messages.some((event) => event.message_id === 40))!;
    expect([...burst.matched_messages, ...burst.context].map((event) => event.message_id))
      .toEqual(expect.arrayContaining([41, 42, 43, 44, 45, 46]));
    expect(burst.context).toEqual(expect.arrayContaining([
      expect.objectContaining({ message_id: 47, attachments: [expect.objectContaining({ attachment_id: 1 })] }),
    ]));
    for (const hit of result.results) {
      expect(hit.matched_messages.length + hit.context.length).toBeLessThanOrEqual(15);
      for (const events of [hit.matched_messages, hit.context]) {
        const times = events.map(({ timestamp }) => Date.parse(timestamp));
        expect(times).toEqual([...times].sort((a, b) => a - b));
      }
    }

    const reportQuery = {
      query: "Did Allie find the rainstorm lantern?", date_from: "2025-08-20", date_to: "2025-08-20", timezone: "UTC",
    };
    const reports = await search(reportQuery);
    expect(reports.results.map((hit) => hit.chat_id)).toEqual([4]);
    expect(reports.results[0]?.matched_messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ message_id: 51, sender: expect.objectContaining({ name: "Rowan Vale" }) }),
    ]));

    const strict = await search({ ...reportQuery, contact: "Alex Vale" });
    expect(strict.results).toEqual([]);
    const otherChat = await search({ ...reportQuery, chat_id: 5 });
    expect(otherChat.results).toEqual([]);

    const capped = await search({ ...reportQuery, date_from: "2025-08-21", date_to: "2025-08-21" });
    expect(capped.results.map((hit) => hit.chat_id)).toEqual([4]);
    const [merged] = capped.results;
    const matchedIds = merged.matched_messages.map(({ message_id }) => message_id);
    const contextIds = merged.context.map(({ message_id }) => message_id);
    expect(matchedIds).toHaveLength(8);
    expect(matchedIds).toEqual(expect.arrayContaining([67, 76]));
    expect(matchedIds).toEqual([...matchedIds].sort((a, b) => a - b));
    expect(contextIds).toEqual([...contextIds].sort((a, b) => a - b));
    const eventIds = [...matchedIds, ...contextIds];
    expect(eventIds.length).toBeLessThanOrEqual(15);
    expect(new Set(eventIds).size).toBe(eventIds.length);
    expect(merged.context).toEqual(expect.arrayContaining([
      expect.objectContaining({ message_id: 68, attachments: [expect.objectContaining({ attachment_id: 1 })] }),
    ]));
  });
});

// ---------------------------------------------------------------------------
// 3. Former attachment tool
// ---------------------------------------------------------------------------

it.each(["stdio", "http"] as const)("rejects cached get_attachment calls over %s", async (transport) => {
  const fixture = trackFixture(createFixture());
  const client = transport === "http"
    ? await connectHttp(fixture.databasePath)
    : await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

  await expect(client.callTool({ name: "get_attachment", arguments: { attachment_id: 1 } }))
    .rejects.toThrow("Tool get_attachment not found");
});

// ---------------------------------------------------------------------------
// 4. sync_messages: cursor, then a message_created change after an append
// ---------------------------------------------------------------------------

describe("sync_messages", () => {
  it("returns a cursor on the first call, then reports a message_created change after a message is appended", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const first = structuredData(await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50 } })) as { cursor: string };
    expect(first.cursor).toMatch(/^im3_sync_/u);

    const writer = new Database(fixture.databasePath);
    try {
      const date = appleNanoseconds("2026-03-11T00:00:00Z");
      writer.prepare(
        "INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service) VALUES (500,'sync-e2e-append','fresh e2e message',1,?,0,'iMessage')",
      ).run(date);
      writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state) VALUES (1,500,?,0)").run(date);
    } finally {
      writer.close();
    }

    const second = structuredData(
      await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50, cursor: first.cursor } }),
    ) as { changes: Array<Record<string, unknown>> };
    const created = second.changes.find((change) => change.change_type === "message_created" && change.message_id === 500);
    expect(created, "expected a message_created change for the appended message").toBeDefined();
    expect(created!.text).toBe("fresh e2e message");
  });

  // The runtime has always logged deletions; the published output schema did
  // not list message_deleted, so the SDK rejected the whole batch and the
  // cursor could never move past it.
  it("reports a message_deleted change through the published output schema", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const first = structuredData(await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50 } })) as { cursor: string };

    const writer = new Database(fixture.databasePath);
    try {
      writer.prepare("DELETE FROM chat_message_join WHERE message_id = 2").run();
      writer.prepare("DELETE FROM message WHERE ROWID = 2").run();
    } finally {
      writer.close();
    }

    const second = structuredData(
      await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50, cursor: first.cursor } }),
    ) as { changes: Array<Record<string, unknown>> };
    expect(second.changes).toContainEqual(expect.objectContaining({ change_type: "message_deleted", message_id: 2 }));
  });
});

// ---------------------------------------------------------------------------
// 5. resources
// ---------------------------------------------------------------------------

describe("resources", () => {
  it("reads imessage://conversations and a templated imessage://conversations/{chat_id}", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const list = await client.readResource({ uri: "imessage://conversations" });
    expect(list.contents[0]?.mimeType).toBe("application/json");
    const listParsed = JSON.parse(list.contents[0]?.text as string) as { data: { conversations: Array<{ chat_id: number }> } };
    expect(Array.isArray(listParsed.data.conversations)).toBe(true);
    expect(listParsed.data.conversations.length).toBeGreaterThan(0);
    const chatId = listParsed.data.conversations[0].chat_id;

    const one = await client.readResource({ uri: `imessage://conversations/${chatId}` });
    expect(one.contents[0]?.mimeType).toBe("application/json");
    const oneParsed = JSON.parse(one.contents[0]?.text as string) as { data: { events: unknown[] } };
    expect(Array.isArray(oneParsed.data.events)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. invalid arguments: isError INVALID_INPUT, not a protocol error
// ---------------------------------------------------------------------------

describe("invalid input", () => {
  it("returns an isError result with reason INVALID_INPUT instead of a protocol-level error", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    const error = structuredError(await callToolWithContract(client, { name: "server_status", arguments: { unknown_field: true } }));
    expect(error.reason).toBe("INVALID_INPUT");
  });
});

// ---------------------------------------------------------------------------
// 7. unreadable database: stays connected, reports the fix, recovers in place
// ---------------------------------------------------------------------------

describe("unreadable database", () => {
  it("stays connected, reports the fix, and recovers once the database becomes readable, with no restart", async () => {
    const fixture = trackFixture(createFixture());
    const directory = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-mcp-e2e-unreadable-")));
    const databasePath = path.join(directory, "chat.db");
    const client = await connectStdio(["--database", databasePath, "--contacts", "none"]);

    const failed = await callToolWithContract(client, { name: "list_conversations", arguments: { limit: 5 } });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toMatch(/was not found/u);

    copyFileSync(fixture.databasePath, databasePath);

    const recovered = await callToolWithContract(client, { name: "list_conversations", arguments: { limit: 5 } });
    expect(recovered.isError, "the next call after the database becomes readable must succeed without a restart").toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 8. HTTP transport: auth/origin gating before body parsing, authenticated MCP
// ---------------------------------------------------------------------------

describe("http transport", () => {
  it.each([
    { bind: undefined, host: "127.0.0.1" },
    { bind: "0.0.0.0", host: "0.0.0.0" },
  ])("binds $host, checks the token and authority before parsing, and serves an authenticated client", async ({ bind, host }) => {
    const fixture = trackFixture(createFixture());
    const port = await freePort(host);
    const token = randomToken();
    const tokenFile = path.join(fixture.directory, "http-token");
    writeFileSync(tokenFile, token, { mode: 0o600 });

    const args = [
      binPath,
      "--transport", "http",
      "--port", String(port),
      "--database", fixture.databasePath,
      "--contacts", "none",
      ...(bind ? ["--bind", bind] : []),
    ];
    const options = {
      cwd: serverRoot,
      env: baseEnv({
        IMESSAGE_API_TOKEN: undefined,
        IMESSAGE_API_TOKEN_FILE: tokenFile,
        IMESSAGE_ALLOWED_HOSTS: "127.0.0.1,mini.example",
        IMESSAGE_ALLOWED_ORIGINS: "client.example",
        IMESSAGE_PRIVACY: undefined,
      }),
    };
    const child = trackChild(spawn(process.execPath, args, { ...options, stdio: ["ignore", "ignore", "pipe"] }));
    expect(await waitForHttpReady(child)).toMatchObject({ host, port, privacy: "redacted" });

    if (bind) {
      const conflict = spawnSync(process.execPath, args, { ...options, encoding: "utf8", timeout: 15_000 });
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toContain(`HTTP transport could not bind ${host}:${port}`);
    }

    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    // The Fetch implementation controls Host. Send the test header via node:http.
    const malformedRequest = (headers: Record<string, string> = {}) => new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
      }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.once("error", reject);
      request.end("{ this is not valid json");
    });
    const authorization = `Bearer ${token}`;
    expect(await malformedRequest()).toBe(401);
    expect(await malformedRequest({ authorization: `Bearer ${randomToken()}` })).toBe(401);
    expect(await malformedRequest({ authorization, host: "foreign.example" })).toBe(403);
    expect(await malformedRequest({ authorization, origin: "https://foreign.example" })).toBe(403);
    expect(await malformedRequest({ authorization, host: "mini.example", origin: "https://client.example" })).toBe(400);
    for (const attachmentPath of ["/mcp/attachment", "/mcp/attachment/stream"]) {
      const redactedDownload = await fetch(new URL(attachmentPath, url), { method: "POST", headers: { authorization } });
      expect(redactedDownload.status).toBe(403);
      expect(await redactedDownload.json()).toEqual({ error: "full_privacy_required" });
    }

    const transport = new StreamableHTTPClientTransport(url, {
      authProvider: { token: async () => token },
    });
    const client = trackClient(new Client({ name: "imessage-mcp-e2e-http", version: "1.0.0" }));
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
    const semantic = await callToolWithContract(client, {
      name: "search_messages_semantic", arguments: { query: "a synthetic paraphrase" },
    });
    expect(structuredError(semantic).reason).toBe("PRIVACY_RESTRICTED");
  });

  it("streams originals only from the authorized live test archive and rejects unavailable files", async () => {
    const fixture = trackFixture(createFixture());
    const messages = path.join(fixture.directory, "Library", "Messages");
    const attachments = path.join(messages, "Attachments");
    mkdirSync(attachments, { recursive: true });
    const live = path.join(messages, "chat.db");
    copyFileSync(fixture.databasePath, live);
    const photo = path.join(attachments, "photo.png");
    const outside = path.join(fixture.directory, "private.bin");
    const tooLarge = path.join(attachments, "huge.bin");
    const video = path.join(attachments, "video.mp4");
    const directMaximum = path.join(attachments, "direct-maximum.bin");
    writeFileSync(photo, "synthetic attachment bytes");
    writeFileSync(outside, "should never be downloaded");
    symlinkSync(outside, path.join(attachments, "outside.bin"));
    writeFileSync(tooLarge, "");
    truncateSync(tooLarge, 150_000_000);
    writeFileSync(video, "");
    truncateSync(video, 5 * 1024 * 1024);
    writeFileSync(directMaximum, "");
    truncateSync(directMaximum, 5_000_000_000);
    const writer = new Database(live);
    try {
      writer.exec(`
        UPDATE attachment SET filename = '~/Library/Messages/Attachments/photo.png', transfer_name = 'photo-é.png' WHERE ROWID = 1;
        INSERT INTO attachment(ROWID,guid,filename) VALUES
          (2,'outside','~/Library/Messages/Attachments/outside.bin'),
          (3,'large','~/Library/Messages/Attachments/huge.bin'),
          (4,'missing','~/Library/Messages/Attachments/missing.bin'),
          (5,'orphan','~/Library/Messages/Attachments/photo.png'),
          (6,'video','~/Library/Messages/Attachments/video.mp4'),
          (7,'maximum','~/Library/Messages/Attachments/direct-maximum.bin');
        INSERT INTO message_attachment_join(message_id,attachment_id) VALUES (7,2),(7,3),(7,4),(7,6),(7,7);
      `);
    } finally {
      writer.close();
    }
    // Redirect the OS account home inside this child only to exercise the genuine live route with synthetic data.
    const preload = `import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module';
      const original = os.userInfo;
      os.userInfo = (...args) => ({ ...original(...args), homedir: process.env.IMESSAGE_TEST_HOME });
      syncBuiltinESMExports();`;
    const port = await freePort();
    const token = randomToken();
    const child = trackChild(spawn(process.execPath, [
      "--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`, binPath,
      "--transport", "http", "--port", String(port), "--contacts", "none", "--privacy", "full",
    ], {
      cwd: serverRoot,
      env: baseEnv({ IMESSAGE_TEST_HOME: fixture.directory, IMESSAGE_API_TOKEN: token, IMESSAGE_DB: undefined }),
      stdio: ["ignore", "ignore", "pipe"],
    }));
    await waitForHttpReady(child);
    const endpoint = `http://127.0.0.1:${port}/mcp/attachment`;
    const download = (attachment_id: number, {
      direct = false, headers = {}, variant = "original", reference,
    }: { direct?: boolean; headers?: Record<string, string>; variant?: string; reference?: string } = {}) => {
      return fetch(direct ? `${endpoint}/stream` : endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify({ attachment_id, variant, reference }),
      });
    };
    const denied = await download(1, { headers: { authorization: "" } });
    expect(denied.status).toBe(401);
    await denied.text();
    const blockedOrigin = await download(1, { headers: { origin: "https://foreign.example" } });
    expect(blockedOrigin.status).toBe(403);
    await blockedOrigin.text();
    const response = await download(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''photo-%C3%A9.png");
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength("synthetic attachment bytes")));
    expect(await response.text()).toBe("synthetic attachment bytes");
    const audioPreview = await download(1, { variant: "audio-preview" });
    expect(audioPreview.status).toBe(415);
    expect(await audioPreview.json()).toEqual({ error: "attachment_preview_unavailable" });
    const unauthorizedAudioPreview = await download(1, { variant: "audio-preview", headers: { authorization: "" } });
    expect(unauthorizedAudioPreview.status).toBe(401);
    await unauthorizedAudioPreview.json();
    const largeResponse = await download(6);
    expect(largeResponse.status).toBe(200);
    expect(largeResponse.headers.get("content-type")).toBe("video/mp4");
    expect((await largeResponse.arrayBuffer()).byteLength).toBe(5 * 1024 * 1024);
    for (const [id, status, reason] of [[2, 404, "attachment_not_found"], [3, 413, "attachment_too_large"],
      [4, 404, "attachment_not_downloaded"], [5, 404, "attachment_not_found"]] as const) {
      const unavailable = await download(id);
      expect(unavailable.status).toBe(status);
      expect(await unavailable.json()).toEqual({ error: reason });
    }
    const unauthorizedInspection = await download(3, { direct: true, headers: { authorization: "" }, variant: "inspect" });
    expect(unauthorizedInspection.status).toBe(401);
    await unauthorizedInspection.json();
    const outsideInspection = await download(2, { direct: true, variant: "inspect" });
    expect(outsideInspection.status).toBe(404);
    await outsideInspection.json();
    const inspection = await download(3, { direct: true, variant: "inspect" });
    expect(inspection.status).toBe(200);
    const largeFile = await inspection.json();
    expect(largeFile).toEqual({ size: 150_000_000, reference: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    const forbiddenPreview = await download(1, { direct: true, variant: "preview" });
    expect(forbiddenPreview.status).toBe(400);
    await forbiddenPreview.json();
    const missingReference = await download(1, { direct: true });
    expect(missingReference.status).toBe(400);
    await missingReference.json();
    const photoInspection = await download(1, { direct: true, variant: "inspect" });
    expect(photoInspection.status).toBe(200);
    const { reference: photoReference } = await photoInspection.json();
    const directOriginal = await download(1, { direct: true, reference: photoReference });
    expect(directOriginal.status).toBe(200);
    expect(directOriginal.headers.get("accept-ranges")).toBe("bytes");
    expect(await directOriginal.text()).toBe("synthetic attachment bytes");
    const maximumInspection = await download(7, { direct: true, variant: "inspect" });
    expect(maximumInspection.status).toBe(200);
    const { reference: maximumReference, size: maximumSize } = await maximumInspection.json();
    expect(maximumSize).toBe(5_000_000_000);
    const partial = await download(7, { direct: true, reference: maximumReference, headers: { range: "bytes=4999999997-" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe("bytes 4999999997-4999999999/5000000000");
    expect(partial.headers.get("content-length")).toBe("3");
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(new Uint8Array(3));
    const invalidRange = await download(7, { direct: true, reference: maximumReference, headers: { range: "bytes=5000000000-" } });
    expect(invalidRange.status).toBe(416);
    expect(invalidRange.headers.get("content-range")).toBe("bytes */5000000000");
    expect(await invalidRange.json()).toEqual({ error: "attachment_range_unsatisfiable" });
    truncateSync(directMaximum, 5_000_000_001);
    const overMaximum = await download(7, { direct: true, variant: "inspect" });
    expect(overMaximum.status).toBe(413);
    expect(await overMaximum.json()).toEqual({ error: "attachment_too_large" });
    const replacement = path.join(attachments, "replacement.png");
    writeFileSync(replacement, "synthetic attachment bytez");
    renameSync(replacement, photo);
    const changed = await download(1, { direct: true, reference: photoReference });
    expect(changed.status).toBe(404);
    expect(await changed.json()).toEqual({ error: "attachment_not_found" });
    const retraction = new Database(live);
    try {
      retraction.exec("UPDATE message SET date_retracted = 1 WHERE ROWID = 7");
    } finally {
      retraction.close();
    }
    const removed = await download(1);
    expect(removed.status).toBe(404);
    expect(await removed.json()).toEqual({ error: "attachment_not_found" });
    const removedLink = await download(3, { direct: true, reference: largeFile.reference });
    expect(removedLink.status).toBe(404);
    expect(await removedLink.json()).toEqual({ error: "attachment_not_found" });
  });

  it.each(["::", "localhost", "192.0.2.1", "127.0.0.1:3000"])("rejects invalid bind address %s", (address) => {
    const rejected = spawnSync(process.execPath, [binPath, "--transport", "http", "--bind", address], {
      cwd: serverRoot, env: baseEnv(), encoding: "utf8", timeout: 15_000,
    });
    expect(rejected.status).toBe(1);
    expect(JSON.parse(rejected.stderr)).toMatchObject({ reason: "INVALID_INPUT", message: "bind address must be 127.0.0.1 or 0.0.0.0" });
  });
});

function randomToken(): string {
  // 32 random bytes as base64url is exactly 43 characters, matching what
  // IMESSAGE_API_TOKEN requires (>= 32 bytes) and what an operator would
  // generate for real.
  return randomBytes(32).toString("base64url");
}

// ---------------------------------------------------------------------------
// 9. Node version floor
// ---------------------------------------------------------------------------

describe("node version floor", () => {
  // An explicit binary makes the rejection check deterministic on local and CI hosts.
  const configuredOldNode = process.env.IMESSAGE_E2E_OLD_NODE_BINARY;
  const oldNodeBinary = configuredOldNode ?? path.join(homedir(), ".nvm", "versions", "node", "v22.22.3", "bin", "node");
  if (configuredOldNode !== undefined && (!path.isAbsolute(configuredOldNode) || !existsSync(configuredOldNode))) {
    throw new Error("IMESSAGE_E2E_OLD_NODE_BINARY must name an existing absolute Node binary");
  }
  const hasOldNode = existsSync(oldNodeBinary);
  const testName = hasOldNode
    ? "refuses to run on Node older than 24.16"
    : `refuses to run on Node older than 24.16 (skipped: no Node binary at ${oldNodeBinary})`;

  it.skipIf(!hasOldNode)(testName, () => {
    const version = spawnSync(oldNodeBinary, ["--version"], { encoding: "utf8" });
    expect(version.error).toBeUndefined();
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toMatch(/^v22\./u);
    const result = spawnSync(oldNodeBinary, [binPath, "--version"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/needs Node 24\.16/u);
  });
});

// ---------------------------------------------------------------------------
// 10. Older protocol clients
//
// The task asked to first check whether the v1 `@modelcontextprotocol/sdk`
// package is installable offline from the npm cache, and if so avoid
// installing it and instead check whether the v2 client can pin an older
// protocolVersion. Rather than probing the npm cache (which would still risk
// a network round trip and leaves stray files if it succeeds), this reads
// node_modules/@modelcontextprotocol/client directly: `ClientOptions` (an
// alias of `ProtocolOptions`) exposes `supportedProtocolVersions: string[]`,
// and `Client.connect()`'s plain-legacy path offers `legacyProtocolVersions
// (this._supportedProtocolVersions)[0]` as the `initialize` request's
// `protocolVersion`. Pinning `supportedProtocolVersions: ["2025-06-18"]`
// therefore makes a real v2 client negotiate exactly that older wire version
// with no dependency installed at all, which is a strictly better test than
// installing the abandoned v1 package.
// ---------------------------------------------------------------------------

describe("older protocol version clients", () => {
  it("accepts a client pinned to protocol version 2025-06-18 and lists tools", async () => {
    const fixture = trackFixture(createFixture());
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [binPath, "--database", fixture.databasePath, "--contacts", "none"],
      cwd: serverRoot,
      env: baseEnv(),
      stderr: "pipe",
    });
    const client = trackClient(new Client(
      { name: "imessage-mcp-e2e-legacy-protocol", version: "1.0.0" },
      { supportedProtocolVersions: ["2025-06-18"] },
    ));
    await client.connect(transport);
    expect(client.getNegotiatedProtocolVersion?.()).toBe("2025-06-18");
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
  });
});

// ---------------------------------------------------------------------------
// 11. Concurrency while the first build runs in the background
// ---------------------------------------------------------------------------

describe("concurrency during the first search-index build", () => {
  it.each(["background", "cold search"] as const)("answers an uncached conversation request during a held %s build, then completes the index", async (start) => {
    const fixture = trackFixture(createFixture());
    const writer = new Database(fixture.databasePath);
    try {
      const insertMessage = writer.prepare(
        "INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service) VALUES (@rowid,@guid,@text,1,@date,0,'iMessage')",
      );
      const insertJoin = writer.prepare(
        "INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state) VALUES (1,@rowid,@date,0)",
      );
      const base = appleNanoseconds("2026-04-01T00:00:00Z");
      const insertAll = writer.transaction(() => {
        for (let i = 0; i < 60_000; i += 1) {
          const rowid = 200_000 + i;
          const date = base + i * 1_000_000_000;
          insertMessage.run({ rowid, guid: `bulk-${i}`, text: `bulk message ${i}`, date });
          insertJoin.run({ rowid, date });
        }
      });
      insertAll();
    } finally {
      writer.close();
    }

    const gate = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-mcp-index-gate-")));
    const preload = fileURLToPath(new URL("./fixtures/hold-index-build.mjs", import.meta.url));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", preload, binPath, "--database", fixture.databasePath, "--contacts", "none"],
      cwd: serverRoot,
      env: baseEnv({
        IMESSAGE_WARM_SEARCH: start === "background" ? "1" : "0",
        IMESSAGE_E2E_SERVER_ROOT: serverRoot,
        IMESSAGE_E2E_INDEX_GATE: gate,
      }),
      stderr: "pipe",
    });
    const client = trackClient(new Client({ name: "imessage-mcp-e2e-index-overlap", version: "1.0.0" }));
    await client.connect(transport);
    const indexState = async () => (structuredData(await callToolWithContract(client,
      { name: "server_status", arguments: {} }, { timeout: 5_000 },
    )) as { index_state: { state: string } }).index_state.state;
    const searchLastMessage = () => callToolWithContract(client, {
      name: "search_messages", arguments: { query: "bulk message 59999", mode: "exact" },
    });
    // With warmup off, search is the very first tool call. With it on, a
    // status response triggers warmup. Both must pause at the real build gate.
    const coldSearch = start === "cold search" ? searchLastMessage() : undefined;
    void coldSearch?.catch(() => undefined);
    if (!coldSearch) await indexState();
    try {
      await expect.poll(() => existsSync(path.join(gate, "entered")), { timeout: 10_000 }).toBe(true);
      expect(await indexState()).toBe("building");

      // A date filter bypasses the conversation cache. Validate the fixture
      // chat and check that the index is still building after a real query.
      const started = performance.now();
      const listed = await callToolWithContract(client, {
        name: "list_conversations", arguments: { limit: 10, date_from: "2000-01-01" },
      }, { timeout: 5_000 });
      const elapsed = performance.now() - started;
      expect(structuredData(listed).conversations).toEqual(expect.arrayContaining([expect.objectContaining({ chat_id: 1 })]));
      expect(elapsed, "list_conversations must stay fast while the index builds").toBeLessThan(2_000);
      expect(await indexState()).toBe("building");
    } finally {
      writeFileSync(path.join(gate, "released"), "");
    }

    await expect.poll(indexState, { timeout: 20_000 }).toBe("ready");
    const search = structuredData(await (coldSearch ?? searchLastMessage()));
    expect(search.results).toEqual([expect.objectContaining({ message_id: 259_999, chat_ids: [1] })]);
  }, 60_000);

  it("keeps invalid input cold and preserves strict / partial search on a damaged archive", async () => {
    const fixture = trackFixture(createFixture());
    const db = new Database(fixture.databasePath);
    try {
      db.prepare("UPDATE message SET text=NULL, attributedBody=? WHERE ROWID=1").run(Buffer.from("malformed search body"));
      db.prepare("UPDATE chat SET display_name='Partial Search Match' WHERE ROWID IN (1, 2)").run();
    } finally {
      db.close();
    }
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    const run = (args: Record<string, unknown>) => callToolWithContract(client, { name: "search_messages", arguments: args });
    const invalid = await run({ query: "   " });
    expect(structuredError(invalid).reason).toBe("INVALID_INPUT");
    const before = structuredData(await callToolWithContract(client, { name: "server_status", arguments: {} }));
    expect(before.index_state).toMatchObject({ state: "cold", indexed_messages: 0 });

    const args = { query: "Partial Search Match", mode: "exact", scopes: ["conversation_names"] };
    const strict = await run(args);
    expect(structuredError(strict).reason).toBe("DECODE_FAILED");
    const partial = await run({ ...args, allow_partial: true });
    expect(structuredData(partial).results).toEqual(expect.arrayContaining([
      expect.objectContaining({ message_id: 1, row_status: "partial" }),
    ]));
    expect(partial.structuredContent).toMatchObject({
      warnings: expect.arrayContaining([expect.objectContaining({ code: "DECODE_FAILED", skipped_count: 1 })]),
    });
  });
});

// ---------------------------------------------------------------------------
// 12. Claude Desktop bundle (.mcpb)
// ---------------------------------------------------------------------------

describe("mcpb bundle", () => {
  const bundlePath = path.join(repoRoot, "dist-mcpb", "imessage-mcp.mcpb");
  const hasBundle = existsSync(bundlePath);
  // CI and release set this after build:mcpb, so a missing bundle fails there
  // instead of skipping.
  if (!hasBundle && process.env.IMESSAGE_E2E_REQUIRE_BUNDLE === "1") {
    throw new Error(`IMESSAGE_E2E_REQUIRE_BUNDLE is set but ${bundlePath} does not exist`);
  }
  const testName = hasBundle
    ? "unzips cleanly, ships only reviewed native dependencies, and reads a shared-membership archive at every privacy default"
    : `unzips cleanly, ships no native binaries or sources, and reads a shared-membership archive at every privacy default (skipped: no bundle at ${bundlePath}; run npm run build:mcpb first)`;

  it.skipIf(!hasBundle)(testName, async () => {
    const fixture = trackFixture(createFixture());
    addSharedMembership(fixture.databasePath);
    const root = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-mcp-e2e-bundle-")));
    execFileSync("unzip", ["-q", bundlePath, "-d", root]);

    expect(existsSync(path.join(root, "manifest.json"))).toBe(true);
    expect(existsSync(path.join(root, "bin"))).toBe(true);
    expect(existsSync(path.join(root, "dist"))).toBe(true);
    expect(listFilesRecursive(path.join(root, "skills")).sort()).toEqual(
      SKILL_NAMES.map((name) => path.join(name, "SKILL.md")),
    );
    expect(existsSync(path.join(root, "node_modules", "@modelcontextprotocol"))).toBe(true);
    expect(existsSync(path.join(root, "src")), "bundle must not carry sources").toBe(false);
    expect(existsSync(path.join(root, "tests")), "bundle must not carry tests").toBe(false);

    const allFiles = listFilesRecursive(root);
    expect(allFiles.some((file) => file.includes("better-sqlite3")), "bundle must not carry better-sqlite3").toBe(false);
    execFileSync(process.execPath, [path.join(repoRoot, "scripts", "check-native-dependencies.mjs"), root, "--desktop"]);
    if (process.arch === "arm64") {
      execFileSync(process.execPath, ["--input-type=module", "-e", `
        import { DatabaseSync } from 'node:sqlite';
        import { load } from 'sqlite-vec';
        await import('@huggingface/transformers');
        const db = new DatabaseSync(':memory:', { allowExtension: true });
        load(db);
        db.prepare('SELECT vec_version()').get();
        db.close();
      `], { cwd: root, env: { ...process.env, NODE_PATH: "", ORT_DISABLE_TELEMETRY: "1" } });
    }

    interface Manifest {
      server: { entry_point: string; mcp_config: { command: string; args: string[] } };
      user_config: Record<string, { type: string; default?: string | boolean }>;
    }
    const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8")) as Manifest;
    const defaults = Object.fromEntries(
      Object.entries(manifest.user_config).map(([key, setting]) => [key, String(setting.default)]),
    );

    const resolvePlaceholders = (value: string, userConfig: Record<string, string>): string =>
      value
        .replaceAll("${__dirname}", root)
        .replace(/\$\{user_config\.([A-Za-z0-9_]+)\}/gu, (_match, key: string) => userConfig[key] ?? "");

    for (const privacy of ["full", "redacted", "aggregate"] as const) {
      const userConfig = { ...defaults, privacy, contacts: "none" };
      const args = manifest.server.mcp_config.args.map((value) => resolvePlaceholders(value, userConfig));
      const transport = new StdioClientTransport({
        command: manifest.server.mcp_config.command,
        args: [...args, "--database", fixture.databasePath, "--contacts", "none"],
        cwd: root,
        env: baseEnv({ NODE_OPTIONS: `--import=${semanticPreload}` }),
        stderr: "pipe",
      });
      const client = trackClient(new Client({ name: "imessage-mcp-e2e-bundle", version: "1.0.0" }));
      await client.connect(transport);
      if (privacy === "full") await assertWorkflowSkills(client, root, false);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
      for (const [name, args] of membershipCalls()) {
        const result = await callToolWithContract(client, { name, arguments: args });
        if (name === "search_messages_semantic" && privacy !== "full") {
          expect(structuredError(result).reason).toBe("PRIVACY_RESTRICTED");
        } else {
          const data = structuredData(result);
          if (name === "server_status") {
            expect(data.conversation_membership).toEqual({
              state: "available", total_messages: 20, joined_messages: 20, shared_messages: 1, unlinked_messages: 0,
            });
          }
          if (name === "search_messages" && privacy !== "aggregate") assertSharedSearch(data);
        }
        if (privacy === "aggregate") assertAggregateMembershipOutput(result.structuredContent);
      }
      await client.close();
      openClients.splice(openClients.indexOf(client), 1);
    }
  });
});


describe("strict client recovery (#79)", () => {
  it("validates actual tool errors without hiding their reason or recovery hint", async () => {
    const fixture = trackFixture(createFixture());
    const db = new Database(fixture.databasePath);
    db.exec("UPDATE chat SET display_name='Synthetic Twin' WHERE ROWID IN (3,4)");
    db.close();
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    const tools = (await client.listTools()).tools;
    for (const tool of tools) {
      const result = await callToolWithContract(client, { name: tool.name, arguments: { unknown_field: true } });
      expect(result.isError, tool.name).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { reason: "INVALID_INPUT" } });
    }
    const result = await callToolWithContract(client, { name: "get_conversation", arguments: { query: "Synthetic Twin", limit: 5 } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { reason: "AMBIGUOUS_CONTACT" } });
    expect(JSON.stringify(result.content)).toContain("call list_conversations");
  });
});
