/**
 * A `wiki_write` action applies only to the page revision it was proposed
 * against.
 *
 * When the action row is created, the server records in the row's
 * `before_state` (a column callers never write) the target the requester
 * may see: the page id and a revision digest over exactly the fields the
 * action will write (title, summary, type, content, outgoing related links),
 * or, for a new page, that no page holds the slug yet. Params never carry
 * this target: a page id or digest in params is ignored.
 *
 * At execution the page row is locked, the requester's access is checked
 * again for that exact page, and the digest is recomputed. The write, its
 * version row, its related links and its ops log entry commit together, and
 * only when the digest still matches. Otherwise the action fails for good
 * with a "changed since proposed" message that asks for a new proposal.
 */
import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR } from '@deft/shared';
import {
  agentActions,
  messages,
  wikiLinks,
  wikiOpsLog,
  wikiPages,
  wikiPageVersions,
} from '@deft/db/schema';
import { db } from './db.js';
import { knowledgeTextBy } from './defty-pictures.js';
import { saveAgentMentions, type AgentMentionResult } from './native-mentions.js';
import { logAuditEvent } from './audit.js';
import { askedInValues, requestPlaces, textRoom } from './mcp-tools/request-space.js';
import { resolveVisibleWikiSlugs, writableWikiPageCondition } from './wiki-visibility.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR, isGuestMember } from './guest-org-memory.js';
import { guardNewWikiPageSlug } from './wiki-page-slug.js';

type Executor = Pick<typeof db, 'select'>;
type Params = Record<string, any>;

/** The key under `agent_actions.before_state` that holds the frozen target. */
export const TARGET_KEY = 'wiki_proposal_target';

export type FrozenWikiTarget =
  | { v: 1; mode: 'update'; slug: string; page_id: string | null; revision: string | null }
  | { v: 1; mode: 'create'; slug: string };

/** Marks an execution failure that must end the approval, never reopen it. */
export const TERMINAL_REFUSAL_RESULT = { terminal_refusal: true } as const;

export function isTerminalRefusalResult(result: unknown): boolean {
  return Boolean(result && typeof result === 'object' && !Array.isArray(result)
    && (result as Record<string, unknown>).terminal_refusal === true);
}

export const WIKI_PAGE_CHANGED_ERROR =
  'The wiki page changed after this update was proposed, so it was not applied. Review the current page and propose the update again.';
export const WIKI_PAGE_UNAVAILABLE_ERROR =
  'The wiki page this update was proposed for is no longer available to the requester, so it was not applied.';
export const WIKI_PAGE_NOT_CREATED_ERROR =
  'This page could not be created as proposed. Ask for the proposal again.';
export const WIKI_PROPOSAL_UNVERIFIABLE_ERROR =
  'This wiki proposal does not record the page revision it was made against, so it was not applied. Ask for the update again.';

/**
 * The typed refusals of an approved wiki proposal. Each code names exactly
 * one of the messages above; an approve that ends in one of them answers
 * with a failed result carrying the message and the code.
 */
export const WIKI_PROPOSAL_REFUSALS = {
  WIKI_PAGE_CHANGED: WIKI_PAGE_CHANGED_ERROR,
  WIKI_PAGE_UNAVAILABLE: WIKI_PAGE_UNAVAILABLE_ERROR,
  WIKI_PAGE_NOT_CREATED: WIKI_PAGE_NOT_CREATED_ERROR,
  WIKI_PROPOSAL_UNVERIFIABLE: WIKI_PROPOSAL_UNVERIFIABLE_ERROR,
} as const;

export type WikiProposalRefusalCode = keyof typeof WIKI_PROPOSAL_REFUSALS;

/** The terminal result recorded for a typed wiki proposal refusal. */
export function wikiProposalRefusal(code: WikiProposalRefusalCode) {
  return { ...TERMINAL_REFUSAL_RESULT, refusal_code: code };
}

/** The actions whose execution records typed wiki proposal refusals. */
const WIKI_PROPOSAL_ACTIONS: ReadonlySet<string> = new Set(['wiki_write', 'wiki_create', 'wiki_update']);

/**
 * The code of a typed wiki proposal refusal, or null for anything else: the
 * action is a wiki proposal, the result carries one of the codes above, and
 * the error is exactly that code's message.
 */
