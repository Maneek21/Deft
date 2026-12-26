'use client';

import { useEffect, useRef, useState, useSyncExternalStore, Suspense } from 'react';
import { dropUnbackedOAuthMarker } from '@/lib/oauth-popup-marker';
import { useAuth } from '@/lib/auth-context';
import Link from 'next/link';
import { deftApp } from '@/lib/deft-app-bridge';
import { AuthAlert, AuthCard, AuthScreen, RevealButton, LINK_TARGET } from '@/components/auth-screen';
import { TwoStepError, type TwoStepPending } from '@/lib/two-step';

const neverChanges = () => () => {};
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
/** After this the page stays as it is: it must not change under someone who reads it. */
const WORKSPACE_CHECK_MS = 3000;

export default function LoginPage() {
  return (
    <Suspense>
      <LoginContent />
    </Suspense>
  );
}

function LoginContent() {
  const { login, verifyTwoStep } = useAuth();
  const inApp = useSyncExternalStore(neverChanges, () => deftApp() !== null, () => false);
  const [email, setEmail] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // Set once the password is accepted and the account needs its code.
  const [pending, setPending] = useState<TwoStepPending | null>(null);
  const [code, setCode] = useState('');
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  // `from=oauth` (a page without COOP) only while this tab returns to /oauth/authorize.
  useEffect(() => { dropUnbackedOAuthMarker(); }, []);
  // An email autofilled or typed before hydration is in the field but not in
  // state: adopt it, or the first re-render after hydration writes '' back.
  const emailRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (emailRef.current?.value) setEmail(emailRef.current.value);
  }, []);
  // The password is left to the field (uncontrolled) and read on submit: it
  // keeps what was filled before hydration, and React never copies it into
  // the field's value attribute the way it does for a controlled input.
  const passwordRef = useRef<HTMLInputElement>(null);

  // On a new copy where anyone can make the workspace, that comes first. Any other answer, a late one or none leaves
  // sign-in, and so does anything already filled in.
  const [empty, setEmpty] = useState(false);
  const createRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WORKSPACE_CHECK_MS);
    fetch(`${API_URL}/api/auth/has-workspace`, { signal: controller.signal })
      .then(async (res) => (res.ok ? await res.json() as { hasWorkspace?: unknown; open_signup?: unknown } | null : null))
      .then((data) => {
        if (controller.signal.aborted || data?.hasWorkspace !== false || data.open_signup !== true) return;
        if (!emailRef.current?.value && !passwordRef.current?.value) setEmpty(true);
      })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); controller.abort(); };
  }, []);
  // The field that had the keyboard is gone.
  useEffect(() => { if (empty) createRef.current?.focus(); }, [empty]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const next = await login(email, passwordRef.current?.value ?? '');
      if (next) {
        if (passwordRef.current) passwordRef.current.value = '';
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

  // In the phone app nobody makes an account: there sign-in stays.
  if (empty && !inApp) {
    return (
      <AuthScreen width="md">
        <AuthCard>
          <h1 className="deft-page-title text-[var(--on-surface)]">Create your workspace</h1>
          <p id="login-empty-note" className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
            Nobody has an account here yet. Create the workspace first; you become its owner and can then invite others.
          </p>
          <Link ref={createRef} href="/signup" aria-describedby="login-empty-note" className="deft-btn deft-btn-primary w-full">
            Create workspace
          </Link>
        </AuthCard>
        <Link href="/license" className={`text-[12px] text-[var(--outline)] underline underline-offset-4 ${LINK_TARGET}`}>License &amp; source</Link>
      </AuthScreen>
    );
  }

  return (
    <AuthScreen width="md">
      <AuthCard>
        <h1 className="deft-page-title text-[var(--on-surface)]">Sign in to your workspace</h1>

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
          {error && !pending && <AuthAlert role="alert">{error}</AuthAlert>}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="login-email" className="deft-label">
              Email address
            </label>
            <input ref={emailRef} id="login-email" type="email" value={email} onChange={e => setEmail(e.target.value)}
              placeholder="name@company.com"
              autoComplete="email"
              inputMode="email"
              autoFocus
              className="deft-input"
              required />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="login-password" className="deft-label">
              Password
            </label>
            <div className="relative">
              <input ref={passwordRef} id="login-password" type={showPw ? 'text' : 'password'}
                autoComplete="current-password"
                className="deft-input pr-12"
                required />
              <RevealButton shown={showPw} onToggle={() => setShowPw(s => !s)} />
            </div>
            {/* Under its field, so both labels sit evenly and the link has room of its own. */}
            <Link href="/forgot-password" className={`self-end text-[12px] text-[var(--primary)] ${LINK_TARGET}`}>
              Forgot?
            </Link>
          </div>

          <button type="submit" disabled={loading} aria-busy={loading} className="deft-btn deft-btn-primary mt-2 w-full">
            {loading ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </AuthCard>

      <div className="flex flex-col items-center gap-2 text-[14px] text-[var(--outline)]">
        {/* Not in the phone app. The server's page has it: there the mark on <html> hides it until React takes it out. */}
        {!inApp && (
          <p className="[[data-deft-app]_&]:hidden">
            Don&apos;t have an account?{' '}
            <Link href="/signup" className={`text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>
              Sign up
            </Link>
          </p>
        )}
        <Link href="/license" className={`text-[12px] underline underline-offset-4 ${LINK_TARGET}`}>License &amp; source</Link>
      </div>
    </AuthScreen>
  );
}
