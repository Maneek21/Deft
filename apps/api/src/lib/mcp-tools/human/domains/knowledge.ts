import { randomUUID } from 'node:crypto';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { messages, orgMembers, orgs, projects, users, wikiCitations, wikiOpsLog, wikiPages, wikiPageTypeEnum, wikiPageVersions } from '@deft/db/schema';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR } from '@deft/shared';
import { emitKnowledgeChange } from '../../../knowledge-events.js';
import { retrieveContext, type ContextResult } from '../../../retrieve-context.js';
import { visibleListedProjectSql } from '../../../project-visibility.js';
import { orgWikiPageTakesRoomTextSql, visibleWikiPageCondition } from '../../../wiki-visibility.js';
import { guardNewWikiPageSlug, insertWikiPageWithRetry } from '../../../wiki-page-slug.js';
import { guardedOriginMessageIdSql, guardedSpaceIdSql } from '../../../wiki-provenance.js';
import { decisionState, wikiWeightSql } from '../../../wiki-low-confidence.js';
import { writingOffer } from '../../../connected-writing.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { listTeamSummaries } from '../../team-context.js';
import { timeZoneFacts } from '../../../calendar-local-time.js';
import { calendarDayInZone, savedTimezone } from '../../../task-dates.js';
import { peopleViewer, personVisibleSql, withoutHiddenEmails } from '../../../people-visibility.js';
import { GUEST_ORG_MEMORY_ERROR, isGuestRole } from '../../../guest-org-memory.js';
import {
  type HumanToolContext,
  hasScope,
  requireScope,
  userCanSeeSpace,
  cleanSnippet,
  resolveVisibleSpace,
  verifyReadableSourceMessage,
  type HumanToolDescriptor,
} from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { personalRetryKey } from '../schema-helpers.js';

function validWikiType(value: unknown): value is 'concept' | 'entity' | 'decision' | 'resource' | 'procedure' | 'preference' | 'fact' {
  return typeof value === 'string' && ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'].includes(value);
}

function validWikiScope(value: unknown): value is 'org' | 'space' | 'user' {
  return typeof value === 'string' && ['org', 'space', 'user'].includes(value);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
}

type HumanTriggerDescriptor = {
  kind?: string;
  space_id?: string | null;
  triggering_message_id?: string | null;
  [key: string]: unknown;
};

type HumanWikiSnippet = {
  source_id?: string;
  slug: string;
  title: string;
  summary: string | null;
  type: string;
  confidence: number;
  is_reversed?: boolean;
  scope?: string | null;
  tier?: string | null;
  space_id?: string | null;
  origin_space_id?: string | null;
  origin_message_id?: string | null;
  created_via?: string | null;
  matched_space_id?: string | null;
  agent_employee_id?: string | null;
};

function humanSnippetFromContextResult(result: ContextResult): HumanWikiSnippet {
  return {
    source_id: result.source_id,
    slug: String(result.metadata?.slug ?? ''),
    title: result.title,
    summary: (result.metadata?.summary as string | null) ?? null,
    type: String(result.metadata?.type ?? 'fact'),
    confidence: result.confidence ?? 0,
    scope: result.scope ?? null,
    tier: (result.metadata?.tier as string | null) ?? null,
    space_id: (result.metadata?.space_id as string | null) ?? null,
    origin_space_id: (result.metadata?.origin_space_id as string | null) ?? null,
    origin_message_id: (result.metadata?.origin_message_id as string | null) ?? null,
    created_via: (result.metadata?.created_via as string | null) ?? null,
    matched_space_id: (result.metadata?.matched_space_id as string | null) ?? null,
    agent_employee_id: (result.metadata?.agent_employee_id as string | null) ?? null,
  };
}

function humanIsChannelSnippet(snippet: HumanWikiSnippet, spaceId: string | null | undefined): boolean {
  if (!spaceId) return false;
  return (
    snippet.space_id === spaceId ||
    snippet.origin_space_id === spaceId ||
    snippet.matched_space_id === spaceId ||
    (snippet.scope === 'space' && snippet.space_id === spaceId)
  );
}

