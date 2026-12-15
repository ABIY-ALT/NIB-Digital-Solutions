import { ColumnTypeEnum, type ArgType, type ColumnType } from '@prisma/driver-adapter-utils';

/**
 * Values between Prisma and PostgreSQL, the way @prisma/adapter-pg 7.10 and
 * the pg driver convert them (ported from both, Apache-2.0 and MIT), so
 * switching driver changes no value Prisma reads or writes:
 *
 *   • results arrive as the text PostgreSQL sends; numbers, booleans and
 *     byte strings are parsed, while decimals, 64-bit integers, dates and
 *     JSON stay text, as Prisma expects from adapter-pg;
 *   • arguments are written as text exactly as pg's prepareValue writes them
 *     (dates by adapter-pg's rules, lists as array literals), so the server
 *     infers each parameter's type the same way.
 */

/** OIDs at or above this are user-defined types (enums, domains, …): read as text. */
const FIRST_NORMAL_OBJECT_ID = 16384;

/** PostgreSQL built-in type OIDs (pg_type.oid). */
const OID = {
  BOOL: 16,
  BYTEA: 17,
  CHAR: 18,
  NAME: 19,
  INT8: 20,
  INT2: 21,
  INT4: 23,
  TEXT: 25,
  OID: 26,
  JSON: 114,
  XML: 142,
  CIDR: 650,
  FLOAT4: 700,
  FLOAT8: 701,
  MONEY: 790,
  INET: 869,
  BPCHAR: 1042,
  VARCHAR: 1043,
  DATE: 1082,
  TIME: 1083,
  TIMESTAMP: 1114,
  TIMESTAMPTZ: 1184,
  TIMETZ: 1266,
  BIT: 1560,
  VARBIT: 1562,
  NUMERIC: 1700,
  UUID: 2950,
  JSONB: 3802,
  // Arrays
  XML_ARRAY: 143,
  JSON_ARRAY: 199,
  CIDR_ARRAY: 651,
  MONEY_ARRAY: 791,
  BOOL_ARRAY: 1000,
  BYTEA_ARRAY: 1001,
  CHAR_ARRAY: 1002,
  INT2_ARRAY: 1005,
  INT4_ARRAY: 1007,
  TEXT_ARRAY: 1009,
  BPCHAR_ARRAY: 1014,
  VARCHAR_ARRAY: 1015,
  INT8_ARRAY: 1016,
  FLOAT4_ARRAY: 1021,
  FLOAT8_ARRAY: 1022,
  OID_ARRAY: 1028,
  INET_ARRAY: 1041,
  TIMESTAMP_ARRAY: 1115,
  DATE_ARRAY: 1182,
  TIME_ARRAY: 1183,
  TIMESTAMPTZ_ARRAY: 1185,
  NUMERIC_ARRAY: 1231,
  BIT_ARRAY: 1561,
  VARBIT_ARRAY: 1563,
  UUID_ARRAY: 2951,
  JSONB_ARRAY: 3807,
} as const;

/** Names of built-in types Prisma cannot read, for the error message. */
const UNSUPPORTED_NAMES: Readonly<Record<number, string>> = {
  18: 'char',
  22: 'int2vector',
  24: 'regproc',
  27: 'tid',
  28: 'xid',
  29: 'cid',
  30: 'oidvector',
  600: 'point',
  601: 'lseg',
  602: 'path',
  603: 'box',
  604: 'polygon',
  628: 'line',
  705: 'unknown',
  718: 'circle',
  774: 'macaddr8',
  829: 'macaddr',
  1186: 'interval',
  2205: 'regclass',
  2206: 'regtype',
  2249: 'record',
  2278: 'void',
  3614: 'tsvector',
  3615: 'tsquery',
  3904: 'int4range',
  3906: 'numrange',
  3908: 'tsrange',
  3910: 'tstzrange',
  3912: 'daterange',
  3926: 'int8range',
};

export class UnsupportedNativeDataType extends Error {
  readonly type: string;
  constructor(oid: number) {
    const type = UNSUPPORTED_NAMES[oid] ?? 'Unknown';
    super(`Unsupported column type ${type}`);
    this.type = type;
  }
}

