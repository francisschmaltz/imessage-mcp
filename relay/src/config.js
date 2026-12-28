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
  let url;
  try { url = new URL(value); } catch { throw new Error(`Check ${name}.`); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (originOnly && url.pathname !== "/")) throw new Error(`Check ${name}.`);
  return url;
}

export function loadConfig(env = process.env) {
  const publicUrl = configuredUrl(required(env, "PUBLIC_BASE_URL"), "PUBLIC_BASE_URL", { originOnly: true });
  const duoIssuer = required(env, "DUO_OIDC_ISSUER");
  configuredUrl(duoIssuer, "DUO_OIDC_ISSUER");
  const redirectUri = required(env, "OPEN_WEBUI_REDIRECT_URI");
  const redirectUrl = configuredUrl(redirectUri, "OPEN_WEBUI_REDIRECT_URI");
  if (!/^\/oauth\/clients\/mcp:[a-zA-Z0-9_-]+\/callback$/.test(redirectUrl.pathname)) {
    throw new Error("Check the Open WebUI MCP callback path.");
  }
  const adminEmails = new Set(required(env, "ADMIN_EMAILS").split(",").map(normalizeEmail));
  if (adminEmails.has(null)) throw new Error("Check ADMIN_EMAILS.");
  const stateKeyValue = required(env, "STATE_ENCRYPTION_KEY");
  const stateKey = Buffer.from(stateKeyValue, "base64");
  if (stateKey.length !== 32 || stateKey.toString("base64") !== stateKeyValue) {
    throw new Error("STATE_ENCRYPTION_KEY must be 32 bytes encoded as standard base64.");
  }
  const clientSecret = required(env, "OPEN_WEBUI_CLIENT_SECRET");
  if (Buffer.byteLength(clientSecret) < 32) throw new Error("Use at least 32 bytes for the Open WebUI client secret.");
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Check PORT.");
  const database = URL.parse(required(env, "DATABASE_URL"));
  if (!database || !["postgres:", "postgresql:"].includes(database.protocol) ||
      database.pathname.length < 2 || database.hash) throw new Error("Check DATABASE_URL.");
  if (!database.searchParams.has("sslmode")) database.searchParams.set("sslmode", "no-verify");

  return {
    publicUrl, adminEmails, databaseUrl: database.href, stateKey, port,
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
      try { url = new URL(value); } catch { throw new Error("Enter a valid MCP URL."); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
          url.search || url.hash || url.pathname !== "/mcp" || url.origin === publicUrl.origin) {
        throw new Error("Enter a backend HTTP or HTTPS URL ending in /mcp.");
      }
      return url.href;
    },
  };
}
