'use client';

// Settings → Download your data, for owners, admins and members: a zip of what
// they themself can see. It is made in the background; the page asks again
// while it is. The key is scoped to the session and null for a guest, who
// makes no request, also on a direct visit.

import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { isSignedInStill } from '@/lib/session-writer';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import { bringIntoView, read } from '@/lib/settings-request';
import { formatStorage } from '@/lib/storage-use';
import { formatDateTime } from '@/lib/time';
import { askAgainIn, isUnderWay, YOUR_DATA_PATH, yourDataStatus, type YourData } from '@/lib/your-data';
import { startYourDataDownload } from '@/lib/your-data-download';
import ConfirmDialog from '@/components/confirm-dialog';
import { fetchScopedJson } from '@/components/documents/document-keys';

const muted = { color: 'var(--on-surface-variant)' };
const NOT_STARTED = 'The download did not start. Try again.';
const BUSY = { ask: 'Asking…', download: 'Starting…', delete: 'Deleting…' } as const;

export default function YourDataPage() {
  const { user, sessionCacheScope } = useAuth();
  const allowed = user?.role === 'owner' || user?.role === 'admin' || user?.role === 'member';
  const key = allowed ? sessionSWRKey(sessionCacheScope, YOUR_DATA_PATH) : null;
  // SWR 2.5 only re-runs its polling effect when refreshInterval changes, so a
  // hoisted static function won't start polling after data transitions from null
  // to working/waiting/ready. Track the computed interval by cache key instead.
  const [pollState, setPollState] = useState<{ key: string; ms: number }>({ key: '', ms: 0 });
  const { data, error, mutate } = useSWR<YourData>(key, fetchScopedJson, {
    refreshInterval: key && pollState.key === key ? pollState.ms : 0,
  });
  useEffect(() => {
    if (!key || !data) return;
    const ms = askAgainIn(data);
    setPollState((current) => (current.key === key && current.ms === ms ? current : { key, ms }));
  }, [key, data]);

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 border-b border-[var(--border)] pb-6">
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">Download your data</h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6" style={muted}>One zip file with what you can see in this workspace.</p>
        </div>
        {!user ? <div aria-busy="true" aria-label="Loading" className="skeleton h-32 rounded-xl" />
          : !allowed ? <div className="deft-soft-card p-5"><p className="text-[13px]" style={muted}>Guests can’t download their data here.</p></div>
            : data ? <YourDataCards data={data} reload={async () => { await mutate(); }} />
              : error ? (
                <div className="deft-soft-card flex flex-col items-start gap-3 p-5">
                  <p role="alert" className="text-[13px]" style={muted}>Couldn’t load this page.</p>
                  <button type="button" className="deft-btn deft-btn-secondary" onClick={() => void mutate()}>Try again</button>
                </div>
              ) : <div aria-busy="true" aria-label="Loading" className="skeleton h-32 rounded-xl" />}
      </div>
    </div>
  );
}

