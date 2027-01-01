// How a project is doing: updates of On track, At risk or Off track with a
// note (project_updates, upgrade 0.3.0-preview.172.12). The newest one that
// is not deleted is the project's mark.
//
// - Read: owners, admins, members and agents, and a guest only in a project
//   linked to one of their rooms or that they lead (lib/project-visibility.ts
//   readsProjectUpdatesSql), archived projects too. Any other guest gets the
//   answers of a project without updates. A guest reads the name of a writer
//   they share no room with as "A collaborator".
// - Post: an active owner or admin, or the active member who leads the
//   project; never a guest or an agent, and not on an archived project.
// - Correct: the writer, while they may post there. The time it was posted
//   stays, so a correction does not make it newer.
// - Delete: the writer (the same way), and any owner or admin, on an archived
//   project too.
//
// The role and the lead are read from the database and locked in the
// transaction of the write, so a change beside it cannot slip through.
// Nobody is told of an update; a mention in its note tells people as one in
// a task comment does, and only those who can read it. An agent named there
// is not started.
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agentEmployees, orgMembers, projects, users } from '@deft/db/schema';
import { projectUpdates } from '@deft/db/project-updates';
import {
  extractNativeMentions, isProjectNoteTooLong, PROJECT_HEALTH, PROJECT_HEALTH_LABELS, PROJECT_NOTE_TOO_LONG_ERROR,
  projectNoteTokens, projectUpdateAgeDays, stripNativeMentionAtoms, type ProjectHealth,
} from '@deft/shared';
import { hasTaskDescription } from '@deft/shared/rich-text';
import { z } from 'zod';
import { conversationText } from './conversation-text.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { peopleVisibleToAudience, projectUpdatesVisibleToAudienceSql, type DeftyAudience } from './defty-audience.js';
import { postgresTextSchema } from './input-text.js';
import { mentionPreviewTexts } from './mention-preview-text.js';
import { refsForEveryKey } from './agent-document-access.js';
import { nativeCreateWithExecutor, NativeCreateError } from './native-create.js';
import { resolveNativeMentions } from './native-mentions.js';
import { emitVisibleNotification } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { canSeePerson, noticeSenderName, peopleViewer, personVisibleSql, visiblePersonIds, type PeopleViewer } from './people-visibility.js';
import { plainMentionIds } from './plain-mentions.js';
import { toPlainText } from './plain-text.js';
import { canManageProjectLifecycle } from './project-lifecycle.js';
import { readsListedProjectUpdatesSql, readsProjectUpdatesSql, visibleProjectSql } from './project-visibility.js';

export const projectUpdateSchema = z.strictObject({ health: z.enum(PROJECT_HEALTH), note: postgresTextSchema.default('') });
export type ProjectUpdateInput = z.infer<typeof projectUpdateSchema>;

type Actor = { orgId: string; userId: string };
type Reader = Pick<typeof db, 'select' | 'execute'>;
const PAGE = 20;

const NOT_FOUND = () => new NativeCreateError('Project not found', 'NOT_FOUND', 404);
const NO_UPDATE = () => new NativeCreateError('Update not found', 'NOT_FOUND', 404);
const refused = (what: string) => new NativeCreateError(what, 'FORBIDDEN', 403);
const archivedProject = (what: string) => new NativeCreateError(`This project is archived and ${what}`, 'PROJECT_ARCHIVED', 409);

type Access = {
  name: string; archived: boolean; /** May read the updates. */ reads: boolean;
  /** May post here, were it not archived. */ writes: boolean; /** Owner or admin. */ manages: boolean;
};

