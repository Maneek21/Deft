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
    <div data-reminder={reminder.id} className="deft-soft-card flex min-w-0 items-start gap-3 px-4 py-3">
      <Clock size={16} strokeWidth={1.7} className="mt-0.5 shrink-0" aria-hidden="true"
        style={{ color: isPast ? 'var(--outline)' : 'var(--on-surface-variant)' }} />
      <div className="min-w-0 flex-1">
        <p className="text-[14px] leading-5 break-words [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
          {reminder.message}
        </p>
        <p className="mt-0.5 text-[12px] font-medium leading-4" style={{ color: 'var(--outline)' }}>
          {isPast ? `Was due ${formatRelative(reminder.remind_at)}` : formatDateTime(reminder.remind_at)}
        </p>
      </div>
      <button type="button" onClick={() => onDelete(reminder.id)}
        className="deft-icon-button -my-1 -mr-2 shrink-0" title="Delete" aria-label="Delete reminder">
        <Trash2 size={15} strokeWidth={1.7} aria-hidden="true" />
      </button>
    </div>
  );
}
