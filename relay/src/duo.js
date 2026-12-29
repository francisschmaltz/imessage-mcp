import * as oidc from 'openid-client';
import { normalizeEmail } from './config.js';
import { connectivityFailure } from './startup-diagnostics.js';

const SCOPES = ['openid', 'email'];
const REQUEST_TIMEOUT_SECONDS = 10;
const duoReasons = {
  duo_configuration_invalid: 'Check DUO_OIDC_ISSUER and the relay callback URL. Both must use HTTPS.',
  duo_discovery_failed: 'Duo OIDC discovery failed. Check the issuer URL and the relay’s access to Duo.',
  duo_discovery_http_error: 'The Duo discovery endpoint returned an unexpected HTTP status. Check DUO_OIDC_ISSUER.',
  duo_discovery_invalid: 'Duo returned invalid or incompatible OIDC metadata. Use the Generic OIDC Relying Party issuer and check its signing and PKCE settings.',
  duo_issuer_mismatch: 'Duo’s advertised issuer does not match the configured issuer or discovery origin.',
  duo_endpoint_invalid: 'Duo OIDC endpoints must use HTTPS and share the issuer origin.',
  duo_provider_timeout: 'The connection to Duo timed out.',
  duo_provider_unreachable: 'The relay could not reach Duo. Check DNS and outbound HTTPS from the relay.',
  duo_provider_tls_failed: 'Duo TLS certificate validation failed. Check whether the relay trusts the certificate chain.',
  duo_begin_failed: 'The relay could not construct a Duo authorization request.',
  duo_callback_invalid: 'The Duo callback lacked valid sign-in state or used an unexpected redirect URL.',
  duo_access_denied: 'Duo denied the authorization request.',
  duo_client_auth_failed: 'Duo rejected the relay credentials. Check DUO_CLIENT_ID and DUO_CLIENT_SECRET.',
  duo_token_exchange_failed: 'Duo did not complete the authorization code exchange.',
  duo_identity_invalid: 'Duo returned an identity that could not be verified.',
  duo_userinfo_failed: 'The relay could not verify the Duo UserInfo response.',
  duo_email_unverified: 'Duo reported that the account’s email address is unverified.',
  duo_email_missing: 'Duo did not return a usable email address. Check the directory email mapping and email scope.',
  duo_failed: 'Duo authentication failed.',
};

class DuoError extends Error {
  constructor(message, code, { upstreamStatus, errorCode, reason } = {}) {
    super(message);
    this.code = code;
    this.upstreamStatus = upstreamStatus;
    this.errorCode = errorCode;
    this.reason = reason;
  }
}

export function duoFailure(error) {
  const { code = 'duo_failed', reason, upstreamStatus, errorCode } = error instanceof DuoError ? error : {};
  return { code, reason: reason ?? duoReasons[code], ...(upstreamStatus && { upstreamStatus }), ...(errorCode && { errorCode }) };
}

function classifyFailure(error, fallback) {
  if (error instanceof DuoError) return error;
  const status = error?.cause instanceof Response ? error.cause.status : error?.status;
  const upstreamStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const connectivity = connectivityFailure(error);
  if (connectivity) {
    const code = connectivity.code === 'connection_timed_out' ? 'duo_provider_timeout'
      : connectivity.code === 'tls_failed' ? 'duo_provider_tls_failed' : 'duo_provider_unreachable';
    return { code, errorCode: connectivity.errorCode };
  }
  if (fallback === 'duo_discovery_failed') {
    if (error?.code === 'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED' && error?.cause?.attribute === 'issuer') {
      return { code: 'duo_issuer_mismatch' };
    }
    if (upstreamStatus && upstreamStatus !== 200) return { code: 'duo_discovery_http_error', upstreamStatus };
    if (upstreamStatus === 200 || ['OAUTH_INVALID_RESPONSE', 'OAUTH_PARSE_ERROR'].includes(error?.code)) {
      return { code: 'duo_discovery_invalid' };
    }
  }
  if (error instanceof oidc.AuthorizationResponseError) {
    return { code: error.error === 'access_denied' ? 'duo_access_denied' : 'duo_callback_invalid' };
  }
  if (fallback === 'duo_token_exchange_failed') {
    if (error?.code === 'OAUTH_INVALID_RESPONSE' && error.cause?.cause?.parameters instanceof URLSearchParams) {
      return { code: 'duo_callback_invalid' };
    }
    if ((error instanceof oidc.ResponseBodyError && error.error === 'invalid_client') || upstreamStatus === 401) {
      return { code: 'duo_client_auth_failed', upstreamStatus };
    }
    if (['OAUTH_JWT_CLAIM_COMPARISON_FAILED', 'OAUTH_JWT_TIMESTAMP_CHECK_FAILED', 'OAUTH_KEY_SELECTION_FAILED'].includes(error?.code)) {
      return { code: 'duo_identity_invalid' };
    }
  }
  return { code: fallback, upstreamStatus };
}

function wrapDuoError(message, error, fallback) {
  const { code, upstreamStatus, errorCode, reason } = classifyFailure(error, fallback);
  return new DuoError(message, code, { upstreamStatus, errorCode, reason });
}

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Use a plain HTTPS URL.');
  }
  return url;
}

