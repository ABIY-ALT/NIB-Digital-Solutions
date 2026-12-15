import { ColumnTypeEnum, type ArgType } from '@prisma/driver-adapter-utils';
import { ConnectionStringError, parseConnectionString } from './connection-string.js';
import {
  columnType,
  parseArray,
  serializeArg,
  UnsupportedNativeDataType,
  valueParser,
} from './conversion.js';
import { convertDriverError } from './errors.js';
import { PrismaPostgres } from './postgres-adapter.js';

const BASE = 'postgresql://app:s%40cret%23@db.internal:6543/appcore?schema=public';

describe('parseConnectionString', () => {
  it('reads the address and decodes the credentials', () => {
    expect(parseConnectionString(BASE)).toMatchObject({
      host: 'db.internal',
      port: 6543,
      database: 'appcore',
      user: 'app',
      password: 's@cret#',
      ssl: false,
    });
    expect(parseConnectionString('postgres://[::1]/x').host).toBe('::1');
    expect(parseConnectionString('postgresql://localhost/x').port).toBe(5432);
  });

  it('keeps only the parameters it knows (Prisma ?schema= never reaches the server)', () => {
    const c = parseConnectionString(`${BASE}&application_name=appcore&connect_timeout=7&foo=bar`);
    expect(c.applicationName).toBe('appcore');
    expect(c.connectTimeoutSeconds).toBe(7);
    expect(c).not.toHaveProperty('schema');
    expect(c).not.toHaveProperty('foo');
  });

  it.each([
    ['database name', 'postgresql://app@db/app%00x'],
    ['user name', 'postgresql://a%00b@db/app'],
    ['application_name', 'postgresql://app@db/app?application_name=a%00search_path'],
    ['options', 'postgresql://app@db/app?options=-c%00x'],
  ])('refuses a NUL character in the %s (CVE-2026-142201)', (part, url) => {
    expect(() => parseConnectionString(url)).toThrow(
      new ConnectionStringError(`DATABASE_URL: the ${part} must not contain a NUL character`),
    );
  });

  it('never repeats the URL, which holds the password, in its errors', () => {
    for (const url of ['not a url s3cret', 'mysql://u:s3cret@h/db', 'postgresql://u:%zz@h/db']) {
      expect(() => parseConnectionString(url)).toThrow(ConnectionStringError);
      try {
        parseConnectionString(url);
      } catch (error) {
        expect(String(error)).not.toContain('s3cret');
        expect(String(error)).not.toContain('%zz');
      }
    }
  });

  describe('TLS, as the pg driver read sslmode', () => {
    const ssl = (query: string) => parseConnectionString(`postgresql://u@h/db?${query}`).ssl;

    it('verifies the server certificate for prefer, require, verify-ca and verify-full', () => {
      for (const mode of ['prefer', 'require', 'verify-ca', 'verify-full']) {
        expect(ssl(`sslmode=${mode}`)).toEqual({});
      }
      expect(ssl('ssl=true')).toEqual({});
    });

    it('encrypts without verifying only for no-verify, and turns TLS off for disable', () => {
      expect(ssl('sslmode=no-verify')).toEqual({ rejectUnauthorized: false });
      expect(ssl('sslmode=disable')).toBe(false);
      expect(ssl('')).toBe(false);
    });

    it('follows libpq with uselibpqcompat=true', () => {
      expect(ssl('uselibpqcompat=true&sslmode=require')).toEqual({ rejectUnauthorized: false });
      expect(ssl('uselibpqcompat=true&sslmode=verify-full')).toEqual({});
      expect(() => ssl('uselibpqcompat=true&sslmode=verify-ca')).toThrow(ConnectionStringError);
    });

    it('refuses a certificate file it cannot read', () => {
      expect(() => ssl('sslmode=verify-full&sslrootcert=/nonexistent/ca.pem')).toThrow(
        'DATABASE_URL: cannot read the sslrootcert file',
      );
    });
  });

  it('is checked when the adapter is created, before any connection', () => {
    expect(() => new PrismaPostgres({ url: 'postgresql://u@h/db%00' })).toThrow(
      ConnectionStringError,
    );
  });
});

