import { rejectKey, suppliedKey } from '../unkeyed-policy.js';
import { visibleLiveMemberForOrg } from '../../../member-visibility.js';
import { activeHumanMemberSql, readableSourceIds, readableSourceMessageCondition, withActiveReplay } from './tasks.js';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '../../../db.js';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR } from '@deft/shared';
import { McpWriteError } from '../../../mcp-intent.js';
import { messages, orgMembers, projects, spaceMembers, spaces, users, wikiCitations, wikiOpsLog, wikiPages, wikiPageVersions } from '@deft/db/schema';
import { retrieveContext, type ContextResult } from '../../../retrieve-context.js';
import { visibleProjectSql } from '../../../project-visibility.js';
import { visibleWikiPageCondition, writableWikiPageCondition } from '../../../wiki-visibility.js';
import { guardedOriginMessageIdSql, guardedSpaceIdSql } from '../../../wiki-provenance.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { listTeamSummaries } from '../../team-context.js';
import { calendarDayInZone, resolveViewerTimezone } from '../../../task-dates.js';
import { getActiveOrgMembership } from '../../../org-membership.js';
import { activeWorkspace, resolveHumanSpace } from './people.js';
import { personVisibleSql, withoutHiddenEmails } from '../../../people-visibility.js';
import { GUEST_ORG_MEMORY_ERROR } from '../../../guest-org-memory.js';
import { isGuestRole } from '../../../people-visibility-sql.js';
import { readableSpaceSql } from '../../../space-membership.js';
import {
  type HumanToolContext,
  hasScope,
  requireScope,
  userCanSeeSpace,
  cleanSnippet,
  type HumanToolDescriptor,
} from '../shared.js';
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
  const workspace = await activeWorkspace(ctx);
  if (!workspace) return errorResult('Workspace membership required');
  const {org, user: me, role} = workspace;
  const trigger = args.trigger;
  const spaceId = trigger?.space_id?.trim() || undefined;
  if (spaceId && !(await userCanSeeSpace(ctx, spaceId))) {
    return errorResult(`platform_context: user cannot access space ${spaceId}`);
  }

  // A guest's teammates are the people who share a space with them, without
  // their email addresses (lib/people-visibility.ts).
  const viewer = {orgId: ctx.org_id, userId: ctx.user_id, guest: isGuestRole(role)};
  const teammates = withoutHiddenEmails(viewer, await db
    .select({ id: users.id, name: users.name, email: users.email, role: orgMembers.role, is_agent: users.is_agent })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.is_active, true), activeHumanMemberSql(ctx),
      visibleLiveMemberForOrg(orgMembers.org_id), personVisibleSql(viewer, users.id)))
    .limit(100), (row) => row.id);
  const activeProjects = await db
    .select({ id: projects.id, name: projects.name, prefix: projects.prefix })
    .from(projects)
    .where(and(eq(projects.org_id, ctx.org_id), eq(projects.is_archived, false), eq(projects.is_deleted, false), activeHumanMemberSql(ctx), visibleProjectSql(ctx.user_id)))
    .orderBy(desc(projects.updated_at))
    .limit(25);

  let queryText = '';
  if (hasScope(ctx, 'read:wiki') && hasScope(ctx, 'read:messages') && trigger?.triggering_message_id) {
    const [msg] = await db
      .select({ content: messages.content, space_id: messages.space_id })
      .from(messages)
      .where(readableSourceMessageCondition(ctx, trigger.triggering_message_id))
      .limit(1);
    if (msg) {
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
              desc(wikiPages.confidence),
              desc(wikiPages.updated_at),
            ]
          : [desc(wikiPages.confidence), desc(wikiPages.updated_at)];
        const rows = await db
          .select({
            id: wikiPages.id,
            slug: wikiPages.slug,
            title: wikiPages.title,
            summary: wikiPages.summary,
            type: wikiPages.type,
            confidence: wikiPages.confidence,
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
            activeHumanMemberSql(ctx), visibleWikiPageCondition(ctx.user_id, ctx.org_id),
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
      const sources = await readableSourceIds(ctx, wikiSnippets.map(item => item.origin_message_id));
      for (const item of wikiSnippets) {
        if (!item.origin_message_id || !sources.has(item.origin_message_id)) item.origin_message_id = null;
      }
    } catch (err) {
      console.warn('[human-mcp] platform_context wiki packet build failed:');
      wikiSnippets = [];
    }
  }

  let teamSummaries: Array<Record<string, unknown>> = [];
  try {
    teamSummaries = (await listTeamSummaries({...ctx, role}, { limit: 20 })).map((team) => ({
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

  return textResult({
    generated_at: new Date().toISOString(),
    date: calendarDayInZone(await resolveViewerTimezone({ userId: ctx.user_id, orgId: ctx.org_id })),
    org,
    user: { ...me, role },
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
  if (!await getActiveOrgMembership(ctx.org_id, ctx.user_id)) return textResult([]);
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
  const sources = await readableSourceIds(ctx, rows.map(row => row.metadata?.origin_message_id));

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
        origin_message_id: typeof row.metadata?.origin_message_id === 'string' && sources.has(row.metadata.origin_message_id)
          ? row.metadata.origin_message_id : null,
        created_via: row.metadata?.created_via ?? null,
        matched_space_id: row.metadata?.matched_space_id ?? null,
      };
    }));
}

export async function humanMemoryList(args: { type?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:wiki');
  if (scopeError) return scopeError;
  const limit = Math.min(Math.max(1, args.limit ?? 25), 100);
  const conditions = [eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.is_deleted, false), activeHumanMemberSql(ctx), visibleWikiPageCondition(ctx.user_id, ctx.org_id)];
  if (args.type) conditions.push(eq(wikiPages.type, args.type as any));
  const rows = await db
    .select({ slug: wikiPages.slug, title: wikiPages.title, summary: wikiPages.summary, type: wikiPages.type, updated_at: wikiPages.updated_at })
    .from(wikiPages)
    .where(and(...conditions))
    .orderBy(desc(wikiPages.updated_at))
    .limit(limit);
  return textResult(rows);
}

type MemoryInput = { title: string; body: string; type?: string; confidence?: number };

/** Platform must validate the stable credential inside this transaction. */
export function memoryWriteAdapter(ctx: HumanToolContext, input: MemoryInput, credential: (tx: DbTransaction) => Promise<boolean>) {
  const { title, body, type = 'fact', confidence = 0.8 } = input;
  if (!title.trim() || !body.trim() || !validWikiType(type) || !Number.isFinite(confidence)) {
    throw new McpWriteError('VALIDATION_ERROR');
  }
  return {
    async authorize(tx: DbTransaction) {
      if (!hasScope(ctx, 'write:wiki') || !await credential(tx)) return false;
      const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(and(
        eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, ctx.user_id), eq(orgMembers.is_active, true),
      )).for('share');
      return !!member && ['member', 'admin', 'owner'].includes(member.role);
    },
    async effect(tx: DbTransaction) {
      const id = randomUUID();
      const slug = (slugify(title) || 'memory') + '-' + id.slice(0, 8);
      await tx.insert(wikiPages).values({
        id, org_id: ctx.org_id, scope: 'org', type, title: title.trim(), slug, summary: body.slice(0, 240),
        content: body, confidence, metadata: { created_via: 'human_mcp', user_id: ctx.user_id },
      });
      return id;
    },
    async project(tx: DbTransaction, id: string) {
      const visible = and(eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.id, id),
        eq(wikiPages.is_deleted, false), activeHumanMemberSql(ctx), visibleWikiPageCondition(ctx.user_id, ctx.org_id));
      if (!hasScope(ctx, 'read:wiki')) {
        const [row] = await tx.select({id: wikiPages.id}).from(wikiPages).where(visible);
        return row ? {created: true} : undefined;
      }
      const [page] = await tx.select({ slug: wikiPages.slug, created_at: wikiPages.created_at })
        .from(wikiPages).where(visible);
      return page;
    },
  };
}

