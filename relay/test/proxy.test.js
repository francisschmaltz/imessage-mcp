import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ATTACHMENT_PATH, backendConnectionProblem, backendDiagnostic, proxyAttachment, proxyAttachmentDownload, proxyMcp,
} from "../src/proxy.js";

const BACKEND_TOKEN = "synthetic-admin-backend-token-12345";
const TRANSCRIPTION_TOKEN = "synthetic-transcription-token";
const TRANSCRIPTION_MODEL = "synthetic-transcription-model";
const JSON_HEADERS = { "content-type": "application/json" };
const MESSAGE = ' {"jsonrpc":"2.0", "id":1, "method":"tools/list"} ';

async function serve(t, handler, tls) {
  const server = tls ? createHttpsServer(tls, handler) : createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `${tls ? "https" : "http"}://127.0.0.1:${server.address().port}/mcp`;
}

async function startProxy(t, handler, tls, forward = proxyMcp, transcription) {
  const backendUrl = await serve(t, handler, tls);
  const codes = [];
  const warnings = [];
  const diagnostics = [];
  const usage = [];
  const relayUrl = await serve(t, async (req, res) => {
    codes.push(await forward(req, res, { url: backendUrl, token: BACKEND_TOKEN },
      warning => warnings.push(warning), diagnostic => diagnostics.push(diagnostic), counts => usage.push(counts), transcription));
  });
  return { codes, warnings, diagnostics, usage, relayUrl, backendUrl };
}

function post(url, body = MESSAGE, headers = JSON_HEADERS) {
  return fetch(url, { method: "POST", body, headers });
}

const selection = JSON.stringify({ attachment_id: 21, variant: "original" });
const downloadHeaders = {
  "content-type": "application/pdf",
  "content-disposition": "attachment; filename*=UTF-8''synthetic.pdf",
};

test("streams a file larger than the MCP response cap and forwards only attachment headers", { timeout: 8_000 }, async t => {
  const first = Buffer.from("synthetic first chunk");
  const remainder = Buffer.alloc(4 * 1024 * 1024, 63);
  let writeRemainder;
  const waitForFirstChunk = new Promise(resolve => { writeRemainder = resolve; });
  let forwarded;
  const { relayUrl, codes } = await startProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded = [req.url, req.headers.authorization, req.headers.cookie, Buffer.concat(chunks).toString()];
    res.writeHead(200, {
      ...downloadHeaders,
      "content-length": String(first.length + remainder.length),
      "set-cookie": "synthetic-internal-cookie=hidden",
    });
    res.write(first);
    await waitForFirstChunk;
    res.end(remainder);
  }, undefined, proxyAttachment);
  const response = await post(relayUrl, selection, { ...JSON_HEADERS, cookie: "synthetic-caller-cookie=hidden" });
  const reader = response.body.getReader();
  try {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), downloadHeaders["content-type"]);
    assert.equal(response.headers.get("content-disposition"), downloadHeaders["content-disposition"]);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(forwarded, [ATTACHMENT_PATH, `Bearer ${BACKEND_TOKEN}`, undefined, selection]);
    const { value, done } = await reader.read();
    assert.equal(done, false);
    assert.deepEqual(Buffer.from(value), first);
  } finally {
    writeRemainder();
  }
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
  }
  assert.equal(length, remainder.length);
  assert.deepEqual(codes, ["ok"]);
});

test("attachment stream enforces the file limit and only returns approved upstream error fields", async t => {
  let status = 200;
  const { relayUrl, diagnostics } = await startProxy(t, async (req, res) => {
    for await (const _chunk of req) { /* finish reading the selection */ }
    if (status === 200) {
      res.writeHead(200, { ...downloadHeaders, "content-length": "150000000" });
      res.flushHeaders();
      return;
    }
    res.writeHead(status, JSON_HEADERS);
    res.end(JSON.stringify({ error: "attachment_not_downloaded", path: "private-synthetic-path" }));
  }, undefined, proxyAttachment);
  const oversized = await post(relayUrl, selection);
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "attachment_too_large" });
  status = 404;
  const missing = await post(relayUrl, selection);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "attachment_not_downloaded" });
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-synthetic-path/);
  const invalid = await post(relayUrl, '{"attachment_id":-1,"variant":"original"}');
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "invalid_attachment_request" });
});

