import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import test from "node:test";
import { createActivityLogger } from "../src/activity.js";
import { createRelay, DUO_CALLBACK } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ATTACHMENT_LINK_PATH, ATTACHMENT_PATH } from "../src/proxy.js";
import { openStore } from "../src/store.js";
import { databaseTest, testDatabase } from "./postgres.js";

const origin = "https://relay.example.test";
const resource = `${origin}/mcp`;
const redirectUri = "https://chat.example.test/oauth/clients/mcp:imessage/callback";
const webuiSecret = "synthetic-client-secret-for-relay-tests";
const transcriptionToken = "synthetic-transcription-token";
const duoIssuer = "https://duo.example.test/oidc/test";
const scope = "imessage:read";
const syntheticReference = createHash("sha256").update("synthetic fixture").digest("base64url");

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function browser(endpoint, defaultHeaders = {}) {
  const cookies = new Map();
  return async (url, options = {}) => {
    const { pathname, search } = new URL(url, origin);
    const requestCookies = [...cookies.values()].filter(item => pathname === item.path ||
      pathname.startsWith(item.path.endsWith("/") ? item.path : `${item.path}/`));
    const res = await new Promise((resolve, reject) => {
      const req = request(`${endpoint}${pathname}${search}`, {
        method: options.method,
        headers: {
          host: new URL(origin).host,
          cookie: requestCookies.map(item => item.same).join("; "),
          ...defaultHeaders,
          ...options.headers,
        },
      }, async response => {
        try {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          const headers = Object.entries(response.headersDistinct)
            .flatMap(([key, values]) => values.map(value => [key, value]));
          resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers }));
        } catch (error) {
          reject(error);
        }
      });
      req.on("error", reject);
      req.end(options.body?.toString());
    });
    for (const header of res.headers.getSetCookie()) {
      const [same, ...attributes] = header.split(";").map(value => value.trim());
      const name = same.split("=")[0];
      const path = attributes.find(value => /^path=/i.test(value))?.slice(5) ?? "/";
      const key = `${name} ${path}`;
      if (attributes.some(value => /^max-age=0$/i.test(value)) || same.endsWith("=")) cookies.delete(key);
      else cookies.set(key, { path, same });
    }
    return res;
  };
}

