import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { openStore } from "../src/store.js";
import { databaseTest, testDatabase } from "./postgres.js";

const EMAIL = "example@relay.example";
const OTHER = "other@relay.example";
const BACKEND_URL = "https://mac.example/mcp";
const BACKEND_TOKEN = "synthetic-mac-token-distinct-from-payload";
const LOGIN = { email: EMAIL, issuer: "https://duo.example", subject: "synthetic-user" };

async function storeFor(t) {
  const { newPool } = await testDatabase(t);
  const store = await openStore(newPool(), randomBytes(32));
  t.after(() => store.close());
  return store;
}

function linkUser(store, user = {}) {
  return store.saveUser({ email: EMAIL, enabled: true, backendUrl: BACKEND_URL, backendToken: BACKEND_TOKEN, ...user });
}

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
