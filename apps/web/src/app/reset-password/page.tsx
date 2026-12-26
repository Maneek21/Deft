'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useLinkToken } from '@/lib/use-link-token';
import { COULD_NOT_REACH, postOrSay } from '@/lib/auth-request';
import { AuthAlert, AuthCard, AuthScreen, AuthStatus, LINK_TARGET } from '@/components/auth-screen';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

export default function ResetPasswordPage() {
  const token = useLinkToken();
  return <ResetPasswordContent key={token} token={token} />;
}

function ResetPasswordContent({ token }: { token: string | null | undefined }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // After a try without an answer the password may be saved and the link used up, so the advice stays.
  const [unanswered, setUnanswered] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (password !== confirm) {
      setError('Passwords do not match');
      return;
    }

    if (password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }

    setLoading(true);
    const problem = await postOrSay(`${API_URL}/api/auth/reset-password`, { token, password }, (_status, said) => said ?? 'Reset failed');
    if (problem === COULD_NOT_REACH) setUnanswered(true);
    if (problem) setError(problem);
    else setSuccess(true);
    setLoading(false);
  };

  if (token === undefined) {
    return (
      <div className="min-h-screen bg-[var(--surface-lowest)]" />
    );
  }

  if (!token) {
    return (
      <AuthScreen>
        <AuthCard>
          <h1 className="deft-page-title text-[var(--on-surface)]">Set new password</h1>
          <AuthAlert>Reopen the original password recovery link to continue.</AuthAlert>
          <Link href="/forgot-password" className={`self-start text-[14px] text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>
            Request a new reset link
          </Link>
        </AuthCard>
      </AuthScreen>
    );
  }

  return (
    <AuthScreen>
      <AuthCard>
        <div className="flex flex-col gap-1">
          <h1 className="deft-page-title text-[var(--on-surface)]">Set new password</h1>
          <p className="text-[14px] text-[var(--on-surface-variant)]">
            Choose a strong password for your account
          </p>
        </div>

        <AuthStatus>{success && <AuthAlert tone="done">Password has been reset successfully.</AuthAlert>}</AuthStatus>
        {success ? (
          <div className="flex flex-col gap-4">
            <p className="text-[13px] leading-relaxed text-[var(--on-surface-variant)]">
              Programs connected with their own key, such as Claude or Codex, stay connected after a reset. If somebody else may have known the old password, sign in and disconnect them in Settings, Personal AI connections.
            </p>
            <Link href="/login" className={`self-start text-[14px] text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>
              Sign in with your new password
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {error && <AuthAlert role="alert">{error}</AuthAlert>}
            <AuthStatus>
              {unanswered && (
                <AuthAlert tone="info">
                  <p>Your new password may already be saved. Try to sign in with it first.</p>
                  <Link href="/login" className={`text-[14px] text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>Go to sign in</Link>
                </AuthAlert>
              )}
            </AuthStatus>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="reset-password" className="deft-label">
                New password
              </label>
              <input id="reset-password" type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)}
                className="deft-input"
                required minLength={8} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="reset-password-confirm" className="deft-label">
                Confirm password
              </label>
              <input id="reset-password-confirm" type="password" autoComplete="new-password" value={confirm} onChange={e => setConfirm(e.target.value)}
                className="deft-input"
                required minLength={8} />
            </div>

            <button type="submit" disabled={loading} aria-busy={loading} className="deft-btn deft-btn-primary mt-2 w-full">
              {loading ? 'Resetting...' : 'Reset password'}
            </button>
          </form>
        )}
      </AuthCard>
    </AuthScreen>
  );
}