async function start(t, { withTranscription = false } = {}) {
  const { newPool } = await testDatabase(t);
  const macRequests = [];
  const providerUploads = [];
  const backends = await Promise.all(["first", "second"].map(async name => ({
    name,
    token: `synthetic-backend-token-for-${name}-user`,
    url: `${await listen(t, createServer(async (req, res) => {
      let bytes = "";
      for await (const chunk of req) bytes += chunk;
      macRequests.push({ name, authorization: req.headers.authorization, bytes, range: req.headers.range });
      if (req.url === `${ATTACHMENT_PATH}/stream`) {
        const { attachment_id, variant, reference } = JSON.parse(bytes);
        const file = `${name} synthetic download`;
        const size = attachment_id === 23 ? file.length : attachment_id === 21 ? 5_000_000_000 : 5_000_000_001;
        if (variant === "inspect") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ size, reference: syntheticReference }));
          return;
        }
        if (reference !== syntheticReference) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end('{"error":"attachment_not_found"}');
          return;
        }
        if (attachment_id === 23) {
          res.writeHead(200, {
            "content-type": "application/pdf",
            "content-disposition": "attachment; filename*=UTF-8''fixture.pdf",
            "content-length": String(size),
          });
          res.end(file);
          return;
        }
        if (req.headers.range === "bytes=5000000000-") {
          res.writeHead(416, { "content-range": `bytes */${size}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          "content-type": "video/mp4",
          "content-disposition": "attachment; filename*=UTF-8''fixture.mp4",
          "content-length": "1",
          "content-range": `bytes 4999999999-4999999999/${size}`,
        });
        res.end(name[0]);
        return;
      }
      if (req.url === ATTACHMENT_PATH) {
        const { attachment_id } = JSON.parse(bytes);
        if (attachment_id === 25) {
          const audio = `${name} synthetic audio`;
          res.writeHead(200, {
            "content-type": "audio/mpeg",
            "content-disposition": "attachment; filename*=UTF-8''fixture.mp3",
            "content-length": String(Buffer.byteLength(audio)),
          }).end(audio);
          return;
        }
        if (attachment_id === 24) {
          const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
          res.writeHead(200, {
            "content-type": "image/jpeg",
            "content-disposition": "attachment; filename*=UTF-8''fixture.jpg",
            "content-length": String(image.length),
          });
          res.end(image);
          return;
        }
        const file = `${name} synthetic attachment`;
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": "attachment; filename*=UTF-8''fixture.pdf",
          "content-length": String(Buffer.byteLength(file)),
        });
        res.end(file);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      const { id, params } = JSON.parse(bytes);
      const result = params?.name === "list_unread_messages"
        ? { structuredContent: { data: { messages: [{ message_id: 1 }, { message_id: 2 }] } } }
        : { backend: name };
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }))}/mcp`,
  })));
  const env = {
    PUBLIC_BASE_URL: origin, DATABASE_URL: process.env.TEST_DATABASE_URL,
    STATE_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    DUO_OIDC_ISSUER: duoIssuer,
    DUO_CLIENT_ID: "test-duo-relay", DUO_CLIENT_SECRET: "test-duo-secret",
    OPEN_WEBUI_CLIENT_ID: "test-webui", OPEN_WEBUI_CLIENT_SECRET: webuiSecret,
    OPEN_WEBUI_REDIRECT_URI: redirectUri, ADMIN_EMAILS: "admin@example.test",
  };
  if (withTranscription) {
    const provider = await listen(t, createServer(async (req, res) => {
      assert.equal(req.url, "/v1/audio/transcriptions");
      assert.equal(req.headers.authorization, `Bearer ${transcriptionToken}`);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = await new Response(Buffer.concat(chunks), { headers: req.headers }).formData();
      const audio = await form.get("file").text();
      providerUploads.push(audio);
      const name = audio.split(" ")[0];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: `${name} synthetic transcript` }));
    }));
    env.TRANSCRIPTION_URL = `${provider}/v1/audio/transcriptions`;
    env.TRANSCRIPTION_TOKEN = transcriptionToken;
    env.TRANSCRIPTION_MODEL = "synthetic-model";
  }
  const config = loadConfig(env);
  const store = await openStore(newPool(), config.stateKey);
  for (const { name, url, token } of backends) {
    await store.saveUser({ email: `${name}@example.test`, enabled: true, backendUrl: url, backendToken: token });
  }
  const duo = {
    async begin() {
      const state = randomBytes(32).toString("base64url");
      return { state, authorizationUrl: `${duoIssuer}/authorize?state=${state}` };
    },
    async complete(url, flow) {
      assert.equal(url.searchParams.get("state"), flow.state);
      const name = url.searchParams.get("code");
      if (name === "provider-error") throw new Error("synthetic-provider-secret");
      return { issuer: duoIssuer, email: `${name}@example.test`, subject: `duo-${name}` };
    },
  };
  const logs = [];
  const activityLoggers = [];
  const startRelay = data => {
    const activity = createActivityLogger({ store: data, log: entry => logs.push(entry) });
    activityLoggers.push(activity);
    return listen(t, createRelay({ config, store: data, duo, log: activity.log }));
  };
  const endpoint = await startRelay(store);
  async function anotherRelay() {
    return startRelay(await openStore(newPool(), config.stateKey));
  }
  const drainActivity = () => Promise.all(activityLoggers.map(activity => activity.drain()));
  return { store, backends, endpoint, macRequests, logs, anotherRelay, drainActivity, providerUploads };
}

async function followDuo(client, duoRedirect, name) {
  assert.equal(duoRedirect.status, 303);
  const location = new URL(duoRedirect.headers.get("location"));
  assert.equal(location.origin, new URL(duoIssuer).origin);
  const state = location.searchParams.get("state");
  return client(`${DUO_CALLBACK}?${new URLSearchParams({ state, code: name })}`);
}

async function connect(client, name, { discoveryParams = true } = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URLSearchParams({
    client_id: "test-webui", redirect_uri: redirectUri, response_type: "code", state: "synthetic-webui-state",
    code_challenge: challenge, code_challenge_method: "S256",
    ...(discoveryParams ? { resource, scope } : {}),
  });
  let res = await client(`/authorize?${authorize}`);
  assert.equal(res.status, 303, await res.text());
  res = await followDuo(client, await client(res.headers.get("location")), name);
  for (let step = 0; step < 8; step++) {
    if (res.status === 200) {
      // oidc-provider submits this same-origin form when the Duo account changes.
      const page = await res.text();
      const action = new URL(page.match(/<form[^>]+action="([^"]+)"/)[1]);
      assert.equal(action.href, `${origin}/session/end/confirm`);
      const xsrf = page.match(/name="xsrf" value="([^"]+)"/)[1];
      res = await client(action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ xsrf, logout: "yes" }),
      });
      continue;
    }
    assert.equal(res.status, 303, await res.text());
    const location = new URL(res.headers.get("location"), origin);
    if (location.origin !== origin) {
      assert.equal(`${location.origin}${location.pathname}`, redirectUri);
      assert.equal(location.searchParams.get("state"), authorize.get("state"));
      return { location, verifier, discoveryParams };
    }
    res = await client(location);
  }
  assert.fail("OAuth flow did not return to Open WebUI");
}

function tokenRequest(client, params) {
  return client("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: "test-webui", client_secret: webuiSecret, ...params }),
  });
}

async function exchange(client, connected) {
  const res = await tokenRequest(client, {
    grant_type: "authorization_code", code: connected.location.searchParams.get("code"),
    code_verifier: connected.verifier, redirect_uri: redirectUri,
    ...(connected.discoveryParams ? { resource } : {}),
  });
  const data = await res.json();
  assert.equal(res.status, 200, data.error_description);
  assert.equal(data.scope, scope);
  assert.ok(data.refresh_token);
  return data;
}

function callMcp(client, token) {
  return client("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { marker: "synthetic-body" } }),
  });
}

test("attachment requests use the current OAuth user's Mac and respect revoked grants", databaseTest, async t => {
  const { store, endpoint, backends, macRequests, logs, drainActivity, providerUploads } =
    await start(t, { withTranscription: true });
  const client = browser(endpoint);
  const requestAttachment = (variant, token) => client(ATTACHMENT_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ attachment_id: variant === "transcript" ? 25 : 21, variant }),
  });
  assert.equal((await requestAttachment("original")).status, 401);
  assert.equal((await requestAttachment("transcript")).status, 401);
  for (const [index, name] of ["first", "second"].entries()) {
    const connected = await connect(client, name);
    const { access_token } = await exchange(client, connected);
    const response = await requestAttachment("original", access_token);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), `${name} synthetic attachment`);
    const transcript = await requestAttachment("transcript", access_token);
    assert.equal(transcript.status, 200);
    assert.deepEqual(await transcript.json(), { text: `${name} synthetic transcript` });
    assert.equal(macRequests[2 * index].authorization, `Bearer ${backends[index].token}`);
    assert.equal(macRequests[2 * index + 1].authorization, `Bearer ${backends[index].token}`);
    assert.deepEqual(JSON.parse(macRequests[2 * index + 1].bytes), { attachment_id: 25, variant: "original" });
    await store.saveUser({ email: `${name}@example.test`, enabled: false, backendUrl: backends[index].url });
    assert.equal((await requestAttachment("original", access_token)).status, 401);
    assert.equal((await requestAttachment("transcript", access_token)).status, 401);
  }
  assert.equal(macRequests.length, 4);
  assert.deepEqual(providerUploads, ["first synthetic audio", "second synthetic audio"]);
  const successful = logs.filter(entry => entry.event === "attachment_request" && entry.result === "ok");
  assert.equal(new Set(successful.map(entry => entry.accountId)).size, 2);
  assert.doesNotMatch(JSON.stringify(logs),
    /attachment_id|fixture\.pdf|fixture\.mp3|synthetic attachment|synthetic audio|synthetic transcript|synthetic-(backend|transcription)-token/);
  await drainActivity();
});

test("download links survive a relay restart and support ranges, extension, and revocation", databaseTest, async t => {
  const { store, endpoint, backends, anotherRelay, macRequests, logs, drainActivity } = await start(t);
  const client = browser(endpoint);
  const { access_token } = await exchange(client, await connect(client, "first"));
  const mint = (attachmentId, token) => client(ATTACHMENT_LINK_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ attachment_id: attachmentId }),
  });
  assert.equal((await mint(21)).status, 401);
  const oversized = await mint(22, access_token);
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "attachment_too_large" });
  const minted = await mint(21, access_token);
  assert.equal(minted.status, 200);
  assert.equal(minted.headers.get("cache-control"), "no-store");
  const { url, expires_at } = await minted.json();
  const link = new URL(url);
  const key = link.searchParams.get("key");
  assert.equal(link.origin, origin);
  assert.match(link.pathname, /^\/a\/[0-9a-f-]{36}$/);
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  const ttl = expires_at - Math.floor(Date.now() / 1000);
  const ninetyDays = 90 * 24 * 60 * 60;
  assert.ok(ttl <= ninetyDays && ttl >= ninetyDays - 10);
  const metadata = await store.getTransient("attachment-link", link.pathname.slice(3));
  assert.equal(metadata.keyHash, createHash("sha256").update(key).digest("hex"));
  assert.equal(metadata.size, 5_000_000_000);
  assert.doesNotMatch(JSON.stringify(metadata), new RegExp(key));
  assert.deepEqual(macRequests.map(({ bytes }) => JSON.parse(bytes)), [
    { attachment_id: 22, variant: "inspect" },
    { attachment_id: 21, variant: "inspect" },
  ]);

  await drainActivity();
  const download = browser(await anotherRelay());
  const wrong = new URL(url);
  wrong.searchParams.set("key", key[0] === "a" ? `b${key.slice(1)}` : `a${key.slice(1)}`);
  assert.equal((await download(wrong)).status, 404);
  assert.equal((await download(`${url}&key=${key}`)).status, 404);
  assert.equal(macRequests.length, 2);
  const headers = { range: "bytes=4999999999-" };
  const response = await download(url, { headers });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 4999999999-4999999999/5000000000");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-disposition"), /^attachment;/);
  assert.equal(await response.text(), "f");
  assert.deepEqual(macRequests[2], {
    name: "first", authorization: `Bearer ${backends[0].token}`,
    bytes: JSON.stringify({ attachment_id: 21, variant: "original", reference: syntheticReference }),
    range: headers.range,
  });
  const unsatisfied = await download(url, { headers: { range: "bytes=5000000000-" } });
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get("content-range"), "bytes */5000000000");
  const small = await (await mint(23, access_token)).json();
  const original = await download(small.url);
  assert.equal(original.status, 200);
  assert.equal(original.headers.get("content-type"), "application/pdf");
  assert.equal(await original.text(), "first synthetic download");

  const post = (path, body) => client(path, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${access_token}` },
    body: JSON.stringify(body),
  });
  const deliveredImage = await post(ATTACHMENT_PATH, { attachment_id: 24, variant: "original" });
  assert.equal(deliveredImage.headers.get("content-type"), "image/jpeg");
  const deliveredMessages = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_unread_messages" } });
  assert.equal((await deliveredMessages.json()).result.structuredContent.data.messages.length, 2);

  const admin = browser(endpoint);
  const path = "/admin?tab=attachments";
  assert.equal((await followDuo(admin, await admin(path), "admin")).status, 303);
  const html = await (await admin(path)).text();
  assert.match(html, /aria-current="page">Attachments/);
  assert.match(html, /first@example\.test/);
  assert.match(html, /Attachment 21/);
  for (const downloadUrl of [url, small.url]) {
    assert.ok(!html.includes(new URL(downloadUrl).searchParams.get("key")));
  }
  const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
  const { links: entries } = await store.listAttachmentLinks();
  const changeLink = (action, attachmentId) => admin(path, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      csrf, action, attachmentLinkId: entries.find(item => item.attachmentId === attachmentId).id,
    }),
  });
  assert.equal((await changeLink("extend-attachment", 21)).status, 303);
  assert.match(await (await admin(path)).text(), /180-day limit reached/);
  assert.equal((await download(url, { headers })).status, 206);
  assert.equal((await changeLink("revoke-attachment", 23)).status, 303);
  assert.equal((await download(small.url)).status, 404);
  assert.doesNotMatch(await (await admin(path)).text(), /Attachment 23/);

  await store.saveUser({ email: "first@example.test", enabled: true,
    backendUrl: backends[1].url, backendToken: backends[1].token });
  assert.equal((await download(url, { headers })).status, 404);
  assert.equal(macRequests.length, 9);
  assert.ok(logs.some(entry => entry.event === "attachment_download" && entry.accountId && entry.result === "ok"));
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(`${key}|fixture\\.mp4|synthetic-backend-token|attachment_id`));
  await drainActivity();
  const usage = await (await admin("/admin?tab=logs")).text();
  assert.match(usage, /Messages returned<\/dt><dd>2<\/dd>/);
  assert.match(usage, /Images returned<\/dt><dd>1<\/dd>/);
});

