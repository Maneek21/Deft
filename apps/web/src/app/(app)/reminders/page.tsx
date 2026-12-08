'use client';

import { useState, useEffect } from 'react';
import { api } from '@/lib/api';
import { ReminderCard, type Reminder } from '@/components/reminder-card';
import { Clock, Loader2 } from 'lucide-react';

export default function RemindersPage() {
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    api.get('/api/reminders').then(async (res) => {
      if (!res.ok) throw new Error('Reminders failed to load');
      setReminders(await res.json());
    }).catch(() => setLoadFailed(true)).finally(() => setLoading(false));
  }, []);

  const handleDelete = async (id: string) => {
    const res = await api.delete(`/api/reminders/${id}`);
    if (res.ok) setReminders(prev => prev.filter(r => r.id !== id));
  };

  const upcoming = reminders.filter(r => new Date(r.remind_at) > new Date());
  const past = reminders.filter(r => new Date(r.remind_at) <= new Date());

  return (
    <div className="flex flex-col h-full p-4 md:p-6 overflow-hidden">
      <div className="flex items-center gap-2 mb-4 flex-shrink-0">
        <Clock size={20} style={{ color: 'var(--accent)' }} />
        <h1 className="text-[18px] font-semibold" style={{ color: 'var(--text-primary)' }}>Reminders</h1>
      </div>

      <div className="flex-1 overflow-y-auto space-y-6">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--text-tertiary)' }} />
          </div>
        ) : loadFailed ? (
          <div className="text-center py-12">
            <p className="text-[13px]" style={{ color: 'var(--danger, var(--text-primary))' }}>Couldn't load your reminders.</p>
            <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>Reload the page to try again.</p>
          </div>
        ) : reminders.length === 0 ? (
          <div className="text-center py-12">
            <Clock size={24} style={{ color: 'var(--text-tertiary)', margin: '0 auto 8px' }} />
            <p className="text-[13px]" style={{ color: 'var(--text-tertiary)' }}>No reminders</p>
            <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
              Set reminders from the message action menu in chat
            </p>
          </div>
        ) : (
          <>
            {upcoming.length > 0 && (
              <div>
                <h2 className="text-[12px] font-semibold uppercase tracking-wider mb-2"
                  style={{ color: 'var(--text-tertiary)' }}>Upcoming</h2>
                <div className="space-y-2">
                  {upcoming.map((r) => (
                    <ReminderCard key={r.id} reminder={r} onDelete={handleDelete} />
                  ))}
                </div>
              </div>
            )}
            {past.length > 0 && (
              <div>
                <h2 className="text-[12px] font-semibold uppercase tracking-wider mb-2"
                  style={{ color: 'var(--text-tertiary)' }}>Past</h2>
                <div className="space-y-2 opacity-60">
                  {past.map((r) => (
                    <ReminderCard key={r.id} reminder={r} onDelete={handleDelete} />
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
