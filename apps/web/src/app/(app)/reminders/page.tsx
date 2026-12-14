'use client';

import { useCallback, useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import { Callout } from '@/components/controls/callout';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { ReminderCard, type Reminder } from '@/components/reminder-card';
import { api } from '@/lib/api';

export default function RemindersPage() {
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [notDeleted, setNotDeleted] = useState(false);

  const load = useCallback(() => api.get('/api/reminders').then(async (res) => {
    if (!res.ok) throw new Error('Reminders failed to load');
    setReminders(await res.json());
    setLoadFailed(false);
  }).catch(() => setLoadFailed(true)).finally(() => setLoading(false)), []);

  useEffect(() => { void load(); }, [load]);

  const handleDelete = async (id: string) => {
    setNotDeleted(false);
    const res = await api.delete(`/api/reminders/${id}`).catch(() => null);
    if (res?.ok) setReminders((prev) => prev.filter((r) => r.id !== id));
    else setNotDeleted(true);
  };

  const now = new Date();
  const groups = [
    { title: 'Upcoming', items: reminders.filter((r) => new Date(r.remind_at) > now) },
    { title: 'Past', items: reminders.filter((r) => new Date(r.remind_at) <= now) },
  ].filter((group) => group.items.length > 0);

  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-[760px] pb-6 pt-1 md:pt-6">
        <PageHeader title="Reminders" />
        <div className="grid min-w-0 gap-6 px-4">
          {notDeleted && (
            <Callout tone="error" urgent onClose={() => setNotDeleted(false)}>The reminder was not deleted. Try again.</Callout>
          )}
          {loading ? (
            <p role="status" className="py-10 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
          ) : loadFailed ? (
            <Callout tone="error" action={(
              <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { setLoading(true); void load(); }}>Try again</button>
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
