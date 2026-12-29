import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ACTIVITY_LIMIT, createActivityLogger } from "../src/activity.js";
import { openStore } from "../src/store.js";
import { databaseTest, testDatabase } from "./postgres.js";

const EMAIL = "example@relay.example";
const OTHER = "other@relay.example";
const BACKEND_URL = "https://mac.example/mcp";
const BACKEND_TOKEN = "synthetic-mac-token-distinct-from-payload";
const LOGIN = { email: EMAIL, issuer: "https://duo.example", subject: "synthetic-user" };

test("bounds shared recent activity and keeps only allowlisted metadata", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const key = randomBytes(32);
  const firstPool = newPool();
  const first = await openStore(firstPool, key);
  const second = await openStore(newPool(), key);
  t.after(() => Promise.all([first.close(), second.close()]));
  const output = [];
  const logger = createActivityLogger({ store: first, log: entry => output.push(entry) });
  const otherLogger = createActivityLogger({ store: second, log: entry => output.push(entry) });

  for (let index = 0; index < ACTIVITY_LIMIT; index++) {
    const writer = index % 2 ? otherLogger : logger;
    writer.log({ event: "mcp_request", result: "ok", status: 200, messagesReturned: 2 });
  }
  await Promise.all([logger.drain(), otherLogger.drain()]);
  logger.log({ event: "mcp_request", result: BACKEND_TOKEN, body: "synthetic message" });
  logger.log({
    event: "mcp_request", result: "upstream_timeout", status: 504, durationMs: 95_000,
    warning: "backend_http", email: EMAIL, accountId: "example-id", token: BACKEND_TOKEN, body: "synthetic message",
    code: "backend_response_timeout", upstreamStatus: 200, reason: "synthetic diagnostic detail",
    messagesReturned: 100, imagesReturned: 100,
  });
  await logger.drain();

  const activity = await second.listActivity();
  assert.equal(activity.length, ACTIVITY_LIMIT);
  const { rows: [{ count }] } = await firstPool.query("SELECT count(*)::int FROM relay_activity");
  assert.equal(count, ACTIVITY_LIMIT);
  assert.ok(activity[0].time instanceof Date);
  assert.deepEqual({ ...activity[0], time: undefined }, {
    time: undefined, event: "mcp_request", result: "upstream_timeout", status: 504,
    durationMs: 95_000, warning: "backend_http", email: null, messagesReturned: null, imagesReturned: null,
    upstreamCode: "backend_response_timeout", upstreamStatus: 200,
  });
  assert.ok(activity.slice(1).every(row => row.result === "ok" && row.messagesReturned === 2));
  assert.equal(output.length, ACTIVITY_LIMIT + 2);
});

test("attributes activity to a known account and preserves older rows without one", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const key = randomBytes(32);
  const initialPool = newPool();
  const initial = await openStore(initialPool, key);
  await initial.appendActivity({ time: new Date(0), event: "mcp_request", result: "unauthorized" });
  await initialPool.query(`
    ALTER TABLE relay_activity
    DROP COLUMN account_id, DROP COLUMN account_activity_id,
    DROP COLUMN upstream_code, DROP COLUMN upstream_status, DROP COLUMN upstream_activity_id
  `);

  const store = await openStore(newPool(), key);
  t.after(() => Promise.all([initial.close(), store.close()]));
  const account = await store.bindIdentity(LOGIN, { admin: true });
  const logger = createActivityLogger({ store, log: () => {} });
  logger.log({ event: "admin_sign_in", result: "ok", accountId: randomUUID(), email: OTHER });
  logger.log({ event: "mcp_sign_in", result: "ok", accountId: account.id, email: OTHER });
  await logger.drain();

  const rows = await store.listActivity();
  assert.deepEqual(rows.map(({ event, email }) => [event, email]), [
    ["mcp_sign_in", EMAIL],
    ["admin_sign_in", null],
    ["mcp_request", null],
  ]);
  assert.ok(rows.every(row => !("accountId" in row)));
  assert.ok(rows.every(row => row.upstreamCode === null && row.upstreamStatus === null));
});

