import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ENV, bff, invoke, signedIn, withCsrf } from '@/testing/bff';
import { SESSION_COOKIE, decodeSession } from '@/features/auth/api/session-cookie';
import type { BackendAuthOutcome } from '@/shared/types';

vi.mock('server-only', () => ({}));
vi.mock('@/infrastructure/logging/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('next/headers', async () => (await import('@/testing/bff')).nextHeadersModule());
vi.mock('@/infrastructure/config/env', async () => (await import('@/testing/bff')).envModule());
vi.mock('@/infrastructure/api/backend', async () =>
  (await import('@/testing/bff')).backendModule(),
);
vi.mock('@/infrastructure/i18n/server', () => ({
  getLocale: () => Promise.resolve('en'),
  getTranslations: () => Promise.resolve((key: string) => key),
}));
const pending = vi.hoisted(() => ({ value: null as { changeToken: string } | null, cleared: 0 }));
vi.mock('@/features/auth/api/password-change', () => ({
  getPendingPasswordChange: () => Promise.resolve(pending.value),
  setPendingPasswordChange: (value: { changeToken: string }) =>
    Promise.resolve(void (pending.value = value)),
  clearPendingPasswordChange: () => Promise.resolve(void pending.cleared++),
}));

const {
  login,
  verifyMfa,
  completePasswordChange,
  forgotPassword,
  resetPassword,
  passwordPolicy,
  logout,
} = await import('./auth/api/auth.routes');
const { exportUsers, importUsers } = await import('./users/api/users.routes');
const { quickSearch: search } = await import('./quick-search/api/search.routes');
const { needsRefresh, refreshSession } = await import('./auth/api/session-refresh');

const user = (i: number) => ({
  id: `u${i}`,
  username: `user${i}`,
  fullName: `User ${i}`,
  email: `user${i}@nib.et`,
  phoneNumber: null,
  branchCode: 'HQ',
  roles: ['USER'],
  status: 'ACTIVE',
  mfaEnabled: i % 2 === 0,
  lastLoginAt: null,
  createdAt: '2026-01-01T00:00:00Z',
});

/** What the backend answers a successful sign-in with. */
const authenticated = (sessionId = 'sess-9'): { data: BackendAuthOutcome } => ({
  data: {
    status: 'AUTHENTICATED',
    tokens: {
      tokenType: 'Bearer',
      accessToken: `access-${sessionId}`,
      accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      refreshToken: `refresh-${sessionId}`,
      refreshTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      sessionId,
      idleTimeoutSeconds: 600,
    },
    user: {
      ...user(7),
      id: 'u-ada',
      username: 'ada',
      fullName: 'Ada Lovelace',
      status: 'ACTIVE',
      permissions: ['users:read'],
      mfaMethod: null,
      mfaRequired: false,
      passwordChangedAt: null,
      passwordExpiresAt: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00Z',
      version: 1,
    },
  },
});
const inFiveMinutes = () => new Date(Date.now() + 300_000).toISOString();

/** The session the response's Set-Cookie carries (null: none was set). */
async function sessionSet() {
  const cookie = bff.setCookies.findLast((c) => c.name === SESSION_COOKIE);
  return cookie ? decodeSession(cookie.value, TEST_ENV.AUTH_SECRET) : null;
}

beforeEach(() => {
  bff.reset();
  pending.value = null;
});

describe('sign-in routes', () => {
  // Each attempt comes from its own address (the address IIS appends), so the
  // per-IP sign-in limits do not carry over between tests.
  let clients = 0;
  const freshIp = () => {
    clients += 1;
    return `198.51.${(clients >> 8) & 255}.${clients & 255}`;
  };
  const post = (handler: Parameters<typeof invoke>[0], body: unknown, ip = freshIp()) => {
    withCsrf();
    bff.header('x-forwarded-for', ip);
    return invoke(handler, { method: 'POST', body });
  };

  it('signs in with the backend and keeps its tokens in the encrypted session cookie', async () => {
    bff.reply('POST /auth/login', authenticated());
    const res = await post(login, { username: 'ada', password: 'pw', callbackUrl: '/users' });

    expect(res.json!.data).toEqual({ status: 'AUTHENTICATED', redirectTo: '/users' });
    expect(bff.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/auth/login',
      body: { username: 'ada', password: 'pw' },
    });
    const session = await sessionSet();
    expect(session?.sub).toBe('u-ada');
    expect(session?.appcore).toMatchObject({
      accessToken: 'access-sess-9',
      refreshToken: 'refresh-sess-9',
      backendSessionId: 'sess-9',
      idleTimeoutSeconds: 600,
      user: { id: 'u-ada', username: 'ada', name: 'Ada Lovelace', permissions: ['users:read'] },
    });
    // The browser only ever gets the outcome, never a token.
    expect(JSON.stringify(res.json)).not.toContain('access-sess-9');
  });

  it('maps each backend outcome', async () => {
    const attempt = async (reply: Parameters<typeof bff.reply>[1], body: unknown) => {
      bff.clearCookies();
      bff.reply('POST /auth/login', reply);
      return post(login, body);
    };

    let res = await attempt(
      {
        data: {
          status: 'MFA_REQUIRED',
          mfa: { challengeId: 'ch-1', method: 'TOTP', expiresAt: inFiveMinutes() },
        },
      },
      { username: 'ada', password: 'x', callbackUrl: '/roles' },
    );
    expect(res.json!.data).toEqual({
      status: 'MFA_REQUIRED',
      redirectTo: '/login/mfa?callbackUrl=%2Froles',
    });
    expect(await sessionSet()).toBeNull();

    res = await attempt(
      {
        data: {
          status: 'PASSWORD_CHANGE_REQUIRED',
          passwordChange: { changeToken: 'ct-9', reason: 'EXPIRED', expiresAt: inFiveMinutes() },
        },
      },
      { username: 'ada', password: 'x' },
    );
    expect(res.json!.data).toEqual({
      status: 'PASSWORD_CHANGE_REQUIRED',
      redirectTo: '/login/password',
    });
    expect(pending.value).toMatchObject({ changeToken: 'ct-9' });

    res = await attempt(bff.error(423, 'AUTH_ACCOUNT_LOCKED'), { username: 'ada', password: 'x' });
    expect([res.status, res.json!.error.code]).toEqual([423, 'account_locked']);
    res = await attempt(bff.error(401, 'AUTH_INVALID_CREDENTIALS'), {
      username: 'ada',
      password: 'x',
    });
    expect([res.status, res.json!.error.code]).toEqual([401, 'invalid_credentials']);
    res = await attempt(bff.error(500, 'INTERNAL_ERROR'), { username: 'ada', password: 'x' });
    expect([res.status, res.json!.error.code]).toEqual([503, 'unavailable']);
    // A reply that is not an outcome at all is a failure too, never a session.
    res = await attempt({ data: {} }, { username: 'ada', password: 'x' });
    expect([res.status, res.json!.error.code]).toEqual([503, 'unavailable']);
    expect(await sessionSet()).toBeNull();

    expect((await post(login, { username: '' })).status).toBe(400);
    expect((await post(login, 'not json')).status).toBe(400);
  });

  it('keeps an open redirect out of the callback address', async () => {
    bff.reply('POST /auth/login', authenticated());
    const res = await post(login, {
      username: 'ada',
      password: 'x',
      callbackUrl: 'https://evil.example/steal',
    });
    expect(res.json!.data).toEqual({ status: 'AUTHENTICATED', redirectTo: '/dashboard' });
  });

  it('rate-limits sign-in attempts per address', async () => {
    const ip = freshIp();
    let last = 0;
    for (let i = 0; i < 11; i++)
      last = (await post(login, { username: 'ada', password: 'x' }, ip)).status;
    expect(last).toBe(429);
    for (let i = 0; i < 11; i++) last = (await post(verifyMfa, { code: '123456' }, ip)).status;
    expect(last).toBe(429);
  });

  it('keeps limiting a client that forges a new address on every attempt', async () => {
    const real = freshIp();
    let last = 0;
    for (let i = 0; i < 11; i++) {
      // The client writes X-Real-IP and the start of X-Forwarded-For; IIS appends
      // the address it really received the request from.
      bff.header('x-real-ip', `203.0.113.${i}`);
      last = (await post(login, { username: 'ada', password: 'x' }, `10.9.9.${i}, ${real}`)).status;
    }
    expect(last).toBe(429);
  });

  it('verifies the second factor of the challenge kept for this browser', async () => {
    expect((await post(verifyMfa, { code: '123456' })).json!.error.code).toBe('mfa_expired');
    expect(bff.calls).toHaveLength(0);

    bff.reply('POST /auth/login', {
      data: {
        status: 'MFA_REQUIRED',
        mfa: { challengeId: 'ch-7', method: 'TOTP', expiresAt: inFiveMinutes() },
      },
    });
    await post(login, { username: 'ada', password: 'x' });
    // The browser holds only the sealed challenge, never its id.
    expect(bff.setCookies.map((c) => c.value).join()).not.toContain('ch-7');

    bff.reply('POST /auth/mfa/verify', bff.error(401, 'AUTH_MFA_INVALID_CODE'));
    expect((await post(verifyMfa, { code: '000000' })).json!.error.code).toBe('mfa_invalid');

    bff.reply('POST /auth/mfa/verify', authenticated('sess-mfa'));
    const ok = await post(verifyMfa, { code: '123456', callbackUrl: '/dashboard' });
    expect(ok.json!.data).toEqual({ status: 'AUTHENTICATED', redirectTo: '/dashboard' });
    expect(bff.calls.at(-1)).toMatchObject({
      path: '/auth/mfa/verify',
      body: { challengeId: 'ch-7', code: '123456' },
    });
    expect((await sessionSet())?.appcore?.backendSessionId).toBe('sess-mfa');
    // The challenge is used up.
    expect(bff.cookieValue('appcore.mfa')).toBeUndefined();

    bff.clearCookies();
    expect((await post(verifyMfa, { code: 'abc' })).json!.error.code).toBe('mfa_invalid');
  });

  it('forgets a challenge the backend no longer accepts', async () => {
    bff.reply('POST /auth/login', {
      data: {
        status: 'MFA_REQUIRED',
        mfa: { challengeId: 'ch-8', method: 'SMS', expiresAt: inFiveMinutes() },
      },
    });
    await post(login, { username: 'ada', password: 'x' });
    bff.reply('POST /auth/mfa/verify', bff.error(429, 'AUTH_MFA_TOO_MANY_ATTEMPTS'));
    expect((await post(verifyMfa, { code: '123456' })).json!.error.code).toBe('mfa_too_many');
    expect((await post(verifyMfa, { code: '123456' })).json!.error.code).toBe('mfa_expired');
  });

  it('completes a required password change and starts the session', async () => {
    expect(
      (await post(completePasswordChange, { newPassword: 'Kx9#mPq2Lw!7' })).json!.error.code,
    ).toBe('password_change_expired');

    pending.value = { changeToken: 'ct-1' };
    bff.reply('POST /auth/password/change', authenticated('sess-pwd'));
    const ok = await post(completePasswordChange, {
      newPassword: 'Kx9#mPq2Lw!7',
      callbackUrl: '/users',
    });
    expect(ok.json!.data).toEqual({ status: 'AUTHENTICATED', redirectTo: '/users' });
    expect(bff.calls[0]!.body).toEqual({ changeToken: 'ct-1', newPassword: 'Kx9#mPq2Lw!7' });
    expect((await sessionSet())?.appcore?.backendSessionId).toBe('sess-pwd');

    bff.clearCookies();
    bff.reply('POST /auth/password/change', bff.error(401, 'AUTH_PASSWORD_CHANGE_INVALID'));
    expect(
      (await post(completePasswordChange, { newPassword: 'Kx9#mPq2Lw!7' })).json!.error.code,
    ).toBe('password_change_expired');
    bff.reply(
      'POST /auth/password/change',
      bff.error(400, 'VALIDATION_FAILED', [{ field: 'newPassword', message: 'too short' }]),
    );
    const invalid = await post(completePasswordChange, { newPassword: 'short' });
    expect(invalid.json!.error.details).toEqual([{ field: 'newPassword', message: 'too short' }]);
    expect((await post(completePasswordChange, {})).status).toBe(400);
  });

  it('requests and completes a password reset, and serves the policy', async () => {
    expect((await post(forgotPassword, { identifier: 'ada' })).status).toBe(200);
    expect(bff.calls.at(-1)).toMatchObject({
      path: '/auth/password/forgot',
      body: { identifier: 'ada' },
    });
    expect((await post(forgotPassword, { identifier: '' })).status).toBe(400);
    expect(
      (await post(resetPassword, { token: 't'.repeat(30), newPassword: 'Kx9#mPq2Lw!7' })).status,
    ).toBe(200);
    expect((await post(resetPassword, { token: 'short' })).status).toBe(400);

    bff.reply('GET /auth/password-policy', { data: { minLength: 10 } });
    expect((await invoke(passwordPolicy)).json!.data).toEqual({ minLength: 10 });
  });

  it('signs out: removes the session cookie and ends the backend session', async () => {
    await signedIn();
    expect(bff.cookieValue(SESSION_COOKIE)).toBeDefined();
    const res = await invoke(logout, { method: 'POST', body: { reason: 'idle' } });
    expect(res.json!.data.redirectTo).toBe('/login?reason=idle');
    expect(bff.cookieValue(SESSION_COOKIE)).toBeUndefined();
    expect(bff.calls.at(-1)).toMatchObject({ path: '/auth/logout', accessToken: 'access-token' });

    // Signed out already: nothing to end at the backend.
    bff.calls.length = 0;
    expect((await post(logout, 'not json')).json!.data.redirectTo).toBe('/login?reason=signed_out');
    expect(bff.calls).toHaveLength(0);
  });

  it('still signs out when the backend cannot end its session', async () => {
    await signedIn();
    bff.reply('POST /auth/logout', bff.error(503, 'SERVICE_UNAVAILABLE'));
    const res = await invoke(logout, { method: 'POST', body: {} });
    expect(res.status).toBe(200);
    expect(bff.cookieValue(SESSION_COOKIE)).toBeUndefined();
  });
});

