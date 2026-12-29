import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { createDuo, duoFailure } from '../src/duo.js';

const issuer = 'https://duo.example.net/oidc/synthetic';
const redirectUri = 'https://relay.example.net/oauth/duo/callback';
const clientId = 'synthetic-client';
const clientSecret = 'synthetic-client-secret';
const subject = 'synthetic-subject';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };

function signIdToken(payload, kid) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = `${encode({ alg: 'RS256', kid })}.${encode(payload)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

function mockProvider({
  metadata = {}, claims = {}, userInfo = {}, kid = jwk.kid, configuredIssuer = issuer,
  discoveryUrl = `${issuer}/.well-known/openid-configuration`, tokenError, corruptSignature = false, responses = new Map(),
} = {}) {
  const requests = [];
  let nonce;
  async function customFetch(input, init) {
    const url = String(input);
    const body = init.body ? new URLSearchParams(init.body) : null;
    const headers = new Headers(init.headers);
    requests.push({ url, body, headers });
    if (responses.has(url)) return responses.get(url)();
    if (url === discoveryUrl) {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        userinfo_endpoint: `${issuer}/userinfo`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
        id_token_signing_alg_values_supported: ['RS256'],
        scopes_supported: ['openid', 'email'],
        ...metadata,
      });
    }
    if (url === `${issuer}/token`) {
      if (tokenError) return Response.json(tokenError, { status: 401 });
      const now = Math.floor(Date.now() / 1_000);
      let idToken = signIdToken({
        iss: issuer, sub: subject, aud: clientId, iat: now, exp: now + 60, nonce, email: ' User@Example.NET ',
        ...claims,
      }, kid);
      if (corruptSignature) {
        const parts = idToken.split('.');
        const signature = Buffer.from(parts[2], 'base64url');
        signature[0] ^= 1;
        parts[2] = signature.toString('base64url');
        idToken = parts.join('.');
      }
      return Response.json({ access_token: 'synthetic-access-token', token_type: 'Bearer', id_token: idToken });
    }
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${issuer}/userinfo`) return Response.json({ sub: subject, email: 'user@example.net', ...userInfo });
    throw new Error('Unexpected synthetic fetch');
  }

  return {
    requests,
    create: () => createDuo({ issuer: configuredIssuer, clientId, clientSecret, redirectUri }, { customFetch }),
    callback(flow, state = flow.state) {
      nonce = flow.nonce;
      const url = new URL(redirectUri);
      url.searchParams.set('code', 'synthetic-code');
      url.searchParams.set('state', state);
      return url;
    },
  };
}

test('Duo uses authorization code, PKCE S256 and signed OIDC identity', async () => {
  const mock = mockProvider();
  const duo = await mock.create();
  const flow = await duo.begin();
  const authorization = new URL(flow.authorizationUrl);
  assert.equal(authorization.origin + authorization.pathname, `${issuer}/authorize`);
  assert.equal(authorization.searchParams.get('scope'), 'openid email');
  assert.equal(authorization.searchParams.get('state'), flow.state);
  assert.equal(authorization.searchParams.get('nonce'), flow.nonce);
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorization.searchParams.get('code_challenge'), createHash('sha256').update(flow.verifier).digest('base64url'));
  assert.equal(authorization.searchParams.get('redirect_uri'), redirectUri);

  assert.deepEqual(await duo.complete(mock.callback(flow), flow), { email: 'user@example.net', issuer, subject });
  const tokenRequest = mock.requests.find(({ url }) => url === `${issuer}/token`);
  const [scheme, encodedCredentials] = tokenRequest.headers.get('authorization').split(' ');
  assert.equal(scheme, 'Basic');
  assert.deepEqual(Buffer.from(encodedCredentials, 'base64').toString().split(':').map(decodeURIComponent), [clientId, clientSecret]);
  assert.equal(tokenRequest.body.get('code_verifier'), flow.verifier);
  assert.equal(tokenRequest.body.get('redirect_uri'), redirectUri);
  assert.ok(mock.requests.some(({ url }) => url === `${issuer}/jwks`));
  assert.ok(!mock.requests.some(({ url }) => url === `${issuer}/userinfo`));
});

