// Hours written down on tasks: how a length is typed and shown, the periods of
// the Hours page, and what the server answers (apps/api/src/lib/task-time.ts).
import { dateKeyInUserTimezone, getUserTimezone } from './time';
import { yearFirstDate } from './typed-date';

export const DAY_MINUTES = 24 * 60;
export const NOTE_MAX = 500;
export const LENGTH_HINT = 'For example 1:30, 1h 30m, 1.5 or 90m';

export type TimeEntry = { id: string; day: string; minutes: number; note: string | null };
export type TaskHours = {
  can_log: boolean; my_minutes: number; entries: TimeEntry[]; older: number;
  /** Only for those who see the hours of everyone here. */
  people?: Array<{ id: string; name: string; minutes: number }>; total_minutes?: number;
};
export type HoursTask = { state: 'open' | 'deleted' | 'hidden'; key: string | null; title: string | null };
export type HoursRow = TimeEntry & { mine: boolean; person: { id: string; name: string }; project: { id: string; name: string }; task: HoursTask };
export type HoursTotals<T> = { rows: Array<T & { minutes: number }>; rest: { count: number; minutes: number } | null };
type Named = { id: string; name: string };
export type HoursReport = {
  total_minutes: number; total_entries: number; page_size: number; entries: HoursRow[];
  by_project: HoursTotals<Named>; by_person: HoursTotals<Named>; by_task: HoursTotals<HoursTask>;
};
export type HoursFilters = { see_everyone: boolean; my_projects: Named[]; projects: Named[]; people: Named[] };

/** The minutes in a typed length, or null when it is not one. A number alone is hours. */
export function parseLength(text: string): number | null {
  const typed = text.trim().toLowerCase().replace(',', '.');
  const clock = /^(\d{1,4}):([0-5]\d)$/.exec(typed);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const number = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
  const hours = new RegExp(`^${number}(?:\\s*(?:h|hrs?|hours?))?$`).exec(typed);
  if (hours) return Math.round(Number(hours[1]) * 60);
  const minutes = /^(\d+)\s*(?:m|mins?|minutes?)$/.exec(typed);
  if (minutes) return Number(minutes[1]);
  const both = /^(\d+)\s*(?:h|hrs?|hours?)\s*([0-5]?\d)\s*(?:m|mins?|minutes?)?$/.exec(typed);
  return both ? Number(both[1]) * 60 + Number(both[2]) : null;
}

/** Why a typed length can't be saved, or null when it can. */
export function lengthProblem(text: string): string | null {
  if (!text.trim()) return 'Type how long you worked.';
  const minutes = parseLength(text);
  if (minutes === null) return `This is not a length. ${LENGTH_HINT}.`;
  if (minutes < 1) return 'The shortest length is 1 minute.';
  return minutes > DAY_MINUTES ? 'One entry has at most 24 hours.' : null;
}

export const DAY_TOO_EARLY = 'The day can’t be before Jan 1, 2000.';
/** Why a day can't be saved, or null when it can. An entry keeps its day, also for somebody who has travelled west since. */
export function dayProblem(day: string, now: string, kept?: string): string | null {
  if (!day) return 'Choose a day.';
  if (tooEarly(day)) return DAY_TOO_EARLY;
  return day > now && day !== kept ? 'The day can’t be in the future.' : null;
}
/** The server takes days from 2000 on: an older one is a slip of the keyboard. */
export const tooEarly = (day: string) => day < '2000-01-01';

/** "1h 30m", "45m", "1,204h". */
export function formatLength(minutes: number): string {
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60];
  if (hours === 0) return `${rest}m`;
  return `${hours.toLocaleString('en-US')}h${rest ? ` ${rest}m` : ''}`;
}

/** What a task is called in a list of hours. */
export function hoursTaskTitle(task: HoursTask): string {
  return task.state === 'deleted' ? 'Deleted task' : task.state === 'hidden' ? "A task you can't open" : task.title ?? '';
}

export const PERIODS = [
  { value: 'this_week', label: 'This week' },
  { value: 'last_week', label: 'Last week' },
  { value: 'this_month', label: 'This month' },
  { value: 'last_month', label: 'Last month' },
  { value: 'dates', label: 'Two dates' },
] as const;
export type Period = (typeof PERIODS)[number]['value'];

export const today = () => dateKeyInUserTimezone(new Date());

/** The first and last day of a period, where `day` is today. A week begins on Sunday, as in the calendar. */
export function periodDays(period: Exclude<Period, 'dates'>, day: string): { from: string; to: string } {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  const key = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
  if (period === 'this_month' || period === 'last_month') {
    const at = period === 'this_month' ? month : month - 1;
    return { from: key(year, at, 1), to: key(year, at + 1, 0) };
  }
  const sunday = date - new Date(`${day}T00:00:00Z`).getUTCDay() - (period === 'last_week' ? 7 : 0);
  return { from: key(year, month, sunday), to: key(year, month, sunday + 6) };
}

export type HoursScope = 'mine' | 'project' | 'everyone';
export type HoursView = { scope: HoursScope; period: Period; from: string; to: string; project: string | null; person: string | null; page: number };

const isDay = (text: string) => yearFirstDate(text) === text && !tooEarly(text);
/** The highest page number the server takes. */
const LAST_PAGE = 999_999;
/** The page an address opens. What it does not say, or says wrong, is my own hours of this week. */
export function hoursView(search: Pick<URLSearchParams, 'get'>, day: string): HoursView {
  const scope = search.get('show');
  const asked = PERIODS.find(({ value }) => value === search.get('period'))?.value ?? 'this_week';
  const [from, to] = [search.get('from') ?? '', search.get('to') ?? ''];
  const typed = asked === 'dates' && isDay(from) && isDay(to);
  const period = asked === 'dates' && !typed ? 'this_week' : asked;
  const page = Number(search.get('page'));
  return {
    scope: scope === 'project' || scope === 'everyone' ? scope : 'mine', period,
    ...(period === 'dates' ? from <= to ? { from, to } : { from: to, to: from } : periodDays(period, day)),
    project: search.get('project'), person: search.get('person'), page: Number.isInteger(page) && page > 0 ? Math.min(page, LAST_PAGE) : 1,
  };
}

export function hoursHref(view: HoursView): string {
  const params = new URLSearchParams();
  if (view.scope !== 'mine') params.set('show', view.scope);
  if (view.period !== 'this_week') params.set('period', view.period);
  if (view.period === 'dates') { params.set('from', view.from); params.set('to', view.to); }
  if (view.project) params.set('project', view.project);
  if (view.person && view.scope !== 'mine') params.set('person', view.person);
  if (view.page > 1) params.set('page', String(view.page));
  return `/tasks/hours${params.size ? `?${params}` : ''}`;
}

/** What the server is asked for: the same for the page and, without the page number, for its file. */
export function hoursQuery(view: HoursView): URLSearchParams {
  const params = new URLSearchParams({ scope: view.scope, from: view.from, to: view.to });
  if (view.project) params.set('project_id', view.project);
  if (view.person && view.scope !== 'mine') params.set('user_id', view.person);
  return params;
}

export const taskHoursPath = (taskId: string) => `/api/time/tasks/${encodeURIComponent(taskId)}`;
export const timeEntryPath = (entryId: string) => `/api/time/entries/${encodeURIComponent(entryId)}`;
/** Days are the person's own: their time zone goes along with what they save. */
export const withZone = (path: string) => `${path}?tz=${encodeURIComponent(getUserTimezone())}`;
