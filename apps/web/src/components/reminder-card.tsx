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
    <div className="deft-soft-card flex items-start gap-3 p-3">
      <Clock size={16} strokeWidth={1.5} aria-hidden="true" className="mt-0.5 flex-shrink-0"
        style={{ color: isPast ? 'var(--outline)' : 'var(--on-surface-variant)' }} />
      <div className="flex-1 min-w-0">
        <p className="break-words text-[14px] leading-5 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
          {reminder.message}
        </p>
        <p className="mt-0.5 text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
          {isPast ? `Was due ${formatRelative(reminder.remind_at)}` : formatDateTime(reminder.remind_at)}
        </p>
      </div>
      <button type="button" onClick={() => onDelete(reminder.id)}
        className="deft-icon-button flex-shrink-0" title="Delete" aria-label="Delete reminder">
        <Trash2 size={14} strokeWidth={1.5} />
      </button>
    </div>
  );
}
