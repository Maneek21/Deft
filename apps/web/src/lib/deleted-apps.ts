// Deleting an app for good and bringing it back, for owners and admins (/api/module-installations).
import { formatFullDate } from './time';

export const DELETED_APPS_PATH = '/api/module-installations/deleted';
export const APP_RESTORE_DAYS = 30;
/** Where Settings > Apps lists what can be brought back. */
export const RECENTLY_DELETED_ID = 'recently-deleted';

export type DeletedApp = {
  id: string;
  name: string;
  slug: string;
  deleted_at: string;
  deleted_by: { id: string; name: string } | null;
  erase_on: string;
};

export type AppDeletion = {
  app: { id: string; name: string; slug: string; active_version_id: string | null; enabled: boolean };
  counts: { records: number; archived_records: number; linked_tasks: number; links_from_other_apps: number; reminders: number; waiting_requests: number };
  blocked: { code: string; message: string } | null;
};

/** What goes with the app, a line for each count that is not zero. */
export function deletionLines(counts: AppDeletion['counts']): string[] {
  const line = (count: number, one: string, many: string) => (count > 0 ? [`${count.toLocaleString('en-US')} ${count === 1 ? one : many}`] : []);
  return [
    ...line(counts.records, 'record', 'records'),
    ...line(counts.archived_records, 'archived record', 'archived records'),
    ...line(counts.linked_tasks, 'linked task (it stays)', 'linked tasks (they stay)'),
    ...line(counts.links_from_other_apps, 'link from another app', 'links from other apps'),
    ...line(counts.reminders, 'reminder', 'reminders'),
    ...line(counts.waiting_requests, 'request that waits for approval', 'requests that wait for approval'),
  ];
}

export const nameMatches = (typed: string, name: string) => typed.trim() !== '' && typed.trim().normalize('NFC') === name.trim().normalize('NFC');

/** The clean-up runs once a day, so the exact day an app is erased is not known. */
export function bringBackUntilText(eraseOn: string, now = Date.now()): string {
  return new Date(eraseOn).getTime() <= now ? 'Will be erased soon' : `You can bring it back until ${formatFullDate(eraseOn)}`;
}

export function broughtBackText(name: string, enabled: boolean): string {
  return `“${name}” is back${enabled ? '' : ' and still turned off'}. Agents have no access to it yet.`;
}

/** What to say when the app was not deleted. */
export function deleteFailureText(answer: { code?: string; refused: boolean; reason: string; answered: boolean }): string {
  if (!answer.answered) return 'There was no answer from the server. Check your connection and try again.';
  if (answer.code === 'MODULE_DELETE_NAME_MISMATCH') return 'The name does not match. Type it exactly as it is shown.';
  if (answer.code === 'MODULE_CHANGED') return 'The app was changed in the meantime. This is how it is now. Type the name again to delete it.';
  if (answer.code === 'MODULE_NOT_FOUND') return 'This app is not there any more. Look under Recently deleted.';
  if (answer.refused) return 'You are not allowed to delete apps any more. Ask an owner or an admin.';
  return answer.reason;
}
