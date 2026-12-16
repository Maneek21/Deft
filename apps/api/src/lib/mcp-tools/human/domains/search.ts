import { currentRoomNameSql, activeHumanMemberSql, taskDetailColumns, visibleParentId, visibleTaskRead } from './tasks.js';
import { and, eq, sql } from 'drizzle-orm';
import { getActiveOrgMembership } from '../../../org-membership.js';
import { db } from '../../../db.js';
import { HOOK_AUTHOR_MARK } from '../../../message-author-for-agents.js';
import { withWebhookMatch } from '../../../message-search-match.js';
import { messages, wikiPages } from '@deft/db/schema';
import { retrieveContext, type ContextResult } from '../../../retrieve-context.js';
import { visibleWikiPageCondition } from '../../../wiki-visibility.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { liveHumanCalendarEventCondition } from '../../../calendar-event-visibility.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { parseModuleRecordResourceId } from '@deft/shared/modules';
import { humanModuleActor, getModuleRecord } from '../../../module-service.js';
import { searchAuthorizedModuleResources as searchModuleRecords } from '../../../resource-search-service.js';
import { moduleOperationErrorResult } from '../../modules.js';
import { projectMessagesForViewer } from '../../../agent-message-run-details.js';
import {
  type HumanToolContext,
  hasScope,
  requireScope,
  requireAnyScope,
  type HumanToolDescriptor,
} from '../shared.js';

function retrievalResultToSearchResult(row: ContextResult): Record<string, unknown> | null {
  const summary = typeof row.metadata?.summary === 'string' ? row.metadata.summary : null;
  const snippet = summary ?? row.content.slice(0, 280);
  if (row.source_type === 'wiki_page' || row.source_type === 'decision') {
    const slug = typeof row.metadata?.slug === 'string' ? row.metadata.slug : null;
    if (!slug) return null;
    return {
      id: `wiki:${slug}`,
      type: 'wiki',
      title: row.title,
      snippet,
      url: `/knowledge?slug=${encodeURIComponent(slug)}`,
      score: row.score,
      updated_at: null,
    };
  }
  if (row.source_type === 'task') {
    return {
      id: `task:${row.source_id}`,
      type: 'task',
      title: row.title,
      snippet,
      url: `/tasks?task=${encodeURIComponent(row.source_id)}`,
      score: row.score,
      updated_at: null,
    };
  }
  return null;
}

