import { loadTranscriptionConfig } from "./transcription.js";

function required(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

export function normalizeEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function configuredUrl(value, name, { originOnly = false } = {}) {
  const url = URL.parse(value);
  if (!url) throw new Error(`${name} must be a valid absolute URL.`);
  if (url.protocol !== "https:") throw new Error(`${name} must start with https://.`);
  if (url.username || url.password) throw new Error(`${name} must not include a username or password in the URL.`);
  if (url.search || url.hash) throw new Error(`${name} must not include a query string or fragment.`);
  if (originOnly && url.pathname !== "/") throw new Error(`${name} must be the relay’s HTTPS origin without a path.`);
  return url;
}

const backendUrlReasons = new Map([
  ["backend_url_malformed", "The backend URL is not a valid absolute URL. Enter the Mac's full MCP URL."],
  ["backend_url_scheme", "The backend URL must start with http:// or https://."],
  ["backend_url_credentials", "The backend URL contains a username or password. Enter the bearer token in its separate field."],
  ["backend_url_query_or_fragment", "The backend URL contains a query or fragment. Use the Mac's /mcp endpoint without either."],
  ["backend_url_path", "The backend URL path must be exactly /mcp."],
  ["backend_url_relay_origin", "The backend URL points back to the relay. Enter the Mac's MCP endpoint instead."],
]);

function invalidBackendUrl(code) {
  const message = code === "backend_url_malformed"
    ? "Enter a valid MCP URL."
    : "Enter a backend HTTP or HTTPS URL ending in /mcp.";
  return Object.assign(new Error(message), { code });
}

export function backendUrlFailure(error) {
  const reason = backendUrlReasons.get(error?.code);
  return reason ? { code: error.code, reason } : {
    code: "backend_url_invalid",
    reason: "The backend URL must be an HTTP or HTTPS /mcp endpoint without credentials, a query, or a fragment. It must point to the Mac instead of the relay.",
  };
}

export function loadConfig(env = process.env) {
  const publicUrl = configuredUrl(required(env, "PUBLIC_BASE_URL"), "PUBLIC_BASE_URL", { originOnly: true });
  const duoIssuer = required(env, "DUO_OIDC_ISSUER");
  configuredUrl(duoIssuer, "DUO_OIDC_ISSUER");
  const redirectUri = required(env, "OPEN_WEBUI_REDIRECT_URI");
  const redirectUrl = configuredUrl(redirectUri, "OPEN_WEBUI_REDIRECT_URI");
  if (!/^\/oauth\/clients\/mcp:[a-zA-Z0-9_-]+\/callback$/.test(redirectUrl.pathname)) {
    throw new Error("OPEN_WEBUI_REDIRECT_URI must end in /oauth/clients/mcp:<connection-id>/callback.");
  }
  const adminEmails = new Set(required(env, "ADMIN_EMAILS").split(",").map(normalizeEmail));
  if (adminEmails.has(null)) throw new Error("ADMIN_EMAILS must be a comma-separated list of valid email addresses with no empty entries.");
  const stateKeyValue = required(env, "STATE_ENCRYPTION_KEY");
  const stateKey = Buffer.from(stateKeyValue, "base64");
  if (stateKey.length !== 32 || stateKey.toString("base64") !== stateKeyValue) {
    throw new Error("STATE_ENCRYPTION_KEY must be 32 bytes encoded as standard base64.");
  }
  const clientSecret = required(env, "OPEN_WEBUI_CLIENT_SECRET");
  if (Buffer.byteLength(clientSecret) < 32) throw new Error("Use at least 32 bytes for the Open WebUI client secret.");
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");
  const database = URL.parse(required(env, "DATABASE_URL"));
  if (!database) throw new Error("DATABASE_URL could not be parsed. Use postgresql://user:password@host:port/database and percent-encode reserved characters in the password.");
  if (!["postgres:", "postgresql:"].includes(database.protocol)) throw new Error("DATABASE_URL must start with postgres:// or postgresql://.");
  if (database.hash) throw new Error("DATABASE_URL contains a URL fragment. Encode any # in the database password as %23.");
  if (database.pathname.length < 2) throw new Error("DATABASE_URL is missing the database name after the host and port.");
  if (!database.searchParams.has("sslmode")) database.searchParams.set("sslmode", "no-verify");

  return {
    publicUrl, adminEmails, databaseUrl: database.href, stateKey, port,
    transcription: loadTranscriptionConfig(env),
    host: env.HOST ?? "127.0.0.1",
    duo: {
      issuer: duoIssuer,
      clientId: required(env, "DUO_CLIENT_ID"),
      clientSecret: required(env, "DUO_CLIENT_SECRET"),
    },
    webui: {
      clientId: required(env, "OPEN_WEBUI_CLIENT_ID"),
      clientSecret, redirectUri,
    },
    validateBackendUrl(value) {
      let url;
      try { url = new URL(value); } catch { throw invalidBackendUrl("backend_url_malformed"); }
      if (!["http:", "https:"].includes(url.protocol)) throw invalidBackendUrl("backend_url_scheme");
      if (url.username || url.password) throw invalidBackendUrl("backend_url_credentials");
      if (url.search || url.hash) throw invalidBackendUrl("backend_url_query_or_fragment");
      if (url.pathname !== "/mcp") throw invalidBackendUrl("backend_url_path");
      if (url.origin === publicUrl.origin) throw invalidBackendUrl("backend_url_relay_origin");
      return url.href;
    },
  };
}