/** The Prisma column type of a result column. */
export function columnType(oid: number): ColumnType {
  switch (oid) {
    case OID.INT2:
    case OID.INT4:
      return ColumnTypeEnum.Int32;
    case OID.INT8:
    case OID.OID:
      return ColumnTypeEnum.Int64;
    case OID.FLOAT4:
      return ColumnTypeEnum.Float;
    case OID.FLOAT8:
      return ColumnTypeEnum.Double;
    case OID.BOOL:
      return ColumnTypeEnum.Boolean;
    case OID.DATE:
      return ColumnTypeEnum.Date;
    case OID.TIME:
    case OID.TIMETZ:
      return ColumnTypeEnum.Time;
    case OID.TIMESTAMP:
    case OID.TIMESTAMPTZ:
      return ColumnTypeEnum.DateTime;
    case OID.NUMERIC:
    case OID.MONEY:
      return ColumnTypeEnum.Numeric;
    case OID.JSON:
    case OID.JSONB:
      return ColumnTypeEnum.Json;
    case OID.UUID:
      return ColumnTypeEnum.Uuid;
    case OID.BPCHAR:
    case OID.TEXT:
    case OID.VARCHAR:
    case OID.BIT:
    case OID.VARBIT:
    case OID.INET:
    case OID.CIDR:
    case OID.XML:
    case OID.NAME:
      return ColumnTypeEnum.Text;
    case OID.BYTEA:
      return ColumnTypeEnum.Bytes;
    case OID.INT2_ARRAY:
    case OID.INT4_ARRAY:
      return ColumnTypeEnum.Int32Array;
    case OID.FLOAT4_ARRAY:
      return ColumnTypeEnum.FloatArray;
    case OID.FLOAT8_ARRAY:
      return ColumnTypeEnum.DoubleArray;
    case OID.NUMERIC_ARRAY:
    case OID.MONEY_ARRAY:
      return ColumnTypeEnum.NumericArray;
    case OID.BOOL_ARRAY:
      return ColumnTypeEnum.BooleanArray;
    case OID.CHAR_ARRAY:
      return ColumnTypeEnum.CharacterArray;
    case OID.BPCHAR_ARRAY:
    case OID.TEXT_ARRAY:
    case OID.VARCHAR_ARRAY:
    case OID.VARBIT_ARRAY:
    case OID.BIT_ARRAY:
    case OID.INET_ARRAY:
    case OID.CIDR_ARRAY:
    case OID.XML_ARRAY:
      return ColumnTypeEnum.TextArray;
    case OID.DATE_ARRAY:
      return ColumnTypeEnum.DateArray;
    case OID.TIME_ARRAY:
      return ColumnTypeEnum.TimeArray;
    case OID.TIMESTAMP_ARRAY:
    case OID.TIMESTAMPTZ_ARRAY:
      return ColumnTypeEnum.DateTimeArray;
    case OID.JSON_ARRAY:
    case OID.JSONB_ARRAY:
      return ColumnTypeEnum.JsonArray;
    case OID.BYTEA_ARRAY:
      return ColumnTypeEnum.BytesArray;
    case OID.UUID_ARRAY:
      return ColumnTypeEnum.UuidArray;
    case OID.INT8_ARRAY:
    case OID.OID_ARRAY:
      return ColumnTypeEnum.Int64Array;
    default:
      if (oid >= FIRST_NORMAL_OBJECT_ID) return ColumnTypeEnum.Text;
      throw new UnsupportedNativeDataType(oid);
  }
}

// ── Reading results ─────────────────────────────────────────────────────────

type Parse = (text: string) => unknown;

const asText: Parse = (text) => text;
const asInteger: Parse = (text) => parseInt(text, 10);
const asFloat: Parse = (text) => parseFloat(text);
/** pg's parseBool. */
const asBoolean: Parse = (text) => ['TRUE', 't', 'true', 'y', 'yes', 'on', '1'].includes(text);
/** int8 stays text: it does not fit a JavaScript number. */
const asBigIntText: Parse = (text) => text;
const offset = /[+-]\d{2}(:\d{2})?$/;
/** adapter-pg's normalisations (it reads timestamptz as written in the session time zone). */
const asTimestamp: Parse = (text) => `${text.replace(' ', 'T')}+00:00`;
const asTimestamptz: Parse = (text) => text.replace(' ', 'T').replace(offset, '+00:00');
const asTimetz: Parse = (text) => text.replace(offset, '');
const asMoney: Parse = (text) => text.slice(1);

