import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Principal } from '#core/application/security/principal.js';
import { AppError } from '#core/domain/errors/app-error.js';
import { ErrorCode } from '#core/domain/errors/error-codes.js';
import {
  ALLOW_BEFORE_MFA_KEY,
  IS_PUBLIC_KEY,
} from '#core/presentation/decorators/metadata.decorators.js';
import type { SecurityPolicy } from '#modules/users/domain/password-policy.js';
import { MfaEnforcementGuard } from './mfa-enforcement.guard.js';

const principal = (overrides: Partial<Principal> = {}): Principal => ({
  userId: 'u1',
  username: 'admin',
  sessionId: 's1',
  roles: ['ADMIN'],
  permissions: ['*'],
  attributes: {},
  mfaVerified: false,
  authMethod: 'password',
  ...overrides,
});

const policy = (requiredRoles: string[]) =>
  ({ mfa: { requiredRoles } }) as unknown as SecurityPolicy;

/** An ExecutionContext whose handler carries the given metadata. */
function contextFor(p: Principal | undefined, metadata: Record<string, boolean> = {}) {
  class Controller {}
  const handler = () => undefined;
  for (const [key, value] of Object.entries(metadata)) Reflect.defineMetadata(key, value, handler);
  return {
    getHandler: () => handler,
    getClass: () => Controller,
    switchToHttp: () => ({ getRequest: () => ({ principal: p }) }),
  } as unknown as ExecutionContext;
}

const denial = (fn: () => unknown): AppError | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error as AppError;
  }
};

describe('MfaEnforcementGuard', () => {
  const guard = new MfaEnforcementGuard(new Reflector(), policy(['SUPER_ADMIN', 'ADMIN']));

  it('denies a required-role session that did not pass two-step verification', () => {
    const error = denial(() => guard.canActivate(contextFor(principal())));
    expect(error).toBeInstanceOf(AppError);
    expect(error?.code).toBe(ErrorCode.AUTH_MFA_ENROLLMENT_REQUIRED);
  });

  it('allows the same session on endpoints marked @AllowBeforeMfa()', () => {
    expect(guard.canActivate(contextFor(principal(), { [ALLOW_BEFORE_MFA_KEY]: true }))).toBe(
      true,
    );
  });

  it('allows a required-role session once it is MFA-verified', () => {
    expect(guard.canActivate(contextFor(principal({ mfaVerified: true })))).toBe(true);
  });

  it('leaves roles outside MFA_REQUIRED_ROLES unaffected', () => {
    expect(guard.canActivate(contextFor(principal({ roles: ['DEVELOPER'] })))).toBe(true);
  });

  it('does nothing when no role requires two-step verification', () => {
    const open = new MfaEnforcementGuard(new Reflector(), policy([]));
    expect(open.canActivate(contextFor(principal()))).toBe(true);
  });

  it('skips public endpoints and requests without a principal', () => {
    expect(guard.canActivate(contextFor(principal(), { [IS_PUBLIC_KEY]: true }))).toBe(true);
    expect(guard.canActivate(contextFor(undefined))).toBe(true);
  });
});
