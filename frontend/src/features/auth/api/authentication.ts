import { cookies } from 'next/headers';
import { appConfig } from '@/infrastructure/config/app.config';
import { isApiClientError } from '@/shared/errors/api-client-error';
import { AppCoreSignInError, signInCodeFor } from '@/features/auth/api/sign-in-errors';
import { clearPendingMfa, getPendingMfa, setPendingMfa } from '@/features/auth/api/mfa-challenge';
import {
  clearPendingPasswordChange,
  setPendingPasswordChange,
} from '@/features/auth/api/password-change';
import {
  clearSessionCookies,
  decodeSession,
  encodeSession,
  readSessionCookie,
  writeSessionCookies,
} from '@/features/auth/api/session-cookie';
import {
  sessionState,
  toSessionData,
  toSessionUser,
  type AppCoreSessionData,
} from '@/features/auth/api/session-data';
import { backend } from '@/infrastructure/api/backend';
import { env } from '@/infrastructure/config/env';
import { logger } from '@/infrastructure/logging/logger';
import type { BackendAuthOutcome } from '@/shared/types';
import type { SessionInfo } from '../types';

export type { SessionInfo };

/**
 * Sign-in, session and sign-out for the BFF.
 *
 *  • Session = encrypted JWT in an httpOnly cookie (opaque to the browser),
 *    see session-cookie.ts. Backend tokens live only inside that cookie.
 *  • Credentials → AppCore backend (/auth/login, /auth/mfa/verify).
 *  • Optional single sign-on (oidc.ts): the IdP's ID token is exchanged for
 *    an AppCore session (/auth/token/exchange).
 *  • Token refresh happens in proxy.ts; idle timeout is enforced here and in the proxy.
 */
const sessionMaxAge = appConfig.auth.sessionMaxAgeHours * 3600;
const idleTimeoutSeconds = appConfig.auth.idleTimeoutMinutes * 60;

/** What sign-in accepts: a password, or the code of the second factor asked for. */
export interface SignInCredentials {
  username?: string;
  password?: string;
  code?: string;
}

async function completeOutcome(outcome: BackendAuthOutcome): Promise<AppCoreSessionData> {
  if (outcome.status === 'MFA_REQUIRED') {
    await setPendingMfa(outcome.mfa);
    throw new AppCoreSignInError('mfa_required');
  }
  await clearPendingMfa();
  if (outcome.status === 'PASSWORD_CHANGE_REQUIRED') {
    await setPendingPasswordChange(outcome.passwordChange);
    throw new AppCoreSignInError('password_change_required');
  }
  await clearPendingPasswordChange();
  return toSessionData(outcome.tokens, toSessionUser(outcome.user), idleTimeoutSeconds);
}

/** Any failure as an AppCoreSignInError (backend codes mapped, the rest "unavailable"). */
function asSignInError(error: unknown): AppCoreSignInError {
  if (error instanceof AppCoreSignInError) return error;
  if (isApiClientError(error)) {
    logger.warn(
      { code: error.code, correlationId: error.correlationId },
      'Sign-in rejected by backend',
    );
    return new AppCoreSignInError(signInCodeFor(error.code));
  }
  logger.error({ err: error }, 'Sign-in failed');
  return new AppCoreSignInError('unavailable');
}

/** Encrypts the session into the cookie(s) of the current response. */
async function writeSession(token: Record<string, unknown>): Promise<string> {
  const encoded = await encodeSession(token, env().AUTH_SECRET, sessionMaxAge);
  writeSessionCookies(await cookies(), encoded, sessionMaxAge);
  return encoded;
}

async function startSession(data: AppCoreSessionData): Promise<void> {
  await writeSession({ sub: data.user.id, appcore: data });
}

/**
 * Signs in and sets the session cookie. Throws AppCoreSignInError: a failure,
 * or the next step (mfa_required, password_change_required).
 */
