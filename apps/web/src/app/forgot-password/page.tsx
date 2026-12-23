'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AuthAlert, AuthCard, AuthScreen, LINK_TARGET } from '@/components/auth-screen';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

export default function ForgotPasswordPage() {
  // A hosted workspace says that it can email a link. Anywhere else, and until it has answered, this page says whom to ask.
  const [emails, setEmails] = useState(false);
  useEffect(() => {
    let current = true;
    fetch(`${API_URL}/api/auth/has-workspace`)
      .then((res) => res.json())
      .then((data: { password_email?: unknown }) => { if (current && data.password_email === true) setEmails(true); })
      .catch(() => { /* The advice below holds everywhere. */ });
    return () => { current = false; };
  }, []);
  if (emails) return <ForgotPasswordForm />;

  return (
    <AuthScreen>
      <AuthCard>
        <h1 className="deft-page-title text-[var(--on-surface)]">Ask your admin for a recovery link</h1>

        <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
          Deft doesn't send password emails. To reset your password, ask any owner or admin in your workspace to open <strong className="text-[var(--on-surface)]">Settings → People</strong>, open your name, choose <strong className="text-[var(--on-surface)]">Recovery link</strong> under Admin actions, and share the link it generates.
        </p>

        <p className="text-[13px] leading-relaxed text-[var(--on-surface-variant)]">
          Recovery links expire after 24 hours and work once. You'll be asked to set a new password before signing in.
        </p>

        <Link href="/login" className="deft-btn deft-btn-primary mt-2 w-full">
          Back to sign in
        </Link>
      </AuthCard>
    </AuthScreen>
  );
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
