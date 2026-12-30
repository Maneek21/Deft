'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { PAUSED_INVITE_MESSAGE, pausedRefusalMessage } from '@/lib/paused-notice';
import { beginSignIn } from '@/lib/browser-push';
import { endAppSession } from '@/lib/deft-app-bridge';
import { keepReturnAddress } from '@/lib/return-address';
import { clearSessionLocalData } from '@/lib/session-local-data';
import { readTwoStepPending, storeEnrolToken } from '@/lib/two-step';
import { useAuth } from '@/lib/auth-context';
import { Logo } from '@/components/brand/logo';
import { WorkspaceLogoTile } from '@/components/workspace-logo';
import { AuthAlert, AuthCard, AuthScreen, RevealButton } from '@/components/auth-screen';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

type Preview = {
  org_name: string;
  org_slug: string;
  has_logo?: boolean;
  inviter_name: string;
  email: string;
  role: 'admin' | 'member' | 'guest';
  already_accepted: boolean;
  expires_at: string | null;
};

const UNREACHABLE = 'Deft could not be reached. Check your connection and try again in a moment.';
/** The invitation is used by then: the way in is the sign-in, not this page again. */
const NOT_KEPT = 'Your browser did not keep your sign-in. Allow cookies and site data for this address, then sign in.';

type PreviewState =
  | { status: 'loading' }
  | { status: 'expired' }
  | { status: 'rate_limited' }
  | { status: 'paused' }
  | { status: 'unreachable' }
  | { status: 'invalid' }
  | { status: 'ok'; preview: Preview };

