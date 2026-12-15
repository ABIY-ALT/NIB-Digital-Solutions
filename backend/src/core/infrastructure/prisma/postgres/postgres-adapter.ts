import {
  DriverAdapterError,
  type IsolationLevel,
  type SqlDriverAdapter,
  type SqlDriverAdapterFactory,
  type SqlQuery,
  type SqlQueryable,
  type SqlResultSet,
  type Transaction,
  type TransactionOptions,
} from '@prisma/driver-adapter-utils';
import postgres from 'postgres';
import { parseConnectionString, type DatabaseConnection } from './connection-string.js';
import {
  columnType,
  serializeArg,
  UnsupportedNativeDataType,
  valueParser,
  type DriverValue,
} from './conversion.js';
import { convertDriverError } from './errors.js';
import { ConnectionPool, PoolEndedError, type PooledClient } from './pool.js';

/**
 * Prisma driver adapter for PostgreSQL on postgres.js (porsager/postgres, no
 * dependencies). It does what @prisma/adapter-pg did on the pg driver, with
 * the same values in and out (conversion.ts) and the same error kinds
 * (errors.ts).
 *
 *   new PrismaClient({ adapter: new PrismaPostgres({ url, max: 10 }) })
 */
const ADAPTER_NAME = '@appcore/prisma-adapter-postgres';

export interface PrismaPostgresOptions {
  /** postgresql:// URL (DATABASE_URL). */
  url: string;
  /** Most connections open at once. Default 10. */
  max?: number;
}

type Sql = postgres.Sql;

/**
 * postgres.js serializes each parameter by the type the server infers for
 * it. The adapter already writes every value as text, as the pg driver did,
 * so the built-in serializers are replaced by ones that pass the text on.
 * bytea keeps the hex form for byte values. Parsers are unused: results are
 * read raw (conversion.ts parses them).
 */
const passText = (value: unknown) => value as string;
const DRIVER_TYPES = {
  text: {
    to: 25,
    from: [0, 16, 20, 21, 23, 25, 26, 114, 700, 701, 1082, 1114, 1184, 3802],
    serialize: passText,
    parse: passText,
  },
  bytea: {
    to: 17,
    from: [17],
    serialize: (value: unknown) => (Buffer.isBuffer(value) ? `\\x${value.toString('hex')}` : value),
    parse: passText,
  },
} satisfies Record<string, postgres.PostgresType>;

/**
 * Options postgres.js reads (else from PG* environment variables) but does
 * not declare: the usual SSLRequest before TLS, and its default pipeline depth.
 */
const UNTYPED_DEFAULTS = { sslnegotiation: null, max_pipeline: 100 };

const ISOLATION_LEVELS: ReadonlySet<IsolationLevel> = new Set([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);

const END_OF_TRANSACTION = /^\s*(COMMIT|ROLLBACK)\s*;?\s*$/i;

/** Runs a statement's work on a connection (failures to get one are DriverAdapterErrors). */
type Runner = <T>(work: (sql: Sql) => Promise<T>) => Promise<T>;

abstract class PostgresQueryable implements SqlQueryable {
  readonly provider = 'postgres' as const;
  readonly adapterName = ADAPTER_NAME;

  protected abstract readonly run: Runner;

  async queryRaw(query: SqlQuery): Promise<SqlResultSet> {
    const result = await this.perform(query);
    const columns = result.columns ?? [];
    let columnTypes: SqlResultSet['columnTypes'];
    try {
      columnTypes = columns.map((column) => columnType(column.type));
    } catch (error) {
      if (error instanceof UnsupportedNativeDataType) {
        throw new DriverAdapterError({ kind: 'UnsupportedNativeDataType', type: error.type });
      }
      throw error;
    }
    const parsers = columns.map((column) => valueParser(column.type));
    // raw(): each row is an array of the bytes the server sent per column (null for NULL).
    const rawRows = result as unknown as Iterable<(Buffer | null)[]>;
    const rows = Array.from(rawRows, (row) =>
      row.map((cell, i) => (cell === null ? null : parsers[i]!(cell.toString('utf8')))),
    );
    return { columnNames: columns.map((column) => column.name), columnTypes, rows };
  }

  async executeRaw(query: SqlQuery): Promise<number> {
    return (await this.perform(query)).count ?? 0;
  }

  private async perform(query: SqlQuery) {
    refuseNul(query.sql);
    const values: DriverValue[] = query.args.map((arg, i) => serializeArg(arg, query.argTypes[i]));
    return this.run((sql) =>
      driverCall(() => sql.unsafe(query.sql, values as postgres.ParameterOrJSON<never>[]).raw()),
    );
  }
}

/**
 * The wire protocol ends the SQL text with a NUL byte (Parse and Query
 * messages), so a NUL inside it would cut the statement short and start
 * another message. Values are not affected: they travel length-prefixed, and
 * PostgreSQL refuses a NUL in text itself (22021). Refused here with the same
 * error, before anything is sent (VA-013, as for the startup parameters in
 * connection-string.ts).
 */
function refuseNul(sql: string): void {
  if (!sql.includes('\0')) return;
  throw new DriverAdapterError({
    kind: 'postgres',
    code: '22021',
    severity: 'ERROR',
    message: 'The SQL text contains a NUL character',
    detail: undefined,
    column: undefined,
    hint: undefined,
  });
}

/** Runs one postgres.js call, turning its failures into Prisma's error kinds. */
async function driverCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new DriverAdapterError(convertDriverError(error));
  }
}