function humanIsPersonalSnippet(snippet: HumanWikiSnippet): boolean {
  return snippet.scope === 'user' && !snippet.agent_employee_id;
}

function humanWikiPageMatchesSpaceExpr(orgId: string, spaceId: string) {
  return sql<boolean>`(
    ${wikiPages.space_id} = ${spaceId}
    OR ${wikiPages.origin_space_id} = ${spaceId}
    OR EXISTS (
      SELECT 1
      FROM wiki_citations wc
      LEFT JOIN messages m
        ON m.id = wc.source_id
       AND wc.source_type = 'message'
      WHERE wc.page_id = ${wikiPages.id}
        AND (
          wc.source_space_id = ${spaceId}
          OR (m.space_id = ${spaceId} AND m.org_id = ${orgId})
        )
    )
  )`;
}

function humanMatchedSpaceIdExpr(orgId: string, spaceId: string | null | undefined) {
  if (!spaceId) return sql<string | null>`NULL`;
  return sql<string | null>`CASE WHEN ${humanWikiPageMatchesSpaceExpr(orgId, spaceId)} THEN ${spaceId} ELSE NULL END`;
}

function buildHumanContextPackets(snippets: HumanWikiSnippet[], trigger?: HumanTriggerDescriptor) {
  const spaceId = trigger?.space_id ?? null;
  const channelItems = spaceId ? snippets.filter((snippet) => humanIsChannelSnippet(snippet, spaceId)) : [];
  const personalItems = snippets.filter(humanIsPersonalSnippet);
  const companyItems = snippets.filter((snippet) => {
    if (humanIsPersonalSnippet(snippet)) return false;
    if (humanIsChannelSnippet(snippet, spaceId)) return false;
    return snippet.scope === 'org' || snippet.tier === 'org' || !snippet.scope;
  });

  const packets: Array<Record<string, unknown>> = [
    {
      id: 'company_memory',
      scope: 'org',
      label: 'Company memory',
      description: 'Org-wide knowledge useful across channels and teams.',
      retrieval_hint: {
        tool: 'memory_recall',
        args_template: { query: '<query>', scope: 'org' },
      },
      item_count: companyItems.length,
      items: companyItems,
    },
  ];

  if (spaceId) {
    packets.push({
      id: `space:${spaceId}:memory`,
      scope: 'space',
      label: 'Channel memory',
      description: 'Knowledge created in, scoped to, or cited from the current channel.',
      space_id: spaceId,
      retrieval_hint: {
        tool: 'memory_recall',
        args_template: {
          query: '<query>',
          space_id: spaceId,
          include_org: false,
          scope: 'all',
        },
      },
      item_count: channelItems.length,
      items: channelItems,
    });
  }

  packets.push({
    id: 'personal_memory',
    scope: 'user',
    label: 'Personal memory',
    description: 'Knowledge scoped to the connected human user.',
    retrieval_hint: {
      tool: 'memory_recall',
      args_template: { query: '<query>', scope: 'own' },
    },
    item_count: personalItems.length,
    items: personalItems,
  });

  return packets;
}

function mergeHumanWikiSnippets(existing: HumanWikiSnippet[], additions: HumanWikiSnippet[]): HumanWikiSnippet[] {
  const seen = new Set(existing.map((snippet) => snippet.source_id ?? snippet.slug));
  const merged = [...existing];
  for (const snippet of additions) {
    const key = snippet.source_id ?? snippet.slug;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(snippet);
  }
  return merged;
}

