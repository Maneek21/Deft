import { Hono } from 'hono';
import { db } from '../lib/db.js';
import { agentEmployees, auditLog, canvases, notes, orgMembers, reminders, taskTemplates, tasks, users, wikiPages } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { eq, and, desc, inArray, notInArray, or, isNull, sql } from 'drizzle-orm';
import type { AuthUser } from '../middleware/auth.js';
import { assertModuleAuditReadAccess, humanModuleActor } from '../lib/module-service.js';
import { isModuleError } from '../lib/module-errors.js';
import { OrgMembershipError, requireOrgAdminOrOwner } from '../lib/org-membership.js';
import { readableDocumentTitles, readableTaskNames } from '../lib/item-names.js';
import { loadMessagesForReader } from '../lib/space-membership.js';
import { visibleDocumentCondition, visibleDocumentIdSql } from '../lib/document-access.js';
import { legacyNoteVisibleSql } from '../lib/legacy-note-rule.js';
import { readableSpaceSql } from '../lib/space-visibility.js';
import { visibleTaskSql } from '../lib/task-visibility.js';
import { sinceWikiReadersChangedSql, visibleWikiPageCondition } from '../lib/wiki-visibility.js';

export const auditRoutes = new Hono();

/** Entries about an app that are for owners and admins: who took a list of records as a file, and its reminders. */
const APP_ENTRIES_FOR_MANAGERS = ['module.records_exported', 'module.reminder_create', 'module.reminder_update', 'module.reminder_delete'];

const MODULE_AUDIT_ENTITY_TYPES = ['module_installation', 'module_record'] as const;

/**
 * Entity types whose entries carry no workspace content (no title, room name,
 * message or note text): app, resource and module configuration, recorded as
 * ids, digests, states and counts. Their entries are returned as written.
 * Every other entity type is judged against what the viewer can read, and a
 * type that is on neither list is stripped. Add a type here only after
 * reading every writer of it (`git grep "entity_type:\|entityType:"`).
 */
const PASS_THROUGH_ENTITY_TYPES: ReadonlySet<string> = new Set([
  // Targeted module audit (the gated module path above); module_record has its own projection.
  'module_installation',
  'app_connection_session',
  'app_developer_pairing',
  'app_experience_consent_grant',
  'app_installation',
  'app_native_binding',
  'app_private_defty_grant',
  'app_private_mcp_grant',
  'app_resource_access_grant',
  'app_resource_binding',
  'app_resource_sync_session',
  'app_restore_access_grant',
  'app_runtime_binding',
  'app_runtime_registration',
  'app_runtime_session',
  'resource_relation_set',
  // An import of tasks: the project's id and how many tasks and labels.
  'task_import',
  // A person's download of their own data: its size, whose it was and why it was deleted.
  'member_export',
  'org',
]);

const WIKI_ENTITY_TYPES: ReadonlySet<string> = new Set(['wiki_page', 'knowledge', 'decision']);

type AuditEvent = typeof auditLog.$inferSelect;

function pickFields(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
}

/**
 * The other tasks an entry carries content about, from its before and after
 * states: a task batch's `task_ids`, and the `subtasks` summaries (title,
 * description) a task entry embeds when a parent is created with subtasks or
 * that creation is undone. A summary without a string id yields '', which no
 * task matches, so the entry is stripped (fail closed).
 */
function embeddedTaskIds(event: AuditEvent): string[] {
  const ids: string[] = [];
  for (const state of [event.before_state, event.after_state]) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) continue;
    const record = state as Record<string, unknown>;
    if (event.entity_type === 'task_batch' && Array.isArray(record.task_ids)) {
      ids.push(...record.task_ids.filter((id): id is string => typeof id === 'string'));
    }
    if (event.entity_type === 'task' && Array.isArray(record.subtasks)) {
      for (const subtask of record.subtasks) {
        const id = subtask && typeof subtask === 'object' ? (subtask as Record<string, unknown>).id : undefined;
        ids.push(typeof id === 'string' ? id : '');
      }
    }
  }
  return ids;
}

/** The ids `load` returns for `ids` (deduplicated; no query when there are none). */
async function readableIds(
  ids: readonly string[],
  load: (ids: string[]) => PromiseLike<Array<{ id: string }>>,
): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  return new Set((await load(unique)).map((row) => row.id));
}

/**
 * Loads, one query per entity type, which of the entries' items the viewer
 * can read today. Visibility is judged on the row whether or not it is
 * deleted (a deleted workspace note keeps its title in the log; a deleted
 * private note stays hidden). A row that no longer exists reads as hidden.
 */