test("one Open WebUI client gets isolated grants with shared state, refresh and revocation", databaseTest, async t => {
  const { store, endpoint, backends, macRequests, logs, anotherRelay, drainActivity } = await start(t);
  const forwarded = {
    host: "imessage-relay:3000",
    forwarded: "host=forged.example.test;proto=http",
    "x-forwarded-host": "forged.example.test",
    "x-forwarded-port": "8080",
    "x-forwarded-proto": "http",
  };
  const client = browser(endpoint, forwarded);
  const rejectedHost = await client("/.well-known/oauth-authorization-server", { headers: {
    host: "forged.example.test", "x-forwarded-host": new URL(origin).host,
  } });
  assert.equal(rejectedHost.status, 400);
  assert.deepEqual(await rejectedHost.json(), { error: "invalid_host" });
  assert.equal((await client("/.well-known/oauth-authorization-server", { headers: {
    host: `${new URL(origin).host}:443`,
  } })).status, 200);
  const res = await callMcp(client);
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate"), /oauth-protected-resource\/mcp/);
  assert.match(logs.find(entry => entry.code === "mcp_bearer_missing")?.reason ?? "", /did not include a bearer token/);
  const meta = await (await client("/.well-known/oauth-protected-resource/mcp")).json();
  assert.deepEqual(meta.authorization_servers, [origin]);
  assert.equal(meta.resource, resource);
  const discovery = await (await client("/.well-known/oauth-authorization-server")).json();
  assert.equal(discovery.issuer, origin);
  assert.equal(discovery.authorization_endpoint, `${origin}/authorize`);
  assert.equal(discovery.token_endpoint, `${origin}/token`);
  assert.deepEqual(discovery.token_endpoint_auth_methods_supported, ["client_secret_post"]);

  // Use the same browser to test that a second Open WebUI Connect goes back to Duo.
  const firstGrant = await connect(client, "first");
  const first = await exchange(client, firstGrant);
  const second = await exchange(client, await connect(client, "second", { discoveryParams: false }));
  const replacement = browser(await anotherRelay(), { ...forwarded, host: "imessage-relay" });
  for (const [name, token] of [["first", first.access_token], ["second", second.access_token]]) {
    const result = await callMcp(replacement, token);
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal((await result.json()).result.backend, name);
  }
  assert.deepEqual(macRequests.map(req => req.authorization), backends.map(backend => `Bearer ${backend.token}`));
  assert.equal(macRequests.length, 2);
  assert.equal(logs.filter(entry => entry.result === "ok" && entry.warning === "backend_http").length, 2);
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-body|example\.test|synthetic-backend-token/);

  const logsPath = "/admin?tab=logs";
  assert.equal((await replacement(logsPath)).status, 303);
  assert.equal((await followDuo(replacement, await replacement(logsPath), "admin")).status, 303);
  await drainActivity();
  const activityPage = await replacement(logsPath);
  assert.equal(activityPage.status, 200);
  assert.equal(activityPage.headers.get("cache-control"), "no-store");
  const activityMarkup = await activityPage.text();
  assert.match(activityMarkup, /aria-current="page">Logs</);
  const activityRows = [...activityMarkup.matchAll(/<tr>.*?<\/tr>/gs)].map(([row]) => row);
  for (const name of ["first", "second"]) {
    assert.ok(activityRows.some(row => row.includes(`${name}@example.test<small>MCP request`) &&
      /HTTP 200 · \d+ ms · Plain HTTP/.test(row)));
    assert.ok(activityRows.some(row => row.includes(`${name}@example.test<small>MCP sign-in`)));
  }
  assert.ok(activityRows.some(row => row.includes("admin@example.test<small>Admin sign-in")));
  assert.ok(activityRows.some(row => row.includes("—<small>MCP request") && /Unauthorized.*HTTP 401/s.test(row)));
  assert.doesNotMatch(activityMarkup, /synthetic-body|https?:\/\/|synthetic-backend-token/);
  for (const token of [first, second]) {
    assert.ok(!activityMarkup.includes(token.access_token));
    assert.ok(!activityMarkup.includes(token.refresh_token));
  }
  for (const { accountId } of logs) {
    if (accountId) assert.ok(!activityMarkup.includes(accountId));
  }

  const renewed = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: first.refresh_token });
  assert.equal(renewed.status, 200, await renewed.clone().text());
  const refreshed = await renewed.json();
  assert.ok(refreshed.refresh_token);
  await store.saveUser({ email: "first@example.test", enabled: false, backendUrl: backends[0].url });
  assert.equal((await callMcp(replacement, refreshed.access_token)).status, 401);
  const blocked = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: refreshed.refresh_token });
  assert.equal(blocked.status, 400);
  assert.equal(macRequests.length, 2);
  assert.equal((await connect(client, "uninvited")).location.searchParams.get("error"), "access_denied");
  await store.saveUser({ email: "invited@example.test", enabled: true });
  const unassigned = (await connect(client, "invited")).location.searchParams;
  assert.equal(unassigned.get("error"), "access_denied");
  assert.match(unassigned.get("error_description"), /No enabled MCP backend is assigned/);
  assert.equal(macRequests.length, 2);
  assert.match(logs.find(entry => entry.code === "account_not_invited")?.reason ?? "", /has not been added/);
  assert.match(logs.find(entry => entry.code === "account_backend_missing")?.reason ?? "", /no Mac backend assigned/);
  await drainActivity();
});

