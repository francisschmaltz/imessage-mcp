import assert from "node:assert/strict";
import { test } from "node:test";
import { knownPostgresFailure, listenerFailure, postgresFailure } from "../src/startup-diagnostics.js";

test("PostgreSQL diagnostics distinguish known startup failures without raw error text", () => {
  for (const [errorCode, code] of [
    ["28P01", "authentication_failed"],
    ["3D000", "database_missing"],
    ["42501", "insufficient_permissions"],
    ["25006", "database_read_only"],
    ["DATABASE_STATE_KEY_MISMATCH", "state_key_mismatch"],
    ["ECONNREFUSED", "connection_refused"],
  ]) {
    const error = Object.assign(new Error("synthetic-credential@private-host"), { code: errorCode });
    const diagnostic = postgresFailure(error, "initialize");
    assert.equal(diagnostic.code, code);
    assert.equal(diagnostic.errorCode, errorCode);
    assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic-credential|private-host/);
  }
  const error = Object.assign(new Error("private error body"), { code: "synthetic-secret" });
  assert.equal(knownPostgresFailure(error), undefined);
  assert.equal(postgresFailure(error, "connect").code, "connection_failed");
  assert.equal(postgresFailure(error, "initialize").code, "storage_query_failed");
  assert.doesNotMatch(JSON.stringify(postgresFailure(error)), /private error body|synthetic-secret/);
});

test("listener errors report a safe bind reason", () => {
  assert.deepEqual(listenerFailure({ code: "EADDRINUSE", message: "private bind address" }), {
    code: "address_in_use",
    reason: "The relay port is already in use. Check PORT.",
  });
});
