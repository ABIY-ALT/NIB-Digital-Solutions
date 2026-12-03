import { z } from 'zod';
import { parseKeyRing, type KeyRing } from '@/infrastructure/security/payload-crypto';

/**
 * Server-side environment (secrets). Validated on first use; an invalid
 * environment throws with a readable list of problems. Never import from
 * client components.
 */
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** One https origin (scheme + host [+ port]): no wildcard, path or query. */
const httpsOrigin = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      const bare = value.endsWith('/') ? value.slice(0, -1) : value;
      return url.protocol === 'https:' && !value.includes('*') && url.origin === bare;
    } catch {
      return false;
    }
  },
  { message: 'must be an https origin such as https://media.example.com (no wildcard or path)' },
);

/** Exported for the CLI (`npm run cli -- env:check`), which validates without starting Next.js. */
export const serverEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    BACKEND_URL: z.url(),
    BACKEND_API_PREFIX: z.string().startsWith('/').default('/api/v1'),
    BACKEND_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),
    BACKEND_SERVICE_CLIENT_ID: z.string().min(1),
    BACKEND_SERVICE_CLIENT_SECRET: z.string().min(32),
    PAYLOAD_ENCRYPTION_ENABLED: bool.default(true),
    PAYLOAD_ENCRYPTION_KEYS: z.string().min(1),
    PAYLOAD_ENCRYPTION_ACTIVE_KEY_ID: z.string().min(1),
    AUTH_SECRET: z.string().min(32),
    CSRF_SECRET: z.string().min(32),
    AUTH_OIDC_ISSUER: z.string().optional(),
    AUTH_OIDC_CLIENT_ID: z.string().optional(),
    AUTH_OIDC_CLIENT_SECRET: z.string().optional(),
    AUTH_OIDC_NAME: z.string().default('NIB SSO'),
    AUTH_OIDC_BACKEND_PROVIDER: z.string().default('oidc'),
    /** Public address of the NIB Digital Solutions website (canonical URLs, sitemap). Default: AUTH_URL. */
    SITE_URL: z.url().optional(),
    /**
     * Origins the public marketplace may play demo video FILES from (CSP
     * media-src), comma-separated, e.g. https://media.example.com. Uploaded
     * videos (same origin) and YouTube / Vimeo links (embedded players, CSP
     * frame-src) need nothing here. Empty: same-origin video only.
     */
    MARKETPLACE_MEDIA_ORIGINS: z
      .string()
      .default('')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .pipe(z.array(httpsOrigin))
      .transform((origins) => origins.map((origin) => new URL(origin).origin)),
    /** Same value as the backend's TELEGRAM_WEBHOOK_SECRET: Telegram sends it with every webhook call. */
    TELEGRAM_WEBHOOK_SECRET: z
      .string()
      .regex(/^[A-Za-z0-9_-]{24,256}$/)
      .optional(),
    /**
     * Reverse proxies in front of this server that append to X-Forwarded-For
     * (IIS: 1; a load balancer in front of IIS: 2). The client IP is read that
     * many entries from the right; entries further left are client-supplied.
     */
    TRUSTED_PROXY_HOPS: z.coerce.number().int().min(1).max(10).default(1),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    LOG_PRETTY: bool.default(false),
  })
  .transform((env) => ({
    ...env,
    isProduction: env.NODE_ENV === 'production',
    keyRing: parseKeyRing(
      env.PAYLOAD_ENCRYPTION_KEYS,
      env.PAYLOAD_ENCRYPTION_ACTIVE_KEY_ID,
    ) as KeyRing,
    oidcEnabled: !!(env.AUTH_OIDC_ISSUER && env.AUTH_OIDC_CLIENT_ID && env.AUTH_OIDC_CLIENT_SECRET),
  }));

export type ServerEnv = z.infer<typeof serverEnvSchema>;

let cached: ServerEnv | undefined;

export function env(): ServerEnv {
  if (cached) return cached;
  const result = serverEnvSchema.safeParse(process.env);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  • ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid AppCore frontend environment:\n${problems}`);
  }
  cached = result.data;
  return cached;
}
