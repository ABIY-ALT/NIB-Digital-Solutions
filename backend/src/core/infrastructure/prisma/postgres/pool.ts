/**
 * A pool of database connections, each its own postgres.js client limited to
 * one connection, lent out whole: one statement, or one transaction, at a
 * time (as a pg.Pool lends its clients).
 *
 * The adapter does not use postgres.js's own pool for transactions because,
 * in postgres.js 3.4:
 *  - sql.reserve() never resolves when it has to open the connection itself
 *    and fetch_types is off, and that connection is lost to the pool;
 *  - a reserved (or sql.begin) handle whose connection has dropped crashes
 *    the process on its next statement (it writes to a null socket from a
 *    setImmediate callback).
 * With one client per connection, a client's onclose names the connection
 * that closed, so a transaction learns at once that it has lost its
 * connection, and statements only ever go through postgres.js's ordinary
 * routing (which reconnects instead of writing to a closed socket).
 */
export interface PooledClient<S> {
  readonly sql: S;
  /** True once the connection has closed (set synchronously, by onclose). */
  readonly lost: boolean;
}

export interface ConnectionPoolOptions<S> {
  /** Most connections open at once. */
  size: number;
  /** Seconds an unused connection stays open. */
  idleTimeoutSeconds: number;
  /** A client with at most one connection, which calls onclose when that connection closes. */
  open: (onclose: () => void) => S;
  /** Ends a client, letting a statement in flight finish first. */
  close: (sql: S) => Promise<void>;
}

/** The pool has been closed (postgres.js's code for it, so errors.ts maps it). */
export class PoolEndedError extends Error {
  readonly code = 'CONNECTION_ENDED';
  constructor() {
    super('The database connection pool has been closed');
    this.name = 'PoolEndedError';
  }
}

class Client<S> implements PooledClient<S> {
  lost = false;
  readonly sql: S;

  constructor(open: (onclose: () => void) => S) {
    this.sql = open(() => {
      this.lost = true;
    });
  }
}

interface Waiter<S> {
  resolve: (client: Client<S>) => void;
  reject: (error: Error) => void;
}

export class ConnectionPool<S> {
  /** Every client that exists, lent out or idle. */
  private readonly live = new Set<Client<S>>();
  /** Idle clients, most recently used last (reused first, so the rest can time out). */
  private readonly idle: { client: Client<S>; timer: NodeJS.Timeout }[] = [];
  private readonly waiting: Waiter<S>[] = [];
  private ending: Promise<void> | undefined;

  constructor(private readonly options: ConnectionPoolOptions<S>) {
    if (!Number.isInteger(options.size) || options.size < 1) {
      throw new RangeError('The connection pool size must be a whole number of at least 1');
    }
  }

  /** Waits for a free connection (in order of asking); hand it back with release(). */
  acquire(): Promise<PooledClient<S>> {
    if (this.ending) return Promise.reject(new PoolEndedError());
    const client = this.waiting.length === 0 ? this.next() : undefined;
    if (client) return Promise.resolve(client);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  /**
   * Hands a connection back. `broken`: its state is unknown (a transaction
   * could not be ended), so it is closed instead of being lent out again.
   */
  release(pooled: PooledClient<S>, broken = false): void {
    const client = pooled as Client<S>;
    if (!this.live.has(client)) return;
    if (broken || client.lost || this.ending) {
      this.retire(client);
    } else {
      const timer = setTimeout(() => this.expire(client), this.options.idleTimeoutSeconds * 1000);
      timer.unref();
      this.idle.push({ client, timer });
    }
    this.dispatch();
  }

  /** Runs work on a free connection, then hands it back. */
  async use<T>(work: (sql: S) => Promise<T>): Promise<T> {
    const client = await this.acquire();
    try {
      return await work(client.sql);
    } finally {
      this.release(client);
    }
  }

  /** Refuses new work and closes every connection (work in flight may finish). */
  end(): Promise<void> {
    this.ending ??= (async () => {
      for (const waiter of this.waiting.splice(0)) waiter.reject(new PoolEndedError());
      for (const { timer } of this.idle.splice(0)) clearTimeout(timer);
      const clients = [...this.live];
      this.live.clear();
      await Promise.all(clients.map((client) => this.options.close(client.sql)));
    })();
    return this.ending;
  }

  /** Connections open or lent out (for tests and diagnostics). */
  get size(): number {
    return this.live.size;
  }

  private next(): Client<S> | undefined {
    while (this.idle.length > 0) {
      const { client, timer } = this.idle.pop()!;
      clearTimeout(timer);
      if (!client.lost) return client;
      this.retire(client);
    }
    if (this.live.size >= this.options.size) return undefined;
    const client = new Client(this.options.open);
    this.live.add(client);
    return client;
  }

  private dispatch(): void {
    while (this.waiting.length > 0 && !this.ending) {
      const client = this.next();
      if (!client) return;
      this.waiting.shift()!.resolve(client);
    }
  }

  private expire(client: Client<S>): void {
    const index = this.idle.findIndex((entry) => entry.client === client);
    if (index === -1) return;
    this.idle.splice(index, 1);
    this.retire(client);
  }

  private retire(client: Client<S>): void {
    if (!this.live.delete(client)) return;
    this.options.close(client.sql).catch(() => undefined);
  }
}
