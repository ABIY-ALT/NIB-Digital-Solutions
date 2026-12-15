import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionPool, PoolEndedError } from './pool.js';

/** A stand-in for a one-connection postgres.js client. */
interface FakeClient {
  id: number;
  closed: boolean;
  /** What postgres.js does when the connection closes. */
  drop: () => void;
}

function pool(size = 2, idleTimeoutSeconds = 10) {
  let next = 1;
  const opened: FakeClient[] = [];
  const instance = new ConnectionPool<FakeClient>({
    size,
    idleTimeoutSeconds,
    open: (onclose) => {
      const client: FakeClient = { id: next++, closed: false, drop: onclose };
      opened.push(client);
      return client;
    },
    close: (client) => {
      client.closed = true;
      return Promise.resolve();
    },
  });
  return { pool: instance, opened };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe('ConnectionPool', () => {
  it('opens connections only when needed, up to its size, and reuses the last one handed back', async () => {
    const { pool: p, opened } = pool(2);
    expect(opened).toHaveLength(0);
    const a = await p.acquire();
    const b = await p.acquire();
    expect([a.sql.id, b.sql.id]).toEqual([1, 2]);
    p.release(a);
    p.release(b);
    expect((await p.acquire()).sql.id).toBe(2);
    expect(opened).toHaveLength(2);
  });

  it('makes callers wait when every connection is lent out, serving them in order', async () => {
    const { pool: p } = pool(1);
    const held = await p.acquire();
    const order: string[] = [];
    const first = p.acquire().then((c) => (order.push('first'), c));
    const second = p.acquire().then((c) => (order.push('second'), c));
    await settle();
    expect(order).toEqual([]);

    p.release(held);
    const one = await first;
    await settle();
    expect(order).toEqual(['first']);
    p.release(one);
    await second;
    expect(order).toEqual(['first', 'second']);
  });

  it('never lends out a connection that has closed', async () => {
    const { pool: p, opened } = pool(1);
    const a = await p.acquire();
    a.sql.drop();
    expect(a.lost).toBe(true);
    p.release(a);
    expect(opened[0]!.closed).toBe(true);
    const b = await p.acquire();
    expect(b.sql.id).toBe(2);
    expect(b.lost).toBe(false);
  });

  it('notices a connection that closed while idle', async () => {
    const { pool: p, opened } = pool(1);
    p.release(await p.acquire());
    opened[0]!.drop();
    expect((await p.acquire()).sql.id).toBe(2);
    expect(opened[0]!.closed).toBe(true);
  });

  it('closes a connection handed back as broken, and opens another for whoever waits', async () => {
    const { pool: p, opened } = pool(1);
    const a = await p.acquire();
    const waiting = p.acquire();
    p.release(a, true);
    expect(opened[0]!.closed).toBe(true);
    expect((await waiting).sql.id).toBe(2);
  });

  it('closes connections left idle for the idle timeout', async () => {
    vi.useFakeTimers();
    const { pool: p, opened } = pool(2, 10);
    const a = await p.acquire();
    const b = await p.acquire();
    p.release(a);
    vi.advanceTimersByTime(5_000);
    p.release(b);
    vi.advanceTimersByTime(5_000);
    expect(opened.map((c) => c.closed)).toEqual([true, false]);
    expect(p.size).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(opened.map((c) => c.closed)).toEqual([true, true]);
    expect(p.size).toBe(0);
  });

  it('does not time out a connection while it is lent out', async () => {
    vi.useFakeTimers();
    const { pool: p, opened } = pool(1, 10);
    const a = await p.acquire();
    p.release(a);
    const again = await p.acquire();
    vi.advanceTimersByTime(60_000);
    expect(opened[0]!.closed).toBe(false);
    expect(again.sql.id).toBe(1);
  });

  it('hands the connection back whatever the work does', async () => {
    const { pool: p } = pool(1);
    await expect(p.use(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(p.use((client) => Promise.resolve(client.id))).resolves.toBe(1);
  });

  it('refuses work once ended, failing those still waiting, and closes every connection', async () => {
    const { pool: p, opened } = pool(2);
    const lent = await p.acquire();
    p.release(await p.acquire());
    await p.acquire();
    const waiting = p.acquire();

    await p.end();
    await expect(waiting).rejects.toBeInstanceOf(PoolEndedError);
    await expect(p.acquire()).rejects.toMatchObject({ code: 'CONNECTION_ENDED' });
    expect(opened.every((c) => c.closed)).toBe(true);
    p.release(lent);
    expect(p.size).toBe(0);
  });

  it('rejects a size it cannot work with', () => {
    expect(() => pool(0)).toThrow(RangeError);
    expect(() => pool(1.5)).toThrow(RangeError);
  });
});
