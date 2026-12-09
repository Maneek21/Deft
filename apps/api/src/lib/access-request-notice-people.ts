// Who asked, per reader (owner review (c); lib/document-access-requests.ts).
//
// A reviewer's notice of a request for access stores the requester's id and
// guest flag (`requester_user_id`, `requester_is_guest`), and its attention
// item copies them. The stored rows keep them, but they are given only to a
// reader who can see the requester now, under the people rule (a guest sees
// only the people they share a chat with), as listAccessRequests names them.
// For anyone else both are left out at read time, wherever these notices or
// their items are returned: /api/notifications, the MCP inbox tools, the
// attention reads and their live events, and the notification's live event.
// The Inbox row then reads "A collaborator asked to open …".
import { db } from './db.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';

const REQUESTER_FIELDS = ['requester_user_id', 'requester_is_guest'] as const;

type Row = { org_id: string; user_id: string; metadata: unknown };

function namesRequester(metadata: unknown): metadata is Record<string, unknown> {
  return Boolean(metadata) && typeof metadata === 'object' && !Array.isArray(metadata)
    && REQUESTER_FIELDS.some((field) => Object.hasOwn(metadata as Record<string, unknown>, field));
}

/**
 * `rows` for their readers (each row's `user_id`): a row naming a requester
 * its reader can't see now loses `requester_user_id` and
 * `requester_is_guest`; every other row is returned as it is.
 */
export async function withoutHiddenRequesters<T extends Row>(rows: readonly T[], executor: Pick<typeof db, 'select' | 'execute'> = db): Promise<T[]> {
  if (!rows.some((row) => namesRequester(row.metadata))) return [...rows];
  const visibleTo = new Map<string, ReadonlySet<string> | null>();
  const out: T[] = [];
  for (const row of rows) {
    if (!namesRequester(row.metadata)) {
      out.push(row);
      continue;
    }
    const reader = `${row.org_id}\u0000${row.user_id}`;
    if (!visibleTo.has(reader)) visibleTo.set(reader, await visiblePersonIds(await peopleViewer(row.org_id, row.user_id, executor), executor));
    const requester = row.metadata.requester_user_id;
    if (typeof requester === 'string' && canSeePerson(visibleTo.get(reader)!, requester)) {
      out.push(row);
      continue;
    }
    const metadata = { ...row.metadata };
    for (const field of REQUESTER_FIELDS) delete metadata[field];
    out.push({ ...row, metadata });
  }
  return out;
}