export async function signInWithCredentials(credentials: SignInCredentials): Promise<void> {
  const code = credentials.code?.trim() ?? '';
  let outcome: BackendAuthOutcome;
  try {
    if (code) {
      const pending = await getPendingMfa();
      if (!pending) throw new AppCoreSignInError('mfa_expired');
      outcome = (
        await backend().post<BackendAuthOutcome>('/auth/mfa/verify', {
          challengeId: pending.challengeId,
          code,
        })
      ).data;
    } else {
      outcome = (
        await backend().post<BackendAuthOutcome>('/auth/login', {
          username: credentials.username ?? '',
          password: credentials.password ?? '',
        })
      ).data;
    }
  } catch (error) {
    if (
      isApiClientError(error) &&
      ['AUTH_MFA_CHALLENGE_INVALID', 'AUTH_MFA_TOO_MANY_ATTEMPTS'].includes(error.code)
    ) {
      await clearPendingMfa();
    }
    throw asSignInError(error);
  }
  await signInWithOutcome(outcome);
}

/**
 * Completes a sign-in from a backend outcome a BFF route obtained itself (the
 * forced password change, which must surface validation details to the form).
 * Throws AppCoreSignInError, as signInWithCredentials.
 */
export async function signInWithOutcome(outcome: BackendAuthOutcome): Promise<void> {
  let data: AppCoreSessionData;
  try {
    data = await completeOutcome(outcome);
  } catch (error) {
    throw asSignInError(error);
  }
  await startSession(data);
}

/**
 * Single sign-on: exchanges the IdP's ID token for an AppCore session and
 * sets the session cookie. Throws AppCoreSignInError, as signInWithCredentials.
 */
export async function signInWithIdToken(idToken: string): Promise<void> {
  let outcome: BackendAuthOutcome;
  try {
    outcome = (
      await backend().post<BackendAuthOutcome>('/auth/token/exchange', {
        provider: env().AUTH_OIDC_BACKEND_PROVIDER,
        token: idToken,
      })
    ).data;
  } catch (error) {
    throw asSignInError(error);
  }
  await signInWithOutcome(outcome);
}

function toSessionInfo(data: AppCoreSessionData, exp: number | undefined): SessionInfo {
  return {
    user: data.user,
    expires: new Date((exp ?? Math.floor(Date.now() / 1000) + sessionMaxAge) * 1000).toISOString(),
    idleTimeoutSeconds: data.idleTimeoutSeconds,
  };
}

/** The current session, or null (the cookie of an ended session is removed). */
export async function readSessionInfo(): Promise<SessionInfo | null> {
  const jar = await cookies();
  const token = await decodeSession(readSessionCookie(jar.getAll()), env().AUTH_SECRET);
  const data = token?.appcore;
  if (!data || sessionState(data) !== 'active') {
    clearSessionCookies(jar);
    return null;
  }
  return toSessionInfo(data, token.exp);
}

/**
 * The browser reports activity (the idle-timeout keep-alive): the session's
 * idle clock restarts and the cookie is renewed. A session that has already
 * gone idle or expired is ended instead, never revived.
 */
export async function recordActivity(): Promise<SessionInfo | null> {
  const jar = await cookies();
  const secret = env().AUTH_SECRET;
  const token = await decodeSession(readSessionCookie(jar.getAll()), secret);
  const data = token?.appcore;
  if (!data || sessionState(data) !== 'active') {
    clearSessionCookies(jar);
    return null;
  }
  const renewed = { ...data, lastActivity: Date.now() };
  await writeSession({ ...token, appcore: renewed });
  return toSessionInfo(renewed, Math.floor(Date.now() / 1000) + sessionMaxAge);
}

/** Ends the session: the cookie is removed and the backend session ended too. */
export async function signOut(): Promise<void> {
  const jar = await cookies();
  const token = await decodeSession(readSessionCookie(jar.getAll()), env().AUTH_SECRET);
  clearSessionCookies(jar);
  const data = token?.appcore;
  if (!data) return;
  try {
    await backend().post('/auth/logout', {}, { accessToken: data.accessToken });
  } catch (error) {
    logger.warn({ err: String(error) }, 'Backend logout failed (session will expire on its own)');
  }
}
