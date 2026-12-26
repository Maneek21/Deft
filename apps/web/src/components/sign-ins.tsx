'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { MonitorCheck } from 'lucide-react';
import ConfirmDialog from '@/components/confirm-dialog';
import { LoadFailed } from '@/components/load-failed';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { thisBrowserPush } from '@/lib/browser-push';
import { appPushAccount, deftApp, thisAppPush, withThisAppPush } from '@/lib/deft-app';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { formatDateTime } from '@/lib/time';

type SignIn = {
  id: string;
  signed_in_at: string;
  /** How long it still lasts, counted from the answer. */
  expires_in_ms: number;
  current: boolean;
  /** Set when it is a sign-in to another workspace. */
  workspace: string | null;
};
/** `at`: when the answer came, on a clock that only runs forward. */
type Loaded = { rows: SignIn[]; at: number };
type Asking = { signIn: SignIn } | { push: string | null | undefined };

const linkClass = 'font-medium text-[var(--primary)] underline-offset-2 hover:underline';
const muted = 'text-[var(--on-surface-variant)]';
/** With more than this many other sign-ins the button for all of them stands above the list. */
const MANY = 5;

/** What happens to the notifications of one browser that is signed out: it ends them itself, once Deft is open there. */
const pushStays = (workspace: string | null) => (workspace
  ? `Notifications of ${workspace} in that browser can go on until Deft is next opened there. To stop them now, remove it under Availability & notifications in that workspace, or choose “Sign out everywhere else”.`
  : 'Notifications there can go on until Deft is next opened in that browser. To stop them now, remove it under Availability & notifications.');