test("streams bounded WAV previews through the same authenticated Mac endpoint", async t => {
  const audioSelection = { attachment_id: 21, variant: "audio-preview" };
  const sample = Buffer.from("synthetic WAV bytes");
  let type = "audio/wav";
  let length = sample.length;
  const { relayUrl, diagnostics } = await startProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.url, ATTACHMENT_PATH);
    assert.equal(req.headers.authorization, `Bearer ${BACKEND_TOKEN}`);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), audioSelection);
    res.writeHead(200, {
      "content-type": type,
      "content-disposition": "attachment; filename*=UTF-8''synthetic.wav",
      "content-length": String(length),
    });
    if (length === sample.length) res.end(sample);
    else res.flushHeaders();
  }, undefined, proxyAttachment);
  const wav = await post(relayUrl, JSON.stringify(audioSelection));
  assert.equal(wav.status, 200);
  assert.equal(wav.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await wav.arrayBuffer()), sample);
  type = "audio/x-caf";
  const incorrectType = await post(relayUrl, JSON.stringify(audioSelection));
  assert.equal(incorrectType.status, 502);
  assert.deepEqual(await incorrectType.json(), { error: "upstream_invalid_response" });
  type = "audio/wav";
  length = 32 * 1024 * 1024 + 1;
  const oversized = await post(relayUrl, JSON.stringify(audioSelection));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "attachment_too_large" });
  assert.match(diagnostics.at(-1).reason, /32 MiB/);
});

const transcriptSelection = JSON.stringify({ attachment_id: 21, variant: "transcript" });

function sendTestAudio(res, type, bytes) {
  res.writeHead(200, {
    "content-type": type,
    "content-disposition": "attachment; filename=private-original-filename",
    "content-length": String(Buffer.byteLength(bytes)),
  }).end(bytes);
}

async function startTranscriptionProvider(t, handler) {
  const url = new URL("/v1/audio/transcriptions?synthetic=test", await serve(t, handler));
  return { url, token: TRANSCRIPTION_TOKEN, model: TRANSCRIPTION_MODEL };
}

function syntheticWave() {
  const sampleRate = 16_000;
  const numSamples = sampleRate;
  const headerBytes = 44;
  const dataBytes = numSamples * 2;
  const file = Buffer.alloc(headerBytes + dataBytes);
  file.write("RIFF");
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16); // format chunk length
  file.writeUInt16LE(1, 20); // PCM
  file.writeUInt16LE(1, 22); // mono
  file.writeUInt32LE(sampleRate, 24);
  file.writeUInt32LE(sampleRate * 2, 28);
  file.writeUInt16LE(2, 32); // 2 bytes per frame
  file.writeUInt16LE(16, 34); // bits per sample
  file.write("data", 36);
  file.writeUInt32LE(dataBytes, 40);
  return file;
}

test("uploads authenticated Mac audio to the configured provider and returns only the transcript", async t => {
  const transcript = { text: "Synthetic voice note\nwith punctuation." };
  const wave = syntheticWave();
  const original = Buffer.from("synthetic original");
  let originalType = "audio/mpeg";
  const macVariants = [];
  const providerUploads = [];
  const transcription = await startTranscriptionProvider(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/audio/transcriptions?synthetic=test");
    assert.equal(req.headers.authorization, `Bearer ${TRANSCRIPTION_TOKEN}`);
    assert.equal(req.headers.cookie, undefined);
    const form = await new Response(Buffer.concat(chunks), { headers: req.headers }).formData();
    assert.deepEqual([...form.keys()].sort(), ["file", "model", "response_format"]);
    assert.equal(form.get("model"), TRANSCRIPTION_MODEL);
    assert.equal(form.get("response_format"), "json");
    const file = form.get("file");
    providerUploads.push([file.name, file.type, Buffer.from(await file.arrayBuffer())]);
    res.writeHead(200, { ...JSON_HEADERS, "set-cookie": "provider=private" }).end(JSON.stringify({
      ...transcript, metadata: "private provider details",
    }));
  });
  const { relayUrl, codes, diagnostics } = await startProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.url, ATTACHMENT_PATH);
    assert.equal(req.headers.authorization, `Bearer ${BACKEND_TOKEN}`);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.range, undefined);
    const { attachment_id, variant } = JSON.parse(Buffer.concat(chunks));
    assert.equal(attachment_id, 21);
    macVariants.push(variant);
    if (variant === "audio-preview") sendTestAudio(res, "audio/wav", wave);
    else sendTestAudio(res, originalType, original);
  }, undefined, proxyAttachment, transcription);

  for (const type of ["audio/mpeg", "audio/x-caf", "audio/aiff", "audio/amr"]) {
    originalType = type;
    const response = await post(relayUrl, transcriptSelection, { ...JSON_HEADERS, cookie: "caller=private", range: "bytes=0-1" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^application\/json\b/);
    assert.match(response.headers.get("cache-control"), /\bno-store\b/);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("content-disposition"), null);
    assert.deepEqual(await response.json(), transcript);
  }
  assert.deepEqual(macVariants, ["original", "original", "audio-preview", "original", "audio-preview", "original", "audio-preview"]);
  assert.deepEqual(providerUploads, [
    ["audio.mp3", "audio/mpeg", original],
    ...Array.from({ length: 3 }, () => ["audio.wav", "audio/wav", wave]),
  ]);
  assert.deepEqual(codes, ["ok", "ok", "ok", "ok"]);
  assert.deepEqual(diagnostics, []);
});

