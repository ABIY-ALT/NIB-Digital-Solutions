import { Inject, Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AuthenticationError } from '#core/domain/errors/app-error.js';
import { ErrorCode } from '#core/domain/errors/error-codes.js';
import {
  ALLOW_BEFORE_MFA_KEY,
  IS_PUBLIC_KEY,
} from '#core/presentation/decorators/metadata.decorators.js';
import { SECURITY_POLICY } from '#modules/users/application/password-policy.service.js';
import type { SecurityPolicy } from '#modules/users/domain/password-policy.js';

/**
 * Global guard (after JwtAuthGuard): enforces two-step verification for the
 * roles in MFA_REQUIRED_ROLES.
 *
 * A caller holding such a role whose session did not pass a second factor
 * (signed in with the password only, because no authenticator is enrolled yet)
 * may only reach endpoints marked @AllowBeforeMfa(): sign-out, the own profile
 * and sessions, and authenticator enrolment. Confirming the enrolment marks
 * the session MFA-verified (ConfirmTotpEnrollmentUseCase), which lifts the
 * restriction. A reminder alone is not enforcement.
 */
@Injectable()
export class MfaEnforcementGuard implements CanActivate {
  private readonly logger = new Logger(MfaEnforcementGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Inject(SECURITY_POLICY) private readonly policy: SecurityPolicy,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;

    // No principal: JwtAuthGuard / PermissionsGuard answer that case.
    const principal = context.switchToHttp().getRequest<Request>().principal;
    if (!principal || principal.mfaVerified) return true;

    const required = this.policy.mfa.requiredRoles;
    if (!principal.roles.some((role) => required.includes(role))) return true;
    if (this.reflector.getAllAndOverride<boolean>(ALLOW_BEFORE_MFA_KEY, targets)) return true;

    this.logger.warn(
      {
        userId: principal.userId,
        handler: `${context.getClass().name}.${context.getHandler().name}`,
      },
      'Two-step verification required by role; request denied',
    );
    throw new AuthenticationError(ErrorCode.AUTH_MFA_ENROLLMENT_REQUIRED);
  }
}
