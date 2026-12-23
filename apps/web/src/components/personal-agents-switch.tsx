'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import ConfirmDialog from '@/components/confirm-dialog';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';

/** For owners and admins: whether members may connect and use their own Claude and Codex. */
export function PersonalAgentsSwitch({ onChanged }: { onChanged?: () => void }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    const answer = await read<{ enabled: boolean }>(api.get('/api/personal-agents'));
    if (answer.ok) { setEnabled(answer.data.enabled); setUnread(false); } else setUnread(true);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const save = async (next: boolean) => {
    setSaving(true);
    setProblem(null);
    const answer = await send(api.put('/api/personal-agents/setting', { enabled: next }));
    if (answer.ok) { setEnabled(next); onChanged?.(); } else setProblem(answer.reason);
    setSaving(false);
  };

  return (
    <section aria-labelledby="personal-agents-switch" className="deft-soft-card mb-4 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id="personal-agents-switch" className="text-sm font-semibold text-[var(--on-surface)]">Personal agents</h2>
          <p id="personal-agents-switch-help" className="mt-0.5 text-[12px] text-[var(--on-surface-variant)]">
            Members can connect their own Claude and Codex. Each answers only its owner. You can pause or delete them here, but not see what they do.
          </p>
        </div>
        {enabled !== null && (
          <button
            ref={button}
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-labelledby="personal-agents-switch"
            aria-describedby="personal-agents-switch-help"
            disabled={saving}
            onClick={() => (enabled ? setAsking(true) : void save(true))}
            className="deft-control deft-control-sm flex shrink-0 items-center justify-center"
          >
            <span className="deft-switch relative block h-5 w-9 rounded-full border" style={{ background: enabled ? 'var(--accent-fill)' : 'var(--outline)', borderColor: enabled ? 'var(--primary-container)' : 'var(--input-border)' }}>
              <span className="deft-switch-thumb absolute h-4 w-4 rounded-full bg-white" style={{ top: 1, left: 1, transform: enabled ? 'translateX(16px)' : 'translateX(0)' }} />
            </span>
          </button>
        )}
      </div>
      {unread && enabled === null && (
        <p role="status" className="mt-3 text-[12px] text-[var(--on-surface)]">
          Could not load this setting. <button type="button" onClick={() => void load()} className="underline">Try again</button>
        </p>
      )}
      {problem && (
        <p role="alert" ref={bringIntoView} className="mt-3 rounded-xl bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)]">{problem}</p>
      )}
      {asking && (
        <ConfirmDialog
          title="Turn personal agents off?"
          message="Everyone’s own Claude and Codex stop at once, and what waits for them is cancelled. If you turn this on again, nobody has to set theirs up again."
          confirmLabel="Turn off"
          danger
          returnFocusRef={button}
          onCancel={() => setAsking(false)}
          onConfirm={() => { setAsking(false); void save(false); }}
        />
      )}
    </section>
  );
}