/** What `actor` may do with the updates of a project they can open, or null when they can't open it. */
async function accessTo(tx: Reader, actor: Actor, projectId: string, lock = false): Promise<Access | null> {
  if (lock) {
    // The person before the project, as removing somebody does (lib/membership-guard.ts), so the two never wait on each other.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, actor.userId)).for('key share');
    await tx.select({ id: orgMembers.id }).from(orgMembers).where(and(eq(orgMembers.org_id, actor.orgId), eq(orgMembers.user_id, actor.userId))).for('share');
  }
  const query = tx.select({ name: projects.name, archived: projects.is_archived, lead: projects.lead_id, role: orgMembers.role, kind: users.kind,
    reads: readsProjectUpdatesSql(actor.userId),
    employee: sql<boolean>`EXISTS (SELECT 1 FROM ${agentEmployees} WHERE ${agentEmployees.user_id} = ${users.id} AND ${agentEmployees.org_id} = ${actor.orgId})` })
    .from(projects)
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, projects.org_id), eq(orgMembers.user_id, actor.userId), eq(orgMembers.is_active, true)))
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId), eq(projects.is_deleted, false), visibleProjectSql(actor.userId)))
    .limit(1);
  const [row] = await (lock ? query.for('share', { of: [projects, orgMembers] }) : query);
  if (!row) return null;
  const person = row.kind === 'human' && !row.employee;
  return {
    name: row.name, archived: row.archived, reads: row.reads,
    writes: person && canManageProjectLifecycle(row.role, actor.userId, row.lead),
    manages: person && (row.role === 'owner' || row.role === 'admin'),
  };
}

/** The note as it is kept: nothing when nothing is written in it. */
function keptNote(note: string): string {
  if (!hasTaskDescription(note)) return '';
  if (isProjectNoteTooLong(note)) throw new NativeCreateError(PROJECT_NOTE_TOO_LONG_ERROR, 'TEXT_TOO_LONG', 400);
  extractNativeMentions(note); // Refuses more than a comment may hold.
  return note;
}

const columns = {
  id: projectUpdates.id, health: projectUpdates.health, note: projectUpdates.note, author_id: projectUpdates.author_id,
  edited_at: projectUpdates.edited_at, created_at: projectUpdates.created_at, author_name: users.name,
};
/** The updates of the project, deleted ones too: none for somebody who may not read them. */
const kept = (access: Access, orgId: string, projectId: string) =>
  and(eq(projectUpdates.org_id, orgId), eq(projectUpdates.project_id, projectId), access.reads ? undefined : sql`false`);
const live = (access: Access, orgId: string, projectId: string) => and(kept(access, orgId, projectId), isNull(projectUpdates.deleted_at));

export type ProjectUpdateView = {
  id: string; health: ProjectHealth; note: string; author_id: string | null; author_name: string; author_avatar: string | null;
  edited: boolean; created_at: Date; can_edit: boolean; can_delete: boolean;
};
type StoredView = { id: string; health: ProjectHealth; note: string; author_id: string; author_name: string; edited_at: Date | null; created_at: Date };

async function viewsFor(tx: Reader, actor: Actor, access: Access, rows: StoredView[]): Promise<ProjectUpdateView[]> {
  const visible = await visiblePersonIds(await peopleViewer(actor.orgId, actor.userId, tx), tx);
  return rows.map((row) => {
    const seen = canSeePerson(visible, row.author_id);
    const own = row.author_id === actor.userId && access.writes && !access.archived;
    return {
      id: row.id, health: row.health, note: row.note, created_at: row.created_at, edited: row.edited_at !== null,
      author_id: seen ? row.author_id : null, author_name: seen ? row.author_name : 'A collaborator', author_avatar: null,
      can_edit: own, can_delete: own || access.manages,
    };
  });
}

