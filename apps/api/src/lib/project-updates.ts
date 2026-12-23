// How a project is doing: updates of On track, At risk or Off track with a
// note (project_updates, upgrade 0.3.0-preview.172.12). The newest one that
// is not deleted is the project's mark.
//
// - Read: everyone who can open the project (lib/project-visibility.ts),
//   guests included, archived projects too. A guest reads the name of a
//   writer they share no room with as "A collaborator".
// - Post: an active owner or admin, or the active member who leads the
//   project; never a guest or an agent, and not on an archived project.
// - Correct: the writer, while they are an active member who is no guest.
//   The time it was posted stays, so a correction does not make it newer.
// - Delete: the writer (the same way), an owner or an admin.
//
// The role and the lead are read from the database and locked in the
// transaction of the write, so a change beside it cannot slip through.
// Nobody is told of an update; a mention in its note tells people as one in
// a task comment does, and only those who can open the project. An agent
// named there is not started.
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
import { peopleVisibleToAudience, type DeftyAudience } from './defty-audience.js';
import { postgresTextSchema } from './input-text.js';
import { mentionPreviewTexts } from './mention-preview-text.js';
import { nativeCreateWithExecutor, NativeCreateError } from './native-create.js';
import { resolveNativeMentions } from './native-mentions.js';
import { emitVisibleNotification } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { canSeePerson, isGuestRole, noticeSenderName, peopleViewer, personVisibleSql, visiblePersonIds } from './people-visibility.js';
import { plainMentionIds } from './plain-mentions.js';
import { toPlainText } from './plain-text.js';
import { canManageProjectLifecycle } from './project-lifecycle.js';
import { visibleProjectSql } from './project-visibility.js';

export const projectUpdateSchema = z.strictObject({ health: z.enum(PROJECT_HEALTH), note: postgresTextSchema.default('') });
export type ProjectUpdateInput = z.infer<typeof projectUpdateSchema>;

type Actor = { orgId: string; userId: string };
type Reader = Pick<typeof db, 'select' | 'execute'>;
const PAGE = 20;

const NOT_FOUND = () => new NativeCreateError('Project not found', 'NOT_FOUND', 404);
const NO_UPDATE = () => new NativeCreateError('Update not found', 'NOT_FOUND', 404);
const refused = (what: string) => new NativeCreateError(what, 'FORBIDDEN', 403);

type Access = { name: string; archived: boolean; /** May post here, were it not archived. */ writes: boolean; /** Owner or admin. */ manages: boolean; /** A person who is no guest. */ member: boolean };

