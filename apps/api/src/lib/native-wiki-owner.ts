import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  agentEmployees, messages, orgMembers, projects, spaceMembers, spaces, tasks, users,
  wikiCitations, wikiLinks, wikiPages,
  wikiPageScopeEnum, wikiPageTypeEnum,
} from '@deft/db/schema';
import { db } from './db.js';
import { currentSpaceMemberCondition, visibleWikiPageCondition, wikiCitationSinceReadersSql } from './wiki-visibility.js';
import { visibleTaskCondition } from './task-visibility.js';
import { canonicalDeftyEmployeeCondition } from './defty-identity.js';
import { employeeProjectAccessAllows, loadEmployeeProjectAccess } from './mcp-tools/employee-project-access.js';
import { retrieveContext, startContextEmbedding } from './retrieve-context.js';
import { emailKnowledgeAudienceCondition } from './email-knowledge-visibility.js';
import { decisionState, wikiWeightSql } from './wiki-low-confidence.js';
import { wikiPageVisibleToAudienceSql, type DeftyAudience } from './defty-audience.js';
import { decorateEmailKnowledgeCitations } from './email-knowledge-citations.js';

/** Native agent identity is supplied by the host runner, never tool input. */
export type NativeWikiCaller = Readonly<{
  orgId: string;
  userId: string;
  agentEmployeeId?: string;
  conversationId?: string;
  /** The readers of a shared conversation: pages are held to them (defty-audience.ts). */
  audience?: DeftyAudience | null;
}>;

export type NativeWikiReader = Readonly<{
  orgId: string;
  subjectUserId: string;
  agentEmployeeId?: string;
  conversationId?: string;
  audience?: DeftyAudience | null;
}>;

export async function resolveNativeWikiReader(caller: NativeWikiCaller): Promise<NativeWikiReader | null> {
  if (!caller.orgId || (!caller.userId && !caller.agentEmployeeId)) return null;
  if (caller.agentEmployeeId) {
    const [employee] = await db.select({ user_id: agentEmployees.user_id, canonical: sql<boolean>`${canonicalDeftyEmployeeCondition()}` })
      .from(agentEmployees)
      .innerJoin(orgMembers, and(eq(orgMembers.org_id, agentEmployees.org_id),
        eq(orgMembers.user_id, agentEmployees.user_id)))
      .where(and(eq(agentEmployees.id, caller.agentEmployeeId),
        eq(agentEmployees.org_id, caller.orgId), eq(agentEmployees.is_active, true),
        eq(orgMembers.is_active, true),
        or(eq(agentEmployees.is_deleted, false), canonicalDeftyEmployeeCondition())))
      .limit(1);
    if (!employee?.user_id) return null;
    if (employee.canonical) {
      const [human] = await db.select({ id: users.id }).from(users)
        .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, caller.orgId)))
        .where(and(eq(users.id, caller.userId), eq(users.is_agent, false), eq(orgMembers.is_active, true))).limit(1);
      if (!human) return null;
      return { orgId: caller.orgId, subjectUserId: human.id, agentEmployeeId: caller.agentEmployeeId,
        conversationId: caller.conversationId, audience: caller.audience ?? null };
    }
    return { orgId: caller.orgId, subjectUserId: employee.user_id,
      agentEmployeeId: caller.agentEmployeeId, conversationId: caller.conversationId, audience: caller.audience ?? null };
  }
  const [member] = await db.select({ id: orgMembers.id })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, caller.orgId), eq(orgMembers.user_id, caller.userId),
      eq(orgMembers.is_active, true), eq(users.is_agent, false)))
    .limit(1);
  return member ? { orgId: caller.orgId, subjectUserId: caller.userId, conversationId: caller.conversationId, audience: caller.audience ?? null } : null;
}

function visiblePage(reader: NativeWikiReader): SQL | undefined {
  const humanVisibility = visibleWikiPageCondition(reader.subjectUserId, reader.orgId);
  return and(wikiPageVisibleToAudienceSql(reader.audience), emailKnowledgeAudienceCondition(reader.orgId, reader.subjectUserId, reader.conversationId, reader.agentEmployeeId), reader.agentEmployeeId
    // The employee's own pages: its memory, and a space page with no space. A
    // space page with a space is read through membership, as for anyone else.
    ? or(humanVisibility, and(eq(wikiPages.agent_employee_id, reader.agentEmployeeId),
        or(eq(wikiPages.scope, 'user'), and(eq(wikiPages.scope, 'space'), isNull(wikiPages.space_id)))))
    : humanVisibility);
}

