import { createHmac, generateKeyPairSync } from "node:crypto";
import Provider, { errors } from "oidc-provider";
import { postgresFailure } from "./startup-diagnostics.js";

export const MCP_SCOPE = "imessage:read";
export const MCP_METADATA = "/.well-known/oauth-protected-resource/mcp";
export const INTERACTION_PATH = "/oauth/interaction";

const oauthOperations = new Map([
  ["authorization", "authorize the Open WebUI connection"],
  ["resume", "resume the Open WebUI authorization"],
  ["token", "issue or refresh an Open WebUI token"],
  ["revocation", "revoke an Open WebUI token"],
  ["introspection", "check an Open WebUI token"],
  ["end_session_confirm", "confirm the previous Open WebUI session ended"],
  ["discovery", "serve the OAuth discovery document"],
  ["jwks", "serve the OAuth public signing keys"],
]);

const oauthReasons = new Map([
  ["access_denied", "Authorization was denied. Verify Duo sign-in and the user's relay assignment."],
  ["invalid_client", "Open WebUI client authentication failed. Check the configured client ID and authentication method."],
  ["invalid_grant", "The authorization code or refresh token cannot be used. Reconnect to the relay from Open WebUI."],
  ["invalid_redirect_uri", "The Open WebUI callback URL does not match OPEN_WEBUI_REDIRECT_URI."],
  ["invalid_request", "The OAuth request is malformed or missing a required parameter. Check the Open WebUI OAuth configuration."],
  ["invalid_scope", "Open WebUI requested a scope that this connection was not granted. Check the imessage:read scope."],
  ["invalid_target", "The requested OAuth resource does not match the relay's public /mcp URL."],
  ["invalid_token", "The token in the OAuth request is invalid, expired, or revoked."],
  ["login_required", "The browser has no valid OAuth login session. Start authorization again in Open WebUI."],
  ["unsupported_grant_type", "The relay supports OAuth authorization-code and refresh-token grants. Check the Open WebUI grant type."],
  ["unsupported_response_type", "The relay issues authorization codes. Check that Open WebUI requests response_type=code."],
  ["unauthorized_client", "The requested OAuth grant is not enabled for the registered Open WebUI client."],
]);

// Provider descriptions and error details may interpolate credentials or request values.
// Translate only exact, known diagnostics into operator-facing text.
const oauthDetails = new Map([
  ["client not found", ["client_id_unknown", "The Open WebUI client ID does not match OPEN_WEBUI_CLIENT_ID."]],
  ["invalid secret provided", ["client_secret_rejected", "The Open WebUI client secret does not match OPEN_WEBUI_CLIENT_SECRET."]],
  ["the provided authentication mechanism does not match the registered client authentication method", [
    "client_auth_method_mismatch", "Open WebUI must send the client ID and secret using client_secret_post.",
  ]],
  ["no client authentication mechanism provided", ["client_auth_missing", "Open WebUI did not send credentials for the OAuth client."]],
  ["client authentication must only be provided using one mechanism", [
    "client_auth_duplicated", "Open WebUI sent more than one client authentication mechanism. Use client_secret_post only.",
  ]],
  ["authorization code not found", ["authorization_code_missing", "The authorization code was not found. Start a new Open WebUI authorization."]],
  ["authorization code is expired", ["authorization_code_expired", "The authorization code expired. Start a new Open WebUI authorization."]],
  ["authorization code already consumed", ["authorization_code_reused", "The authorization code was already exchanged. Start a new Open WebUI authorization."]],
  ["authorization code redirect_uri mismatch", ["authorization_code_redirect_mismatch", "The token request used a different callback URL from the authorization request."]],
  ["refresh token not found", ["refresh_token_missing", "The refresh token is unknown or was revoked. Reconnect from Open WebUI."]],
  ["refresh token is expired", ["refresh_token_expired", "The refresh token expired. Reconnect from Open WebUI."]],
  ["refresh token already used", ["refresh_token_reused", "The refresh token was already rotated. Reconnect from Open WebUI."]],
  ["grant not found", ["oauth_grant_missing", "The stored OAuth grant is missing or was revoked. Reconnect from Open WebUI."]],
  ["grant is expired", ["oauth_grant_expired", "The stored OAuth grant expired. Reconnect from Open WebUI."]],
  ["client mismatch", ["oauth_grant_client_mismatch", "The authorization code or grant was issued to a different OAuth client."]],
  ["The account no longer has a backend.", ["oauth_backend_unassigned", "The linked user no longer has an enabled Mac backend. Check the assignment in the relay admin page."]],
  ["The grant is no longer usable.", ["oauth_grant_revoked", "The relay grant changed or was revoked during token exchange. Reconnect from Open WebUI."]],
  ["The authorization is no longer usable.", ["oauth_token_no_longer_usable", "The authorization code or refresh token expired, was revoked, or was already used. Reconnect from Open WebUI."]],
  ["code_verifier must be provided", ["pkce_verifier_missing", "Open WebUI omitted the PKCE verifier from the token exchange."]],
  ["code_verifier does not match code_challenge", ["pkce_verifier_mismatch", "The PKCE verifier in the token request does not match the authorization challenge."]],
  ["Authorization Server policy requires PKCE to be used for this request", ["pkce_required", "Open WebUI must provide an S256 PKCE challenge when authorizing."]],
  ["failed to parse the request body", ["oauth_body_invalid", "The relay could not parse the OAuth request body."]],
  ["xsrf token invalid", ["oauth_session_form_invalid", "The OAuth session confirmation form expired or its CSRF token did not match. Start the connection again."]],
]);

