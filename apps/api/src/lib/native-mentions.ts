import { personalWorkAllowedSql } from './agent-personal-work.js';
import { postingOnlyColumnSql } from './agent-posting-only.js';
import { accessHints } from './agent-access-hint.js';
import type { AgentAccessEmployeeShape } from './agent-access-policy.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { createHash, randomUUID } from 'node:crypto';
import { and, count, desc, eq, gte, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import {
  NativeMentionKindSchema, NativeMentionRefsSchema, NativeMentionSourceSchema, ResourceOpaqueIdSchema, extractNativeMentions, leadingNativeMentions,
  nativeMentionKey, nativeMentionRef, nativeMentionToken,
  NativeMentionLimitError,
  type NativeMentionRef, type NativeMentionSource,
} from '@deft/shared';
import { nativeReferenceStates, nativeMentionDeliveries, notifications, users, orgMembers, agentEmployees, attentionItems } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { BLOCK_ID_TYPES } from '@deft/doc-schema/block-id-types';
import { db, withDbAdvisoryLock } from './db.js';
import { enqueue, QUEUE_NAMES, RetryLaterJobError } from './queues.js';
import { createNotificationIfAllowed, explainNotificationPolicy } from './notification-policy.js';
import { INBOX_THROUGH_DO_NOT_DISTURB } from './do-not-disturb.js';
import { asStoredNotificationType } from './notification-types.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { documentRoleFor, roleAtLeast, visibleDocumentCondition } from './document-access.js';
import { documentLinkedIn } from './document-links.js';
import { taskAliasColumns } from './task-visibility.js';
import { visibleWikiPageCondition } from './wiki-visibility.js';
import {
  documentVisibleToAudienceSql, personVisibleToAudienceSql, taskVisibleToAudienceSql, wikiPageVisibleToAudienceSql,
  documentsVisibleToAudience, peopleVisibleToAudience, tasksVisibleToAudience, wikiPagesVisibleToAudience, type DeftyAudience,
} from './defty-audience.js';
import { upsertAttentionItem } from './attention.js';
import { markDeliveredMentionSeenIfRead } from './chat-mention-seen.js';
import { storedMessagePreview } from './preview-cut.js';
import { nativeSourceAccessSql, nativeTaskAccessSql, nativeDeliveryAccessSql } from './native-mention-visibility.js';
import { canSeePerson, isGuestRole, noticeSenderName, peopleViewer, personVisibleSql, visiblePersonIds, type PeopleViewer } from './people-visibility.js';

const canonicalDeftySql = sql`(ae.runtime_kind = ${DEFTY_SYSTEM_RUNTIME_KIND} AND ae.slug = ${DEFTY_SYSTEM_EMPLOYEE_SLUG} AND ae.is_byoa = false)`;

export const nativeMentionsEnabled = () => process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true';
/** The people named by a native mention: the durable native publication owns their notice. */
export const nativeMentionRecipients = (content: string): string[] => (nativeMentionsEnabled() ? extractNativeMentions(content)
  .filter((ref) => ref.resource_type === 'person').map((ref) => ref.resource_id) : []);
/** Whether `personId` is named in `content` by another author who may tell them, and both may open `source` (as publication asks). */
export async function nativeMentionReaches(
  author: { orgId: string; userId: string }, source: NativeMentionSource, content: string, personId: string,
): Promise<boolean> {
  // Nobody is told that they named themself.
  return personId !== author.userId && nativeMentionRecipients(content).includes(personId)
    && canSeePerson(await visiblePersonIds(await peopleViewer(author.orgId, author.userId)), personId)
    && await loadNativeSource(author, source) !== null
    && await loadNativeSource({ orgId: author.orgId, userId: personId }, source) !== null;
}

export type NativeMentionContext = {
  orgId: string; userId: string; employeeId?: string;
  /** Everyone who reads the answer: what not all of them can see is unavailable (defty-audience.ts). */
  audience?: DeftyAudience;
};
type Executor = Pick<typeof db, 'execute'>;
type NativeSourceRow = Record<string, unknown> & {
  id: string; content: string; label: string; owner_user_id: string | null;
  space_id: string | null; project_id: string | null; href: string;
};
export type NativeMentionProjection = {
  ref: NativeMentionRef; state: 'available' | 'unavailable'; label?: string;
  href?: string; group?: 'People' | 'Agents' | 'Tasks' | 'Wikis' | 'Documents';
  avatar_url?: string | null; description?: string | null;
  /** On an agent the reader may not use: "Ask Dana for access". */
  ask_for_access?: string;
  /** On an agent a search found: what it is called by after an @. */
  agent_handle?: string;
};
export class NativeMentionError extends Error {
  constructor(public code: string, message: string, public status: 400 | 403 | 404 | 409 = 400) { super(message); }
}
export const nativeContentHash = (content: string) => createHash('sha256').update(content).digest('hex');
const rows = <T extends Record<string, unknown>>(result: unknown): T[] =>
  ((result as { rows?: T[] }).rows ?? []) as T[];

/**
 * A document's native mentions (drives S3): its `nativeMention` nodes, in
 * document order, as `[[deft:kind:id]]` tokens one per line. This is the
 * document's "content" for the mention machinery (its hash, the references
 * it holds), so text that merely looks like a token never counts and nothing
 * the document says is read. Nodes with a kind or id that isn't valid are
 * left out, as the editor and the schema leave them out.
 */
export function documentMentionContent(json: unknown): string {
  const tokens: string[] = [];
  const stack: unknown[] = [json];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const { type, attrs, content } = node as { type?: unknown; attrs?: { kind?: unknown; id?: unknown }; content?: unknown };
    if (type === 'nativeMention') {
      const kind = NativeMentionKindSchema.safeParse(attrs?.kind);
      const id = ResourceOpaqueIdSchema.safeParse(attrs?.id);
      if (kind.success && id.success) tokens.push(nativeMentionToken(nativeMentionRef(kind.data, id.data)));
    }
    if (Array.isArray(content)) for (let i = content.length - 1; i >= 0; i--) stack.push(content[i]);
  }
  return tokens.join('\n');
}

const BLOCK_ID_TYPE_SET = new Set<string>(BLOCK_ID_TYPES);
/** A block id as ensureBlockIds keeps it (packages/doc-schema/src/blocks.ts, BLOCK_ID); safe in a URL as it is. */
const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The block a document mention link opens at (168 M4): the nearest block, with a valid id, around the first tag of
 * `personId` in reading order. A paragraph inside a list item is nearer than the list. Null when the tag isn't
 * there or no block around it has a usable id: the link then opens the document at the top, as before.
 */
