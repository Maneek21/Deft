'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useLinkToken } from '@/lib/use-link-token';
import { AuthAlert, AuthCard, AuthScreen, LINK_TARGET } from '@/components/auth-screen';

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
    try {
      const res = await fetch(`${API_URL}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Reset failed');
      }

      setSuccess(true);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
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

        {success ? (
          <div className="flex flex-col gap-4">
            <AuthAlert tone="done" role="status">Password has been reset successfully.</AuthAlert>
            <Link href="/login" className={`self-start text-[14px] text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>
              Sign in with your new password
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {error && <AuthAlert role="alert">{error}</AuthAlert>}

            <div className="flex flex-col gap-1.5">
              <label htmlFor="reset-password" className="deft-label">
                New password
              </label>
              <input id="reset-password" type="password" value={password} onChange={e => setPassword(e.target.value)}
                className="deft-input"
                required minLength={8} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="reset-password-confirm" className="deft-label">
                Confirm password
              </label>
              <input id="reset-password-confirm" type="password" value={confirm} onChange={e => setConfirm(e.target.value)}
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