export async function humanPlatformContext(args: { trigger?: HumanTriggerDescriptor }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const trigger = args.trigger;
  const spaceId = trigger?.space_id?.trim() || undefined;
  if (spaceId && !(await userCanSeeSpace(ctx, spaceId))) {
    return errorResult(`platform_context: user cannot access space ${spaceId}`);
  }

  const [org] = await db.select({ id: orgs.id, name: orgs.name }).from(orgs).where(eq(orgs.id, ctx.org_id)).limit(1);
  if (!org) return errorResult('Org not found');
  const [me] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
  // A guest's teammates are the people who share a space with them, without
  // their email addresses (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const teammates = withoutHiddenEmails(viewer, await db
    .select({ id: users.id, name: users.name, email: users.email, role: orgMembers.role, is_agent: users.is_agent })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.is_active, true), personVisibleSql(viewer, users.id)))
    .limit(100), (row) => row.id);
  const activeProjects = await db
    .select({ id: projects.id, name: projects.name, prefix: projects.prefix })
    .from(projects)
    .where(and(eq(projects.org_id, ctx.org_id), eq(projects.is_archived, false), eq(projects.is_deleted, false), visibleListedProjectSql(ctx.user_id, ctx.org_id)))
    .orderBy(desc(projects.updated_at))
    .limit(25);

  let queryText = '';
  if (hasScope(ctx, 'read:wiki') && trigger?.triggering_message_id) {
    const [msg] = await db
      .select({ content: messages.content, space_id: messages.space_id })
      .from(messages)
      .where(and(eq(messages.id, trigger.triggering_message_id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false)))
      .limit(1);
    if (msg && (await userCanSeeSpace(ctx, msg.space_id))) {
      queryText = msg.content;
    }
  }

  let wikiSnippets: HumanWikiSnippet[] = [];
  if (hasScope(ctx, 'read:wiki')) {
    try {
      if (queryText.trim()) {
        const results = await retrieveContext({
          query: queryText,
          org_id: ctx.org_id,
          user_id: ctx.user_id,
          space_id: spaceId,
          include_org: true,
          types: ['wiki'],
          limit: 8,
          hybrid: false,
        });
        wikiSnippets = results
          .filter((row) => row.source_type === 'wiki_page')
          .map(humanSnippetFromContextResult);
        if (spaceId) {
          const personalResults = await retrieveContext({
            query: queryText,
            org_id: ctx.org_id,
            user_id: ctx.user_id,
            types: ['wiki'],
            limit: 3,
            hybrid: false,
          });
          wikiSnippets = mergeHumanWikiSnippets(
            wikiSnippets,
            personalResults
              .filter((row) => row.source_type === 'wiki_page')
              .map(humanSnippetFromContextResult)
              .filter(humanIsPersonalSnippet),
          );
        }
      } else {
        const orderBy = spaceId
          ? [
              desc(sql<number>`CASE WHEN ${humanWikiPageMatchesSpaceExpr(ctx.org_id, spaceId)} THEN 1 ELSE 0 END`),
              desc(wikiWeightSql),
              desc(wikiPages.updated_at),
            ]
          : [desc(wikiWeightSql), desc(wikiPages.updated_at)];
        const rows = await db
          .select({
            id: wikiPages.id,
            slug: wikiPages.slug,
            title: wikiPages.title,
            summary: wikiPages.summary,
            type: wikiPages.type,
            confidence: wikiWeightSql,
            tags: wikiPages.tags,
            scope: wikiPages.scope,
            space_id: guardedSpaceIdSql(ctx.user_id, wikiPages.space_id, ctx.org_id),
            origin_space_id: guardedSpaceIdSql(ctx.user_id, wikiPages.origin_space_id, ctx.org_id),
            origin_message_id: guardedOriginMessageIdSql(
              ctx.user_id,
              wikiPages.origin_message_id,
              wikiPages.origin_space_id,
              wikiPages.space_id,
              ctx.org_id,
            ),
            created_via: wikiPages.created_via,
            matched_space_id: humanMatchedSpaceIdExpr(ctx.org_id, spaceId),
            agent_employee_id: wikiPages.agent_employee_id,
          })
          .from(wikiPages)
          .where(and(
            eq(wikiPages.org_id, ctx.org_id),
            eq(wikiPages.is_deleted, false),
            visibleWikiPageCondition(ctx.user_id),
            or(
              eq(wikiPages.scope, 'org'),
              and(eq(wikiPages.scope, 'user'), eq(wikiPages.user_id, ctx.user_id)),
              spaceId
                ? or(
                    and(eq(wikiPages.scope, 'space'), eq(wikiPages.space_id, spaceId)),
                    eq(wikiPages.origin_space_id, spaceId),
                  )
                : undefined,
            ),
          ))
          .orderBy(...orderBy)
          .limit(10);
        wikiSnippets = rows.map((row) => ({
          source_id: row.id,
          slug: row.slug,
          title: row.title,
          summary: row.summary,
          type: row.type,
          confidence: row.confidence,
          ...decisionState(row),
          scope: row.scope,
          tier: row.scope === 'org' ? 'org' : row.scope === 'user' ? 'user' : null,
          space_id: row.space_id,
          origin_space_id: row.origin_space_id,
          origin_message_id: row.origin_message_id,
          created_via: row.created_via,
          matched_space_id: row.matched_space_id,
          agent_employee_id: row.agent_employee_id,
        }));
      }
    } catch (err) {
      console.warn('[human-mcp] platform_context wiki packet build failed:');
      wikiSnippets = [];
    }
  }

  let teamSummaries: Array<Record<string, unknown>> = [];
  try {
    teamSummaries = (await listTeamSummaries(ctx, { limit: 20 })).map((team) => ({
      id: team.id,
      name: team.name,
      handle: team.handle,
      description: team.description,
      type: team.type,
      visibility: team.visibility,
      lead_user_id: team.lead_user_id,
      lead_name: team.lead_name,
      default_space_id: team.default_space_id,
      member_count: team.member_count,
      agent_count: team.agent_count,
      resource_count: team.resource_count,
      resources_by_type: team.resources_by_type,
      current_user_role: team.current_user_role,
      retrieval_hint: {
        tool: 'team_context',
        args_template: { team_id: team.id },
      },
    }));
  } catch {
    teamSummaries = [];
  }

  const timeZone = await savedTimezone({ userId: ctx.user_id, orgId: ctx.org_id });
  const writing = await writingOffer(ctx);
  const now = new Date();
  return textResult({
    generated_at: now.toISOString(),
    // Today where the person is, and the zone the calendar tools read a time without an offset in.
    date: calendarDayInZone(timeZone.time_zone, 0, now),
    ...timeZoneFacts(timeZone),
    org,
    user: { ...me, role: ctx.role },
    // Where a text goes that this app gives to defty_write, to show before a person asks.
    ...(writing ? { defty_writing: writing } : {}),
    teammates,
    active_projects: activeProjects,
    teams: teamSummaries,
    relevant_wiki_snippets: wikiSnippets,
    context_packets: hasScope(ctx, 'read:wiki') ? buildHumanContextPackets(wikiSnippets, trigger) : [],
    recommended_tool_paths: [
      {
        intent: 'triage unread work or "what needs my attention?"',
        first_tool: 'attention_digest',
        why: 'one call returns unread/recent messages, mentions, tasks, calendar, approvals, and next-action hints',
      },
      {
        intent: 'multi-step owner/operator workflow with named spaces, projects, or people',
        first_tool: 'resolve_targets',
        why: 'resolve human names once, then pass confirmed ids to task_create, wiki_upsert, and send_message',
      },
      {
        intent: 'save durable workspace knowledge',
        preferred_tool: 'wiki_upsert',
        why: 'updates matching pages by slug/title instead of creating duplicate memory pages',
      },
      {
        intent: 'post to chat or DM a teammate',
        preferred_tool: 'send_message',
        why: 'accepts spaces, threads, emails, and person names while enforcing membership and idempotency',
      },
    ],
    trigger_context: trigger ?? null,
    mcp_principal: 'human',
  });
}