/** A page of a project's updates, newest first, and whether the reader may post one. */
export async function projectUpdatesPage(actor: Actor, projectId: string, cursor?: string) {
  return db.transaction(async (tx) => {
    const access = await accessTo(tx, actor, projectId);
    if (!access) throw NOT_FOUND();
    let after;
    if (cursor) {
      // One that was deleted meanwhile still says where the page starts.
      const [from] = await tx.select({ id: projectUpdates.id }).from(projectUpdates)
        .where(and(kept(access, actor.orgId, projectId), eq(projectUpdates.id, cursor))).limit(1);
      if (!from) throw new NativeCreateError('Invalid cursor', 'VALIDATION_ERROR', 400);
      after = sql`(${projectUpdates.created_at}, ${projectUpdates.id}) < (SELECT page_start.created_at, page_start.id FROM project_updates page_start
        WHERE page_start.id = ${from.id} AND page_start.org_id = ${actor.orgId})`;
    }
    const rows = await tx.select(columns).from(projectUpdates).innerJoin(users, eq(users.id, projectUpdates.author_id))
      .where(and(live(access, actor.orgId, projectId), after)).orderBy(desc(projectUpdates.created_at), desc(projectUpdates.id)).limit(PAGE + 1);
    const page = rows.slice(0, PAGE);
    return {
      updates: await viewsFor(tx, actor, access, page),
      next_cursor: rows.length > PAGE ? page[PAGE - 1]!.id : null,
      can_post: access.writes && !access.archived,
      archived: access.archived,
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

/** The newest update of the project beside it in the query (a lateral join): one look-up in project_updates_project_idx. */
const newestUpdate = (orgId: string) => db.select().from(projectUpdates)
  .where(and(eq(projectUpdates.org_id, orgId), eq(projectUpdates.project_id, projects.id), isNull(projectUpdates.deleted_at)))
  .orderBy(desc(projectUpdates.created_at), desc(projectUpdates.id)).limit(1).as('newest_update');

/** The mark of every project whose updates the reader may read that has one and is not archived. */
export async function projectHealthMarks(actor: Actor) {
  const newest = newestUpdate(actor.orgId);
  return db.select({ project_id: projects.id, health: newest.health, created_at: newest.created_at, edited_at: newest.edited_at }).from(projects)
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, projects.org_id), eq(orgMembers.user_id, actor.userId), eq(orgMembers.is_active, true)))
    .innerJoinLateral(newest, sql`true`)
    .where(and(eq(projects.org_id, actor.orgId), eq(projects.is_deleted, false), eq(projects.is_archived, false), readsListedProjectUpdatesSql(actor.userId, actor.orgId)));
}

/**
 * The newest update of each project in a list of the projects `viewer` can
 * open: join `newest` on `on` and its writer on `writer`, select `columns`
 * under one name and hand them to `of`. The rules are those of a project's
 * own page of updates: only an active member reads them or may post one, and
 * a guest reads them only where readsProjectUpdatesSql says so.
 */
export function newestProjectUpdates(viewer: PeopleViewer) {
  const newest = newestUpdate(viewer.orgId);
  // It names no column of the statement around it, so PostgreSQL works it out once.
  const seat = sql`FROM org_members updates_member JOIN users updates_reader ON updates_reader.id = updates_member.user_id
    WHERE updates_member.org_id = ${viewer.orgId} AND updates_member.user_id = ${viewer.userId} AND updates_member.is_active = true`;
  const personRole = sql<string | null>`(SELECT updates_member.role::text ${seat} AND updates_reader.kind = 'human'
    AND NOT EXISTS (SELECT 1 FROM agent_employees updates_employee WHERE updates_employee.user_id = updates_reader.id AND updates_employee.org_id = ${viewer.orgId}))`;
  return {
    newest, on: sql`(SELECT true ${seat}) AND ${readsListedProjectUpdatesSql(viewer.userId, viewer.orgId)}`, writer: eq(users.id, newest.author_id),
    columns: {
      id: newest.id, health: newest.health, note: newest.note, created_at: newest.created_at, edited_at: newest.edited_at,
      author_id: newest.author_id, author_name: users.name, author_seen: sql<boolean>`${personVisibleSql(viewer, newest.author_id)}`,
      person_role: personRole,
    },
    of: ({ author_seen, person_role, ...row }: NewestRow, project: { lead_id: string | null; is_archived: boolean }) => ({
      newest_update: row.id === null ? null : {
        ...row, author_id: author_seen ? row.author_id : null, author_name: author_seen ? row.author_name : 'A collaborator',
      },
      can_post_update: !project.is_archived && canManageProjectLifecycle(person_role, viewer.userId, project.lead_id),
    }),
  };
}
type NewestRow = {
  id: string | null; health: ProjectHealth | null; note: string | null; created_at: Date | null; edited_at: Date | null;
  author_id: string | null; author_name: string | null; author_seen: boolean; person_role: string | null;
};

async function viewOf(tx: CoreDatabaseTransaction, actor: Actor, access: Access, projectId: string, id: string): Promise<ProjectUpdateView | undefined> {
  const rows = await tx.select(columns).from(projectUpdates).innerJoin(users, eq(users.id, projectUpdates.author_id))
    .where(and(live(access, actor.orgId, projectId), eq(projectUpdates.id, id))).limit(1);
  return (await viewsFor(tx, actor, access, rows))[0];
}

/** Posts an update. The same Idempotency-Key and input post it once. */
export async function postProjectUpdate(actor: Actor, projectId: string, input: ProjectUpdateInput, key?: string) {
  const note = keptNote(input.note);
  const made = await db.transaction(async (tx) => {
    const access = await accessTo(tx, actor, projectId, true);
    if (!access) throw NOT_FOUND();
    if (!access.writes) throw refused('Only the project lead, an owner or an admin can post an update');
    if (access.archived) throw archivedProject('takes no new updates');
    const { value, replayed } = await nativeCreateWithExecutor(tx, {
      orgId: actor.orgId, userId: actor.userId, operation: 'project.update', key, payload: { project_id: projectId, health: input.health, note },
      create: async (inner) => {
        const [row] = await inner.insert(projectUpdates)
          .values({ org_id: actor.orgId, project_id: projectId, author_id: actor.userId, health: input.health, note }).returning({ id: projectUpdates.id });
        return (await viewOf(inner, actor, access, projectId, row!.id))!;
      },
      replay: (inner, id) => viewOf(inner, actor, access, projectId, id),
    });
    return { update: value, replayed, projectName: access.name };
  });
  if (!made.replayed) await tellMentioned(actor, projectId, made.projectName, made.update.id, note, '');
  return { update: made.update, replayed: made.replayed };
}

/** The update `id`, locked, for whoever may change it. */
async function lockedUpdate(tx: CoreDatabaseTransaction, actor: Actor, projectId: string, id: string) {
  const access = await accessTo(tx, actor, projectId, true);
  if (!access) throw NOT_FOUND();
  const [row] = await tx.select().from(projectUpdates).where(and(live(access, actor.orgId, projectId), eq(projectUpdates.id, id))).limit(1).for('update');
  if (!row) throw NO_UPDATE();
  return { access, row, own: row.author_id === actor.userId && access.writes };
}

export async function correctProjectUpdate(actor: Actor, projectId: string, id: string, input: ProjectUpdateInput): Promise<ProjectUpdateView> {
  const note = keptNote(input.note);
  const done = await db.transaction(async (tx) => {
    const { access, row, own } = await lockedUpdate(tx, actor, projectId, id);
    if (!own) throw refused('Only the person who wrote an update can correct it, while they can post one here');
    if (access.archived) throw archivedProject('its updates can no longer be corrected');
    if (row.health !== input.health || row.note !== note) {
      await tx.update(projectUpdates).set({ health: input.health, note, edited_at: new Date() })
        .where(and(eq(projectUpdates.id, id), eq(projectUpdates.org_id, actor.orgId)));
    }
    return { update: (await viewOf(tx, actor, access, projectId, id))!, before: row.note, projectName: access.name };
  });
  await tellMentioned(actor, projectId, done.projectName, id, note, done.before);
  return done.update;
}

export async function deleteProjectUpdate(actor: Actor, projectId: string, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const { access, own } = await lockedUpdate(tx, actor, projectId, id);
    if (!own && !access.manages) throw refused('Only an owner, an admin or the person who wrote an update, while they can post one here, can delete it');
    if (access.archived && !access.manages) throw archivedProject('only an owner or an admin can delete its updates');
    await tx.update(projectUpdates).set({ deleted_at: new Date(), deleted_by: actor.userId })
      .where(and(eq(projectUpdates.id, id), eq(projectUpdates.org_id, actor.orgId)));
  });
}