async function loadReadableEntities(events: readonly AuditEvent[], user: AuthUser) {
  const idsOf = (types: ReadonlySet<string> | string) => events
    .filter((event) => typeof types === 'string' ? event.entity_type === types : types.has(event.entity_type))
    .map((event) => event.entity_id);
  const taskIds = [
    ...idsOf('task'),
    ...events.flatMap(embeddedTaskIds),
  ];

  const [messages, noteIds, documentIds, pageIds, pageEventIds, knowledgeIds, canvasIds, visibleTaskIds, reminderIds, templateIds] = await Promise.all([
    loadMessagesForReader(idsOf('message'), user.id, user.org_id),
    // Notes are documents on this branch. An entry about a note is read by the rule notes had
    // (lib/legacy-note-rule.ts) AND, where the note moved to a document, by that document's own access check:
    // either one hides, neither grants alone.
    readableIds(idsOf('note'), (ids) => db.select({ id: notes.id }).from(notes)
      .where(and(
        eq(notes.org_id, user.org_id), inArray(notes.id, ids), legacyNoteVisibleSql(user.id),
        sql`NOT EXISTS (SELECT 1 FROM note_document_map audit_note_map
          WHERE audit_note_map.org_id = ${notes.org_id} AND audit_note_map.source_type = 'note' AND audit_note_map.source_id = ${notes.id}
            AND NOT COALESCE(${visibleDocumentIdSql(user.id, sql.raw('audit_note_map.org_id'), sql.raw('audit_note_map.target_id'))}, false))`,
      ))),
    // An entry about a document is read by whoever can open the document now (lib/document-access.ts).
    readableIds(idsOf('document'), (ids) => db.select({ id: documents.id }).from(documents)
      .where(and(inArray(documents.id, ids), visibleDocumentCondition(user.id, user.org_id)))),
    readableIds(idsOf(WIKI_ENTITY_TYPES), (ids) => db.select({ id: wikiPages.id }).from(wikiPages)
      .where(and(eq(wikiPages.org_id, user.org_id), inArray(wikiPages.id, ids), visibleWikiPageCondition(user.id, user.org_id)))),
    // An entry about a page repeats its title and text, so it starts where the page's history does.
    readableIds(events.filter((event) => WIKI_ENTITY_TYPES.has(event.entity_type)).map((event) => event.id), (ids) => db
      .select({ id: auditLog.id }).from(auditLog)
      .where(and(eq(auditLog.org_id, user.org_id), inArray(auditLog.id, ids),
        sinceWikiReadersChangedSql(user.org_id, auditLog.created_at, [auditLog.entity_id], [])))),
    // A knowledge entry also names the room the knowledge was saved in, so
    // the viewer must be able to read that room too, even when the page has
    // since become workspace-wide.
    readableIds(idsOf('knowledge'), (ids) => db.select({ id: wikiPages.id }).from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, user.org_id),
        inArray(wikiPages.id, ids),
        or(isNull(wikiPages.space_id), readableSpaceSql(user.id, wikiPages.space_id, wikiPages.org_id)),
      ))),
    readableIds(idsOf('canvas'), (ids) => db.select({ id: canvases.id }).from(canvases)
      .where(and(eq(canvases.org_id, user.org_id), inArray(canvases.id, ids), readableSpaceSql(user.id, canvases.space_id, canvases.org_id)))),
    readableIds(taskIds, (ids) => db.select({ id: tasks.id }).from(tasks)
      .where(and(eq(tasks.org_id, user.org_id), inArray(tasks.id, ids), visibleTaskSql(user.id)))),
    // A reminder is its owner's alone.
    readableIds(idsOf('reminder'), (ids) => db.select({ id: reminders.id }).from(reminders)
      .where(and(eq(reminders.org_id, user.org_id), inArray(reminders.id, ids), eq(reminders.user_id, user.id)))),
    // Everyone but a guest sees the workspace's own task templates (lib/task-templates.ts), and no guest reads this log.
    readableIds(idsOf('task_template'), (ids) => db.select({ id: taskTemplates.id }).from(taskTemplates)
      .where(and(eq(taskTemplates.org_id, user.org_id), inArray(taskTemplates.id, ids)))),
  ]);

  return (event: AuditEvent): boolean => {
    switch (event.entity_type) {
      case 'message': return messages.has(event.entity_id);
      case 'note': return noteIds.has(event.entity_id);
      case 'document': return documentIds.has(event.entity_id);
      case 'wiki_page':
      case 'decision': return pageIds.has(event.entity_id) && pageEventIds.has(event.id);
      case 'knowledge': return pageIds.has(event.entity_id) && pageEventIds.has(event.id) && knowledgeIds.has(event.entity_id);
      case 'canvas': return canvasIds.has(event.entity_id);
      // A task entry also needs every subtask it embeds to be readable.
      case 'task': return visibleTaskIds.has(event.entity_id)
        && embeddedTaskIds(event).every((id) => visibleTaskIds.has(id));
      case 'task_batch': {
        const ids = embeddedTaskIds(event);
        return ids.length > 0 && ids.every((id) => visibleTaskIds.has(id));
      }
      case 'reminder': return reminderIds.has(event.entity_id);
      case 'task_template': return templateIds.has(event.entity_id);
      default: return PASS_THROUGH_ENTITY_TYPES.has(event.entity_type);
    }
  };
}