test("ignores attribution, usage, and upstream errors from slots that an older writer reused", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const pool = newPool();
  const store = await openStore(pool, randomBytes(32));
  t.after(() => store.close());
  const account = await store.bindIdentity(LOGIN, { admin: true });
  await store.appendActivity({
    time: new Date(), event: "attachment_request", result: "ok", accountId: account.id, imagesReturned: 1,
  });
  const [original] = await store.listActivity();
  assert.equal(original.email, EMAIL);
  assert.equal(original.imagesReturned, 1);
  await store.appendActivity({
    time: new Date(), event: "mcp_request", result: "upstream_error", upstreamCode: "backend_http_error", upstreamStatus: 500,
  });
  assert.ok((await store.listActivity()).some(row => row.upstreamCode === "backend_http_error" && row.upstreamStatus === 500));

  await pool.query(`
    UPDATE relay_activity SET
      id = id + $1::bigint, occurred_at = clock_timestamp(), event = 'mcp_request', result = 'unauthorized'
  `, [ACTIVITY_LIMIT]);
  for (const activity of await store.listActivity()) {
    assert.equal(activity.result, "unauthorized");
    assert.equal(activity.email, null);
    assert.equal(activity.imagesReturned, null);
    assert.equal(activity.upstreamCode, null);
    assert.equal(activity.upstreamStatus, null);
  }
});

async function storeFor(t) {
  const { newPool } = await testDatabase(t);
  const store = await openStore(newPool(), randomBytes(32));
  t.after(() => store.close());
  return store;
}

function linkUser(store, user = {}) {
  return store.saveUser({ email: EMAIL, enabled: true, backendUrl: BACKEND_URL, backendToken: BACKEND_TOKEN, ...user });
}

test("shares host status across stores and discards stale checks", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const key = randomBytes(32);
  const firstPool = newPool();
  const first = await openStore(firstPool, key);
  const replacement = await openStore(newPool(), key);
  t.after(() => Promise.all([first.close(), replacement.close()]));
  await linkUser(first, { enabled: false });
  await first.saveUser({ email: OTHER, enabled: true });
  assert.deepEqual(await first.listHostChecks(), [EMAIL]);
  assert.equal(await first.getHostCheck(OTHER), undefined);
  const slow = await first.getHostCheck(EMAIL.toUpperCase());
  const fast = await replacement.getHostCheck(EMAIL);
  assert.equal(fast.url, BACKEND_URL);
  assert.equal(fast.token, BACKEND_TOKEN);

  const status = {
    state: "online", version: "3.4.3", indexState: "building", indexMb: 12.5, indexLimitMb: 512,
    indexedMessages: 100, totalMessages: 200, indexProgress: 0.5, indexCacheState: "restored",
    semanticState: "ready", semanticIndexMb: 3, semanticWindows: 75, semanticPartial: false,
    contactsState: "unavailable", updateState: "available", latestVersion: "3.5.0",
  };
  assert.equal(await replacement.recordHostStatus(fast, {
    ...status, token: BACKEND_TOKEN, url: BACKEND_URL, checkedAt: "unexpected-clock", lastError: "synthetic item",
  }), true);
  assert.equal(await first.recordHostStatus(slow, { state: "unreachable" }), false);
  const [user] = await first.listUsers();
  const { checkedAt, ...details } = user.hostStatus;
  assert.ok(Number.isFinite(Date.parse(checkedAt)));
  assert.deepEqual(details, status);

  const failureCheck = await first.getHostCheck(EMAIL);
  const error = { reason: "DATABASE_UNAVAILABLE", message: "Synthetic Mac error", nested: [1] };
  assert.equal(await first.recordHostStatus(failureCheck, {
    ...status, state: "error", problem: "DATABASE_UNAVAILABLE", error: { ...error, token: BACKEND_TOKEN },
  }), true);
  const failure = (await replacement.listUsers())[0].hostStatus;
  assert.deepEqual(failure, {
    checkedAt: failure.checkedAt, problem: "DATABASE_UNAVAILABLE", state: "error", error: { ...error, token: "[redacted]" },
  });
  const { rows: [{ host_status }] } = await firstPool.query("SELECT host_status FROM relay_users WHERE email = $1", [EMAIL]);
  assert.equal(typeof host_status.sealedError, "string");
  assert.equal(host_status.error, undefined);
  assert.doesNotMatch(JSON.stringify(host_status), /Synthetic Mac error|synthetic-mac-token/);

  const beforeRotate = await replacement.getHostCheck(EMAIL);
  await linkUser(first, { backendToken: "synthetic-rotated-host-status-token" });
  assert.equal(await replacement.recordHostStatus(beforeRotate, status), false);
  assert.equal((await replacement.listUsers())[0].hostStatus, undefined);
  const beforeMove = await first.getHostCheck(EMAIL);
  assert.equal(beforeMove.token, "synthetic-rotated-host-status-token");
  await linkUser(replacement, { backendUrl: "https://next.example/mcp" });
  assert.equal(await first.recordHostStatus(beforeMove, status), false);
  const beforeUnlink = await replacement.getHostCheck(EMAIL);
  await linkUser(first, { backendUrl: null });
  assert.equal(await replacement.recordHostStatus(beforeUnlink, status), false);
  assert.deepEqual(await replacement.listHostChecks(), []);
});

