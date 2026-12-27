'use client';

// Settings → AI configuration → Connected apps, for owners and admins:
// whether an app that somebody connected to their own account may ask Defty to
// write from a text it sends along. Not on hosted Deft.

import { useCallback, useEffect, useId, useState } from 'react';
import { api } from '@/lib/api';
import { read } from '@/lib/settings-request';
import { Callout } from '@/components/controls/callout';
import { LoadFailed } from '@/components/load-failed';

type ConnectedWritingSettings = {
  enabled: boolean; questions_30_days: number; tokens_30_days: number; per_person_a_day: number; per_workspace_a_day: number;
};

const number = (value: number) => value.toLocaleString('en-US');

export function ConnectedWritingSetting() {
  const id = useId();
  const [settings, setSettings] = useState<ConnectedWritingSettings | null>(null);
  const [failed, setFailed] = useState<{ refused: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');

  const load = useCallback(async () => {
    setFailed(null);
    const answer = await read<ConnectedWritingSettings>(api.get('/api/connected-writing'));
    if (answer.ok) setSettings(answer.data);
    else setFailed({ refused: answer.refused });
  }, []);
  useEffect(() => { void load(); }, [load]);

  const turn = async (on: boolean) => {
    setBusy(true);
    setError(null);
    setSaid('');
    const answer = await read<ConnectedWritingSettings>(api.patch('/api/connected-writing', { enabled: on }));
    if (answer.ok) {
      setSettings(answer.data);
      setSaid(answer.data.enabled ? 'Connected apps can ask Defty to write.' : 'Connected apps cannot ask Defty any more.');
    } else {
      setError(answer.reason);
    }
    setBusy(false);
  };

  if (!settings) {
    return failed
      ? <LoadFailed what="the setting for connected apps" refused={failed.refused} onRetry={() => { void load(); }} />
      : <div aria-busy="true" aria-label="Loading" className="skeleton h-32 rounded-xl" />;
  }

  const { enabled, questions_30_days: questions, tokens_30_days: tokens } = settings;
  return (
    <div className="flex flex-col gap-4">
      <div className="deft-soft-card p-5">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h4 id={`${id}-switch`} className="text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>Defty can write for connected apps</h4>
            <p id={`${id}-help`} className="mt-1 text-[13px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
              An app that somebody connects to their own account, such as Email, may ask Defty to write from a text it sends along.
            </p>
          </div>
          <button type="button" role="switch" aria-checked={enabled} aria-labelledby={`${id}-switch`} aria-describedby={`${id}-help`} disabled={busy}
            onClick={() => { void turn(!enabled); }}
            className="deft-control deft-control-sm flex shrink-0 items-center justify-center">
            <span className="deft-switch relative block h-[18px] w-8 rounded-full border" style={{
              background: enabled ? 'var(--accent-fill)' : 'var(--outline)', borderColor: enabled ? 'var(--primary-container)' : 'var(--input-border)',
            }}>
              <span className="deft-switch-thumb absolute top-px h-3.5 w-3.5 rounded-full" style={{ background: 'white', left: 1, transform: enabled ? 'translateX(14px)' : 'none' }} />
            </span>
          </button>
        </div>
        {error && <div className="mt-4"><Callout tone="error" urgent onClose={() => setError(null)}>{error}</Callout></div>}
        <ul className="mt-3 list-disc space-y-1 pl-5 text-[13px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
          <li>It uses this workspace&apos;s AI provider and its key, and members see the provider&apos;s name.</li>
          <li>At most {settings.per_person_a_day} times a day for each person, {settings.per_workspace_a_day} for the workspace.</li>
        </ul>
        <p className="mt-4 border-t pt-4 text-[13px]" style={{ borderColor: 'var(--ghost-border)', color: 'var(--on-surface)' }}>
          {questions === 0 ? 'No questions in the last 30 days.'
            : `${questions === 1 ? '1 question' : `${number(questions)} questions`} in the last 30 days, ${number(tokens)} tokens.`}
        </p>
      </div>
      <p role="status" className={said ? 'text-[13px]' : 'sr-only'} style={{ color: 'var(--on-surface-variant)' }}>{said}</p>
    </div>
  );
}