/** What `actor` may do with the updates of a project they can open, or null when they can't open it. */
async function accessTo(tx: Reader, actor: Actor, projectId: string, lock = false): Promise<Access | null> {
  const query = tx.select({ name: projects.name, archived: projects.is_archived, lead: projects.lead_id, role: orgMembers.role, kind: users.kind,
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
    name: row.name, archived: row.archived,
    writes: person && canManageProjectLifecycle(row.role, actor.userId, row.lead),
    manages: person && (row.role === 'owner' || row.role === 'admin'),
    member: person && !isGuestRole(row.role),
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
const live = (orgId: string, projectId: string) =>
  and(eq(projectUpdates.org_id, orgId), eq(projectUpdates.project_id, projectId), isNull(projectUpdates.deleted_at));

export type ProjectUpdateView = {
  id: string; health: ProjectHealth; note: string; author_id: string | null; author_name: string; author_avatar: string | null;
  edited: boolean; created_at: Date; can_edit: boolean; can_delete: boolean;
};
type StoredView = { id: string; health: ProjectHealth; note: string; author_id: string; author_name: string; edited_at: Date | null; created_at: Date };

async function viewsFor(tx: Reader, actor: Actor, access: Access, rows: StoredView[]): Promise<ProjectUpdateView[]> {
  const visible = await visiblePersonIds(await peopleViewer(actor.orgId, actor.userId, tx), tx);
  return rows.map((row) => {
    const seen = canSeePerson(visible, row.author_id);
    const own = row.author_id === actor.userId && access.member;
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
        .where(and(eq(projectUpdates.id, cursor), eq(projectUpdates.org_id, actor.orgId), eq(projectUpdates.project_id, projectId))).limit(1);
      if (!from) throw new NativeCreateError('Invalid cursor', 'VALIDATION_ERROR', 400);
      after = sql`(${projectUpdates.created_at}, ${projectUpdates.id}) < (SELECT page_start.created_at, page_start.id FROM project_updates page_start WHERE page_start.id = ${from.id})`;
    }
    const rows = await tx.select(columns).from(projectUpdates).innerJoin(users, eq(users.id, projectUpdates.author_id))
      .where(and(live(actor.orgId, projectId), after)).orderBy(desc(projectUpdates.created_at), desc(projectUpdates.id)).limit(PAGE + 1);
    const page = rows.slice(0, PAGE);
    return {
      updates: await viewsFor(tx, actor, access, page),
      next_cursor: rows.length > PAGE ? page[PAGE - 1]!.id : null,
      can_post: access.writes && !access.archived,
      archived: access.archived,
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

/** The mark of every project the reader can open that has one. */
export async function projectHealthMarks(actor: Actor) {
  return db.selectDistinctOn([projectUpdates.project_id], {
    project_id: projectUpdates.project_id, health: projectUpdates.health, created_at: projectUpdates.created_at,
  }).from(projectUpdates)
    .innerJoin(projects, and(eq(projects.id, projectUpdates.project_id), eq(projects.org_id, projectUpdates.org_id)))
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, projects.org_id), eq(orgMembers.user_id, actor.userId), eq(orgMembers.is_active, true)))
    .where(and(eq(projectUpdates.org_id, actor.orgId), isNull(projectUpdates.deleted_at), eq(projects.is_deleted, false), visibleProjectSql(actor.userId)))
    .orderBy(projectUpdates.project_id, desc(projectUpdates.created_at), desc(projectUpdates.id));
}

async function viewOf(tx: CoreDatabaseTransaction, actor: Actor, access: Access, projectId: string, id: string): Promise<ProjectUpdateView | undefined> {
  const rows = await tx.select(columns).from(projectUpdates).innerJoin(users, eq(users.id, projectUpdates.author_id))
    .where(and(live(actor.orgId, projectId), eq(projectUpdates.id, id))).limit(1);
  return (await viewsFor(tx, actor, access, rows))[0];
}

/** Posts an update. The same Idempotency-Key and input post it once. */
export async function postProjectUpdate(actor: Actor, projectId: string, input: ProjectUpdateInput, key?: string) {
  const note = keptNote(input.note);
  const made = await db.transaction(async (tx) => {
    const access = await accessTo(tx, actor, projectId, true);
    if (!access) throw NOT_FOUND();
    if (!access.writes) throw refused('Only the project lead, an owner or an admin can post an update');
    if (access.archived) throw new NativeCreateError('This project is archived and takes no new updates', 'PROJECT_ARCHIVED', 409);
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
  const [row] = await tx.select().from(projectUpdates).where(and(live(actor.orgId, projectId), eq(projectUpdates.id, id))).limit(1).for('update');
  if (!row) throw NO_UPDATE();
  return { access, row, own: row.author_id === actor.userId && access.member };
}

export async function correctProjectUpdate(actor: Actor, projectId: string, id: string, input: ProjectUpdateInput): Promise<ProjectUpdateView> {
  const note = keptNote(input.note);
  const done = await db.transaction(async (tx) => {
    const { access, row, own } = await lockedUpdate(tx, actor, projectId, id);
    if (!own) throw refused('Only the person who wrote an update can correct it');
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
    if (!own && !access.manages) throw refused('Only the person who wrote an update, an owner or an admin can delete it');
    await tx.update(projectUpdates).set({ deleted_at: new Date(), deleted_by: actor.userId })
      .where(and(eq(projectUpdates.id, id), eq(projectUpdates.org_id, actor.orgId)));
  });
}

/** The people `note` names, by a mention from the list or a plain "@name", of those its writer can see. */
async function mentionedPeople(actor: Actor, note: string): Promise<Set<string>> {
  if (!note.includes('@') && !note.includes('deft')) return new Set();
  const viewer = await peopleViewer(actor.orgId, actor.userId);
  const people = await db.select({ id: users.id, name: users.name, email: users.email }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, actor.orgId), eq(orgMembers.is_active, true)))
    .where(personVisibleSql(viewer, users.id));
  const known = new Set(people.map((person) => person.id));
  const chosen = extractNativeMentions(note).filter((ref) => ref.resource_type === 'person').map((ref) => ref.resource_id);
  const typed = plainMentionIds(toPlainText(stripNativeMentionAtoms(conversationText(note))), people);
  return new Set([...chosen, ...typed].filter((id) => known.has(id) && id !== actor.userId));
}

/** After the commit: tells the people `note` names and `before` did not. The notice does not quote the note. Never throws. */
async function tellMentioned(actor: Actor, projectId: string, projectName: string, updateId: string, note: string, before: string): Promise<void> {
  try {
    const named = await mentionedPeople(actor, note);
    if (named.size && before) for (const id of await mentionedPeople(actor, before)) named.delete(id);
    if (!named.size) return;
    // Agents are left out; the rest must be able to open the project themselves.
    const readers = await db.select({ id: users.id }).from(users)
      .innerJoin(projects, and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId), eq(projects.is_deleted, false)))
      .where(and(inArray(users.id, [...named]), eq(users.kind, 'human'), visibleProjectSql(users.id),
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

/**
 * The newest update as text, for an agent or a person's AI app. Call it only
 * for a project already found readable for `viewer` and for everyone in
 * `audience`; the names in it are held to both here.
 */
export async function latestProjectUpdateText(viewer: Actor, projectId: string, audience?: DeftyAudience | null) {
  const [row] = await db.select(columns).from(projectUpdates).innerJoin(users, eq(users.id, projectUpdates.author_id))
    .where(live(viewer.orgId, projectId)).orderBy(desc(projectUpdates.created_at), desc(projectUpdates.id)).limit(1);
  if (!row) return null;
  const seen = canSeePerson(await visiblePersonIds(await peopleViewer(viewer.orgId, viewer.userId)), row.author_id)
    && (await peopleVisibleToAudience(audience, [row.author_id])).has(row.author_id);
  const [note] = await mentionPreviewTexts(viewer, [projectNoteTokens(row.note)], (reader, refs) => resolveNativeMentions({ ...reader, audience: audience ?? undefined }, refs));
  return {
    health: PROJECT_HEALTH_LABELS[row.health], note: note || null, posted_by: seen ? row.author_name : 'A collaborator',
    posted_at: row.created_at, age_days: projectUpdateAgeDays(row.created_at), edited: row.edited_at !== null,
  };
}