/** The people `note` names and `before` does not, by a mention from the list or a plain "@name", of those its writer can see. */
async function newlyMentioned(actor: Actor, note: string, before: string): Promise<Set<string>> {
  if (!note.includes('@') && !note.includes('deft')) return new Set();
  const viewer = await peopleViewer(actor.orgId, actor.userId);
  const people = await db.select({ id: users.id, name: users.name, email: users.email }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, actor.orgId), eq(orgMembers.is_active, true)))
    .where(personVisibleSql(viewer, users.id));
  const known = new Set(people.map((person) => person.id));
  const namedIn = (text: string) => [
    ...extractNativeMentions(text).filter((ref) => ref.resource_type === 'person').map((ref) => ref.resource_id),
    ...plainMentionIds(toPlainText(stripNativeMentionAtoms(conversationText(text))), people),
  ];
  const old = new Set(before ? namedIn(before) : []);
  return new Set(namedIn(note).filter((id) => known.has(id) && id !== actor.userId && !old.has(id)));
}

/** After the commit: tells the people `note` names and `before` did not. The notice does not quote the note. Never throws. */
async function tellMentioned(actor: Actor, projectId: string, projectName: string, updateId: string, note: string, before: string): Promise<void> {
  try {
    const named = await newlyMentioned(actor, note, before);
    if (!named.size) return;
    // Agents are left out; the rest must be active members now who may read the updates themselves.
    const readers = await db.select({ id: users.id }).from(users)
      .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, actor.orgId), eq(orgMembers.is_active, true)))
      .innerJoin(projects, and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId), eq(projects.is_deleted, false)))
      .where(and(inArray(users.id, [...named]), eq(users.kind, 'human'), readsProjectUpdatesSql(users.id),
        sql`NOT EXISTS (SELECT 1 FROM agent_employees told_employee WHERE told_employee.user_id = ${users.id} AND told_employee.org_id = ${actor.orgId})`));
    const [writer] = await db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId)).limit(1);
    for (const { id } of readers) {
      try {
        const notice = await createNotificationIfAllowed({
          org_id: actor.orgId, user_id: id, type: 'mention',
          title: `${await noticeSenderName(actor.orgId, { id: actor.userId, name: writer?.name }, id)} mentioned you in an update on ${projectName}`,
          body: 'Open the project to read it.', link: `/tasks?project=${projectId}&updates=open`,
          metadata: { project_id: projectId, project_update_id: updateId },
        }, { channel: 'tasks', isMention: true });
        if (notice) await emitVisibleNotification(notice);
      } catch {
        console.error('[project-updates] a mention notice could not be sent');
      }
    }
  } catch {
    console.error('[project-updates] the mentions of an update could not be read');
  }
}

