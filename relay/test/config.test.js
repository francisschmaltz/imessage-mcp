import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { loadTranscriptionConfig } from "../src/transcription.js";

test("defaults PostgreSQL to self-signed TLS and honors an explicit sslmode", () => {
  const env = {
    PUBLIC_BASE_URL: "https://relay.example.test",
    ADMIN_EMAILS: "admin@example.test",
    STATE_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    DUO_OIDC_ISSUER: "https://duo.example.test/oidc",
    DUO_CLIENT_ID: "test-relay",
    DUO_CLIENT_SECRET: "test-duo-secret",
    OPEN_WEBUI_CLIENT_ID: "imessage",
    OPEN_WEBUI_CLIENT_SECRET: "test-open-webui-secret-for-the-relay",
    OPEN_WEBUI_REDIRECT_URI: "https://chat.example.test/oauth/clients/mcp:imessage/callback",
  };
  const base = "postgresql://relay@db.example.test/imessage";
  const defaults = loadConfig({ ...env, DATABASE_URL: `${base}?application_name=relay` });
  const database = new URL(defaults.databaseUrl);
  assert.equal(database.searchParams.get("sslmode"), "no-verify");
  assert.equal(database.searchParams.get("application_name"), "relay");
  const explicit = `${base}?sslmode=verify-full`;
  assert.equal(loadConfig({ ...env, DATABASE_URL: explicit }).databaseUrl, explicit);
});

test("audio transcription is opt-in and accepts an owner-only bearer token file", t => {
  assert.equal(loadTranscriptionConfig({}), null);
  const dir = mkdtempSync(join(tmpdir(), "relay-transcription-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "token");
  writeFileSync(file, "synthetic-token\n", { mode: 0o600 });
  const env = {
    TRANSCRIPTION_URL: "http://provider.example.test/v1/audio/transcriptions",
    TRANSCRIPTION_MODEL: "whisper-large-v3-turbo-asr-8bit",
    TRANSCRIPTION_TOKEN_FILE: file,
  };
  const config = loadTranscriptionConfig(env);
  assert.equal(config.url.href, env.TRANSCRIPTION_URL);
  assert.equal(config.model, env.TRANSCRIPTION_MODEL);
  assert.equal(config.token, "synthetic-token");
  assert.throws(() => loadTranscriptionConfig({ ...env, TRANSCRIPTION_TOKEN: "duplicate" }), /only one/);
  assert.throws(() => loadTranscriptionConfig({ ...env, TRANSCRIPTION_MODEL: "" }), /TRANSCRIPTION_MODEL/);
  chmodSync(file, 0o644);
  assert.throws(() => loadTranscriptionConfig(env), /0600/);
});
