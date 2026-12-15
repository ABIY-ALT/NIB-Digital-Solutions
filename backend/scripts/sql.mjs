// Dev helper: run SQL against DATABASE_URL and print rows.  node scripts/sql.mjs "select 1"
import 'dotenv/config';
import postgres from 'postgres';

// Address and credentials from the URL; its other parameters (Prisma's ?schema=)
// are not sent to the server. TLS as the application reads sslmode: certificates
// are verified unless sslmode is disable (no TLS) or no-verify.
const url = new URL(process.env.DATABASE_URL);
const sslmode = url.searchParams.get('sslmode');
const sql = postgres({
  host: [url.hostname.replace(/^\[(.*)\]$/, '$1') || 'localhost'],
  port: [Number(url.port) || 5432],
  user: decodeURIComponent(url.username) || undefined,
  pass: decodeURIComponent(url.password) || undefined,
  database: decodeURIComponent(url.pathname.slice(1)) || undefined,
  ssl:
    !sslmode || sslmode === 'disable'
      ? false
      : sslmode === 'no-verify'
        ? { rejectUnauthorized: false }
        : {},
  max: 1,
  prepare: false,
  onnotice: () => undefined,
});

for (const statement of process.argv.slice(2)) {
  try {
    const rows = await sql.unsafe(statement);
    const out = rows.length || rows.columns?.length ? [...rows] : rows.count;
    console.log(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  } catch (error) {
    console.log(`ERROR: ${error.message}`);
  }
}
await sql.end({ timeout: 5 });
