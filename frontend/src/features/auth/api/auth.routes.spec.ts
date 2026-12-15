import { createHash } from 'node:crypto';
import { SignJWT, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ENV, bff, invoke, signedIn, withCsrf } from '@/testing/bff';
import { SESSION_COOKIE, decodeSession } from './session-cookie';

const oidc = vi.hoisted(() => ({ enabled: true }));

vi.mock('server-only', () => ({}));
vi.mock('@/infrastructure/logging/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('next/headers', async () => (await import('@/testing/bff')).nextHeadersModule());
vi.mock('@/infrastructure/api/backend', async () =>
  (await import('@/testing/bff')).backendModule(),
);
vi.mock('@/infrastructure/config/env', async () => {
  const { TEST_ENV: base } = await import('@/testing/bff');
  return {
    env: () => ({
      ...base,
      oidcEnabled: oidc.enabled,
      AUTH_OIDC_ISSUER: 'https://idp.test/realms/nib',
      AUTH_OIDC_CLIENT_ID: 'appcore-web',
      AUTH_OIDC_CLIENT_SECRET: 'idp-client-secret',
      AUTH_OIDC_BACKEND_PROVIDER: 'oidc',
    }),
  };
});

const { keepAlive, sessionStatus, singleSignOnCallback, startSingleSignOn } =
  await import('./auth.routes');
const { publicOrigin } = await import('./oidc');

const ISSUER = 'https://idp.test/realms/nib';
const CALLBACK = 'http://localhost:3000/api/auth/callback/oidc';
const { privateKey } = await generateKeyPair('RS256');

/** What the fake provider saw and will answer. */
const idp = {
  tokenRequests: [] as Array<{ authorization: string | null; form: URLSearchParams }>,
  claims: {} as Record<string, unknown>,
  /** The nonce of the sign-in under way (the provider echoes it in the ID token). */
  nonce: '',
  down: false,
};

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (idp.down) throw new TypeError('fetch failed');
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.href === `${ISSUER}/.well-known/openid-configuration`) {
    return Response.json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
      token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
      jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
      id_token_signing_alg_values_supported: ['RS256'],
    });
  }
  if (url.href === `${ISSUER}/protocol/openid-connect/token` && req.method === 'POST') {
    idp.tokenRequests.push({
      authorization: req.headers.get('authorization'),
      form: new URLSearchParams(await req.text()),
    });
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      iss: ISSUER,
      aud: 'appcore-web',
      sub: 'idp-user-1',
      iat: now,
      exp: now + 300,
      nonce: idp.nonce,
      email: 'ada@nib.et',
      ...idp.claims, // a test's deviations win
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .sign(privateKey);
    return Response.json({
      access_token: 'idp-access',
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken,
    });
  }
  return new Response('not found', { status: 404 });
}

const authenticated = {
  data: {
    status: 'AUTHENTICATED',
    tokens: {
      tokenType: 'Bearer',
      accessToken: 'access-sso',
      accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      refreshToken: 'refresh-sso',
      refreshTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      sessionId: 'sess-sso',
      idleTimeoutSeconds: 900,
    },
    user: {
      id: 'u-ada',
      username: 'ada',
      fullName: 'Ada Lovelace',
      email: 'ada@nib.et',
      roles: ['USER'],
      permissions: ['users:read'],
      branchCode: 'HQ',
      mfaEnabled: false,
    },
  },
};

/** Starts a sign-on; returns the provider address it sends the browser to. */
async function start(callbackUrl?: string) {
  withCsrf();
  const res = await invoke(startSingleSignOn, {
    method: 'POST',
    body: callbackUrl === undefined ? {} : { callbackUrl },
  });
  expect(res.status).toBe(200);
  const url = new URL(res.json!.data.url as string);
  idp.nonce = url.searchParams.get('nonce') ?? '';
  return url;
}

/** The provider sends the browser back; returns where the BFF redirects it. */
async function callback(query: Record<string, string>) {
  const res = await invoke(singleSignOnCallback, {
    url: `/api/auth/callback/oidc?${new URLSearchParams(query)}`,
  });
  expect([302, 303, 307]).toContain(res.status);
  return new URL(res.res.headers.get('location')!).href;
}

const sessionSet = async () => {
  const cookie = bff.setCookies.findLast((c) => c.name === SESSION_COOKIE);
  return cookie ? decodeSession(cookie.value, TEST_ENV.AUTH_SECRET) : null;
};

