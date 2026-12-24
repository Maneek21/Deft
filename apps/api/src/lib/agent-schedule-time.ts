import type { AgentScheduleRow } from '@deft/db/agent-schedules';
import { appAutomationLocalDate, resolveAppAutomationOccurrence } from './app-automation-schedule.js';

export type ScheduleTiming = Pick<AgentScheduleRow, 'repeats' | 'weekdays' | 'month_day' | 'time_of_day' | 'timezone'>;

const DAY_MS = 24 * 60 * 60_000;
const MAX_SKIP_MINUTES = 24 * 60;

function runsOn(date: Date, timing: ScheduleTiming): boolean {
  if (timing.repeats === 'weekly') return (timing.weekdays ?? []).includes(date.getUTCDay());
  if (timing.repeats !== 'monthly') return true;
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  return date.getUTCDate() === Math.min(timing.month_day ?? 1, lastDay);
}

const resolved = (logical_local_date: string, local_time: string, timezone: string) => {
  const { resolution } = resolveAppAutomationOccurrence({ logical_local_date, local_time, timezone });
  return resolution.kind === 'resolved' ? resolution.resolved_at_utc : null;
};

/**
 * The first run after `after`. A time that the clocks repeat runs at the first
 * of the two. A time that they skip runs that much later: 02:30 runs at 03:30
 * when an hour is skipped.
 */
export function nextScheduleRun(timing: ScheduleTiming, after: Date): Date {
  // A calendar date as midnight UTC. The day before too: a skipped evening time can run after midnight.
  let date = new Date(`${appAutomationLocalDate(after, timing.timezone)}T00:00:00Z`).getTime() - DAY_MS;
  // A month has one run at most every 62 days (31 July, then 31 August).
  for (let i = 0; i < 64; i += 1, date += DAY_MS) {
    const day = new Date(date);
    if (!runsOn(day, timing)) continue;
    const [hour, minute] = timing.time_of_day.split(':').map(Number) as [number, number];
    const wanted = date + (hour * 60 + minute) * 60_000;
    let run: Date | null = null;
    // When the clocks skip the time, count on from the last minute before it that they do show.
    for (let back = 0; back <= MAX_SKIP_MINUTES && !run; back += 1) {
      const [local, time] = new Date(wanted - back * 60_000).toISOString().slice(0, 16).split('T') as [string, string];
      const shown = resolved(local, time, timing.timezone);
      if (shown) run = new Date(shown.getTime() + back * 60_000);
    }
    if (run && run > after) return run;
  }
  throw new Error('No next run for this schedule');
}