/** Settings -> Profile -> Security: where the person is signed in, and signing out there. */
export function SignIns({ onOpenNotifications }: { onOpenNotifications: () => void }) {
  const { user, org } = useAuth();
  const [signIns, setSignIns] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);
  /** While this browser's own notifications are looked up, before the question about every other one. */
  const [preparing, setPreparing] = useState(false);
  const [done, setDone] = useState('');
  const [problem, setProblem] = useState('');
  const [now, setNow] = useState(() => performance.now());
  const heading = useRef<HTMLHeadingElement>(null);
  const loads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++loads.current;
    const answer = await read<{ sign_ins: SignIn[] }>(api.get('/api/auth/sign-ins'));
    // One asked for later knows more: a slow answer never brings back what was ended meanwhile.
    if (mine !== loads.current) return;
    setFailed(!answer.ok);
    const at = performance.now();
    if (answer.ok) setSignIns({ rows: answer.data.sign_ins, at });
    setNow(at);
  }, []);
  useEffect(() => {
    void load();
    const onFocus = () => void load();
    // One that runs out while the page is open leaves the list by itself.
    const clock = setInterval(() => setNow(performance.now()), 30_000);
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(clock); window.removeEventListener('focus', onFocus); };
  }, [load]);

  const shown = signIns?.rows.filter((row) => row.current || signIns.at + row.expires_in_ms > now) ?? null;
  const otherRows = shown?.filter((row) => !row.current) ?? [];
  const others = otherRows.length;
  const elsewhere = [...new Set(otherRows.flatMap((row) => row.workspace ?? []))];
  const everyPushStays = elsewhere.length
    ? 'Notifications there can go on until Deft is next opened in those browsers. To stop them now, remove them under Availability & notifications in each workspace.'
    : pushStays(null);
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';

  const confirm = async (what: Asking) => {
    setAsking(null);
    setBusy(true);
    setDone('');
    setProblem('');
    const app = deftApp();
    let named = 'signIn' in what ? undefined : what.push;
    const endOthers = (push: typeof named) => {
      named = push;
      return send(api.post('/api/auth/sign-ins/end-others', push === undefined ? {} : { this_browser_push: push }));
    };
    const answer = 'signIn' in what
      ? await send(api.delete(`/api/auth/sign-ins/${what.signIn.id}`))
      // The phone may have renewed its subscription since the question was asked.
      : await (app && what.push !== undefined ? withThisAppPush(app, appPushAccount(user, org), endOthers) : endOthers(what.push));
    // Signed out before it could be sent.
    if (!answer) {
      setBusy(false);
      return;
    }
    // Already over: it leaves the list, which is what was asked for.
    if (answer.ok || answer.code === 'NOT_FOUND') {
      // The question said that the notifications everywhere else stop.
      if (answer.ok) setDone('signIn' in what ? 'Signed out there.'
        : `Signed out everywhere else.${what.push !== undefined && named === undefined ? ` ${everyPushStays}` : ''}`);
      // Gone at once, also when the list cannot be loaded again.
      setSignIns((list) => list && { ...list, rows: list.rows.filter((row) => ('signIn' in what ? row.id !== what.signIn.id : row.current)) });
      void load();
      // The pressed button is gone with its row.
      heading.current?.focus();
    } else {
      setProblem(answer.reason);
    }
    setBusy(false);
  };

  const askEverywhereElse = async () => {
    if (preparing) return;
    setPreparing(true);
    const app = deftApp();
    const push = await (app ? thisAppPush(app, appPushAccount(user, org)) : thisBrowserPush());
    setPreparing(false);
    setAsking({ push });
  };
  const everywhereElse = (place: string) => (
    <button type="button" disabled={busy} aria-busy={busy || preparing || undefined} onClick={() => void askEverywhereElse()}
      className={`deft-btn deft-btn-secondary w-full ${place}`}>
      Sign out everywhere else
    </button>
  );

  return (
    <section aria-labelledby="sign-ins-heading" className="deft-soft-card relative mt-5 p-5">
      <h2 id="sign-ins-heading" ref={heading} tabIndex={-1} className="deft-section-title mb-1 flex items-center gap-2 text-[var(--on-surface)] outline-none">
        <MonitorCheck size={16} aria-hidden="true" />
        Where you’re signed in
      </h2>
      <p className={`mb-3 text-[13px] leading-5 ${muted}`}>
        Every browser signed in to your account, by when you signed in. Don’t recognize one? Sign it out, then change your password.
      </p>

      {!shown && !failed && <p role="status" className={`text-[13px] ${muted}`}>Loading where you’re signed in…</p>}
      {failed && <LoadFailed what="where you’re signed in" onRetry={() => void load()} className="mb-3" />}
      {others > MANY && everywhereElse('mb-4')}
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
                  <button type="button" disabled={busy || preparing} onClick={() => setAsking({ signIn: row })}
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
      {others > 0 && others <= MANY && everywhereElse('mt-4')}
      <p role="status" className={done ? 'mt-3 text-[13px] text-[var(--status-done-fg)]' : 'sr-only'}>{done}</p>
      {problem && <p role="alert" ref={bringIntoView} className="mt-3 text-[13px] text-[var(--danger)]">{problem}</p>}

      <div className={`mt-4 space-y-2 text-[12px] leading-5 ${muted}`}>
        {others > 0 && <p>
          After you sign out one browser, its notifications can go on until Deft is next opened there.
          {otherRows.some((row) => !row.workspace) && <>
            {' '}To stop them now, remove it under{' '}
            <button type="button" onClick={onOpenNotifications} className={linkClass}>Availability & notifications</button>.
          </>}
        </p>}
        {elsewhere.map((workspace) => <p key={workspace} className="[overflow-wrap:anywhere]">
          Notifications of {workspace} can go on until Deft is next opened in that browser. To stop them now, remove it under Availability & notifications in that workspace, or choose “Sign out everywhere else”.
        </p>)}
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
          message={`The browser you signed in with on ${formatDateTime(asking.signIn.signed_in_at)}${asking.signIn.workspace ? ` to ${asking.signIn.workspace}` : ''} is signed out at once. ${pushStays(asking.signIn.workspace)}`}
          confirmLabel="Sign out"
          onConfirm={() => void confirm(asking)}
          onCancel={() => setAsking(null)}
        />
      ) : (
        <ConfirmDialog
          title="Sign out everywhere else?"
          message={`Every other browser is signed out at once. This one stays signed in. ${asking.push === undefined ? everyPushStays : 'Notifications in the others stop, until you turn them on there again.'}`}
          confirmLabel="Sign out everywhere else"
          onConfirm={() => void confirm(asking)}
          onCancel={() => setAsking(null)}
        />
      ))}
    </section>
  );
}