test("disabled transcription leaves the Mac untouched", async t => {
  let contactedMac = false;
  const { relayUrl } = await startProxy(t, (req, res) => {
    contactedMac = true;
    req.resume();
    sendTestAudio(res, "audio/mpeg", "synthetic original");
  }, undefined, proxyAttachment);
  const disabled = await post(relayUrl, transcriptSelection);
  assert.equal(disabled.status, 503);
  assert.deepEqual(await disabled.json(), { error: "transcription_disabled" });
  assert.equal(contactedMac, false);
});

test("rejects unsupported or oversized audio before uploading and sanitizes provider failures", async t => {
  let attachmentCase = "oversized";
  let providerStatus = 200;
  let providerResponse = {};
  let providerCalls = 0;
  let redirectCalls = 0;
  const transcription = await startTranscriptionProvider(t, async (req, res) => {
    for await (const _chunk of req) { /* finish reading the upload */ }
    if (req.url === "/private-redirect-target") redirectCalls += 1;
    providerCalls += 1;
    const headers = providerStatus === 307 ? { location: "/private-redirect-target" } : {};
    res.writeHead(providerStatus, { ...JSON_HEADERS, ...headers }).end(
      typeof providerResponse === "string" ? providerResponse : JSON.stringify(providerResponse),
    );
  });
  const { relayUrl, diagnostics } = await startProxy(t, async (req, res) => {
    for await (const _chunk of req) { /* finish reading the selection */ }
    if (attachmentCase === "oversized") {
      res.writeHead(200, {
        "content-type": "audio/mpeg", "content-length": "25000001",
        "content-disposition": "attachment; filename=private-original-filename",
      }).flushHeaders();
    } else if (attachmentCase === "restricted") {
      res.writeHead(403, JSON_HEADERS).end(JSON.stringify({ error: "full_privacy_required", detail: "private Mac error" }));
    } else {
      const type = attachmentCase === "image" ? "image/jpeg" : "audio/mpeg";
      sendTestAudio(res, type, "synthetic attachment");
    }
  }, undefined, proxyAttachment, transcription);

  for (const [scenario, status, error] of [["oversized", 413, "transcription_too_large"],
    ["image", 415, "transcription_unsupported"], ["restricted", 403, "full_privacy_required"]]) {
    attachmentCase = scenario;
    const response = await post(relayUrl, transcriptSelection);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
  assert.equal(providerCalls, 0);

  attachmentCase = "audio";
  const failures = [[200, { text: "x".repeat(16 * 1024) }], [200, { text: 123 }], [200, { text: "\n " }],
    [200, "invalid JSON"], [200, { text: "synthetic", extra: "x".repeat(64 * 1024) }],
    [401, { error: "private provider failure" }], [307, {}]];
  for (const [status, payload] of failures) {
    providerStatus = status;
    providerResponse = payload;
    const response = await post(relayUrl, transcriptSelection);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "transcription_failed" });
  }
  assert.equal(providerCalls, failures.length);
  assert.equal(redirectCalls, 0);
  assert.ok(diagnostics.some(({ code, upstreamStatus }) => code === "transcription_failed" && upstreamStatus === 401));
  assert.doesNotMatch(JSON.stringify(diagnostics), /private Mac error|private provider failure|private-redirect-target|synthetic-transcription-token/);
});