/**
 * An export of tasks (lib/task-csv-export.ts) or of hours (lib/task-time-export.ts) is about a project or a person,
 * kinds that are not on the list above.
 * Its number of rows and which list it was name nothing in the workspace, so these two are shown, and only these.
 */
function taskExportDetails(event: AuditEvent): Record<string, unknown> | null {
  const lists: Record<string, string[]> = { 'tasks.exported': ['project', 'my_tasks'], 'hours.exported': ['mine', 'project', 'everyone'] };
  if (!Object.hasOwn(lists, event.action) || !['project', 'user'].includes(event.entity_type)) return null;
  const details = pickFields(event.metadata, ['rows', 'list']);
  return typeof details?.rows === 'number' && lists[event.action]!.includes(String(details.list)) ? details : null;
}

/**
 * Sign-ins a person ended (lib/sign-ins.ts) are about that person, a kind that is not on the list above.
 * How many and whether it was every other one name nothing in the workspace, so these two are shown, and only these.
 */
function endedSignInsDetails(event: AuditEvent): Record<string, unknown> | null {
  if (event.action !== 'sign_ins.ended' || event.entity_type !== 'user') return null;
  const details = pickFields(event.metadata, ['count', 'everywhere_else']);
  return typeof details?.count === 'number' && typeof details.everywhere_else === 'boolean' ? details : null;
}

/**
 * An entry keeps its states and metadata only when the viewer can read the
 * item it is about (`loadReadableEntities`). Otherwise it keeps who, when,
 * the action and the entity, and is marked `content_omitted`. A message
 * entry also keeps its message id, space id and action id, as before. The
 * actor of a download through a file link is no person of the workspace: its
 * entry says so in `actor_name`. A readable entry about a document or a task
 * also says what that item is called now, in `entity_title`.
 */
async function projectAuditEntries(events: AuditEvent[], user: AuthUser) {
  const canRead = await loadReadableEntities(events, user);
  const readable = (type: string) => events.filter((event) => event.entity_type === type && canRead(event)).map((event) => event.entity_id);
  const names: Record<string, Map<string, string>> = {
    document: await readableDocumentTitles(user, readable('document')),
    task: await readableTaskNames(user, readable('task'), { deleted: true }),
  };
  return events.map((entry) => {
    const event = entry.actor_type === 'someone_with_a_link' ? { ...entry, actor_name: 'Someone with a link' } : entry;
    if (canRead(event)) {
      const title = Object.hasOwn(names, event.entity_type) ? names[event.entity_type]!.get(event.entity_id) : undefined;
      return title === undefined ? event : { ...event, entity_title: title };
    }
    const details = taskExportDetails(event) ?? endedSignInsDetails(event);
    if (details) return { ...event, before_state: null, after_state: null, metadata: details };
    if (event.entity_type === 'message') {
      return {
        ...event,
        before_state: pickFields(event.before_state, ['message_id', 'space_id']),
        after_state: pickFields(event.after_state, ['message_id', 'space_id']),
        metadata: pickFields(event.metadata, ['action_id']),
        content_omitted: true,
      };
    }
    return {
      ...event,
      before_state: null,
      after_state: null,
      metadata: null,
      content_omitted: true,
    };
  });
}

function safeModuleRecordMetadata(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const metadata = value as Record<string, unknown>;
  return Object.fromEntries(
    ['changed_fields', 'unset_fields', 'relation_fields', 'destructive']
      .filter((key) => Object.hasOwn(metadata, key))
      .map((key) => [key, metadata[key]]),
  );
}

