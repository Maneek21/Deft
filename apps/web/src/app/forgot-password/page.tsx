'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AskAdminForLink } from '@/components/ask-admin-for-link';
import { AuthAlert, AuthCard, AuthScreen, LINK_TARGET } from '@/components/auth-screen';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
/** Without an answer by then, the page says whom to ask. */
const ANSWER_WITHIN_MS = 8_000;

export default function ForgotPasswordPage() {
  // A hosted workspace says that it can email a link. Anywhere else this page says whom to ask. Until it is known, neither shows.
  const [emails, setEmails] = useState<boolean>();
  useEffect(() => {
    let current = true;
    fetch(`${API_URL}/api/auth/has-workspace`, { signal: AbortSignal.timeout(ANSWER_WITHIN_MS) })
      .then((res) => res.json())
      .then((data: { password_email?: unknown } | null) => { if (current) setEmails(data?.password_email === true); })
      // The advice below holds everywhere.
      .catch(() => { if (current) setEmails(false); });
    return () => { current = false; };
  }, []);
  if (emails === undefined) return <div aria-busy="true" className="min-h-screen bg-[var(--surface-lowest)]" />;
  if (emails) return <ForgotPasswordForm />;
  return <AskAdminForLink />;
}

function ForgotPasswordForm() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${API_URL}/api/auth/forgot-password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
      });
      if (res.ok) setSent(true);
      else if (res.status === 429) setError('Too many requests. Try again in a minute.');
      else if (res.status === 400) setError('Enter an email address.');
      else setError('That did not work. Try again in a moment.');
    } catch {
      setError('Could not reach the server. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthScreen>
      <AuthCard>
        <h1 className="deft-page-title text-[var(--on-surface)]">Reset your password</h1>
        {sent ? (
          <>
            <AuthAlert tone="done" role="status">
              If this address is confirmed in this workspace, an email is on its way. Otherwise ask an owner or admin for a recovery link.
            </AuthAlert>
            <p className="text-[13px] leading-relaxed text-[var(--on-surface-variant)]">The link in the email works once, for 60 minutes.</p>
            <Link href="/login" className="deft-btn deft-btn-primary w-full">Back to sign in</Link>
          </>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
              Enter your email address. If it is confirmed in this workspace, we email you a link to set a new password.
            </p>
            {error && <AuthAlert role="alert">{error}</AuthAlert>}
            <div className="flex flex-col gap-1.5">
              <label htmlFor="forgot-email" className="deft-label">Email</label>
              <input id="forgot-email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} className="deft-input" required maxLength={320} />
            </div>
            <button type="submit" disabled={busy} aria-busy={busy} className="deft-btn deft-btn-primary w-full">
              {busy ? 'Sending…' : 'Email me a link'}
            </button>
            <Link href="/login" className={`self-start text-[14px] text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>Back to sign in</Link>
          </form>
        )}
      </AuthCard>
    </AuthScreen>
  );
}