export async function humanSearch(args: { query?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireAnyScope(ctx, ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar', 'read:modules']);
  if (scopeError) return scopeError;
  const query = (args.query ?? '').trim();
  if (!query) return errorResult('search requires query');
  const pattern = `%${query.toLowerCase()}%`;
  const limit = Math.min(Math.max(1, args.limit ?? 10), 20);
  const results: Array<Record<string, unknown>> = [];

  // Guests can't reach apps: their search leaves app records out, as it does
  // without read:modules, instead of failing (docs: people-teams, Guests).
  const needsMember = hasScope(ctx, 'read:modules') || hasScope(ctx, 'read:wiki') || hasScope(ctx, 'read:tasks');
  const member = needsMember ? await getActiveOrgMembership(ctx.org_id, ctx.user_id) : null;
  if (needsMember && !member) return textResult([]);
  if (hasScope(ctx, 'read:modules') && member && member.role !== 'guest') {
    const actor = humanModuleActor({
      orgId: ctx.org_id,
      userId: ctx.user_id,
      role: member.role,
      source: 'mcp',
      scopes: ctx.scopes,
    });
    const moduleResults = await searchModuleRecords(actor, { query, limit });
    results.push(...moduleResults.items.map((item) => ({
      ...item,
      id: item.resource_id,
      type: 'module_record',
    })));
  }

  const retrievalTypes: Array<'wiki' | 'decisions' | 'tasks'> = [];
  if (hasScope(ctx, 'read:wiki')) retrievalTypes.push('wiki', 'decisions');
  if (hasScope(ctx, 'read:tasks')) retrievalTypes.push('tasks');
  if (retrievalTypes.length > 0) {
    const retrievalRows = await retrieveContext({
      query,
      org_id: ctx.org_id,
      user_id: ctx.user_id,
      types: retrievalTypes,
      limit,
      hybrid: false,
    });
    results.push(...retrievalRows.map(retrievalResultToSearchResult).filter(Boolean) as Array<Record<string, unknown>>);
  }

  if (hasScope(ctx, 'read:messages')) {
    const rows = await db.execute(sql`
      SELECT ('message:' || m.id) AS id, 'message' AS type,
             ('#' || ${currentRoomNameSql(ctx)} || ' message'
               || CASE WHEN jsonb_typeof(m.metadata -> 'channel_hook') = 'object' THEN ${HOOK_AUTHOR_MARK} ELSE '' END) AS title,
             left(m.content, 280) AS snippet,
             ('/chat?space=' || m.space_id || '&message=' || m.id) AS url,
             m.updated_at
      FROM messages m
      JOIN spaces s ON s.id = m.space_id AND s.org_id = m.org_id
      LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
      WHERE m.org_id = ${ctx.org_id}
        AND m.is_deleted = false
        AND ${activeHumanMemberSql(ctx)} AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
        AND ${withWebhookMatch(query, sql`lower(m.content) LIKE ${pattern}`, sql`m.content`, sql`m.metadata`)}
      ORDER BY m.created_at DESC
      LIMIT ${limit}
    `);
    results.push(...((rows as any).rows ?? []));
  }

  if (hasScope(ctx, 'read:calendar')) {
    const rows = await db.execute(sql`
      SELECT ('event:' || events.id) AS id, 'event' AS type, events.title,
             COALESCE(events.body, events.source || ' calendar event') AS snippet,
             ('/calendar?event=' || events.id) AS url,
             COALESCE(events.timestamp, events.created_at) AS updated_at
      FROM events
      WHERE ${liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)}
        AND (lower(COALESCE(events.title, '')) LIKE ${pattern} OR lower(COALESCE(events.body, '')) LIKE ${pattern})
      ORDER BY events.timestamp DESC NULLS LAST, events.created_at DESC
      LIMIT ${limit}
    `);
    results.push(...((rows as any).rows ?? []));
  }

  results.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
  return textResult(results.slice(0, limit));
}

export async function humanFetch(args: { id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const id = (args.id ?? '').trim();
  if (!id || !id.includes(':')) return errorResult('fetch requires an id returned by search, e.g. wiki:slug');
  const colon = id.indexOf(':');
  const kind = id.slice(0, colon);
  const rawId = id.slice(colon + 1);
  if (!kind || !rawId) return errorResult('fetch received an invalid id');

  if (kind === 'wiki') {
    const scopeError = requireScope(ctx, 'read:wiki');
    if (scopeError) return scopeError;
    const [row] = await db
      .select({
        id: wikiPages.id,
        slug: wikiPages.slug,
        title: wikiPages.title,
        summary: wikiPages.summary,
        content: wikiPages.content,
        type: wikiPages.type,
        updated_at: wikiPages.updated_at,
      })
      .from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, ctx.org_id),
        eq(wikiPages.slug, rawId),
        eq(wikiPages.is_deleted, false),
        activeHumanMemberSql(ctx), visibleWikiPageCondition(ctx.user_id, ctx.org_id),
      ))
      .limit(1);
    return row ? textResult(row) : errorResult('fetch: wiki page not found');
  }

  if (kind === 'task') {
    const scopeError = requireScope(ctx, 'read:tasks');
    if (scopeError) return scopeError;
    const { rows: [row] } = await db.execute(sql`
      SELECT ${taskDetailColumns(ctx)}, ${visibleParentId(ctx)} AS parent_task_id
      FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
      WHERE t.id = ${rawId} AND ${visibleTaskRead(ctx)}
    `);
    return row ? textResult(row) : errorResult('fetch: task not found');
  }

  if (kind === 'message') {
    const scopeError = requireScope(ctx, 'read:messages');
    if (scopeError) return scopeError;
    const [row] = await db.select().from(messages).where(and(eq(messages.org_id, ctx.org_id), eq(messages.id, rawId), eq(messages.is_deleted, false),
      activeHumanMemberSql(ctx), readableSpaceSql(ctx.user_id, messages.space_id, messages.org_id))).limit(1);
    if (!row) return errorResult('fetch: message not found');
    const [projected] = await projectMessagesForViewer({ id: ctx.user_id, org_id: ctx.org_id, role: ctx.role }, [row]);
    return textResult(projected);
  }

  if (kind === 'event') {
    const scopeError = requireScope(ctx, 'read:calendar');
    if (scopeError) return scopeError;
    const rows = await db.execute(sql`
      SELECT events.id, events.event_type, events.source, events.title, events.body, events.url, events.actor, events.timestamp, events.metadata, events.created_at, events.updated_at
      FROM events
      WHERE ${liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)}
        AND events.id = ${rawId}
      LIMIT 1
    `);
    const row = ((rows as any).rows ?? [])[0];
    return row ? textResult(row) : errorResult('fetch: event not found');
  }

  if (kind === 'module_record') {
    const scopeError = requireScope(ctx, 'read:modules');
    if (scopeError) return scopeError;
    let recordId: string;
    try {
      recordId = parseModuleRecordResourceId(id);
    } catch {
      return errorResult('fetch received an invalid module_record id');
    }
    try {
      const member = await getActiveOrgMembership(ctx.org_id, ctx.user_id);
      if (!member) return errorResult('Workspace membership required');
      const actor = humanModuleActor({
        orgId: ctx.org_id,
        userId: ctx.user_id,
        role: member.role,
        source: 'mcp',
        scopes: ctx.scopes,
      });
      return textResult(await getModuleRecord(actor, recordId));
    } catch (error) {
      return moduleOperationErrorResult('module_record_get', error);
    }
  }

  return errorResult(`fetch: unsupported id type ${kind}`);
}

export const searchTools: HumanToolDescriptor[] = [
  {
    name: 'search', order: 25, mode: 'read', modeOrder: 12,
    scope: ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar', 'read:modules'], scopeOrder: 2,
    handler: humanSearch,
    schemaOrder: 35,
    schema: () => ({
      name: 'search',
      title: 'Search Deft',
      description: 'Search Deft wiki, tasks, visible messages, calendar context, and module records. Each source is included only when its matching read scope is granted.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number', minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    }),
  },
  {
    name: 'fetch', order: 26, mode: 'read', modeOrder: 13,
    scope: ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar', 'read:modules'], scopeOrder: 3,
    handler: humanFetch,
    schemaOrder: 36,
    schema: () => ({
      name: 'fetch',
      title: 'Fetch Deft Result',
      description: 'Fetch a result returned by search by stable id, such as wiki:slug, task:id, message:id, event:id, or module_record:id. The matching source read scope is required.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
      },
    }),
  },
];
