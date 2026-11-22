import { isIP } from 'node:net';
import { env } from '@/infrastructure/config/env';

/**
 * The end user's IP address: the key of every per-client rate limit, and the
 * address the backend records in the audit trail, the session list and the
 * new-device check (it trusts the value because the BFF signs it).
 *
 * X-Forwarded-For grows from left to right: each proxy appends the address it
 * received the request from. Only the entries our own proxies appended are
 * facts; everything to their left arrived from the client and can be anything.
 * So the address is read from the right, TRUSTED_PROXY_HOPS entries from the end:
 *
 *   client sends  X-Forwarded-For: 203.0.113.9          (forged)
 *   IIS forwards  X-Forwarded-For: 203.0.113.9, 198.51.100.7
 *   1 hop  →  198.51.100.7, the address IIS actually saw
 *
 * Without a proxy, Next.js sets the header to the socket address, so one hop
 * is also right in development. Directly reachable, the server cannot tell a
 * forged header from its own, which is why port 3030 stays behind the proxy.
 *
 * X-Real-IP is not read: the IIS setup does not set it, so it would reach us
 * exactly as the client wrote it.
 */
export function clientIpOf(
  headers: { get(name: string): string | null },
  trustedHops: number = env().TRUSTED_PROXY_HOPS,
): string | undefined {
  const hops = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (hops.length === 0) return undefined;
  return normalizeIp(hops[Math.max(0, hops.length - trustedHops)]!);
}

/**
 * A bare IP address, or undefined for anything else. Drops a port
 * ("198.51.100.7:51234", "[2001:db8::1]:443") in case a proxy adds one.
 */
function normalizeIp(entry: string): string | undefined {
  let ip = entry;
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    const rest = ip.slice(end + 1);
    if (end === -1 || (rest !== '' && !rest.startsWith(':'))) return undefined;
    ip = ip.slice(1, end);
  } else if (ip.includes(':') && ip.indexOf(':') === ip.lastIndexOf(':')) {
    // One colon: IPv4 with a port (IPv6 has at least two).
    ip = ip.slice(0, ip.indexOf(':'));
  }
  return isIP(ip) ? ip : undefined;
}