function validateDiscovery(metadata, configuredUrl) {
  let issuerUrl;
  try {
    issuerUrl = httpsUrl(metadata.issuer);
  } catch {
    throw new DuoError('Invalid Duo issuer URL.', 'duo_discovery_invalid');
  }
  // openid-client verifies the advertised issuer when resolving an issuer URL.
  // For a direct metadata URL it skips that check, so bind it to the configured origin here.
  if (issuerUrl.origin !== configuredUrl.origin) throw new DuoError('Unexpected Duo issuer.', 'duo_issuer_mismatch');
  const missing = [
    !metadata.response_types_supported?.includes('code') && 'the authorization code response type',
    !metadata.id_token_signing_alg_values_supported?.includes('RS256') && 'RS256 ID-token signing',
    !metadata.code_challenge_methods_supported?.includes('S256') && 'PKCE S256',
    !metadata.token_endpoint_auth_methods_supported?.includes('client_secret_basic') && 'client_secret_basic token authentication',
    ...SCOPES.map(scope => metadata.scopes_supported && !metadata.scopes_supported.includes(scope) && `the ${scope} scope`),
  ].filter(Boolean);
  if (missing.length) {
    throw new DuoError('Unexpected Duo OIDC metadata.', 'duo_discovery_invalid', {
      reason: `Duo discovery metadata does not advertise ${missing.join(', ')}. Check the Generic OIDC Relying Party settings in Duo.`,
    });
  }

  const endpoints = [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri];
  if (metadata.userinfo_endpoint !== undefined) endpoints.push(metadata.userinfo_endpoint);
  try {
    if (endpoints.every(endpoint => httpsUrl(endpoint).origin === issuerUrl.origin)) return metadata.issuer;
  } catch {
    // An invalid endpoint has the same fix as an endpoint on the wrong origin.
  }
  throw new DuoError('Unexpected Duo OIDC endpoint.', 'duo_endpoint_invalid');
}

function verifiedEmail(claims) {
  if (claims.email_verified !== undefined && claims.email_verified !== true) {
    throw new DuoError('Duo did not verify the email address.', 'duo_email_unverified');
  }
  // Duo can provide an administrator-managed directory email without the email_verified claim.
  return normalizeEmail(claims.email);
}

async function discoverProvider(configuredUrl, clientId, clientSecret, customFetch) {
  const metadata = { client_secret: clientSecret, token_endpoint_auth_method: 'client_secret_basic', id_token_signed_response_alg: 'RS256' };
  const authentication = oidc.ClientSecretBasic(clientSecret);
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_SECONDS * 1000);
  const fetchProvider = customFetch ?? fetch;
  const fetchMetadata = (url, init) => fetchProvider(url, { ...init, signal: deadline });
  const options = { timeout: REQUEST_TIMEOUT_SECONDS, [oidc.customFetch]: fetchMetadata };
  let config;
  try {
    config = await oidc.discovery(configuredUrl, clientId, metadata, authentication, options);
  } catch (error) {
    if (configuredUrl.pathname.includes('/.well-known/') || !(error?.cause instanceof Response) ||
        ![404, 405].includes(error.cause.status)) throw error;
    await error.cause.body?.cancel().catch(() => {});
    // Select openid-client's direct metadata mode and fetch the configured URL for this request only.
    const directDiscovery = new URL('/.well-known/openid-configuration', configuredUrl);
    config = await oidc.discovery(directDiscovery, clientId, metadata, authentication, {
      ...options, [oidc.customFetch]: (_url, init) => fetchMetadata(configuredUrl.href, init),
    });
  }
  config[oidc.customFetch] = customFetch;
  return config;
}

export async function createDuo({ issuer, clientId, clientSecret, redirectUri }, { customFetch } = {}) {
  let config;
  let redirectUrl;
  let verifiedIssuer;
  let stage = 'duo_configuration_invalid';
  try {
    const configuredUrl = httpsUrl(issuer);
    redirectUrl = httpsUrl(redirectUri);
    stage = 'duo_discovery_failed';
    config = await discoverProvider(configuredUrl, clientId, clientSecret, customFetch);
    verifiedIssuer = validateDiscovery(config.serverMetadata(), configuredUrl);
    oidc.enableNonRepudiationChecks(config);
  } catch (error) {
    throw wrapDuoError('Duo OIDC configuration could not be verified.', error, stage);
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
      } catch (error) {
        throw wrapDuoError('Duo sign-in could not be started.', error, 'duo_begin_failed');
      }
    },

    async complete(currentUrl, flow) {
      let stage = 'duo_callback_invalid';
      try {
        const { state, nonce, verifier } = flow;
        const callback = new URL(currentUrl);
        const destination = new URL(callback);
        destination.search = '';
        if (destination.href !== redirectUrl.href || !state || !nonce || !verifier) {
          throw new Error('Unexpected Duo OIDC callback.');
        }
        stage = 'duo_token_exchange_failed';
        const tokens = await oidc.authorizationCodeGrant(config, callback, {
          expectedState: state,
          expectedNonce: nonce,
          pkceCodeVerifier: verifier,
          idTokenExpected: true,
        });
        stage = 'duo_identity_invalid';
        const claims = tokens.claims();
        if (claims?.iss !== verifiedIssuer || !claims.sub) throw new Error('Duo identity is missing.');
        let email = verifiedEmail(claims);
        if (claims.email === undefined && config.serverMetadata().userinfo_endpoint) {
          stage = 'duo_userinfo_failed';
          const userInfo = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub);
          email = verifiedEmail(userInfo);
        }
        if (!email) throw new DuoError('Duo email is missing.', 'duo_email_missing');
        return { email, issuer: verifiedIssuer, subject: claims.sub };
      } catch (error) {
        throw wrapDuoError('Duo sign-in could not be verified.', error, stage);
      }
    },
  };
}
