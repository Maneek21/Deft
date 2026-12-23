// Yes, maybe and no to an event (apps/api/src/lib/event-replies.ts): the call,
// and how the inbox says what an event asks. The time is written here in the
// reader's own time zone, not taken from the stored text.
import type { api as ApiClient } from './api';
import type { AttentionItem } from '@/hooks/use-attention';
import { formatCalendarDateLong, formatEventTime, formatFullDateLong, isSameDay } from './time';

export type EventAnswer = 'accepted' | 'tentative' | 'declined';
export const EVENT_ANSWERS: ReadonlyArray<{ value: EventAnswer; label: string }> = [
  { value: 'accepted', label: 'Yes' },
  { value: 'tentative', label: 'Maybe' },
  { value: 'declined', label: 'No' },
];

export const eventAnswer = (value: unknown): EventAnswer | null => EVENT_ANSWERS.find((answer) => answer.value === value)?.value ?? null;

const FAILED = 'That did not go through. Try again.';

/** Sends the person's own answer; null when it was stored, else what to tell them. */
export async function sendEventAnswer(api: Pick<typeof ApiClient, 'post'>, eventId: string, response: EventAnswer): Promise<string | null> {
  try {
    const res = await api.post(`/api/events/${encodeURIComponent(eventId)}/reply`, { response });
    if (res.ok) return null;
    const code = (await res.json().catch(() => null) as { code?: unknown } | null)?.code;
    if (code === 'NOT_FOUND') return 'You are no longer on this event.';
    if (code === 'EVENT_PAST') return 'This event is over.';
    if (code === 'CANNOT_REPLY') return "This event can't be answered here.";
    return FAILED;
  } catch {
    return FAILED;
  }
}

const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** The inbox row of an invitation, a new time or a cancellation; null for a row that is none of them. */
export function eventNoticeRow(item: Pick<AttentionItem, 'kind' | 'title' | 'metadata'>): { title: string; body: string } | null {
  const { start, end, all_day: allDay, repeats } = item.metadata ?? {};
  if (item.kind !== 'event_invite' || !isTime(start)) return null;
  // One that repeats: the time is its next date's, as it was when the notice was written.
  const rhythm = repeats === 'daily' || repeats === 'weekly' || repeats === 'monthly' ? `, repeats ${repeats}` : '';
  if (allDay === true) return { title: item.title, body: `${formatCalendarDateLong(start.slice(0, 10))}, all day${rhythm}` };
  const from = `${formatFullDateLong(new Date(start))}, ${formatEventTime(start)}`;
  if (!isTime(end)) return { title: item.title, body: `${from}${rhythm}` };
  return { title: item.title, body: `${from} – ${isSameDay(start, end) ? '' : `${formatFullDateLong(new Date(end))}, `}${formatEventTime(end)}${rhythm}` };
}

/** Whether an inbox row still asks for, or lets the person change, their answer. */
export function asksForAnswer(item: Pick<AttentionItem, 'kind' | 'metadata'>, now = Date.now()): boolean {
  const { notice, end, repeats, over_at: overAt } = item.metadata ?? {};
  if (item.kind !== 'event_invite' || notice === 'cancelled') return false;
  // An event that repeats is answered until its last date is over; without an end, always.
  if (repeats && overAt === null) return true;
  const last = repeats ? overAt : end;
  return isTime(last) && Date.parse(last) > now;
}
