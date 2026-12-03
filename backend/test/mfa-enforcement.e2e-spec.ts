import { currentStep, totpAt } from '#modules/auth/infrastructure/mfa/totp.js';
import { freshIp, unique, useApi, type ApiClient } from './support/api.js';

// VA-002: two-step verification is MANDATORY for the roles in
// MFA_REQUIRED_ROLES. A member who has not enrolled an authenticator signs in
// with the password alone, but that session may only sign out, read the own
// profile and sessions, and enrol; everything else is refused until a second
// factor is proved. (SUPER_ADMIN is left out here so the seeded administrator
// can create the test accounts.)

const previous = process.env.MFA_REQUIRED_ROLES;
process.env.MFA_REQUIRED_ROLES = 'ADMIN';
afterAll(() => {
  process.env.MFA_REQUIRED_ROLES = previous;
});

const api = useApi();
const STRONG = 'Kx9#mPq2Lw!7';
const STRONGER = 'Zt4$rNb8Vq@3';
const ENROLMENT_REQUIRED = 'AUTH_MFA_ENROLLMENT_REQUIRED';

type Outcome = {
  status: 'AUTHENTICATED' | 'MFA_REQUIRED' | 'PASSWORD_CHANGE_REQUIRED';
  tokens?: { accessToken: string; refreshToken: string; sessionId: string };
  mfa?: { challengeId: string };
  passwordChange?: { changeToken: string };
};

let admin: ApiClient;

beforeAll(async () => {
  admin = await api.as('admin');
});

/** A new account with these roles, signed in with its password (first-login change done). */
async function signedInWithPassword(roles: string[]) {
  const username = unique('mfa.');
  const created = await admin.post<{ id: string }>(
    '/api/v1/users',
    {
      username,
      email: `${username}@example.com`,
      fullName: 'MFA Tester',
      password: STRONG,
      roles,
    },
    { 'idempotency-key': crypto.randomUUID() },
  );
  expect(created.status).toBe(201);
  const ip = freshIp();
  const first = await api.call<Outcome>('POST', '/api/v1/auth/login', {
    body: { username, password: STRONG },
    clientIp: ip,
  });
  expect(first.body.data.status).toBe('PASSWORD_CHANGE_REQUIRED');
  const changed = await api.call<Outcome>('POST', '/api/v1/auth/password/change', {
    body: { changeToken: first.body.data.passwordChange!.changeToken, newPassword: STRONGER },
    clientIp: ip,
  });
  // The password is the only factor: the session exists, but is not MFA-verified.
  expect(changed.body.data.status).toBe('AUTHENTICATED');
  const tokens = changed.body.data.tokens!;
  const as = (method: string, path: string, body?: unknown, token = tokens.accessToken) =>
    api.call(method, path, { token, body, clientIp: ip });
  return { username, id: created.body.data.id, ip, tokens, as };
}