beforeEach(() => {
  bff.reset();
  oidc.enabled = true;
  Object.assign(idp, { tokenRequests: [], claims: {}, nonce: '', down: false });
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  vi.stubEnv('AUTH_URL', '');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('single sign-on', () => {
  it('sends the browser to the provider with PKCE, state and nonce', async () => {
    const url = await start('/roles');
    expect(url.origin + url.pathname).toBe(`${ISSUER}/protocol/openid-connect/auth`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'appcore-web',
      response_type: 'code',
      redirect_uri: CALLBACK,
      scope: 'openid profile email',
      code_challenge_method: 'S256',
    });
    for (const p of ['state', 'nonce', 'code_challenge'])
      expect(url.searchParams.get(p)).toMatch(/^[\w-]{40,}$/);
    // The round trip is kept in the browser encrypted, never in the clear.
    const cookie = bff.setCookies.find((c) => c.name === 'appcore.oidc')!;
    expect(cookie.value).not.toContain(url.searchParams.get('state')!);
  });

  it('completes the round trip and starts an AppCore session', async () => {
    const url = await start('/roles');
    bff.reply('POST /auth/token/exchange', authenticated);

    const location = await callback({ code: 'code-1', state: url.searchParams.get('state')! });
    expect(location).toBe('http://localhost:3000/roles');

    const [grant] = idp.tokenRequests;
    // client_secret_basic: id and secret form-encoded, then base64 (RFC 6749 §2.3.1).
    const basic = Buffer.from(grant!.authorization!.replace(/^Basic /, ''), 'base64').toString();
    expect(basic.split(':').map(decodeURIComponent)).toEqual(['appcore-web', 'idp-client-secret']);
    expect(grant!.form.has('client_secret')).toBe(false);
    expect(Object.fromEntries(grant!.form)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'code-1',
      redirect_uri: CALLBACK,
    });
    const challenge = createHash('sha256')
      .update(grant!.form.get('code_verifier')!)
      .digest('base64url');
    expect(challenge).toBe(url.searchParams.get('code_challenge'));

    const exchange = bff.calls.find((c) => c.path === '/auth/token/exchange')!;
    expect(exchange.body).toMatchObject({ provider: 'oidc', token: expect.any(String) });
    expect((await sessionSet())?.appcore?.backendSessionId).toBe('sess-sso');
    expect(bff.cookieValue('appcore.oidc')).toBeUndefined();
  });

  it('uses a sign-on only once', async () => {
    const state = (await start()).searchParams.get('state')!;
    bff.reply('POST /auth/token/exchange', authenticated);
    expect(await callback({ code: 'c', state })).toBe('http://localhost:3000/dashboard');
    bff.clearCookies();
    expect(await callback({ code: 'c', state })).toBe(
      'http://localhost:3000/login?error=unavailable',
    );
    expect(idp.tokenRequests).toHaveLength(1);
  });

  it('refuses a return with another state, or none started in this browser', async () => {
    await start();
    expect(await callback({ code: 'c', state: 'forged-state' })).toBe(
      'http://localhost:3000/login?error=unavailable',
    );
    // The attempt used the sign-on up: the right state no longer works either.
    expect(await callback({ code: 'c', state: 'anything' })).toContain('error=unavailable');
    expect(idp.tokenRequests).toHaveLength(0);
    expect(bff.calls).toHaveLength(0);
  });

  it('refuses an ID token for another sign-on (nonce) or another client', async () => {
    let state = (await start()).searchParams.get('state')!;
    idp.nonce = 'another-nonce';
    expect(await callback({ code: 'c', state })).toContain('error=unavailable');

    state = (await start()).searchParams.get('state')!;
    idp.claims = { aud: 'another-client' };
    expect(await callback({ code: 'c', state })).toContain('error=unavailable');
    expect(bff.calls.some((c) => c.path === '/auth/token/exchange')).toBe(false);
  });

  it.each([
    ['another issuer', { iss: 'https://evil.test/realms/nib' }],
    ['an expired token', { exp: Math.floor(Date.now() / 1000) - 600 }],
    ['no subject', { sub: undefined }],
  ])('refuses an ID token from %s', async (_, claims) => {
    const state = (await start()).searchParams.get('state')!;
    idp.claims = claims;
    bff.reply('POST /auth/token/exchange', authenticated);
    expect(await callback({ code: 'c', state })).toContain('error=unavailable');
    expect(bff.calls.some((c) => c.path === '/auth/token/exchange')).toBe(false);
  });

  it('passes on the provider refusing, and the backend refusing the identity', async () => {
    let state = (await start()).searchParams.get('state')!;
    expect(await callback({ error: 'access_denied', state })).toContain('error=unavailable');

    state = (await start()).searchParams.get('state')!;
    bff.reply('POST /auth/token/exchange', bff.error(403, 'AUTH_EXTERNAL_IDENTITY_UNLINKED'));
    expect(await callback({ code: 'c', state })).toBe(
      'http://localhost:3000/login?error=account_disabled',
    );

    state = (await start()).searchParams.get('state')!;
    bff.reply('POST /auth/token/exchange', {
      data: {
        status: 'MFA_REQUIRED',
        mfa: {
          challengeId: 'ch-1',
          method: 'TOTP',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      },
    });
    expect(await callback({ code: 'c', state })).toBe('http://localhost:3000/login/mfa');
    expect(await sessionSet()).toBeNull();
  });

  it('never returns to another site', async () => {
    const state = (await start('https://evil.example/steal')).searchParams.get('state')!;
    bff.reply('POST /auth/token/exchange', authenticated);
    expect(await callback({ code: 'c', state })).toBe('http://localhost:3000/dashboard');
  });

  it('is not found when not configured, and unavailable when the provider is down', async () => {
    oidc.enabled = false;
    withCsrf();
    let res = await invoke(startSingleSignOn, { method: 'POST', body: {} });
    expect([res.status, res.json!.error.code]).toEqual([404, 'NOT_FOUND']);

    oidc.enabled = true;
    idp.down = true;
    res = await invoke(startSingleSignOn, { method: 'POST', body: {} });
    expect([res.status, res.json!.error.code]).toEqual([503, 'unavailable']);
  });

  it('needs the CSRF token to start', async () => {
    withCsrf();
    bff.header('x-csrf-token', 'forged');
    const res = await invoke(startSingleSignOn, { method: 'POST', body: {} });
    expect(res.status).toBe(403);
  });
});

describe('session routes', () => {
  it('shows the browser its session without any token', async () => {
    expect((await invoke(sessionStatus)).json!.data).toBeNull();

    const session = await signedIn(['users:read']);
    const res = await invoke(sessionStatus);
    expect(res.json!.data).toMatchObject({
      user: { id: session.user.id, permissions: ['users:read'] },
      idleTimeoutSeconds: 1800,
    });
    expect(Date.parse(res.json!.data.expires as string)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(res.json)).not.toMatch(/access-token|refresh-token|sess-1/);
  });

  it('restarts the idle clock on keep-alive', async () => {
    await signedIn(['*'], { lastActivity: Date.now() - 600_000 });
    const res = await invoke(keepAlive, { method: 'POST', body: {} });
    expect(res.json!.data).toMatchObject({ idleTimeoutSeconds: 1800 });
    const renewed = (await sessionSet())?.appcore;
    expect(renewed?.lastActivity).toBeGreaterThan(Date.now() - 5_000);
    expect(renewed?.accessToken).toBe('access-token');
  });

  it('ends an idle session instead of reviving it', async () => {
    await signedIn(['*'], { lastActivity: Date.now() - 1_900_000 });
    // An idle session is no session: its CSRF token no longer counts (403), and
    // the proxy has handed the browser an anonymous one instead.
    expect((await invoke(keepAlive, { method: 'POST', body: {} })).status).toBe(403);
    withCsrf();
    const res = await invoke(keepAlive, { method: 'POST', body: {} });
    expect(res.json!.data).toBeNull();
    expect(bff.cookieValue(SESSION_COOKIE)).toBeUndefined();

    await signedIn(['*'], { lastActivity: Date.now() - 1_900_000 });
    expect((await invoke(sessionStatus)).json!.data).toBeNull();
    expect(bff.cookieValue(SESSION_COOKIE)).toBeUndefined();
  });

  it('needs the CSRF token for keep-alive', async () => {
    await signedIn();
    bff.header('x-csrf-token', 'forged');
    expect((await invoke(keepAlive, { method: 'POST', body: {} })).status).toBe(403);
  });
});

describe('public origin (the redirect URI registered with the provider)', () => {
  const forwarded = () =>
    new Request('http://127.0.0.1:3000/api/auth/signin/oidc', {
      headers: { 'x-forwarded-host': 'app.nib.et', 'x-forwarded-proto': 'https' },
    });

  it('is AUTH_URL when set', () => {
    vi.stubEnv('AUTH_URL', 'https://digital.nib.et/some/path');
    expect(publicOrigin(forwarded())).toBe('https://digital.nib.et');
  });

  it('trusts the reverse proxy only with AUTH_TRUST_HOST=true, as Auth.js', () => {
    expect(publicOrigin(forwarded())).toBe('http://127.0.0.1:3000');
    vi.stubEnv('AUTH_TRUST_HOST', 'true');
    expect(publicOrigin(forwarded())).toBe('https://app.nib.et');
    const odd = new Request('http://127.0.0.1:3000/x', {
      headers: { 'x-forwarded-host': 'app.nib.et', 'x-forwarded-proto': 'javascript' },
    });
    expect(publicOrigin(odd)).toBe('http://127.0.0.1:3000');
  });
});