/**
 * A transaction on one connection, lent by the pool until commit() or
 * rollback(). Prisma sends BEGIN through startTransaction, and COMMIT /
 * ROLLBACK as statements before calling commit() / rollback().
 *
 * The connection never goes back to the pool inside a transaction: when no
 * COMMIT or ROLLBACK has completed (Prisma gave up waiting for the start, or
 * the statement failed), the transaction is rolled back here first, and a
 * connection that cannot be rolled back is closed. Once the connection has
 * dropped, every further statement fails with ConnectionClosed instead of
 * running on a new session, where COMMIT would "succeed" with nothing to commit.
 */
class PostgresTransaction extends PostgresQueryable implements Transaction {
  readonly options: TransactionOptions = { usePhantomQuery: false };
  /** A COMMIT or ROLLBACK statement has completed: the server is out of the transaction. */
  private ended = false;
  private released = false;

  protected readonly run: Runner = (work) => {
    if (this.released) {
      return Promise.reject(
        new DriverAdapterError({
          kind: 'TransactionAlreadyClosed',
          cause: 'The transaction has already been committed or rolled back.',
        }),
      );
    }
    if (this.client.lost) {
      return Promise.reject(new DriverAdapterError({ kind: 'ConnectionClosed' }));
    }
    return work(this.client.sql);
  };

  constructor(
    private readonly pool: ConnectionPool<Sql>,
    private readonly client: PooledClient<Sql>,
  ) {
    super();
  }

  override async executeRaw(query: SqlQuery): Promise<number> {
    const count = await super.executeRaw(query);
    if (END_OF_TRANSACTION.test(query.sql)) this.ended = true;
    return count;
  }

  commit(): Promise<void> {
    return this.finish();
  }

  rollback(): Promise<void> {
    return this.finish();
  }

  /** Hands the connection back, out of any transaction (closing it otherwise). */
  async finish(broken = false): Promise<void> {
    if (this.released) return;
    this.released = true;
    let unusable = broken || this.client.lost;
    if (!unusable && !this.ended) {
      try {
        // A notice (ignored) if the transaction had already ended on the server.
        await this.client.sql.unsafe('ROLLBACK');
      } catch {
        unusable = true;
      }
    }
    this.pool.release(this.client, unusable || this.client.lost);
  }

  async createSavepoint(name: string): Promise<void> {
    await this.executeRaw({ sql: `SAVEPOINT ${name}`, args: [], argTypes: [] });
  }

  async rollbackToSavepoint(name: string): Promise<void> {
    await this.executeRaw({ sql: `ROLLBACK TO SAVEPOINT ${name}`, args: [], argTypes: [] });
  }

