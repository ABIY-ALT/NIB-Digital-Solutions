import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_COOKIE,
  chunkSessionCookie,
  clearSessionCookies,
  decodeSession,
  encodeSession,
  readSessionCookie,
  writeSessionCookies,
  type CookieLike,
} from './session-cookie';

const secret = 'a'.repeat(48);

/** A next/headers-like cookie store. */
function jar(initial: CookieLike[] = []) {
  const store = new Map(initial.map((c) => [c.name, c.value]));
  return {
    store,
    getAll: () => [...store].map(([name, value]) => ({ name, value })),
    set: vi.fn((name: string, value: string) => void store.set(name, value)),
    delete: vi.fn((name: string) => void store.delete(name)),
  };
}

describe('session cookie', () => {
  it('encodes and decodes the session, and rejects anything else', async () => {
    const encoded = await encodeSession({ sub: 'u-1', appcore: undefined }, secret, 60);
    expect(await decodeSession(encoded, secret)).toMatchObject({ sub: 'u-1' });
    expect(await decodeSession(encoded, 'b'.repeat(48))).toBeNull();
    expect(await decodeSession('not-a-token', secret)).toBeNull();
    expect(await decodeSession(undefined, secret)).toBeNull();
  });

  it('splits a long session into numbered cookies and joins them back in order', () => {
    const value = 'x'.repeat(3933) + 'y'.repeat(3933) + 'z'.repeat(10);
    const chunks = chunkSessionCookie(value);
    expect(chunks.map((c) => c.name)).toEqual([
      `${SESSION_COOKIE}.0`,
      `${SESSION_COOKIE}.1`,
      `${SESSION_COOKIE}.2`,
    ]);
    expect(readSessionCookie([...chunks].reverse())).toBe(value);
    expect(chunkSessionCookie('short')).toEqual([{ name: SESSION_COOKIE, value: 'short' }]);
  });

  it('ignores cookies that only look like chunks', () => {
    expect(
      readSessionCookie([
        { name: `${SESSION_COOKIE}.0`, value: 'a' },
        { name: `${SESSION_COOKIE}.x`, value: 'evil' },
        { name: `${SESSION_COOKIE}.1`, value: 'b' },
      ]),
    ).toBe('ab');
    expect(readSessionCookie([{ name: 'other', value: 'v' }])).toBeUndefined();
  });

  it('removes chunks a shorter session no longer uses', () => {
    const cookies = jar([
      { name: `${SESSION_COOKIE}.0`, value: 'a' },
      { name: `${SESSION_COOKIE}.1`, value: 'b' },
      { name: 'appcore.csrf', value: 'keep' },
    ]);
    writeSessionCookies(cookies, 'short', 60);
    expect([...cookies.store.keys()].sort()).toEqual(['appcore.csrf', SESSION_COOKIE]);
    expect(cookies.set).toHaveBeenCalledWith(
      SESSION_COOKIE,
      'short',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/', maxAge: 60 }),
    );

    clearSessionCookies(cookies);
    expect([...cookies.store.keys()]).toEqual(['appcore.csrf']);
  });
});