describe('result conversion (as @prisma/adapter-pg)', () => {
  const parse = (oid: number, text: string) => valueParser(oid)(text);

  it('maps column types, user-defined types as text', () => {
    expect(columnType(23)).toBe(ColumnTypeEnum.Int32);
    expect(columnType(20)).toBe(ColumnTypeEnum.Int64);
    expect(columnType(1184)).toBe(ColumnTypeEnum.DateTime);
    expect(columnType(3802)).toBe(ColumnTypeEnum.Json);
    expect(columnType(2951)).toBe(ColumnTypeEnum.UuidArray);
    expect(columnType(16_500)).toBe(ColumnTypeEnum.Text); // an enum
    expect(() => columnType(1186)).toThrow(new UnsupportedNativeDataType(1186));
    expect(new UnsupportedNativeDataType(1186).type).toBe('interval');
  });

  it('parses scalars the way pg did', () => {
    expect(parse(16, 't')).toBe(true);
    expect(parse(16, 'f')).toBe(false);
    expect(parse(23, '42')).toBe(42);
    expect(parse(20, '9007199254740993')).toBe('9007199254740993');
    expect(parse(701, '1.5')).toBe(1.5);
    expect(parse(1700, '12.3400')).toBe('12.3400');
    expect(parse(790, '$12.50')).toBe('12.50');
    expect(parse(3802, '{"a":1}')).toBe('{"a":1}');
    expect(parse(1082, '2026-03-09')).toBe('2026-03-09');
    expect(parse(1114, '2026-03-09 10:00:00.5')).toBe('2026-03-09T10:00:00.5+00:00');
    expect(parse(1184, '2026-03-09 10:00:00+03')).toBe('2026-03-09T10:00:00+00:00');
    expect(parse(1266, '10:00:00+03:30')).toBe('10:00:00');
    expect(parse(17, '\\x0102ff')).toEqual(Buffer.from([1, 2, 255]));
    expect(parse(17, 'a\\134b\\\\')).toEqual(Buffer.from('a\\b\\', 'binary'));
    expect(parse(2950, '0190c5a4-0000-7000-8000-000000000000')).toBe(
      '0190c5a4-0000-7000-8000-000000000000',
    );
  });

  it('parses array literals: NULLs, quoting, escapes, nesting and bounds', () => {
    expect(parse(1007, '{1,NULL,3}')).toEqual([1, null, 3]);
    expect(parse(1009, '{a,"b c","NULL","q\\"t\\\\",NULL}')).toEqual([
      'a',
      'b c',
      'NULL',
      'q"t\\',
      null,
    ]);
    expect(parse(1007, '{{1,2},{3,4}}')).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(parse(1007, '[0:1]={5,6}')).toEqual([5, 6]);
    expect(parse(1016, '{ 1,2}')).toEqual(['1', '2']);
    expect(parse(1000, '{t,f}')).toEqual([true, false]);
    expect(parse(1001, '{"\\\\x01"}')).toEqual([Buffer.from([1])]);
    expect(parse(1185, '{"2026-03-09 10:00:00+03"}')).toEqual(['2026-03-09T10:00:00+00:00']);
    expect(parse(1009, '{}')).toEqual([]);
    // pg left these as text: char[] and arrays of user-defined types (enums).
    expect(parse(1002, '{a,b}')).toBe('{a,b}');
    expect(parse(16_501, '{ADMIN,USER}')).toBe('{ADMIN,USER}');
    expect(() => parseArray('{1,2')).toThrow();
  });
});

