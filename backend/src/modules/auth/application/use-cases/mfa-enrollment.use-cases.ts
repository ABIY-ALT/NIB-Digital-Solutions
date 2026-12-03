import { Inject, Injectable } from '@nestjs/common';
import { AppEvents, type MfaChangedEvent } from '#core/application/events/app-events.js';
import { EVENT_BUS, type EventBus } from '#core/application/ports/event-bus.port.js';
import {
  PASSWORD_HASHER,
  type PasswordHasher,
} from '#core/application/ports/password-hasher.port.js';
import type { Principal } from '#core/application/security/principal.js';
import { AuthenticationError, BusinessRuleError } from '#core/domain/errors/app-error.js';
import { ErrorCode } from '#core/domain/errors/error-codes.js';
import { SECURITY_POLICY } from '#modules/users/application/password-policy.service.js';
import type { SecurityPolicy } from '#modules/users/domain/password-policy.js';
import { USER_REPOSITORY, type UserRepository } from '#modules/users/domain/user.repository.js';
import { SESSION_STORE, type SessionStore } from '../ports/auth.ports.js';
import {
  MFA_ENROLLMENT,
  type MfaEnrollmentService,
  type TotpEnrollment,
} from '../ports/mfa-enrollment.port.js';

/** Step 1: generate a TOTP secret for the user to add to an authenticator app. */
@Injectable()
export class BeginTotpEnrollmentUseCase {
  constructor(
    @Inject(USER_REPOSITORY) private readonly users: UserRepository,
    @Inject(MFA_ENROLLMENT) private readonly enrollment: MfaEnrollmentService,
  ) {}

  async execute(principal: Principal): Promise<TotpEnrollment> {
    const user = await this.users.getById(principal.userId);
    if (user.mfaEnabled && user.mfaMethod === 'TOTP') {
      throw new BusinessRuleError('An authenticator app is already set up.', 'MFA_ALREADY_ENABLED');
    }
    return this.enrollment.begin(user.id, user.email || user.username);
  }
}

/**
 * Step 2: prove possession with a code; the secret is then stored (encrypted).
 * The valid code is a second factor verified in this session, so the session
 * becomes MFA-verified (lifts the MFA_REQUIRED_ROLES restriction at once).
 */
@Injectable()
export class ConfirmTotpEnrollmentUseCase {
  constructor(
    @Inject(USER_REPOSITORY) private readonly users: UserRepository,
    @Inject(MFA_ENROLLMENT) private readonly enrollment: MfaEnrollmentService,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(SESSION_STORE) private readonly sessions: SessionStore,
  ) {}

  async execute(principal: Principal, code: string): Promise<void> {
    const encryptedSecret = await this.enrollment.confirm(principal.userId, code);
    if (!encryptedSecret) throw new AuthenticationError(ErrorCode.AUTH_MFA_INVALID_CODE);
    const user = await this.users.getById(principal.userId);
    user.enableMfa('TOTP', encryptedSecret, principal.userId);
    await this.users.update(user);
    const session = await this.sessions.find(principal.sessionId);
    if (session?.userId === principal.userId && !session.mfaVerified) {
      session.markMfaVerified();
      await this.sessions.save(session);
    }
    await this.events.publish<MfaChangedEvent>({
      name: AppEvents.MfaChanged,
      payload: { userId: user.id, enabled: true, method: 'TOTP' },
    });
  }
}

/**
 * Turns MFA off. Requires the password so a hijacked session cannot do it.
 * For a role in MFA_REQUIRED_ROLES two-step verification stays mandatory: every
 * session of the user loses its MFA verification and is confined to enrolling
 * an authenticator again (e.g. on a new phone) until a new one is confirmed.
 */
@Injectable()
export class DisableMfaUseCase {
  constructor(
    @Inject(USER_REPOSITORY) private readonly users: UserRepository,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(SESSION_STORE) private readonly sessions: SessionStore,
    @Inject(SECURITY_POLICY) private readonly policy: SecurityPolicy,
  ) {}

  async execute(principal: Principal, password: string): Promise<void> {
    const user = await this.users.getById(principal.userId);
    if (!user.mfaEnabled) return;
    if (!user.passwordHash || !(await this.hasher.verify(user.passwordHash, password))) {
      throw new AuthenticationError(ErrorCode.AUTH_INVALID_CREDENTIALS, {
        message: 'The password is incorrect.',
      });
    }
    const method = user.mfaMethod;
    user.disableMfa(principal.userId);
    await this.users.update(user);
    const required = this.policy.mfa.requiredRoles;
    if (user.roleCodes.some((role) => required.includes(role))) {
      for (const session of await this.sessions.listForUser(user.id)) {
        if (!session.mfaVerified) continue;
        session.revokeMfaVerification();
        await this.sessions.save(session);
      }
    }
    await this.events.publish<MfaChangedEvent>({
      name: AppEvents.MfaChanged,
      payload: { userId: user.id, enabled: false, method },
    });
  }
}