/** pg's parseByteA (postgres-bytea): hex output, or the older escape format. */
export const asBytes = (text: string): Buffer => {
  if (text.startsWith('\\x')) return Buffer.from(text.slice(2), 'hex');
  let output = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '\\') {
      output += text[i++];
    } else if (/^[0-7]{3}$/.test(text.slice(i + 1, i + 4))) {
      output += String.fromCharCode(parseInt(text.slice(i + 1, i + 4), 8));
      i += 4;
    } else {
      let backslashes = 1;
      while (i + backslashes < text.length && text[i + backslashes] === '\\') backslashes++;
      output += '\\'.repeat(Math.floor(backslashes / 2));
      i += Math.floor(backslashes / 2) * 2;
    }
  }
  return Buffer.from(output, 'binary');
};

const SCALAR_PARSERS: Readonly<Record<number, Parse>> = {
  [OID.BOOL]: asBoolean,
  [OID.INT2]: asInteger,
  [OID.INT4]: asInteger,
  [OID.OID]: asInteger,
  [OID.INT8]: asBigIntText,
  [OID.FLOAT4]: asFloat,
  [OID.FLOAT8]: asFloat,
  [OID.MONEY]: asMoney,
  [OID.TIMESTAMP]: asTimestamp,
  [OID.TIMESTAMPTZ]: asTimestamptz,
  [OID.TIMETZ]: asTimetz,
  [OID.BYTEA]: asBytes,
};

/** Arrays pg parses, with the parser of their elements; other arrays stay text. */
const ARRAY_ELEMENT_PARSERS: Readonly<Record<number, Parse>> = {
  [OID.BOOL_ARRAY]: asBoolean,
  [OID.BYTEA_ARRAY]: asBytes,
  [OID.INT2_ARRAY]: asInteger,
  [OID.INT4_ARRAY]: asInteger,
  [OID.OID_ARRAY]: asInteger,
  [OID.INT8_ARRAY]: (text) => text.trim(),
  [OID.FLOAT4_ARRAY]: asFloat,
  [OID.FLOAT8_ARRAY]: asFloat,
  [OID.NUMERIC_ARRAY]: asText,
  [OID.MONEY_ARRAY]: asMoney,
  [OID.BPCHAR_ARRAY]: asText,
  [OID.VARCHAR_ARRAY]: asText,
  [OID.TEXT_ARRAY]: asText,
  [OID.INET_ARRAY]: asText,
  [OID.CIDR_ARRAY]: asText,
  [OID.UUID_ARRAY]: asText,
  [OID.XML_ARRAY]: asText,
  [OID.BIT_ARRAY]: asText,
  [OID.VARBIT_ARRAY]: asText,
  [OID.JSON_ARRAY]: asText,
  [OID.JSONB_ARRAY]: asText,
  [OID.DATE_ARRAY]: asText,
  [OID.TIME_ARRAY]: asText,
  [OID.TIMESTAMP_ARRAY]: asTimestamp,
  [OID.TIMESTAMPTZ_ARRAY]: asTimestamptz,
};

/** The parser for a result column's text values (null stays null). */
export function valueParser(oid: number): Parse {
  const scalar = SCALAR_PARSERS[oid];
  if (scalar) return scalar;
  const element = ARRAY_ELEMENT_PARSERS[oid];
  if (element) return (text) => parseArray(text, element);
  return asText;
}

/**
 * A PostgreSQL array literal ("{1,NULL,"a b"}", nested, with an optional
 * "[1:2]=" bounds prefix) → nested arrays; `element` parses each value that
 * is not an unquoted NULL. Same results as postgres-array 3.
 */
