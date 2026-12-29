import assert from "node:assert/strict";
import test from "node:test";
import { createRelayLogger } from "../src/log.js";

test("writes full failure reasons and transport warnings to stderr and normal activity to stdout", () => {
  const stdout = [];
  const stderr = [];
  const log = createRelayLogger({
    stdout: { write: line => stdout.push(JSON.parse(line)) },
    stderr: { write: line => stderr.push(JSON.parse(line)) },
  });
  log({ event: "startup", result: "ready" });
  log({ event: "mcp_request", result: "ok", status: 200 });
  log({ event: "mcp_request", result: "ok", warning: "backend_http" });
  log({ event: "startup", result: "storage_failed", code: "postgres_authentication_failed", errorCode: "28P01",
    reason: "PostgreSQL rejected the configured username or password.", rawError: "synthetic credential" });
  assert.deepEqual(stdout.map(entry => entry.level), ["info", "info"]);
  assert.deepEqual(stderr.map(entry => entry.level), ["warn", "error"]);
  assert.match(stderr[0].warningReason, /plain HTTP/);
  assert.equal(stderr[1].reason, "PostgreSQL rejected the configured username or password.");
  assert.equal(stderr[1].errorCode, "28P01");
  assert.doesNotMatch(JSON.stringify(stderr), /synthetic credential/);
});