export function documentMentionBlockId(json: unknown, personId: string): string | null {
  const visit = (node: unknown, nearest: string | null): string | null | undefined => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    const { type, attrs, content } = node as { type?: unknown; attrs?: { kind?: unknown; id?: unknown }; content?: unknown };
    if (type === 'nativeMention') return attrs?.kind === 'person' && attrs.id === personId ? nearest : undefined;
    const own = typeof type === 'string' && BLOCK_ID_TYPE_SET.has(type) && typeof attrs?.id === 'string' && BLOCK_ID.test(attrs.id)
      ? attrs.id : nearest;
    if (!Array.isArray(content)) return undefined;
    for (const child of content) {
      const found = visit(child, own);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(json, null) ?? null;
}

async function activeActor(ctx: NativeMentionContext, executor: Executor = db) {
  return rows<{ role: string; kind: string; employee_id: string | null; allowed_space_ids: string[] | null; project_ids: string[] | null; is_defty_system: boolean }>(
    await executor.execute(sql`SELECT om.role, u.kind, ae.id AS employee_id, ae.space_ids AS allowed_space_ids, ae.project_ids, ${canonicalDeftySql} AS is_defty_system
      FROM org_members om JOIN users u ON u.id = om.user_id
      LEFT JOIN agent_employees ae ON ae.user_id = u.id AND ae.org_id = om.org_id
        AND ae.is_active = true AND (ae.is_deleted = false OR ${canonicalDeftySql})
      WHERE om.org_id = ${ctx.orgId} AND om.user_id = ${ctx.userId} AND om.is_active = true
      LIMIT 1`),
  )[0] ?? null;
}

type ActiveActor = NonNullable<Awaited<ReturnType<typeof activeActor>>>;

async function employeeBoundary(ctx: NativeMentionContext, source: { project_id: string | null; space_id: string | null }, executor: Executor = db): Promise<boolean> {
  return actorAllows(ctx, await activeActor(ctx, executor), source);
}

/** employeeBoundary's rule for an actor already read (activeActor), with no database access. */
function actorAllows(ctx: NativeMentionContext, actor: ActiveActor | null, source: { project_id: string | null; space_id: string | null }): boolean {
  if (!actor) return false;
  if (ctx.employeeId && actor.employee_id !== ctx.employeeId) return false;
  if (actor.kind !== 'agent') return !ctx.employeeId;
  if (!actor.employee_id) return false;
  if (source.project_id && !actor.is_defty_system && actor.project_ids?.length
    && !actor.project_ids.includes(source.project_id)) return false;
  return !source.space_id || !actor.allowed_space_ids?.length || actor.allowed_space_ids.includes(source.space_id);
}

/** The sources of one kind among `ids`, as stored: in the workspace and not deleted. Null for a kind that is never a source. */
function nativeSourceRowsSql(orgId: string, kind: NativeMentionSource['kind'], ids: string[], lock = false): SQL | null {
  switch (kind) {
    case 'message':
      return sql`SELECT m.id, m.content, 'Chat message' AS label, m.user_id AS owner_user_id,
        m.space_id, NULL::text AS project_id,
        '/chat?space=' || m.space_id || '&message=' || m.id
          || CASE WHEN m.parent_id IS NULL THEN '' ELSE '&thread=' || m.parent_id END AS href
        FROM messages m WHERE m.org_id = ${orgId} AND m.id = ANY(${sql.param(ids)}::text[]) AND m.is_deleted = false
        ${lock ? sql`FOR UPDATE OF m` : sql``}`;
    case 'task':
      return sql`SELECT t.id, coalesce(t.description, '') AS content, t.title AS label,
        t.created_by AS owner_user_id, NULL::text AS space_id, t.project_id,
        '/tasks?task=' || t.id || '&field=description' AS href
        FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE t.org_id = ${orgId} AND t.id = ANY(${sql.param(ids)}::text[]) AND t.is_deleted = false AND p.is_deleted = false
        ${lock ? sql`FOR UPDATE OF t` : sql``}`;
    case 'task_comment':
      return sql`SELECT tc.id, tc.content, t.title || ' · Comment' AS label,
        tc.user_id AS owner_user_id, NULL::text AS space_id, t.project_id,
        '/tasks?task=' || t.id || '&comment=' || tc.id AS href
        FROM task_comments tc JOIN tasks t ON t.id = tc.task_id AND t.org_id = tc.org_id
        JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE tc.org_id = ${orgId} AND tc.id = ANY(${sql.param(ids)}::text[]) AND tc.is_deleted = false
          AND t.is_deleted = false AND p.is_deleted = false
        ${lock ? sql`FOR UPDATE OF tc` : sql``}`;
    case 'wiki_page':
      return sql`SELECT w.id, w.content, w.title AS label, w.user_id AS owner_user_id,
        w.space_id, NULL::text AS project_id, '/knowledge?slug=' || w.slug AS href
        FROM wiki_pages w WHERE w.org_id = ${orgId} AND w.id = ANY(${sql.param(ids)}::text[]) AND w.is_deleted = false
        ${lock ? sql`FOR UPDATE OF w` : sql``}`;
    case 'document':
      // The content is the document's mention nodes as tokens (documentMentionContent), never its text.
      return sql`SELECT d.id, d.content_json, coalesce(nullif(btrim(d.title), ''), 'Untitled') AS label,
        d.created_by AS owner_user_id, NULL::text AS space_id, NULL::text AS project_id, '/d/' || d.id AS href
        FROM documents d WHERE d.org_id = ${orgId} AND d.id = ANY(${sql.param(ids)}::text[]) AND d.is_deleted = false
        ${lock ? sql`FOR UPDATE OF d` : sql``}`;
    case 'document_comment':
      // Never a recorded source: comment mentions are told by lib/document-comments.ts (drives S1).
      return null;
    default: {
      const unhandled: never = kind;
      return unhandled;
    }
  }
}

/** A document's row carries its JSON; its content is its mention nodes. */
function sourceRow(kind: NativeMentionSource['kind'], row: NativeSourceRow): NativeSourceRow {
  if (kind !== 'document') return row;
  const { content_json: json, ...rest } = row;
  return { ...rest, content: documentMentionContent(json) };
}

export async function loadNativeSource(
  ctx: NativeMentionContext | { orgId: string }, source: NativeMentionSource,
  executor: Executor = db, lock = false,
): Promise<NativeSourceRow | null> {
  const src = NativeMentionSourceSchema.parse(source);
  const query = nativeSourceRowsSql(ctx.orgId, src.kind, [src.id], lock);
  if (!query) return null;
  const stored = rows<NativeSourceRow>(await executor.execute(query))[0];
  const row = stored ? sourceRow(src.kind, stored) : null;
  if (!row || !('userId' in ctx)) return row;
  const visible = rows(await executor.execute(sql`SELECT 1 WHERE
    ${nativeSourceAccessSql(ctx.userId, sql`${src.kind}`, sql`${src.id}`, sql`${ctx.orgId}`)}`));
  return visible.length && await employeeBoundary(ctx, row, executor) ? row : null;
}

/** How many sources one statement reads: fewer documents and wiki pages, which can be large. */
const sourcesPerRead = (kind: NativeMentionSource['kind']) => (kind === 'document' || kind === 'wiki_page' ? 5 : 25);

/**
 * loadNativeSource for many sources: the same rows, access rule and agent boundary, with one read of the reader and one
 * statement for up to sourcesPerRead sources of a kind. Each source goes to `use` once, as its group is read, so that
 * no more than one group of texts is held; the groups come in no promised order. A source the reader may not see is left out.
 */
export async function loadNativeSources(
  ctx: NativeMentionContext, sources: NativeMentionSource[], use: (source: NativeMentionSource, row: NativeSourceRow) => void,
): Promise<void> {
  const byKind = new Map<NativeMentionSource['kind'], Set<string>>();
  for (const source of sources) byKind.set(source.kind, (byKind.get(source.kind) ?? new Set()).add(source.id));
  if (byKind.size === 0) return;
  const actor = await activeActor(ctx);
  if (!actor) return;
  for (const [kind, wanted] of byKind) {
    const ids = [...wanted];
    const size = sourcesPerRead(kind);
    for (let start = 0; start < ids.length; start += size) {
      const stored = nativeSourceRowsSql(ctx.orgId, kind, ids.slice(start, start + size));
      if (!stored) break;
      // `native_source` is no alias of the access rule's own lookups, so its id reaches them.
      const visible = rows<NativeSourceRow>(await db.execute(sql`SELECT native_source.* FROM (${stored}) native_source
        WHERE ${nativeSourceAccessSql(ctx.userId, sql`${kind}`, sql`native_source.id`, sql`${ctx.orgId}`)}`));
      for (const row of visible) if (actorAllows(ctx, actor, row)) use({ kind, id: row.id }, sourceRow(kind, row));
    }
  }
}

/**
 * A task description, a wiki page and a document have many editors and are published on each save, so each person's
 * tag records who put it in (`added_by`, 169): its notice comes from them, whoever saves next. A message or a task
 * comment has one author and records none.
 */
const manyEditors = (kind: NativeMentionSource['kind']) => kind === 'task' || kind === 'wiki_page' || kind === 'document';

/**
 * The references a source carries. A source with many editors saves however many it holds, so the first hundred count,
 * people first (169); a message or a task comment is refused past the limit, and here throws NativeMentionLimitError.
 */
const sourceReferences = (kind: NativeMentionSource['kind'], content: string): NativeMentionRef[] =>
  manyEditors(kind) ? leadingNativeMentions(content) : extractNativeMentions(content);

type StoredMentionRef = (typeof nativeReferenceStates.$inferSelect)['current_refs'][number];

/** One save of a source with many editors: its content before, and who put in a tag the save brought (undefined: not known). */
export type MentionSave = { previous: string; addedBy: (personId: string) => string | undefined };

/**
 * `refs` with who put in each person's tag: for a tag `save` brought, who the save says (nobody when it doesn't
 * know); for one that was already there, who is recorded. A tag that appears with no save named (an import, an
 * untracked write) has no author.
 */
function withAuthors(refs: NativeMentionRef[], recorded: StoredMentionRef[], save?: MentionSave): StoredMentionRef[] {
  const before = save ? new Set(leadingNativeMentions(save.previous).filter(ref => ref.resource_type === 'person').map(ref => ref.resource_id)) : null;
  const known = new Map(recorded.filter(ref => ref.resource_type === 'person').map(ref => [ref.resource_id, ref.added_by]));
  return refs.map(ref => {
    if (ref.resource_type !== 'person') return ref;
    const author = save && !before!.has(ref.resource_id) ? save.addedBy(ref.resource_id) : known.get(ref.resource_id);
    return author ? { ...ref, added_by: author } : ref;
  });
}

async function reconcileWithin(executor: CoreDatabaseTransaction, orgId: string, source: NativeMentionSource, save?: MentionSave) {
  const current = await loadNativeSource({ orgId }, source, executor, true);
  if (!current) {
    await executor.update(nativeReferenceStates).set({ current_refs: [], is_deleted: true, updated_at: new Date() })
      .where(and(eq(nativeReferenceStates.org_id, orgId), eq(nativeReferenceStates.source_kind, source.kind), eq(nativeReferenceStates.source_id, source.id)));
    return null;
  }
  let refs: StoredMentionRef[];
  try { refs = sourceReferences(source.kind, current.content); }
  catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; refs = []; }
  if (manyEditors(source.kind) && refs.some(ref => ref.resource_type === 'person')) {
    const [recorded] = await executor.select({ refs: nativeReferenceStates.current_refs }).from(nativeReferenceStates).where(and(
      eq(nativeReferenceStates.org_id, orgId), eq(nativeReferenceStates.source_kind, source.kind), eq(nativeReferenceStates.source_id, source.id)));
    refs = withAuthors(refs as NativeMentionRef[], recorded?.refs ?? [], save);
  }
  const contentHash = nativeContentHash(current.content);
  const [state] = await executor.insert(nativeReferenceStates).values({
    org_id: orgId, source_kind: source.kind, source_id: source.id,
    content_hash: contentHash, current_refs: refs,
  }).onConflictDoUpdate({
    target: [nativeReferenceStates.org_id, nativeReferenceStates.source_kind, nativeReferenceStates.source_id],
    set: {
      current_refs: refs, content_hash: contentHash, is_deleted: false, updated_at: new Date(),
      revision: sql`CASE WHEN ${nativeReferenceStates.content_hash} = ${contentHash}
        THEN ${nativeReferenceStates.revision} ELSE ${nativeReferenceStates.revision} + 1 END`,
    },
  }).returning();
  return { state: state!, current, refs };
}