type UpdateReaders = {
  /** Everyone who reads the answer. */
  audience?: DeftyAudience | null;
  /** The agent that reads as `viewer`, its own user: a name outside its projects and chats is left out. */
  employeeId?: string;
};

/**
 * The newest update of each of `projectIds` as text, by project, for an agent
 * or a person's AI app. Only a project whose updates `viewer` and everyone in
 * `audience` may read has one here, and the names in it are held to both.
 */
export async function latestProjectUpdateTexts(viewer: Actor, projectIds: string[], { audience, employeeId }: UpdateReaders = {}) {
  if (!projectIds.length) return new Map<string, never>();
  const newest = newestUpdate(viewer.orgId);
  const rows = await db.select({
    project_id: projects.id, health: newest.health, note: newest.note, author_id: newest.author_id,
    created_at: newest.created_at, edited_at: newest.edited_at, author_name: users.name,
  }).from(projects).innerJoinLateral(newest, sql`true`).innerJoin(users, eq(users.id, newest.author_id))
    .where(and(eq(projects.org_id, viewer.orgId), inArray(projects.id, projectIds), eq(projects.is_deleted, false),
      readsListedProjectUpdatesSql(viewer.userId, viewer.orgId), projectUpdatesVisibleToAudienceSql(audience)));
  if (!rows.length) return new Map<string, never>();
  const visible = await visiblePersonIds(await peopleViewer(viewer.orgId, viewer.userId));
  const shown = await peopleVisibleToAudience(audience, [...new Set(rows.map((row) => row.author_id))]);
  const filterRefs = employeeId ? refsForEveryKey(viewer.orgId, employeeId) : null;
  const notes = await mentionPreviewTexts(viewer, rows.map((row) => projectNoteTokens(row.note)),
    async (reader, refs) => resolveNativeMentions({ ...reader, employeeId, audience: audience ?? undefined },
      filterRefs ? await filterRefs(refs) : refs));
  return new Map(rows.map((row, at) => [row.project_id, {
    health: PROJECT_HEALTH_LABELS[row.health], note: notes[at] || null,
    posted_by: canSeePerson(visible, row.author_id) && shown.has(row.author_id) ? row.author_name : 'A collaborator',
    posted_at: row.created_at, age_days: projectUpdateAgeDays(row.created_at), edited: row.edited_at !== null,
  }]));
}

/** latestProjectUpdateTexts for one project; null when it has none. */
export async function latestProjectUpdateText(viewer: Actor, projectId: string, readers?: UpdateReaders) {
  return (await latestProjectUpdateTexts(viewer, [projectId], readers)).get(projectId) ?? null;
}