describe('argument conversion (as @prisma/adapter-pg on pg)', () => {
  const type = (scalarType: ArgType['scalarType'], extra: Partial<ArgType> = {}): ArgType => ({
    scalarType,
    arity: 'scalar',
    ...extra,
  });

  it('writes dates in UTC by the column type', () => {
    const at = new Date('2026-03-09T22:30:05.120Z');
    expect(serializeArg(at, type('datetime'))).toBe('2026-03-09 22:30:05.120');
    expect(serializeArg('2026-03-09T22:30:05Z', type('datetime'))).toBe('2026-03-09 22:30:05');
    expect(serializeArg(at, type('datetime', { dbType: 'DATE' }))).toBe('2026-03-09');
    expect(serializeArg(at, type('datetime', { dbType: 'TIME' }))).toBe('22:30:05.120');
  });

  it('writes scalars as text and bytes as a buffer', () => {
    expect(serializeArg(null, type('string'))).toBeNull();
    expect(serializeArg(false, type('boolean'))).toBe('false');
    expect(serializeArg(true, type('boolean'))).toBe('true');
    expect(serializeArg(1.5, type('float'))).toBe('1.5');
    expect(serializeArg(9007199254740993n, type('bigint'))).toBe('9007199254740993');
    expect(serializeArg('AQL/', type('bytes'))).toEqual(Buffer.from([1, 2, 255]));
    expect(serializeArg(new Uint8Array([7]), type('bytes'))).toEqual(Buffer.from([7]));
    expect(serializeArg({ a: [1] }, type('json'))).toBe('{"a":[1]}');
  });

  it('refuses values that are not data, instead of sending their source text', () => {
    expect(() => serializeArg(() => 1, type('string'))).toThrow(TypeError);
    expect(() => serializeArg(Symbol('s'), type('string'))).toThrow(TypeError);
  });

  it('refuses SQL text containing a NUL character before connecting (VA-013)', async () => {
    // An address that cannot be reached: the refusal must come first.
    const adapter = await new PrismaPostgres({ url: 'postgresql://u@db.invalid:1/x' }).connect();
    try {
      const refused = { name: 'DriverAdapterError', cause: { kind: 'postgres', code: '22021' } };
      await expect(
        adapter.queryRaw({ sql: 'SELECT 1\u0000; DROP TABLE t', args: [], argTypes: [] }),
      ).rejects.toMatchObject(refused);
      await expect(adapter.executeScript('SELECT 1;\u0000DROP TABLE t')).rejects.toMatchObject(
        refused,
      );
    } finally {
      await adapter.dispose();
    }
  });

  it('writes lists as array literals with quoting and NULLs', () => {
    expect(serializeArg(['a', 'b "c"', 'd\\e', null], type('string', { arity: 'list' }))).toBe(
      '{"a","b \\"c\\"","d\\\\e",NULL}',
    );
    expect(serializeArg([1, 2], type('int', { arity: 'list' }))).toBe('{"1","2"}');
    expect(
      serializeArg([new Date('2026-01-02T03:04:05Z')], type('datetime', { arity: 'list' })),
    ).toBe('{"2026-01-02 03:04:05"}');
    expect(serializeArg([new Uint8Array([1, 255])], type('bytes', { arity: 'list' }))).toBe(
      '{\\\\x01ff}',
    );
  });
});

describe('convertDriverError (as @prisma/adapter-pg)', () => {
  const serverError = (fields: Record<string, string>) =>
    Object.assign(new Error(fields['message'] ?? 'failed'), {
      name: 'PostgresError',
      severity: 'ERROR',
      ...fields,
    });

  it('maps constraint violations to the kinds behind P2002 / P2003', () => {
    expect(
      convertDriverError(
        serverError({
          code: '23505',
          message: 'duplicate key value violates unique constraint "users_email_key"',
          detail: 'Key (email)=(a@b.et) already exists.',
          constraint_name: 'users_email_key',
          table_name: 'users',
        }),
      ),
    ).toMatchObject({
      kind: 'UniqueConstraintViolation',
      constraint: { index: 'users_email_key' },
      table: 'users',
      originalCode: '23505',
    });
    expect(
      convertDriverError(serverError({ code: '23503', constraint_name: 'fk_role' })),
    ).toMatchObject({ kind: 'ForeignKeyConstraintViolation', constraint: { index: 'fk_role' } });
    expect(convertDriverError(serverError({ code: '40001' }))).toMatchObject({
      kind: 'TransactionWriteConflict',
    });
    expect(
      convertDriverError(serverError({ code: '42883', message: 'no such function', hint: 'h' })),
    ).toMatchObject({ kind: 'postgres', code: '42883', hint: 'h', severity: 'ERROR' });
  });

  it('maps connection failures', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      errno: -4078,
      syscall: 'connect',
      address: '10.0.0.5',
      port: 5432,
    });
    expect(convertDriverError(refused)).toEqual({
      kind: 'DatabaseNotReachable',
      host: '10.0.0.5',
      port: 5432,
    });
    const closed = Object.assign(new Error('write CONNECTION_CLOSED'), {
      code: 'CONNECTION_CLOSED',
    });
    expect(convertDriverError(closed)).toEqual({ kind: 'ConnectionClosed' });
    const tls = Object.assign(new Error('self-signed'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
    expect(convertDriverError(tls)).toMatchObject({ kind: 'TlsConnectionError' });
  });

  it('rethrows what it does not recognise', () => {
    const odd = new TypeError('odd');
    expect(() => convertDriverError(odd)).toThrow(odd);
  });
});
