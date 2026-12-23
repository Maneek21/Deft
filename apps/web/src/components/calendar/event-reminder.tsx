'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { Bell } from 'lucide-react';
import { api } from '@/lib/api';
import type { CalEvent } from '@/lib/calendar';
import { HttpError } from '@/lib/drive-actions';
import { repeatOf } from '@/lib/event-repeat';
import { sessionSWRKey } from '@/lib/session-cache';
import { formatDateTime } from '@/lib/time';
import { fetchScopedJson } from '@/components/documents/document-keys';
import { Callout } from '@/components/controls/callout';
import { MenuSelect } from '@/components/controls/menu-select';

type Reminder = { minutes_before: number | null; next_at: string | null };

const OPTIONS = [
  { value: 'none', label: 'No reminder' },
  { value: '0', label: 'At the start' },
  { value: '5', label: '5 minutes before' },
  { value: '10', label: '10 minutes before' },
  { value: '30', label: '30 minutes before' },
  { value: '60', label: '1 hour before' },
  { value: '1440', label: '1 day before' },
];

/** The viewer's own reminder on an event, before each of its dates. */
export function EventReminder({ event, scope }: { event: CalEvent; scope: string | null }) {
  const path = `/api/events/${encodeURIComponent(event.id)}/reminder`;
  const { data, error, mutate } = useSWR<Reminder>(sessionSWRKey(scope, path), fetchScopedJson, { revalidateOnFocus: false });
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const save = async (value: string) => {
    setSaving(value);
    setProblem(null);
    try {
      const res = await api.fetch(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ minutes_before: value === 'none' ? null : Number(value) }) });
      const body = await res.json().catch(() => null);
      if (res.ok) await mutate(body, { revalidate: false });
      else setProblem(res.status === 404 ? 'This event is no longer on your calendar.' : body?.error || 'Couldn’t save the reminder.');
    } catch {
      setProblem('Couldn’t save the reminder.');
    } finally {
      setSaving(null);
    }
  };

  // No event here to be reminded of: it is gone, or it was imported with a repeat rule of its own.
  if (error instanceof HttpError && error.status === 404) return null;

  const set = data?.minutes_before !== null && data?.minutes_before !== undefined;
  const hint = !data ? null
    : set && !data.next_at ? 'There is no date left to remind you of.'
      : set && data.next_at ? `Next: ${formatDateTime(data.next_at)}. Only you see this.`
        : repeatOf(event) ? 'Before every date. Only you see this.' : 'Only you see this.';
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2.5">
        <Bell size={14} aria-hidden="true" className="mt-[11px] flex-shrink-0" style={{ color: 'var(--outline)' }} />
        <div className="min-w-0">
          {error && !data ? (
            <p role="alert" className="flex flex-wrap items-center gap-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
              Couldn&apos;t load your reminder.
              <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void mutate(); }}>Try again</button>
            </p>
          ) : (
            <div aria-busy={!data || saving !== null || undefined}>
              <MenuSelect ariaLabel="Remind me" value={saving ?? (set ? String(data!.minutes_before) : 'none')}
                options={OPTIONS} onChange={(value) => { void save(value); }} disabled={!data || saving !== null}
                renderValue={(option) => (data ? option?.label : 'Loading…')} />
              <p className="mt-1 min-h-4 text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>{hint}</p>
            </div>
          )}
        </div>
      </div>
      {problem && <Callout tone="error" urgent>{problem}</Callout>}
    </div>
  );
}
