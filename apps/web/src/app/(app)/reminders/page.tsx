'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import { Callout } from '@/components/controls/callout';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { DeleteUnknown, ReminderCard, type Reminder } from '@/components/reminder-card';
import { useRowFocus } from '@/hooks/use-notification-place';
import { api } from '@/lib/api';
import { isNoAccess, LoadError } from '@/lib/load-error';

const TITLE_ID = 'reminders-title';

async function readReminders(): Promise<Reminder[]> {
  const res = await api.get('/api/reminders');
  if (!res.ok) throw new LoadError(res.status, 'Reminders failed to load');
  return res.json() as Promise<Reminder[]>;
}

export default function RemindersPage() {
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const keepFocus = useRowFocus(boxRef, `#${TITLE_ID}`);

  const load = useCallback(() => readReminders().then((read) => {
    setReminders(read);
    setLoadError(null);
  }).catch((error: unknown) => setLoadError(error ?? true)).finally(() => setLoading(false)), []);

  useEffect(() => { void load(); }, [load]);

  const handleDelete = async (id: string) => {
    const deleted = await api.delete(`/api/reminders/${id}`).then((res) => res.ok, () => false);
    if (!deleted) {
      // Its answer may have been lost on the way: the list knows whether it is still there. Only this one is judged by it;
      // another may have been deleted since it was asked for.
      const now = await readReminders().catch((error: unknown) => {
        if (isNoAccess(error)) setLoadError(error);
        throw new DeleteUnknown();
      });
      if (now.some((r) => r.id === id)) throw new Error('Reminder was not deleted');
    }
    setReminders((prev) => prev.filter((r) => r.id !== id));
  };

  const now = new Date();
  const groups = [
    { title: 'Upcoming', items: reminders.filter((r) => new Date(r.remind_at) > now) },
    { title: 'Past', items: reminders.filter((r) => new Date(r.remind_at) <= now) },
  ].filter((group) => group.items.length > 0);

  return (
    <div ref={boxRef} onClickCapture={keepFocus} className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-[760px] pb-6 pt-1 md:pt-6">
        <div id={TITLE_ID} tabIndex={-1} className="outline-none"><PageHeader title="Reminders" /></div>
        <div className="grid min-w-0 gap-6 px-4">
          {loading ? (
            <p role="status" className="py-10 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
          ) : isNoAccess(loadError) ? (
            <Callout tone="error">{"You don't have access to these reminders."}</Callout>
          ) : loadError ? (
            <Callout tone="error" action={(
              <button type="button" data-row-action="again" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void load(); }}>Try again</button>
            )}>
              {"Couldn't load your reminders."}
            </Callout>
          ) : reminders.length === 0 ? (
            <EmptyState
              icon={<Clock size={20} strokeWidth={1.6} aria-hidden="true" />}
              title="No reminders"
              description="Set reminders from the message action menu in chat"
            />
          ) : groups.map((group) => (
            <section key={group.title} className="min-w-0">
              <h2 className="deft-section-title mb-2" style={{ color: 'var(--on-surface)' }}>{group.title}</h2>
              <div className="grid min-w-0 gap-2">
                {group.items.map((r) => <ReminderCard key={r.id} reminder={r} onDelete={handleDelete} />)}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
