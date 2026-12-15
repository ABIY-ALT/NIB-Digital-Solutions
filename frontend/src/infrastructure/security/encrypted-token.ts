import { hkdfSync } from 'node:crypto';
import {
  base64url,
  calculateJwkThumbprint,
  EncryptJWT,
  jwtDecrypt,
  type JWTHeaderParameters,
  type JWTPayload,
} from 'jose';

/**
 * Encrypted JWTs (JWE) for httpOnly cookies, in the format Auth.js used for
 * its session cookie, so that sessions issued before the move from next-auth
 * stay valid:
 *
 *   key   HKDF-SHA256(secret, salt, "Auth.js Generated Encryption Key (<salt>)"), 64 bytes
 *   JWE   alg "dir", enc "A256CBC-HS512", kid = the key's JWK thumbprint
 *   JWT   iat, exp (iat + maxAge), a random jti
 *
 * The salt is the cookie's name, so a token is only accepted in the cookie it
 * was made for. Reading checks the expiry (15 s clock tolerance, as Auth.js).
 */
const ALG = 'dir';
const ENC = 'A256CBC-HS512';
const KEY_BYTES = 64;

interface DerivedKey {
  key: Uint8Array;
  kid: string;
}

const keys = new Map<string, Promise<DerivedKey>>();

function derivedKey(secret: string, salt: string): Promise<DerivedKey> {
  const id = `${salt}\u0000${secret}`;
  let entry = keys.get(id);
  if (!entry) {
    entry = (async () => {
      const key = new Uint8Array(
        hkdfSync('sha256', secret, salt, `Auth.js Generated Encryption Key (${salt})`, KEY_BYTES),
      );
      const kid = await calculateJwkThumbprint({ kty: 'oct', k: base64url.encode(key) }, 'sha512');
      return { key, kid };
    })();
    keys.set(id, entry);
  }
  return entry;
}

/** Encrypts the claims; the token expires `maxAgeSeconds` from now. */
export async function encryptToken(
  claims: JWTPayload,
  secret: string,
  salt: string,
  maxAgeSeconds: number,
): Promise<string> {
  const { key, kid } = await derivedKey(secret, salt);
  const now = Math.floor(Date.now() / 1000);
  return new EncryptJWT(claims)
    .setProtectedHeader({ alg: ALG, enc: ENC, kid })
    .setIssuedAt(now)
    .setExpirationTime(now + maxAgeSeconds)
    .setJti(crypto.randomUUID())
    .encrypt(key);
}

/** The claims of a token made by encryptToken with the same secret and salt; throws otherwise. */
export async function decryptToken(
  token: string,
  secret: string,
  salt: string,
): Promise<JWTPayload> {
  const { key, kid } = await derivedKey(secret, salt);
  const { payload } = await jwtDecrypt(
    token,
    (header: JWTHeaderParameters) => {
      if (header.kid !== undefined && header.kid !== kid) {
        throw new Error('The token was encrypted with another key');
      }
      return key;
    },
    {
      clockTolerance: 15,
      keyManagementAlgorithms: [ALG],
      contentEncryptionAlgorithms: [ENC],
    },
  );
  return payload;
}