export async function humanMemoryRecall(
  args: { query?: string; limit?: number; space_id?: string; include_org?: boolean; scope?: 'own' | 'org' | 'all' },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:wiki');
  if (scopeError) return scopeError;
  const query = (args.query ?? '').trim();
  if (!query) return errorResult('memory_recall requires query');
  const limit = Math.min(Math.max(1, args.limit ?? 10), 25);
  const spaceId = args.space_id?.trim() || undefined;
  const includeOrg = args.include_org !== false;
  if (spaceId && !(await userCanSeeSpace(ctx, spaceId))) {
    return errorResult(`memory_recall: user cannot access space ${spaceId}`);
  }

  const rows = await retrieveContext({
    query,
    org_id: ctx.org_id,
    user_id: ctx.user_id,
    space_id: spaceId,
    include_org: includeOrg,
    types: ['wiki'],
    limit,
    hybrid: false,
  });
  const scope = args.scope ?? 'all';

  return textResult(rows
    .filter((row) => row.source_type === 'wiki_page')
    .filter((row) => {
      if (scope === 'all') return true;
      if (scope === 'org') return row.scope === 'org';
      return row.scope === 'user';
    })
    .map((row) => {
      const content = row.content ?? '';
      const truncated = content.length > 2000;
      return {
        slug: row.metadata?.slug ?? '',
        title: row.title,
        summary: row.metadata?.summary ?? null,
        content: truncated ? content.slice(0, 2000) : content,
        truncated,
        type: row.metadata?.type ?? '',
        confidence: row.confidence ?? 1.0,
        space_id: row.metadata?.space_id ?? null,
        origin_space_id: row.metadata?.origin_space_id ?? null,
        origin_message_id: row.metadata?.origin_message_id ?? null,
        created_via: row.metadata?.created_via ?? null,
        matched_space_id: row.metadata?.matched_space_id ?? null,
      };
    }));
}