test('Duo only accepts UserInfo email for the signed subject', async () => {
  const mock = mockProvider({ claims: { email: undefined } });
  const duo = await mock.create();
  const flow = await duo.begin();
  assert.equal((await duo.complete(mock.callback(flow), flow)).email, 'user@example.net');
  assert.ok(mock.requests.some(({ url }) => url === `${issuer}/userinfo`));

  const mismatch = mockProvider({ claims: { email: undefined }, userInfo: { sub: 'other-subject' } });
  const rejectedDuo = await mismatch.create();
  const rejectedFlow = await rejectedDuo.begin();
  await assert.rejects(rejectedDuo.complete(mismatch.callback(rejectedFlow), rejectedFlow), /^Error: Duo sign-in could not be verified\.$/);
});

test('Duo rejects an explicitly unverified email, unknown signing key, wrong audience, or wrong nonce', async () => {
  for (const options of [
    { claims: { email_verified: false } },
    { kid: 'unknown-key' },
    { claims: { aud: 'different-client' } },
    { claims: { nonce: 'different-nonce' } },
  ]) {
    const mock = mockProvider(options);
    const duo = await mock.create();
    const flow = await duo.begin();
    await assert.rejects(duo.complete(mock.callback(flow), flow), /^Error: Duo sign-in could not be verified\.$/);
  }
});

test('Duo rejects the wrong state before making a token request', async () => {
  const mock = mockProvider();
  const duo = await mock.create();
  const flow = await duo.begin();
  await assert.rejects(duo.complete(mock.callback(flow, 'other-state'), flow), error => duoFailure(error).code === 'duo_callback_invalid');
  assert.equal(mock.requests.length, 1);
});

test('Duo rejects mismatched discovery metadata', async () => {
  for (const [metadata, code, missing] of [
    [{ issuer: 'https://other.example.net/oidc/synthetic' }, 'duo_issuer_mismatch'],
    [{ token_endpoint: 'https://other.example.net/token' }, 'duo_endpoint_invalid'],
    [{ code_challenge_methods_supported: ['plain'] }, 'duo_discovery_invalid', /PKCE S256/],
    [{ scopes_supported: ['openid'] }, 'duo_discovery_invalid', /the email scope/],
  ]) {
    await assert.rejects(mockProvider({ metadata }).create(), error => {
      const failure = duoFailure(error);
      assert.equal(failure.code, code);
      if (missing) assert.match(failure.reason, missing);
      return true;
    });
  }
});

test('Duo accepts a root issuer or direct discovery URL and binds sign-in to the advertised issuer', async () => {
  const rootIssuer = new URL(issuer).origin;
  const rootDiscovery = `${rootIssuer}/.well-known/openid-configuration`;
  const directDiscovery = `${issuer}/.well-known/openid-configuration`;
  for (const [configuredIssuer, discoveryUrl, advertisedIssuer] of [
    [`${rootIssuer}/`, rootDiscovery, rootIssuer],
    [directDiscovery, directDiscovery, issuer],
  ]) {
    const mock = mockProvider({
      configuredIssuer, discoveryUrl, metadata: { issuer: advertisedIssuer }, claims: { iss: advertisedIssuer },
    });
    const duo = await mock.create();
    const flow = await duo.begin();
    assert.equal(new URL(flow.authorizationUrl).searchParams.get('client_id'), clientId);
    assert.equal((await duo.complete(mock.callback(flow), flow)).issuer, advertisedIssuer);
  }
  const malicious = mockProvider({ configuredIssuer: directDiscovery, metadata: { issuer: 'https://other.example.net' } });
  await assert.rejects(malicious.create(), error => duoFailure(error).code === 'duo_issuer_mismatch');
});

test('Duo accepts JSON metadata at a custom path and restores the token and signing-key transport', async () => {
  const discoveryUrl = `${new URL(issuer).origin}/provider/metadata.json`;
  const derivedUrl = `${discoveryUrl}/.well-known/openid-configuration`;
  for (const status of [404, 405]) {
    const mock = mockProvider({
      configuredIssuer: discoveryUrl, discoveryUrl,
      responses: new Map([[derivedUrl, () => new Response(null, { status })]]),
    });
    const duo = await mock.create();
    const flow = await duo.begin();
    assert.equal((await duo.complete(mock.callback(flow), flow)).issuer, issuer);
    assert.deepEqual(mock.requests.map(request => request.url), [derivedUrl, discoveryUrl, `${issuer}/token`, `${issuer}/jwks`]);
    assert.equal(mock.requests[1].headers.has('authorization'), false);
  }
});

