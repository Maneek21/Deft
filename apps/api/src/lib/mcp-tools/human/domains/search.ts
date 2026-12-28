import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { HOOK_AUTHOR_MARK } from '../../../message-author-for-agents.js';
import { messageSearchMatch } from '../../../message-search-match.js';
import { events, messages, tasks, wikiPages } from '@deft/db/schema';
import { retrieveContext, type ContextResult } from '../../../retrieve-context.js';
import { decisionState } from '../../../wiki-low-confidence.js';
import { visibleWikiPageCondition } from '../../../wiki-visibility.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { eventDistanceSql, liveHumanCalendarEventCondition } from '../../../calendar-event-visibility.js';
import { withMeetingChannels } from '../../../meeting-link.js';
import { eventOn, nextOrLastDate, notRepeatingSql, rawRow, rawTime, repeatingRows } from '../../../event-repeat.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { parseModuleRecordResourceId } from '@deft/shared/modules';
import { humanModuleActor } from '../../../module-service.js';
import { executeModuleReadOperation } from '../../../module-read-operations.js';
import { searchAuthorizedModuleResources as searchModuleRecords } from '../../../resource-search-service.js';
import { moduleOperationErrorResult } from '../../modules.js';
import { projectMessagesForViewer } from '../../../agent-message-run-details.js';
import { withoutHiddenParent } from '../../../task-parent-projection.js';
import {
  type HumanToolContext,
  hasScope,
  requireScope,
  userCanSeeSpace,
  userCanSeeTask,
  userCanSeeEvent,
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
      ...(row.source_type === 'decision' ? { is_reversed: row.metadata?.is_reversed === true } : {}),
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
  if (hasScope(ctx, 'read:modules') && ctx.role !== 'guest') {
    const actor = humanModuleActor({
      orgId: ctx.org_id,
      userId: ctx.user_id,
      role: ctx.role,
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
             ('#' || s.name || ' message'
               || CASE WHEN jsonb_typeof(m.metadata -> 'channel_hook') = 'object' THEN ${HOOK_AUTHOR_MARK} ELSE '' END) AS title,
             left(m.content, 280) AS snippet,
             ('/chat?space=' || m.space_id || '&message=' || m.id) AS url,
             m.updated_at
      FROM messages m
      JOIN spaces s ON s.id = m.space_id AND s.org_id = m.org_id
      LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
      WHERE m.org_id = ${ctx.org_id}
        AND m.is_deleted = false
        AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
        AND ${messageSearchMatch(query, sql`m.content`)}
      ORDER BY m.created_at DESC
      LIMIT ${limit}
    `);
    results.push(...((rows as any).rows ?? []));
  }

  if (hasScope(ctx, 'read:calendar') || hasScope(ctx, 'read:workspace')) {
    const rows = await db.execute(sql`
      SELECT ('event:' || events.id) AS id, 'event' AS type, events.title,
             COALESCE(events.body, events.source || ' calendar event') AS snippet,
             ('/calendar?event=' || events.id) AS url,
             COALESCE(events.timestamp, events.created_at) AS updated_at
      FROM events
      WHERE events.id IN (
        -- A repeating event is one result: its next date, or its last one.
        SELECT DISTINCT ON (series) id FROM (
          SELECT events.id, events.timestamp < (now() AT TIME ZONE 'UTC') AS past, ${eventDistanceSql} AS distance,
                 COALESCE(CASE WHEN events.source = 'ics' THEN (events.metadata->>'ics_subscription_id') || ':' || (events.metadata->>'ics_uid') END, events.id) AS series
          FROM events
          WHERE ${liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)}
            AND ${notRepeatingSql}
            AND (lower(COALESCE(events.title, '')) LIKE ${pattern} OR lower(COALESCE(events.body, '')) LIKE ${pattern})
        ) matches
        ORDER BY series, past, distance
      )
      ORDER BY events.timestamp DESC NULLS LAST, events.created_at DESC
      LIMIT ${limit}
    `);
    results.push(...((rows as any).rows ?? []));
    const repeating = await repeatingRows(db, and(liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id),
      sql`(lower(COALESCE(${events.title}, '')) LIKE ${pattern} OR lower(COALESCE(${events.body}, '')) LIKE ${pattern})`));
    results.push(...repeating.flatMap((row) => {
      const day = nextOrLastDate(row);
      return day ? [{ id: `event:${row.id}`, type: 'event', title: row.title, snippet: row.body ?? 'native calendar event', url: `/calendar?event=${row.id}`,
        updated_at: rawRow(eventOn(row, day)).timestamp as string }] : [];
    }).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit));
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
        tags: wikiPages.tags,
        updated_at: wikiPages.updated_at,
      })
      .from(wikiPages)
      .where(and(
        eq(wikiPages.org_id, ctx.org_id),
        eq(wikiPages.slug, rawId),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(ctx.user_id),
      ))
      .limit(1);
    if (!row) return errorResult('fetch: wiki page not found');
    const { tags, ...page } = row;
    return textResult({ ...page, ...decisionState({ type: page.type, tags }) });
  }

  if (kind === 'task') {
    const scopeError = requireScope(ctx, 'read:tasks');
    if (scopeError) return scopeError;
    if (!(await userCanSeeTask(ctx, rawId))) return errorResult('fetch: task not found');
    const [row] = await db.select().from(tasks).where(and(eq(tasks.org_id, ctx.org_id), eq(tasks.id, rawId), eq(tasks.is_deleted, false))).limit(1);
    return row ? textResult(await withoutHiddenParent(row, ctx.org_id, ctx.user_id)) : errorResult('fetch: task not found');
  }

  if (kind === 'message') {
    const scopeError = requireScope(ctx, 'read:messages');
    if (scopeError) return scopeError;
    const [row] = await db.select().from(messages).where(and(eq(messages.org_id, ctx.org_id), eq(messages.id, rawId), eq(messages.is_deleted, false))).limit(1);
    if (!row) return errorResult('fetch: message not found');
    if (!(await userCanSeeSpace(ctx, row.space_id))) return errorResult('fetch: message not found');
    const [projected] = await projectMessagesForViewer({ id: ctx.user_id, org_id: ctx.org_id, role: ctx.role }, [row]);
    return textResult(projected);
  }

  if (kind === 'event') {
    const scopeError = requireAnyScope(ctx, ['read:calendar', 'read:workspace']);
    if (scopeError) return scopeError;
    if (!(await userCanSeeEvent(ctx, rawId))) return errorResult('fetch: event not found');
    const rows = await db.execute(sql`
      SELECT events.id, events.event_type, events.source, events.title, events.body, events.url, events.actor, events.timestamp, events.metadata, events.created_at, events.updated_at
      FROM events
      WHERE events.org_id = ${ctx.org_id}
        AND events.id = ${rawId}
      LIMIT 1
    `);
    const [row] = await withMeetingChannels({ orgId: ctx.org_id, userId: ctx.user_id }, (rows as any).rows ?? []) as any[];
    const next = row && nextOrLastDate({ timestamp: new Date(rawTime(row)), metadata: row.metadata });
    return row ? textResult(next ? { ...row, next_date: next } : row) : errorResult('fetch: event not found');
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
      const actor = humanModuleActor({
        orgId: ctx.org_id,
        userId: ctx.user_id,
        role: ctx.role,
        source: 'mcp',
        scopes: ctx.scopes,
      });
      const { result } = await executeModuleReadOperation(actor, 'module_record_get', { record_id: recordId });
      return textResult((result as { record: unknown }).record);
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