test("links an enabled account once and keeps an administrator identity separate from archive access", databaseTest, async (t) => {
  const store = await storeFor(t);
  assert.equal(await store.bindIdentity(LOGIN), undefined);
  const admin = await store.bindIdentity(LOGIN, { admin: true });
  assert.deepEqual(await store.findUser(admin.id), { id: admin.id, email: EMAIL, enabled: false, backendUrl: null });
  assert.equal(await store.findBackend(admin.id), undefined);
  assert.equal(await store.bindIdentity(LOGIN), undefined);
  assert.deepEqual(await store.bindIdentity(LOGIN, { admin: true }), admin);

  await linkUser(store, { email: ` ${EMAIL.toUpperCase()} ` });
  await linkUser(store, { email: OTHER });
  assert.deepEqual(await store.bindIdentity(LOGIN), admin);
  assert.equal(await store.bindIdentity({ ...LOGIN, subject: "changed" }), undefined);
  assert.equal(await store.bindIdentity({ ...LOGIN, issuer: "https://other.example" }), undefined);
  assert.equal(await store.bindIdentity({ ...LOGIN, email: OTHER }), undefined);
  assert.equal(await store.bindIdentity({ ...LOGIN, email: "new@relay.example" }, { admin: true }), undefined);
  assert.deepEqual(await store.findBackend(admin.id), { url: BACKEND_URL, token: BACKEND_TOKEN });
  assert.deepEqual(await store.listUsers(), [EMAIL, OTHER].map((email) => ({
    email, enabled: true, backendUrl: BACKEND_URL, hasBackendToken: true,
  })));
});

test("retains an omitted token only at the same URL and revokes OAuth state when routing changes", databaseTest, async (t) => {
  const store = await storeFor(t);
  await linkUser(store);
  await linkUser(store, { email: OTHER });
  const account = await store.bindIdentity(LOGIN);
  const other = await store.bindIdentity({ ...LOGIN, email: OTHER, subject: "other-user" });
  const grant = store.adapter("Grant");
  const access = store.adapter("AccessToken");
  const session = store.adapter("Session");
  const accountGrant = { grantId: "grant", accountId: account.id };
  const otherGrant = { grantId: "other-grant", accountId: other.id };
  await grant.upsert(accountGrant.grantId, { accountId: account.id }, 60);
  await grant.upsert(otherGrant.grantId, { accountId: other.id }, 60);
  await access.upsert("token", accountGrant, 60);
  await access.upsert("other-token", otherGrant, 60);
  await session.upsert("session", { uid: "uid", accountId: account.id }, 60);
  await linkUser(store, { backendToken: "" });
  assert.deepEqual(await store.findBackend(account.id, "token"), { url: BACKEND_URL, token: BACKEND_TOKEN });
  assert.equal(await store.findBackend(account.id, "other-token"), undefined);
  assert.equal(await store.findBackend(account.id, "missing"), undefined);
  const nextBackend = "https://next.example/mcp";
  await assert.rejects(() => linkUser(store, { backendUrl: nextBackend, backendToken: "" }), /bearer token/);
  assert.ok(await access.find("token"));

  await linkUser(store, { backendUrl: nextBackend });
  assert.equal(await grant.find("grant"), undefined);
  assert.equal(await access.find("token"), undefined);
  assert.equal(await session.findByUid("uid"), undefined);
  assert.ok(await access.find("other-token"));
  assert.equal(await store.findBackend(account.id, "token"), undefined);
  await assert.rejects(() => access.upsert("late-token", accountGrant, 60), { error: "invalid_grant" });

  await access.upsert("new-token", { accountId: account.id }, 60);
  await linkUser(store, { backendUrl: nextBackend, enabled: false, backendToken: "" });
  assert.equal(await access.find("new-token"), undefined);
  assert.equal(await store.findBackend(account.id), undefined);
  await assert.rejects(() => grant.upsert("late-grant", { accountId: account.id }, 60), { error: "invalid_grant" });

  await linkUser(store, { backendUrl: null, backendToken: undefined });
  assert.equal((await store.listUsers())[0].hasBackendToken, false);
  assert.equal(await store.findBackend(account.id), undefined);
  assert.equal(await store.bindIdentity(LOGIN), undefined);
});

