'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';

/** Profile, Notifications: one late email about unread messages. Nothing where Deft sends no email. */
export function MissedMailSetting() {
  const { mail, refreshUser } = useAuth();
  /** What the person just chose, until the account says the same. */
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!mail) return null;

  const change = async (enabled: boolean) => {
    setChosen(enabled);
    setBusy(true);
    setError('');
    try {
      const res = await api.patch('/api/auth/email/missed', { enabled });
      if (!res.ok) throw new Error();
      await refreshUser();
    } catch {
      setError('That was not saved. Try again.');
    } finally {
      setChosen(null);
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-container-low)] px-3 py-3">
      <label className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-[13px] font-medium text-[var(--foreground)]">Email me about messages I missed</span>
          <span id="missed-mail-help" className="block text-[11px] leading-5 text-[var(--on-surface-variant)]">
            One email when direct messages or mentions wait for more than 4 hours and you have not been here. At most one a day.
            {!mail.confirmed && ' Starts once your email is confirmed.'}
          </span>
        </span>
        <input type="checkbox" checked={chosen ?? mail.missed_messages} disabled={busy} aria-describedby="missed-mail-help" onChange={(event) => void change(event.target.checked)} className="h-4 w-4 shrink-0" />
      </label>
      {error && <p role="alert" className="mt-1 text-[12px] text-[var(--danger)]">{error}</p>}
    </div>
  );
}