export function wikiProposalRefusalCode(action: string, result: unknown, error: unknown): WikiProposalRefusalCode | null {
  if (!WIKI_PROPOSAL_ACTIONS.has(action) || !isTerminalRefusalResult(result)) return null;
  const code = (result as Record<string, unknown>).refusal_code;
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(WIKI_PROPOSAL_REFUSALS, code)) return null;
  return error === WIKI_PROPOSAL_REFUSALS[code as WikiProposalRefusalCode] ? code as WikiProposalRefusalCode : null;
}

function refused(error: string) {
  return { success: false as const, result: { ...TERMINAL_REFUSAL_RESULT }, error };
}

function refusedWith(code: WikiProposalRefusalCode) {
  return { success: false as const, result: wikiProposalRefusal(code), error: WIKI_PROPOSAL_REFUSALS[code] };
}

function slugFromTitle(title: unknown): string {
  const normalized = typeof title === 'string'
    ? title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
    : '';
  return guardNewWikiPageSlug(normalized);
}

function existingSlugOf(params: Params): string | null {
  return typeof params.slug === 'string' && params.slug ? params.slug : null;
}

function writesRelatedLinks(params: Params): boolean {
  return Array.isArray(params.related_slugs) && params.related_slugs.length > 0;
}

/** sha256 digest over a page's field values, as frozen in a proposal target. */
export function revisionDigest(fields: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(fields)).digest('hex')}`;
}

/**
 * Digest over the current values of the fields this action writes. Fields
 * the action leaves alone (confidence, tags, embeddings, timestamps) do not
 * take part, so housekeeping such as a new embedding does not invalidate it.
 */
async function writtenFieldsRevision(
  executor: Executor,
  page: { id: string; title: string; summary: string | null; type: string; content: string },
  params: Params,
): Promise<string> {
  const fields: Record<string, unknown> = {};
  if (params.title) fields.title = page.title;
  if (params.summary) fields.summary = page.summary;
  if (params.type) fields.type = page.type;
  if (params.content) fields.content = page.content;
  if (writesRelatedLinks(params)) {
    fields.related = (await executor
      .select({ target: wikiLinks.target_page_id })
      .from(wikiLinks)
      .where(eq(wikiLinks.source_page_id, page.id))
      .orderBy(asc(wikiLinks.target_page_id))).map((link) => link.target);
  }
  return revisionDigest(fields);
}

/**
 * Values to merge into a new `wiki_write` agent_actions row: the target the
 * requester may write, frozen at proposal time. For `add_knowledge`, the space
 * its name means now: another one may have that name later. Empty for other
 * actions.
 * `callerEmployeeId`: an agent that called with its own key, which names no
 * request, so the text may be from any it has in hand.
 */
export async function wikiProposalTargetValues(
  action: string,
  params: Params,
  orgId: string,
  userId: string,
  executor: Executor = db,
  callerEmployeeId?: string | null,
): Promise<{ before_state?: Record<string, unknown> }> {
  if (action === 'add_knowledge' && params && typeof params === 'object') {
    const { authorizeNativeActionTarget, memberSpaces } = await import('./agent-action-visibility.js');
    const target = await authorizeNativeActionTarget(action, params, orgId, userId, (org, user, archived) => memberSpaces(org, user, archived, executor));
    return 'error' in target ? {} : { before_state: { space_id: target.params.resolved_space_id } };
  }
  if (action !== 'wiki_write' || !params || typeof params !== 'object' || Array.isArray(params) || (params.slug != null && typeof params.slug !== 'string')) return {};
  const slug = existingSlugOf(params);
  if (!slug) {
    return { before_state: { [TARGET_KEY]: { v: 1, mode: 'create', slug: slugFromTitle(params.title) } } };
  }
  const [page] = await executor
    .select({
      id: wikiPages.id,
      title: wikiPages.title,
      summary: wikiPages.summary,
      type: wikiPages.type,
      content: wikiPages.content,
    })
    .from(wikiPages)
    .where(and(
      eq(wikiPages.org_id, orgId),
      eq(wikiPages.slug, slug),
      eq(wikiPages.is_deleted, false),
      writableWikiPageCondition(userId, orgId),
    ))
    .limit(1);
  const target: FrozenWikiTarget = page
    ? { v: 1, mode: 'update', slug, page_id: page.id, revision: await writtenFieldsRevision(executor, page, params) }
    : { v: 1, mode: 'update', slug, page_id: null, revision: null };
  const room = callerEmployeeId
    ? await (await import('./mcp-tools/room-reads.js')).loadRoomReads({ org_id: orgId, employee_id: callerEmployeeId }) : undefined;
  return askedInValues({ room }, { [TARGET_KEY]: target });
}

export function readFrozenTarget(beforeState: unknown): FrozenWikiTarget | null {
  if (!beforeState || typeof beforeState !== 'object' || Array.isArray(beforeState)) return null;
  const target = (beforeState as Record<string, unknown>)[TARGET_KEY];
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
  const value = target as Record<string, unknown>;
  if (value.v !== 1 || typeof value.slug !== 'string') return null;
  if (value.mode === 'create') return { v: 1, mode: 'create', slug: value.slug };
  if (value.mode !== 'update') return null;
  const pageId = typeof value.page_id === 'string' ? value.page_id : null;
  const revision = typeof value.revision === 'string' ? value.revision : null;
  return { v: 1, mode: 'update', slug: value.slug, page_id: pageId, revision };
}

class WikiWriteRefusal extends Error {
  constructor(readonly code: WikiProposalRefusalCode) {
    super(WIKI_PROPOSAL_REFUSALS[code]);
  }
}

type WriteTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
let revisionCheckedHook: ((tx: WriteTransaction) => Promise<void>) | null = null;

class WikiLinkRefusal extends Error {}

async function relatedPageIds(tx: WriteTransaction, params: Params, orgId: string, userId: string): Promise<string[]> {
  if (!writesRelatedLinks(params)) return [];
  const resolved = await resolveVisibleWikiSlugs(tx, orgId, writableWikiPageCondition(userId, orgId), params.related_slugs);
  if ('notFoundSlug' in resolved) throw new WikiLinkRefusal(`Wiki page "${resolved.notFoundSlug}" not found`);
  return resolved.ids;
}

/** Test seam: runs inside the write, after the revision check and before any change. */
export function _setWikiWriteRevisionCheckedHookForTest(hook: ((tx: WriteTransaction) => Promise<void>) | null): void {
  revisionCheckedHook = hook;
}

/** Executes an approved or automatic `wiki_write` action against its frozen target. */
export async function executeWikiWriteAction(input: {
  employeeId?: string | null;
  actionId: string;
  params: Params;
  orgId: string;
  userId: string;
}): Promise<{ success: boolean; result: any; error?: string }> {
  const { actionId, params, orgId, userId } = input;
  if (!params || typeof params !== 'object' || Array.isArray(params) || ![params.slug, params.title, params.content, params.type, params.summary].every((v) => v == null || typeof v === 'string')
    || (params.related_slugs != null && !(Array.isArray(params.related_slugs) && params.related_slugs.every((slug) => typeof slug === 'string')))) return refused('Invalid action target');
  const { title, type: pageType, summary } = params;
  let content = params.content;
  const [row] = await db
    .select({ before_state: agentActions.before_state, source: agentActions.source })
    .from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)))
    .limit(1);
  const writer = { orgId, employeeId: input.employeeId, source: row?.source };
  const target = readFrozenTarget(row?.before_state);
  if (!target) return refusedWith('WIKI_PROPOSAL_UNVERIFIABLE');
  const existingSlug = existingSlugOf(params);
  if ((target.mode === 'update') !== Boolean(existingSlug)) return refusedWith('WIKI_PROPOSAL_UNVERIFIABLE');

  // W2-AI-001: a guest's request never writes team-wide (org) memory. A
  // creation always writes an org page; an update is refused on an org page.
  if (await isGuestMember(orgId, userId)) {
    const [targetPage] = target.mode === 'update' && target.page_id
      ? await db.select({ scope: wikiPages.scope }).from(wikiPages)
        .where(and(eq(wikiPages.id, target.page_id), eq(wikiPages.org_id, orgId))).limit(1)
      : [];
    if (target.mode !== 'update' || !targetPage || targetPage.scope === 'org') {
      return { success: false, result: { ...TERMINAL_REFUSAL_RESULT, code: GUEST_ORG_MEMORY_CODE }, error: GUEST_ORG_MEMORY_ERROR };
    }
  }

  if (target.mode === 'update') {
    if (existingSlug !== target.slug) return refusedWith('WIKI_PROPOSAL_UNVERIFIABLE');
    if (!target.page_id || !target.revision) {
      return refused(`Wiki page "${existingSlug}" not found`);
    }
    const pageId = target.page_id;
    const expectedRevision = target.revision;
    let outcome: {
      notices: AgentMentionResult;
      existing: typeof wikiPages.$inferSelect;
      updates: Record<string, any>;
    };
    try {
      outcome = await db.transaction(async (tx) => {
        // The same page lock as every outgoing-link writer (wiki-page-link-lock.ts).
        const [locked] = await tx
          .select()
          .from(wikiPages)
          .where(and(eq(wikiPages.id, pageId), eq(wikiPages.org_id, orgId)))
          .limit(1)
          .for('no key update');
        if (!locked || locked.is_deleted || locked.slug !== target.slug) {
          throw new WikiWriteRefusal('WIKI_PAGE_UNAVAILABLE');
        }
        const [visible] = await tx
          .select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(eq(wikiPages.id, pageId), eq(wikiPages.org_id, orgId), writableWikiPageCondition(userId, orgId)))
          .limit(1);
        if (!visible) throw new WikiWriteRefusal('WIKI_PAGE_UNAVAILABLE');
        const relatedIds = await relatedPageIds(tx, params, orgId, userId);
        if (await writtenFieldsRevision(tx, locked, params) !== expectedRevision) {
          throw new WikiWriteRefusal('WIKI_PAGE_CHANGED');
        }
        if (revisionCheckedHook) await revisionCheckedHook(tx);

        if (content) content = await knowledgeTextBy(writer, content, locked.content);
        if (isKnowledgePageTooLong(content, locked.content)) throw new WikiLinkRefusal(KNOWLEDGE_PAGE_TOO_LONG_ERROR);

        const updates: Record<string, any> = {};
        if (title) updates.title = title;
        if (summary) updates.summary = summary;
        if (pageType) updates.type = pageType;
        if (content && content !== locked.content) {
          updates.content = content;
          updates.previous_content = locked.content;
        }
        if (updates.content || (title && title !== locked.title)) updates.version = locked.version + 1;
        if (Object.keys(updates).length > 0) {
          if (updates.version !== undefined) {
            await tx.insert(wikiPageVersions).values({
              page_id: locked.id,
              version: locked.version,
              title: locked.title,
              content: locked.content,
              summary: locked.summary,
              edited_by: userId,
            }).onConflictDoNothing({
              target: [wikiPageVersions.page_id, wikiPageVersions.version],
            });
          }
          await tx.update(wikiPages).set(updates).where(eq(wikiPages.id, locked.id));
        }

        if (writesRelatedLinks(params)) {
          await tx.delete(wikiLinks).where(eq(wikiLinks.source_page_id, locked.id));
          for (const id of relatedIds.filter((id) => id !== locked.id)) {
            await tx.insert(wikiLinks).values({ org_id: orgId, source_page_id: locked.id, target_page_id: id }).onConflictDoNothing();
          }
        }

        // The text is from the chat Defty was asked in: where the plan of a step was made, or the room of the message
        // that asked for it. The page's guests are held to it (request-space.ts), and the card says so (wiki-guest-readers.ts).
        const [message] = typeof params.source_message_id === 'string' && params.source_message_id.trim() ? await tx.select({ space_id: messages.space_id })
          .from(messages).where(and(eq(messages.id, params.source_message_id.trim()), eq(messages.org_id, orgId))).limit(1) : [];
        const asked = await textRoom(tx, orgId, [...(message ? [message] : []), ...await requestPlaces(tx, { org_id: orgId }, actionId)],
          locked.space_id ?? locked.origin_space_id);
        await tx.insert(wikiOpsLog).values({
          org_id: orgId,
          operation: 'update',
          page_id: locked.id,
          details: {
            updated_fields: Object.keys(updates), by_agent: true,
            ...(asked ? { changed_fields: ['title', 'content', 'summary'].filter((field) => field in updates && updates[field] !== locked[field as 'title' | 'content' | 'summary']), source_space_id: asked } : {}),
          },
          performed_by: userId,
        });
        const notices = await saveAgentMentions(tx, orgId, input.employeeId, [{
          kind: 'wiki_page', id: locked.id, previous: locked.content, content: updates.content ?? locked.content,
        }]);
        return { existing: locked, updates, notices };
      });
    } catch (error) {
      if (error instanceof WikiWriteRefusal) return refusedWith(error.code);
      if (error instanceof WikiLinkRefusal) return refused(error.message);
      throw error;
    }
    const { existing, notices } = outcome;

    await db
      .update(agentActions)
      .set({
        result: { slug: existingSlug, action: 'updated', ...notices },
        before_state: { content: existing.content, version: existing.version },
        after_state: { content: content || existing.content, version: (existing.version || 0) + 1 },
        executed_at: new Date(),
      })
      .where(eq(agentActions.id, actionId));

    await logAuditEvent({
      orgId,
      actorType: 'agent',
      actorId: userId,
      action: 'wiki_write',
      entityType: 'wiki_page',
      entityId: existing.id,
      beforeState: { content: existing.content },
      afterState: { content: content || existing.content },
      metadata: { action_id: actionId, slug: existingSlug },
    });

    return { success: true, result: { slug: existingSlug, action: 'updated', ...notices } };
  }

  if (!title || !content || !pageType) {
    return { success: false, result: null, error: 'title, content, and type are required for new wiki pages' };
  }
  content = await knowledgeTextBy(writer, content);
  if (isKnowledgePageTooLong(content)) return refused(KNOWLEDGE_PAGE_TOO_LONG_ERROR);

  const slug = slugFromTitle(title);
  // An older proposal may name a reserved address. Never redirect that approval.
  if (slug !== target.slug) return refusedWith('WIKI_PROPOSAL_UNVERIFIABLE');

  const created = await db.transaction(async (tx) => {
    const relatedIds = await relatedPageIds(tx, params, orgId, userId);
    // The slug is unique per workspace, deleted pages included: when it is
    // no longer free, nothing is inserted and the proposal is refused.
    const [inserted] = await tx
      .insert(wikiPages)
      .values({
        org_id: orgId,
        scope: 'org',
        type: pageType,
        title,
        slug,
        summary: summary || null,
        content,
        confidence: 0.7,
        version: 1,
      })
      .onConflictDoNothing({ target: [wikiPages.org_id, wikiPages.slug] })
      .returning();
    if (!inserted) return null;
    await tx.insert(wikiOpsLog).values({
      org_id: orgId,
      operation: 'create',
      page_id: inserted.id,
      details: { type: pageType, by_agent: true },
      performed_by: userId,
    });
    for (const id of relatedIds.filter((id) => id !== inserted.id)) {
      await tx.insert(wikiLinks).values({ org_id: orgId, source_page_id: inserted.id, target_page_id: id }).onConflictDoNothing();
    }
    const notices = await saveAgentMentions(tx, orgId, input.employeeId, [{
      kind: 'wiki_page', id: inserted.id, previous: null, content: inserted.content,
    }]);
    return { page: inserted, notices };
  }).catch((error: unknown) => {
    if (error instanceof WikiLinkRefusal) return error;
    throw error;
  });
  if (created instanceof WikiLinkRefusal) return refused(created.message);
  if (!created) return refusedWith('WIKI_PAGE_NOT_CREATED');
  const { page, notices } = created;

  await db
    .update(agentActions)
    .set({
      result: { slug, page_id: page.id, action: 'created', ...notices },
      before_state: null,
      after_state: { id: page.id, title, slug, type: pageType },
      executed_at: new Date(),
    })
    .where(eq(agentActions.id, actionId));

  await logAuditEvent({
    orgId,
    actorType: 'agent',
    actorId: userId,
    action: 'wiki_write',
    entityType: 'wiki_page',
    entityId: page.id,
    beforeState: null,
    afterState: { title, slug, type: pageType },
    metadata: { action_id: actionId },
  });

  return { success: true, result: { slug, page_id: page.id, action: 'created', ...notices } };
}