test('Duo custom metadata fallback rejects HTML and a foreign issuer, and does not retry other HTTP failures', async () => {
  const discoveryUrl = `${new URL(issuer).origin}/provider/login`;
  const derivedUrl = `${discoveryUrl}/.well-known/openid-configuration`;
  const cases = [
    [404, new Map([[discoveryUrl, () => new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } })]]), {}, 'duo_discovery_invalid', 2],
    [404, new Map(), { issuer: 'https://other.example.net' }, 'duo_issuer_mismatch', 2],
    [403, new Map(), {}, 'duo_discovery_http_error', 1],
  ];
  for (const [status, responses, metadata, code, requests] of cases) {
    responses.set(derivedUrl, () => new Response(null, { status }));
    const mock = mockProvider({ configuredIssuer: discoveryUrl, discoveryUrl, metadata, responses });
    await assert.rejects(mock.create(), error => duoFailure(error).code === code);
    assert.equal(mock.requests.length, requests);
  }
});

test('Duo diagnostics report the upstream status and reject raw provider details', async () => {
  const privateDetail = 'synthetic-provider-secret';
  const offline = await createDuo({ issuer, clientId, clientSecret, redirectUri }, {
    customFetch: async () => new Response(privateDetail, { status: 404 }),
  }).catch(error => duoFailure(error));
  assert.equal(offline.code, 'duo_discovery_http_error');
  assert.equal(offline.upstreamStatus, 404);
  assert.doesNotMatch(JSON.stringify(offline), /synthetic-provider-secret/);

  const mock = mockProvider({ tokenError: { error: 'invalid_client', error_description: privateDetail } });
  const duo = await mock.create();
  const flow = await duo.begin();
  const invalidClient = await duo.complete(mock.callback(flow), flow).catch(error => duoFailure(error));
  assert.equal(invalidClient.code, 'duo_client_auth_failed');
  assert.equal(invalidClient.upstreamStatus, 401);
  assert.doesNotMatch(JSON.stringify(invalidClient), /synthetic-provider-secret/);
});

test('Duo diagnostics distinguish callback, token exchange and signing failures', async () => {
  const tokenResponse = respond => ({ responses: new Map([[`${issuer}/token`, respond]]) });
  const cases = [
    [{}, 'duo_callback_invalid', /missing the authorization code/, undefined, callback => callback.searchParams.delete('code')],
    [tokenResponse(() => Response.json({ error: 'invalid_grant', error_description: 'synthetic-private-detail' }, { status: 400 })),
      'duo_token_rejected', /rejected the authorization code/, 400],
    [tokenResponse(() => new Response('synthetic-private-detail', { status: 403 })), 'duo_provider_http_error', /HTTP 403/, 403],
    [tokenResponse(() => Response.json({ access_token: 'synthetic-private-detail', token_type: 'Bearer' })),
      'duo_token_response_invalid', /invalid id_token field/],
    [{ claims: { nonce: undefined, private_detail: 'synthetic-private-detail' } }, 'duo_identity_invalid', /missing its required nonce claim/],
    [{ claims: { aud: 'synthetic-private-detail' } }, 'duo_identity_invalid', /invalid aud claim/],
    [{ corruptSignature: true }, 'duo_identity_invalid', /signature did not verify/],
    [{ kid: 'synthetic-private-detail' }, 'duo_signing_keys_invalid', /signing key set/],
  ];
  for (const [options, code, reason, upstreamStatus, editCallback] of cases) {
    const mock = mockProvider(options);
    const duo = await mock.create();
    const flow = await duo.begin();
    const callback = mock.callback(flow);
    editCallback?.(callback);
    await assert.rejects(duo.complete(callback, flow), error => {
      const diagnostic = duoFailure(error);
      assert.equal(diagnostic.code, code);
      assert.equal(diagnostic.upstreamStatus, upstreamStatus);
      assert.match(diagnostic.reason, reason);
      assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic-private-detail/);
      return true;
    });
  }
});
