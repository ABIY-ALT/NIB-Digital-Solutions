'use client';

import { ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { Button } from '@/shared/ui/button';
import { EmptyState } from '@/shared/ui/feedback';
import { useProfile } from '../hooks/use-profile';

/**
 * Two-step verification is required by the user's role (MFA_REQUIRED_ROLES)
 * and not set up yet. The backend then refuses every call except sign-out,
 * the own profile and sessions, and authenticator enrolment
 * (AUTH_MFA_ENROLLMENT_REQUIRED). Instead of a page of refused requests, the
 * content area sends the user to the security tab; the profile stays usable.
 * UX only: the backend enforces the rule.
 */
export function MfaEnrollmentGate({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('profile');
  const pathname = usePathname();
  const { data: profile } = useProfile();

  // Bounded match: "/profile" and its sub-paths only, never a look-alike such as "/profile-x".
  const onProfile = pathname === '/profile' || pathname.startsWith('/profile/');
  if (!profile?.mfaRequired || onProfile) return children;

  return (
    <EmptyState
      icon={<ShieldAlert />}
      title={t('security.mfaTitle')}
      description={t('notices.mfaRequired')}
      action={
        <Button asChild>
          <Link href="/profile?tab=security">{t('notices.setUpMfa')}</Link>
        </Button>
      }
    />
  );
}
