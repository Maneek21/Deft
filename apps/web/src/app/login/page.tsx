'use client';

import { useEffect, useState, Suspense } from 'react';
import { dropUnbackedOAuthMarker } from '@/lib/oauth-popup-marker';
import { useAuth } from '@/lib/auth-context';
import Link from 'next/link';
import { AuthAlert, AuthCard, AuthScreen, RevealButton } from '@/components/auth-screen';
import { TwoStepError, type TwoStepPending } from '@/lib/two-step';

export default function LoginPage() {
  return (
    <Suspense>
      <LoginContent />
    </Suspense>
  );
}

function LoginContent() {
  const { login, verifyTwoStep } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // Set once the password is accepted and the account needs its code.
  const [pending, setPending] = useState<TwoStepPending | null>(null);
  const [code, setCode] = useState('');
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  // `from=oauth` (a page without COOP) only while this tab returns to /oauth/authorize.
  useEffect(() => { dropUnbackedOAuthMarker(); }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const next = await login(email, password);
      if (next) {
        setPassword('');
        setCode('');
        setUseRecoveryCode(false);
        setPending(next);
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pending) return;
    setError('');
    setLoading(true);
    try {
      await verifyTwoStep(pending.token, useRecoveryCode ? { recovery_code: code.trim() } : { code: code.trim() });
    } catch (err: any) {
      setError(err.message);
      setCode('');
      // The challenge is used up or dead: start again from the password.
      if (err instanceof TwoStepError && (err.code === 'TWO_STEP_CHALLENGE_DEAD' || err.code === 'TWO_STEP_CHALLENGE_INVALID')) {
        setPending(null);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthScreen>
      <AuthCard>
        <h1 className="deft-page-title text-center text-[var(--on-surface)]">Sign in to your workspace</h1>

        {pending && (
          <form onSubmit={handleCode} className="flex flex-col gap-4">
            {error && <AuthAlert role="alert">{error}</AuthAlert>}
            <div className="flex flex-col gap-1.5">
              <label htmlFor="login-two-step-code" className="deft-label">
                {useRecoveryCode ? 'Recovery code' : 'Code from your authenticator app'}
              </label>
              <input id="login-two-step-code" value={code} onChange={e => setCode(e.target.value)}
                placeholder={useRecoveryCode ? 'XXXX-XXXX-XXXX-XXXX' : '123456'}
                inputMode={useRecoveryCode ? 'text' : 'numeric'}
                autoComplete="one-time-code"
                autoFocus
                className="deft-input"
                required />
              {useRecoveryCode && (
                <p className="text-[12px] leading-4 text-[var(--on-surface-variant)]">
                  A recovery code works once, and using one signs you out everywhere else.
                  You will then set up a new authenticator before you can continue.
                </p>
              )}
            </div>
            <button type="submit" disabled={loading || code.trim().length < 6} aria-busy={loading}
              className="deft-btn deft-btn-primary mt-2 w-full">
              {loading ? 'Checking...' : 'Continue'}
            </button>
            <button type="button" onClick={() => { setUseRecoveryCode(v => !v); setCode(''); setError(''); }}
              className="min-h-[44px] text-[13px] text-[var(--primary)] underline underline-offset-4">
              {useRecoveryCode ? 'Use a code from your authenticator app' : 'Use a recovery code instead'}
            </button>
            <button type="button" onClick={() => { setPending(null); setCode(''); setError(''); }}
              className="min-h-[44px] text-[13px] text-[var(--on-surface-variant)]">
              Back to sign in
            </button>
          </form>
        )}
        <form onSubmit={handleSubmit} className="flex flex-col gap-4" hidden={pending !== null}>
          {error && <AuthAlert>{error}</AuthAlert>}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="login-email" className="deft-label">
              Email address
            </label>
            <input id="login-email" type="email" value={email} onChange={e => setEmail(e.target.value)}
              placeholder="name@company.com"
              autoComplete="email"
              inputMode="email"
              autoFocus
              className="deft-input"
              required />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="login-password" className="deft-label">
                Password
              </label>
              <Link href="/forgot-password"
                className="-mx-2 inline-flex min-h-[44px] items-center px-2 text-[12px] text-[var(--primary)]">
                Forgot?
              </Link>
            </div>
            <div className="relative">
              <input id="login-password" type={showPw ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)}
                placeholder="••••••••"
                autoComplete="current-password"
                className="deft-input pr-12"
                required />
              <RevealButton shown={showPw} onToggle={() => setShowPw(s => !s)} />
            </div>
          </div>

          <button type="submit" disabled={loading} aria-busy={loading} className="deft-btn deft-btn-primary mt-2 w-full">
            {loading ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </AuthCard>

      <div className="flex flex-col items-center gap-2 text-[14px] text-[var(--outline)]">
        <p>
          Don&apos;t have an account?{' '}
          <Link href="/signup" className="text-[var(--primary)] underline underline-offset-4">
            Sign up
          </Link>
        </p>
        <Link href="/license" className="text-[12px] underline underline-offset-4">License &amp; source</Link>
      </div>
    </AuthScreen>
  );
}
