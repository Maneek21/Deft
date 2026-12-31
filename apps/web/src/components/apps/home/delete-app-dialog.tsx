'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { AppDialog } from '@/components/overlay-primitives';
import { refreshModuleCaches } from '@/hooks/use-modules';
import { api } from '@/lib/api';
import { APP_RESTORE_DAYS, deleteFailureText, deletionLines, nameMatches, type AppDeletion, type DeletedApp } from '@/lib/deleted-apps';

const muted = { color: 'var(--on-surface-variant)' } as const;
type Failure = { code?: string; refused: boolean; reason: string; answered: boolean };

async function ask<T>(request: Promise<Response>, fallback: string): Promise<{ data: T } | { failure: Failure }> {
  try {
    const response = await request;
    const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    if (response.ok && body) return { data: body as T };
    return { failure: {
      answered: true, refused: response.status === 403,
      reason: response.status < 500 && typeof body?.error === 'string' && body.error ? body.error : fallback,
      ...(typeof body?.code === 'string' ? { code: body.code } : {}),
    } };
  } catch {
    return { failure: { answered: false, refused: false, reason: fallback } };
  }
}

/** Asks before an app is deleted for everybody: what goes, what stays, and its name typed by hand. */
export function DeleteAppDialog({ id, name: shownName, unreadable = false, onClose, onDeleted }: {
  id: string;
  /** What the page calls the app, until the server has said its name. */
  name: string;
  /** Its file cannot be read here, so its lists cannot be opened for a copy. */
  unreadable?: boolean;
  onClose: () => void;
  onDeleted: (app: DeletedApp) => void;
}) {
  const [deletion, setDeletion] = useState<AppDeletion | null>(null);
  const [typed, setTyped] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const live = useRef(true);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const path = `/api/module-installations/${encodeURIComponent(id)}`;

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  /** Says why it did not work. When the app is gone or the person may not do this any more, there is nothing left to try. */
  const fail = useCallback((failed: Failure) => {
    setFailure(deleteFailureText(failed));
    if (!failed.refused && failed.code !== 'MODULE_NOT_FOUND') return;
    setOver(true);
    void refreshModuleCaches();
  }, []);

  const load = useCallback(async () => {
    const answer = await ask<AppDeletion>(api.get(`${path}/deletion`), 'This app could not be loaded. Try again.');
    if (!live.current) return false;
    if ('data' in answer) { setDeletion(answer.data); return true; }
    setDeletion(null);
    fail(answer.failure);
    return false;
  }, [fail, path]);
  useEffect(() => { void load(); }, [load]);

  const name = deletion?.app.name ?? shownName;
  const blocked = deletion?.blocked ?? null;
  const asking = Boolean(deletion) && !blocked && !over;
  const matches = nameMatches(typed, name);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // Two presses can come before the button is drawn as busy.
    if (!deletion || !asking || !matches || running.current) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    const answer = await ask<{ deleted_app: DeletedApp }>(
      api.post(`${path}/delete`, { typed_name: typed.trim(), active_version_id: deletion.app.active_version_id }),
      'The app was not deleted. Try again.',
    );
    if ('data' in answer) { onDeleted(answer.data.deleted_app); return; }
    const changed = answer.failure.code === 'MODULE_CHANGED';
    if (changed) setTyped('');
    const shown = !changed || await load();
    running.current = false;
    if (!live.current) return;
    setBusy(false);
    if (shown) fail(answer.failure);
  };
  const retry = () => { setFailure(null); void load(); };
  const close = () => { if (!running.current) onClose(); };
  const goes = deletion ? deletionLines(deletion.counts) : [];

  return (
    <AppDialog
      onClose={close}
      title={`Delete “${name}”?`}
      danger
      width={460}
      initialFocusRef={cancelRef}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={cancelRef} type="button" onClick={close} aria-disabled={busy || undefined} className="deft-btn deft-btn-secondary">{asking ? 'Cancel' : 'Close'}</button>
          {!deletion && failure && !over && <button type="button" onClick={retry} className="deft-btn deft-btn-primary">Try again</button>}
          {asking && (
            <button type="submit" form={formId} disabled={!matches} aria-disabled={busy || undefined} className="deft-btn deft-btn-danger">
              {busy && <Loader2 size={14} className="animate-spin" aria-hidden />} {busy ? 'Deleting…' : 'Delete app'}
            </button>
          )}
        </div>
      }
    >
      <div className="space-y-3 text-[0.8125rem] leading-relaxed" style={{ color: 'var(--on-surface)' }}>
        {!deletion && !failure && <p role="status" className="flex items-center gap-2" style={muted}><Loader2 size={14} className="animate-spin" aria-hidden /> Looking at what is in this app…</p>}
        {blocked && <p role="alert" className="rounded-lg px-3 py-2 [overflow-wrap:anywhere]" style={{ background: 'var(--warning-subtle)' }}>{blocked.message}</p>}
        {asking && <>
          {goes.length > 0 ? (
            <div>
              <p>The app goes, and with it:</p>
              <ul className="mt-1 list-disc pl-5">{goes.map((line) => <li key={line}>{line}</li>)}</ul>
            </div>
          ) : <p>The app goes. It has no records.</p>}
          <p>It is gone for everybody at once.</p>
          <p>You can bring it back for {APP_RESTORE_DAYS} days under Recently deleted. After that it is erased.</p>
          <ul className="list-disc space-y-1 pl-5" style={muted}>
            <li>Links that people remove in the meantime do not come back.</li>
            <li>After you bring it back, agents have no access until an admin gives it again.</li>
            <li>What stays: words quoted in messages and documents, the app’s name in old requests of agents, and a record’s title in a task’s history.</li>
            {!unreadable && <li>For a copy, {deletion?.app.enabled ? 'open each list first' : 'turn the app on first, open each list'} and choose “Export this list”, up to 10,000 rows each.{(deletion?.counts.archived_records ?? 0) > 0 && ' Archived records are not in it, unless you restore them first.'}</li>}
          </ul>
          <form id={formId} onSubmit={(event) => void submit(event)}>
            <label className="block font-medium">
              <span className="block whitespace-pre-wrap [overflow-wrap:anywhere]">Type “{name}” to delete it</span>
              <input value={typed} onChange={(event) => { setTyped(event.target.value); setFailure(null); }} readOnly={busy} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} className="deft-input mt-1.5 block font-normal" />
            </label>
          </form>
        </>}
        {failure && <p role="alert" className="rounded-lg px-3 py-2 [overflow-wrap:anywhere]" style={{ background: 'var(--danger-subtle)' }}>{failure}</p>}
      </div>
    </AppDialog>
  );
}