/** Pages the reader may change or link: visible, and a space page only while the subject is in its space. */
export function writableNativeWikiPageCondition(reader: NativeWikiReader): SQL | undefined {
  return and(visiblePage(reader), currentSpaceMemberCondition(reader.subjectUserId, reader.orgId));
}

async function linkedPages(reader: NativeWikiReader, pageId: string,
  direction: 'out' | 'in', limit: number) {
  const source = direction === 'out' ? wikiLinks.source_page_id : wikiLinks.target_page_id;
  const target = direction === 'out' ? wikiLinks.target_page_id : wikiLinks.source_page_id;
  const rows = await db.select({
    slug: wikiPages.slug, title: wikiPages.title, type: wikiPages.type,
    summary: wikiPages.summary, context: wikiLinks.context,
  }).from(wikiLinks)
    .innerJoin(wikiPages, eq(target, wikiPages.id))
    .where(and(eq(source, pageId), eq(wikiLinks.org_id, reader.orgId),
      eq(wikiPages.org_id, reader.orgId), eq(wikiPages.is_deleted, false), visiblePage(reader)))
    .limit(limit);
  return rows;
}

async function citationVisible(reader: NativeWikiReader, citation: typeof wikiCitations.$inferSelect): Promise<boolean> {
  if (citation.org_id && citation.org_id !== reader.orgId) return false;
  if (citation.source_type === 'message') {
    const [row] = await db.select({ id: messages.id }).from(messages)
      .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, reader.orgId)))
      .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, messages.space_id),
        eq(spaceMembers.user_id, reader.subjectUserId)))
      .where(and(eq(messages.id, citation.source_id), eq(messages.org_id, reader.orgId),
        eq(messages.is_deleted, false)))
      .limit(1);
    return Boolean(row);
  }
  if (citation.source_type === 'task') {
    // visibleTaskCondition reads the project's lead, so the query joins projects.
    const [row] = await db.select({ project_id: tasks.project_id }).from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.project_id))
      .where(and(eq(tasks.id, citation.source_id), eq(tasks.org_id, reader.orgId),
        eq(tasks.is_deleted, false), visibleTaskCondition(reader.subjectUserId)))
      .limit(1);
    if (!row) return false;
    if (!reader.agentEmployeeId) return true;
    return employeeProjectAccessAllows(await loadEmployeeProjectAccess({
      org_id: reader.orgId, employee_id: reader.agentEmployeeId,
    }), row.project_id);
  }
  // Email excerpts were explicitly routed to this already-authorized page.
  // Decoration only exposes an original-mail link to its mailbox owner.
  if (citation.source_type === 'email') return citation.org_id === reader.orgId;
  // Unknown source types have no reviewed owner authorization path.
  return false;
}

export async function readNativeWiki(reader: NativeWikiReader, slug: string) {
  if (!slug) return null;
  const [page] = await db.select().from(wikiPages)
    .where(and(eq(wikiPages.org_id, reader.orgId), eq(wikiPages.slug, slug),
      eq(wikiPages.is_deleted, false), visiblePage(reader)))
    .limit(1);
  if (!page) return null;
  const candidates = await db.select().from(wikiCitations)
    .where(and(eq(wikiCitations.page_id, page.id), wikiCitationSinceReadersSql(reader.orgId, page.id)))
    .orderBy(desc(wikiCitations.created_at)).limit(10);
  // Every linked target and citation source is authorized independently.
  const [currentLinks, currentBacklinks] = await Promise.all([
    linkedPages(reader, page.id, 'out', 100), linkedPages(reader, page.id, 'in', 100),
  ]);
  const checks = await Promise.all(candidates.map((citation) => citationVisible(reader, citation)));
  // A removal during adjunct reads must not let an old page body escape.
  const [stillVisible] = await db.select().from(wikiPages)
    .where(and(eq(wikiPages.id, page.id), eq(wikiPages.org_id, reader.orgId),
      eq(wikiPages.is_deleted, false), visiblePage(reader))).limit(1);
  if (!stillVisible) return null;
  if (!await resolveNativeWikiReader({ orgId: reader.orgId,
    userId: reader.subjectUserId, agentEmployeeId: reader.agentEmployeeId, conversationId: reader.conversationId, audience: reader.audience })) return null;
  return { page: stillVisible,
    linked_pages: currentLinks.map(({ context: _context, ...link }) => link),
    backlinks: currentBacklinks.map(({ summary: _summary, context: _context, ...link }) => link),
    citations: await decorateEmailKnowledgeCitations(reader.orgId, reader.subjectUserId,
      candidates.filter((_, index) => checks[index])) };
}