test("binds attachment downloads to the current account, backend and OAuth grant across stores", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const key = randomBytes(32);
  const original = await openStore(newPool(), key);
  const replacement = await openStore(newPool(), key);
  t.after(() => Promise.all([original.close(), replacement.close()]));
  await linkUser(original);
  await linkUser(original, { email: OTHER });
  const account = await original.bindIdentity(LOGIN);
  const other = await original.bindIdentity({ ...LOGIN, email: OTHER, subject: "other-user" });
  const grant = original.adapter("Grant");
  const access = original.adapter("AccessToken");
  const grantId = "attachment-grant";
  const payload = { grantId, accountId: account.id };
  const route = { url: BACKEND_URL, token: BACKEND_TOKEN };

  assert.equal(await original.findBackend(account.id, undefined, undefined, { attachmentLink: true }), undefined);
  await grant.upsert(grantId, { accountId: account.id }, 60);
  await access.upsert("first-access", payload, 60);
  const { attachmentBinding: firstBinding } = await original.findBackend(
    account.id, "first-access", undefined, { attachmentLink: true },
  );
  assert.equal(await original.putAttachmentLink("synthetic-link", {
    accountId: account.id, binding: firstBinding,
  }, 60), true);
  const { binding } = await replacement.getTransient("attachment-link", "synthetic-link");
  assert.deepEqual(await replacement.findAttachmentBackend(account.id, binding), route);
  assert.equal(await replacement.findAttachmentBackend(other.id, binding), undefined);
  assert.equal(await replacement.findAttachmentBackend(account.id, { ...binding, generation: null }), undefined);

  await access.upsert("first-access", payload, -1);
  assert.equal(await replacement.findBackend(account.id, "first-access"), undefined);
  assert.deepEqual(await replacement.findAttachmentBackend(account.id, binding), route);
  await access.upsert("renewed-access", payload, 60);
  assert.deepEqual((await replacement.findBackend(
    account.id, "renewed-access", undefined, { attachmentLink: true },
  )).attachmentBinding, firstBinding);

  await access.revokeByGrantId(grantId);
  assert.ok(await grant.find(grantId));
  assert.equal(await replacement.findAttachmentBackend(account.id, binding), undefined);
  await access.upsert("next-access", payload, 60);
  const { attachmentBinding: nextBinding } = await replacement.findBackend(
    account.id, "next-access", undefined, { attachmentLink: true },
  );
  assert.deepEqual(await replacement.findAttachmentBackend(account.id, nextBinding), route);

  await linkUser(original, { backendToken: "" });
  assert.deepEqual(await replacement.findAttachmentBackend(account.id, nextBinding), route);
  await linkUser(original, { backendToken: "rotated-synthetic-token" });
  assert.equal(await replacement.findAttachmentBackend(account.id, nextBinding), undefined);
  const { attachmentBinding: rotatedBinding } = await replacement.findBackend(
    account.id, "next-access", undefined, { attachmentLink: true },
  );
  await linkUser(original, { enabled: false, backendToken: "" });
  await linkUser(original, { backendToken: "" });
  await grant.upsert(grantId, { accountId: account.id }, 60);
  assert.equal(await replacement.findAttachmentBackend(account.id, rotatedBinding), undefined);
});

