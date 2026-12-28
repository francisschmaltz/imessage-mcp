import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { probeHostStatus } from "../src/host-status.js";

const TOKEN = "synthetic-status-backend-token-12345";

test("probes aggregate host status, accepts legacy SSE, and keeps only status fields", async (t) => {
  const requests = [];
  const warnings = [];
  const reply = {
    jsonrpc: "2.0", id: 1,
    result: {
      structuredContent: { data: {
        package_version: "3.4.2", index_state: { state: "ready", memory_used_bytes: 12_340_000 }, token: TOKEN,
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
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...reply, result: { isError: true } }));
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const backend = { url: `http://127.0.0.1:${server.address().port}/mcp`, token: TOKEN };
  const options = { warn: warning => warnings.push(warning) };

  assert.deepEqual(await probeHostStatus(backend, options), {
    state: "online", version: "3.4.2", indexState: "ready", indexMb: 12.3,
  });
  assert.deepEqual(await probeHostStatus(backend, options), { state: "unauthorized" });
  assert.deepEqual(await probeHostStatus(backend, options), { state: "error" });
  assert.deepEqual(warnings, ["backend_http", "backend_http", "backend_http"]);
  assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(requests[0].headers["mcp-protocol-version"], "2025-06-18");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].path, "/mcp");
  assert.deepEqual(requests[0].body, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "server_status", arguments: { privacy_mode: "aggregate" } },
  });
});