/** What is wrong with the `type` or `scope` of a search, for the agent that asked; an unknown one would read as "no pages". */
export function wrongPageFilter(input: { type?: unknown; scope?: unknown }): string | null {
  for (const [name, values] of [['type', wikiPageTypeEnum.enumValues], ['scope', wikiPageScopeEnum.enumValues]] as const) {
    const given = input[name];
    if (given && !(values as readonly unknown[]).includes(given)) return `There is no page ${name} like that. Use one of these, or leave it out: ${values.join(', ')}`;
  }
  return null;
}

export async function searchNativeWiki(reader: NativeWikiReader, input: {
  query?: unknown; type?: unknown; scope?: unknown; limit?: unknown;
}, timing?: { afterCandidates?: () => Promise<void>; afterEnrichment?: () => Promise<void> },
  embeddingFor = startContextEmbedding) {
  if (typeof input.query !== 'string' || input.query.trim().length < 2) return [];
  const limit = typeof input.limit === 'number' && Number.isInteger(input.limit)
    ? Math.max(1, Math.min(input.limit, 10)) : 5;
  const asked = {
    ...(typeof input.type === 'string' && input.type ? { type: input.type as typeof wikiPages.$inferSelect.type } : {}),
    ...(typeof input.scope === 'string' && input.scope ? { scope: input.scope as typeof wikiPages.$inferSelect.scope } : {}),
  };
  const hits = await retrieveContext({ query: input.query, org_id: reader.orgId,
    user_id: reader.subjectUserId, conversation_id: reader.conversationId,
    ...(reader.agentEmployeeId ? { agent_employee_id: reader.agentEmployeeId } : {}), types: ['wiki', 'decisions'],
    pages: asked,
    // Some of these are left out below, because not everybody here may read them.
    limit: limit * 5,
    embedding: embeddingFor({ query: input.query, org_id: reader.orgId, types: ['wiki', 'decisions'] }) });
  const ids = hits.map((hit) => hit.source_id);
  if (ids.length === 0) return [];
  // Search index results are candidate IDs only. The test seam pauses between
  // candidate selection and current owner resolution; tool callers cannot set it.
  await timing?.afterCandidates?.();
  const rows = await db.select({
    id: wikiPages.id, title: wikiPages.title, slug: wikiPages.slug,
    summary: wikiPages.summary, type: wikiPages.type, scope: wikiPages.scope,
    confidence: wikiWeightSql, tags: wikiPages.tags, updated_at: wikiPages.updated_at,
  }).from(wikiPages).where(and(eq(wikiPages.org_id, reader.orgId),
    eq(wikiPages.is_deleted, false), inArray(wikiPages.id, ids), visiblePage(reader),
    ...(asked.type ? [eq(wikiPages.type, asked.type)] : []),
    ...(asked.scope ? [eq(wikiPages.scope, asked.scope)] : [])));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered = ids.map((id) => byId.get(id)).filter((row): row is NonNullable<typeof row> => Boolean(row)).slice(0, limit);
  const enriched = await Promise.all(ordered.map(async ({ tags, ...page }) => ({
    ...page, ...decisionState({ type: page.type, tags }), linked_pages: (await linkedPages(reader, page.id, 'out', 5))
      .map(({ slug, title }) => ({ slug, title })),
  })));
  if (!await resolveNativeWikiReader({ orgId: reader.orgId, userId: reader.subjectUserId,
    agentEmployeeId: reader.agentEmployeeId, conversationId: reader.conversationId, audience: reader.audience })) return [];
  await timing?.afterEnrichment?.();
  const linkedSlugs = enriched.flatMap(page => page.linked_pages.map(link => link.slug));
  const finalPages = await db.select({ id: wikiPages.id, slug: wikiPages.slug }).from(wikiPages)
    .where(and(eq(wikiPages.org_id, reader.orgId), eq(wikiPages.is_deleted, false), visiblePage(reader),
      or(inArray(wikiPages.id, ids), linkedSlugs.length ? inArray(wikiPages.slug, linkedSlugs) : undefined)));
  const finalIds = new Set(finalPages.map(page => page.id)), finalSlugs = new Set(finalPages.map(page => page.slug));
  return enriched.filter(page => finalIds.has(page.id)).map(page => ({ ...page,
    linked_pages: page.linked_pages.filter(link => finalSlugs.has(link.slug)) }));
}