export async function humanMemoryList(args: { type?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:wiki');
  if (scopeError) return scopeError;
  const limit = Math.min(Math.max(1, args.limit ?? 25), 100);
  const conditions = [eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(ctx.user_id)];
  if (args.type != null) {
    if (!validWikiType(args.type)) return errorResult(`type must be one of ${wikiPageTypeEnum.enumValues.join(', ')}`);
    conditions.push(eq(wikiPages.type, args.type));
  }
  const rows = await db
    .select({ slug: wikiPages.slug, title: wikiPages.title, summary: wikiPages.summary, type: wikiPages.type, tags: wikiPages.tags, updated_at: wikiPages.updated_at })
    .from(wikiPages)
    .where(and(...conditions))
    .orderBy(desc(wikiPages.updated_at))
    .limit(limit);
  return textResult(rows.map(({ tags, ...row }) => ({ ...row, ...decisionState({ type: row.type, tags }) })));
}

export async function humanMemoryWrite(args: { title?: string; body?: string; type?: string; confidence?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:wiki');
  if (scopeError) return scopeError;
  // W2-AI-001: memory_write always writes org scope; a guest never does.
  if (isGuestRole(ctx.role)) return errorResult(`memory_write: ${GUEST_ORG_MEMORY_ERROR}`);
  if (!args.title?.trim()) return errorResult('memory_write requires title');
  if (!args.body?.trim()) return errorResult('memory_write requires body');
  if (isKnowledgePageTooLong(args.body)) return errorResult(KNOWLEDGE_PAGE_TOO_LONG_ERROR);
  if (args.type != null && !validWikiType(args.type)) {
    return errorResult(`type must be one of ${wikiPageTypeEnum.enumValues.join(', ')}`);
  }
  const type = args.type ?? 'fact';
  const slugBase = args.title.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
  const slug = `${slugBase || 'memory'}-${Math.random().toString(36).slice(2, 8)}`;
  const id = randomUUID();
  await db.execute(sql`
    INSERT INTO wiki_pages
      (id, org_id, scope, agent_employee_id, type, title, slug, summary, content, confidence, version, is_deleted, created_at, updated_at, metadata)
    VALUES
      (${id}, ${ctx.org_id}, 'org', NULL, ${type}, ${args.title.trim()}, ${slug}, ${args.body.slice(0, 240)}, ${args.body}, ${args.confidence ?? 0.8}, 1, false, now(), now(), ${JSON.stringify({ created_via: 'human_mcp', user_id: ctx.user_id })}::jsonb)
  `);
  return textResult({ slug, created_at: new Date().toISOString() });
}

type HumanWikiUpsertArgs = {
  title?: string;
  slug?: string;
  content?: string;
  body?: string;
  summary?: string;
  type?: string;
  confidence?: number;
  scope?: string;
  space_id?: string;
  space_name?: string;
  source_message_id?: string;
  tags?: string[];
  idempotency_key?: string;
};

export async function humanWikiUpsert(args: HumanWikiUpsertArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:wiki');
  if (scopeError) return scopeError;
  const title = args.title?.trim();
  const content = (args.content ?? args.body ?? '').trim();
  if (!title) return errorResult('wiki_upsert requires title');
  if (!content) return errorResult('wiki_upsert requires content');
  const type = validWikiType(args.type) ? args.type : 'fact';
  const scope = validWikiScope(args.scope) ? args.scope : 'org';
  // W2-AI-001: a guest never writes team-wide (org) memory.
  if (scope === 'org' && isGuestRole(ctx.role)) return errorResult(`wiki_upsert: ${GUEST_ORG_MEMORY_ERROR}`);
  const confidence = typeof args.confidence === 'number' && Number.isFinite(args.confidence)
    ? Math.max(0, Math.min(1, args.confidence))
    : 0.85;

  return withIdempotency('wiki_upsert', args, ctx, async () => {
    let spaceId: string | null = null;
    if (scope === 'space' || args.space_id || args.space_name) {
      const spaceResult = await resolveVisibleSpace(ctx, args);
      if (spaceResult.error) return spaceResult.error;
      if (!spaceResult.space) return errorResult('wiki_upsert: space scope requires space_id or space_name');
      spaceId = spaceResult.space.id;
    }

    let sourceMessage: { id: string; space_id: string; user_id: string; content: string } | null = null;
    const sourceMessageId = args.source_message_id?.trim() || null;
    if (sourceMessageId) {
      const sourceError = await verifyReadableSourceMessage(ctx, sourceMessageId);
      if (sourceError) return sourceError;
      const [row] = await db
        .select({ id: messages.id, space_id: messages.space_id, user_id: messages.user_id, content: messages.content })
        .from(messages)
        .where(and(eq(messages.id, sourceMessageId), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false)))
        .limit(1);
      sourceMessage = row ?? null;
      if (!spaceId && scope === 'space') spaceId = sourceMessage?.space_id ?? null;
      // A company page is read through one room, so its text names one.
      if (scope === 'org' && spaceId && sourceMessage && sourceMessage.space_id !== spaceId) {
        return errorResult('wiki_upsert: source_message_id is of another room than space_id; for a company page give one of them');
      }
    }

    const requestedSlug = args.slug?.trim() ? slugify(args.slug.trim()) : null;
    const titleKey = title.toLowerCase();
    // A slug names one page. A title may match a company page of another room, whose guests would read this text.
    const room = sourceMessage?.space_id ?? spaceId;
    const byTitle = !requestedSlug && scope === 'org';
    const existingRows = await db.execute(sql`
      SELECT *
      FROM wiki_pages
      WHERE org_id = ${ctx.org_id}
        AND is_deleted = false
        AND ${visibleWikiPageCondition(ctx.user_id)}
        AND (${requestedSlug ? sql`slug = ${requestedSlug}` : sql`lower(title) = ${titleKey}`})
        AND (${scope === 'space' ? sql`scope = 'space' AND space_id = ${spaceId}` : sql`scope = ${scope}`})
        AND ${byTitle ? orgWikiPageTakesRoomTextSql(room) : sql`true`}
      ORDER BY ${byTitle ? sql`(space_id IS NULL AND origin_space_id IS NULL), ` : sql``}updated_at DESC
      LIMIT 1
    `);
    const existing = (((existingRows as any).rows ?? []) as Array<Record<string, any>>)[0];
    if (isKnowledgePageTooLong(content, existing?.id ? String(existing.content ?? '') : null)) return errorResult(KNOWLEDGE_PAGE_TOO_LONG_ERROR);
    const tags = Array.isArray(args.tags)
      ? args.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 20)
      : [];
    const summary = args.summary?.trim() || content.slice(0, 240);
    const nowMetadata = {
      updated_via: 'human_mcp_upsert',
      user_id: ctx.user_id,
      source_message_id: sourceMessage?.id ?? null,
    };

    if (existing?.id) {
      const page = await db.transaction(async (tx) => {
        // Another save may have landed since the read above: the history keeps the text this one replaces.
        const [current] = await tx.select({
          title: wikiPages.title, content: wikiPages.content, summary: wikiPages.summary, version: wikiPages.version,
        }).from(wikiPages)
          .where(and(eq(wikiPages.id, String(existing.id)), eq(wikiPages.org_id, ctx.org_id))).for('no key update');
        if (!current) return undefined;
        if (isKnowledgePageTooLong(content, current.content)) return null;
        const [row] = await tx.update(wikiPages)
          .set({
            title,
            content,
            summary,
            type,
            confidence,
            scope: scope as any,
            space_id: scope === 'space' ? spaceId : null,
            user_id: scope === 'user' ? ctx.user_id : null,
            // Where a page came from is set once, when it is made. A later
            // citation (wiki_citations below) never moves it: a company page's
            // origin room decides which guests read it, so citing a message
            // from a guest's room must not open an existing page to them.
            origin_space_id: existing.origin_space_id ?? null,
            origin_message_id: existing.origin_message_id ?? null,
            origin_user_id: existing.origin_user_id ?? null,
            created_via: existing.created_via ?? 'human_mcp_upsert',
            previous_content: current.content,
            metadata: { ...(existing.metadata ?? {}), ...nowMetadata } as any,
            tags,
            version: sql`${wikiPages.version} + 1` as any,
            updated_at: new Date(),
          })
          .where(and(eq(wikiPages.id, String(existing.id)), eq(wikiPages.org_id, ctx.org_id)))
          .returning();
        // The page row first, then its history, as every other save does.
        await tx.insert(wikiPageVersions).values({
          page_id: String(existing.id),
          ...current,
          edited_by: ctx.user_id,
        }).onConflictDoNothing();
        return row;
      });
      if (page === null) return errorResult(KNOWLEDGE_PAGE_TOO_LONG_ERROR);

      if (sourceMessage?.id && page?.id) {
        await db.insert(wikiCitations).values({
          org_id: ctx.org_id,
          page_id: page.id,
          source_type: 'message',
          source_id: sourceMessage.id,
          source_space_id: sourceMessage.space_id,
          source_user_id: sourceMessage.user_id,
          excerpt: cleanSnippet(sourceMessage.content, 500),
        });
      }
      if (page?.id) {
        await db.insert(wikiOpsLog).values({
          org_id: ctx.org_id,
          operation: 'human_mcp_upsert_update',
          page_id: page.id,
          performed_by: ctx.user_id,
          details: { title, slug: page.slug, scope, source_message_id: sourceMessage?.id ?? null, source_space_id: room },
        });
      }
      // The chat of the message it cites, its own room, or the room it came out of, shows the change at once (lib/knowledge-events.ts).
      if (page) void emitKnowledgeChange('knowledge:updated', sourceMessage?.space_id ?? page.space_id ?? page.origin_space_id, page, sourceMessage?.id);
      return textResult({
        operation: 'updated',
        id: page?.id,
        slug: page?.slug,
        title: page?.title,
        version: page?.version,
        url: page?.slug ? `/knowledge?slug=${encodeURIComponent(page.slug)}` : undefined,
      });
    }

    // An explicit reserved slug still updates a matching existing page above,
    // but must not create a new page or silently retarget to a guarded address.
    if (requestedSlug && guardNewWikiPageSlug(requestedSlug) !== requestedSlug) {
      return errorResult(
        `The slug "${requestedSlug}" is reserved for Knowledge. Choose an unused slug to create a new page.`,
      );
    }

    const baseSlug = requestedSlug || guardNewWikiPageSlug(slugify(title), 'knowledge');
    const page = await insertWikiPageWithRetry(baseSlug, (slug) => db.insert(wikiPages).values({
      org_id: ctx.org_id,
      scope: scope as any,
      space_id: scope === 'space' ? spaceId : null,
      origin_space_id: sourceMessage?.space_id ?? spaceId,
      origin_message_id: sourceMessage?.id ?? null,
      origin_user_id: sourceMessage?.user_id ?? null,
      created_via: 'human_mcp_upsert',
      user_id: scope === 'user' ? ctx.user_id : null,
      type,
      title,
      slug,
      summary,
      content,
      confidence,
      metadata: nowMetadata,
      tags,
    }).onConflictDoNothing({ target: [wikiPages.org_id, wikiPages.slug] }).returning());

    if (sourceMessage?.id && page?.id) {
      await db.insert(wikiCitations).values({
        org_id: ctx.org_id,
        page_id: page.id,
        source_type: 'message',
        source_id: sourceMessage.id,
        source_space_id: sourceMessage.space_id,
        source_user_id: sourceMessage.user_id,
        excerpt: cleanSnippet(sourceMessage.content, 500),
      });
    }
    if (page?.id) {
      await db.insert(wikiOpsLog).values({
        org_id: ctx.org_id,
        operation: 'human_mcp_upsert_create',
        page_id: page.id,
        performed_by: ctx.user_id,
        details: { title, slug: page.slug, scope, source_message_id: sourceMessage?.id ?? null, source_space_id: room },
      });
    }
    if (page) void emitKnowledgeChange('knowledge:created', sourceMessage?.space_id ?? page.space_id ?? page.origin_space_id, page, sourceMessage?.id);

    return textResult({
      operation: 'created',
      id: page?.id,
      slug: page?.slug,
      title: page?.title,
      version: page?.version,
      url: page?.slug ? `/knowledge?slug=${encodeURIComponent(page.slug)}` : undefined,
    });
  });
}

