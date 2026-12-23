'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import ConfirmDialog from '@/components/confirm-dialog';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { YOUR_DATA_PATH } from '@/lib/your-data';

const PATH = `${YOUR_DATA_PATH}/setting`;

/** For owners and admins: whether people here may download what they can see. */
export function YourDataSwitch() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [unread, setUnread] = useState(false);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    const answer = await read<{ enabled: boolean }>(api.get(PATH));
    setUnread(!answer.ok);
    if (answer.ok) setEnabled(answer.data.enabled);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const save = async (next: boolean) => {
    setSaving(true);
    setProblem(null);
    const answer = await send(api.put(PATH, { enabled: next }));
    if (answer.ok) setEnabled(next); else setProblem(answer.reason);
    setSaving(false);
  };

  return (
    <section aria-labelledby="your-data-switch" className="deft-soft-card p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id="your-data-switch" className="deft-section-title">Download your data</h2>
          <p id="your-data-switch-help" className="mt-1 text-[13px] leading-5 text-[var(--on-surface-variant)]">
            Members can download what they themselves can see, without the files. Guests can’t.
          </p>
        </div>
        {enabled === null && !unread && <div role="status" aria-label="Loading" className="skeleton h-5 w-9 shrink-0 rounded-full" />}
        {enabled !== null && (
          <button ref={button} type="button" role="switch" aria-checked={enabled} aria-labelledby="your-data-switch" aria-describedby="your-data-switch-help"
            disabled={saving} aria-busy={saving} onClick={() => (enabled ? setAsking(true) : void save(true))} className="deft-control deft-control-sm flex shrink-0 items-center justify-center">
            <span className="deft-switch relative block h-5 w-9 rounded-full border" style={{ background: enabled ? 'var(--accent-fill)' : 'var(--outline)', borderColor: enabled ? 'var(--primary-container)' : 'var(--input-border)' }}>
              <span className="deft-switch-thumb absolute h-4 w-4 rounded-full bg-white" style={{ top: 1, left: 1, transform: enabled ? 'translateX(16px)' : 'translateX(0)' }} />
            </span>
          </button>
        )}
      </div>
      {unread && enabled === null && (
        <p role="status" className="mt-3 text-[13px] text-[var(--on-surface)]">Could not load this setting. <button type="button" onClick={() => void load()} className="underline">Try again</button></p>
      )}
      {problem && <p role="alert" ref={bringIntoView} className="mt-3 text-[13px] text-[var(--danger)] [overflow-wrap:anywhere]">{problem}</p>}
      {asking && (
        <ConfirmDialog
          danger
          title="Turn downloads off?"
          message="Files people have made are deleted now, and nobody can ask for one. Copies they already saved stay with them."
          confirmLabel="Turn off"
          returnFocusRef={button}
          onCancel={() => setAsking(false)}
          onConfirm={() => { setAsking(false); void save(false); }}
        />
      )}
    </section>
  );
}