test("aborts an in-flight upload when the Mac audio response is truncated", { timeout: 5_000 }, async t => {
  const providerStarted = Promise.withResolvers();
  const providerClosed = Promise.withResolvers();
  const transcription = await startTranscriptionProvider(t, req => {
    req.once("data", () => providerStarted.resolve());
    req.once("close", () => providerClosed.resolve(req.complete));
    req.on("error", () => {});
    req.resume();
  });
  const { relayUrl } = await startProxy(t, async (req, res) => {
    for await (const _chunk of req) { /* finish reading the selection */ }
    res.writeHead(200, { "content-type": "audio/mpeg", "content-length": "1024", connection: "close" });
    res.write("synthetic truncated audio");
    await providerStarted.promise;
    res.end();
  }, undefined, proxyAttachment, transcription);

  const response = await post(relayUrl, transcriptSelection);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "transcription_failed" });
  assert.equal(await providerClosed.promise, false);
});

test("counts whole image downloads without counting ranges", async t => {
  const forward = (req, res, backend, warn, diagnose, reportUsage) =>
    proxyAttachmentDownload(req, res, backend, 42, "synthetic-reference", warn, diagnose, reportUsage);
  const { relayUrl, usage } = await startProxy(t, async (req, res) => {
    for await (const _chunk of req) { /* finish reading the selection */ }
    const headers = { ...downloadHeaders, "content-type": "image/jpeg" };
    if (req.headers.range) {
      res.writeHead(206, { ...headers, "content-length": "1", "content-range": "bytes 0-0/3" }).end("x");
      return;
    }
    res.writeHead(200, { ...headers, "content-length": "3" }).end("xyz");
  }, undefined, forward);
  const partial = await fetch(relayUrl, { headers: { range: "bytes=0-0" } });
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), "x");
  assert.deepEqual(usage, []);
  const whole = await fetch(relayUrl);
  assert.equal(whole.status, 200);
  assert.equal(await whole.text(), "xyz");
  assert.deepEqual(usage, [{ imagesReturned: 1 }]);
});

test("counts returned message rows in successful tool replies by request ID", async t => {
  const message = { message_id: 1, text: "synthetic message text" };
  const redactedMessage = { message_id: 2 };
  const scenarios = [
    ["search_messages", { total_matches: 99, results: [message, redactedMessage] }],
    ["get_conversation", { events: [{ ...message, event_type: "message" }, { ...message, event_type: "retraction" }] }],
    ["list_unread_messages", { unread_count: 85 }],
    ["list_unread_messages", { messages: [redactedMessage] }],
    ["list_conversations", { conversations: [{ latest_message: redactedMessage }, {}] }],
    ["search_messages_semantic", { results: [{ matched_messages: [message], context: [redactedMessage] }] }],
    ["sync_messages", { changes: [
      { ...message, change_type: "message_created" },
      { ...message, change_type: "message_edited" },
      { ...message, change_type: "receipt_changed" },
    ] }],
    ["server_status", { messages: [message] }],
  ];
  const calls = scenarios.map(([name], id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name } }));
  calls.push({ jsonrpc: "2.0", id: 50, method: "tools/call", params: { name: "search_messages" } });
  const replies = scenarios.map(([, data], id) => ({ jsonrpc: "2.0", id, result: { structuredContent: { data } } }));
  replies.push(
    { jsonrpc: "2.0", id: 50, result: { isError: true, structuredContent: { data: { results: [message] } } } },
    { jsonrpc: "2.0", id: 51, result: { structuredContent: { data: { results: [message] } } } },
  );
  replies.reverse();
  const { relayUrl, usage } = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, JSON_HEADERS).end(JSON.stringify(replies));
  });
  const response = await post(relayUrl, JSON.stringify(calls));
  assert.deepEqual(await response.json(), replies);
  assert.deepEqual(usage, [{ messagesReturned: 9 }]);
});