test("keeps issued downloads usable after OAuth grant expiry and preserves revocation", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const pool = newPool();
  const store = await openStore(pool, randomBytes(32));
  t.after(() => store.close());
  await linkUser(store);
  const { id: accountId } = await store.bindIdentity(LOGIN);
  const grant = store.adapter("Grant");
  const access = store.adapter("AccessToken");
  const grantId = "synthetic-attachment-grant";
  await grant.upsert(grantId, { accountId }, 60);
  await access.upsert("synthetic-access", { accountId, grantId }, 60);
  const { attachmentBinding: binding } = await store.findBackend(
    accountId, "synthetic-access", undefined, { attachmentLink: true },
  );
  const link = { accountId, binding };
  assert.equal(await store.putAttachmentLink("issued-link", link, 90 * 24 * 60 * 60), true);

  await pool.query("UPDATE relay_oauth_records SET expires_at = clock_timestamp() WHERE model = 'Grant' AND id = $1", [binding.grant]);
  await store.prune();
  assert.deepEqual(await store.getTransient("attachment-link", "issued-link"), link);
  assert.deepEqual(await store.findAttachmentBackend(accountId, binding), { url: BACKEND_URL, token: BACKEND_TOKEN });
  assert.equal(await grant.find(grantId), undefined);
  assert.equal(await store.findBackend(accountId, "synthetic-access"), undefined);
  assert.equal(await store.putAttachmentLink("denied-link", link, 60), false);
  assert.equal(await store.getTransient("attachment-link", "denied-link"), undefined);

  await access.revokeByGrantId(grantId);
  assert.equal(await store.findAttachmentBackend(accountId, binding), undefined);
  await store.prune();
  const { rowCount } = await pool.query("SELECT 1 FROM relay_oauth_records WHERE model = 'Grant' AND id = $1", [binding.grant]);
  assert.equal(rowCount, 0);
});