export type AgentMentionResult = { skipped_mention_names?: string[] };
type AgentMentionSave = { kind: 'task' | 'wiki_page'; id: string; previous: string | null; content: string | null };

/**
 * Record additions before the save commits. Only the bound employee can send
 * notices for these additions. Never fall back to the requester. A bundle of
 * tasks shares one allowance. A later edit must not spend it again.
 */
export async function saveAgentMentions(
  tx: CoreDatabaseTransaction, orgId: string, employeeId: string | null | undefined, saves: AgentMentionSave[],
): Promise<AgentMentionResult> {
  if (!nativeMentionsEnabled()) return {};
  const relevant = saves.filter(save => save.previous !== save.content && [save.previous, save.content].some(
    body => body && leadingNativeMentions(body).some(ref => ref.resource_type === 'person')));
  if (!relevant.length) return {};

  const [employee] = employeeId ? await tx.select({ user_id: agentEmployees.user_id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId),
      eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false))).limit(1) : [];
  const ctx = employee?.user_id && employeeId ? { orgId, userId: employee.user_id, employeeId } : null;
  const actor = ctx && await activeActor(ctx, tx);
  const writer = ctx && actor?.kind === 'agent' && actor.employee_id === employeeId && !actor.is_defty_system ? ctx : null;
  const visible = writer && await visiblePersonIds(await peopleViewer(orgId, writer.userId, tx), tx);
  const skipped: string[] = [];
  let remaining: number | undefined;
  for (const { kind, id, previous } of relevant) {
    const source = { kind, id };
    const added: string[] = [];
    const reconciled = await reconcileWithin(tx, orgId, source, {
      previous: previous ?? '',
      addedBy(personId) {
        added.push(personId);
        return writer?.userId;
      },
    });
    if (!reconciled) continue;
    const { state, refs } = reconciled;
    const retained = new Set(refs.filter(ref => ref.resource_type === 'person').map(ref => ref.resource_id));
    const published = state.published_person_ids.filter(personId => retained.has(personId) && !added.includes(personId));
    const queued: string[] = [];
    if (writer && added.length && await loadNativeSource(writer, source, tx)) {
      const people = await tx.select({ id: users.id, name: users.name }).from(users)
        .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
        .where(and(inArray(users.id, added), eq(users.kind, 'human')));
      const names = new Map(people.map(person => [person.id, person.name]));
      for (const personId of added) {
        if (!names.has(personId) || !canSeePerson(visible, personId)) continue;
        if (remaining === undefined) {
          // Serialize the count and inserts across all tasks and pages for this employee.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
            ${`agent-mentions:${orgId}:${writer.userId}`}, 0))`);
          const [recent] = await tx.select({ used: count() }).from(nativeMentionDeliveries)
            .innerJoin(nativeReferenceStates, eq(nativeReferenceStates.id, nativeMentionDeliveries.source_state_id))
            .where(and(eq(nativeMentionDeliveries.org_id, orgId), eq(nativeReferenceStates.org_id, orgId),
              eq(nativeMentionDeliveries.actor_user_id, writer.userId), inArray(nativeReferenceStates.source_kind, ['task', 'wiki_page']),
              gte(nativeMentionDeliveries.created_at, sql`clock_timestamp() - interval '1 hour'`)));
          remaining = Math.min(5, 30 - (recent?.used ?? 0));
        }
        if (remaining <= 0 || !await loadNativeSource({ orgId, userId: personId }, source, tx)) {
          skipped.push(names.get(personId)?.trim() || 'Someone');
          continue;
        }
        remaining--;
        queued.push(personId);
      }
    }
    if (!queued.length && published.length === state.published_person_ids.length) continue;
    const revision = state.publication_revision + 1;
    await tx.update(nativeReferenceStates).set({
      published_person_ids: [...published, ...queued], publication_revision: revision, updated_at: new Date(),
    }).where(and(eq(nativeReferenceStates.id, state.id), eq(nativeReferenceStates.org_id, orgId)));
    if (writer) for (const personId of queued) {
      await queueMentionDelivery(tx, orgId, state.id, revision, personId, writer.userId, true);
    }
  }
  return skipped.length ? { skipped_mention_names: skipped } : {};
}

async function queueMentionDelivery(
  tx: CoreDatabaseTransaction, orgId: string, stateId: string, revision: number,
  recipient: string, actorId: string, employeeSave = false,
) {
  const [delivery] = await tx.insert(nativeMentionDeliveries).values({
    org_id: orgId, source_state_id: stateId, publication_revision: revision,
    recipient_user_id: recipient, actor_user_id: actorId,
    // The transaction may have started before it waited for the hourly allowance.
    ...(employeeSave ? { created_at: sql`clock_timestamp()` } : {}),
  }).onConflictDoNothing().returning();
  if (delivery) await enqueue(QUEUE_NAMES.AGENT_JOBS, 'native-mention-deliver',
    { orgId, deliveryId: delivery.id },
    { orgId, dedupeKey: `native-mention:${delivery.id}`, executor: tx, maxAttempts: 5 });
}

export async function reconcileNativeMentions(orgId: string, source: NativeMentionSource, save?: MentionSave) {
  NativeMentionSourceSchema.parse(source);
  return db.transaction(tx => reconcileWithin(tx, orgId, source, save));
}

/**
 * `employeeAuthor` (drives S3 fix round 1): only the document store listener
 * sets it (lib/document-mentions.ts), for a store holding an employee's edits
 * and no person's. A document's mentions are then published as that
 * employee's own user, bound to `ctx.employeeId`, with its own grants: every
 * check below still applies (edit on the document, the people rule, each
 * recipient's access). Never for Defty's own user, and never for any other
 * source kind.
 *
 * A guest's mention, from any source they can write in (G1, the owner's
 * ruling of 4 Dec 2026, for documents; 169 for tasks, task comments and wiki
 * pages), tells a person only when that person can open the source AND the
 * guest can already see them (the people rule); anyone else is told nothing.
 * The delivery checks the people rule again (deliverNativeMentionLocked, fix
 * round 1). Team-wide wiki pages stay refused: a guest doesn't write them.
 *
 * In a source with many editors each new tag is told in the name of the
 * person who put it in (`added_by`), and by what they may tell: the people
 * rule is read as them, not as whoever saved last. Tasks and wiki pages skip
 * tags with no known author. Only a save can publish another writer's tags.
 * In documents an unknown author stays unnamed on save and a manual publisher
 * takes credit for the tag. Someone who tags themselves is told nothing.
 */
export async function publishNativeMentions(
  ctx: NativeMentionContext, source: NativeMentionSource, expectedHash: string,
  options: { employeeAuthor?: boolean; fromSave?: boolean } = {},
) {
  if (!nativeMentionsEnabled()) throw new NativeMentionError('NATIVE_MENTIONS_DISABLED', 'Native mention publication is disabled', 403);
  const actor = await activeActor(ctx);
  if (!actor) throw new NativeMentionError('NOT_FOUND', 'Source not found', 404);
  const employeeAuthor = options.employeeAuthor === true && source.kind === 'document' && actor.kind === 'agent'
    && Boolean(ctx.employeeId) && actor.employee_id === ctx.employeeId && !actor.is_defty_system;
  if (actor.kind !== 'human' && !employeeAuthor) throw new NativeMentionError('FORBIDDEN', 'Human publication intent is required', 403);
  // A guest's mention of someone they share no space with is blocked, the
  // same as an unknown id (lib/people-visibility.ts). Read before the
  // transaction: it uses the shared pool and must not hold a second
  // connection while the transaction holds one.
  const visible = await visiblePersonIds(await peopleViewer(ctx.orgId, ctx.userId));
  return db.transaction(async tx => {
    const current = await loadNativeSource(ctx, source, tx, true);
    if (!current) throw new NativeMentionError('NOT_FOUND', 'Source not found', 404);
    if ((source.kind === 'message' || source.kind === 'task_comment')
      && current.owner_user_id !== ctx.userId) {
      throw new NativeMentionError('FORBIDDEN', 'Only the content author can publish mentions', 403);
    }
    // A document's mentions are published by someone who can edit it (drives S3), never by a reader.
    if (source.kind === 'document' && !roleAtLeast(await documentRoleFor(ctx.userId, ctx.orgId, source.id, tx), 'edit')) {
      throw new NativeMentionError('FORBIDDEN', 'Only an editor can publish the mentions in a document', 403);
    }
    // A guest's mention tells a person only when both checks below hold: the guest can see them (canSeePerson, the
    // people rule) and they can open the source (loadNativeSource as them). A guest never writes team-wide pages.
    if (isGuestRole(actor.role) && source.kind === 'wiki_page' && rows(await tx.execute(sql`SELECT 1 FROM wiki_pages w
      WHERE w.id = ${source.id} AND w.org_id = ${ctx.orgId} AND w.scope = 'org'`)).length > 0) {
      throw new NativeMentionError('FORBIDDEN', 'Mention publication is not available for this source', 403);
    }
    if (nativeContentHash(current.content) !== expectedHash) {
      throw new NativeMentionError('NATIVE_MENTION_REVISION_CONFLICT', 'Content changed. Save or reload before notifying mentions.', 409);
    }
    try { sourceReferences(source.kind, current.content); }
    catch (error) {
      if (error instanceof NativeMentionLimitError) throw new NativeMentionError('NATIVE_MENTION_LIMIT', error.message, 400);
      throw error;
    }
    const reconciled = await reconcileWithin(tx, ctx.orgId, source);
    if (!reconciled) throw new NativeMentionError('NOT_FOUND', 'Source not found', 404);
    const { state, refs } = reconciled;
    // 168 M1: an edit that keeps a person's tag refreshes the text their notice shows (before "unchanged" returns).
    if (source.kind === 'message') await refreshMessageMentionText(tx, ctx.orgId, state.id, current.content);
    const mentionedIds = refs.filter(ref => ref.resource_type === 'person').map(ref => ref.resource_id);
    const currentIds = mentionedIds.filter(id => id !== ctx.userId);
    const oldIds = state.published_person_ids;
    const shared = manyEditors(source.kind);
    const authors = new Map(shared ? state.current_refs.filter(ref => ref.resource_type === 'person' && ref.added_by)
      .map(ref => [ref.resource_id, ref.added_by!]) : []);
    if (source.kind === 'document' && !options.fromSave) for (const id of mentionedIds) if (!oldIds.includes(id) && !authors.has(id)) authors.set(id, ctx.userId);
    const speakerOf = (id: string) => authors.get(id) ?? ctx.userId;
    // Keep everyone's tags in recordedIds. A manual publication leaves other writers' additions pending.
    const pending = mentionedIds.filter(id => {
      if (oldIds.includes(id)) return false;
      if (source.kind !== 'task' && source.kind !== 'wiki_page') return true;
      return options.fromSave ? authors.has(id) : authors.get(id) === ctx.userId;
    });
    // Someone who tagged themselves counts as told: the next person to save must not tell them.
    const ownTags = pending.filter(id => authors.get(id) === id);
    const additions = pending.filter(id => speakerOf(id) !== id);
    // A document, a task description and a wiki page have many editors and publish on each save
    // (drives S3 fix round 1; tags notify on save): someone already told stays told, so editors taking
    // turns, the tagged person included, never tell each other again. A message or task comment has one author.
    const recordedIds = shared ? mentionedIds : currentIds;
    // A chat message tells the chat's members only, as the delivery does (notification-policy not_space_member; an
    // agent is told as before). Someone left out, such as a public chat's reader, is not recorded as told, so an edit
    // after they join tells them (M2).
    const chatMembers = source.kind === 'message' && current.space_id && additions.length > 0
      ? new Set((await tx.select({ id: users.id }).from(users)
        .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, ctx.orgId), eq(orgMembers.is_active, true)))
        .where(and(inArray(users.id, additions), or(eq(users.kind, 'agent'),
          sql`EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = ${current.space_id} AND sm.user_id = ${users.id})`)))).map(row => row.id))
      : null;
    const eligible: string[] = [];
    let blocked = 0;
    const speakers = new Map<string, Awaited<ReturnType<typeof mentionSpeaker>>>([[ctx.userId, { visible }]]);
    for (const id of additions) {
      const speakerId = speakerOf(id);
      if (!speakers.has(speakerId)) speakers.set(speakerId, await mentionSpeaker(ctx.orgId, speakerId, source, tx));
      const speaker = speakers.get(speakerId);
      if (speaker && canSeePerson(speaker.visible, id) && (!chatMembers || chatMembers.has(id))
        && await loadNativeSource({ orgId: ctx.orgId, userId: id }, source, tx)) eligible.push(id);
      else blocked++;
    }
    const publishedIds = recordedIds.filter(id => oldIds.includes(id) || eligible.includes(id) || ownTags.includes(id));
    const changed = eligible.length > 0 || ownTags.length > 0 || oldIds.some(id => !recordedIds.includes(id));
    if (!changed) return { source, content_hash: expectedHash, status: 'unchanged' as const, queued_count: 0, blocked_count: blocked };
    const publicationRevision = state.publication_revision + 1;
    await tx.update(nativeReferenceStates).set({
      published_person_ids: publishedIds, publication_revision: publicationRevision, updated_at: new Date(),
      ...(shared ? { current_refs: state.current_refs.map(ref => ref.resource_type === 'person' && authors.has(ref.resource_id)
        ? { ...ref, added_by: authors.get(ref.resource_id)! } : ref) } : {}),
    }).where(and(eq(nativeReferenceStates.id, state.id), eq(nativeReferenceStates.org_id, ctx.orgId)));
    for (const recipient of eligible) {
      await queueMentionDelivery(tx, ctx.orgId, state.id, publicationRevision, recipient, speakerOf(recipient));
    }
    return { source, content_hash: expectedHash, status: 'queued' as const, queued_count: eligible.length, blocked_count: blocked };
  });
}

/**
 * The recorded author of a tag someone else's save publishes, or null when nothing may be told in their name any
 * more: they left, or (for a document) they can no longer edit it. A person, or an employee for its own writing in a
 * document; never Defty's own user.
 */
async function mentionSpeaker(orgId: string, userId: string, source: NativeMentionSource, tx: CoreDatabaseTransaction) {
  const author = await activeActor({ orgId, userId }, tx);
  if (!author) return null;
  if (author.kind !== 'human' && !(author.kind === 'agent' && source.kind === 'document' && author.employee_id && !author.is_defty_system)) return null;
  if (source.kind === 'document' && !roleAtLeast(await documentRoleFor(userId, orgId, source.id, tx), 'edit')) return null;
  return { visible: await visiblePersonIds(await peopleViewer(orgId, userId, tx), tx) };
}

/**
 * A chat mention stores the message's text with the notice (storedMessagePreview, at delivery). When the author
 * edits the message, each person still tagged in it (current_refs, just reconciled in this transaction) has the
 * stored text of their delivered notices rewritten to the edited message: their attention item and their
 * notification. Someone the edit untagged keeps what they were sent and never gets the new text; an agent's passive
 * feed (no notification, no text) is left alone; an unchanged text writes nothing. Called from publication, which
 * runs only for the content's current version (a superseded job ends on its revision conflict first).
 */
async function refreshMessageMentionText(tx: CoreDatabaseTransaction, orgId: string, stateId: string, content: string) {
  const body = storedMessagePreview(content) || null;
  const stillTagged = sql`nd.org_id = ${orgId} AND nd.source_state_id = ${stateId} AND nd.status = 'delivered'
    AND nr.id = nd.source_state_id AND nr.org_id = nd.org_id
    AND nr.current_refs @> jsonb_build_array(jsonb_build_object('resource_type', 'person', 'resource_id', nd.recipient_user_id::text))`;
  // The entry before its notice, as everywhere (message-notice-edit.ts, attention-maintenance.ts).
  // A person's item only: an agent's keeps no text, and neither does one closed long ago (attention-maintenance.ts).
  // Its notice may be gone (old-records-retention.ts).
  await tx.execute(sql`UPDATE attention_items ai SET body = ${body}, updated_at = now()
    FROM native_mention_deliveries nd, native_reference_states nr
    WHERE ai.org_id = nd.org_id AND ai.user_id = nd.recipient_user_id AND ai.source_type = 'native_mention' AND ai.source_id = nd.id
      AND ${stillTagged}
      AND EXISTS (SELECT 1 FROM users reader WHERE reader.id = ai.user_id AND reader.kind <> 'agent')
      AND NOT (ai.metadata ? 'retention_redacted_at') AND ai.body IS DISTINCT FROM ${body}`);
  await tx.execute(sql`UPDATE notifications n SET body = ${body}
    FROM native_mention_deliveries nd, native_reference_states nr
    WHERE n.id = nd.id AND n.org_id = nd.org_id AND n.user_id = nd.recipient_user_id AND ${stillTagged}
      AND n.body IS DISTINCT FROM ${body}`);
}

export async function handleNativeMentionReconciliation(data: { orgId: string; source: NativeMentionSource; publishOnCreate?: boolean }) {
  const parsed = NativeMentionSourceSchema.parse(data.source);
  await reconcileNativeMentions(data.orgId, parsed);
}

/**
 * Called only at authenticated human Send/Post/Save boundaries, in the content
 * transaction. `delay` holds the publication back: a task description autosaves
 * as the person types, and a publication whose content a later save replaced
 * stops at its hash check, so only the save after a pause tells anyone.
 * `previous` is what a task or wiki page said before this save (nothing for a
 * new one): the tags the save added are this person's. Answers whether a
 * publication was queued.
 */
export async function enqueueNativeMentionPublication(
  executor: CoreDatabaseTransaction,
  ctx: NativeMentionContext, source: NativeMentionSource, content: string,
  options: { delay?: number; revision?: string; previous?: string | null } = {},
): Promise<boolean> {
  if (!nativeMentionsEnabled()) return false;
  const actor = await activeActor(ctx, executor);
  if (actor?.kind !== 'human') return false;
  const refs = sourceReferences(source.kind, content);
  if (!refs.some(ref => ref.resource_type === 'person')) {
    const [state] = await executor.select({ published: nativeReferenceStates.published_person_ids, refs: nativeReferenceStates.current_refs })
      .from(nativeReferenceStates).where(and(
        eq(nativeReferenceStates.org_id, ctx.orgId), eq(nativeReferenceStates.source_kind, source.kind), eq(nativeReferenceStates.source_id, source.id),
      ));
    if (!state || !(state.published.length || state.refs.some(ref => ref.resource_type === 'person'))) return false;
  }
  // Recorded with the save, in its transaction: the publication may run after someone else has saved.
  if (manyEditors(source.kind)) {
    await reconcileWithin(executor, ctx.orgId, source, { previous: options.previous ?? '', addedBy: () => ctx.userId });
  }
  const contentHash = nativeContentHash(content);
  // A chat message's every Send and edit is its own publication (168 M1 review): a key on the content alone stays
  // reserved after its job, so an edit back to earlier words (A, B, then A) would queue nothing, and the notices
  // would keep B's text. A job for words no longer current ends on its revision conflict and writes nothing.
  const edition = source.kind === 'message' ? `:${randomUUID()}` : '';
  await enqueue(QUEUE_NAMES.AGENT_JOBS, 'native-mention-publish',
    { orgId: ctx.orgId, actorUserId: ctx.userId, source, contentHash },
    { orgId: ctx.orgId, executor, maxAttempts: 5, ...(options.delay ? { delay: options.delay } : {}),
      // A dedupe key stays taken until its finished row is pruned. A save that
      // returns to earlier content must still queue, so saves add their revision.
      dedupeKey: `native-publish:${source.kind}:${source.id}:${contentHash}${options.revision ? ':' + options.revision : ''}${edition}` });
  return true;
}

/** The publication for a person's save of a task or wiki page: `previous` is always needed here. */
export async function enqueueSavedNativeMentionPublication(
  executor: CoreDatabaseTransaction,
  ctx: NativeMentionContext, source: NativeMentionSource, content: string,
  options: { delay?: number; revision?: string; previous: string | null },
) {
  await enqueueNativeMentionPublication(executor, ctx, source, content, options);
}

export async function handleNativeMentionPublication(data: {
  orgId: string; actorUserId: string; source: NativeMentionSource; contentHash: string;
  /** A document store written by this employee alone (lib/document-mentions.ts): published as its own user. */
  actorEmployeeId?: string;
}) {
  if (!nativeMentionsEnabled()) throw new RetryLaterJobError('Native mention publication paused', 60_000);
  const employee = typeof data.actorEmployeeId === 'string' && data.source.kind === 'document' ? data.actorEmployeeId : undefined;
  try {
    await publishNativeMentions({ orgId: data.orgId, userId: data.actorUserId, ...(employee ? { employeeId: employee } : {}) },
      data.source, data.contentHash, { employeeAuthor: Boolean(employee), fromSave: true });
  }
  catch (error) {
    // Removed/revoked sources and superseded explicit edits are terminal, never replayed against newer content.
    if (error instanceof NativeMentionError && ['NOT_FOUND', 'FORBIDDEN', 'NATIVE_MENTION_REVISION_CONFLICT'].includes(error.code)) return;
    throw error;
  }
}

/**
 * What `ctx` may be told about each of `refs`, in the order given (duplicates
 * kept). The caller's membership and agent boundary are read once; then one
 * statement per kind present (people, tasks, documents, wiki pages), run one
 * after another, so a call holds at most one pooled connection at a time.
 * Each kind keeps the rule it had when it was looked up one by one: a guest's
 * people, task and document visibility, the wiki page rule, and an agent's
 * project and chat boundary. Nothing is kept between calls.
 */
export async function resolveNativeMentions(ctx: NativeMentionContext, refs: NativeMentionRef[]): Promise<NativeMentionProjection[]> {
  NativeMentionRefsSchema.parse(refs);
  if (refs.length === 0) return [];
  const actor = await activeActor(ctx);
  if (!actor || !actorAllows(ctx, actor, { project_id: null, space_id: null })) return refs.map(ref => ({ ref, state: 'unavailable' }));
  // A guest resolves only the people who share a space with them; anyone
  // else is unavailable, like an unknown id (lib/people-visibility.ts). The
  // view is peopleViewer's, from the same active membership row the actor was
  // read from: org_members.role is never null there, so it is the role alone.
  const viewer: PeopleViewer = { orgId: ctx.orgId, userId: ctx.userId, guest: isGuestRole(actor.role) };
  const idsOf = (kind: NativeMentionRef['resource_type']) =>
    [...new Set(refs.filter(ref => ref.resource_type === kind).map(ref => ref.resource_id))];
  const personIds = idsOf('person'), taskIds = idsOf('task'), documentIds = idsOf('document'), wikiIds = idsOf('wiki_page');
  const found = new Map<string, Record<string, unknown>>();
  const keep = (kind: NativeMentionRef['resource_type'], list: Array<Record<string, unknown> & { id: string }>) => {
    for (const { id, ...row } of list) if (!found.has(`${kind}:${id}`)) found.set(`${kind}:${id}`, row);
  };
  const hints = new Map<string, string>();
  if (personIds.length) {
    type Person = { id: string; label: string; agent: (Pick<AgentAccessEmployeeShape, 'created_by' | 'heartbeat_overrides' | 'project_ids'> & { id: string; name: string }) | null };
    const people = rows<Person>(await db.execute(sql`SELECT u.id, u.name AS label, u.avatar_url, u.kind, u.title AS description,
        (SELECT jsonb_build_object('id', asked_agent.id, 'name', asked_agent.name, 'created_by', asked_agent.created_by, 'heartbeat_overrides', asked_agent.heartbeat_overrides, 'project_ids', asked_agent.project_ids)
          FROM agent_employees asked_agent WHERE u.kind = 'agent' AND asked_agent.user_id = u.id AND asked_agent.org_id = om.org_id
            AND asked_agent.is_deleted = false ORDER BY asked_agent.is_active DESC, (asked_agent.id = u.agent_employee_id) DESC, asked_agent.id LIMIT 1) AS agent
      FROM users u JOIN org_members om ON om.user_id = u.id
      WHERE om.org_id = ${ctx.orgId} AND om.is_active = true AND u.id = ANY(${sql.param(personIds)}::text[])
        AND ${personVisibleSql(viewer, sql`u.id`)}
        AND (u.kind <> 'agent' OR EXISTS (SELECT 1 FROM agent_employees ae
          WHERE ae.user_id = u.id AND ae.org_id = om.org_id
            -- Paused or not: it keeps its name where it was mentioned. Search offers active agents only.
            AND (ae.is_deleted = false OR ${canonicalDeftySql})))`));
    keep('person', people.map(row => ({ ...row, label: row.agent?.name?.trim() || row.label })));
    // What a person may ask an agent to do; an agent reading a mention asks nobody.
    if (!ctx.employeeId) {
      const byEmployee = await accessHints(viewer, people.flatMap(({ agent }) => agent ? [agent] : []));
      for (const { id, agent } of people) {
        const hint = agent && byEmployee.get(agent.id);
        if (hint) hints.set(id, hint);
      }
    }
  }
  if (taskIds.length) {
    keep('task', rows<{ id: string; project_id: string }>(await db.execute(sql`SELECT t.id, p.prefix || '-' || t.number || ' · ' || t.title AS label,
      '/tasks?task=' || t.id AS href, t.project_id
      FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
      WHERE t.org_id = ${ctx.orgId} AND t.id = ANY(${sql.param(taskIds)}::text[]) AND t.is_deleted = false
        AND p.is_deleted = false AND ${nativeTaskAccessSql(ctx.userId)}`))
      .filter(row => actorAllows(ctx, actor, { project_id: row.project_id, space_id: null })));
  }
  // Only someone who can open the document gets its title (F3); behind the flag, like the rest of S3.
  if (documentIds.length && nativeMentionsEnabled()) {
    keep('document', await db.select({ id: documents.id, label: sql<string>`coalesce(nullif(btrim(${documents.title}), ''), 'Untitled')`, href: sql<string>`'/d/' || ${documents.id}` })
      .from(documents).where(and(inArray(documents.id, documentIds), visibleDocumentCondition(ctx.userId, ctx.orgId))));
  }
  if (wikiIds.length) {
    // loadNativeSource's wiki page, its access rule and the agent boundary, for every page at once. The page is
    // `mention_wiki`, not `w`: the access rule's own lookup is aliased `w` and must compare its page to this one.
    keep('wiki_page', rows<{ id: string; label: string; href: string; space_id: string | null }>(await db.execute(sql`SELECT mention_wiki.id,
        mention_wiki.title AS label, '/knowledge?slug=' || mention_wiki.slug AS href, mention_wiki.space_id
      FROM wiki_pages mention_wiki
      WHERE mention_wiki.org_id = ${ctx.orgId} AND mention_wiki.id = ANY(${sql.param(wikiIds)}::text[])
        AND mention_wiki.is_deleted = false
        AND ${nativeSourceAccessSql(ctx.userId, sql`'wiki_page'`, sql`mention_wiki.id`, sql`mention_wiki.org_id`, { planOnce: true })}`))
      .filter(row => actorAllows(ctx, actor, { project_id: null, space_id: row.space_id }))
      .map(({ id, label, href }) => ({ id, label, href })));
  }
  if (ctx.audience) {
    const visibleTo = { person: peopleVisibleToAudience, task: tasksVisibleToAudience, document: documentsVisibleToAudience, wiki_page: wikiPagesVisibleToAudience };
    for (const kind of ['person', 'task', 'document', 'wiki_page'] as const) {
      const visible = await visibleTo[kind](ctx.audience, idsOf(kind));
      for (const id of idsOf(kind)) if (!visible.has(id)) found.delete(`${kind}:${id}`);
    }
  }
  return refs.map(ref => {
    const row = found.get(`${ref.resource_type}:${ref.resource_id}`);
    if (!row) return { ref, state: 'unavailable' as const };
    return {
      ref, state: 'available' as const, label: String(row.label),
      href: typeof row.href === 'string' ? row.href : undefined,
      group: ref.resource_type === 'task' ? 'Tasks' as const : ref.resource_type === 'wiki_page' ? 'Wikis' as const :
        ref.resource_type === 'document' ? 'Documents' as const :
        row.kind === 'agent' ? 'Agents' as const : 'People' as const,
      avatar_url: typeof row.avatar_url === 'string' ? row.avatar_url : null,
      description: typeof row.description === 'string' ? row.description : null,
      ...(ref.resource_type === 'person' && hints.has(ref.resource_id) ? { ask_for_access: hints.get(ref.resource_id) } : {}),
    };
  });
}

/** `spaceId`: the room the reference is written in, whose missing agents are marked. */
export async function searchNativeMentions(ctx: NativeMentionContext, query: string, spaceId?: string) {
  if (!(await employeeBoundary(ctx, { project_id: null, space_id: null }))) return [];
  const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
  // A guest finds only the people who share a space with them (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.orgId, ctx.userId);
  // Whoever is called exactly this is among the ones that are answered, however many others match.
  const people = rows<{ id: string; handle: string | null }>(await db.execute(sql`SELECT id, handle FROM (
    SELECT u.id, u.kind, agent.slug AS handle, row_number() OVER (PARTITION BY u.kind
      ORDER BY NOT (lower(u.name) = lower(${query}) OR coalesce(agent.exact, false)), u.name, u.id) AS ordinal
    FROM users u JOIN org_members om ON om.user_id = u.id
    LEFT JOIN LATERAL (SELECT ae.slug, lower(${query}) IN (lower(ae.name), lower(ae.slug)) AS exact FROM agent_employees ae
      WHERE u.kind = 'agent' AND ae.org_id = om.org_id AND ae.user_id = u.id AND ae.is_active = true
        AND (ae.is_deleted = false OR ${canonicalDeftySql}) AND (u.name ILIKE ${pattern} OR ae.name ILIKE ${pattern} OR ae.slug ILIKE ${pattern})
      ORDER BY exact DESC, ae.id LIMIT 1) agent ON true
    WHERE om.org_id = ${ctx.orgId} AND om.is_active = true
      AND ${personVisibleSql(viewer, sql`u.id`)}
      AND ${personVisibleToAudienceSql(ctx.audience, sql`u.id`)}
      AND ((u.kind = 'human' AND u.name ILIKE ${pattern}) OR agent.slug IS NOT NULL)
    ) candidates WHERE ordinal <= 8 ORDER BY kind, ordinal LIMIT 16`));
  const tasks = rows<{ id: string }>(await db.execute(sql`SELECT t.id FROM tasks t
    JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
    WHERE t.org_id = ${ctx.orgId} AND t.is_deleted = false AND p.is_deleted = false
      AND ${nativeTaskAccessSql(ctx.userId)}
      AND ${taskVisibleToAudienceSql(ctx.audience, taskAliasColumns('t'))}
      AND (t.title ILIKE ${pattern} OR (p.prefix || '-' || t.number) ILIKE ${pattern})
    ORDER BY t.updated_at DESC LIMIT 8`));
  // Keep wiki_pages unaliased for the audience condition. The inner source check uses w.
  const wiki = rows<{ id: string }>(await db.execute(sql`SELECT wiki_pages.id FROM wiki_pages
    WHERE wiki_pages.org_id = ${ctx.orgId} AND wiki_pages.is_deleted = false AND wiki_pages.title ILIKE ${pattern}
      AND ${nativeSourceAccessSql(ctx.userId, sql`'wiki_page'`, sql`wiki_pages.id`, sql`wiki_pages.org_id`)}
      AND ${wikiPageVisibleToAudienceSql(ctx.audience)}
    ORDER BY wiki_pages.updated_at DESC LIMIT 8`));
  const docs = nativeMentionsEnabled() ? await documentMentionSearchQuery(ctx.userId, ctx.orgId, pattern, ctx.audience) : [];
  const items = (await resolveNativeMentions(ctx, [
    ...people.map(row => nativeMentionRef('person', row.id)),
    ...tasks.map(row => nativeMentionRef('task', row.id)),
    ...wiki.map(row => nativeMentionRef('wiki_page', row.id)),
    ...docs.map(row => nativeMentionRef('document', row.id)),
  ])).filter(item => item.state === 'available').map(item => {
    const handle = item.group === 'Agents' && people.find(row => row.id === item.ref.resource_id)?.handle;
    return handle ? { ...item, agent_handle: handle } : item;
  });
  if (!spaceId) return items;
  const absent = await agentsOutside(ctx, spaceId, people.map(row => row.id));
  return items.map(item => {
    const type = item.ref.resource_type === 'person' && absent.get(item.ref.resource_id);
    if (!type) return item;
    return type === 'private' ? { ...item, not_in_room: true } : { ...item, description: 'Not in this conversation' };
  });
}

/** Which of `userIds` are connected agents that cannot see the room `spaceId`, asked by a member of it. Everyone sees a public one. */
async function agentsOutside(ctx: NativeMentionContext, spaceId: string, userIds: string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const outside = await db.execute(sql`SELECT ae.user_id, s.type FROM agent_employees ae JOIN spaces s ON s.id = ${spaceId} AND s.org_id = ae.org_id
    WHERE ae.org_id = ${ctx.orgId} AND ae.user_id = ANY(${sql.param(userIds)}::text[]) AND ae.is_deleted = false AND NOT ${canonicalDeftySql}
      AND s.type <> 'public' AND ae.is_active = true AND NOT ${postingOnlyColumnSql(sql`ae.disabled_tools`)}
      AND EXISTS (SELECT 1 FROM space_members asker WHERE asker.space_id = s.id AND asker.user_id = ${ctx.userId})
      AND NOT EXISTS (SELECT 1 FROM space_members seat WHERE seat.space_id = s.id AND seat.user_id = ae.user_id)`);
  return new Map(rows<{ user_id: string; type: string }>(outside).map(row => [row.user_id, row.type]));
}

/** The documents `userId` can open whose title matches `pattern` (an ILIKE pattern), newest first (drives S3). */
export function documentMentionSearchQuery(userId: string, orgId: string, pattern: string, audience?: DeftyAudience) {
  return db.select({ id: documents.id }).from(documents)
    .where(and(visibleDocumentCondition(userId, orgId), documentVisibleToAudienceSql(audience, documents.id), ilike(documents.title, pattern)))
    .orderBy(desc(documents.updated_at)).limit(8);
}

/**
 * GET /api/documents/:id/mentioned-in's list (drives S3): the sources whose
 * current references name the document, each only where `userId` can see it
 * (nativeSourceAccessSql: a task or task comment by task visibility, a
 * document by F3, a wiki page by its rule), with two narrowings the panel
 * asks for: a message only for a member of its chat (not a public chat's
 * reader), and a wiki page also by visibleWikiPageCondition. The document's
 * own references to itself are left out. Newest first, at most 100.
 */
export function mentionedInQuery(userId: string, orgId: string, documentId: string): SQL {
  const target = JSON.stringify([{ resource_type: 'document', resource_id: documentId }]);
  return sql`SELECT nr.source_kind, nr.source_id, nr.updated_at FROM native_reference_states nr
    WHERE nr.org_id = ${orgId} AND nr.is_deleted = false
      AND nr.current_refs @> ${target}::jsonb
      AND NOT (nr.source_kind = 'document' AND nr.source_id = ${documentId})
      AND ${nativeSourceAccessSql(userId, sql`nr.source_kind`, sql`nr.source_id`, sql`nr.org_id`)}
      AND (nr.source_kind <> 'message' OR EXISTS (SELECT 1 FROM messages mentioned_message
        JOIN space_members mentioned_member ON mentioned_member.space_id = mentioned_message.space_id AND mentioned_member.user_id = ${userId}
        WHERE mentioned_message.id = nr.source_id AND mentioned_message.org_id = nr.org_id))
      AND (nr.source_kind <> 'wiki_page' OR EXISTS (SELECT 1 FROM wiki_pages
        WHERE wiki_pages.id = nr.source_id AND wiki_pages.org_id = nr.org_id AND ${visibleWikiPageCondition(userId, orgId)}))
    ORDER BY nr.updated_at DESC, nr.id LIMIT 100`;
}

export type MentionedIn = { source_kind: NativeMentionSource['kind']; source_id: string; title: string; link: string; at: string };

/**
 * The places that mention the document, for someone who can open it (the
 * route checks view first). Each is read again as the viewer and must still
 * name the document. Titles only: a message is "Chat message", a task
 * comment its task's title; no source's text is ever returned.
 */
export async function documentMentionedIn(ctx: NativeMentionContext, documentId: string): Promise<MentionedIn[]> {
  if (!(await employeeBoundary(ctx, { project_id: null, space_id: null }))) return [];
  const merged = new Map<string, MentionedIn>();
  const add = (item: MentionedIn) => {
    const key = `${item.source_kind}:${item.source_id}`;
    const existing = merged.get(key);
    if (!existing || Date.parse(item.at) > Date.parse(existing.at)) merged.set(key, item);
  };

  if (nativeMentionsEnabled()) {
    const listed = rows<{ source_kind: string; source_id: string; updated_at: Date | string }>(
      await db.execute(mentionedInQuery(ctx.userId, ctx.orgId, documentId)));
    for (const row of listed) {
      const source = NativeMentionSourceSchema.safeParse({ kind: row.source_kind, id: row.source_id });
      if (!source.success) continue;
      const current = await loadNativeSource(ctx, source.data);
      let named = false;
      try {
        named = Boolean(current && sourceReferences(source.data.kind, current.content).some(ref => ref.resource_type === 'document' && ref.resource_id === documentId));
      } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
      if (!current || !named) continue;
      add({ source_kind: source.data.kind, source_id: source.data.id, title: current.label || 'Untitled', link: current.href,
        at: new Date(row.updated_at).toISOString() });
    }
  }

  for (const linked of await documentLinkedIn(ctx, documentId)) add(linked);

  return [...merged.values()]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 100);
}

export async function nativeMentionBacklinks(ctx: NativeMentionContext, target: NativeMentionRef) {
  const [resolved] = await resolveNativeMentions(ctx, [target]);
  if (resolved?.state !== 'available') throw new NativeMentionError('NOT_FOUND', 'Reference not found', 404);
  const states = await db.select().from(nativeReferenceStates).where(and(
    eq(nativeReferenceStates.org_id, ctx.orgId), eq(nativeReferenceStates.is_deleted, false),
    nativeSourceAccessSql(ctx.userId, sql`${nativeReferenceStates.source_kind}`, sql`${nativeReferenceStates.source_id}`, sql`${nativeReferenceStates.org_id}`),
    sql`${nativeReferenceStates.current_refs} @> ${JSON.stringify([{ resource_type: target.resource_type, resource_id: target.resource_id }])}::jsonb`,
  )).orderBy(desc(nativeReferenceStates.updated_at)).limit(200);
  const backlinks: Array<{ source: NativeMentionSource; label: string; href: string }> = [];
  const sources = states.map(state => NativeMentionSourceSchema.parse({ kind: state.source_kind, id: state.source_id }));
  // Of each source that still names the target, only what the list shows is kept.
  const naming = new Map<string, { label: string; href: string }>();
  await loadNativeSources(ctx, sources, (source, current) => {
    let references: NativeMentionRef[] = [];
    try { references = sourceReferences(source.kind, current.content); } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
    if (references.some(ref => nativeMentionKey(ref) === nativeMentionKey(target))) {
      naming.set(`${source.kind}:${source.id}`, { label: current.label || 'Untitled', href: current.href });
    }
  });
  for (const source of sources) {
    const shown = naming.get(`${source.kind}:${source.id}`);
    if (shown) backlinks.push({ source, ...shown });
  }
  return { backlinks, count: backlinks.length, limited: backlinks.length === 200 };
}

/**
 * Where a mention was made, for its notice title (168 M1): "#<room>" for a
 * channel, "a direct message" for a direct, group or agent conversation, the
 * task's key and title ("DEFT-42 Review release"), "a comment on DEFT-42", or
 * a wiki page's title. Only for a recipient who can open the source (checked
 * by the caller); a place that cannot be named falls back to the plain word.
 */
async function mentionPlace(executor: Executor, orgId: string, source: NativeMentionSource): Promise<string> {
  const plain = source.kind.replaceAll('_', ' ');
  switch (source.kind) {
    case 'message': {
      const [room] = rows<{ type: string; name: string | null }>(await executor.execute(sql`SELECT s.type::text AS type, s.name
        FROM messages m JOIN spaces s ON s.id = m.space_id AND s.org_id = m.org_id
        WHERE m.id = ${source.id} AND m.org_id = ${orgId}`));
      if (!room) return plain;
      if (room.type === 'dm' || room.type === 'group_dm' || room.type === 'agent_conversation') return 'a direct message';
      return room.name?.trim() ? `#${room.name.trim()}` : plain;
    }
    case 'task':
    case 'task_comment': {
      const [task] = rows<{ key: string | null; title: string | null }>(await executor.execute(source.kind === 'task'
        ? sql`SELECT p.prefix || '-' || t.number AS key, t.title FROM tasks t
            JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id WHERE t.id = ${source.id} AND t.org_id = ${orgId}`
        : sql`SELECT p.prefix || '-' || t.number AS key, t.title FROM task_comments tc
            JOIN tasks t ON t.id = tc.task_id AND t.org_id = tc.org_id
            JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id WHERE tc.id = ${source.id} AND tc.org_id = ${orgId}`));
      const key = task?.key?.trim() || null;
      const title = task?.title?.trim() || null;
      if (source.kind === 'task_comment') return key ? `a comment on ${key}` : title ? `a comment on ${title}` : plain;
      return key && title ? `${key} ${title}` : key ?? title ?? plain;
    }
    case 'wiki_page': {
      const [page] = rows<{ title: string | null }>(await executor.execute(sql`SELECT w.title FROM wiki_pages w
        WHERE w.id = ${source.id} AND w.org_id = ${orgId}`));
      return page?.title?.trim() || plain;
    }
    default:
      return plain;
  }
}

