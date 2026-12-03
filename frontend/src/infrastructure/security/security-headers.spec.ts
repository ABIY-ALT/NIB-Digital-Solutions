import { describe, expect, it } from 'vitest';
import { serverEnvSchema } from '@/infrastructure/config/env';
import { isValidCsrfToken, issueCsrfToken, verifyCsrf } from './csrf';
import { buildCsp } from './security-headers';

const directives = (csp: string) =>
  new Map(
    csp.split('; ').map((d) => {
      const [name, ...sources] = d.split(' ');
      return [name!, sources] as const;
    }),
  );

describe('Content-Security-Policy', () => {
  it('names every source explicitly: no wildcard host and no whole http(s) scheme', () => {
    for (const videoEmbeds of [false, true]) {
      for (const [name, sources] of directives(buildCsp('n0nce', false, { videoEmbeds }))) {
        const wide = sources.filter(
          (s) => s === '*' || s.includes('*') || /^(https?|wss?):$/.test(s),
        );
        expect({ name, wide }).toEqual({ name, wide: [] });
      }
    }
  });

  it('plays marketplace video files from this origin and the approved origins only', () => {
    expect(directives(buildCsp('n', false, { videoEmbeds: true })).get('media-src')).toEqual([
      "'self'",
    ]);
    expect(
      directives(
        buildCsp('n', false, { videoEmbeds: true, mediaOrigins: ['https://media.example.com'] }),
      ).get('media-src'),
    ).toEqual(["'self'", 'https://media.example.com']);
    // Staff pages embed no video at all (default-src 'self' applies).
    expect(directives(buildCsp('n', false)).has('media-src')).toBe(false);
  });
});

describe('MARKETPLACE_MEDIA_ORIGINS', () => {
  const base = {
    BACKEND_URL: 'http://localhost:4000',
    BACKEND_SERVICE_CLIENT_ID: 'bff',
    BACKEND_SERVICE_CLIENT_SECRET: 's'.repeat(32),
    PAYLOAD_ENCRYPTION_ENABLED: 'false',
    PAYLOAD_ENCRYPTION_KEYS: 'k1:' + Buffer.alloc(32, 1).toString('base64'),
    PAYLOAD_ENCRYPTION_ACTIVE_KEY_ID: 'k1',
    AUTH_SECRET: 'a'.repeat(32),
    CSRF_SECRET: 'c'.repeat(32),
  };
  const parse = (value?: string) =>
    serverEnvSchema.safeParse({ ...base, MARKETPLACE_MEDIA_ORIGINS: value });

  it('defaults to none and accepts explicit https origins', () => {
    expect(parse().data?.MARKETPLACE_MEDIA_ORIGINS).toEqual([]);
    expect(
      parse(' https://media.example.com/, https://cdn.example.org:8443 ').data
        ?.MARKETPLACE_MEDIA_ORIGINS,
    ).toEqual(['https://media.example.com', 'https://cdn.example.org:8443']);
  });

  it('rejects wildcards, plain http, schemes alone and paths', () => {
    for (const bad of [
      '*',
      'https://*.example.com',
      'https:',
      'http://media.example.com',
      'https://media.example.com/videos',
    ]) {
      expect(parse(bad).success, bad).toBe(false);
    }
  });
});

describe('CSRF token', () => {
  const secret = 'c'.repeat(48);

  it('is bound to the session it was issued for', () => {
    const token = issueCsrfToken(secret, 'sess-1');
    expect(isValidCsrfToken(token, secret, 'sess-1')).toBe(true);
    expect(isValidCsrfToken(token, secret, 'sess-2')).toBe(false);
    expect(isValidCsrfToken(token, secret)).toBe(false);
    expect(verifyCsrf(token, token, secret, 'sess-1')).toBe(true);
    expect(verifyCsrf(token, token, secret, 'sess-2')).toBe(false);
  });

  it('keeps signed-out tokens valid for signed-out requests only', () => {
    const anonymous = issueCsrfToken(secret);
    expect(isValidCsrfToken(anonymous, secret)).toBe(true);
    expect(isValidCsrfToken(anonymous, secret, 'sess-1')).toBe(false);
  });

  it('refuses a mismatched header, a forged signature and another secret', () => {
    const token = issueCsrfToken(secret, 'sess-1');
    expect(verifyCsrf(token, issueCsrfToken(secret, 'sess-1'), secret, 'sess-1')).toBe(false);
    expect(isValidCsrfToken(`${token.split('.')[0]}.forged`, secret, 'sess-1')).toBe(false);
    expect(isValidCsrfToken(token, 'd'.repeat(48), 'sess-1')).toBe(false);
  });
});
