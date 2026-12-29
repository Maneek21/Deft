// Whether a guest of the workspace can read the place a waiting action posts
// in, for its approval card. Each place is asked by its own rule of who may
// see it; the answer decides no permission.
import { sql, type SQL } from 'drizzle-orm';
import { orgMembers, projects, spaceMembers, tasks, users } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { db } from './db.js';
import { visibleDocumentIdSql } from './document-access-sql.js';
import { projectAliasColumns, readsProjectUpdatesSql } from './project-visibility.js';
import { taskAliasColumns, visibleTaskSql } from './task-visibility.js';

/**
 * A room, a task or document that gets a comment, or the project a task is made
 * in. `assignee`: who has the task once the comment is there, null for nobody.
 */
export type PostingPlace = { kind: 'space' | 'document' | 'project'; id: string } | { kind: 'task'; id: string; assignee?: string | null };

export const placeKey = (place: PostingPlace) =>
  JSON.stringify([place.kind, place.id, ...(place.kind === 'task' && place.assignee !== undefined ? [place.assignee] : [])]);

/** The active guests of the workspace: the name of each by their id. */
export async function activeGuests(orgId: string): Promise<Map<string, string>> {
  const found = await db.execute<{ id: string; name: string }>(sql`SELECT person.id, person.name
    FROM ${orgMembers} guest JOIN ${users} person ON person.id = guest.user_id WHERE ${activeGuest(orgId)}`);
  return new Map(found.rows.map(({ id, name }) => [id, name]));
}

/** The keys of the places at least one active guest can read. */
export async function placesGuestsRead(orgId: string, places: readonly PostingPlace[], reader: Pick<typeof db, 'execute'> = db): Promise<Set<string>> {
  type Other = Exclude<PostingPlace['kind'], 'task'>;
  const idsOf = (kind: Other) => [...new Set(places.filter((place) => place.kind === kind).map((place) => place.id))];
  const read = async (kind: Other, table: SQL, sees: SQL) => {
    const ids = idsOf(kind);
    if (ids.length === 0) return [];
    const found = await reader.execute<{ id: string }>(sql`SELECT place.id FROM ${table} place
      WHERE place.org_id = ${orgId} AND place.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
        AND EXISTS (SELECT 1 FROM ${orgMembers} guest WHERE ${activeGuest(orgId)} AND ${sees})`);
    return found.rows.map((row) => placeKey({ kind, id: row.id }));
  };
  const guest = sql`guest.user_id`;
  const readTasks = async () => {
    const asked = new Map(places.flatMap((place) => place.kind === 'task' ? [[placeKey(place), place]] : []));
    if (asked.size === 0) return [];
    const found = await reader.execute<{ key: string }>(sql`SELECT asked.key FROM (VALUES ${sql.join([...asked].map(([key, task]) =>
      sql`(${key}::text, ${task.id}::text, ${task.assignee !== undefined}::boolean, ${task.assignee ?? null}::text)`), sql`, `)}) asked(key, id, changes, assignee)
      JOIN ${tasks} place ON place.id = asked.id AND place.org_id = ${orgId}
      WHERE EXISTS (SELECT 1 FROM ${orgMembers} guest WHERE ${activeGuest(orgId)} AND ${visibleTaskSql(guest, {
        ...taskAliasColumns('place'), assigneeId: sql`(CASE WHEN asked.changes THEN asked.assignee ELSE place.assignee_id END)`,
      })})`);
    return found.rows.map((row) => row.key);
  };
  return new Set((await Promise.all([
    read('space', sql`spaces`, sql`EXISTS (SELECT 1 FROM ${spaceMembers} seat WHERE seat.space_id = place.id AND seat.user_id = ${guest})`),
    readTasks(),
    read('document', sql`${documents}`, visibleDocumentIdSql(guest, orgId, sql`place.id`)),
    read('project', sql`${projects}`, readsProjectUpdatesSql(guest, projectAliasColumns('place'))),
  ])).flat());
}

const activeGuest = (orgId: string) => sql`guest.org_id = ${orgId} AND guest.role = 'guest' AND guest.is_active = true`;
