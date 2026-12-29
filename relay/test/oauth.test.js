import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createOAuth } from "../src/oauth.js";

test("OAuth logs token rejection and database failure without exposing request data", async (t) => {
  const clientSecret = "synthetic-client-secret-for-oauth-tests";
  const invalidSecret = "synthetic-incorrect-client-secret";
  const authorizationCode = "synthetic-authorization-code";
  const config = {
    publicUrl: new URL("https://relay.example.test"),
    stateKey: Buffer.alloc(32, 1),
    webui: {
      clientId: "test-webui",
      clientSecret,
      redirectUri: "https://chat.example.test/oauth/clients/mcp:imessage/callback",
    },
  };
  const entries = [];
  const store = {
    adapter: class {
      async find() {
        throw Object.assign(new Error(`synthetic database problem ${authorizationCode}`), { code: "42501" });
      }
    },
  };
  const provider = createOAuth(config, store, `${config.publicUrl.origin}/mcp`, entry => entries.push(entry));
  const server = createServer(provider.callback()).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/token`;
  const submit = fields => fetch(endpoint, {
    method: "POST",
    body: new URLSearchParams({ client_id: config.webui.clientId, client_secret: clientSecret, ...fields }),
  });

  const wrongSecret = await submit({ client_secret: invalidSecret, grant_type: "authorization_code", code: authorizationCode });
  assert.equal(wrongSecret.status, 401);
  const missingGrant = await submit({});
  assert.equal(missingGrant.status, 400);
  const failedStorage = await submit({ grant_type: "authorization_code", code: authorizationCode });
  assert.equal(failedStorage.status, 500);

  assert.deepEqual(entries.map(({ result, operation, code }) => [result, operation, code]), [
    ["request_error", "token", "client_secret_rejected"],
    ["request_error", "token", "oauth_parameters_missing"],
    ["server_error", "token", "insufficient_permissions"],
  ]);
  assert.match(entries[0].reason, /does not match OPEN_WEBUI_CLIENT_SECRET/);
  assert.equal(entries[1].reason, "The OAuth request is missing grant_type.");
  assert.match(entries[2].reason, /issue or refresh an Open WebUI token.*permission/);
  assert.doesNotMatch(JSON.stringify(entries), /synthetic|https?:\/\/|example\.test/);
});