/** The inviting workspace's logo, read with the invitation itself. Deft's stands there when it cannot be read. */
function InvitationLogo({ token, name }: { token: string; name: string }) {
  const [picture, setPicture] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let copy: string | null = null;
    let cancelled = false;
    fetch(`${API_URL}/api/invites/logo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
      .then((r) => (r.ok ? r.blob() : null))
      .catch(() => null)
      .then((logo) => {
        if (cancelled) return;
        copy = logo && URL.createObjectURL(logo);
        setPicture(copy);
        setMissing(!copy);
      });
    return () => {
      cancelled = true;
      if (copy) URL.revokeObjectURL(copy);
    };
  }, [token]);
  if (missing) return <Logo variant="wordmark" className="h-10 w-auto" priority />;
  return <WorkspaceLogoTile picture={picture} name={name} size={56} alt={name} onBroken={() => setMissing(true)} />;
}

/**
 * Invite acceptance screen. `token` is `undefined` while the page is still
 * reading it from the address, and `null` when the address carries none.
 * The token always reaches the API in a POST body, never in a URL.
 */
export function InviteAccept({ token }: { token: string | null | undefined }) {
  const router = useRouter();
  const { refreshUser, logout } = useAuth();

  const [previewState, setPreviewState] = useState<PreviewState>({ status: 'loading' });
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (token === undefined) return;
    if (token === null) {
      setPreviewState({ status: 'invalid' });
      return;
    }
    let cancelled = false;
    setPreviewState({ status: 'loading' });
    fetch(`${API_URL}/api/invites/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (cancelled) return;
        if (!r.ok) {
          if (r.status === 429 || data?.code === 'RATE_LIMITED') setPreviewState({ status: 'rate_limited' });
          else if (data?.code === 'INVITE_EXPIRED') setPreviewState({ status: 'expired' });
          else if (pausedRefusalMessage(data, r.status)) setPreviewState({ status: 'paused' });
          else setPreviewState({ status: r.status >= 500 ? 'unreachable' : 'invalid' });
          return;
        }
        setPreviewState({ status: 'ok', preview: data });
        if (data?.email && !name) setName(data.email.split('@')[0] ?? '');
      })
      .catch(() => {
        if (!cancelled) setPreviewState({ status: 'unreachable' });
      });
    return () => {
      cancelled = true;
    };
  }, [token, previewAttempt]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The person is in, by this try or by an earlier one whose answer got lost. */
  const joinedAlready = (why = '') => {
    setPreviewState((state) => (state.status === 'ok' ? { status: 'ok', preview: { ...state.preview, already_accepted: true } } : state));
    setError(why);
    setSubmitting(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!token) return;
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    setSubmitting(true);
    const res = await fetch(`${API_URL}/api/invites/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, name, password }),
    }).catch(() => null);
    const data = await res?.json().catch(() => null);
    if (data?.code === 'INVITE_ALREADY_ACCEPTED' || data?.code === 'CREDENTIALS_CHANGED') return joinedAlready();
    if (!res?.ok || !data) {
      setError(res?.status === 429 || data?.code === 'RATE_LIMITED' ? 'Too many attempts. Try again in a minute.'
        : res && pausedRefusalMessage(data, res.status) ? PAUSED_INVITE_MESSAGE
        : !res || res.status >= 500 || !data ? UNREACHABLE
          : data.error === 'expired' ? 'This invite link has expired. Ask your admin for a new one.' : 'This invite link is invalid or was revoked.');
      setSubmitting(false);
      return;
    }
    try {
      // Whoever was signed in on this phone is not any more: the app forgets their keys. Nothing in a browser.
      void endAppSession();
      // Hosted: a new admin sets up two-step verification before a session exists.
      const pending = readTwoStepPending(data);
      if (pending) {
        // Like sign-in: whoever was signed in in this browser is signed out,
        // so setup ends with the invitee signed in as themselves. This opens
        // setup and drops any older setup token, so the new one is stored after it.
        const signedOut = logout({ revokeServer: false, destination: '/two-step-setup' });
        storeEnrolToken(pending.token);
        keepReturnAddress('/welcome');
        await signedOut;
        return;
      }
      // A new person's session: whoever used this tab before leaves no kept drafts or colour, even if /me then fails.
      beginSignIn(data.accessToken);
      clearSessionLocalData();
      api.setTokens(data.accessToken, data.refreshToken);
      await refreshUser();
      router.push('/welcome');
    } catch {
      api.clearTokens({ keepDrafts: true });
      joinedAlready(NOT_KEPT);
    }
  };

  return (
    <AuthScreen width="md" logo={token && previewState.status === 'ok' && previewState.preview.has_logo
      ? <InvitationLogo token={token} name={previewState.preview.org_name} /> : undefined}>
      <AuthCard>
        {previewState.status === 'loading' && (
          <p className="text-center text-[14px] text-[var(--on-surface-variant)]">
            Checking your invite…
          </p>
        )}

        {(previewState.status === 'rate_limited' || previewState.status === 'paused' || previewState.status === 'unreachable') && (
          <div className="flex flex-col gap-3">
            <h1 className="deft-page-title text-[var(--on-surface)]">
              {previewState.status === 'paused' ? 'Deft is read-only for now'
                : previewState.status === 'unreachable' ? 'Your invite could not be checked' : 'Too many attempts'}
            </h1>
            <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
              {previewState.status === 'paused' ? PAUSED_INVITE_MESSAGE
                : previewState.status === 'unreachable' ? UNREACHABLE : 'Try again in a minute.'}
            </p>
            <button type="button" onClick={() => setPreviewAttempt(attempt => attempt + 1)}
              className="deft-btn deft-btn-primary mt-2 w-full">
              Try again
            </button>
          </div>
        )}

        {previewState.status === 'expired' && (
          <div className="flex flex-col gap-3">
            <h1 className="deft-page-title text-[var(--on-surface)]">Invite expired</h1>
            <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
              This invitation link has expired. Ask the admin who invited you to generate a new link from <strong>Settings → People</strong>.
            </p>
          </div>
        )}

        {previewState.status === 'invalid' && (
          <div className="flex flex-col gap-3">
            <h1 className="deft-page-title text-[var(--on-surface)]">{token ? 'Invite not valid' : 'Open invitation link'}</h1>
            <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
              {token ? "This link couldn't be verified. It may have been revoked, or the URL was copied incorrectly. Ask the admin who invited you for a fresh link." : 'Reopen the original invitation link to continue.'}
            </p>
          </div>
        )}

        {previewState.status === 'ok' && previewState.preview.already_accepted && (
          <div className="flex flex-col gap-3">
            <h1 className="deft-page-title text-[var(--on-surface)]">You've already joined</h1>
            <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
              This invite was already accepted. Sign in below with the password you set.
            </p>
            {error && <AuthAlert role="alert">{error}</AuthAlert>}
            <button
              onClick={() => router.push('/login')}
              className="deft-btn deft-btn-primary mt-2 w-full"
            >
              Go to sign-in
            </button>
          </div>
        )}

        {previewState.status === 'ok' && !previewState.preview.already_accepted && (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
                Join {previewState.preview.org_name}
              </h1>
              <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                <strong className="text-[var(--on-surface)]">{previewState.preview.inviter_name}</strong> invited{' '}
                <span className="text-[var(--on-surface)]">{previewState.preview.email}</span> to the workspace as{' '}
                <span className="text-[var(--on-surface)]">{previewState.preview.role}</span>.
              </p>
            </div>

            {error && <AuthAlert role="alert">{error}</AuthAlert>}

            <div className="flex flex-col gap-1.5">
              <label htmlFor="invite-name" className="deft-label">Your name</label>
              <input
                id="invite-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Full name"
                autoComplete="name"
                maxLength={120}
                autoFocus
                className="deft-input"
                required
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="invite-password" className="deft-label">Choose a password</label>
              <div className="relative">
                <input
                  id="invite-password"
                  type={showPw ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 8 characters"
                  autoComplete="new-password"
                  minLength={8}
                  className="deft-input pr-12"
                  required
                />
                <RevealButton shown={showPw} onToggle={() => setShowPw((s) => !s)} />
              </div>
            </div>

            {/* A long workspace name wraps inside the button. */}
            <button
              type="submit"
              disabled={submitting}
              aria-busy={submitting}
              className="deft-btn deft-btn-primary mt-2 w-full whitespace-normal text-center [overflow-wrap:anywhere]"
            >
              {submitting ? 'Joining…' : `Join ${previewState.preview.org_name}`}
            </button>
          </form>
        )}
      </AuthCard>
    </AuthScreen>
  );
}
