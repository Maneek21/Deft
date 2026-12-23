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

export function signOffDay(at: string, now = new Date()): string {
  const day = new Date(at);
  return day.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(day.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

const CHANGED: Record<NonNullable<SignOff['changed']>, string> = {
  text: 'Changed since.',
  file_newer: 'Changed since: there is a newer version of the file.',
  file_gone: 'Changed since: the file is no longer on this task.',
};
export const changedText = (request: SignOff) => (request.changed ? CHANGED[request.changed] : null);

/** One sentence for where the current request stands. */
export function signOffHeadline(request: SignOff, now = new Date()): string {
  if (request.status === 'signed_off') return `Signed off by ${request.person.name} on ${signOffDay(request.closed_at!, now)}.`;
  if (request.status === 'changes_wanted') return `${request.person.name} asked for changes on ${signOffDay(request.closed_at!, now)}.`;
  return request.changed ? `${request.person.name} was asked to sign off on ${signOffDay(request.asked_at, now)}.` : `Waiting for ${request.person.name} to sign off.`;
}

type NamedFile = { id: string; filename: string; created_at: string };
/** The files that can be asked about: of files with the same name, the newest. */
export function filesToAsk<T extends NamedFile>(files: readonly T[]): T[] {
  const newest = new Map<string, T>();
  for (const file of files) {
    const name = file.filename.toLowerCase();
    const known = newest.get(name);
    if (!known || Date.parse(file.created_at) >= Date.parse(known.created_at)) newest.set(name, file);
  }
  return files.filter((file) => newest.get(file.filename.toLowerCase()) === file);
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