async function managesWorkspace(user: AuthUser): Promise<boolean> {
  try {
    await requireOrgAdminOrOwner(user.org_id, user.id);
    return true;
  } catch (error) {
    if (error instanceof OrgMembershipError) return false;
    throw error;
  }
}

auditRoutes.get('/', async (c) => {
  const user = c.get('user') as AuthUser;
  const entityType = c.req.query('entity_type');
  const entityId = c.req.query('entity_id');
  const actorType = c.req.query('actor_type');
  const actorId = c.req.query('actor_id');
  const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 200);

  const isModuleEntity = entityType === 'module_installation' || entityType === 'module_record';
  if (isModuleEntity) {
    if (!entityId) {
      return c.json({
        error: 'Module audit requests must identify one entity',
        code: 'MODULE_VALIDATION_ERROR',
      }, 400);
    }
    try {
      await assertModuleAuditReadAccess(
        humanModuleActor({
          orgId: user.org_id,
          userId: user.id,
          role: user.role ?? 'member',
          source: 'rest',
        }),
        entityType,
        entityId,
      );
    } catch (error) {
      if (isModuleError(error)) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      throw error;
    }
  }

  // Browsing the workspace log is for active owners and admins. The targeted
  // module path above carries its own access rule.
  if (!isModuleEntity) {
    try {
      await requireOrgAdminOrOwner(user.org_id, user.id);
    } catch (error) {
      if (error instanceof OrgMembershipError) {
        return c.json({ error: error.message, code: error.code }, error.status as 403);
      }
      throw error;
    }
  }

  const conditions: any[] = [eq(auditLog.org_id, user.org_id)];
  // General audit browsing is not a back door around module lifecycle checks.
  // Module rows are only included by the targeted, gated path above.
  if (!isModuleEntity) {
    conditions.push(notInArray(auditLog.entity_type, [...MODULE_AUDIT_ENTITY_TYPES]));
  }
  if (isModuleEntity && !await managesWorkspace(user)) conditions.push(notInArray(auditLog.action, APP_ENTRIES_FOR_MANAGERS));
  if (entityType) conditions.push(eq(auditLog.entity_type, entityType));
  if (entityId) conditions.push(eq(auditLog.entity_id, entityId));
  if (actorType) conditions.push(eq(auditLog.actor_type, actorType));
  if (actorId) conditions.push(eq(auditLog.actor_id, actorId));

  const events = await db
    .select()
    .from(auditLog)
    .where(and(...conditions))
    .orderBy(desc(auditLog.created_at))
    .limit(limit);

  if (entityType === 'module_record') {
    // before_state/after_state can contain values from adjacent integrations
    // (for example a linked task id). The record activity surface needs only a
    // narrow, non-secret projection and must not inherit those permissions.
    const employeeIds = [...new Set(events
      .filter((event) => event.actor_type === 'agent_employee')
      .map((event) => event.actor_id))];
    const userIds = [...new Set(events
      .filter((event) => event.actor_type === 'human' || event.actor_type === 'defty' || event.actor_type === 'user')
      .map((event) => event.actor_id))];
    const [employeeActors, userActors] = await Promise.all([
      employeeIds.length > 0
        ? db.select({ id: agentEmployees.id, name: agentEmployees.name })
          .from(agentEmployees)
          .where(and(eq(agentEmployees.org_id, user.org_id), inArray(agentEmployees.id, employeeIds)))
        : [],
      userIds.length > 0
        ? db.select({ id: users.id, name: users.name })
          .from(users)
          .innerJoin(orgMembers, and(
            eq(orgMembers.user_id, users.id),
            eq(orgMembers.org_id, user.org_id),
            eq(orgMembers.is_active, true),
          ))
          .where(inArray(users.id, userIds))
        : [],
    ]);
    const actorNames = new Map<string, string>([
      ...employeeActors.map((actor) => [`agent_employee:${actor.id}`, actor.name] as const),
      ...userActors.flatMap((actor) => [
        [`human:${actor.id}`, actor.name] as const,
        [`defty:${actor.id}`, actor.name] as const,
        [`user:${actor.id}`, actor.name] as const,
      ]),
    ]);
    return c.json(events.map((event) => ({
      id: event.id,
      action: event.action,
      entity_type: event.entity_type,
      entity_id: event.entity_id,
      actor_type: event.actor_type,
      actor_id: event.actor_id,
      actor_name: actorNames.get(`${event.actor_type}:${event.actor_id}`) ?? null,
      metadata: safeModuleRecordMetadata(event.metadata),
      created_at: event.created_at,
    })));
  }

  return c.json(await projectAuditEntries(events, user));
});