describe('export and import', () => {
  it('exports every page as CSV, only chosen columns, and as XLSX', async () => {
    await signedIn(['users:read'], {
      user: { ...(await signedIn()).user, id: crypto.randomUUID() },
    });
    bff.reply('GET /users', ({ query }) => {
      const page = Number(
        new URLSearchParams(
          String(
            query instanceof URLSearchParams
              ? query
              : new URLSearchParams(query as Record<string, string>),
          ),
        ).get('page') ?? 1,
      );
      return {
        data: [user(page * 2 - 1), user(page * 2)],
        meta: { pagination: { page, pageSize: 2, totalItems: 6, totalPages: 3 } },
      };
    });
    const csv = await invoke(exportUsers, {
      url: '/api/users/export?format=csv&columns=fullName,email,status,mfaEnabled',
    });
    expect(csv.status).toBe(200);
    const text = await csv.res.text();
    expect(text).toContain('User 6');
    expect(csv.res.headers.get('x-export-rows')).toBe('6');

    const xlsx = await invoke(exportUsers, { url: '/api/users/export?format=xlsx' });
    expect(xlsx.res.headers.get('content-type')).toContain('spreadsheetml');
    expect((await xlsx.res.arrayBuffer()).byteLength).toBeGreaterThan(100);

    expect((await invoke(exportUsers, { url: '/api/users/export?format=pdf' })).status).toBe(400);
    expect((await invoke(exportUsers, { url: '/api/users/export?columns=nope' })).status).toBe(400);
  });

  it('fails the stream when a later page fails, and rate-limits exports', async () => {
    const session = await signedIn(['users:read'], {
      user: { ...(await signedIn()).user, id: crypto.randomUUID() },
    });
    bff.reply('GET /users', ({ query }) => {
      const page = String(
        (query as Record<string, unknown>)?.page ?? new URLSearchParams(query as never).get('page'),
      );
      return page === '1'
        ? {
            data: [user(1)],
            meta: { pagination: { page: 1, pageSize: 1, totalItems: 2, totalPages: 2 } },
          }
        : bff.error(503, 'SERVICE_UNAVAILABLE');
    });
    const res = await invoke(exportUsers, { url: '/api/users/export' });
    await expect(res.res.text()).rejects.toBeTruthy();
    let last = 0;
    for (let i = 0; i < 10; i++)
      last = (await invoke(exportUsers, { url: '/api/users/export' })).status;
    expect(last).toBe(429);
    void session;
  });

  it('imports valid rows idempotently and reports per-row failures', async () => {
    await signedIn(['users:create'], {
      user: { ...(await signedIn()).user, id: crypto.randomUUID() },
    });
    let n = 0;
    bff.reply('POST /users', () =>
      ++n === 2 ? bff.error(409, 'CONFLICT') : { data: { id: `new-${n}` }, status: 201 },
    );
    const batchId = crypto.randomUUID();
    const rows = [
      { username: 'abebe.k', fullName: 'Abebe K', email: 'abebe@nib.et', roles: 'USER' },
      { username: 'selam.t', fullName: 'Selam T', email: 'selam@nib.et', roles: 'USER;AUDITOR' },
      { username: 'X', fullName: '', email: 'bad', roles: '' },
    ];
    const res = await invoke(importUsers, { method: 'POST', body: { batchId, rows } });
    expect(res.status).toBe(200);
    expect(res.json!.data.created).toBe(1);
    expect(res.json!.data.failed).toBe(2);
    expect(bff.calls.filter((c) => c.method === 'POST').map((c) => c.idempotencyKey)).toEqual(
      expect.arrayContaining([`${batchId}:0`, `${batchId}:1`]),
    );
    expect(
      (await invoke(importUsers, { method: 'POST', body: { batchId: 'nope', rows: [] } })).status,
    ).toBe(400);
  });
});