describe('mandatory two-step verification (MFA_REQUIRED_ROLES)', () => {
  it('confines an un-enrolled member of a required role to sign-out, profile and enrolment', async () => {
    const { as } = await signedInWithPassword(['ADMIN']);

    // Everything the role would normally allow is refused, reads and writes alike.
    for (const [method, path, body] of [
      ['GET', '/api/v1/users'],
      ['GET', '/api/v1/roles'],
      ['GET', '/api/v1/audit-logs'],
      ['GET', '/api/v1/notifications/summary'],
      ['PATCH', '/api/v1/users/me', { version: 1, fullName: 'Changed Name' }],
      ['POST', '/api/v1/account/password', { currentPassword: STRONGER, newPassword: STRONG }],
      ['POST', '/api/v1/account/mfa/disable', { password: STRONGER }],
    ] as const) {
      const reply = await as(method, path, body);
      expect({ path, status: reply.status, code: reply.body?.error?.code }).toEqual({
        path,
        status: 403,
        code: ENROLMENT_REQUIRED,
      });
    }

    // What it needs to enrol (and to notice a stranger on the account) still works.
    for (const path of [
      '/api/v1/auth/me',
      '/api/v1/auth/session',
      '/api/v1/users/me',
      '/api/v1/account/sessions',
      '/api/v1/account/activity',
    ]) {
      expect({ path, status: (await as('GET', path)).status }).toEqual({ path, status: 200 });
    }
    const me = await as('GET', '/api/v1/auth/me');
    expect((me.body.data as { mfaRequired: boolean }).mfaRequired).toBe(true);
  });

  it('keeps the restriction across a token refresh', async () => {
    const { ip, tokens, as } = await signedInWithPassword(['ADMIN']);
    const refreshed = await api.call<{ accessToken: string }>(
      'POST',
      '/api/v1/auth/token/refresh',
      {
        body: { refreshToken: tokens.refreshToken },
        clientIp: ip,
      },
    );
    expect(refreshed.status).toBe(200);
    const users = await as('GET', '/api/v1/users', undefined, refreshed.body.data.accessToken);
    expect(users.status).toBe(403);
    expect(users.body.error?.code).toBe(ENROLMENT_REQUIRED);
  });

  it('lifts the restriction once an authenticator is enrolled, and asks for it at every sign-in after', async () => {
    const { username, ip, tokens, as } = await signedInWithPassword(['ADMIN']);
    const setup = await as('POST', '/api/v1/account/mfa/totp/setup');
    expect(setup.status).toBe(200);
    const secret = (setup.body.data as { secret: string }).secret;

    const wrong = await as('POST', '/api/v1/account/mfa/totp/confirm', { code: '000000' });
    expect(wrong.status).toBe(401);
    expect((await as('GET', '/api/v1/users')).status).toBe(403);

    const confirmed = await as('POST', '/api/v1/account/mfa/totp/confirm', {
      code: totpAt(secret, currentStep()),
    });
    expect(confirmed.status).toBe(200);

    // The same session, at once, and after a refresh.
    expect((await as('GET', '/api/v1/users')).status).toBe(200);
    const refreshed = await api.call<{ accessToken: string }>(
      'POST',
      '/api/v1/auth/token/refresh',
      {
        body: { refreshToken: tokens.refreshToken },
        clientIp: ip,
      },
    );
    expect(
      (await as('GET', '/api/v1/users', undefined, refreshed.body.data.accessToken)).status,
    ).toBe(200);

    // The password alone no longer opens a session.
    const next = await api.call<Outcome>('POST', '/api/v1/auth/login', {
      body: { username, password: STRONGER },
      clientIp: ip,
    });
    expect(next.body.data.status).toBe('MFA_REQUIRED');
    expect(next.body.data.tokens).toBeUndefined();
  });

  it('confines the account again, in every session, when its authenticator is turned off', async () => {
    const { username, ip, as } = await signedInWithPassword(['ADMIN']);
    const setup = await as('POST', '/api/v1/account/mfa/totp/setup');
    const secret = (setup.body.data as { secret: string }).secret;
    await as('POST', '/api/v1/account/mfa/totp/confirm', { code: totpAt(secret, currentStep()) });

    // A second, fully verified session (password + code) on another device.
    const login = await api.call<Outcome>('POST', '/api/v1/auth/login', {
      body: { username, password: STRONGER },
      clientIp: ip,
    });
    const verified = await api.call<Outcome>('POST', '/api/v1/auth/mfa/verify', {
      body: {
        challengeId: login.body.data.mfa!.challengeId,
        code: totpAt(secret, currentStep() + 1),
      },
      clientIp: ip,
    });
    expect(verified.body.data.status).toBe('AUTHENTICATED');
    const other = verified.body.data.tokens!.accessToken;
    expect((await as('GET', '/api/v1/users', undefined, other)).status).toBe(200);

    const disabled = await as('POST', '/api/v1/account/mfa/disable', { password: STRONGER });
    expect(disabled.status).toBe(200);

    for (const token of [undefined, other]) {
      const users = await as('GET', '/api/v1/users', undefined, token);
      expect(users.status).toBe(403);
      expect(users.body.error?.code).toBe(ENROLMENT_REQUIRED);
    }
    // Enrolling a new authenticator (e.g. a new phone) is still possible.
    expect((await as('POST', '/api/v1/account/mfa/totp/setup')).status).toBe(200);
  });

  it('leaves roles outside MFA_REQUIRED_ROLES as they were', async () => {
    const { as } = await signedInWithPassword(['USER']);
    for (const path of ['/api/v1/notifications/summary', '/api/v1/users/me']) {
      expect({ path, status: (await as('GET', path)).status }).toEqual({ path, status: 200 });
    }
  });
});
