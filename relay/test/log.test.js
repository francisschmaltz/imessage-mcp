import assert from "node:assert/strict";
import test from "node:test";
import { createActivityLogger } from "../src/activity.js";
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

test("keeps transcription failure codes and status in recent attachment activity", async () => {
  const activity = [];
  const logger = createActivityLogger({
    store: { appendActivity: async entry => activity.push(entry) },
    log: () => {},
  });
  const failures = [
    ["transcription_disabled", 503], ["transcription_too_large", 413],
    ["transcription_unsupported", 415], ["transcription_failed", 502],
  ];
  for (const [result, status] of failures) {
    logger.log({ event: "attachment_request", result, status, body: "synthetic private transcript" });
  }
  logger.log({ event: "attachment_request", result: "transcription_unrecognized", status: 502 });
  await logger.drain();
  assert.deepEqual(activity.map(({ result, status }) => [result, status]), failures);
  assert.doesNotMatch(JSON.stringify(activity), /synthetic private transcript/);
});

test("records only allowlisted upstream error codes and HTTP status in activity", async () => {
  const activity = [];
  const logger = createActivityLogger({
    store: { appendActivity: async entry => activity.push(entry) },
    log: () => {},
  });
  const privateDetails = { reason: "synthetic reason", body: "synthetic response", token: "synthetic token" };
  for (const entry of [
    { event: "mcp_request", result: "upstream_auth_failed", code: "backend_auth_rejected", upstreamStatus: 401 },
    { event: "attachment_request", result: "upstream_error", code: "full_privacy_required", upstreamStatus: 403 },
    { event: "mcp_request", result: "upstream_unavailable", code: "backend_dns_not_found" },
    { event: "admin_sign_in", result: "denied", code: "duo_token_rejected", upstreamStatus: 400 },
    { event: "attachment_request", result: "transcription_failed", code: "transcription_failed", upstreamStatus: 401 },
    { event: "mcp_request", result: "upstream_error", code: "backend_synthetic_private_value", upstreamStatus: 999 },
    { event: "mcp_request", result: "ok", code: "backend_http_error", upstreamStatus: 500 },
  ]) {
    logger.log({ ...entry, ...privateDetails });
  }
  await logger.drain();
  assert.deepEqual(activity.map(({ upstreamCode, upstreamStatus }) => [upstreamCode, upstreamStatus]), [
    ["backend_auth_rejected", 401], ["full_privacy_required", 403], ["backend_dns_not_found", null],
    ["duo_token_rejected", 400], ["transcription_failed", 401], [null, null], [null, null],
  ]);
  assert.doesNotMatch(JSON.stringify(activity), /synthetic/i);
});
