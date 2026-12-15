import { appConfig } from '@/infrastructure/config/app.config';
import { env } from '@/infrastructure/config/env';
import { rateLimit } from '@/infrastructure/security/rate-limit';
import { ApiClientError, isApiClientError } from '@/shared/errors/api-client-error';
import { safeRedirect } from '@/shared/lib/safe-redirect';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { loginSchema, mfaSchema } from '../schemas';
import { backend } from '@/infrastructure/api/backend';
import type { ApiSchemas } from '@/shared/api';
import type { BackendAuthOutcome } from '@/shared/types';
import { logger } from '@/infrastructure/logging/logger';
import {
  readSessionInfo,
  recordActivity,
  signInWithCredentials,
  signInWithIdToken,
  signInWithOutcome,
  signOut,
  type SessionInfo,
} from './authentication';
import { beginSingleSignOn, completeSingleSignOn, publicOrigin } from './oidc';
import { AppCoreSignInError } from './sign-in-errors';
import { clearPendingPasswordChange, getPendingPasswordChange } from './password-change';
import { publicApiRoute, readJson, validationError } from './api-route';
import type { SignInErrorCode, SignInOutcome } from '../types';

export type { SignInOutcome };

/**
 * Authentication API routes (Next.js BFF):
 *   POST /api/auth/login   { username, password, callbackUrl? }
 *   POST /api/auth/mfa     { code, callbackUrl? }
 *   POST /api/auth/logout  { reason? }
 *   GET  /api/auth/session, POST /api/auth/session (keep-alive)
 *   POST /api/auth/signin/oidc, GET /api/auth/callback/oidc (single sign-on)
 *
 * They call the NestJS API (/auth/login, /auth/mfa/verify, /auth/logout)
 * server-side and store the backend tokens in the encrypted httpOnly session
 * cookie (authentication.ts). The browser only gets the outcome.
 */

const SIGN_IN_STATUS: Record<SignInErrorCode, number> = {
  invalid_credentials: 401,
  account_locked: 423,
  account_disabled: 403,
  mfa_required: 401,
  mfa_invalid: 401,
  mfa_expired: 401,
  mfa_too_many: 429,
  password_change_required: 401,
  password_change_expired: 401,
  rate_limited: 429,
  unavailable: 503,
};

function signInError(code: SignInErrorCode, retryAfterSeconds?: number): ApiClientError {
  return new ApiClientError({
    code,
    message: code,
    status: SIGN_IN_STATUS[code],
    retryAfterSeconds,
  });
}

/** Runs a sign-in attempt (which sets the session cookie) and maps its result to a BFF outcome. */
async function completeSignIn(
  attempt: () => Promise<void>,
  callbackUrl?: string,
): Promise<SignInOutcome> {
  const redirectTo = safeRedirect(callbackUrl, appConfig.app.homePath);
  try {
    await attempt();
  } catch (error) {
    if (!(error instanceof AppCoreSignInError)) throw error;
    const next = callbackUrl ? `?callbackUrl=${encodeURIComponent(callbackUrl)}` : '';
    if (error.code === 'mfa_required') {
      return { status: 'MFA_REQUIRED', redirectTo: `${appConfig.app.loginPath}/mfa${next}` };
    }
    if (error.code === 'password_change_required') {
      return {
        status: 'PASSWORD_CHANGE_REQUIRED',
        redirectTo: `${appConfig.app.loginPath}/password${next}`,
      };
    }
    throw signInError(error.code);
  }
  return { status: 'AUTHENTICATED', redirectTo };
}

const loginBody = loginSchema.extend({ callbackUrl: z.string().max(2048).optional() });
const mfaBody = mfaSchema.extend({ callbackUrl: z.string().max(2048).optional() });

