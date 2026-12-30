import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { projects, spaceMembers, spaces, tasks, users } from '@deft/db/schema';
import { captureSourceUserId } from './agent-action-requester.js';
import type { db } from './db.js';
import { DEFTY_EMAIL } from './defty-identity.js';
import { projectUpdatesVisibleToAudienceSql, projectVisibleToAudienceSql, roomReadableByAudienceSql, taskVisibleToAudienceSql, type DeftyAudience } from './defty-audience.js';

type Action = { id: string; action: string; params: unknown; result: unknown; approval_status: string; error?: string | null };

/** The keys under which an action names a task (by its id or by its key, `WEB-12`), a project and a room. */
const TASK_KEYS = ['task_id', 'resolved_task_id', 'task_identifier', 'identifier', 'source_task_id', 'target_task_id', 'source_task_identifier', 'target_task_identifier'];
const PROJECT_KEYS = ['resolved_project_id', 'project_id'];
const ROOM_KEYS = ['resolved_space_id', 'space_id'];
/** Said by a task, so never without knowing which. */
const SAID_BY_TASK: ReadonlySet<string> = new Set(['create_task', 'task_create', 'task_update', 'update_task_status', 'assign_task', 'comment_on_task', 'set_due_date',
  'set_priority', 'add_label', 'add_dependency']);
/** Once done, their lines name nothing in a room (agent-action-confirmation.ts), but may need what was done: a time, a count, a link. */
const SAID_WITHOUT_NAMES: ReadonlySet<string> = new Set(['create_reminder', 'app_reminder_propose', 'link_decision_to_tasks', 'mark_decision_implemented', 'post_thread_reply',
  'wiki_write', 'add_knowledge', 'note_to_wiki', 'create_note', 'create_document', 'comment_on_document', 'edit_document', 'write_canvas']);

function namesUnder(keys: readonly string[], ...fields: unknown[]): string[] {
  return fields.flatMap((field) => (field && typeof field === 'object' ? keys.map((key) => (field as Record<string, unknown>)[key]) : []))
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
}

/**
 * Whether the conversation is one person's own, so that nobody else reads the
 * line: with Defty, or with the agent that proposed all of `actions`, and that
 * person asked for all of them. An agent's proposal is asked for by who wrote
 * the message it cites, and one that Defty makes unasked by who wrote what it
 * is about. Either is kept under the account that made it.
 */
export async function isOwnChat(tx: Pick<typeof db, 'select'>, orgId: string, message: { space_id: string; user_id: string },
  actions: ReadonlyArray<{ user_id: string; agent_employee_id: string | null; source: string | null; params: unknown }>): Promise<boolean> {
  const members = await tx.select({
    id: users.id,
    person: sql<boolean>`(${users.kind} = 'human' AND NOT ${users.is_agent})`,
    defty: sql<boolean>`(${users.email} = ${DEFTY_EMAIL})`,
    // An agent reads through its employees, which can share one account.
    employees: sql<string[]>`ARRAY(SELECT reader.id FROM agent_employees reader
      WHERE reader.user_id = ${users.id} AND reader.org_id = ${orgId} AND reader.is_active AND NOT reader.is_deleted)`,
  }).from(spaceMembers).innerJoin(users, eq(users.id, spaceMembers.user_id)).where(eq(spaceMembers.space_id, message.space_id));
  const people = members.filter((member) => member.person).map((member) => member.id);
  const asker = (row: (typeof actions)[number]) => captureSourceUserId(row) ?? (row.agent_employee_id && !people.includes(row.user_id) ? message.user_id : row.user_id);
  return people.length === 1 && actions.every((row) => asker(row) === people[0])
    && members.every((member) => member.person || member.defty || member.employees.every((id) => actions.every((row) => row.agent_employee_id === id)));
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
  const named = actions.map((row) => ({ ...row, done: row.approval_status === 'approved' && !row.error })).map((row) => ({
    id: row.id,
    action: row.action,
    tasks: namesUnder(TASK_KEYS, row.params, row.result),
    projects: namesUnder(PROJECT_KEYS, row.params, row.result),
    rooms: row.action === 'post_message' ? namesUnder(ROOM_KEYS, row.params, row.result) : [],
    // The line says a room by its name (summarizeConfirmedAction), so that has to be the name of the one it was posted in.
    roomSaid: [...namesUnder(['space'], row.result), ...namesUnder(['space_name'], row.params)].slice(0, 1).map((name) => name.replace(/^#/, '')),
    done: row.done,
    // A new task that isn't there: declined, or it failed.
    unmade: (row.action === 'create_task' || row.action === 'task_create') && (!row.done || namesUnder(TASK_KEYS, row.result).length === 0),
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
  const openProjects = (open: SQL) => (names: string[]) => tx.select({ id: projects.id, open: sql<boolean>`${open}` })
    .from(projects).where(and(eq(projects.org_id, audience.orgId), inArray(projects.id, names)));
  const projectOpen = await allOpen(named.flatMap((row) => (row.unmade ? [] : row.projects)), openProjects(projectVisibleToAudienceSql(audience)));
  // A guest who sees a project only through a task of theirs opens no other task of it, so none that was only asked for.
  const projectTasksOpen = await allOpen(named.flatMap((row) => (row.unmade ? row.projects : [])), openProjects(projectUpdatesVisibleToAudienceSql(audience)));
  const roomOpen = await allOpen(named.flatMap((row) => row.rooms), (names) => tx.select({ id: spaces.id, key: spaces.name, open: sql<boolean>`${roomReadableByAudienceSql(audience, sql`${spaces.id}`, sql`${audience.orgId}`)}` })
    .from(spaces).where(and(eq(spaces.org_id, audience.orgId), inArray(spaces.id, names))));
  const guests = audience.narrowReaderIds.length > 0;
  return new Set(named.filter((row) => {
    if (SAID_WITHOUT_NAMES.has(row.action)) return row.done;
    if (row.action === 'post_message') return row.done && row.rooms.length > 0 && [...row.rooms, ...row.roomSaid].every(roomOpen);
    return SAID_BY_TASK.has(row.action) && !(guests && row.action === 'assign_task') && (row.unmade ? row.projects : row.tasks).length > 0
      && row.tasks.every(taskOpen) && row.projects.every(row.unmade ? projectTasksOpen : projectOpen);
  }).map(({ id }) => id));
}
