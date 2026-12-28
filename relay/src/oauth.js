import { createHmac, generateKeyPairSync } from "node:crypto";
import Provider, { errors } from "oidc-provider";

export const MCP_SCOPE = "imessage:read";
export const MCP_METADATA = "/.well-known/oauth-protected-resource/mcp";
export const INTERACTION_PATH = "/oauth/interaction";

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
  provider.on("error", () => log({ event: "oauth", result: "request_error" }));
  provider.on("server_error", () => log({ event: "oauth", result: "server_error" }));
  return provider;
}