test("forwards the MCP envelope unmodified and replaces the caller credentials", async (t) => {
  const responseBody = '{ "jsonrpc":"2.0", "id":1, "result":{"tools":[]} }';
  let seen;
  const { codes, warnings, diagnostics, relayUrl, backendUrl } = await startProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen = { method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
    res.writeHead(200, {
      ...JSON_HEADERS,
      "set-cookie": "private-cookie=internal",
      "www-authenticate": `Bearer secret="${BACKEND_TOKEN}"`,
      "x-upstream-url": backendUrl,
    });
    res.end(responseBody);
  });

  const response = await post(relayUrl, MESSAGE, {
    ...JSON_HEADERS,
    authorization: "Bearer synthetic-relay-token",
    cookie: "relay_session=synthetic",
    origin: "https://client.example",
    "x-forwarded-for": "192.0.2.10",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/list",
    "mcp-name": "synthetic-tool",
    accept: "application/json, text/event-stream",
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), responseBody);
  assert.equal(response.headers.get("cache-control"), "no-store");
  for (const header of ["set-cookie", "www-authenticate", "x-upstream-url"]) {
    assert.equal(response.headers.get(header), null);
  }
  assert.equal(seen.method, "POST");
  assert.equal(seen.path, "/mcp");
  assert.equal(seen.body, MESSAGE);
  assert.equal(seen.headers.host, new URL(backendUrl).host);
  assert.equal(seen.headers.authorization, `Bearer ${BACKEND_TOKEN}`);
  assert.equal(seen.headers["mcp-protocol-version"], "2026-07-28");
  assert.equal(seen.headers["mcp-method"], "tools/list");
  assert.equal(seen.headers["mcp-name"], "synthetic-tool");
  assert.equal(seen.headers.accept, "application/json, text/event-stream");
  for (const header of ["cookie", "origin", "x-forwarded-for"]) {
    assert.equal(seen.headers[header], undefined);
  }
  assert.deepEqual(codes, ["ok"]);
  assert.deepEqual(warnings, ["backend_http"]);
  assert.deepEqual(diagnostics, []);
});

test("forwards to a self-signed HTTPS backend and warns without changing default TLS verification", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "imessage-relay-tls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert,
  ], { stdio: "ignore" });

  const seen = [];
  const result = { jsonrpc: "2.0", id: 1, result: { tools: [] } };
  const { codes, warnings, relayUrl, backendUrl } = await startProxy(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, JSON_HEADERS).end(JSON.stringify(result));
  }, { key: readFileSync(key), cert: readFileSync(cert) });

  const response = await post(relayUrl);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), result);
  await assert.rejects(post(backendUrl), error => error.cause?.code === "DEPTH_ZERO_SELF_SIGNED_CERT");
  assert.deepEqual(seen, [{ authorization: `Bearer ${BACKEND_TOKEN}`, body: MESSAGE }]);
  assert.deepEqual(codes, ["ok"]);
  assert.deepEqual(warnings, ["backend_untrusted_certificate"]);
});

test("preserves empty notifications and JSON protocol failures", async (t) => {
  let count = 0;
  const toolError = { jsonrpc: "2.0", id: 1, result: {
    isError: true, structuredContent: { error: { reason: "QUERY_BUDGET_EXCEEDED", message: BACKEND_TOKEN } },
  } };
  const { codes, diagnostics, relayUrl } = await startProxy(t, (req, res) => {
    req.resume();
    if (++count === 1) {
      res.writeHead(202).end();
      return;
    }
    if (count === 2) {
      res.writeHead(429, { ...JSON_HEADERS, "retry-after": "60" }).end('{"error":"rate_limited"}');
      return;
    }
    res.writeHead(200, JSON_HEADERS).end(JSON.stringify(toolError));
  });
  const notification = await post(relayUrl, '{"jsonrpc":"2.0","method":"notifications/initialized"}');
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), "");
  const rateLimited = await post(relayUrl);
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get("retry-after"), "60");
  assert.deepEqual(await rateLimited.json(), { error: "rate_limited" });
  const failedTool = await post(relayUrl);
  assert.equal(failedTool.status, 200);
  assert.deepEqual(await failedTool.json(), toolError);
  assert.deepEqual(codes, ["ok", "upstream_error", "upstream_error"]);
  assert.deepEqual(diagnostics, [
    backendDiagnostic("backend_rate_limited", 429), backendDiagnostic("backend_mcp_query_budget_exceeded", 200),
  ]);
  assert.ok(!JSON.stringify(diagnostics).includes(BACKEND_TOKEN));
});

