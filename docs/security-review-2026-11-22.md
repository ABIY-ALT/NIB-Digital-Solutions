# Security review — 22 November 2026

Pre-submission review of the AppCore / Digital Solutions code (backend NestJS API,
frontend Next.js BFF and public website), before hand-over to the security team.
Features and business rules were not changed: every fix keeps behaviour for
legitimate users identical.

## Summary

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | Client IP address could be forged with a request header | High | Fixed |
| 2 | Product structured data (JSON-LD) escape was a no-op: HTML injection on the public product page | Low | Fixed |
| 3 | `effect` ≤ 3.22.0 (GHSA-7589-6fvf-x4pw, ReDoS) in the backend production tree; the npm audit gate failed | High (advisory) / not reachable with request data | Fixed |

After the fixes: frontend 77 test files / 1,212 tests, backend 52 / 313 unit tests
and 7 / 72 API (e2e) tests against PostgreSQL pass; lint and type checks pass; the
npm audit gate passes for both workspaces; `routes:list --check` confirms all 158
endpoints declare their authorization.

## 1. Forgeable client IP address — High

**What.** The BFF took the end user's IP from `X-Real-IP`, or else the first entry
of `X-Forwarded-For`. Both are written by the client. Behind IIS, `X-Real-IP`
passes through unchanged, and ARR appends the real address to the *end* of
`X-Forwarded-For`. The BFF signs this value to the backend
(`X-AppCore-Client-Ip`), which trusts it.

**Impact.** By sending a different value on each request, an unauthenticated
client could:

- bypass the per-IP limits on sign-in, MFA, forgot-password and password reset
  (password spraying across accounts; e-mail flooding through forgot-password);
- bypass every backend rate limit, including the public forms, idea votes and the
  public AI assistant (unbounded paid API calls);
- record a chosen IP in the tamper-evident audit trail and the session list;
- choose the network used by the new-device check, suppressing the "new sign-in"
  alert to the account owner.

Not affected: single-account guessing (account lockout) and MFA code guessing
(attempts are capped per challenge).

**Fix.**
- `frontend/src/infrastructure/security/client-ip.ts`: one helper for all three
  call sites (`api-route.ts`, `backend.ts`, `proxy.ts`). It reads
  `X-Forwarded-For` from the right, `TRUSTED_PROXY_HOPS` entries from the end
  (default 1 = IIS), ignores `X-Real-IP`, and accepts only a valid IP address.
- `TRUSTED_PROXY_HOPS` added to the validated environment and the `.env` examples.
- Backend `service-auth.middleware.ts` (defence in depth): a signed client IP is
  taken over only if it is a valid IP address.

**Verification.** `bff-flows.spec.ts` › "keeps limiting a client that forges a
new address on every attempt": against the original code 11 forged attempts all
returned 200; with the fix the limit returns 429. Unit tests in
`client-ip.spec.ts` and `service-auth.middleware.spec.ts`.

## 2. JSON-LD escape was a no-op — Low

**What.** `app/(site)/products/[slug]/page.tsx` serialised structured data with
`.replace(/</g, '<single-backslash>u003c')`. In JavaScript source that literal is
the character `<` itself, so nothing was escaped, and a product name or feature
containing `</script>` would close the element and inject markup into the public
page.

**Impact.** Needs `digital-products:update` (staff). The CSP nonce stops injected
scripts from running, but injected HTML (forms, links) would render on a public
page.

**Fix.** `frontend/src/shared/lib/json-ld.ts` (`jsonLdHtml`) writes every `<` as
its JSON escape; the data read by search engines is unchanged.

**Verification.** `json-ld.spec.ts` fails against the original expression and
passes with the fix; the data round-trips through `JSON.parse` unchanged.

## 3. `effect` advisory in the production tree — gate failure

**What.** `prisma` → `@prisma/config` pins `effect` 3.20.0 in every 7.x release.
The production tree takes no waivers, so the `dependency_scan` job failed.

**Fix.** `overrides` → `effect` `3.22.1` (the first fixed version, published from
GitHub with npm provenance) in `backend/package.json`; only that lockfile entry
changed. Logged in `docs/ci-cd-recommendations.md`, with a Renovate note to drop
the override once Prisma ships the fix. `prisma validate` and all backend tests
pass on it.

## Reviewed, no issue found

| Area | Evidence |
|---|---|
| Service-to-service auth (BFF → API) | HMAC-SHA256 over method, path, body hash, timestamp, nonce; constant-time compare; nonce replay store; only `/health` and docs exempt |
| CSRF | HMAC-bound double-submit token on every state-changing BFF route, plus Origin check |
| Authorization | Deny by default; all 158 endpoints declare access (27 public, all expected); option and document sources enforce their own permission and ABAC scope; denials audited |
| Open redirect | `safeRedirect`: decodes, rejects `//`, backslashes, control characters, re-checks origin |
| Uploads | Image type sniffed from magic bytes (PNG/JPEG/WebP/AVIF only); served with `nosniff`, sandbox CSP, same-origin CORP |
| Telegram webhook | Secret header compared in constant time; size-capped; forwarded with the service signature |
| Customer conversation links | 192-bit HMAC token; only its hash stored; constant-time compare; key required in production |
| Exports | CSV cells starting with `= + - @ tab CR` are neutralised; XLSX writes strings, never formulas |
| E-mail and Telegram messages | User text HTML-escaped; brand colour validated as hex |
| Raw SQL | Only fixed statements (advisory lock, session flag); no user input |
| Public AI assistant | No tools; JSON-schema output; product slugs checked server-side; history and length bounded; per-IP limit (now reliable) |
| Demo accounts | Seed refuses `NODE_ENV=production`; production admins get a one-time password and forced MFA |
| Secrets | No private keys or common token formats in any of the 25 commits; `.env` files are git-ignored |

## Deployment notes for the security team

- **The frontend must not be reachable except through the proxy.** Directly on
  port 3030 (Windows) or 3002 (staging Compose), a client can forge
  `X-Forwarded-For` itself. Keep those ports firewalled. Set
  `TRUSTED_PROXY_HOPS` to the number of proxies in front (IIS alone: 1).
- **`deploy/windows/web.config` is not in the repository**, although the deploy
  guide copies it; review the copy on the server.
- **SAST:** the product page's `dangerouslySetInnerHTML` (finding 2) has no entry
  in `.security-gate/waivers.tsv`; a waiver will be needed, and its reason (the
  escape) is now true and tested.

## Not covered

No penetration test, no review of the servers, IIS, PostgreSQL or network
configuration, and no Gitleaks/Semgrep run on this machine (the CI pipeline runs
both).
