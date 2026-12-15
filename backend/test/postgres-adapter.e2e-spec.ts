import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { PrismaPostgres } from '#core/infrastructure/prisma/postgres/postgres-adapter.js';
import { Prisma, PrismaClient } from '#generated/prisma/client.js';

/**
 * The postgres.js driver adapter against the real database in DATABASE_URL:
 * values sent as parameters come back unchanged, database errors become the
 * usual Prisma errors, and transactions never leave a connection in a
 * transaction.
 */
const url = process.env.DATABASE_URL ?? '';
const prisma = new PrismaClient({ adapter: new PrismaPostgres({ url }) });
const PREFIX = `adapter-e2e:${randomUUID()}:`;

afterAll(async () => {
  await prisma.kvEntry.deleteMany({ where: { key: { startsWith: PREFIX } } });
  await prisma.$disconnect();
});

/** SAVEPOINT is refused (25P01) only outside a transaction block. */
async function expectOutsideTransaction(client: PrismaClient): Promise<void> {
  await expect(client.$executeRawUnsafe('SAVEPOINT probe')).rejects.toThrow(
    /25P01|transaction block/,
  );
}

describe('PrismaPostgres adapter (real database)', () => {
  it('sends parameters the server reads as intended, and reads the values back', async () => {
    const bytes = Buffer.from([0, 1, 127, 255]);
    const [row] = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT ${false}::boolean        AS f,
             ${true}::boolean         AS t,
             ${42}::int4              AS i,
             ${12345678901234567n}::int8 AS big,
             ${1.25}::float8          AS d,
             ${new Prisma.Decimal('1234.5678')}::numeric AS n,
             ${'{"a":[1,"x"],"b":null}'}::jsonb AS j,
             ${['plain', 'with "quotes"', 'back\\slash', 'comma,brace}']}::text[] AS arr,
             ${bytes}::bytea          AS b,
             ${'ünïcödé ✓'}::text     AS u`;
    expect(row).toMatchObject({
      f: false,
      t: true,
      i: 42,
      big: 12345678901234567n,
      d: 1.25,
      j: { a: [1, 'x'], b: null },
      arr: ['plain', 'with "quotes"', 'back\\slash', 'comma,brace}'],
      u: 'ünïcödé ✓',
    });
    expect(String(row!['n'])).toBe('1234.5678');
    expect(Buffer.from(row!['b'] as Uint8Array)).toEqual(bytes);
  });

  it('round-trips dates through a timestamptz column', async () => {
    const key = `${PREFIX}date`;
    const expiresAt = new Date('2026-03-09T22:30:05.123Z');
    await prisma.kvEntry.create({ data: { key, value: 'v', expiresAt } });
    const found = await prisma.kvEntry.findUniqueOrThrow({ where: { key } });
    expect(found.expiresAt?.toISOString()).toBe(expiresAt.toISOString());
    const [raw] = await prisma.$queryRaw<{ t: Date }[]>`SELECT ${expiresAt}::timestamptz AS t`;
    expect(raw!.t.toISOString()).toBe(expiresAt.toISOString());
  });

  it('turns a duplicate key into P2002 and a raw-query failure into P2010', async () => {
    const key = `${PREFIX}unique`;
    await prisma.kvEntry.create({ data: { key, value: 'first' } });
    await expect(prisma.kvEntry.create({ data: { key, value: 'again' } })).rejects.toMatchObject({
      code: 'P2002',
    });
    await expect(
      prisma.$executeRaw`INSERT INTO kv_entries (key, value) VALUES (${key}, 'raw')`,
    ).rejects.toMatchObject({ code: 'P2010' });
  });

  it('rolls a failed transaction back and commits a successful one', async () => {
    const failed = `${PREFIX}rolled-back`;
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.kvEntry.create({ data: { key: failed, value: 'x' } });
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await prisma.kvEntry.findUnique({ where: { key: failed } })).toBeNull();

    const kept = `${PREFIX}committed`;
    const level = await prisma.$transaction(
      async (tx) => {
        await tx.kvEntry.create({ data: { key: kept, value: 'x' } });
        const [row] = await tx.$queryRaw<{ level: string }[]>`
          SELECT current_setting('transaction_isolation') AS level`;
        return row!.level;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    expect(level).toBe('serializable');
    expect(await prisma.kvEntry.findUnique({ where: { key: kept } })).not.toBeNull();
  });

  it('starts a transaction on a pool that has not opened a connection yet', async () => {
    const fresh = new PrismaClient({ adapter: new PrismaPostgres({ url, max: 1 }) });
    try {
      const started = Date.now();
      await fresh.$transaction(async (tx) => tx.$queryRaw`SELECT 1`, { maxWait: 5_000 });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await fresh.$disconnect();
    }
  });

  it('never hands a connection back while it is still inside a transaction', async () => {
    // One connection: whatever ran last on it, the next statement runs on it too.
    const single = new PrismaClient({ adapter: new PrismaPostgres({ url, max: 1 }) });
    try {
      await expect(
        single.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT 1/0`;
        }),
      ).rejects.toThrow();
      await expectOutsideTransaction(single);

      // Prisma gives up waiting for the start, and rolls back the late transaction.
      const holding = single.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_sleep(0.5)`;
      });
      await expect(
        single.$transaction(async (tx) => tx.$queryRaw`SELECT 1`, { maxWait: 100 }),
      ).rejects.toMatchObject({ code: 'P2028' });
      await holding;
      await expectOutsideTransaction(single);
    } finally {
      await single.$disconnect();
    }
  });

  it('fails the rest of a transaction whose connection dropped, instead of reconnecting', async () => {
    const client = new PrismaClient({ adapter: new PrismaPostgres({ url, max: 2 }) });
    const key = `${PREFIX}dropped`;
    try {
      const outcome = client.$transaction(async (tx) => {
        await tx.kvEntry.create({ data: { key, value: 'x' } });
        const [own] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await prisma.$queryRaw`SELECT pg_terminate_backend(${own!.pid}::int4)`;
        await sleep(300);
        await tx.kvEntry.count();
      });
      // P1017: "Server has closed the connection."
      await expect(outcome).rejects.toMatchObject({ code: 'P1017' });
      expect(await prisma.kvEntry.findUnique({ where: { key } })).toBeNull();

      // The pool replaces the connection and carries on.
      const [row] = await client.$queryRaw<{ n: number }[]>`SELECT 2::int4 AS n`;
      expect(row!.n).toBe(2);
      await client.$transaction(async (tx) => {
        await tx.kvEntry.create({ data: { key, value: 'y' } });
      });
      expect((await prisma.kvEntry.findUnique({ where: { key } }))?.value).toBe('y');
    } finally {
      await client.$disconnect();
    }
  });

  it('serves concurrent queries from a small pool', async () => {
    const small = new PrismaClient({ adapter: new PrismaPostgres({ url, max: 2 }) });
    try {
      const results = await Promise.all(
        Array.from(
          { length: 20 },
          (_, i) => small.$queryRaw<{ n: number }[]>`SELECT ${i}::int4 AS n`,
        ),
      );
      expect(results.map(([row]) => row!.n)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    } finally {
      await small.$disconnect();
    }
  });

  it('sends only the startup parameters the URL asks for', async () => {
    const named = new URL(url);
    named.searchParams.set('application_name', 'appcore-adapter-e2e');
    const client = new PrismaClient({ adapter: new PrismaPostgres({ url: named.toString() }) });
    try {
      const [row] = await client.$queryRaw<{ name: string }[]>`
        SELECT current_setting('application_name') AS name`;
      expect(row!.name).toBe('appcore-adapter-e2e');
    } finally {
      await client.$disconnect();
    }
  });

  it('reports a column type Prisma cannot read instead of guessing', async () => {
    await expect(prisma.$queryRaw`SELECT interval '1 day' AS i`).rejects.toThrow(/interval/i);
  });

  it('never lets a NUL character through (VA-013)', async () => {
    const key = `${PREFIX}nul`;
    // In a value: sent length-prefixed, refused by PostgreSQL itself.
    await expect(
      prisma.kvEntry.create({ data: { key, value: 'before\u0000after' } }),
    ).rejects.toThrow(/0x00|22021/);
    // In the SQL text, where the protocol would end the statement: refused
    // by the adapter before anything is sent.
    await expect(prisma.$executeRawUnsafe(`SELECT 1\u0000; DROP TABLE kv_entries`)).rejects.toThrow(
      /22021|NUL/,
    );
    expect(await prisma.kvEntry.count({ where: { key } })).toBe(0);
    // Nothing was cut short: the table and the connection are fine.
    await expect(prisma.$queryRaw`SELECT count(*)::int AS n FROM kv_entries`).resolves.toHaveLength(
      1,
    );
  });
});