export async function deliverNativeMention(orgId: string, deliveryId: string) {
  return withDbAdvisoryLock(`native-mention-deliver:${orgId}:${deliveryId}`, () => deliverNativeMentionLocked(orgId, deliveryId));
}
async function deliverNativeMentionLocked(orgId: string, deliveryId: string) {
  if (!nativeMentionsEnabled()) throw new RetryLaterJobError('Native mention publication paused', 60_000);
  const delivery = await db.transaction(async tx => {
    const [pending] = await tx.select().from(nativeMentionDeliveries).where(and(
      eq(nativeMentionDeliveries.id, deliveryId), eq(nativeMentionDeliveries.org_id, orgId),
    )).for('update');
    if (!pending || pending.status === 'suppressed') return null;
    // Told before, and the notice was read or deleted since: not told again. Its entry goes a year after it was closed
    // (attention-maintenance.ts), the notice after that (old-records-retention.ts).
    if (pending.status === 'delivered' && (await tx.select({ id: notifications.id }).from(notifications)
      .where(and(eq(notifications.id, deliveryId), eq(notifications.org_id, orgId), eq(notifications.is_read, false)))).length === 0) return null;
    const [state] = await tx.select().from(nativeReferenceStates).where(and(
      eq(nativeReferenceStates.id, pending.source_state_id), eq(nativeReferenceStates.org_id, orgId),
    ));
    const source = state && NativeMentionSourceSchema.parse({ kind: state.source_kind, id: state.source_id });
    const current = source && await loadNativeSource({ orgId, userId: pending.recipient_user_id }, source, tx, true);
    const author = await activeActor({ orgId, userId: pending.actor_user_id }, tx);
    const recipient = await activeActor({ orgId, userId: pending.recipient_user_id }, tx);
    let remainsMentioned = false;
    try { remainsMentioned = Boolean(current && sourceReferences(source!.kind, current.content).some(ref =>
      ref.resource_type === 'person' && ref.resource_id === pending.recipient_user_id)); }
    catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
    if (!state || !source || !current || !author || !recipient || !remainsMentioned) {
      await tx.update(nativeMentionDeliveries).set({ status: 'suppressed', reason: 'source_or_recipient_unavailable', updated_at: new Date() })
        .where(eq(nativeMentionDeliveries.id, deliveryId));
      return null;
    }
    const [actor] = await tx.select({ name: users.name }).from(users).where(eq(users.id, pending.actor_user_id));
    // A tag in a source with many editors names its author only when that is known (`added_by`, as publication read it).
    const unnamed = manyEditors(source.kind) && !state.current_refs.some(ref => ref.resource_type === 'person'
      && ref.resource_id === pending.recipient_user_id && ref.added_by === pending.actor_user_id);
    if ((source.kind === 'task' || source.kind === 'wiki_page') && author.kind === 'agent'
      && (unnamed || !author.employee_id || author.is_defty_system || recipient.kind !== 'human'
        || !await loadNativeSource({ orgId, userId: pending.actor_user_id, employeeId: author.employee_id }, source, tx))) {
      await tx.update(nativeMentionDeliveries).set({ status: 'suppressed', reason: 'source_or_recipient_unavailable', updated_at: new Date() })
        .where(eq(nativeMentionDeliveries.id, deliveryId));
      return null;
    }
    const mentionedBy = (who: string) => unnamed ? 'You were mentioned' : `${who} mentioned you`;
    // The people rule again, as publication applied it (G1 fix round 1): a guest who can no longer see the
    // person (they left the chat they shared) tells them nothing. Anyone else sees everyone, so this is a no-op.
    // A chat message is told to its room's members only (below).
    if (source.kind !== 'message'
      && !canSeePerson(await visiblePersonIds(await peopleViewer(orgId, pending.actor_user_id, tx), tx), pending.recipient_user_id)) {
      await tx.update(nativeMentionDeliveries).set({ status: 'suppressed', reason: 'recipient_not_visible', updated_at: new Date() })
        .where(eq(nativeMentionDeliveries.id, deliveryId));
      return null;
    }
    if (source.kind === 'document') {
      // A document body tells people only, never an agent (drives S3); the notification decides its own policy below.
      if (recipient.kind !== 'human') {
        await tx.update(nativeMentionDeliveries).set({ status: 'suppressed', reason: 'not_a_person', updated_at: new Date() })
          .where(eq(nativeMentionDeliveries.id, deliveryId));
        return null;
      }
      // Owner review (b): the author is named only to a recipient who can see them now (the people rule from the
      // recipient's side: a guest sees only the people they share a chat with). Anyone else reads "A collaborator",
      // as B4's share rows do; the notice carries no id of the author either. Decided here, at delivery.
      const who = await noticeSenderName(orgId, { id: pending.actor_user_id, name: actor?.name }, pending.recipient_user_id, tx);
      return { pending, source, current, title: `${mentionedBy(who)} in ${current.label || 'Untitled'}`, agent: false };
    }
    // The title says who and where (168 M1): "Jordan mentioned you in #Launch room", "… in a direct message",
    // "… in DEFT-42 Review release", "… in a comment on DEFT-42", "… in Launch checklist". The recipient can open
    // the source (loadNativeSource above, as the recipient), so the place's name is theirs to see; the Inbox
    // checks that again on every read (nativeDeliveryAccessSql). The author is named only to a recipient who can
    // see them (the people rule from the recipient's side, as for a document above); anyone else reads
    // "A collaborator".
    const who = await noticeSenderName(orgId, { id: pending.actor_user_id, name: actor?.name }, pending.recipient_user_id, tx);
    const title = `${mentionedBy(who)} in ${await mentionPlace(tx, orgId, source)}`;
    if (recipient.kind !== 'agent') {
      // A tag always arrives unless the person can't see it: Do Not Disturb holds only its browser alert
      // (do-not-disturb.ts), and a muted room or one set to "nothing" still tells them. Not being in the room still drops it.
      const decision = await explainNotificationPolicy({ org_id: orgId, user_id: pending.recipient_user_id, type: 'mention' }, {
        channel: source.kind === 'task' || source.kind === 'task_comment' ? 'tasks' : 'chat',
        spaceId: source.kind === 'message' ? current.space_id : null, isMention: true, directTag: true,
        ...INBOX_THROUGH_DO_NOT_DISTURB,
      }, tx);
      if (!decision.allowed) {
        await tx.update(nativeMentionDeliveries).set({ status: 'suppressed', reason: decision.reason, updated_at: new Date() }).where(eq(nativeMentionDeliveries.id, deliveryId));
        return null;
      }
    }
    return { pending, source, current, title, agent: recipient.kind === 'agent' };
  });
  if (!delivery) return;
  if (delivery.source.kind === 'document') return deliverDocumentMention(orgId, deliveryId, delivery);
  // A mention in a chat message shows the message, as an ordinary chat mention does (routes/messages.ts): the
  // same 200 characters, stored with the notice and shown only while the reader may still read that message
  // (nativeDeliveryAccessSql, checked on every read). It is stored as plain text with each mention (a chip
  // included) kept as its token (storedMessagePreview), which every reader names for themselves when they read it.
  // A task, comment or wiki mention keeps its title alone, and an agent's passive feed is unchanged.
  const body = delivery.source.kind === 'message' && !delivery.agent
    ? storedMessagePreview(delivery.current.content) || null
    : null;
  // Stable sourceEventId makes attention repair idempotent after an uncertain response.
  const attention = await upsertAttentionItem({
    orgId, userId: delivery.pending.recipient_user_id, kind: 'mention', lane: 'needs_you', priority: 'normal',
    dedupeKey: `native-mention:${deliveryId}`, sourceType: 'native_mention', sourceId: deliveryId,
    sourceEventId: `native-mention:${deliveryId}`, title: delivery.title, body, link: delivery.current.href,
    metadata: { native_mention_delivery_id: deliveryId, native_mention_source: delivery.source, passive: true },
  }, { deliver: !delivery.agent });
  // Publish the legacy notification after attention has its durable source event.
  // Its normal backfill can then observe the same event without racing a second projection.
  await db.transaction(async tx => {
    // 168 M1 review: an edit saved while this delivery ran is read here, under a share lock on the message (an edit's
    // publication holds it for update), so the notice is stored with the words as they are now, and an edit's
    // refresh, which skips a delivery not yet delivered, can't leave the older words behind. Only while the
    // person is still tagged: someone the edit untagged keeps the words they were tagged in.
    let stored = body;
    if (body !== null && delivery.source.kind === 'message') {
      const [now] = rows<{ content: string }>(await tx.execute(sql`SELECT content FROM messages
        WHERE org_id = ${orgId} AND id = ${delivery.source.id} AND is_deleted = false FOR SHARE`));
      let stillTagged = false;
      try { stillTagged = Boolean(now && extractNativeMentions(now.content).some(ref =>
        ref.resource_type === 'person' && ref.resource_id === delivery.pending.recipient_user_id)); }
      catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
      if (now && stillTagged) stored = storedMessagePreview(now.content) || null;
      if (stored !== body && attention) await tx.update(attentionItems).set({ body: stored, updated_at: new Date() })
        .where(and(eq(attentionItems.id, attention.id), eq(attentionItems.org_id, orgId)));
    }
    if (!delivery.agent) await tx.insert(notifications).values({
      id: deliveryId, org_id: orgId, user_id: delivery.pending.recipient_user_id,
      type: 'mention', title: delivery.title, body: stored, link: delivery.current.href,
      metadata: { native_mention_delivery_id: deliveryId, native_mention_source: delivery.source },
    }).onConflictDoNothing();
    await tx.update(nativeMentionDeliveries).set({
      status: 'delivered', attention_id: attention?.id ?? null, updated_at: new Date(),
    }).where(and(eq(nativeMentionDeliveries.id, deliveryId), eq(nativeMentionDeliveries.org_id, orgId)));
  });
  if (!delivery.agent && delivery.pending.status !== 'delivered') {
    // Reloaded under the reader's access rule right before it leaves: it may carry the message's text now.
    await emitVisibleNotifications([{ id: deliveryId, org_id: orgId, user_id: delivery.pending.recipient_user_id }])
      .catch(() => console.error('[native-mentions] a mention notification could not be sent'));
  }
  // A mention the person already read in chat before this notice was made (the room was open as it arrived) is seen
  // from the start (168 M1); reading later marks it seen from the read routes (chat-mention-seen.ts).
  if (!delivery.agent && attention && delivery.source.kind === 'message') {
    await markDeliveredMentionSeenIfRead({ orgId, userId: delivery.pending.recipient_user_id, itemId: attention.id });
  }
}

