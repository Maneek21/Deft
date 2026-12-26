'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AuthAlert, AuthCard, AuthScreen, AuthStatus } from '@/components/auth-screen';
import { useAuth } from '@/lib/auth-context';
import { useLinkToken } from '@/lib/use-link-token';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

type Words = { title: string; body: string; button: string; busy: string; doneTitle: string; done: string; dead: string };

/**
 * The page a link in an email opens: one button, which does what the link is
 * for. Opening the page alone does nothing, because mail scanners open links.
 * Nobody has to be signed in.
 */
export function MailLinkAction(props: { endpoint: string; words: Words }) {
  const token = useLinkToken();
  return <MailLinkCard key={token} token={token} {...props} />;
}

function MailLinkCard({ token, endpoint, words }: { token: string | null | undefined; endpoint: string; words: Words }) {
  const [state, setState] = useState<'ready' | 'busy' | 'done' | 'dead'>('ready');
  const [error, setError] = useState('');
  const { user, refreshUser } = useAuth();
  const done = state === 'done';
  const signedInAs = user?.id;
  // Someone signed in goes on with "Open Deft" and sees there what the button did.
  useEffect(() => { if (done && signedInAs) void refreshUser(); }, [done, signedInAs, refreshUser]);

  // The token is read from the address after the first paint.
  if (token === undefined) return <div className="min-h-screen bg-[var(--surface-lowest)]" />;

  const press = async () => {
    setState('busy');
    setError('');
    try {
      const res = await fetch(`${API_URL}${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
      });
      if (res.ok) return setState('done');
      if (res.status === 400 || res.status === 404) {
        setState('dead');
        setError(words.dead);
        return;
      }
      setState('ready');
      setError(res.status === 429 ? 'Too many attempts. Try again in a minute.' : 'That did not work. Try again in a moment.');
    } catch {
      setState('ready');
      setError('Could not reach the server. Try again in a moment.');
    }
  };

  const dead = !token || state === 'dead';
  return (
    <AuthScreen>
      <AuthCard>
        <h1 className="deft-page-title text-[var(--on-surface)]">{done ? words.doneTitle : words.title}</h1>
        {!done && !dead && <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">{words.body}</p>}
        <AuthStatus>{done && <AuthAlert tone="done">{words.done}</AuthAlert>}</AuthStatus>
        {!token && <AuthAlert>{words.dead}</AuthAlert>}
        {error && <AuthAlert role="alert">{error}</AuthAlert>}
        {done || dead ? (
          <Link href="/dashboard" className="deft-btn deft-btn-primary w-full">Open Deft</Link>
        ) : (
          <button type="button" onClick={() => void press()} disabled={state === 'busy'} aria-busy={state === 'busy'} className="deft-btn deft-btn-primary w-full">
            {state === 'busy' ? words.busy : words.button}
          </button>
        )}
      </AuthCard>
    </AuthScreen>
  );
}
