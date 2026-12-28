import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { adminPage, verifyAdminForm } from "./admin.js";
import { createOAuth, INTERACTION_PATH, MCP_METADATA, MCP_SCOPE } from "./oauth.js";
import { proxyMcp } from "./proxy.js";

export const DUO_CALLBACK = "/oauth/duo/callback";
const BROWSER_COOKIE = "__Host-relay-browser";
const ADMIN_COOKIE = "__Host-relay-admin";
const FLOW_TTL = 10 * 60;
const ADMIN_TTL = 8 * 60 * 60;
const randomId = () => randomBytes(32).toString("base64url");
const opaque = /^[A-Za-z0-9_-]{20,128}$/;

function cookie(req, name) {
  const prefix = `${name}=`;
  const value = req.headers.cookie?.split(";").map(pair => pair.trim())
    .find(pair => pair.startsWith(prefix))?.slice(prefix.length);
  return opaque.test(value ?? "") ? value : undefined;
}

function setCookie(res, name, value, maxAge) {
  res.appendHeader("set-cookie", `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}

function respond(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    ...extraHeaders,
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function redirect(res, location) {
  respond(res, 303, "", { location });
}

export function createRelay({ config, store, duo, checkHost, log = () => {} }) {
  const origin = config.publicUrl.origin;
  const resource = `${origin}/mcp`;
  const webuiOrigin = new URL(config.webui.redirectUri).origin;
  const challenge = `Bearer resource_metadata="${origin}${MCP_METADATA}", scope="${MCP_SCOPE}"`;
  const provider = createOAuth(config, store, resource, log);
  const oauth = provider.callback();

  async function beginDuo(req, res, interactionUid) {
    const browser = cookie(req, BROWSER_COOKIE) ?? randomId();
    const { authorizationUrl, ...flow } = await duo.begin();
    await store.putTransient("duo", flow.state, { ...flow, browser, interactionUid }, FLOW_TTL);
    setCookie(res, BROWSER_COOKIE, browser, FLOW_TTL);
    redirect(res, authorizationUrl);
  }

  async function finishDuo(req, res, url) {
    const state = url.searchParams.get("state");
    const browser = cookie(req, BROWSER_COOKIE);
    const pending = browser && opaque.test(state ?? "") && await store.getTransient("duo", state);
    if (!browser || !pending || pending.browser !== browser) {
      respond(res, 400, "This sign-in expired. Start again.");
      return;
    }
    const flow = await store.takeTransient("duo", state);
    if (!flow) {
      respond(res, 400, "This sign-in expired. Start again.");
      return;
    }
    let identity;
    try {
      identity = await duo.complete(url, flow);
    } catch {
      log({ event: "duo_sign_in", result: "failed" });
    }

    const admin = !flow.interactionUid;
    const account = identity && (!admin || config.adminEmails.has(identity.email))
      ? await store.bindIdentity(identity, { admin })
      : undefined;
    if (!admin) {
      await store.putTransient("duo-result", flow.interactionUid, { accountId: account?.id, browser }, FLOW_TTL);
      redirect(res, `${INTERACTION_PATH}/${flow.interactionUid}`);
      return;
    }
    if (!account) {
      log({ event: "admin_sign_in", result: "denied" });
      respond(res, 403, "This Duo account cannot administer the relay.");
      return;
    }
    const oldSession = cookie(req, ADMIN_COOKIE);
    if (oldSession) await store.deleteTransient("admin", oldSession);
    const session = randomId();
    await store.putTransient("admin", session, { email: account.email, csrf: randomId() }, ADMIN_TTL);
    setCookie(res, ADMIN_COOKIE, session, ADMIN_TTL);
    log({ event: "admin_sign_in", result: "ok", accountId: account.id });
    redirect(res, "/admin");
  }

  async function interaction(req, res, path) {
    let details;
    try {
      details = await provider.interactionDetails(req, res);
    } catch {
      respond(res, 400, "This authorization expired. Reconnect in Open WebUI.");
      return;
    }
    const { uid, prompt, session, params, grantId } = details;
    if (path !== `${INTERACTION_PATH}/${uid}` || params.client_id !== config.webui.clientId) {
      respond(res, 400, "Invalid authorization.");
      return;
    }
    if (prompt.name === "login") {
      const pending = await store.getTransient("duo-result", uid);
      if (!pending || pending.browser !== cookie(req, BROWSER_COOKIE)) {
        await beginDuo(req, res, uid);
        return;
      }
      const result = await store.takeTransient("duo-result", uid);
      log({ event: "mcp_sign_in", result: result?.accountId ? "ok" : "denied", accountId: result?.accountId });
      await provider.interactionFinished(req, res, result?.accountId
        ? { login: { accountId: result.accountId } }
        : { error: "access_denied", error_description: "No enabled MCP backend is assigned to this Duo account." },
      { mergeWithLastSubmission: false });
      return;
    }
    const account = session?.accountId && await store.findUser(session.accountId);
    if (prompt.name !== "consent" || !account?.enabled || !account.backendUrl) {
      await provider.interactionFinished(req, res, { error: "access_denied" });
      return;
    }
    const grant = (grantId && await provider.Grant.find(grantId))
      || new provider.Grant({ accountId: account.id, clientId: config.webui.clientId });
    if (prompt.details.missingOIDCScope?.includes(MCP_SCOPE)) grant.addOIDCScope(MCP_SCOPE);
    grant.addResourceScope(resource, MCP_SCOPE);
    await provider.interactionFinished(req, res, { consent: { grantId: await grant.save() } });
  }

  async function admin(req, res, path) {
    const sessionId = cookie(req, ADMIN_COOKIE);
    const session = sessionId && await store.getTransient("admin", sessionId);
    if (!session || !config.adminEmails.has(session.email)) {
      if (path === "/admin" && req.method === "GET") await beginDuo(req, res);
      else respond(res, 401, "Sign in first.");
      return;
    }
    if (path === "/admin") {
      await adminPage(req, res, { store, csrfToken: session.csrf, validateBackendUrl: config.validateBackendUrl, checkHost });
      return;
    }
    if (req.method !== "POST") {
      respond(res, 405, "", { allow: "POST" });
      return;
    }
    if (!await verifyAdminForm(req, session.csrf)) {
      respond(res, 403, "The form expired. Reload the admin page.", { connection: "close" });
      return;
    }
    await store.deleteTransient("admin", sessionId);
    setCookie(res, ADMIN_COOKIE, "", 0);
    respond(res, 200, "Signed out.");
  }

  async function mcp(req, res) {
    const started = performance.now();
    let result = "internal_error";
    let accountId;
    let warning;
    try {
      const requestOrigin = req.headers.origin;
      if (requestOrigin && requestOrigin !== origin && requestOrigin !== webuiOrigin) {
        result = "origin_denied";
        respond(res, 403, { error: result }, { connection: "close" });
        return;
      }
      const bearer = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{20,512})$/i)?.[1];
      const token = bearer && await provider.AccessToken.find(bearer);
      if (!token || token.clientId !== config.webui.clientId || token.aud !== resource ||
          token.isSenderConstrained() || !token.scopes.has(MCP_SCOPE)) {
        result = "unauthorized";
        respond(res, 401, { error: result }, { "www-authenticate": challenge, connection: "close" });
        return;
      }
      accountId = token.accountId;
      const backend = await store.findBackend(accountId, bearer);
      if (!backend) {
        result = "backend_unassigned";
        respond(res, 403, { error: result }, { connection: "close" });
        return;
      }
      try {
        config.validateBackendUrl(backend.url);
      } catch {
        result = "backend_url_denied";
        respond(res, 502, { error: result }, { connection: "close" });
        return;
      }
      result = await proxyMcp(req, res, backend, code => { warning = code; });
    } finally {
      log({
        event: "mcp_request", result, accountId, warning,
        status: result === "internal_error" ? 500 : res.statusCode,
        durationMs: Math.round(performance.now() - started),
      });
    }
  }

  async function route(req, res) {
    if (req.url === "/healthz" && req.method === "GET") {
      respond(res, 200, { ok: true });
      return;
    }
    if (req.headers.host?.toLowerCase() !== config.publicUrl.host || !req.url?.startsWith("/")) {
      respond(res, 400, { error: "invalid_host" }, { connection: "close" });
      return;
    }
    const url = new URL(req.url, origin);
    if (url.origin !== origin || req.url.startsWith("//")) {
      respond(res, 400, { error: "invalid_url" }, { connection: "close" });
      return;
    }
    // The relay accepts a single configured origin behind its TLS ingress.
    // Keep client-provided proxy headers out of the OAuth provider's URL construction.
    delete req.headers.forwarded;
    delete req.headers["x-forwarded-host"];
    delete req.headers["x-forwarded-port"];
    delete req.headers["x-forwarded-for"];
    req.headers["x-forwarded-proto"] = "https";
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cache-control", "no-store");

    const path = url.pathname;
    if (path === "/mcp") return mcp(req, res);
    if (path === "/admin" || path === "/admin/logout") return admin(req, res, path);
    if (req.method === "GET" && path === DUO_CALLBACK) return finishDuo(req, res, url);
    if (req.method === "GET" && path.startsWith(`${INTERACTION_PATH}/`)) return interaction(req, res, path);
    if (req.method === "GET" && (path === MCP_METADATA || path === "/.well-known/oauth-protected-resource")) {
      respond(res, 200, {
        resource, authorization_servers: [origin], scopes_supported: [MCP_SCOPE], bearer_methods_supported: ["header"],
      });
      return;
    }
    if (req.method === "GET" && path === "/authorize") {
      const prompts = (url.searchParams.get("prompt") ?? "").split(" ").filter(value => value && value !== "none");
      url.searchParams.set("prompt", [...new Set([...prompts, "login"])].join(" "));
      if (!url.searchParams.has("scope")) url.searchParams.set("scope", MCP_SCOPE);
      req.url = `${path}${url.search}`;
    }
    return oauth(req, res);
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    route(req, res).catch(() => {
      log({ event: "relay_request", result: "internal_error" });
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else respond(res, 500, { error: "internal_error" }, { connection: "close" });
    });
  });
}