export const login = publicApiRoute<SignInOutcome>(async ({ req, clientIp }) => {
  const limit = rateLimit(`login:${clientIp}`, 10, 60);
  if (!limit.allowed) throw signInError('rate_limited', limit.retryAfterSeconds);
  const body = await readJson(req, (v) => {
    const r = loginBody.safeParse(v);
    if (!r.success) throw validationError(r.error.issues);
    return r.data;
  });
  return {
    data: await completeSignIn(
      () => signInWithCredentials({ username: body.username, password: body.password }),
      body.callbackUrl,
    ),
  };
});

export const verifyMfa = publicApiRoute<SignInOutcome>(async ({ req, clientIp }) => {
  const limit = rateLimit(`mfa:${clientIp}`, 10, 60);
  if (!limit.allowed) throw signInError('rate_limited', limit.retryAfterSeconds);
  const body = await readJson(req, (v) => {
    const r = mfaBody.safeParse(v);
    if (!r.success) throw signInError('mfa_invalid');
    return r.data;
  });
  return {
    data: await completeSignIn(() => signInWithCredentials({ code: body.code }), body.callbackUrl),
  };
});

const passwordChangeBody = z.object({
  newPassword: z.string().min(1).max(256),
  callbackUrl: z.string().max(2048).optional(),
});

/**
 * POST /api/auth/password — sets the new password required during sign-in.
 * Called directly so policy violations reach the form field by field; the
 * resulting outcome then completes the sign-in.
 */
export const completePasswordChange = publicApiRoute<SignInOutcome>(async ({ req, clientIp }) => {
  const limit = rateLimit(`pwd-change:${clientIp}`, 10, 60);
  if (!limit.allowed) throw signInError('rate_limited', limit.retryAfterSeconds);
  const body = await readJson(req, (v) => {
    const r = passwordChangeBody.safeParse(v);
    if (!r.success) throw validationError(r.error.issues);
    return r.data;
  });
  const pending = await getPendingPasswordChange();
  if (!pending) throw signInError('password_change_expired');

  let outcome: BackendAuthOutcome;
  try {
    outcome = (
      await backend().post<BackendAuthOutcome>('/auth/password/change', {
        changeToken: pending.changeToken,
        newPassword: body.newPassword,
      })
    ).data;
  } catch (error) {
    if (isApiClientError(error) && error.code === 'AUTH_PASSWORD_CHANGE_INVALID') {
      await clearPendingPasswordChange();
      throw signInError('password_change_expired');
    }
    throw error; // VALIDATION_FAILED carries the broken policy rules per field
  }
  await clearPendingPasswordChange();
  return { data: await completeSignIn(() => signInWithOutcome(outcome), body.callbackUrl) };
});

const forgotBody = z.object({ identifier: z.string().trim().min(1).max(254) });

/**
 * POST /api/auth/password/forgot — asks for a reset link by e-mail. Always
 * succeeds: whether the account exists is never revealed.
 */
export const forgotPassword = publicApiRoute<null>(async ({ req, api, clientIp }) => {
  const limit = rateLimit(`pwd-forgot:${clientIp}`, 5, 300);
  if (!limit.allowed) throw signInError('rate_limited', limit.retryAfterSeconds);
  const body = await readJson(req, (v) => {
    const r = forgotBody.safeParse(v);
    if (!r.success) throw validationError(r.error.issues);
    return r.data;
  });
  await api.post('/auth/password/forgot', body);
  return { data: null };
});

const resetBody = z.object({
  token: z.string().min(20).max(128),
  newPassword: z.string().min(1).max(256),
});

/**
 * POST /api/auth/password/reset — sets a new password with the e-mailed link.
 * No session is created: the user signs in afterwards (MFA still applies).
 */
export const resetPassword = publicApiRoute<null>(async ({ req, api, clientIp }) => {
  const limit = rateLimit(`pwd-reset:${clientIp}`, 10, 300);
  if (!limit.allowed) throw signInError('rate_limited', limit.retryAfterSeconds);
  const body = await readJson(req, (v) => {
    const r = resetBody.safeParse(v);
    if (!r.success) throw validationError(r.error.issues);
    return r.data;
  });
  // VALIDATION_FAILED carries the broken policy rules per field.
  await api.post('/auth/password/reset', body);
  return { data: null };
});