export const knowledgeTools: HumanToolDescriptor[] = [
  {
    name: 'platform_context', order: 27, mode: 'read', modeOrder: 14,
    scope: 'read:workspace', scopeOrder: 4,
    handler: humanPlatformContext,
  },
  {
    name: 'memory_recall', order: 29, mode: 'read', modeOrder: 16,
    scope: 'read:wiki', scopeOrder: 12,
    handler: humanMemoryRecall,
  },
  {
    name: 'wiki_search', order: 30, mode: 'read', modeOrder: 17,
    scope: 'read:wiki', scopeOrder: 13,
    handler: humanMemoryRecall,
  },
  {
    name: 'memory_list', order: 31, mode: 'read', modeOrder: 18,
    scope: 'read:wiki', scopeOrder: 14,
    handler: humanMemoryList,
  },
  {
    name: 'memory_write', order: 34, mode: 'write', modeOrder: 9,
    scope: 'write:wiki', scopeOrder: 33,
    handler: humanMemoryWrite,
  },
  {
    name: 'wiki_upsert', order: 63, mode: 'write', modeOrder: 10,
    scope: 'write:wiki', scopeOrder: 34,
    handler: humanWikiUpsert,
    schemaOrder: 55,
    schema: () => ({
      name: 'wiki_upsert',
      title: 'Create Or Update Deft Knowledge',
      description: 'Create or update a wiki page as the connected human. Prefer this over memory_write when adding durable knowledge because it updates an existing matching slug/title instead of creating duplicates. A title matches a company page only when that page is from the same room (space_id or source_message_id) or from no room; pass slug to update a known page. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:wiki.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          slug: { type: 'string', description: 'Optional stable slug. If it exists, the page is updated.' },
          content: { type: 'string' },
          summary: { type: 'string' },
          type: { type: 'string', enum: ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'] },
          scope: { type: 'string', enum: ['org', 'space', 'user'] },
          space_id: { type: 'string' },
          space_name: { type: 'string' },
          source_message_id: { type: 'string', description: 'Optional visible message id to cite as the source.' },
          tags: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          idempotency_key: { type: 'string', description: personalRetryKey },
        },
        required: ['title', 'content'],
      },
    }),
  },
];
