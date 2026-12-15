import { hkdfSync } from 'node:crypto';
import { EncryptJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { decryptToken, encryptToken } from './encrypted-token';

const secret = 'authjs-compat-fixture-secret-0123456789abcdef';
const salt = 'appcore.session';

/**
 * A session token issued by Auth.js (@auth/core 0.41.3, the version
 * next-auth 5.0.0-beta.32 used) with the secret and salt above, valid until
 * 2126. Sessions signed in before the move off next-auth must stay valid.
 */
const AUTHJS_TOKEN =
  'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2Q0JDLUhTNTEyIiwia2lkIjoiQWhoLU1YZ1JfSTAxRi1PLUx0MU51Z3p2UE5vYVRWVkRZYV9SazE0T1kwMmZjbFFDZmYteG9FcmRWZlhURGRUdU9EWXNud25Ebl93RHZES29CSC1JdWcifQ..a_ipZX9cdY77-qAXS_5cCw.Dl1LCAZh3EvlJ9b7iykwp39XjvD3u4pipk-8s_HVgsMUSV8JAGr8HtwHQWElyzaWMtraZen9D9cY0KjohT-p-BnUl0lPiGxGawH9ccUtMQNYltlJD32xP5sNTIzYUoPt9Qprfr_VZv_pyoHRdDaHitjAweI8RcbINkYqEjOX9lOIqyMLuqXGPMXc2xOGGRQgvPZ2b5iHnsI0muMvRn-B_znOPmmFmUVgdPRTAWf4eyne-RMLqmx5D16ZZH-zBSb1.-XFWLDSdm6LlSxMKm9VDTrbrUmj57NofL4fb72ucwlo';

const header = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()) as Record<string, string>;

describe('encrypted tokens', () => {
  it('reads a session token issued by Auth.js', async () => {
    await expect(decryptToken(AUTHJS_TOKEN, secret, salt)).resolves.toMatchObject({
      sub: 'u-ada',
      appcore: { backendSessionId: 'sess-fixture', user: { id: 'u-ada', username: 'ada' } },
      exp: 4950942340,
    });
  });

  it('issues tokens in the Auth.js format (same algorithms and key id)', async () => {
    const token = await encryptToken({ sub: 'u-1' }, secret, salt, 60);
    expect(header(token)).toEqual(header(AUTHJS_TOKEN));
    expect(token.split('.')[1]).toBe(''); // "dir": no encrypted key
  });

  it('round-trips the claims and sets iat, exp and a unique jti', async () => {
    const before = Math.floor(Date.now() / 1000);
    const a = await encryptToken({ sub: 'u-1', appcore: { n: 1 } }, secret, salt, 3600);
    const b = await encryptToken({ sub: 'u-1', appcore: { n: 1 } }, secret, salt, 3600);
    const claims = await decryptToken(a, secret, salt);
    expect(claims).toMatchObject({ sub: 'u-1', appcore: { n: 1 } });
    expect(claims.iat).toBeGreaterThanOrEqual(before);
    expect(claims.exp).toBe(claims.iat! + 3600);
    expect(claims.jti).not.toBe((await decryptToken(b, secret, salt)).jti);
  });

  it('refuses a token for another secret or another cookie', async () => {
    const token = await encryptToken({ sub: 'u-1' }, secret, salt, 60);
    await expect(decryptToken(token, `${secret}x`, salt)).rejects.toThrow();
    await expect(decryptToken(token, secret, '__Host-appcore.session')).rejects.toThrow();
    await expect(decryptToken(AUTHJS_TOKEN, secret, 'appcore.oidc')).rejects.toThrow();
  });

  it('refuses a tampered token', async () => {
    const parts = (await encryptToken({ sub: 'u-1' }, secret, salt, 60)).split('.');
    const ciphertext = Buffer.from(parts[3]!, 'base64url');
    ciphertext[0]! ^= 1;
    parts[3] = ciphertext.toString('base64url');
    await expect(decryptToken(parts.join('.'), secret, salt)).rejects.toThrow();
  });

  it('refuses an expired token, allowing 15 seconds of clock skew', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const token = await encryptToken({ sub: 'u-1' }, secret, salt, 60);
      vi.advanceTimersByTime(70_000);
      await expect(decryptToken(token, secret, salt)).resolves.toMatchObject({ sub: 'u-1' });
      vi.advanceTimersByTime(10_000);
      await expect(decryptToken(token, secret, salt)).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts only the expected algorithms', async () => {
    const other = await new EncryptJWT({ sub: 'u-1' })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setExpirationTime('1h')
      .encrypt(new Uint8Array(32));
    await expect(decryptToken(other, secret, salt)).rejects.toMatchObject({
      code: 'ERR_JOSE_ALG_NOT_ALLOWED',
    });
  });

  it('checks the key id when the token names one', async () => {
    const key = new Uint8Array(
      hkdfSync('sha256', secret, salt, `Auth.js Generated Encryption Key (${salt})`, 64),
    );
    const make = (protectedHeader: { alg: string; enc: string; kid?: string }) =>
      new EncryptJWT({ sub: 'u-1' })
        .setProtectedHeader(protectedHeader)
        .setExpirationTime('1h')
        .encrypt(key);
    await expect(
      decryptToken(await make({ alg: 'dir', enc: 'A256CBC-HS512' }), secret, salt),
    ).resolves.toMatchObject({ sub: 'u-1' });
    await expect(
      decryptToken(await make({ alg: 'dir', enc: 'A256CBC-HS512', kid: 'other' }), secret, salt),
    ).rejects.toThrow('another key');
  });
});