describe('quick search', () => {
  it('searches every source the user may read, isolating failures', async () => {
    await signedIn(['*']);
    bff.reply('GET /users', { data: [user(1)] });
    bff.reply('GET /roles', { data: [{ id: 'r1', name: 'Auditor', code: 'AUDITOR' }] });
    bff.reply('GET /reference-data/types', bff.error(503, 'SERVICE_UNAVAILABLE'));
    bff.reply('GET /approvals', {
      data: [{ id: 'a1', summary: 'Update role', action: 'roles.update', status: 'PENDING' }],
    });
    bff.reply('GET /audit-logs', {
      data: [
        {
          id: 'e1',
          action: 'USER_UPDATE',
          actorUsername: 'ada',
          resourceType: 'User',
          occurredAt: '2026-01-01T10:00:00Z',
          outcome: 'SUCCESS',
        },
      ],
    });
    const uuid = crypto.randomUUID();
    const res = await invoke(search, { url: `/api/search?q=${uuid}` });
    expect(res.json!.data.failed).toEqual(['reference-data']);
    expect(res.json!.data.records.map((r: { source: string }) => r.source)).toEqual(
      expect.arrayContaining(['users', 'roles', 'approvals', 'audit']),
    );
    const short = await invoke(search, { url: '/api/search?q=a' });
    expect(short.json!.data.records).toEqual([]);
  });

  it('only searches the sources the user may read', async () => {
    await signedIn(['roles:read']);
    bff.reply('GET /roles', { data: [] });
    await invoke(search, { url: '/api/search?q=teller' });
    expect(bff.calls.map((c) => c.path)).toEqual(['/roles']);
  });
});

