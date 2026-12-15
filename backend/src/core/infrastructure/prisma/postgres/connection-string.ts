import { readFileSync } from 'node:fs';
import type { ConnectionOptions } from 'node:tls';

/**
 * DATABASE_URL → explicit connection settings for the postgres.js driver.
 *
 * The URL is read here, not by postgres.js, for two reasons:
 *   • postgres.js sends every query parameter it does not know (Prisma's
 *     ?schema=, for one) to the server as a session setting, and
 *   • its sslmode=require encrypts without verifying the server certificate,
 *     where the pg driver this replaces verified it.
 * So only the settings below are used, and TLS follows the pg driver's rules
 * (pg-connection-string 2.x), so an existing DATABASE_URL behaves the same.
 */
export interface DatabaseConnection {
  host: string;
  port: number;
  database: string | undefined;
  user: string | undefined;
  password: string | undefined;
  /** false: no TLS. An object: TLS is required, with these options. */
  ssl: false | ConnectionOptions;
  applicationName: string | undefined;
  /** Server options at connection start (libpq "options", e.g. "-c search_path=x"). */
  options: string | undefined;
  connectTimeoutSeconds: number | undefined;
}

/** A DATABASE_URL that cannot be used. The message never repeats the URL (it holds the password). */
export class ConnectionStringError extends Error {
  override readonly name = 'ConnectionStringError';
}

export function parseConnectionString(connectionString: string): DatabaseConnection {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new ConnectionStringError('DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new ConnectionStringError('DATABASE_URL must start with postgresql://');
  }
  const params = url.searchParams;
  const decode = (value: string, part: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      throw new ConnectionStringError(`DATABASE_URL: the ${part} is not correctly percent-encoded`);
    }
  };

  const timeout = params.get('connect_timeout');
  const connection: DatabaseConnection = {
    // URL keeps the brackets of an IPv6 address; the socket needs the bare address.
    host: decode(url.hostname, 'host').replace(/^\[(.*)\]$/, '$1') || 'localhost',
    port: url.port ? Number(url.port) : 5432,
    database: decode(url.pathname.slice(1), 'database name') || undefined,
    user: decode(url.username, 'user name') || undefined,
    password: decode(url.password, 'password') || undefined,
    ssl: tlsOptions(params),
    applicationName: params.get('application_name') ?? undefined,
    options: params.get('options') ?? undefined,
    connectTimeoutSeconds: timeout && /^\d+$/.test(timeout) ? Number(timeout) : undefined,
  };

  // The protocol's startup message ends each of these with a NUL byte, so a
  // NUL inside one would start a parameter of the caller's choosing
  // (CVE-2026-142201 against pg-protocol). Refused whatever driver sends it.
  const startupValues = {
    'user name': connection.user,
    'database name': connection.database,
    application_name: connection.applicationName,
    options: connection.options,
  };
  for (const [part, value] of Object.entries(startupValues)) {
    if (value?.includes('\0')) {
      throw new ConnectionStringError(`DATABASE_URL: the ${part} must not contain a NUL character`);
    }
  }
  return connection;
}

/**
 * The pg driver's TLS rules. By default prefer, require, verify-ca and
 * verify-full all verify the server certificate and host name (pg treats
 * them as verify-full); no-verify encrypts without verifying; disable turns
 * TLS off. With uselibpqcompat=true the modes mean what they mean in libpq.
 * sslrootcert / sslcert / sslkey name PEM files.
 */
function tlsOptions(params: URLSearchParams): false | ConnectionOptions {
  const mode = params.get('sslmode');
  const rootCert = params.get('sslrootcert');
  const cert = params.get('sslcert');
  const key = params.get('sslkey');
  const flag = params.get('ssl');

  let ssl: false | ConnectionOptions = flag === 'true' || flag === '1' ? {} : false;
  if (rootCert || cert || key || mode) ssl = {};
  if (!ssl) return false;

  if (cert) ssl.cert = readPem(cert, 'sslcert');
  if (key) ssl.key = readPem(key, 'sslkey');
  if (rootCert) ssl.ca = readPem(rootCert, 'sslrootcert');

  if (params.get('uselibpqcompat') === 'true') {
    switch (mode) {
      case 'disable':
        return false;
      case 'prefer':
        return { ...ssl, rejectUnauthorized: false };
      case 'require':
        // With a root certificate libpq's require checks the chain (like verify-ca).
        return rootCert
          ? { ...ssl, checkServerIdentity: () => undefined }
          : { ...ssl, rejectUnauthorized: false };
      case 'verify-ca':
        if (!rootCert) {
          throw new ConnectionStringError('DATABASE_URL: sslmode=verify-ca needs sslrootcert');
        }
        return { ...ssl, checkServerIdentity: () => undefined };
      default:
        return ssl;
    }
  }
  if (mode === 'disable') return false;
  if (mode === 'no-verify') return { ...ssl, rejectUnauthorized: false };
  return ssl;
}

function readPem(path: string, parameter: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new ConnectionStringError(`DATABASE_URL: cannot read the ${parameter} file`);
  }
}