test("manages legacy and current attachment links without exposing credentials", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const pool = newPool();
  const store = await openStore(pool, randomBytes(32));
  t.after(() => store.close());
  await linkUser(store);
  const { id: accountId } = await store.bindIdentity(LOGIN);
  const grant = store.adapter("Grant");
  const access = store.adapter("AccessToken");
  const grantId = "synthetic-managed-grant";
  await grant.upsert(grantId, { accountId }, 60);
  await access.upsert("synthetic-managed-access", { accountId, grantId }, 60);
  const { attachmentBinding: binding } = await store.findBackend(
    accountId, "synthetic-managed-access", undefined, { attachmentLink: true },
  );

  const originalId = randomUUID();
  const latestId = randomUUID();
  const ttl = 90 * 24 * 60 * 60;
  const legacy = { accountId, binding, attachmentId: 123, keyHash: "synthetic-key-hash", reference: "synthetic-file-ref" };
  assert.equal(await store.putAttachmentLink(originalId, legacy, ttl), true);
  // Simulate an active link written by a release that did not track issuance.
  await pool.query("UPDATE relay_transient_records SET attachment_issued_at = NULL WHERE kind = 'attachment-link'");
  assert.equal(await store.putAttachmentLink(latestId, { ...legacy, attachmentId: 456, size: 400_000_000 }, ttl), true);
  await store.putTransient("login", "synthetic-login-flow", { cookie: "fixture" }, ttl);
  await pool.query("UPDATE relay_oauth_records SET expires_at = clock_timestamp() WHERE model = 'Grant' AND id = $1", [binding.grant]);

  const { links } = await store.listAttachmentLinks();
  assert.equal(links.length, 2);
  const original = links.find(link => link.attachmentId === 123);
  const latest = links.find(link => link.attachmentId === 456);
  for (const link of links) {
    assert.equal(link.email, EMAIL);
    assert.equal(link.active, true);
    assert.match(link.id, /^[a-f0-9]{64}$/);
    assert.equal(link.expiresAt - link.createdAt, ttl * 1_000);
    assert.equal(link.maxExpiresAt - link.createdAt, ttl * 2_000);
  }
  assert.equal(original.size, undefined);
  assert.equal(latest.size, 400_000_000);
  assert.doesNotMatch(JSON.stringify(links), /keyHash|reference|binding|accountId|synthetic-/);

  const attempts = await Promise.all([
    store.extendAttachmentLink(original.id),
    store.extendAttachmentLink(original.id),
  ]);
  assert.deepEqual(attempts.sort(), ["at_limit", "extended"]);
  const extended = (await store.listAttachmentLinks()).links.find(link => link.id === original.id);
  assert.deepEqual(extended.createdAt, original.createdAt);
  assert.deepEqual(extended.expiresAt, original.maxExpiresAt);
  assert.deepEqual(await store.getTransient("attachment-link", originalId), legacy);
  assert.equal(await grant.find(grantId), undefined);
  const { rows: [retained] } = await pool.query(
    "SELECT attachment_links_until FROM relay_oauth_records WHERE model = 'Grant' AND id = $1", [binding.grant],
  );
  assert.deepEqual(retained.attachment_links_until, extended.expiresAt);

  assert.equal(await store.revokeAttachmentLink(latest.id), true);
  assert.equal(await store.revokeAttachmentLink(latest.id), false);
  assert.equal(await store.extendAttachmentLink(latest.id), "unavailable");
  assert.equal(await store.getTransient("attachment-link", latestId), undefined);
  assert.deepEqual(await store.getTransient("attachment-link", originalId), legacy);

  await access.revokeByGrantId(grantId);
  assert.equal(await store.extendAttachmentLink(original.id), "unavailable");
  assert.equal((await store.listAttachmentLinks()).links[0].active, false);
  assert.equal(await store.revokeAttachmentLink(original.id), true);
  assert.deepEqual((await store.listAttachmentLinks()).links, []);
});

test("looks up, consumes, expires and revokes opaque OAuth records", databaseTest, async (t) => {
  const store = await storeFor(t);
  const access = store.adapter("AccessToken");
  const device = store.adapter("DeviceCode");
  const codes = store.adapter("AuthorizationCode");
  const clients = store.adapter("Client");
  const initial = { grantId: "grant-id", userCode: "CODE-TEST" };
  await device.upsert("device-id", initial, 60);
  await access.upsert("access-id", { grantId: initial.grantId }, 60);
  assert.deepEqual(await device.findByUserCode(initial.userCode), initial);
  assert.equal(await access.findByUserCode(initial.userCode), undefined);
  await device.consume("device-id");
  assert.ok((await device.find("device-id")).consumed > 0);
  assert.equal((await device.findByUserCode(initial.userCode)).consumed, (await device.find("device-id")).consumed);
  await assert.rejects(() => device.consume("device-id"), { error: "invalid_grant" });
  await device.upsert("device-id", { ...initial, userCode: "CODE-NEW" }, 60);
  assert.equal(await device.findByUserCode(initial.userCode), undefined);
  await codes.upsert("expired", {}, 0);
  await clients.upsert("client-id", { client_id: "client-id" });
  assert.equal(await codes.find("expired"), undefined);
  await store.prune();
  assert.deepEqual(await clients.find("client-id"), { client_id: "client-id" });
  await access.revokeByGrantId(initial.grantId);
  assert.equal(await access.find("access-id"), undefined);
  assert.equal(await device.findByUserCode("CODE-NEW"), undefined);
  await clients.destroy("client-id");
  assert.equal(await clients.find("client-id"), undefined);
});