export function parseArray(text: string, element: Parse = asText): unknown[] {
  const end = text.length - 1;
  if (text[end] !== '}') throw new Error('Invalid array text: must end with }');
  let position = text[0] === '[' ? text.indexOf('=') + 1 : 0;
  if (text[position++] !== '{') throw new Error('Invalid array text: must start with {');

  const root: unknown[] = [];
  const stack: unknown[][] = [];
  let current = root;
  let expectValue = true;
  for (; position < end; position++) {
    const char = text[position];
    if (char === '"') {
      let value = '';
      position++;
      while (text[position] !== '"') {
        if (position >= end) throw new Error('Invalid array text: unterminated quote');
        if (text[position] === '\\') position++;
        value += text[position++];
      }
      current.push(element(value));
      expectValue = false;
    } else if (char === '{') {
      const nested: unknown[] = [];
      current.push(nested);
      stack.push(current);
      current = nested;
      expectValue = true;
    } else if (char === ',') {
      expectValue = true;
    } else if (char === '}') {
      const parent = stack.pop();
      if (!parent) throw new Error("Invalid array text: too many '}'");
      current = parent;
      expectValue = false;
    } else if (expectValue) {
      const start = position;
      while (position < end && text[position] !== ',' && text[position] !== '}') position++;
      const value = text.slice(start, position--);
      current.push(value === 'NULL' ? null : element(value));
      expectValue = false;
    } else {
      throw new Error('Invalid array text: expected a delimiter');
    }
  }
  return root;
}

// ── Writing arguments ───────────────────────────────────────────────────────

/** A query argument as it goes to the driver: text, bytes or NULL. */
export type DriverValue = string | Buffer | null;

/** adapter-pg's mapArg followed by pg's prepareValue. */
export function serializeArg(arg: unknown, argType: ArgType | undefined): DriverValue {
  return prepareValue(argType ? mapArg(arg, argType) : arg);
}

function mapArg(arg: unknown, argType: ArgType): unknown {
  if (arg === null) return null;
  if (Array.isArray(arg) && argType.arity === 'list') {
    return arg.map((value) => mapArg(value, argType));
  }
  let value = arg;
  if (typeof value === 'string' && argType.scalarType === 'datetime') value = new Date(value);
  if (value instanceof Date) {
    switch (argType.dbType) {
      case 'TIME':
      case 'TIMETZ':
        return formatTime(value);
      case 'DATE':
        return formatDate(value);
      default:
        return formatDateTime(value);
    }
  }
  if (typeof value === 'string' && argType.scalarType === 'bytes') {
    return Buffer.from(value, 'base64');
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const millis = (date: Date) => {
  const ms = date.getUTCMilliseconds();
  return ms ? `.${pad(ms, 3)}` : '';
};

function formatDate(date: Date): string {
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function formatTime(date: Date): string {
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}${millis(date)}`;
}

function formatDateTime(date: Date): string {
  return `${formatDate(date)} ${formatTime(date)}`;
}

function prepareValue(value: unknown): DriverValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    if (Buffer.isBuffer(value)) return value;
    if (ArrayBuffer.isView(value)) {
      return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof Date) return localDateString(value);
    if (Array.isArray(value)) return arrayLiteral(value);
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  // A function or symbol: never a database value (pg would have sent its source text).
  throw new TypeError(`A ${typeof value} cannot be sent to the database`);
}

/** pg's arrayString: a JS array → a PostgreSQL array literal. */
function arrayLiteral(values: readonly unknown[]): string {
  const items = values.map((item) => {
    if (item === null || item === undefined) return 'NULL';
    if (Array.isArray(item)) return arrayLiteral(item);
    if (ArrayBuffer.isView(item)) {
      const bytes = Buffer.from(item.buffer, item.byteOffset, item.byteLength);
      return `\\\\x${bytes.toString('hex')}`;
    }
    const text = prepareValue(item) as string;
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  });
  return `{${items.join(',')}}`;
}

/** pg's dateToString (local time with offset), used only for a Date nested in a non-list value. */
function localDateString(date: Date): string {
  let year = date.getFullYear();
  const bc = year < 1;
  if (bc) year = Math.abs(year) + 1;
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(offsetMinutes);
  return (
    `${pad(year, 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}${bc ? ' BC' : ''}`
  );
}
