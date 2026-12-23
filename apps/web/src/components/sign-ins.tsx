'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { MonitorCheck } from 'lucide-react';
import ConfirmDialog from '@/components/confirm-dialog';
import { LoadFailed } from '@/components/load-failed';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { thisBrowserPush } from '@/lib/browser-push';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { formatDateTime } from '@/lib/time';

type SignIn = {
  id: string;
  signed_in_at: string;
  expires_at: string;
  current: boolean;
  /** Set when it is a sign-in to another workspace. */
  workspace: string | null;
};
type Asking = { signIn: SignIn } | { push: string | null | undefined };

const linkClass = 'font-medium text-[var(--primary)] underline-offset-2 hover:underline';
const muted = 'text-[var(--on-surface-variant)]';
const PUSH_STAYS = 'Notifications there go on until you remove that browser under Availability & notifications.';

/** Settings -> Profile -> Security: where the person is signed in, and signing out there. */
export function SignIns({ onOpenNotifications }: { onOpenNotifications: () => void }) {
  const { user } = useAuth();
  const [signIns, setSignIns] = useState<SignIn[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [problem, setProblem] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    const answer = await read<{ sign_ins: SignIn[] }>(api.get('/api/auth/sign-ins'));
    setFailed(!answer.ok);
    if (answer.ok) setSignIns(answer.data.sign_ins);
    setNow(Date.now());
  }, []);
  useEffect(() => {
    void load();
    const onFocus = () => void load();
    // One that runs out while the page is open leaves the list by itself.
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(clock); window.removeEventListener('focus', onFocus); };
  }, [load]);

  const shown = signIns?.filter((row) => row.current || Date.parse(row.expires_at) > now) ?? null;
  const others = shown?.filter((row) => !row.current).length ?? 0;
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';

  const confirm = async (what: Asking) => {
    setAsking(null);
    setBusy(true);
    setDone('');
    setProblem('');
    const answer = 'signIn' in what
      ? await send(api.delete(`/api/auth/sign-ins/${what.signIn.id}`))
      : await send(api.post('/api/auth/sign-ins/end-others', what.push === undefined ? {} : { this_browser_push: what.push }));
    // Already over: it leaves the list, which is what was asked for.
    if (answer.ok || answer.code === 'NOT_FOUND') {
      if (answer.ok) setDone('signIn' in what ? 'Signed out there.' : 'Signed out everywhere else.');
      await load();
      // The pressed button is gone with its row.
      heading.current?.focus();
    } else {
      setProblem(answer.reason);
    }
    setBusy(false);
  };

  return (
    <section aria-labelledby="sign-ins-heading" className="deft-soft-card mt-5 p-5">
      <h2 id="sign-ins-heading" ref={heading} tabIndex={-1} className="deft-section-title mb-1 flex items-center gap-2 text-[var(--on-surface)] outline-none">
        <MonitorCheck size={16} aria-hidden="true" />
        Where you’re signed in
      </h2>
      <p className={`mb-3 text-[13px] leading-5 ${muted}`}>
        Every browser signed in to your account, by when you signed in. Don’t recognize one? Sign it out, then change your password.
      </p>

      {!shown && !failed && <p role="status" className={`text-[13px] ${muted}`}>Loading where you’re signed in…</p>}
      {failed && <LoadFailed what="where you’re signed in" onRetry={() => void load()} className="mb-3" />}
      {shown && (
        <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]" aria-labelledby="sign-ins-heading">
          {shown.map((row) => {
            const when = formatDateTime(row.signed_in_at);
            return (
              <li key={row.id} className="flex min-h-14 items-center justify-between gap-3 py-2">
                <span className="min-w-0">
                  <time dateTime={row.signed_in_at} className="block text-[13px] font-medium text-[var(--on-surface)]">{when}</time>
                  {row.workspace && <span className={`block text-[12px] leading-5 [overflow-wrap:anywhere] ${muted}`}>{row.workspace}</span>}
                </span>
                {row.current ? (
                  <span className="inline-flex h-8 shrink-0 items-center rounded-full bg-[var(--status-done-bg)] px-3 text-[13px] font-medium leading-none text-[var(--status-done-fg)]">This browser</span>
                ) : (
                  <button type="button" disabled={busy} onClick={() => setAsking({ signIn: row })}
                    aria-label={`Sign out: signed in ${when}${row.workspace ? `, ${row.workspace}` : ''}`}
                    className="deft-btn deft-btn-secondary shrink-0">
                    Sign out
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {shown && others === 0 && <p className={`mt-3 text-[13px] ${muted}`}>You’re not signed in anywhere else.</p>}
      {others > 0 && (
        <button type="button" disabled={busy} aria-busy={busy || undefined} className="deft-btn deft-btn-secondary mt-4 w-full"
          onClick={async () => setAsking({ push: await thisBrowserPush() })}>
          Sign out everywhere else
        </button>
      )}
      <p role="status" className={done ? 'mt-3 text-[13px] text-[var(--status-done-fg)]' : 'sr-only'}>{done}</p>
      {problem && <p role="alert" ref={bringIntoView} className="mt-3 text-[13px] text-[var(--danger)]">{problem}</p>}

      <div className={`mt-4 space-y-2 text-[12px] leading-5 ${muted}`}>
        {others > 0 && <p>
          Signing out one browser doesn’t stop its notifications, because Deft doesn’t know which are its own. Remove it under{' '}
          <button type="button" onClick={onOpenNotifications} className={linkClass}>Availability & notifications</button>.
        </p>}
        <p>
          AI connections, API keys and agents stay connected. End them in{' '}
          <Link href="/settings/mcp-access" className={linkClass}>Personal AI connections</Link>
          {isAdmin && <>
            , <Link href="/settings/agent-employees" className={linkClass}>Agent employees</Link>
            {' '}and <Link href="/settings/api-access" className={linkClass}>Service API access</Link>
          </>}.
        </p>
      </div>

      {asking && ('signIn' in asking ? (
        <ConfirmDialog
          title="Sign out there?"
          message={`The browser you signed in with on ${formatDateTime(asking.signIn.signed_in_at)}${asking.signIn.workspace ? ` to ${asking.signIn.workspace}` : ''} is signed out at once. ${PUSH_STAYS}`}
          confirmLabel="Sign out"
          onConfirm={() => void confirm(asking)}
          onCancel={() => setAsking(null)}
        />
      ) : (
        <ConfirmDialog
          title="Sign out everywhere else?"
          message={`Every other browser is signed out at once. This one stays signed in. ${asking.push === undefined ? PUSH_STAYS : 'Notifications in the others stop, until you turn them on there again.'}`}
          confirmLabel="Sign out everywhere else"
          onConfirm={() => void confirm(asking)}
          onCancel={() => setAsking(null)}
        />
      ))}
    </section>
  );
}
