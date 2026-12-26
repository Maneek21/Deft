import { dateKeyInUserTimezone, formatFullDate, formatShortDate } from './time';

export type SignOffMark = { state: 'waiting' | 'signed_off' | 'changes_wanted' | 'changed'; person_name: string };

type Person = { id: string; name: string };
export type SignOff = {
  id: string;
  status: 'waiting' | 'signed_off' | 'changes_wanted' | 'taken_back' | 'replaced';
  /** The file asked about, or a hash of the title and description. An answer names it. */
  version: string;
  /** What is different now from what was asked about. */
  changed: 'text' | 'file_newer' | 'file_gone' | null;
  person: Person;
  asked_by: Person;
  file: { id: string | null; name: string } | null;
  note: string | null;
  comment: string | null;
  asked_at: string;
  closed_at: string | null;
  person_unavailable: boolean;
  can_answer: boolean;
  can_take_back: boolean;
};

/** What the task shows now: the last request that was not taken back or replaced. */
export function currentSignOff(requests: readonly SignOff[]): SignOff | null {
  return requests.filter((request) => request.status !== 'taken_back' && request.status !== 'replaced').at(-1) ?? null;
}

/** The mark of a task with these requests, as the lists get it from the server. */
export function signOffMarkOf(requests: readonly SignOff[]): SignOffMark | null {
  const current = currentSignOff(requests);
  return current && { state: current.changed ? 'changed' : current.status as SignOffMark['state'], person_name: current.person.name };
}

/** The day in the reader's time zone, with the year when it is another one there. */
export function signOffDay(at: string, now = new Date()): string {
  const year = (time: string | Date) => dateKeyInUserTimezone(time).slice(0, 4);
  return year(at) === year(now) ? formatShortDate(at) : formatFullDate(at);
}

const CHANGED: Record<NonNullable<SignOff['changed']>, string> = {
  text: 'Changed since.',
  file_newer: 'Changed since: there is a newer version of the file.',
  file_gone: 'Changed since: the file can no longer be opened.',
};
export const changedText = (request: SignOff) => (request.changed ? CHANGED[request.changed] : null);

/** One sentence for where the current request stands. */
export function signOffHeadline(request: SignOff, now = new Date()): string {
  if (request.status === 'signed_off') return `Signed off by ${request.person.name} on ${signOffDay(request.closed_at!, now)}.`;
  if (request.status === 'changes_wanted') return `${request.person.name} asked for changes on ${signOffDay(request.closed_at!, now)}.`;
  return request.changed || request.person_unavailable ? `${request.person.name} was asked to sign off on ${signOffDay(request.asked_at, now)}.` : `Waiting for ${request.person.name} to sign off.`;
}

type NamedFile = { id: string; filename: string; created_at: string; refused?: boolean };
/**
 * The files that can be asked about: none that Deft refuses to open, and of
 * files with the same name the newest, by time and then by id, as the server
 * has it (newerFileSql).
 */
export function filesToAsk<T extends NamedFile>(files: readonly T[]): T[] {
  const newest = new Map<string, T>();
  const later = (one: T, other: T) => (Date.parse(one.created_at) - Date.parse(other.created_at) || (one.id > other.id ? 1 : -1)) > 0;
  const open = files.filter((file) => !file.refused);
  for (const file of open) {
    const name = file.filename.toLowerCase();
    const known = newest.get(name);
    if (!known || later(file, known)) newest.set(name, file);
  }
  return open.filter((file) => newest.get(file.filename.toLowerCase()) === file);
}

/** The activity of a sign-off in words, or null for any other activity. `about` is what the entry names: who was asked, and the file. */
export function signOffActivityText(action: string | undefined, about: string | null | undefined): string | null {
  switch (action) {
    case 'sign_off_asked': return `asked for sign-off from ${about ?? 'somebody'}`;
    case 'signed_off': return about ? `signed off ${about}` : 'signed off this task';
    case 'sign_off_changes_wanted': return about ? `asked for changes to ${about}` : 'asked for changes to this task';
    case 'sign_off_taken_back': return `took back the request for sign-off from ${about ?? 'somebody'}`;
    default: return null;
  }
}
