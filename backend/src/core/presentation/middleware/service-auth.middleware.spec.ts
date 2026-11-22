import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { RequestContextData } from '#core/application/ports/request-context.port.js';
import type { AppConfig } from '#config/app-config.js';
import { RequestContext } from '#core/infrastructure/context/request-context.js';
import { SignatureHeaders, signRequest } from '#core/infrastructure/crypto/request-signature.js';
import { MemoryKeyValueStore } from '#core/infrastructure/kv/memory-key-value.store.js';
import { ServiceAuthMiddleware } from './service-auth.middleware.js';

const SECRET = 's'.repeat(40);
const config = {
  serviceAuth: {
    enabled: true,
    clients: new Map([['web', SECRET]]),
    maxSkewSeconds: 300,
    exemptPathPrefixes: ['/health'],
  },
} as unknown as AppConfig;

/** A request signed by the BFF that forwards `clientIp` as the end user's address. */
function signed(clientIp: string): Request {
  const input = {
    method: 'POST',
    pathWithQuery: '/api/v1/auth/login',
    timestamp: String(Date.now()),
    nonce: randomUUID(),
    correlationId: 'corr-1',
    clientIp,
    body: Buffer.from('{}'),
  };
  return {
    method: input.method,
    originalUrl: input.pathWithQuery,
    rawBody: input.body,
    headers: {
      [SignatureHeaders.clientId]: 'web',
      [SignatureHeaders.timestamp]: input.timestamp,
      [SignatureHeaders.nonce]: input.nonce,
      [SignatureHeaders.correlationId]: input.correlationId,
      [SignatureHeaders.clientIp]: clientIp,
      [SignatureHeaders.signature]: signRequest(input, SECRET),
    },
  } as unknown as Request;
}

/** Runs the middleware for a request; returns the address it left in the request context. */
async function addressAfter(req: Request): Promise<{ ip: string | null; error: unknown }> {
  const ctx: RequestContextData = {
    correlationId: 'corr-1',
    ipAddress: '10.0.0.1', // the BFF's socket address
    userAgent: null,
    startedAt: Date.now(),
  };
  const middleware = new ServiceAuthMiddleware(config, new MemoryKeyValueStore('test:'));
  let error: unknown;
  await RequestContext.run(ctx, () =>
    middleware.use(req, {} as Response, (e?: unknown) => {
      error = e;
    }),
  );
  return { ip: ctx.ipAddress, error };
}

describe('ServiceAuthMiddleware client address', () => {
  it('takes over the end-user IP the BFF signed', async () => {
    expect(await addressAfter(signed('198.51.100.7'))).toEqual({
      ip: '198.51.100.7',
      error: undefined,
    });
    expect((await addressAfter(signed('2001:db8::1'))).ip).toBe('2001:db8::1');
  });

  it('keeps the socket address when the signed value is not an IP address', async () => {
    for (const value of ['unknown', '<script>', 'a'.repeat(200), '198.51.100.7, 10.0.0.2']) {
      expect(await addressAfter(signed(value))).toEqual({ ip: '10.0.0.1', error: undefined });
    }
  });

  it('does not trust the address of a request that is not signed', async () => {
    const req = signed('198.51.100.7');
    req.headers[SignatureHeaders.signature] = 'v1=forged';
    const { ip, error } = await addressAfter(req);
    expect(ip).toBe('10.0.0.1');
    expect(error).toBeDefined();
  });
});