/** GET /api/auth/password-policy — public password rules for the live checklist. */
export const passwordPolicy = publicApiRoute<ApiSchemas['PasswordPolicy']>(async ({ api }) => {
  const res = await api.get<ApiSchemas['PasswordPolicy']>('/auth/password-policy');
  return { data: res.data };
});

const logoutBody = z.object({ reason: z.enum(['idle', 'expired']).optional() });

export const logout = publicApiRoute<{ redirectTo: string }>(async ({ req }) => {
  const body = await readJson(req, (v) => logoutBody.safeParse(v ?? {}).data ?? {}).catch(() => ({
    reason: undefined,
  }));
  // Removes the session cookie and ends the backend session (NestJS /auth/logout).
  await signOut();
  const reason = body.reason ?? 'signed_out';
  return { data: { redirectTo: `${appConfig.app.loginPath}?reason=${reason}` } };
});

/** GET /api/auth/session — the browser's view of its session (no tokens), or null. */
export const sessionStatus = publicApiRoute<SessionInfo | null>(async () => ({
  data: await readSessionInfo(),
}));

/**
 * POST /api/auth/session — the idle-timeout keep-alive (SessionGuard, at most
 * once a minute while the user is active): restarts the session's idle clock.
 */
export const keepAlive = publicApiRoute<SessionInfo | null>(async () => ({
  data: await recordActivity(),
}));

const ssoBody = z.object({ callbackUrl: z.string().max(2048).optional() });

/**
 * POST /api/auth/signin/oidc { callbackUrl? } — starts single sign-on and
 * answers with the provider's sign-in address for the browser to open. A POST
 * (CSRF-checked, rate-limited in proxy.ts) as Auth.js required.
 */
export const startSingleSignOn = publicApiRoute<{ url: string }>(async ({ req, correlationId }) => {
  if (!env().oidcEnabled) {
    throw new ApiClientError({
      code: 'NOT_FOUND',
      message: 'Single sign-on is not available.',
      status: 404,
    });
  }
  const body = await readJson(req, (v) => ssoBody.safeParse(v ?? {}).data ?? {});
  try {
    const callbackUrl = safeRedirect(body.callbackUrl, appConfig.app.homePath);
    return { data: { url: await beginSingleSignOn(callbackUrl, publicOrigin(req)) } };
  } catch (error) {
    logger.error(
      { correlationId, err: error instanceof Error ? error.message : String(error) },
      'Single sign-on could not start',
    );
    throw signInError('unavailable');
  }
});

/**
 * GET /api/auth/callback/oidc — where the provider sends the browser back.
 * Always answers with a redirect: to the page asked for, to the next sign-in
 * step, or to the sign-in page with ?error=<code>.
 */
export const singleSignOnCallback = publicApiRoute<never>(async ({ req, correlationId }) => {
  const origin = publicOrigin(req);
  const login = appConfig.app.loginPath;
  let target: string;
  try {
    const { idToken, callbackUrl } = await completeSingleSignOn(new URL(req.url), origin);
    await signInWithIdToken(idToken);
    target = safeRedirect(callbackUrl, appConfig.app.homePath);
  } catch (error) {
    const code: SignInErrorCode = error instanceof AppCoreSignInError ? error.code : 'unavailable';
    if (!(error instanceof AppCoreSignInError)) {
      logger.warn(
        {
          correlationId,
          err: error instanceof Error ? error.message : String(error),
          cause:
            error instanceof Error && error.cause instanceof Error ? error.cause.message : null,
        },
        'Single sign-on failed',
      );
    }
    target =
      code === 'mfa_required'
        ? `${login}/mfa`
        : code === 'password_change_required'
          ? `${login}/password`
          : `${login}?error=${code}`;
  }
  const res = NextResponse.redirect(new URL(target, origin));
  res.headers.set('x-correlation-id', correlationId);
  return res;
});