/**
 * A person mentioned in a document body (drives S3): one `document_mention`
 * notification, as a comment mention is (lib/document-comments.ts), through
 * createNotificationIfAllowed, whose attention item S2 keys on the document
 * (`document_mention:<document_id>:<user_id>`, no comment). It names the
 * document by title, links to /d/<id> (at the tag's block, `?block=<id>`, when it has one), and carries `document_id` and no
 * delivery id, so the Inbox shows it only while the reader can open the
 * document (nativeNotificationAccessSql's document branch). The delivery's id
 * is the notification's, so a retry after an uncertain write sends nothing
 * twice.
 */
async function deliverDocumentMention(
  orgId: string, deliveryId: string,
  delivery: { pending: typeof nativeMentionDeliveries.$inferSelect; source: NativeMentionSource; title: string },
) {
  const recipient = delivery.pending.recipient_user_id;
  const [existing] = await db.select({ id: notifications.id }).from(notifications)
    .where(and(eq(notifications.id, deliveryId), eq(notifications.org_id, orgId)));
  // The link opens at the block that holds the tag (168 M4), read from the stored copy publication read.
  const [stored] = existing ? [] : await db.select({ json: documents.content_json }).from(documents)
    .where(and(eq(documents.id, delivery.source.id), eq(documents.org_id, orgId)));
  const blockId = stored ? documentMentionBlockId(stored.json, recipient) : null;
  const created = existing ? null : await createNotificationIfAllowed({
    id: deliveryId, org_id: orgId, user_id: recipient, type: asStoredNotificationType('document_mention'),
    title: delivery.title, body: 'Open the document to read it.',
    link: `/d/${delivery.source.id}${blockId ? `?block=${blockId}` : ''}`,
    metadata: { document_id: delivery.source.id },
  }, { onConflictDoNothing: true });
  const delivered = Boolean(existing || created);
  await db.update(nativeMentionDeliveries).set(delivered
    ? { status: 'delivered', updated_at: new Date() }
    : { status: 'suppressed', reason: 'notification_policy', updated_at: new Date() })
    .where(and(eq(nativeMentionDeliveries.id, deliveryId), eq(nativeMentionDeliveries.org_id, orgId)));
  if (created) {
    try { await emitVisibleNotifications([created]); }
    catch { console.error('[native-mentions] a document mention notification could not be sent'); }
  }
}

export async function listNativeMentionAttention(ctx: NativeMentionContext) {
  if (!(await employeeBoundary(ctx, { project_id: null, space_id: null }))) return [];
  const items = await db.select().from(attentionItems).where(and(
    eq(attentionItems.org_id, ctx.orgId), eq(attentionItems.user_id, ctx.userId),
    eq(attentionItems.source_type, 'native_mention'),
    sql`${attentionItems.state} IN ('open_unseen', 'open_seen', 'acknowledged')`,
    ctx.employeeId ? personalWorkAllowedSql({ kind: 'attention', orgId: ctx.orgId,
      employeeId: ctx.employeeId, delivery: attentionItems.source_id }) : undefined,
    nativeDeliveryAccessSql(ctx.userId, sql`${attentionItems.source_id}`, sql`${attentionItems.org_id}`, { planOnce: true }),
  )).orderBy(desc(attentionItems.last_event_at)).limit(50);
  const visible = [];
  for (const item of items) {
    const metadata = item.metadata as Record<string, unknown>;
    const source = NativeMentionSourceSchema.safeParse(metadata.native_mention_source);
    if (source.success && await loadNativeSource(ctx, source.data)) visible.push(item);
  }
  return visible;
}
