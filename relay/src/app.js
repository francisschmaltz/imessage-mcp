import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { adminPage, verifyAdminForm } from "./admin.js";
import { findAttachmentLink, issueAttachmentLink } from "./attachment-links.js";
import { backendUrlFailure } from "./config.js";
import { duoFailure } from "./duo.js";
import { createOAuth, INTERACTION_PATH, MCP_METADATA, MCP_SCOPE } from "./oauth.js";
import {
  ATTACHMENT_LINK_PATH, ATTACHMENT_PATH, proxyAttachment, proxyAttachmentDownload, proxyAttachmentLink, proxyMcp,
} from "./proxy.js";
import { knownPostgresFailure } from "./startup-diagnostics.js";

export const DUO_CALLBACK = "/oauth/duo/callback";
const BROWSER_COOKIE = "__Host-relay-browser";
const ADMIN_COOKIE = "__Host-relay-admin";
const FLOW_TTL = 10 * 60;
const ADMIN_TTL = 8 * 60 * 60;
const DUO_VERIFICATION_FAILED = "The relay could not verify the Duo sign-in.";
const duoAccessDenials = new Set(["duo_access_denied", "duo_email_missing", "duo_email_unverified"]);
const randomId = () => randomBytes(32).toString("base64url");
const opaque = /^[A-Za-z0-9_-]{20,128}$/;
// The ingress can send the Nomad service name as the upstream Host.
const nomadServiceAuthority = /^imessage-relay(?::([0-9]{1,5}))?$/;
const identityReasons = {
  admin_not_allowed: "Duo verified the account, but its email is not listed in ADMIN_EMAILS.",
  account_not_invited: "Duo verified the account, but its email has not been added to the relay’s Users page.",
  account_disabled: "The relay account is disabled. Enable access for this user in the admin page.",
  account_backend_missing: "The relay account has no Mac backend assigned. Add its MCP URL and bearer token in the admin page.",
  duo_identity_invalid: "Duo did not provide a usable email, issuer, and subject for this account.",
  duo_identity_changed: "The Duo issuer or subject does not match the identity already linked to this relay account.",
  duo_identity_already_linked: "That Duo identity is already linked to a different relay account.",
  duo_result_expired: "The relay could not use the completed Duo sign-in because its saved result was already used or expired.",
  mcp_grant_inactive: "The user's OAuth grant expired or was revoked before the relay could forward the request. Reconnect the user in Open WebUI.",
};

function tokenFailure(authorization, bearer, token, clientId, resource) {
  if (!authorization) return { code: "mcp_bearer_missing", reason: "The MCP request did not include a bearer token. Connect the relay in Open WebUI to authorize this user." };
  if (!bearer) return { code: "mcp_bearer_malformed", reason: "The MCP Authorization header did not contain a bearer token in the expected format." };
  if (!token) return { code: "mcp_token_inactive", reason: "The relay does not recognize the MCP access token or it has expired or been revoked. Reconnect this user in Open WebUI." };
  if (token.clientId !== clientId) return { code: "mcp_token_client_mismatch", reason: "The MCP access token belongs to a different OAuth client than the configured Open WebUI client." };
  if (token.aud !== resource) return { code: "mcp_token_audience_mismatch", reason: "The MCP access token was issued for a different resource than this relay's MCP endpoint." };
  if (token.isSenderConstrained()) return { code: "mcp_token_sender_constrained", reason: "The access token is bound to a sender and cannot be used as a plain bearer token here." };
  if (!token.scopes.has(MCP_SCOPE)) return { code: "mcp_token_scope_missing", reason: "The access token does not grant the imessage:read scope required by the relay." };
  return undefined;
}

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

function acceptsHost(header, publicUrl) {
  const host = header?.toLowerCase() ?? "";
  if (host === publicUrl.host || (!publicUrl.port && host === `${publicUrl.host}:443`)) return true;
  const service = nomadServiceAuthority.exec(host);
  if (!service) return false;
  if (service[1] === undefined) return true;
  const port = Number(service[1]);
  return port >= 1 && port <= 65535;
}