describe('session refresh', () => {
  const data = (refreshToken: string) =>
    ({
      user: { id: 'u1' },
      accessToken: 'old',
      accessTokenExpiresAt: Date.now() + 10_000,
      refreshToken,
      refreshTokenExpiresAt: Date.now() + 3_600_000,
      backendSessionId: 's1',
      lastActivity: Date.now(),
      idleTimeoutSeconds: 1800,
    }) as never;

  it('knows when a token needs refreshing', () => {
    expect(needsRefresh(data('r'), 60)).toBe(true);
    expect(needsRefresh(data('r'), 5)).toBe(false);
  });

  it('refreshes the tokens and the profile once per refresh token', async () => {
    bff.reply('POST /auth/token/refresh', {
      data: {
        accessToken: 'new',
        accessTokenExpiresAt: '2099-01-01T00:00:00Z',
        refreshToken: 'r2',
        refreshTokenExpiresAt: '2099-01-02T00:00:00Z',
      },
    });
    bff.reply('GET /auth/me', {
      data: {
        id: 'u1',
        username: 'ada',
        fullName: 'Ada',
        email: 'a@b.c',
        roles: [],
        permissions: ['users:read'],
        branchCode: null,
        mfaEnabled: false,
      },
    });
    const token = crypto.randomUUID();
    const [a, b] = await Promise.all([
      refreshSession(data(token), {}),
      refreshSession(data(token), {}),
    ]);
    expect(a).toBe(b);
    expect(a!.accessToken).toBe('new');
    expect(a!.user.permissions).toEqual(['users:read']);
    expect(bff.calls.filter((c) => c.path === '/auth/token/refresh')).toHaveLength(1);
  });

  it('ends the session when the backend rejects the refresh token, and rethrows transient failures', async () => {
    bff.reply('POST /auth/token/refresh', bff.error(401, 'AUTH_REFRESH_TOKEN_REUSED'));
    expect(await refreshSession(data(crypto.randomUUID()), {})).toBeNull();
    bff.reply('POST /auth/token/refresh', bff.error(503, 'SERVICE_UNAVAILABLE'));
    await expect(refreshSession(data(crypto.randomUUID()), {})).rejects.toBeTruthy();
  });
});
