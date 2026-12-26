import { formatDayLabel, formatMessageTime } from '@/lib/time';

export type Repeats = 'daily' | 'weekly' | 'monthly';
export type AgentSchedule = {
  id: string;
  /** False for one that another manager of a shared agent made: it can be paused or deleted, not changed. */
  mine: boolean;
  owner_name: string | null;
  prompt: string | null;
  room: { id: string; name: string } | null;
  repeats: Repeats;
  weekdays: number[] | null;
  month_day: number | null;
  time_of_day: string;
  timezone: string;
  status: 'active' | 'paused' | 'stopped' | 'ended';
  stop_text: string | null;
  next_run_at: string | null;
  last_skipped_at: string | null;
  ends_at: string;
  ends_soon: boolean;
  webhook: { id: string; label: string | null } | null;
  last_run: { at: string; message_id: string | null; space_id: string | null; waiting: boolean; waiting_state: string | null } | null;
};
export type AgentScheduleList = {
  /** `can_add`: false for a manager of a shared agent who may not use it. */
  agent: { id: string; name: string; own_program: boolean; can_add: boolean } | null;
  rooms: Array<{ id: string; name: string }>;
  /** The person's own webhooks of the agent, which can also start a schedule. */
  webhooks: Array<{ id: string; label: string | null }>;
  schedules: AgentSchedule[];
  timezone: string;
};

/** Monday first; the number is the server's (Sunday is 0). */
export const WEEKDAYS = [[1, 'Monday'], [2, 'Tuesday'], [3, 'Wednesday'], [4, 'Thursday'], [5, 'Friday'], [6, 'Saturday'], [0, 'Sunday']] as const;

/** "9:00 AM", as Deft shows every time. */
function clockTime(time: string): string {
  const [hour, minute] = time.split(':') as [string, string];
  return `${Number(hour) % 12 || 12}:${minute} ${Number(hour) < 12 ? 'AM' : 'PM'}`;
}

/** "Every Monday and Friday at 9:00 AM (Europe/Berlin)" */
export function scheduleTimes(schedule: Pick<AgentSchedule, 'repeats' | 'weekdays' | 'month_day' | 'time_of_day' | 'timezone'>): string {
  const days = WEEKDAYS.filter(([day]) => schedule.weekdays?.includes(day)).map(([, name]) => name);
  const when = schedule.repeats === 'daily' || days.length === 7 ? 'Every day'
    : days.join() === 'Monday,Tuesday,Wednesday,Thursday,Friday' ? 'Monday to Friday'
    : schedule.repeats === 'weekly' ? `Every ${days.length > 1 ? `${days.slice(0, -1).join(', ')} and ` : ''}${days.at(-1)}`
      : `Every month on day ${schedule.month_day}`;
  return `${when} at ${clockTime(schedule.time_of_day)} (${schedule.timezone.replaceAll('_', ' ')})`;
}

export const webhookName = (webhook: { label: string | null }): string => webhook.label || 'Unnamed webhook';

export const at = (time: string): string => `${formatDayLabel(time)}, ${formatMessageTime(time)}`;

/** The section of one agent's schedules, which a notice links to (apps/api/src/lib/agent-schedules.ts). */
export const schedulesSectionId = (agentId: string): string => `schedules-${agentId}`;

/** The same inside a sentence: "today at 9:00 AM", "on Monday, Jan 4 at 9:00 AM". */
function dayAndTime(time: string): string {
  const day = formatDayLabel(time);
  return `${day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : `on ${day}`} at ${formatMessageTime(time)}`;
}

export const endsText = (schedule: Pick<AgentSchedule, 'ends_at'>): string => `It ends ${dayAndTime(schedule.ends_at)}.`;

/** When a run was passed over since the last one was made, or null. */
export function skippedText({ last_skipped_at: skipped, last_run: run }: Pick<AgentSchedule, 'last_skipped_at' | 'last_run'>): string | null {
  if (!skipped || !run || Date.parse(skipped) <= Date.parse(run.at)) return null;
  return `Skipped ${dayAndTime(skipped)}: the last run ${run.waiting ? 'is' : 'was'} still waiting for an answer.`;
}

/** Why the last run has no answer yet, or null when it has one. */
export function waitingText(schedule: Pick<AgentSchedule, 'last_run'>, agent: { name: string; own_program: boolean }): string | null {
  if (!schedule.last_run?.waiting) return null;
  switch (schedule.last_run.waiting_state) {
    case 'working': return `${agent.name} is working on the last run.`;
    case 'off': return agent.own_program
      ? `The last run waits for ${agent.name}. Open its window on your computer to get the answer.`
      : `The last run waits for ${agent.name}, which isn't running now.`;
    case 'limit': return `The last run waits: ${agent.name} has reached today's limit.`;
    case 'paused': return `The last run waits: ${agent.name} is paused.`;
    case 'stopped': return `The last run waits: ${agent.name} is stopped.`;
    default: return `The last run waits for ${agent.name}.`;
  }
}

export function threadHref(run: AgentSchedule['last_run']): string | null {
  return run?.message_id && run.space_id ? `/chat?space=${encodeURIComponent(run.space_id)}&thread=${encodeURIComponent(run.message_id)}` : null;
}
