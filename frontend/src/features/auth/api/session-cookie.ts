import { decryptToken, encryptToken } from '@/infrastructure/security/encrypted-token';
import type { AppCoreSessionData } from '@/features/auth/api/session-data';

/**
 * The session cookie: an encrypted JWT (JWE, see encrypted-token.ts) holding
 * the backend tokens, readable only by this server. Same name, format and
 * chunking as the Auth.js cookie it replaces, so existing sessions carry on.
 */
export const SESSION_COOKIE =
  process.env.NODE_ENV === 'production' ? '__Host-appcore.session' : 'appcore.session';
const CHUNK_SIZE = 3933; // 4096 minus estimated cookie overhead (as Auth.js)

export interface CookieLike {
  name: string;
  value: string;
}

/** The parts of the next/headers cookie store the session needs. */
export interface CookieJar {
  getAll(): CookieLike[];
  set(name: string, value: string, options: ReturnType<typeof sessionCookieOptions>): unknown;
  delete(name: string): unknown;
}

/** Joins a possibly chunked session cookie (name, name.0, name.1, ...). */
export function readSessionCookie(cookies: CookieLike[]): string | undefined {
  const single = cookies.find((c) => c.name === SESSION_COOKIE);
  if (single) return single.value;
  const prefix = `${SESSION_COOKIE}.`;
  const chunks = cookies
    .filter((c) => c.name.startsWith(prefix) && /^\d+$/.test(c.name.slice(prefix.length)))
    .sort((a, b) => Number(a.name.slice(prefix.length)) - Number(b.name.slice(prefix.length)));
  return chunks.length ? chunks.map((c) => c.value).join('') : undefined;
}

/** Cookie names currently used by the session (to delete stale chunks). */
export function sessionCookieNames(cookies: CookieLike[]): string[] {
  return cookies
    .map((c) => c.name)
    .filter((n) => n === SESSION_COOKIE || n.startsWith(`${SESSION_COOKIE}.`));
}

/** Splits an encoded token into cookies (name, or name.0, name.1, … when too long for one). */
export function chunkSessionCookie(value: string): CookieLike[] {
  if (value.length <= CHUNK_SIZE) return [{ name: SESSION_COOKIE, value }];
  const chunks: CookieLike[] = [];
  for (let i = 0; i * CHUNK_SIZE < value.length; i++) {
    chunks.push({
      name: `${SESSION_COOKIE}.${i}`,
      value: value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
    });
  }
  return chunks;
}

export const sessionCookieOptions = (maxAgeSeconds: number) => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: maxAgeSeconds,
});

/** Sets the session cookie(s) on a route handler's response, removing stale chunks. */
export function writeSessionCookies(jar: CookieJar, encoded: string, maxAgeSeconds: number): void {
  const next = chunkSessionCookie(encoded);
  const names = new Set(next.map((c) => c.name));
  sessionCookieNames(jar.getAll())
    .filter((name) => !names.has(name))
    .forEach((name) => jar.delete(name));
  next.forEach((c) => jar.set(c.name, c.value, sessionCookieOptions(maxAgeSeconds)));
}

/** Removes the session cookie(s). */
export function clearSessionCookies(jar: CookieJar): void {
  sessionCookieNames(jar.getAll()).forEach((name) => jar.delete(name));
}

export interface SessionToken {
  appcore?: AppCoreSessionData;
  /** Expiry of the cookie's token (seconds since the epoch). */
  exp?: number;
  [key: string]: unknown;
}

/** The session in the cookie value, or null when there is none or it is invalid or expired. */
export async function decodeSession(
  raw: string | undefined,
  secret: string,
): Promise<SessionToken | null> {
  if (!raw) return null;
  try {
    return (await decryptToken(raw, secret, SESSION_COOKIE)) as SessionToken;
  } catch {
    return null;
  }
}

export function encodeSession(
  token: SessionToken,
  secret: string,
  maxAgeSeconds: number,
): Promise<string> {
  return encryptToken(token, secret, SESSION_COOKIE, maxAgeSeconds);
}
