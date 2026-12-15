import type { Error as DriverError } from '@prisma/driver-adapter-utils';

/**
 * postgres.js errors → the error kinds Prisma understands (unique
 * constraint, foreign key, …), ported from @prisma/adapter-pg 7.10 so
 * Prisma raises the same P20xx errors as before. postgres.js names the
 * server's error fields column_name, constraint_name and table_name.
 */
interface ServerError {
  code: string;
  message: string;
  severity: string;
  detail?: string;
  hint?: string;
  column_name?: string;
  constraint_name?: string;
  table_name?: string;
}

const TLS_ERRORS = new Set([
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_CRL',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CRL_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_FORMAT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Connection-level failures postgres.js reports with its own codes. */
const CONNECTION_CLOSED = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
]);

/** Maps a driver failure; anything unknown is rethrown (Prisma reports it as a generic error). */
export function convertDriverError(error: unknown): DriverError {
  const e = error as Partial<ServerError> & {
    syscall?: unknown;
    errno?: unknown;
    address?: string;
    hostname?: string;
    port?: number;
  };
  if (typeof e?.code === 'string') {
    if (typeof e.syscall === 'string' && typeof e.errno === 'number') {
      switch (e.code) {
        case 'ENOTFOUND':
        case 'ECONNREFUSED':
          return { kind: 'DatabaseNotReachable', host: e.address ?? e.hostname, port: e.port };
        case 'ECONNRESET':
          return { kind: 'ConnectionClosed' };
        case 'ETIMEDOUT':
          return { kind: 'SocketTimeout' };
      }
    }
    if (CONNECTION_CLOSED.has(e.code)) return { kind: 'ConnectionClosed' };
    if (e.code === 'CONNECT_TIMEOUT') return { kind: 'SocketTimeout' };
    if (TLS_ERRORS.has(e.code)) return { kind: 'TlsConnectionError', reason: String(e.message) };
  }
  if (
    e?.message === 'The server does not support SSL connections' ||
    e?.message === 'There was an error establishing an SSL connection'
  ) {
    return { kind: 'TlsConnectionError', reason: e.message };
  }
  if (isServerError(error)) {
    return { originalCode: error.code, originalMessage: error.message, ...mapServerError(error) };
  }
  throw error;
}

function isServerError(error: unknown): error is ServerError {
  const e = error as Partial<ServerError> | null;
  return (
    !!e &&
    (e as Error).name === 'PostgresError' &&
    typeof e.code === 'string' &&
    typeof e.message === 'string' &&
    typeof e.severity === 'string'
  );
}

const keyFields = (detail: string | undefined) =>
  detail
    ?.match(/Key \(([^)]+)\)/)
    ?.at(1)
    ?.split(', ');

function mapServerError(error: ServerError): DriverError {
  switch (error.code) {
    case '22001':
      return { kind: 'LengthMismatch', column: error.column_name };
    case '22003':
      return { kind: 'ValueOutOfRange', cause: error.message };
    case '22P02':
      return { kind: 'InvalidInputValue', message: error.message };
    case '23505': {
      const fields = keyFields(error.detail);
      const constraint = error.constraint_name
        ? { index: error.constraint_name }
        : fields !== undefined
          ? { fields }
          : undefined;
      let table = error.table_name;
      if (table === undefined && fields !== undefined && fields.length > 0) {
        const suffix = `_${fields.join('_')}_key`;
        if (error.constraint_name?.endsWith(suffix)) {
          table = error.constraint_name.slice(0, -suffix.length);
        }
      }
      return { kind: 'UniqueConstraintViolation', constraint, table };
    }
    case '23502': {
      const fields = keyFields(error.detail);
      return {
        kind: 'NullConstraintViolation',
        constraint: fields !== undefined ? { fields } : undefined,
      };
    }
    case '23503':
    case '23001': {
      const constraint = error.column_name
        ? { fields: [error.column_name] }
        : error.constraint_name
          ? { index: error.constraint_name }
          : undefined;
      return error.code === '23503'
        ? { kind: 'ForeignKeyConstraintViolation', constraint }
        : { kind: 'RestrictViolation', constraint };
    }
    case '3D000':
      return { kind: 'DatabaseDoesNotExist', db: error.message.split(' ').at(1)?.split('"').at(1) };
    case '28000':
      return {
        kind: 'DatabaseAccessDenied',
        db: error.message
          .split(',')
          .find((s) => s.startsWith(' database'))
          ?.split('"')
          .at(1),
      };
    case '28P01':
      return {
        kind: 'AuthenticationFailed',
        user: error.message.split(' ').pop()?.split('"').at(1),
      };
    case '40001':
    case '40P01':
      return { kind: 'TransactionWriteConflict' };
    case '42P01':
      return { kind: 'TableDoesNotExist', table: error.message.split(' ').at(1)?.split('"').at(1) };
    case '42703': {
      const raw = /^column (.+) does not exist$/.exec(error.message)?.at(1);
      return {
        kind: 'ColumnNotFound',
        column: raw?.replace(/"((?:""|[^"])*)"/g, (_, id: string) => id.replaceAll('""', '"')),
      };
    }
    case '42P04':
      return {
        kind: 'DatabaseAlreadyExists',
        db: error.message.split(' ').at(1)?.split('"').at(1),
      };
    case '53300':
      return { kind: 'TooManyConnections', cause: error.message };
    default:
      return {
        kind: 'postgres',
        code: error.code,
        severity: error.severity,
        message: error.message,
        detail: error.detail,
        column: error.column_name,
        hint: error.hint,
      };
  }
}
