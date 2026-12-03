'use client';

import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { CSRF_COOKIE } from '@/infrastructure/api/api-fetch';

/** Name of the hidden field that carries the anti-CSRF token in every form. */
export const CSRF_FIELD = 'csrf_token';

const CsrfTokenContext = createContext('');

/** The request's CSRF token as server rendering received it from proxy.ts. */
export function CsrfTokenProvider({
  token,
  children,
}: Readonly<{ token: string | undefined; children: ReactNode }>) {
  return <CsrfTokenContext.Provider value={token ?? ''}>{children}</CsrfTokenContext.Provider>;
}

function cookieToken(): string | undefined {
  const entry = document.cookie.split('; ').find((c) => c.startsWith(`${CSRF_COOKIE}=`));
  return entry ? decodeURIComponent(entry.slice(CSRF_COOKIE.length + 1)) : undefined;
}

const noSubscription = () => () => {};

/**
 * Synchronizer token of a form: the same session-bound token the BFF checks
 * on every state-changing request (X-CSRF-Token header + cookie, see
 * infrastructure/security/csrf.ts), rendered as a hidden field so each form
 * carries it, including in the server-rendered HTML. Forms here submit through
 * apiFetch, never natively; the field is not part of any request body.
 */
export function CsrfField() {
  const rendered = useContext(CsrfTokenContext);
  // Server and hydration: the token proxy.ts handed to the render. In the
  // browser: the live cookie, which changes when the user signs in or out.
  const token = useSyncExternalStore(
    noSubscription,
    () => cookieToken() ?? rendered,
    () => rendered,
  );
  return <input type="hidden" name={CSRF_FIELD} value={token} />;
}
