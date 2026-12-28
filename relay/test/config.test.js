import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";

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
