#!/usr/bin/env node
// Copies public/ and .next/static/ into .next/standalone. `next build` leaves
// them out of the standalone bundle, and without them server.js serves pages
// with no styles, scripts or images. Run by `npm run start:prod`, which then
// starts .next/standalone/server.js (the Dockerfile copies them itself).
import { cpSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const standalone = join(root, '.next', 'standalone');

if (!existsSync(join(standalone, 'server.js'))) {
  console.error('\n✖ .next/standalone/server.js not found. Run `npm run build` first.\n');
  process.exit(1);
}

for (const [from, to] of [
  [join(root, 'public'), join(standalone, 'public')],
  [join(root, '.next', 'static'), join(standalone, '.next', 'static')],
]) {
  // Replace rather than merge, so files from an earlier build do not linger.
  rmSync(to, { recursive: true, force: true });
  if (existsSync(from)) cpSync(from, to, { recursive: true });
}