const oauthFields = new Set([
  "client_id", "client_secret", "code", "code_challenge", "code_challenge_method", "code_verifier",
  "grant_type", "redirect_uri", "refresh_token", "resource", "response_type", "scope", "state", "token",
]);

function oauthRequestFailure(error) {
  const detail = oauthDetails.get(error?.error_detail) ?? oauthDetails.get(error?.error_description);
  if (detail) return { code: detail[0], reason: detail[1] };
  const description = error?.error_description;
  if (error?.error === "invalid_request" && typeof description === "string") {
    const match = description.match(/^missing required parameters? (.+)$/);
    if (match) {
      const fields = [...match[1].matchAll(/'([a-z_]+)'/g)].map(([, field]) => field).filter(field => oauthFields.has(field));
      if (fields.length) return { code: "oauth_parameters_missing", reason: `The OAuth request is missing ${fields.join(", ")}.` };
    }
  }
  const reason = oauthReasons.get(error?.error);
  return reason ? { code: error.error, reason } : {
    code: "oauth_request_rejected",
    reason: "The OAuth endpoint rejected the request. Check the Open WebUI OAuth settings and start the connection again.",
  };
}

function reportOAuthError(log, ctx, error, serverError = false) {
  const route = ctx?.oidc?.route;
  const operation = oauthOperations.has(route) ? route : "oauth_request";
  const action = oauthOperations.get(route) ?? "handle the OAuth request";
  const status = Number.isInteger(ctx?.status) && ctx.status >= 400 && ctx.status < 600
    ? ctx.status
    : serverError ? 500 : 400;
  if (serverError) {
    const { code, reason, errorCode } = postgresFailure(error, "query");
    log({
      event: "oauth", result: "server_error", level: "error", operation, status, errorCode,
      code: code === "storage_query_failed" ? "oauth_operation_failed" : code,
      reason: `The relay could not ${action}.${code === "storage_query_failed" ? "" : ` ${reason}`}`,
    });
    return;
  }
  log({ event: "oauth", result: "request_error", level: "warn", operation, status, ...oauthRequestFailure(error) });
}

export function createOAuth(config, store, resource, log) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const provider = new Provider(config.publicUrl.origin, {
    adapter: store.adapter,
    jwks: { keys: [{ ...privateKey.export({ format: "jwk" }), alg: "RS256" }] },
    clients: [{
      client_id: config.webui.clientId,
      client_secret: config.webui.clientSecret,
      token_endpoint_auth_method: "client_secret_post",
      redirect_uris: [config.webui.redirectUri],
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
      scope: MCP_SCOPE,
    }],
    clientAuthMethods: ["client_secret_post"],
    clientBasedCORS: () => false,
    scopes: [MCP_SCOPE],
    responseTypes: ["code"],
    routes: { authorization: "/authorize" },
    pkce: { required: () => true },
    ttl: {
      AccessToken: 60 * 60,
      RefreshToken: 7 * 24 * 60 * 60,
      Grant: 30 * 24 * 60 * 60,
      Session: 10 * 60,
      Interaction: 10 * 60,
    },
    expiresWithSession: () => false,
    issueRefreshToken: () => true,
    rotateRefreshToken: true,
    cookies: {
      keys: [createHmac("sha256", config.stateKey).update("relay oauth cookies").digest("base64url")],
      long: { secure: true },
      short: { secure: true },
    },
    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, indicator) {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return { audience: resource, scope: MCP_SCOPE, accessTokenFormat: "opaque" };
        },
      },
    },
    interactions: { url: (_ctx, interaction) => `${INTERACTION_PATH}/${interaction.uid}` },
    async findAccount(_ctx, accountId) {
      const user = await store.findUser(accountId);
      if (user?.enabled && user.backendUrl) {
        return { accountId, claims: () => ({ sub: accountId }) };
      }
    },
    renderError(ctx, out) {
      ctx.body = { error: out.error };
    },
  });
  provider.proxy = true;
  for (const event of [
    "error", "authorization.error", "grant.error", "revocation.error", "introspection.error",
    "end_session_confirm.error", "discovery.error", "jwks.error",
  ]) {
    provider.on(event, (ctx, error) => reportOAuthError(log, ctx, error));
  }
  provider.on("server_error", (ctx, error) => reportOAuthError(log, ctx, error, true));
  return provider;
}
