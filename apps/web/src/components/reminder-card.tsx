import { Clock, Trash2 } from 'lucide-react';
import { formatDateTime, formatRelative } from '@/lib/time';

/** A reminder as GET /api/reminders returns it: the text is `message`. */
export type Reminder = {
  id: string;
  message: string;
  remind_at: string;
  source_message_id: string | null;
};

export function ReminderCard({ reminder, onDelete }: { reminder: Reminder; onDelete: (id: string) => void }) {
  const isPast = new Date(reminder.remind_at) <= new Date();
  return (
    <div className="p-3 rounded-lg flex items-start gap-3"
      style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border-default)' }}>
      <Clock size={14} className="mt-0.5 flex-shrink-0"
        style={{ color: isPast ? 'var(--text-tertiary)' : 'var(--accent)' }} />
      <div className="flex-1 min-w-0">
        <p className="text-[13px] break-words [overflow-wrap:anywhere]" style={{ color: 'var(--text-primary)' }}>
          {reminder.message}
        </p>
        <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
          {isPast ? `Was due ${formatRelative(reminder.remind_at)}` : formatDateTime(reminder.remind_at)}
        </p>
      </div>
      <button onClick={() => onDelete(reminder.id)}
        className="p-1 rounded hover:opacity-70 flex-shrink-0"
        style={{ color: 'var(--text-tertiary)' }} title="Delete" aria-label="Delete reminder">
        <Trash2 size={13} />
      </button>
    </div>
  );
}
