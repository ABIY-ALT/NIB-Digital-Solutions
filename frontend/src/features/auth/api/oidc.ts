import { cookies } from 'next/headers';
import * as oauth from 'oauth4webapi';
import { env } from '@/infrastructure/config/env';
import { decryptToken, encryptToken } from '@/infrastructure/security/encrypted-token';

/**
 * Single sign-on with any OpenID Connect provider (authorization code flow,
 * as Auth.js ran it): PKCE (S256), state and nonce, client_secret_basic, the
 * scope "openid profile email". The provider's ID token is then exchanged for
 * an AppCore session (authentication.ts), and the backend verifies it again.
 *
 * Between the redirect to the provider and its return, the state, nonce,
 * PKCE verifier and the page to return to live in one encrypted, httpOnly
 * cookie that lasts 15 minutes and is used once.
 */
export const OIDC_CALLBACK_PATH = '/api/auth/callback/oidc';
export const OIDC_COOKIE =
  process.env.NODE_ENV === 'production' ? '__Host-appcore.oidc' : 'appcore.oidc';
const TRANSACTION_SECONDS = 15 * 60;
const SCOPE = 'openid profile email';
const REQUEST_TIMEOUT_MS = 10_000;

/** A sign-on that cannot go on (the provider refused, the round trip was tampered with or too slow). */
export class SingleSignOnError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SingleSignOnError';
  }
}

interface Transaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  callbackUrl: string;
}

function provider() {
  const e = env();
  if (!e.oidcEnabled) throw new SingleSignOnError('Single sign-on is not configured');
  const issuer = new URL(e.AUTH_OIDC_ISSUER!);
  return {
    issuer,
    client: { client_id: e.AUTH_OIDC_CLIENT_ID! } satisfies oauth.Client,
    clientAuth: oauth.ClientSecretBasic(e.AUTH_OIDC_CLIENT_SECRET!),
    secret: e.AUTH_SECRET,
    // A provider on plain HTTP only in development (a local Keycloak, say).
    // Auth.js allowed it everywhere.
    options: {
      [oauth.allowInsecureRequests]:
        issuer.protocol === 'http:' && process.env.NODE_ENV !== 'production',
    },
  };
}

async function discover(issuer: URL, options: { [oauth.allowInsecureRequests]: boolean }) {
  const response = await oauth.discoveryRequest(issuer, {
    ...options,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return oauth.processDiscoveryResponse(issuer, response);
}

const transactionCookie = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  // Lax: the provider sends the browser back with a top-level GET.
  sameSite: 'lax' as const,
  path: '/',
  maxAge: TRANSACTION_SECONDS,
});

/**
 * Starts a sign-on: remembers the round trip in the transaction cookie and
 * returns the provider's sign-in address. `origin`: this site's public
 * address, for the redirect URI registered with the provider.
 */
export async function beginSingleSignOn(callbackUrl: string, origin: string): Promise<string> {
  const { issuer, client, secret, options } = provider();
  const as = await discover(issuer, options);
  if (!as.authorization_endpoint) {
    throw new SingleSignOnError('The provider does not publish an authorization endpoint');
  }
  const transaction: Transaction = {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    codeVerifier: oauth.generateRandomCodeVerifier(),
    callbackUrl,
  };
  const url = new URL(as.authorization_endpoint);
  url.searchParams.set('client_id', client.client_id);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', new URL(OIDC_CALLBACK_PATH, origin).href);
  url.searchParams.set('scope', SCOPE);
  url.searchParams.set('state', transaction.state);
  url.searchParams.set('nonce', transaction.nonce);
  url.searchParams.set(
    'code_challenge',
    await oauth.calculatePKCECodeChallenge(transaction.codeVerifier),
  );
  url.searchParams.set('code_challenge_method', 'S256');

  const sealed = await encryptToken({ ...transaction }, secret, OIDC_COOKIE, TRANSACTION_SECONDS);
  (await cookies()).set(OIDC_COOKIE, sealed, transactionCookie());
  return url.href;
}

/**
 * Completes a sign-on from the provider's redirect (`callback`, the full
 * request URL): checks the state, redeems the code with the PKCE verifier and
 * checks the ID token (issuer, audience, expiry, nonce). Returns the ID token
 * and the page to go to. Throws SingleSignOnError.
 */
export async function completeSingleSignOn(
  callback: URL,
  origin: string,
): Promise<{ idToken: string; callbackUrl: string }> {
  const { issuer, client, clientAuth, secret, options } = provider();
  const jar = await cookies();
  const sealed = jar.get(OIDC_COOKIE)?.value;
  // One use, whatever happens next.
  jar.delete(OIDC_COOKIE);
  if (!sealed) throw new SingleSignOnError('No sign-on is in progress in this browser');

  let transaction: Transaction;
  try {
    transaction = (await decryptToken(sealed, secret, OIDC_COOKIE)) as unknown as Transaction;
  } catch (error) {
    throw new SingleSignOnError('The sign-on has expired or was tampered with', { cause: error });
  }

  try {
    const as = await discover(issuer, options);
    const parameters = oauth.validateAuthResponse(as, client, callback, transaction.state);
    const response = await oauth.authorizationCodeGrantRequest(
      as,
      client,
      clientAuth,
      parameters,
      new URL(OIDC_CALLBACK_PATH, origin).href,
      transaction.codeVerifier,
      { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    const tokens = await oauth.processAuthorizationCodeResponse(as, client, response, {
      expectedNonce: transaction.nonce,
      requireIdToken: true,
    });
    if (!tokens.id_token) throw new SingleSignOnError('The provider returned no ID token');
    return { idToken: tokens.id_token, callbackUrl: transaction.callbackUrl };
  } catch (error) {
    if (error instanceof SingleSignOnError) throw error;
    // The provider's own answer ("access_denied") or a failed check; no token values.
    const reason =
      error instanceof oauth.AuthorizationResponseError
        ? `The provider refused the sign-on (${error.error})`
        : 'The sign-on could not be completed';
    throw new SingleSignOnError(reason, { cause: error });
  }
}

/**
 * This site's public address, as Auth.js worked it out: AUTH_URL when set;
 * else, only with AUTH_TRUST_HOST=true, the address the reverse proxy reports
 * (X-Forwarded-Host / -Proto); else the request's own.
 */
export function publicOrigin(req: Request): string {
  const configured = process.env.AUTH_URL;
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // not a URL: fall through (env-check reports it)
    }
  }
  const own = new URL(req.url);
  if (!/^(true|1)$/i.test(process.env.AUTH_TRUST_HOST ?? '')) return own.origin;
  const first = (value: string | null) => value?.split(',')[0]?.trim() || undefined;
  const host = first(req.headers.get('x-forwarded-host')) ?? first(req.headers.get('host'));
  const proto = first(req.headers.get('x-forwarded-proto')) ?? own.protocol.replace(/:$/, '');
  if (!host || !/^https?$/.test(proto)) return own.origin;
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return own.origin;
  }
}