export async function humanMemoryWrite(args: { title?: string; body?: string; type?: string; confidence?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:wiki');
  if (scopeError) return scopeError;
  // W2-AI-001: memory_write always writes org scope; a guest never does.
  if (isGuestRole(ctx.role)) return errorResult(`memory_write: ${GUEST_ORG_MEMORY_ERROR}`);
  if (suppliedKey(args)) return rejectKey(ctx);
  if (!args.title?.trim()) return errorResult('memory_write requires title');
  if (!args.body?.trim()) return errorResult('memory_write requires body');
  if (isKnowledgePageTooLong(args.body)) return errorResult(KNOWLEDGE_PAGE_TOO_LONG_ERROR);
  const type = args.type ?? 'fact';
  const slugBase = args.title.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
  const slug = `${slugBase || 'memory'}-${Math.random().toString(36).slice(2, 8)}`;
  const id = randomUUID();
  const inserted = await db.execute(sql`
    INSERT INTO wiki_pages
      (id, org_id, scope, agent_employee_id, type, title, slug, summary, content, confidence, version, is_deleted, created_at, updated_at, metadata)
    SELECT ${id}, ${ctx.org_id}, 'org', NULL, ${type}, ${args.title.trim()}, ${slug}, ${args.body.slice(0, 240)}, ${args.body}, ${args.confidence ?? 0.8}, 1, false, now(), now(), ${JSON.stringify({ created_via: 'human_mcp', user_id: ctx.user_id })}::jsonb
    FROM org_members writer WHERE writer.org_id = ${ctx.org_id} AND writer.user_id = ${ctx.user_id}
      AND writer.is_active AND writer.role IN ('member','admin','owner')
    RETURNING id
  `);
  if (!inserted.rows.length) return errorResult(`memory_write: ${GUEST_ORG_MEMORY_ERROR}`);
  if (!hasScope(ctx, 'read:wiki')) return textResult({created: true});
  return textResult({ slug, created_at: new Date().toISOString() });
}

function wikiWriteResult(ctx: HumanToolContext, operation: 'created' | 'updated', page: typeof wikiPages.$inferSelect | undefined) {
  if (!page) throw new McpWriteError('INVALID_EFFECT_RESULT');
  if (!hasScope(ctx, 'read:wiki')) return textResult({operation, id: page.id});
  return textResult({operation, id: page.id, slug: page.slug, title: page.title, version: page.version,
    url: `/knowledge?slug=${encodeURIComponent(page.slug)}`});
}

function replayWikiPage(ctx: HumanToolContext) {
  const reference = (result: ToolResult) => {
    try {
      const { operation, id } = JSON.parse(result.content[0]!.text);
      if (typeof id === 'string' && ['created', 'updated'].includes(operation)) return textResult({ operation, id });
    } catch { /* A missing reference has no current projection. */ }
    return errorResult('Wiki page not found');
  };
  return {
    storedAs: reference,
    async replay(result: ToolResult) {
      const ref = reference(result);
      if (ref.isError) return ref;
      const { id, operation } = JSON.parse(ref.content[0]!.text) as {id: string; operation: string};
      const [page] = await db.select({ id: wikiPages.id, title: wikiPages.title, slug: wikiPages.slug, version: wikiPages.version })
        .from(wikiPages).where(and(eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.id, id), eq(wikiPages.is_deleted, false),
          activeHumanMemberSql(ctx), visibleWikiPageCondition(ctx.user_id, ctx.org_id)));
      if (!page) return errorResult('Wiki page not found');
      return hasScope(ctx, 'read:wiki') ? textResult({ operation, ...page, url: `/knowledge?slug=${encodeURIComponent(page.slug)}` }) : ref;
    },
  };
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
  const sourceMessageId = args.source_message_id?.trim() || null;
  if (sourceMessageId) {
    const sourceScopeError = requireScope(ctx, 'read:messages');
    if (sourceScopeError) return sourceScopeError;
  }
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

  if (suppliedKey(args)) return rejectKey(ctx, true);
  return withActiveReplay('wiki_upsert', args, ctx, async () => {
    let spaceId: string | null = null;
    if ((args.space_id != null && args.space_id !== '') || args.space_name) {
      const spaceResult = await resolveHumanSpace(ctx, args);
      if (spaceResult.error) return spaceResult.error;
      if (!spaceResult.space) return errorResult('wiki_upsert: space scope requires space_id or space_name');
      spaceId = spaceResult.space.id;
    }

    const sourceCondition = sourceMessageId ? readableSourceMessageCondition(ctx, sourceMessageId) : undefined;
    const missingSource = () => errorResult('Source message not found or not visible');
    const requestedSlug = args.slug?.trim() ? slugify(args.slug.trim()) : null;
    const titleKey = title.toLowerCase();
    const target = (room: string | null) => sql`
      FROM wiki_pages
      WHERE org_id = ${ctx.org_id}
        AND is_deleted = false
        AND ${writableWikiPageCondition(ctx.user_id, ctx.org_id)}
        AND (${requestedSlug ? sql`slug = ${requestedSlug}` : sql`lower(title) = ${titleKey}`})
        AND (${scope === 'space' ? sql`scope = 'space' AND space_id = ${room}` : sql`scope = ${scope}`})
      ORDER BY updated_at DESC
      LIMIT 1`;
    let initialSpaceId = spaceId;
    if (sourceCondition) {
      const [source] = await db.select({id: messages.id, space_id: messages.space_id}).from(messages).where(sourceCondition).limit(1);
      if (!source) return missingSource();
      if (!initialSpaceId && scope === 'space') initialSpaceId = source.space_id;
    }
    // Only an existing writable page can qualify for the stored-length exception.
    if (isKnowledgePageTooLong(content)) {
      if (scope === 'space' && !initialSpaceId) return errorResult('wiki_upsert: space scope requires space_id or space_name');
      const {rows: [prior]} = await db.execute<{content: string}>(sql`SELECT content ${target(initialSpaceId)}`);
      if (isKnowledgePageTooLong(content, prior?.content)) return errorResult(KNOWLEDGE_PAGE_TOO_LONG_ERROR);
    }
    return db.transaction(async tx => {
      const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(and(
        eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, ctx.user_id), eq(orgMembers.is_active, true),
      )).for('share');
      if (!member) return errorResult('Workspace membership required');
      if (scope === 'org' && isGuestRole(member.role)) return errorResult(`wiki_upsert: ${GUEST_ORG_MEMORY_ERROR}`);
      if (spaceId) {
        const readable = await tx.execute(sql`SELECT 1 FROM spaces s WHERE s.org_id = ${ctx.org_id}
          AND s.id = ${spaceId} AND s.is_archived = false AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}`);
        if (!readable.rows.length) return errorResult('space not found or not visible to user');
      }
      let sourceMessage: { id: string; space_id: string; user_id: string; content: string } | null = null;
      if (sourceCondition) {
        const [row] = await tx
          .select({ id: messages.id, space_id: messages.space_id, user_id: messages.user_id, content: messages.content })
          .from(messages)
          .where(sourceCondition).limit(1);
        if (!row) return missingSource();
        sourceMessage = row;
        if (!spaceId && scope === 'space') spaceId = sourceMessage?.space_id ?? null;
      }

      if (scope === 'space') {
        if (!spaceId) return errorResult('wiki_upsert: space scope requires space_id or space_name');
        // Match requireSpaceMembership and retain the membership until commit.
        const [joined] = await tx.select({id: spaceMembers.id}).from(spaceMembers)
          .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
          .where(and(eq(spaces.org_id, ctx.org_id), eq(spaces.is_archived, false),
            eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, ctx.user_id))).for('share');
        if (!joined) return errorResult('Not a member of this space');
      }

      const existingRows = await tx.execute(sql`SELECT * ${target(spaceId)} FOR UPDATE`);
      const existing = (((existingRows as any).rows ?? []) as Array<Record<string, any>>)[0];
      // A competing save may have shortened the page while this writer waited.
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
        await tx.insert(wikiPageVersions).values({
          page_id: String(existing.id),
          version: Number(existing.version ?? 1),
          title: String(existing.title),
          content: String(existing.content ?? ''),
          summary: existing.summary ?? null,
          edited_by: ctx.user_id,
        }).onConflictDoNothing();

        const [page] = await tx.update(wikiPages)
          .set({
            title,
            content,
            summary,
            type,
            confidence,
            scope: scope as any,
            space_id: scope === 'space' ? spaceId : null,
            user_id: scope === 'user' ? ctx.user_id : null,
            origin_space_id: sourceMessage?.space_id ?? existing.origin_space_id ?? null,
            origin_message_id: sourceMessage?.id ?? existing.origin_message_id ?? null,
            origin_user_id: sourceMessage?.user_id ?? existing.origin_user_id ?? null,
            created_via: existing.created_via ?? 'human_mcp_upsert',
            previous_content: String(existing.content ?? ''),
            metadata: { ...(existing.metadata ?? {}), ...nowMetadata } as any,
            tags,
            version: sql`${wikiPages.version} + 1` as any,
            updated_at: new Date(),
          })
          .where(and(eq(wikiPages.id, String(existing.id)), eq(wikiPages.org_id, ctx.org_id)))
          .returning();

        if (sourceMessage?.id && page?.id) {
          await tx.insert(wikiCitations).values({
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
          await tx.insert(wikiOpsLog).values({
            org_id: ctx.org_id,
            operation: 'human_mcp_upsert_update',
            page_id: page.id,
            performed_by: ctx.user_id,
            details: { title, slug: page.slug, scope, source_message_id: sourceMessage?.id ?? null },
          });
        }
        return wikiWriteResult(ctx, 'updated', page);
      }

      let slug = requestedSlug || slugify(title) || 'knowledge';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const [conflict] = await tx
          .select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.slug, slug)))
          .limit(1);
        if (!conflict) break;
        slug = `${requestedSlug || slugify(title) || 'knowledge'}-${randomUUID().replace(/-/g, '').slice(0, 6)}`;
      }

      const [page] = await tx.insert(wikiPages).values({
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
      }).returning();

      if (sourceMessage?.id && page?.id) {
        await tx.insert(wikiCitations).values({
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
        await tx.insert(wikiOpsLog).values({
          org_id: ctx.org_id,
          operation: 'human_mcp_upsert_create',
          page_id: page.id,
          performed_by: ctx.user_id,
          details: { title, slug: page.slug, scope, source_message_id: sourceMessage?.id ?? null },
        });
      }

      return wikiWriteResult(ctx, 'created', page);
    });
  }, replayWikiPage(ctx));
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
      description: 'Create or update a wiki page as the connected human. Prefer this over memory_write when adding durable knowledge because it updates an existing matching slug/title instead of creating duplicates. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:wiki.',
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
