import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { projects, tasks } from '@deft/db/schema';
import type { db } from './db.js';
import { projectVisibleToAudienceSql, roomReadableByAudienceSql, taskVisibleToAudienceSql, type DeftyAudience } from './defty-audience.js';

type Action = { id: string; action: string; params: unknown; result: unknown };

/** The keys under which an action names a task (by its id or by its key, `WEB-12`), a project and a room. */
const TASK_KEYS = ['task_id', 'resolved_task_id', 'task_identifier', 'source_task_id', 'target_task_id', 'source_task_identifier', 'target_task_identifier'];
const PROJECT_KEYS = ['resolved_project_id', 'project_id'];
const ROOM_KEYS = ['resolved_space_id', 'space_id'];
/** Said by a task or a room, so never without knowing which. */
const SAID_BY_PLACE: ReadonlySet<string> = new Set(['create_task', 'task_create', 'task_update', 'update_task_status', 'assign_task', 'comment_on_task', 'set_due_date',
  'add_dependency', 'post_message']);
/** Their lines name nothing in a room (agent-action-confirmation.ts), but may need what was done: a time, a count, a link. */
const SAID_WITHOUT_NAMES: ReadonlySet<string> = new Set(['create_reminder', 'app_reminder_propose', 'link_decision_to_tasks', 'mark_decision_implemented', 'post_thread_reply',
  'wiki_write', 'add_knowledge', 'note_to_wiki', 'create_note', 'create_document', 'comment_on_document', 'edit_document', 'write_canvas']);

function namesUnder(keys: readonly string[], ...fields: unknown[]): string[] {
  return fields.flatMap((field) => (field && typeof field === 'object' ? keys.map((key) => (field as Record<string, unknown>)[key]) : []))
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
}

/**
 * Which of Defty's `actions` the line in a room may say with what they hold:
 * one of a task or a message when everybody who reads the room can open all
 * that it names, and one whose line names nothing. Any other, such as one of
 * an app, is said by its kind. So is who got a task where a guest reads
 * along: a guest may see the task and not the person.
 */
export async function actionsNamedToAll(tx: Pick<typeof db, 'select' | 'execute'>, audience: DeftyAudience, actions: readonly Action[]): Promise<Set<string>> {
  if (!audience.shared) return new Set(actions.map(({ id }) => id));
  const named = actions.map((row) => ({
    id: row.id,
    action: row.action,
    tasks: namesUnder(TASK_KEYS, row.params, row.result),
    projects: namesUnder(PROJECT_KEYS, row.params, row.result),
    rooms: row.action === 'post_message' ? namesUnder(ROOM_KEYS, row.params, row.result) : [],
  }));
  const allOpen = async (names: string[], read: (names: string[]) => Promise<Array<{ id: string; key?: string; open: boolean }>>) => {
    const found = names.length > 0 ? await read([...new Set(names)]) : [];
    return (name: string) => {
      const meant = found.filter(({ id, key }) => id === name || key === name);
      return meant.length > 0 && meant.every(({ open }) => open);
    };
  };
  const taskOpen = await allOpen(named.flatMap((row) => row.tasks), (names) => {
    const keys = names.flatMap((name): SQL[] => {
      const [, prefix, number] = /^(.+)-(\d{1,9})$/.exec(name) ?? [];
      return prefix ? [and(eq(projects.prefix, prefix), eq(tasks.number, Number(number)))!] : [];
    });
    return tx.select({ id: tasks.id, key: sql<string>`${projects.prefix} || '-' || ${tasks.number}`, open: sql<boolean>`${taskVisibleToAudienceSql(audience)}` })
      .from(tasks).innerJoin(projects, eq(projects.id, tasks.project_id))
      .where(and(eq(tasks.org_id, audience.orgId), or(inArray(tasks.id, names), ...keys)));
  });
  const projectOpen = await allOpen(named.flatMap((row) => row.projects), (names) => tx.select({ id: projects.id, open: sql<boolean>`${projectVisibleToAudienceSql(audience)}` })
    .from(projects).where(and(eq(projects.org_id, audience.orgId), inArray(projects.id, names))));
  const roomOpen = await allOpen(named.flatMap((row) => row.rooms), async (names) => (await tx.execute(sql`SELECT named.id, ${roomReadableByAudienceSql(audience, sql.raw('named.id'), sql`${audience.orgId}`)} AS open
    FROM unnest(${sql.param(names)}::text[]) named(id)`)).rows as Array<{ id: string; open: boolean }>);
  const guests = audience.narrowReaderIds.length > 0;
  return new Set(named.filter((row) => SAID_WITHOUT_NAMES.has(row.action) || (SAID_BY_PLACE.has(row.action) && !(guests && row.action === 'assign_task')
    && row.tasks.length + row.projects.length + row.rooms.length > 0
    && row.tasks.every(taskOpen) && row.projects.every(projectOpen) && row.rooms.every(roomOpen))).map(({ id }) => id));
}
