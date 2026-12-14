'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AuthCard, AuthScreen, LINK_TARGET } from '@/components/auth-screen';
import { TwoStepEnrolment } from '@/components/two-step-enrolment';
import { safePostLoginDestination } from '@/lib/auth-context';
import { takeEnrolReason, takeEnrolToken } from '@/lib/two-step';
import { dropUnbackedOAuthMarker } from '@/lib/oauth-popup-marker';

/**
 * Where an owner or admin who must have two-step verification lands after
 * their password, and where anyone who signed in with a recovery code sets
 * up a new authenticator: the enrol-only token from sign-in can do nothing
 * else.
 */
export default function TwoStepSetupPage() {
  const [enrolToken, setEnrolToken] = useState<string | null | undefined>(undefined);
  const [afterRecoveryCode, setAfterRecoveryCode] = useState(false);

  useEffect(() => {
    // `from=oauth` (a page without COOP) only while this tab returns to /oauth/authorize.
    if (dropUnbackedOAuthMarker()) return;
    setEnrolToken(takeEnrolToken());
    setAfterRecoveryCode(takeEnrolReason() === 'recovery_code');
  }, []);

  const finish = () => {
    const destination = safePostLoginDestination(sessionStorage.getItem('deft-redirect-after-login'));
    sessionStorage.removeItem('deft-redirect-after-login');
    // A full load, so the app starts on the session issued by enrolment.
    window.location.assign(destination ?? '/dashboard');
  };

  return (
    <AuthScreen width="md">
      <AuthCard>
        <div className="flex flex-col gap-2">
          <h1 className="deft-page-title text-[var(--on-surface)]">
            {afterRecoveryCode ? 'Set up a new authenticator' : 'Set up two-step verification'}
          </h1>
          <p className="text-[14px] text-[var(--on-surface-variant)]">
            {afterRecoveryCode
              ? 'You signed in with a recovery code. Set up two-step verification on a new authenticator before you continue. Until you finish, your old authenticator still works and nothing else opens.'
              : 'Owners and admins of this workspace need it before they can sign in.'}
          </p>
        </div>
        {enrolToken === undefined ? null : enrolToken ? (
          <TwoStepEnrolment enrolToken={enrolToken} onFinished={finish} />
        ) : (
          <p className="text-[14px] text-[var(--on-surface-variant)]">
            This page opens after you sign in.{' '}
            <Link href="/login" className={`text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>Sign in</Link>
          </p>
        )}
      </AuthCard>
    </AuthScreen>
  );
}