test("keeps backend auth failures, redirect targets and non-JSON responses private", async (t) => {
  let redirectCalls = 0;
  const redirectUrl = await serve(t, (req, res) => {
    redirectCalls++;
    res.end();
  });
  let responseIndex = 0;
  const { relayUrl, codes, diagnostics } = await startProxy(t, (req, res) => {
    req.resume();
    const responses = [
      [401, { "www-authenticate": `Bearer secret="${BACKEND_TOKEN}"` }, BACKEND_TOKEN],
      [307, { location: redirectUrl }, redirectUrl],
      [200, { "content-type": "text/event-stream" }, `data: ${BACKEND_TOKEN}`],
      [200, JSON_HEADERS, `private invalid body ${BACKEND_TOKEN}`],
    ];
    const [status, headers, body] = responses[responseIndex++];
    res.writeHead(status, headers).end(body);
  });

  const errors = ["upstream_auth_failed", "upstream_error", "upstream_invalid_response", "upstream_invalid_response"];
  for (const error of errors) {
    const response = await post(relayUrl);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("www-authenticate"), null);
    assert.deepEqual(await response.json(), { error });
  }
  assert.equal(redirectCalls, 0);
  assert.deepEqual(codes, errors);
  assert.deepEqual(diagnostics.map(({ code, upstreamStatus }) => [code, upstreamStatus]), [
    ["backend_auth_rejected", 401], ["backend_redirected", 307],
    ["backend_response_content_type", 200], ["backend_response_invalid_json", 200],
  ]);
  assert.match(diagnostics[0].reason, /denied access/);
  assert.ok(!JSON.stringify(diagnostics).includes(BACKEND_TOKEN));
  assert.ok(!JSON.stringify(diagnostics).includes(redirectUrl));
});

test("describes backend network errors without forwarding raw exceptions", async (t) => {
  const { relayUrl, codes, diagnostics } = await startProxy(t, req => req.socket.destroy());
  const response = await post(relayUrl);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "upstream_unavailable" });
  assert.deepEqual(codes, ["upstream_unavailable"]);
  assert.deepEqual(diagnostics, [backendDiagnostic("backend_connection_reset")]);
  for (const [code, expected] of [
    ["ENOTFOUND", "backend_dns_not_found"],
    ["ECONNREFUSED", "backend_connection_refused"],
    ["ERR_SSL_WRONG_VERSION_NUMBER", "backend_tls_failed"],
    [BACKEND_TOKEN, "backend_connection_failed"],
  ]) {
    assert.equal(backendConnectionProblem({ code, message: BACKEND_TOKEN }), expected);
  }
});

test("rejects unsupported methods, encodings and oversized inbound bodies before contacting a backend", async (t) => {
  let calls = 0;
  const { relayUrl, codes, diagnostics } = await startProxy(t, (req, res) => {
    calls++;
    res.writeHead(202).end();
  });
  const get = await fetch(relayUrl);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  const encoded = await post(relayUrl, MESSAGE, { ...JSON_HEADERS, "content-encoding": "gzip" });
  assert.equal(encoded.status, 415);
  const tooLarge = await post(relayUrl, Buffer.alloc(256 * 1024 + 1));
  assert.equal(tooLarge.status, 413);

  const chunkedStatus = await new Promise((resolve, reject) => {
    const incoming = request(relayUrl, { method: "POST", headers: JSON_HEADERS }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    incoming.once("error", reject);
    incoming.write(Buffer.alloc(256 * 1024));
    incoming.end("0");
  });
  assert.equal(chunkedStatus, 413);
  assert.equal(calls, 0);
  assert.deepEqual(codes, ["method_not_allowed", "unsupported_media_type", "request_too_large", "request_too_large"]);
  assert.deepEqual(diagnostics.map(entry => entry.code), [
    "method_not_allowed", "request_content_encoding_unsupported", "request_too_large", "request_too_large",
  ]);
  await Promise.all([get.body.cancel(), encoded.body.cancel(), tooLarge.body.cancel()]);
});

test("bounds a chunked backend response", async (t) => {
  const { relayUrl, codes } = await startProxy(t, (req, res) => {
    req.resume();
    res.writeHead(200, JSON_HEADERS);
    res.write(Buffer.alloc(4 * 1024 * 1024));
    res.end("0");
  });
  const response = await post(relayUrl);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "upstream_response_too_large" });
  assert.deepEqual(codes, ["upstream_response_too_large"]);
});