function requestFailure(error, operation) {
  const database = knownPostgresFailure(error);
  if (database) return { ...database, operation };
  const errorCode = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError"
    : error instanceof SyntaxError ? "SyntaxError" : undefined;
  return {
    operation, code: "relay_internal_failure", errorCode,
    reason: `The relay encountered ${errorCode ? `a JavaScript ${errorCode}` : "an unexpected internal error"} while trying to ${operation}.`,
  };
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
    let signIn;
    try {
      signIn = await duo.begin();
    } catch (error) {
      log({ event: "duo_sign_in", result: "failed", status: 500, ...duoFailure(error) });
      respond(res, 500, "Duo sign-in could not be started.");
      return;
    }
    const { authorizationUrl, ...flow } = signIn;
    await store.putTransient("duo", flow.state, { ...flow, browser, interactionUid }, FLOW_TTL);
    setCookie(res, BROWSER_COOKIE, browser, FLOW_TTL);
    redirect(res, authorizationUrl);
  }

  async function finishDuo(req, res, url) {
    const state = url.searchParams.get("state");
    const browser = cookie(req, BROWSER_COOKIE);
    const pending = browser && opaque.test(state ?? "") && await store.getTransient("duo", state);
    if (!browser || !pending || pending.browser !== browser) {
      const reason = !browser ? "The Duo callback did not carry the browser session cookie for this sign-in."
        : !opaque.test(state ?? "") ? "The Duo callback did not carry a valid OAuth state value."
          : !pending ? "The relay no longer has a pending sign-in for the Duo callback state. It may have expired or been used."
            : "The Duo callback arrived in a different browser session from the one that started the sign-in.";
      log({ event: "duo_sign_in", result: "failed", code: "duo_callback_state_invalid", reason, status: 400 });
      respond(res, 400, "This sign-in expired. Start again.");
      return;
    }
    const flow = await store.takeTransient("duo", state);
    if (!flow) {
      log({ event: "duo_sign_in", result: "failed", code: "duo_callback_state_consumed", status: 400,
        reason: "The Duo callback state expired or was consumed before this callback could finish." });
      respond(res, 400, "This sign-in expired. Start again.");
      return;
    }
    let identity;
    let duoDenial;
    try {
      identity = await duo.complete(url, flow);
    } catch (error) {
      duoDenial = duoFailure(error);
    }

    const admin = !flow.interactionUid;
    let denialCode = admin && identity && !config.adminEmails.has(identity.email) ? "admin_not_allowed" : "duo_identity_invalid";
    const account = identity && (!admin || config.adminEmails.has(identity.email))
      ? await store.bindIdentity(identity, { admin, onDenied: code => { denialCode = code; } })
      : undefined;
    const denial = duoDenial ?? { code: denialCode, reason: identityReasons[denialCode] };
    if (!admin) {
      if (!account) log({ event: "mcp_sign_in", result: "denied", ...denial });
      await store.putTransient("duo-result", flow.interactionUid, {
        accountId: account?.id, browser, duoVerificationFailed: Boolean(duoDenial),
      }, FLOW_TTL);
      redirect(res, `${INTERACTION_PATH}/${flow.interactionUid}`);
      return;
    }
    if (!account) {
      const status = duoDenial && !duoAccessDenials.has(duoDenial.code) ? 502 : 403;
      let message = "This Duo account cannot administer the relay.";
      if (status === 502) message = `${DUO_VERIFICATION_FAILED} Check the relay’s stderr logs.`;
      else if (duoDenial) message = duoDenial.reason;
      else if (denialCode === "admin_not_allowed") message = "Your Duo email needs to be listed in ADMIN_EMAILS to administer the relay.";
      log({ event: "admin_sign_in", result: "denied", status, ...denial });
      respond(res, status, message);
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
    } catch (error) {
      const diagnostic = knownPostgresFailure(error) ?? { code: "oauth_interaction_expired",
        reason: "The relay could not find an active Open WebUI authorization session for this request. Reconnect in Open WebUI." };
      log({ event: "oauth", result: "request_error", operation: "load authorization interaction", status: 400, ...diagnostic });
      respond(res, 400, "This authorization expired. Reconnect in Open WebUI.");
      return;
    }
    const { uid, prompt, session, params, grantId } = details;
    if (path !== `${INTERACTION_PATH}/${uid}` || params.client_id !== config.webui.clientId) {
      log({ event: "oauth", result: "request_error", code: "oauth_interaction_mismatch", status: 400,
        reason: path !== `${INTERACTION_PATH}/${uid}` ? "The request path did not match its Open WebUI authorization session."
          : "The OAuth client for this authorization session did not match OPEN_WEBUI_CLIENT_ID." });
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
      if (result?.accountId) log({ event: "mcp_sign_in", result: "ok", accountId: result.accountId });
      else if (!result) log({ event: "mcp_sign_in", result: "denied", code: "duo_result_expired", reason: identityReasons.duo_result_expired });
      await provider.interactionFinished(req, res, result?.accountId
        ? { login: { accountId: result.accountId } }
        : { error: "access_denied", error_description: result?.duoVerificationFailed
          ? DUO_VERIFICATION_FAILED : "No enabled MCP backend is assigned to this Duo account." },
      { mergeWithLastSubmission: false });
      return;
    }
    const account = session?.accountId && await store.findUser(session.accountId);
    if (prompt.name !== "consent" || !account?.enabled || !account.backendUrl) {
      const code = !account ? "account_not_invited" : !account.enabled ? "account_disabled" : "account_backend_missing";
      log({ event: "oauth", result: "request_error", code: prompt.name !== "consent" ? "oauth_prompt_unexpected" : code,
        reason: prompt.name !== "consent" ? "The relay received an OAuth interaction that was neither sign-in nor consent."
          : identityReasons[code] });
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
      else {
        log({ event: "admin_request", result: "denied", code: "admin_session_invalid", status: 401,
          reason: session ? "The admin session’s account is no longer in ADMIN_EMAILS." : "The request did not have an active admin session. Sign in through Duo before using the admin form." });
        respond(res, 401, "Sign in first.");
      }
      return;
    }
    if (path === "/admin") {
      await adminPage(req, res, { store, csrfToken: session.csrf, validateBackendUrl: config.validateBackendUrl, checkHost, log });
      return;
    }
    if (req.method !== "POST") {
      log({ event: "admin_request", result: "denied", code: "admin_logout_method", status: 405,
        reason: "The admin logout endpoint accepts only POST from the sign-out form." });
      respond(res, 405, "", { allow: "POST" });
      return;
    }
    if (!await verifyAdminForm(req, session.csrf, log)) {
      respond(res, 403, "The form expired. Reload the admin page.", { connection: "close" });
      return;
    }
    await store.deleteTransient("admin", sessionId);
    setCookie(res, ADMIN_COOKIE, "", 0);
    respond(res, 200, "Signed out.");
  }

  async function forwardMacRequest(req, res, path) {
    const attachment = path !== "/mcp";
    const link = path === ATTACHMENT_LINK_PATH;
    const started = performance.now();
    let result = "internal_error";
    let accountId;
    let warning;
    let diagnostic;
    let usage;
    let operation = "check the MCP request origin";
    try {
      const requestOrigin = req.headers.origin;
      if (requestOrigin && requestOrigin !== origin && requestOrigin !== webuiOrigin) {
        result = "origin_denied";
        diagnostic = { code: "mcp_origin_not_allowed",
          reason: "The MCP request origin did not match PUBLIC_BASE_URL or the Open WebUI origin in OPEN_WEBUI_REDIRECT_URI." };
        respond(res, 403, { error: result }, { connection: "close" });
        return;
      }
      operation = "look up and validate the MCP access token";
      const authorization = req.headers.authorization;
      const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]{20,512})$/i)?.[1];
      const token = bearer && await provider.AccessToken.find(bearer);
      diagnostic = tokenFailure(authorization, bearer, token, config.webui.clientId, resource);
      if (diagnostic) {
        result = "unauthorized";
        respond(res, 401, { error: result }, { "www-authenticate": challenge, connection: "close" });
        return;
      }
      accountId = token.accountId;
      operation = "load the user’s Mac backend and verify its OAuth grant";
      let denialCode = "account_backend_missing";
      const backend = await store.findBackend(accountId, bearer, code => { denialCode = code; }, { attachmentLink: link });
      if (!backend) {
        result = "backend_unassigned";
        diagnostic = { code: denialCode, reason: identityReasons[denialCode] };
        respond(res, 403, { error: result }, { connection: "close" });
        return;
      }
      try {
        config.validateBackendUrl(backend.url);
      } catch (error) {
        result = "backend_url_denied";
        diagnostic = backendUrlFailure(error);
        respond(res, 502, { error: result }, { connection: "close" });
        return;
      }
      const warn = code => { warning = code; };
      const diagnose = details => { diagnostic = details; };
      if (link) {
        operation = "check the attachment on the assigned Mac";
        result = await proxyAttachmentLink(req, res, backend, warn, diagnose, async (attachmentId, reference, size) => {
          operation = "save the attachment download link";
          if (res.destroyed) return "client_disconnected";
          const download = await issueAttachmentLink(store, origin, {
            accountId, attachmentId, reference, size, binding: backend.attachmentBinding,
          });
          if (!download) {
            const code = "mcp_grant_inactive";
            diagnostic = { code, reason: identityReasons[code] };
            respond(res, 401, { error: "unauthorized" }, { "www-authenticate": challenge, connection: "close" });
            return "unauthorized";
          }
          respond(res, 200, download);
          return "ok";
        });
      } else {
        operation = attachment ? "stream the attachment from the assigned Mac" : "forward the MCP request to the assigned Mac";
        const reportUsage = details => { usage = details; };
        result = attachment
          ? await proxyAttachment(req, res, backend, warn, diagnose, reportUsage, config.transcription)
          : await proxyMcp(req, res, backend, warn, diagnose, reportUsage);
      }
    } catch (error) {
      diagnostic = requestFailure(error, operation);
      respondToFailure(res);
    } finally {
      log({
        event: link ? "attachment_link" : attachment ? "attachment_request" : "mcp_request",
        result, accountId, warning,
        status: result === "internal_error" ? 500 : res.statusCode,
        durationMs: Math.round(performance.now() - started), ...diagnostic, ...usage,
      });
    }
  }

  async function downloadAttachment(req, res, url) {
    const started = performance.now();
    if (req.method !== "GET") {
      respond(res, 405, { error: "method_not_allowed" }, { allow: "GET", connection: "close" });
      return;
    }
    const link = await findAttachmentLink(store, url);
    if (!link) {
      respond(res, 404, "This attachment link is invalid or expired.");
      return;
    }
    const { accountId, attachmentId, reference, binding } = link;
    let result = "internal_error";
    let diagnostic;
    let warning;
    let usage;
    let operation = "verify access to the assigned Mac for the attachment download";
    try {
      const backend = await store.findAttachmentBackend(accountId, binding);
      if (!backend) {
        result = "attachment_link_revoked";
        diagnostic = { code: "attachment_link_revoked",
          reason: "The relay account, Mac assignment, or OAuth grant for the download link is no longer active." };
        respond(res, 404, "This attachment link is invalid or expired.");
        return;
      }
      try {
        config.validateBackendUrl(backend.url);
      } catch (error) {
        result = "backend_url_denied";
        diagnostic = backendUrlFailure(error);
        respond(res, 502, { error: result });
        return;
      }
      operation = "stream the original attachment from the assigned Mac";
      result = await proxyAttachmentDownload(req, res, backend, attachmentId, reference,
        code => { warning = code; }, details => { diagnostic = details; }, details => { usage = details; });
    } catch (error) {
      diagnostic = requestFailure(error, operation);
      respondToFailure(res);
    } finally {
      log({ event: "attachment_download", result, accountId, warning, status: res.statusCode,
        durationMs: Math.round(performance.now() - started), ...diagnostic, ...usage });
    }
  }

  function respondToFailure(res) {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else respond(res, 500, { error: "internal_error" }, { connection: "close" });
  }

  async function route(req, res, request) {
    if (req.url === "/healthz" && req.method === "GET") {
      respond(res, 200, { ok: true });
      return;
    }
    if (!acceptsHost(req.headers.host, config.publicUrl)) {
      log({ event: "relay_request", result: "request_error", code: "relay_host_header_mismatch", status: 400,
        reason: "The request Host header must match the host in PUBLIC_BASE_URL or the Nomad service name imessage-relay." });
      respond(res, 400, { error: "invalid_host" }, { connection: "close" });
      return;
    }
    const url = req.url?.startsWith("/") && !req.url.startsWith("//") ? URL.parse(req.url, origin) : null;
    if (!url || url.origin !== origin) {
      log({ event: "relay_request", result: "request_error", code: "relay_request_target_invalid", status: 400,
        reason: "The HTTP request target must be a path on this relay’s configured public origin." });
      respond(res, 400, { error: "invalid_url" }, { connection: "close" });
      return;
    }
    // Keep OAuth URLs on the public origin even when the ingress uses the internal service name.
    req.headers.host = config.publicUrl.host;
    delete req.headers.forwarded;
    delete req.headers["x-forwarded-host"];
    delete req.headers["x-forwarded-port"];
    delete req.headers["x-forwarded-for"];
    req.headers["x-forwarded-proto"] = "https";
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cache-control", "no-store");

    const path = url.pathname;
    if (path === "/mcp" || path === ATTACHMENT_PATH || path === ATTACHMENT_LINK_PATH) return forwardMacRequest(req, res, path);
    if (path.startsWith("/a/")) {
      request.operation = "look up the attachment download link";
      return downloadAttachment(req, res, url);
    }
    if (path === "/admin" || path === "/admin/logout") {
      request.operation = path === "/admin" ? "load the relay admin session or page" : "end the relay admin session";
      return admin(req, res, path);
    }
    if (req.method === "GET" && path === DUO_CALLBACK) {
      request.operation = "complete the Duo callback and link the relay identity";
      return finishDuo(req, res, url);
    }
    if (req.method === "GET" && path.startsWith(`${INTERACTION_PATH}/`)) {
      request.operation = "complete the Open WebUI sign-in or consent interaction";
      return interaction(req, res, path);
    }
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
    request.operation = "handle the OAuth endpoint request";
    return oauth(req, res);
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    const request = { operation: "parse the incoming relay request" };
    route(req, res, request).catch(error => {
      log({ event: "relay_request", result: "internal_error", status: 500, ...requestFailure(error, request.operation) });
      respondToFailure(res);
    });
  });
}
