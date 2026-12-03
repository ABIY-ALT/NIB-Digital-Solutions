import { randomBytes } from 'node:crypto';
import { deriveKey, hmac, safeEqual } from '@/infrastructure/security/sealed';

/**
 * CSRF protection for BFF route handlers (double-submit, signed token bound
 * to the session).
 *
 * proxy.ts issues the cookie; the browser echoes it in X-CSRF-Token on every
 * state-changing request (and every form carries it as a hidden field, see
 * shared/ui/csrf-field.tsx); route handlers verify that header and cookie
 * match and that the signature is ours FOR THE CURRENT SESSION. The signature
 * covers the backend session id, so a token minted for another session (or
 * for no session) is refused: a token planted from elsewhere (cookie tossing)
 * or kept from before sign-in does not authorise a signed-in request. Signing
 * in or out therefore rotates the token. Server actions additionally rely on
 * Next.js' built-in Origin check.
 */
export const CSRF_COOKIE = 'appcore.csrf';
export const CSRF_HEADER = 'x-csrf-token';
/**
 * Request header proxy.ts sets (overwriting whatever the browser sent) to hand
 * the current token to server rendering for the forms' hidden field. Never
 * read for verification: only CSRF_HEADER, sent by our own JavaScript, is.
 */
export const CSRF_RENDER_HEADER = 'x-appcore-form-csrf';

/** What the token is bound to: the backend session id, or nothing when signed out. */
export type CsrfBinding = string | null | undefined;

// Signed-out tokens keep the original `hmac(nonce)` form, so cookies issued
// before session binding stay valid for anonymous requests.
const signed = (nonce: string, binding: CsrfBinding) => (binding ? `${binding}|${nonce}` : nonce);

export function issueCsrfToken(secret: string, binding?: CsrfBinding): string {
  const nonce = randomBytes(18).toString('base64url');
  return `${nonce}.${hmac(signed(nonce, binding), deriveKey(secret, 'csrf'))}`;
}

export function isValidCsrfToken(
  token: string | undefined | null,
  secret: string,
  binding?: CsrfBinding,
): boolean {
  if (!token) return false;
  const [nonce, sig] = token.split('.');
  return (
    !!nonce && !!sig && safeEqual(sig, hmac(signed(nonce, binding), deriveKey(secret, 'csrf')))
  );
}

export function verifyCsrf(
  cookieToken: string | undefined,
  headerToken: string | null,
  secret: string,
  binding?: CsrfBinding,
): boolean {
  return (
    !!cookieToken &&
    !!headerToken &&
    safeEqual(cookieToken, headerToken) &&
    isValidCsrfToken(cookieToken, secret, binding)
  );
}