  async releaseSavepoint(name: string): Promise<void> {
    await this.executeRaw({ sql: `RELEASE SAVEPOINT ${name}`, args: [], argTypes: [] });
  }
}

class PostgresAdapter extends PostgresQueryable implements SqlDriverAdapter {
  /** Each statement on a free connection of its own. */
  protected readonly run: Runner = async (work) =>
    this.pool.use(work).catch((error: unknown) => {
      if (error instanceof PoolEndedError) {
        throw new DriverAdapterError(convertDriverError(error));
      }
      throw error;
    });

  constructor(private readonly pool: ConnectionPool<Sql>) {
    super();
  }

  async startTransaction(isolationLevel?: IsolationLevel): Promise<Transaction> {
    if (isolationLevel && !ISOLATION_LEVELS.has(isolationLevel)) {
      throw new DriverAdapterError({ kind: 'InvalidIsolationLevel', level: isolationLevel });
    }
    const client = await driverCall(() => this.pool.acquire());
    const transaction = new PostgresTransaction(this.pool, client);
    try {
      await transaction.executeRaw({ sql: 'BEGIN', args: [], argTypes: [] });
      if (isolationLevel) {
        await transaction.executeRaw({
          sql: `SET TRANSACTION ISOLATION LEVEL ${isolationLevel}`,
          args: [],
          argTypes: [],
        });
      }
      return transaction;
    } catch (error) {
      // As pg's release(error): a connection that failed to start a transaction is closed.
      await transaction.finish(true);
      throw error;
    }
  }

  /** Statement by statement (as @prisma/adapter-pg), all on one connection. */
  async executeScript(script: string): Promise<void> {
    refuseNul(script);
    const statements = script
      .split(';')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    await this.run(async (sql) => {
      for (const statement of statements) {
        await driverCall(() => sql.unsafe(statement));
      }
    });
  }

  getConnectionInfo() {
    return { supportsRelationJoins: true };
  }

  async dispose(): Promise<void> {
    await this.pool.end();
  }
}

export class PrismaPostgres implements SqlDriverAdapterFactory {
  readonly provider = 'postgres' as const;
  readonly adapterName = ADAPTER_NAME;
  private readonly connection: DatabaseConnection;

  /** Throws ConnectionStringError for an unusable URL, before any connection is made. */
  constructor(private readonly options: PrismaPostgresOptions) {
    this.connection = parseConnectionString(options.url);
  }

  connect(): Promise<SqlDriverAdapter> {
    const c = this.connection;
    const options: postgres.Options<typeof DRIVER_TYPES> = {
      // One-element lists: postgres.js splits a host string at ":" (port),
      // which would cut an IPv6 address; lists are taken as they are.
      host: [c.host] as unknown as string,
      port: [c.port] as unknown as number,
      database: c.database,
      user: c.user,
      pass: c.password,
      ssl: c.ssl,
      // One connection per client: the pool (pool.ts) does the pooling.
      max: 1,
      // The pool closes idle connections. postgres.js's own timers would also
      // fire between the statements of a transaction and end it.
      idle_timeout: 0,
      max_lifetime: 0,
      // Unnamed statements, as pg ran them: nothing cached per connection, and
      // safe behind a transaction-pooling proxy.
      prepare: false,
      // Array types need no lookup: arrays are written as literals (conversion.ts).
      fetch_types: false,
      connect_timeout: c.connectTimeoutSeconds ?? 30,
      // Set here so that no PG* environment variable changes them. debug would
      // put statements and their values on errors (and so in logs).
      debug: false,
      ...UNTYPED_DEFAULTS,
      keep_alive: 60,
      // Not set unless the URL sets them; never the URL's other parameters.
      connection: { application_name: c.applicationName, options: c.options },
      types: DRIVER_TYPES,
      // pg ignored server notices; postgres.js would print them.
      onnotice: () => undefined,
    };
    const pool = new ConnectionPool<Sql>({
      size: this.options.max ?? 10,
      idleTimeoutSeconds: 10,
      open: (onclose) => postgres({ ...options, onclose }),
      close: (sql) => sql.end({ timeout: 5 }),
    });
    return Promise.resolve(new PostgresAdapter(pool));
  }
}
