'use client';

import { useState, useEffect } from 'react';
import { useAuth } from '@/lib/auth-context';
import { useLinkToken } from '@/lib/use-link-token';
import Link from 'next/link';
import { AuthAlert, AuthCard, AuthScreen, RevealButton, LINK_TARGET } from '@/components/auth-screen';

export default function SignupPage() {
  const { signup } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [orgName, setOrgName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const [passwordError, setPasswordError] = useState('');

  // Memory belongs above the theme hydration remount; failures retain it.
  const setupToken = useLinkToken();

  // Pre-check: does a workspace already exist?
  const [workspaceCheck, setWorkspaceCheck] = useState<'loading' | 'exists' | 'free'>('loading');
  // Self-hosted with the anonymous install ping on: this screen says so. If
  // the check fails, the server may still send it, so say so then too (but
  // not on a hosted setup link, where it is never sent).
  const [installPing, setInstallPing] = useState<'on' | 'off' | 'unknown'>('unknown');

  useEffect(() => {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
    fetch(`${apiUrl}/api/auth/has-workspace`)
      .then(async (r) => ({ ok: r.ok, data: await r.json() as { hasWorkspace?: unknown; install_ping?: unknown } | null }))
      .then(({ ok, data }) => {
        setWorkspaceCheck(data?.hasWorkspace ? 'exists' : 'free');
        // Only a good answer can say the ping is off; an error or an odd body is unknown.
        const answered = ok && typeof data?.hasWorkspace === 'boolean';
        setInstallPing(!answered ? 'unknown' : data?.install_ping === true ? 'on' : 'off');
      })
      .catch(() => {
        // On fetch error, fall through to free — the POST will catch it anyway
        setWorkspaceCheck('free');
        setInstallPing('unknown');
      });
  }, []);

  const isDisabled = loading || workspaceCheck === 'loading' || workspaceCheck === 'exists';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setPasswordError('');
    if (password.length < 8) {
      setPasswordError('Password must be at least 8 characters');
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      await signup(name, email, password, orgName, setupToken || undefined);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthScreen width="md">
      <AuthCard>
        <h1 className="deft-page-title text-[var(--on-surface)]">Create your workspace</h1>

        {/* Workspace-exists banner */}
        {/* Opened from a hosted setup link: the self-hosted wording below would be wrong. */}
        {workspaceCheck === 'exists' && setupToken && (
          <AuthAlert tone="info">
            <strong className="text-[var(--on-surface)]">This workspace has already been set up.</strong>
            {' '}If you set it up, <Link href="/login" className={`underline underline-offset-4 ${LINK_TARGET}`}>sign in</Link>.
            {' '}Otherwise, ask the workspace owner for an invite.
          </AuthAlert>
        )}
        {workspaceCheck === 'exists' && !setupToken && (
          <AuthAlert tone="info">
            <strong className="text-[var(--on-surface)]">This Deft workspace is already set up.</strong>
            {' '}Ask the workspace owner or an admin for an invite link.
          </AuthAlert>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {error && <AuthAlert role="alert">{error}</AuthAlert>}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="signup-name" className="deft-label">
              Your name
            </label>
            <input id="signup-name" type="text" value={name} onChange={e => setName(e.target.value)}
              placeholder="Full name"
              autoComplete="name"
              autoFocus
              className="deft-input"
              disabled={isDisabled}
              required />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="signup-email" className="deft-label">
              Email address
            </label>
            <input id="signup-email" type="email" value={email} onChange={e => setEmail(e.target.value)}
              placeholder="name@company.com"
              autoComplete="email"
              inputMode="email"
              className="deft-input"
              disabled={isDisabled}
              required />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="signup-password" className="deft-label">
              Password
            </label>
            <div className="relative">
              <input id="signup-password" type={showPw ? 'text' : 'password'} value={password} onChange={e => { setPassword(e.target.value); setPasswordError(''); }}
                autoComplete="new-password"
                className="deft-input pr-12"
                aria-invalid={passwordError ? true : undefined}
                disabled={isDisabled}
                minLength={8}
                required />
              <RevealButton shown={showPw} onToggle={() => setShowPw(s => !s)} />
            </div>
            {passwordError && (
              <AuthAlert role="alert">{passwordError}</AuthAlert>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="signup-workspace" className="deft-label">
              Workspace name
            </label>
            <input id="signup-workspace" type="text" value={orgName} onChange={e => setOrgName(e.target.value)}
              placeholder="Your team or company"
              autoComplete="organization"
              className="deft-input"
              disabled={isDisabled}
              required />
          </div>

          <button type="submit" disabled={isDisabled} aria-busy={workspaceCheck === 'loading' || loading}
            className="deft-btn deft-btn-primary mt-2 w-full">
            {workspaceCheck === 'loading' ? (
              'Checking...'
            ) : workspaceCheck === 'exists' ? (
              'Workspace already exists'
            ) : loading ? (
              'Creating workspace...'
            ) : (
              'Create workspace'
            )}
          </button>
          {workspaceCheck === 'free' && (installPing === 'on' || (installPing === 'unknown' && !setupToken)) && (
            <p className="text-[12px] leading-5 text-[var(--on-surface-variant)]">
              Deft sends an anonymous ping when it&apos;s installed and when someone joins: no names, emails or content.
              {' '}Turn it off with <code className="font-mono">DEFT_TELEMETRY=off</code>.
            </p>
          )}
        </form>
      </AuthCard>

      <div className="flex flex-col items-center gap-2 text-[14px] text-[var(--outline)]">
        <p>
          Already have an account?{' '}
          <Link href="/login" className={`text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>
            Sign in
          </Link>
        </p>
        <Link href="/license" className={`text-[12px] underline underline-offset-4 ${LINK_TARGET}`}>License &amp; source</Link>
      </div>
    </AuthScreen>
  );
}
