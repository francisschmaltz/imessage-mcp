import * as oidc from 'openid-client';
import { normalizeEmail } from './config.js';

const SCOPES = ['openid', 'email'];

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Use a plain HTTPS URL.');
  }
  return url;
}

function validateDiscovery(metadata, issuer, issuerUrl) {
  if (metadata.issuer !== issuer || !metadata.response_types_supported?.includes('code') ||
      !metadata.id_token_signing_alg_values_supported?.includes('RS256') ||
      !metadata.code_challenge_methods_supported?.includes('S256') ||
      !metadata.token_endpoint_auth_methods_supported?.includes('client_secret_basic') ||
      (metadata.scopes_supported && SCOPES.some((scope) => !metadata.scopes_supported.includes(scope)))) {
    throw new Error('Unexpected Duo OIDC metadata.');
  }

  const endpoints = [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri];
  if (metadata.userinfo_endpoint !== undefined) endpoints.push(metadata.userinfo_endpoint);
  if (endpoints.some((endpoint) => httpsUrl(endpoint).origin !== issuerUrl.origin)) {
    throw new Error('Duo OIDC endpoints must share the issuer origin.');
  }
}

function verifiedEmail(claims) {
  if (claims.email_verified !== undefined && claims.email_verified !== true) {
    throw new Error('Duo did not verify the email address.');
  }
  // Duo can provide an administrator-managed directory email without the email_verified claim.
  return normalizeEmail(claims.email);
}

export async function createDuo({ issuer, clientId, clientSecret, redirectUri }, { customFetch } = {}) {
  let config;
  let redirectUrl;
  try {
    const issuerUrl = httpsUrl(issuer);
    redirectUrl = httpsUrl(redirectUri);
    config = await oidc.discovery(
      issuerUrl,
      clientId,
      { client_secret: clientSecret, token_endpoint_auth_method: 'client_secret_basic', id_token_signed_response_alg: 'RS256' },
      oidc.ClientSecretBasic(clientSecret),
      { timeout: 10, [oidc.customFetch]: customFetch },
    );
    validateDiscovery(config.serverMetadata(), issuer, issuerUrl);
    oidc.enableNonRepudiationChecks(config);
  } catch {
    throw new Error('Duo OIDC configuration could not be verified.');
  }

  return {
    async begin() {
      try {
        const state = oidc.randomState();
        const nonce = oidc.randomNonce();
        const verifier = oidc.randomPKCECodeVerifier();
        const authorizationUrl = oidc.buildAuthorizationUrl(config, {
          redirect_uri: redirectUrl.href,
          response_type: 'code',
          scope: SCOPES.join(' '),
          state,
          nonce,
          code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
          code_challenge_method: 'S256',
        }).href;
        return { state, nonce, verifier, authorizationUrl };
      } catch {
        throw new Error('Duo sign-in could not be started.');
      }
    },

    async complete(currentUrl, flow) {
      try {
        const { state, nonce, verifier } = flow;
        const callback = new URL(currentUrl);
        const destination = new URL(callback);
        destination.search = '';
        if (destination.href !== redirectUrl.href || !state || !nonce || !verifier) {
          throw new Error('Unexpected Duo OIDC callback.');
        }
        const tokens = await oidc.authorizationCodeGrant(config, callback, {
          expectedState: state,
          expectedNonce: nonce,
          pkceCodeVerifier: verifier,
          idTokenExpected: true,
        });
        const claims = tokens.claims();
        if (claims?.iss !== issuer || !claims.sub) throw new Error('Duo identity is missing.');
        let email = verifiedEmail(claims);
        if (claims.email === undefined && config.serverMetadata().userinfo_endpoint) {
          const userInfo = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub);
          email = verifiedEmail(userInfo);
        }
        if (!email) throw new Error('Duo email is missing.');
        return { email, issuer, subject: claims.sub };
      } catch {
        throw new Error('Duo sign-in could not be verified.');
      }
    },
  };
}