test("a replacement pool reads encrypted mappings and OAuth records from the same database", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const key = randomBytes(32);
  const pool = newPool();
  const original = await openStore(pool, key);
  await linkUser(original);
  const account = await original.bindIdentity(LOGIN);
  const recordId = "synthetic-opaque-oauth-test-id";
  const transientId = "synthetic-opaque-transient-test-id";
  const payload = { proof: "synthetic-secret-payload" };
  await original.adapter("AccessToken").upsert(recordId, payload, 60);
  await original.putTransient("login", transientId, payload, 60);

  const { rows: [user] } = await pool.query("SELECT backend_secret FROM relay_users");
  const { rows: [oauth] } = await pool.query("SELECT id, payload FROM relay_oauth_records");
  const { rows: [transient] } = await pool.query("SELECT id, payload FROM relay_transient_records");
  assert.equal(user.backend_secret.includes(BACKEND_TOKEN), false);
  assert.notEqual(oauth.id, recordId);
  assert.equal(oauth.payload.includes(payload.proof), false);
  assert.notEqual(transient.id, transientId);
  assert.equal(transient.payload.includes(payload.proof), false);
  await original.close();

  await assert.rejects(() => openStore(newPool(), randomBytes(32)), /state key/);
  const replacement = await openStore(newPool(), key);
  t.after(() => replacement.close());
  assert.deepEqual(await replacement.findBackend(account.id), { url: BACKEND_URL, token: BACKEND_TOKEN });
  assert.deepEqual(await replacement.adapter("AccessToken").find(recordId), payload);
  assert.deepEqual(await replacement.getTransient("login", transientId), payload);
  assert.equal(await replacement.getTransient("admin", transientId), undefined);
  assert.deepEqual(await replacement.takeTransient("login", transientId), payload);
  assert.equal(await replacement.takeTransient("login", transientId), undefined);
  await replacement.putTransient("login", transientId, payload, 60);
  await replacement.deleteTransient("login", transientId);
  assert.equal(await replacement.getTransient("login", transientId), undefined);

  await replacement.saveUser({ email: OTHER, enabled: true });
  assert.equal(await replacement.bindIdentity({ ...LOGIN, email: OTHER, subject: "unassigned" }), undefined);
  assert.equal(await replacement.findBackend("unknown-account"), undefined);
});

test("overlapping allocations share one immutable identity binding and consume state once", databaseTest, async (t) => {
  const { newPool } = await testDatabase(t);
  const key = randomBytes(32);
  const [first, second] = await Promise.all([openStore(newPool(), key), openStore(newPool(), key)]);
  t.after(() => Promise.all([first.close(), second.close()]));
  await Promise.all([linkUser(first), linkUser(second, { email: OTHER })]);

  const bindings = await Promise.all([first.bindIdentity(LOGIN), second.bindIdentity({ ...LOGIN, email: OTHER })]);
  const [winner] = bindings.filter(Boolean);
  assert.ok(winner);
  assert.equal(bindings.filter(Boolean).length, 1);
  assert.equal(await second.bindIdentity({ ...LOGIN, email: winner.email, subject: "changed" }), undefined);

  const grantId = "shared-grant";
  const accessId = "shared-token";
  await first.adapter("Grant").upsert(grantId, { accountId: winner.id }, 60);
  await first.adapter("AccessToken").upsert(accessId, { accountId: winner.id, grantId }, 60);
  assert.deepEqual(await second.findBackend(winner.id, accessId), { url: BACKEND_URL, token: BACKEND_TOKEN });
  await linkUser(second, { email: winner.email, enabled: false, backendToken: "" });
  assert.equal(await first.findBackend(winner.id, accessId), undefined);
  await linkUser(second, { email: winner.email, backendToken: "" });
  await assert.rejects(
    () => first.adapter("AccessToken").upsert("late-token", { accountId: winner.id, grantId }, 60),
    { error: "invalid_grant" },
  );

  const payload = { example: true };
  await first.putTransient("login", "shared-state", payload, 60);
  const takes = await Promise.all([first.takeTransient("login", "shared-state"), second.takeTransient("login", "shared-state")]);
  assert.deepEqual(takes.filter(Boolean), [payload]);

  const firstCode = first.adapter("AuthorizationCode");
  const secondCode = second.adapter("AuthorizationCode");
  await firstCode.upsert("shared-code", {}, 60);
  const consumes = await Promise.allSettled([firstCode.consume("shared-code"), secondCode.consume("shared-code")]);
  assert.equal(consumes.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(consumes.find((result) => result.status === "rejected").reason.error, "invalid_grant");
});