test("Duo admin login, CSRF-protected logout and non-admin denial", databaseTest, async t => {
  const { endpoint, store, logs, drainActivity } = await start(t);
  const client = browser(endpoint);
  const denied = await followDuo(client, await client("/admin"), "first");
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /Duo email needs to be listed in ADMIN_EMAILS/);
  assert.match(logs.find(entry => entry.code === "admin_not_allowed")?.reason ?? "", /ADMIN_EMAILS/);
  const callback = await followDuo(client, await client("/admin"), "admin");
  assert.equal(callback.headers.get("location"), "/admin");
  const page = await client("/admin");
  assert.equal(page.status, 200);
  const markup = await page.text();
  assert.match(markup, /first@example\.test/);
  assert.doesNotMatch(markup, /synthetic-backend-token/);
  const csrf = markup.match(/name="csrf" value="([^"]+)"/)[1];
  for (const protocol of ["http", "https"]) {
    const backendUrl = `${protocol}://mac-${protocol}.example.test/mcp`;
    const email = `${protocol}@example.test`;
    const saved = await client("/admin", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        action: "add", csrf, email, backendUrl, enabled: "1",
        backendToken: "synthetic-backend-token-for-admin-test",
      }),
    });
    assert.equal(saved.status, 303, await saved.text());
    assert.deepEqual((await store.listUsers()).find(user => user.email === email), {
      email, enabled: true, backendUrl, hasBackendToken: true,
    });
  }
  const logout = value => client("/admin/logout", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: value }),
  });
  assert.equal((await logout("wrong")).status, 403);
  assert.equal((await logout(csrf)).status, 200);
  assert.equal((await client("/admin")).status, 303);
  await drainActivity();
});

test("Duo verification failure gets distinct feedback in admin and Open WebUI sign-in", databaseTest, async t => {
  const { endpoint, logs, drainActivity } = await start(t);
  const client = browser(endpoint);
  const failed = await followDuo(client, await client("/admin"), "provider-error");
  assert.equal(failed.status, 502);
  assert.match(await failed.text(), /could not verify the Duo sign-in.*stderr logs/);
  assert.equal(logs.find(entry => entry.event === "admin_sign_in" && entry.code === "duo_failed")?.status, 502);

  const oauth = (await connect(client, "provider-error")).location.searchParams;
  assert.equal(oauth.get("error"), "access_denied");
  assert.match(oauth.get("error_description"), /could not verify the Duo sign-in/);
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-provider-secret/);
  await drainActivity();
});
