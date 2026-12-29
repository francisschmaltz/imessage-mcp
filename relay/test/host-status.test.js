import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { probeHostStatus, sanitizeHostStatus } from "../src/host-status.js";

const TOKEN = "synthetic-status-backend-token-12345";

test("probes host status using the Mac's privacy setting and keeps only diagnostic fields", async (t) => {
  const requests = [];
  const warnings = [];
  const reply = {
    jsonrpc: "2.0", id: 1,
    result: {
      structuredContent: { data: {
        package_version: "3.4.2",
        index_state: {
          state: "building", memory_used_bytes: 12_340_000, memory_limit_mb: 512,
          progress: 0, indexed_messages: 0, cache_state: { state: "pending", reason: TOKEN },
        },
        conversation_membership: { total_messages: 147 },
        semantic_index: { state: "ready", index_mb: 24.5, windows: 0, partial_coverage: false },
        contacts: { state: "unavailable", reason: TOKEN },
        update: { status: "available", latest_version: "3.4.3", download_url: TOKEN },
        token: TOKEN,
      } },
      content: [{ type: "text", text: TOKEN }],
    },
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, method: req.method, headers: req.headers, body: JSON.parse(Buffer.concat(chunks)) });
    if (requests.length === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`: heartbeat\r\n\r\nevent: message\r\ndata: ${JSON.stringify(reply)}\r\n\r\n`);
    } else if (requests.length === 2) {
      res.writeHead(401).end(TOKEN);
    } else if (requests.length === 3) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...reply, result: {
        isError: true, structuredContent: { error: { reason: "DATABASE_UNAVAILABLE", message: TOKEN } },
      } }));
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(TOKEN);
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const backend = { url: `http://127.0.0.1:${server.address().port}/mcp`, token: TOKEN };
  const options = { warn: warning => warnings.push(warning) };

  assert.deepEqual(await probeHostStatus(backend, options), {
    state: "online", version: "3.4.2", indexState: "building", indexCacheState: "pending",
    indexMb: 12.3, indexLimitMb: 512, indexProgress: 0, indexedMessages: 0, totalMessages: 147,
    semanticState: "ready", semanticIndexMb: 24.5, semanticWindows: 0, semanticPartial: false,
    contactsState: "unavailable", updateState: "available", latestVersion: "3.4.3",
  });
  assert.deepEqual(await probeHostStatus(backend, options), {
    state: "unauthorized", problem: "backend_auth_rejected", httpStatus: 401,
  });
  assert.deepEqual(await probeHostStatus(backend, options), {
    state: "error", problem: "DATABASE_UNAVAILABLE", httpStatus: 200,
  });
  assert.deepEqual(await probeHostStatus(backend, options), {
    state: "error", problem: "backend_response_content_type", httpStatus: 200,
  });
  assert.deepEqual(warnings, ["backend_http", "backend_http", "backend_http", "backend_http"]);
  assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(requests[0].headers["mcp-protocol-version"], "2025-06-18");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].path, "/mcp");
  assert.deepEqual(requests[0].body, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "server_status", arguments: {} },
  });
});

test("preserves available diagnostics and omits malformed or absent fields", () => {
  assert.deepEqual(sanitizeHostStatus({
    state: "online", version: TOKEN, indexMb: 0, indexLimitMb: Infinity,
    indexedMessages: -1, totalMessages: "147", indexProgress: 10, indexState: "cold",
    semanticState: TOKEN, semanticPartial: "false", updateState: TOKEN, latestVersion: TOKEN,
  }), { state: "online", indexState: "cold", indexMb: 0 });
  assert.deepEqual(sanitizeHostStatus({ state: "error", problem: TOKEN }), { state: "error" });
  assert.deepEqual(sanitizeHostStatus({
    state: "unreachable", problem: "backend_dns_not_found", httpStatus: TOKEN, token: TOKEN,
  }), { state: "unreachable", problem: "backend_dns_not_found" });
});
