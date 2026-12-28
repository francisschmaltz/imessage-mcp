import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { createDuo } from '../src/duo.js';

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

function mockProvider({ metadata = {}, claims = {}, userInfo = {}, kid = jwk.kid } = {}) {
  const requests = [];
  let nonce;
  async function customFetch(input, init) {
    const url = String(input);
    const body = init.body ? new URLSearchParams(init.body) : null;
    const headers = new Headers(init.headers);
    requests.push({ url, body, headers });
    if (url === `${issuer}/.well-known/openid-configuration`) {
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
      const now = Math.floor(Date.now() / 1_000);
      const idToken = signIdToken({
        iss: issuer, sub: subject, aud: clientId, iat: now, exp: now + 60, nonce, email: ' User@Example.NET ',
        ...claims,
      }, kid);
      return Response.json({ access_token: 'synthetic-access-token', token_type: 'Bearer', id_token: idToken });
    }
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${issuer}/userinfo`) return Response.json({ sub: subject, email: 'user@example.net', ...userInfo });
    throw new Error('Unexpected synthetic fetch');
  }

  return {
    requests,
    create: () => createDuo({ issuer, clientId, clientSecret, redirectUri }, { customFetch }),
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
  await assert.rejects(duo.complete(mock.callback(flow, 'other-state'), flow), /Duo sign-in could not be verified/);
  assert.equal(mock.requests.length, 1);
});

test('Duo rejects mismatched discovery metadata', async () => {
  for (const metadata of [
    { issuer: 'https://other.example.net/oidc/synthetic' },
    { token_endpoint: 'https://other.example.net/token' },
    { code_challenge_methods_supported: ['plain'] },
  ]) {
    await assert.rejects(mockProvider({ metadata }).create(), /^Error: Duo OIDC configuration could not be verified\.$/);
  }
});