function YourDataCards({ data, reload }: { data: YourData; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState<keyof typeof BUSY | null>(null);
  const [started, setStarted] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const statusRef = useRef<HTMLHeadingElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const file = data.export;
  const status = yourDataStatus(file);
  const canAsk = data.enabled && !isUnderWay(data) && file?.status !== 'ready';

  const run = async (what: keyof typeof BUSY, work: () => Promise<string | null>) => {
    if (busy) return;
    setBusy(what);
    setProblem(null);
    setStarted(false);
    setProblem(await work());
    await reload();
    setBusy(null);
  };
  const ask = () => run('ask', async () => {
    const answer = await read(api.post(YOUR_DATA_PATH, {}));
    // The button goes, so the keyboard moves to what takes its place.
    if (answer.ok) statusRef.current?.focus();
    return answer.ok ? null : answer.reason;
  });
  const remove = () => run('delete', async () => {
    const answer = await read(api.delete(`${YOUR_DATA_PATH}/${file!.id}`));
    if (answer.ok) statusRef.current?.focus();
    return answer.ok ? null : answer.reason;
  });
  const download = () => run('download', async () => {
    const session = api.getAccessToken();
    const answer = await read<{ pass: string }>(api.post(`${YOUR_DATA_PATH}/${file!.id}/pass`, {}));
    if (!answer.ok) return answer.reason;
    // Not for the next person who signs in here, and not after the page was left.
    if (!here.current || !isSignedInStill(session)) return null;
    startYourDataDownload(answer.data.pass, () => { setStarted(false); setProblem(NOT_STARTED); void reload(); });
    setStarted(true);
    return null;
  });

  return (
    <div className="flex flex-col gap-4">
      <section aria-labelledby="your-data-file" className="deft-soft-card p-5">
        <h2 id="your-data-file" ref={statusRef} tabIndex={-1} className="deft-section-title flex w-fit items-center gap-2 outline-none" style={{ color: 'var(--on-surface)' }}>
          {data.enabled && file?.status === 'working' && <Loader2 size={16} aria-hidden="true" className="shrink-0 motion-safe:animate-spin" />}
          <span role="status">{!data.enabled ? 'Downloads are turned off' : status?.title ?? 'Your file'}</span>
        </h2>
        <p className="mt-1 text-[13px] leading-5 [overflow-wrap:anywhere]" style={muted}>
          {!data.enabled ? 'An owner or admin turned this off for the workspace.'
            : file?.status === 'ready' ? `${formatStorage(file.size_bytes ?? 0)}. It is deleted on ${formatDateTime(file.expires_at!)}.`
              : status?.detail ?? 'It is made in the background. You get a notification when it is ready.'}
        </p>
        {data.enabled && file?.status === 'ready' && (
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" className="deft-btn deft-btn-primary" aria-disabled={busy !== null || undefined} aria-busy={busy === 'download'} onClick={() => void download()}>{busy === 'download' ? BUSY.download : 'Download'}</button>
            <button ref={deleteRef} type="button" className="deft-btn deft-btn-secondary" aria-disabled={busy !== null || undefined} aria-busy={busy === 'delete'} onClick={() => { if (!busy) setDeleting(true); }}>{busy === 'delete' ? BUSY.delete : 'Delete'}</button>
          </div>
        )}
        {canAsk && (
          <div className="mt-4">
            <button type="button" className="deft-btn deft-btn-primary" disabled={data.ask_again_at !== null} aria-disabled={busy !== null || undefined} aria-busy={busy === 'ask'}
              aria-describedby={data.ask_again_at ? 'your-data-again' : undefined} onClick={() => void ask()}>
              {busy === 'ask' ? BUSY.ask : file?.status === 'failed' ? 'Try again' : 'Make my file'}
            </button>
            {data.ask_again_at && <p id="your-data-again" className="mt-2 text-[12px]" style={muted}>You can ask once in 24 hours. Next: {formatDateTime(data.ask_again_at)}.</p>}
          </div>
        )}
        <p role="status" className={started ? 'mt-3 text-[13px] leading-5' : 'sr-only'} style={{ color: 'var(--on-surface)' }}>
          {busy ? BUSY[busy] : started ? 'The download has started. Your browser saves the file; you can leave this page.' : ''}
        </p>
        {problem && <p role="alert" ref={bringIntoView} className="mt-3 text-[13px] text-[var(--danger)] [overflow-wrap:anywhere]">{problem}</p>}
      </section>

      <section aria-labelledby="your-data-in" className="deft-soft-card p-5">
        <h2 id="your-data-in" className="deft-section-title" style={{ color: 'var(--on-surface)' }}>What is in it</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px] leading-5" style={muted}>
          <li>Messages from your chats, direct messages and public channels.</li>
          <li>Tasks, projects, notes, documents and knowledge pages you can open.</li>
          <li>Your calendar, the people here, and records of apps such as Contacts.</li>
          <li>Pages to read in a browser, and the same content as data for a program.</li>
        </ul>
        <p className="mt-3 text-[13px] leading-5" style={muted}>
          It holds what you could see when the file was made, not more, also for owners and admins. If your access changes later, the file stays as it was.
        </p>
      </section>

      <section aria-labelledby="your-data-not-in" className="deft-soft-card p-5">
        <h2 id="your-data-not-in" className="deft-section-title" style={{ color: 'var(--on-surface)' }}>What is not in it</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px] leading-5" style={muted}>
          {data.not_included.map((line) => <li key={line}>{line}</li>)}
        </ul>
        <p className="mt-3 text-[13px] leading-5" style={muted}>This is not a backup. A workspace can’t be restored from it.</p>
      </section>

      {deleting && (
        <ConfirmDialog
          danger
          title="Delete your file?"
          message="It is removed from the server now. You can ask for another 24 hours after you asked for this one."
          confirmLabel="Delete"
          returnFocusRef={deleteRef}
          onCancel={() => setDeleting(false)}
          onConfirm={() => { setDeleting(false); void remove(); }}
        />
      )}
    </div>
  );
}
