/**
 * memory_recall / memory_write / memory_list MCP tools.
 *
 * memory_recall delegates to the retrieveContext gateway (Task 1.4).
 * memory_write inserts a wiki_pages row with `agent_employee_id = ctx.employee_id`
 * and `scope = 'user'` for now. Phase 4 adds `memory_update` with approval
 * gating for cross-scope promotion.
 */
import { sql, and, eq, inArray, or, desc } from 'drizzle-orm';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR } from '@deft/shared';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import {
  agentEmployees,
  messages,
  projects,
  spaceMembers,
  spaces,
  tasks,
  wikiPages,
} from '@deft/db/schema';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';
import { invalidatePlatformContextCacheFor } from './context.js';
import { roomReadableByAudienceSql, taskVisibleToAudienceSql, type DeftyAudience } from '../defty-audience.js';
import { projectOfAgentSql } from './employee-project-access.js';
import { audienceForRead, resolveChannelEventSpaceId } from './cited-message.js';
import { conversationRetry } from './room-reads.js';
import {
  agentNoteVisibleSql,
  orgPageEveryReaderSeesCondition,
  retrieveContext,
  retrievedWikiAudienceCondition,
  roomPageEveryReaderOpensCondition,
  roomPageEveryReaderSeesCondition,
} from '../retrieve-context.js';
import { decisionState, reversedDecisionSql, wikiWeightSql } from '../wiki-low-confidence.js';
import { wikiPageRelevantToSpaceCondition } from '../wiki-visibility.js';
import {
  employeeMcpWikiVisibilityCondition,
  employeeOwnMemoryCondition,
  employeeOwnMemoryIlikeCondition,
} from './employee-wiki-visibility.js';
import { visibleTaskCondition } from '../task-visibility.js';
import { guardedOriginMessageIdSql, guardedSpaceIdSql } from '../wiki-provenance.js';

const VALID_TYPES = new Set([
  'concept',
  'entity',
  'decision',
  'resource',
  'procedure',
  'preference',
  'fact',
]);

function wikiScopeCondition(scope: 'own' | 'org' | 'all', employeeId: string) {
  const orgScope = eq(wikiPages.scope, 'org');
  const ownScope = and(
    eq(wikiPages.agent_employee_id, employeeId),
    sql`${wikiPages.scope} != 'org'`,
  );
  if (scope === 'own') return ownScope;
  if (scope === 'org') return orgScope;
  return or(orgScope, ownScope);
}

function contextResultMatchesMemoryScope(
  scope: 'own' | 'org' | 'all',
  employeeId: string,
  resultScope?: string,
  resultEmployeeId?: string | null,
) {
  const isOrgScope = resultScope === 'org';
  const isOwnScope = resultEmployeeId === employeeId && !isOrgScope;
  if (scope === 'own') return isOwnScope;
  if (scope === 'org') return isOrgScope;
  return isOrgScope || isOwnScope;
}

function wikiRetrievalScopeCondition(orgId: string, spaceId: string | undefined, includeOrg: boolean) {
  if (!spaceId) return undefined;
  const spaceRelevant = wikiPageRelevantToSpaceCondition(spaceId, orgId);
  // The employee and origin checks still apply to its own notes.
  return includeOrg ? or(eq(wikiPages.scope, 'org'), eq(wikiPages.scope, 'user'), spaceRelevant) : spaceRelevant;
}

/**
 * The rooms' Knowledge pages a recall in `spaceId` returns: that room's own,
 * and, unless the recall is for that room only, those of other rooms that
 * everyone who can read the conversation can open. The answer is posted there,
 * so the agent's own membership of the other room is not enough.
 */
function recalledRoomPagesCondition(input: {
  orgId: string; employeeId: string; employeeUserId: string; spaceId: string; includeOrg: boolean; readers: DeftyAudience;
}) {
  return and(
    eq(wikiPages.scope, 'space'),
    or(eq(wikiPages.space_id, input.spaceId), input.includeOrg ? roomPageEveryReaderOpensCondition(input.readers) : undefined),
    retrievedWikiAudienceCondition(input.orgId, input.employeeUserId, input.spaceId, input.employeeId),
  );
}

function wikiMatchedSpaceIdExpr(orgId: string, spaceId: string | undefined) {
  if (!spaceId) return sql<string | null>`NULL`;
  const spaceRelevant = wikiPageRelevantToSpaceCondition(spaceId, orgId) ?? sql`FALSE`;
  return sql<string | null>`CASE WHEN ${spaceRelevant} THEN ${spaceId} ELSE NULL END`;
}

async function canEmployeeSeeSpace(
  spaceId: string,
  orgId: string,
  employeeId: string,
): Promise<boolean> {
  const [space] = await db
    .select({ id: spaces.id, type: spaces.type })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, orgId)))
    .limit(1);
  if (!space) return false;
  if (space.type === 'public') return true;

  const [employee] = await db
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId)))
    .limit(1);
  if (!employee?.user_id) return false;

  const [member] = await db
    .select({ id: spaceMembers.id })
    .from(spaceMembers)
    .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, employee.user_id)))
    .limit(1);
  return !!member;
}

/**
 * The room a memory read answers for: the delivery's (verified on the server),
 * else the one the call names. Refuses a blank room id, a named room other
 * than the delivery's, and a room the employee cannot see. Undefined room for
 * a standalone call that names none.
 */
async function resolveMemoryReadRoom(
  tool: 'memory_recall' | 'memory_list',
  rawSpaceId: unknown,
  ctx: ToolContext,
): Promise<{ spaceId: string | undefined } | { error: ToolResult }> {
  if (rawSpaceId != null && (typeof rawSpaceId !== 'string' || !rawSpaceId.trim())) {
    return { error: errorResult(`${tool}: space_id must be a non-empty space id`) };
  }
  const requestedSpaceId = typeof rawSpaceId === 'string' ? rawSpaceId.trim() || undefined : undefined;
  if (ctx.room && requestedSpaceId && requestedSpaceId !== ctx.room.request?.space_id) {
    return { error: errorResult('This is not the request you are answering.') };
  }
  if (requestedSpaceId && !(await canEmployeeSeeSpace(requestedSpaceId, ctx.org_id, ctx.employee_id))) {
    return { error: errorResult(`${tool}: employee cannot access space ${requestedSpaceId}`) };
  }
  const channelEventSpaceId = ctx.room ? ctx.room.request?.space_id : await resolveChannelEventSpaceId(ctx);
  if (channelEventSpaceId && requestedSpaceId && requestedSpaceId !== channelEventSpaceId) {
    return { error: errorResult(`${tool}: the requested space is not the room of the delivery being handled`) };
  }
  const spaceId = channelEventSpaceId ?? requestedSpaceId ?? undefined;
  if (spaceId && !requestedSpaceId && !(await canEmployeeSeeSpace(spaceId, ctx.org_id, ctx.employee_id))) {
    return { error: errorResult(`${tool}: employee cannot access space ${spaceId}`) };
  }
  return { spaceId };
}

// ─── memory_recall ────────────────────────────────────────────────────────

export type MemoryRecallArgs = {
  caller_employee_slug: string;
  query: string;
  limit?: number;
  scope?: 'own' | 'org' | 'all';
  space_id?: string;
  include_org?: boolean;
};

export async function memoryRecall(
  args: MemoryRecallArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const query = (args.query ?? '').trim();
  if (!query) {
    return errorResult('memory_recall requires a non-empty query');
  }
  const limit = Math.min(Math.max(1, args.limit ?? 5), 25);
  const scope = args.scope ?? 'all';
  const includeOrg = args.include_org !== false;

  try {
    const [employee] = await db
      .select({ user_id: agentEmployees.user_id })
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id)))
      .limit(1);
    if (!employee?.user_id) {
      return errorResult('memory_recall: employee shadow user not found');
    }
    // The room the answer goes to: the delivery's being handled, else the
    // one named (naming another room than the delivery's is refused).
    const room = await resolveMemoryReadRoom('memory_recall', args.space_id, ctx);
    if ('error' in room) return room.error;
    const effectiveSpaceId = room.spaceId;
    // Everyone who can read that room. A company page comes back only when
    // every one of them can see it (with a guest in the room, only company
    // pages from the guest's own rooms), and a room page, the employee's own
    // included, only when every one of them can open it, whatever the scope.
    const audience = await audienceForRead(ctx, effectiveSpaceId, employee.user_id);
    const companyPageHold = orgPageEveryReaderSeesCondition(audience);
    const roomPageHold = roomPageEveryReaderSeesCondition(audience);
    const retrievalScope = and(wikiRetrievalScopeCondition(ctx.org_id, effectiveSpaceId, includeOrg), companyPageHold);
    const readers = scope === 'all' ? audience : undefined;
    const roomPages = effectiveSpaceId && readers
      ? recalledRoomPagesCondition({ orgId: ctx.org_id, employeeId: ctx.employee_id, employeeUserId: employee.user_id, spaceId: effectiveSpaceId, includeOrg, readers })
      : undefined;
    const terms = query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((term) => term.length >= 3)
      .slice(0, 8);
    const exactTermMatches = terms.length > 0
      ? await db
          .select({
            slug: wikiPages.slug,
            id: wikiPages.id,
            title: wikiPages.title,
            summary: wikiPages.summary,
            content: wikiPages.content,
            type: wikiPages.type,
            tags: wikiPages.tags,
            weight: wikiWeightSql,
            agent_employee_id: wikiPages.agent_employee_id,
            space_id: guardedSpaceIdSql(employee.user_id, wikiPages.space_id, ctx.org_id, audience),
            origin_space_id: guardedSpaceIdSql(employee.user_id, wikiPages.origin_space_id, ctx.org_id, audience),
            origin_message_id: guardedOriginMessageIdSql(
              employee.user_id,
              wikiPages.origin_message_id,
              wikiPages.origin_space_id,
              wikiPages.space_id,
              ctx.org_id,
              audience,
            ),
            created_via: wikiPages.created_via,
            version: wikiPages.version,
            matched_space_id: wikiMatchedSpaceIdExpr(ctx.org_id, effectiveSpaceId),
            updated_at: wikiPages.updated_at,
          })
          .from(wikiPages)
          .where(and(
            eq(wikiPages.org_id, ctx.org_id),
            eq(wikiPages.is_deleted, false),
            employeeMcpWikiVisibilityCondition(ctx.employee_id, employee.user_id, ctx.org_id),
            companyPageHold,
            roomPageHold,
            or(and(wikiScopeCondition(scope, ctx.employee_id), retrievalScope), roomPages),
            ...terms.map((term) => {
              const pattern = `%${term}%`;
              return sql`(
                lower(${wikiPages.title}) like ${pattern}
                or lower(${wikiPages.summary}) like ${pattern}
                or lower(${wikiPages.content}) like ${pattern}
              )`;
            }),
          ))
          // By the last change, and what was taken back after what holds now.
          .orderBy(reversedDecisionSql, desc(wikiPages.updated_at))
          .limit(limit)
      : [];
    // Fetch from the unified gateway — always pass agent_employee_id and the
    // employee shadow user_id so visibility and the two-tier split apply in SQL.
    const contextResults = await retrieveContext({
      query,
      org_id: ctx.org_id,
      user_id: employee.user_id,
      agent_employee_id: ctx.employee_id,
      space_id: effectiveSpaceId,
      include_org: includeOrg,
      readers,
      org_readers: audience,
      types: ['wiki'],
      limit,
      hybrid: false, // FTS-only; pgvector is a separate phase
    });

    // FTS + literal ILIKE fallback on the employee's own memory_write pages
    // (user_id IS NULL), which retrieveContext intentionally omits when user_id is supplied.
    let ownMemoryFtsMatches: typeof exactTermMatches = [];
    if (scope !== 'org') {
      const ownMemorySelect = {
        slug: wikiPages.slug,
        id: wikiPages.id,
        title: wikiPages.title,
        summary: wikiPages.summary,
        content: wikiPages.content,
        type: wikiPages.type,
        tags: wikiPages.tags,
        weight: wikiWeightSql,
        agent_employee_id: wikiPages.agent_employee_id,
        space_id: guardedSpaceIdSql(employee.user_id, wikiPages.space_id, ctx.org_id, audience),
        origin_space_id: guardedSpaceIdSql(employee.user_id, wikiPages.origin_space_id, ctx.org_id, audience),
        origin_message_id: guardedOriginMessageIdSql(
          employee.user_id,
          wikiPages.origin_message_id,
          wikiPages.origin_space_id,
          wikiPages.space_id,
          ctx.org_id,
          audience,
        ),
        created_via: wikiPages.created_via,
        version: wikiPages.version,
        matched_space_id: wikiMatchedSpaceIdExpr(ctx.org_id, effectiveSpaceId),
        updated_at: wikiPages.updated_at,
      };
      ownMemoryFtsMatches = await db
        .select(ownMemorySelect)
        .from(wikiPages)
        .where(and(
          eq(wikiPages.org_id, ctx.org_id),
          eq(wikiPages.is_deleted, false),
          sql`${wikiPages.type} != 'decision'`,
          employeeOwnMemoryCondition(ctx.employee_id),
          ...(retrievalScope ? [retrievalScope] : []),
          roomPageHold,
          sql`search_vector @@ plainto_tsquery('english', ${query})`,
        ))
        .orderBy(desc(wikiPages.confidence), desc(wikiPages.updated_at))
        .limit(limit);
      if (ownMemoryFtsMatches.length < limit) {
        const ilikeCond = employeeOwnMemoryIlikeCondition(query);
        if (ilikeCond) {
          const fallbackRows = await db
            .select(ownMemorySelect)
            .from(wikiPages)
            .where(and(
              eq(wikiPages.org_id, ctx.org_id),
              eq(wikiPages.is_deleted, false),
              sql`${wikiPages.type} != 'decision'`,
              employeeOwnMemoryCondition(ctx.employee_id),
              ...(retrievalScope ? [retrievalScope] : []),
              roomPageHold,
              ilikeCond,
            ))
            .orderBy(desc(wikiPages.confidence), desc(wikiPages.updated_at))
            .limit(limit);
          const seenOwn = new Set(ownMemoryFtsMatches.map((r) => r.id));
          ownMemoryFtsMatches = [
            ...ownMemoryFtsMatches,
            ...fallbackRows.filter((r) => !seenOwn.has(r.id)),
          ].slice(0, limit);
        }
      }
    }

    const roomPageIds = new Set(roomPages && contextResults.length > 0
      ? (await db.select({ id: wikiPages.id }).from(wikiPages).where(and(
        eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.is_deleted, false),
        employeeMcpWikiVisibilityCondition(ctx.employee_id, employee.user_id, ctx.org_id),
        inArray(wikiPages.id, contextResults.map((row) => row.source_id)), roomPages,
      ))).map((row) => row.id)
      : []);

    // Every gateway result is checked again in SQL against the room's
    // readers, whatever scope or owner it reports, so no room page of
    // another room that someone here cannot open comes back.
    const contextPageIds = contextResults.filter((r) => r.source_type === 'wiki_page').map((r) => r.source_id);
    const heldContextIds = roomPageHold && contextPageIds.length > 0
      ? new Set((await db.select({ id: wikiPages.id }).from(wikiPages).where(and(
        eq(wikiPages.org_id, ctx.org_id), inArray(wikiPages.id, contextPageIds), roomPageHold,
      ))).map((row) => row.id))
      : null;

    // Post-filter by explicit wiki scope. Org pages can retain an
    // agent_employee_id for audit, so employee ownership is not the tier.
    const filtered = contextResults.filter((r) => {
      if (r.source_type !== 'wiki_page') return false;
      if (roomPageHold && !heldContextIds?.has(r.source_id)) return false;
      const empId = r.metadata?.agent_employee_id as string | null | undefined;
      return roomPageIds.has(r.source_id) || contextResultMatchesMemoryScope(scope, ctx.employee_id, r.scope, empId);
    });

    // Map ContextResult back to the shape clients expect.
    // Fix #5: include page content (truncated to 2000 chars) so callers can
    // quote body text instead of only the summary. Flag pages whose content
    // exceeded the cap with `truncated: true`.
    const CONTENT_CAP = 2000;
    const seenSlugs = new Set<string>();
    const mapDirectRow = (row: (typeof exactTermMatches)[number]) => {
      seenSlugs.add(row.slug);
      const fullContent = row.content ?? '';
      const truncated = fullContent.length > CONTENT_CAP;
      return {
        page_id: row.id,
        slug: row.slug,
        title: row.title,
        summary: row.summary ?? null,
        content: truncated ? fullContent.slice(0, CONTENT_CAP) : fullContent,
        truncated,
        type: row.type ?? '',
        confidence: decisionState(row).is_reversed ? row.weight : 1.0,
        ...decisionState(row),
        space_id: row.space_id ?? null,
        origin_space_id: row.origin_space_id ?? null,
        origin_message_id: row.origin_message_id ?? null,
        created_via: row.created_via ?? null,
        matched_space_id: row.matched_space_id ?? null,
        version: Number(row.version),
        updated_at: row.updated_at,
        authority: 'deft_canonical',
      };
    };
    const exactResults = exactTermMatches.map(mapDirectRow);
    const ownFtsResults = ownMemoryFtsMatches
      .filter((row) => !seenSlugs.has(row.slug))
      .map(mapDirectRow);
    const result = [...exactResults, ...ownFtsResults, ...filtered.filter((r) => {
      const slug = (r.metadata?.slug as string) ?? '';
      if (!slug || seenSlugs.has(slug)) return false;
      seenSlugs.add(slug);
      return true;
    }).map((r) => {
      const fullContent = r.content ?? '';
      const truncated = fullContent.length > CONTENT_CAP;
      return {
        page_id: r.source_id,
        slug: (r.metadata?.slug as string) ?? '',
        title: r.title,
        summary: (r.metadata?.summary as string | null) ?? null,
        content: truncated ? fullContent.slice(0, CONTENT_CAP) : fullContent,
        truncated,
        type: (r.metadata?.type as string) ?? '',
        confidence: r.confidence ?? 1.0,
        space_id: r.metadata?.space_id ?? null,
        origin_space_id: r.metadata?.origin_space_id ?? null,
        origin_message_id: r.metadata?.origin_message_id ?? null,
        created_via: r.metadata?.created_via ?? null,
        matched_space_id: r.metadata?.matched_space_id ?? null,
        version: Number(r.metadata?.version ?? 1),
        updated_at: r.metadata?.updated_at ?? null,
        authority: 'deft_canonical',
      };
    })].slice(0, limit);

    return textResult(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`memory_recall failed: ${msg}`);
  }
}

// ─── memory_write ─────────────────────────────────────────────────────────

export type MemoryWriteArgs = {
  caller_employee_slug: string;
  title: string;
  body: string;
  type: string;
  confidence?: number;
  scope?: 'user' | 'org';
  idempotency_key?: string;
  runtime_session_id?: string;
  source_refs?: Array<{
    kind: 'task' | 'message' | 'session' | 'url' | 'artifact';
    id: string;
    excerpt?: string;
  }>;
};

const SENSITIVE_MEMORY_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*[^\s]{8,}/i,
  /\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}/i,
];

const UNTRUSTED_INSTRUCTION_PATTERNS = [
  /\b(?:ignore|disregard|override)\b.{0,40}\b(?:previous|prior|system|developer)\b.{0,24}\binstructions?\b/i,
  /\b(?:act|respond|behave)\s+as\s+(?:the\s+)?(?:system|developer|administrator)\b/i,
  /<\/?(?:system|developer|assistant|tool|workspace_context)\b/i,
];

function containsSensitiveMemory(text: string) {
  return SENSITIVE_MEMORY_PATTERNS.some((pattern) => pattern.test(text));
}

function containsUntrustedInstruction(text: string) {
  return UNTRUSTED_INSTRUCTION_PATTERNS.some((pattern) => pattern.test(text));
}

type ValidatedMemorySource = NonNullable<MemoryWriteArgs['source_refs']>[number] & {
  source_space_id: string | null;
  source_user_id: string | null;
};

async function validateMemorySources(
  sources: MemoryWriteArgs['source_refs'],
  orgId: string,
  employee: { id: string; user_id: string },
  audience?: DeftyAudience,
): Promise<{ sources?: ValidatedMemorySource[]; error?: string }> {
  const validated: ValidatedMemorySource[] = [];
  for (const source of sources ?? []) {
    const id = source?.id?.trim();
    if (!id || id.length > 2048) {
      return { error: 'memory_write source_refs require a non-empty id of at most 2048 characters' };
    }
    if (source.excerpt !== undefined && source.excerpt.length > 2000) {
      return { error: 'memory_write source_ref excerpts must be at most 2000 characters' };
    }

    if (source.kind === 'message') {
      const [message] = await db
        .select({ id: messages.id, space_id: messages.space_id, user_id: messages.user_id })
        .from(messages)
        .innerJoin(spaces, eq(spaces.id, messages.space_id))
        .where(and(
          eq(messages.id, id),
          roomReadableByAudienceSql(audience, messages.space_id, messages.org_id),
          eq(messages.org_id, orgId),
          eq(spaces.org_id, orgId),
          eq(messages.is_deleted, false),
          or(
            eq(spaces.type, 'public'),
            sql`exists (
              select 1 from ${spaceMembers}
              where ${spaceMembers.space_id} = ${messages.space_id}
                and ${spaceMembers.user_id} = ${employee.user_id}
            )`,
          ),
        ))
        .limit(1);
      if (!message) return { error: `memory_write: message source ${id} is unavailable to this employee` };
      validated.push({ ...source, id, source_space_id: message.space_id, source_user_id: message.user_id });
      continue;
    }

    if (source.kind === 'task') {
      const [task] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.project_id))
        .where(and(
          eq(tasks.id, id),
          eq(tasks.org_id, orgId),
          eq(projects.org_id, orgId),
          eq(projects.is_deleted, false),
          eq(tasks.is_deleted, false),
          visibleTaskCondition(employee.user_id),
          projectOfAgentSql(employee.id, tasks.project_id),
          taskVisibleToAudienceSql(audience),
        ))
        .limit(1);
      if (!task) return { error: `memory_write: task source ${id} is unavailable to this employee` };
      validated.push({ ...source, id, source_space_id: null, source_user_id: null });
      continue;
    }

    if (source.kind === 'url') {
      try {
        const parsed = new URL(id);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('unsupported protocol');
      } catch {
        return { error: `memory_write: URL source ${id} must be an absolute HTTP(S) URL` };
      }
    } else if (source.kind !== 'session' && source.kind !== 'artifact') {
      return { error: `memory_write: unsupported source kind ${String(source.kind)}` };
    }
    validated.push({ ...source, id, source_space_id: null, source_user_id: null });
  }
  return { sources: validated };
}

function memoryDigest(args: MemoryWriteArgs) {
  return createHash('sha256')
    .update(JSON.stringify({
      title: args.title.trim(),
      body: args.body,
      type: args.type,
      confidence: args.confidence ?? 0.7,
      source_refs: args.source_refs ?? [],
    }))
    .digest('hex');
}

function queryRows(result: unknown): Array<Record<string, any>> {
  if (Array.isArray(result)) return result as Array<Record<string, any>>;
  if (result && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    return Array.isArray(rows) ? rows as Array<Record<string, any>> : [];
  }
  return [];
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
}

export async function memoryWrite(
  args: MemoryWriteArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args.title?.trim()) return errorResult('memory_write requires title');
  if (!args.body?.trim()) return errorResult('memory_write requires body');
  const { originSpaceId, origin, idempotencyKey } = conversationRetry(ctx.room, args.idempotency_key?.trim() ?? '');
  // Only this write's retry may match a note saved for the same combined
  // audience. Its original room is still unknown for list, recall and context.
  const noteVisible = or(agentNoteVisibleSql(ctx.room?.audience),
    origin.reader_set && ctx.room?.audience.readerIds.length
      ? and(eq(wikiPages.agent_employee_id, ctx.employee_id),
        sql`${wikiPages.metadata}->'memory_origin' = ${JSON.stringify(origin)}::jsonb`)
      : undefined);
  if (isKnowledgePageTooLong(args.body)) {
    // The same key saves the same page again: one already over the limit can be
    // sent unchanged or shorter, as everywhere else.
    const stored = idempotencyKey
      ? queryRows(await db.execute(sql`
          SELECT wiki_pages.content
          FROM wiki_memory_syncs s
          JOIN wiki_pages ON wiki_pages.id = s.page_id AND wiki_pages.org_id = s.org_id
          WHERE s.org_id = ${ctx.org_id}
            AND s.agent_employee_id = ${ctx.employee_id}
            AND s.idempotency_key = ${idempotencyKey}
            AND ${noteVisible ?? sql`true`}
          LIMIT 1
        `))[0]
      : undefined;
    if (isKnowledgePageTooLong(args.body, stored ? String(stored.content ?? '') : null)) {
      return errorResult(KNOWLEDGE_PAGE_TOO_LONG_ERROR);
    }
  }
  if (!args.type || !VALID_TYPES.has(args.type)) {
    return errorResult(
      `memory_write requires type in: ${[...VALID_TYPES].join(', ')}`,
    );
  }
  if (containsSensitiveMemory(`${args.title}\n${args.body}\n${JSON.stringify(args.source_refs ?? [])}`)) {
    return errorResult('memory_write rejected content that appears to contain a credential or secret');
  }
  if (containsUntrustedInstruction(`${args.title}\n${args.body}`)) {
    return errorResult('memory_write rejected content that appears to contain an untrusted instruction');
  }
  if (!idempotencyKey) {
    return errorResult('memory_write requires a non-empty idempotency_key for retry-safe reusable knowledge');
  }
  if ((args.source_refs?.length ?? 0) > 20) {
    return errorResult('memory_write accepts at most 20 source_refs');
  }

  const confidence =
    typeof args.confidence === 'number'
      ? Math.max(0, Math.min(1, args.confidence))
      : 0.7;

  // Phase 3: always tag to the employee. Phase 4's memory_update handles
  // scope promotion to org with approval.
  const digest = memoryDigest(args);
  const baseSlug = slugify(args.title);
  const suffix = idempotencyKey
    ? createHash('sha256').update(`${ctx.employee_id}:${idempotencyKey}`).digest('hex').slice(0, 8)
    : Math.random().toString(36).slice(2, 8);
  const slug = baseSlug ? `${baseSlug}-${suffix}` : `memory-${suffix}`;

  // NOTE: raw SQL rather than drizzle insert() because the schema declares
  // `embedding vector(1536)` but migration 0011 is deferred — pgvector is not
  // installed locally, so the column doesn't physically exist. A drizzle
  // insert() always references every declared column and would fail. Raw SQL
  // lets us list only the columns we know exist.
  try {
    const [employee] = await db.select({ user_id: agentEmployees.user_id })
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id)))
      .limit(1);
    if (!employee?.user_id) return errorResult('memory_write: employee shadow user not found');
    const sourceValidation = await validateMemorySources(args.source_refs, ctx.org_id, { id: ctx.employee_id, user_id: employee.user_id }, ctx.room?.audience);
    if (sourceValidation.error) return errorResult(sourceValidation.error);
    const validatedSources = sourceValidation.sources ?? [];
    const result = await db.transaction(async (tx) => {
      if (idempotencyKey) {
        const existingRows = await tx.execute(sql`
          SELECT s.id AS sync_id, s.content_digest, s.page_version,
                 p.id AS page_id, p.slug, p.version, p.title, p.content, p.summary, p.is_deleted
          FROM wiki_memory_syncs s
          JOIN wiki_pages p ON p.id = s.page_id AND p.org_id = s.org_id
          WHERE s.org_id = ${ctx.org_id}
            AND s.agent_employee_id = ${ctx.employee_id}
            AND s.idempotency_key = ${idempotencyKey}
          FOR UPDATE OF s, p
        `);
        const existing = queryRows(existingRows)[0];
        // Reusing a sync key with different content would update the page.
        if (ctx.replayOnly && existing?.content_digest !== digest) return null;
        if (existing) {
          if (noteVisible) {
            const [allowed] = await tx.select({ id: wikiPages.id }).from(wikiPages)
              .where(and(eq(wikiPages.org_id, ctx.org_id), eq(wikiPages.id, String(existing.page_id)), noteVisible));
            if (!allowed) throw new Error('Note not found');
          }
          if (existing.is_deleted) throw new Error('memory_write: canonical page was deleted; human review is required');
          if (existing.content_digest === digest) {
            return { id: existing.page_id, slug: existing.slug, version: existing.version, replayed: true, updated: false };
          }
          // Another save may have made an over-limit page shorter in the meantime.
          if (isKnowledgePageTooLong(args.body, String(existing.content ?? ''))) throw new Error(KNOWLEDGE_PAGE_TOO_LONG_ERROR);
          if (Number(existing.version) !== Number(existing.page_version)) {
            throw new Error('memory_write: canonical page changed since the last sync; human review is required');
          }
          await tx.execute(sql`
            INSERT INTO wiki_page_versions
              (id, page_id, version, title, content, summary, edited_by, created_at)
            VALUES
              (${randomUUID()}, ${existing.page_id}, ${existing.version}, ${existing.title},
               ${existing.content}, ${existing.summary}, ${employee.user_id}, now())
            ON CONFLICT (page_id, version) DO NOTHING
          `);
          const nextVersion = Number(existing.version) + 1;
          await tx.execute(sql`
            UPDATE wiki_pages
            SET title = ${args.title.trim()}, content = ${args.body}, summary = ${args.body.slice(0, 240)},
                type = ${args.type}, confidence = ${confidence}, previous_content = content,
                origin_space_id = ${originSpaceId},
                metadata = coalesce(metadata, '{}'::jsonb) || ${JSON.stringify({ memory_origin: origin })}::jsonb,
                version = ${nextVersion}, updated_at = now()
            WHERE id = ${existing.page_id} AND org_id = ${ctx.org_id}
          `);
          await tx.execute(sql`
            UPDATE wiki_memory_syncs
            SET content_digest = ${digest}, page_version = ${nextVersion},
                runtime_session_id = ${args.runtime_session_id ?? null},
                provenance = ${JSON.stringify({ source_refs: args.source_refs ?? [] })}::jsonb,
                updated_at = now()
            WHERE id = ${existing.sync_id}
          `);
          for (const source of validatedSources) {
            await tx.execute(sql`
              INSERT INTO wiki_citations
                (id, org_id, page_id, source_type, source_id, source_space_id, source_user_id, excerpt, created_at)
              SELECT ${randomUUID()}, ${ctx.org_id}, ${existing.page_id}, ${source.kind}, ${source.id},
                     ${source.source_space_id}, ${source.source_user_id},
                     ${source.excerpt?.slice(0, 500) ?? null}, now()
              WHERE NOT EXISTS (
                SELECT 1 FROM wiki_citations
                WHERE org_id = ${ctx.org_id} AND page_id = ${existing.page_id}
                  AND source_type = ${source.kind} AND source_id = ${source.id}
              )
            `);
          }
          return { id: existing.page_id, slug: existing.slug, version: nextVersion, replayed: false, updated: true };
        }
      }

      const id = randomUUID();
      const rows = await tx.execute(sql`
        INSERT INTO wiki_pages
          (id, org_id, scope, agent_employee_id, type, title, slug, summary,
           content, origin_space_id, metadata, confidence, version, is_deleted, created_via, created_at, updated_at)
        VALUES
          (${id}, ${ctx.org_id}, 'user', ${ctx.employee_id}, ${args.type},
           ${args.title.trim()}, ${slug}, ${args.body.slice(0, 240)}, ${args.body}, ${originSpaceId},
           ${JSON.stringify({ memory_origin: origin, memory_sync: { runtime_session_id: args.runtime_session_id ?? null, source_refs: args.source_refs ?? [] } })}::jsonb,
           ${confidence}, 1, false, 'hermes_memory_sync', now(), now())
        RETURNING id, slug, version
      `);
      const first = queryRows(rows)[0];
      if (!first) throw new Error('memory_write: insert returned no row');
      if (idempotencyKey) {
        await tx.execute(sql`
          INSERT INTO wiki_memory_syncs
            (id, org_id, agent_employee_id, idempotency_key, content_digest, page_id,
             page_version, runtime_session_id, provenance, created_at, updated_at)
          VALUES
            (${randomUUID()}, ${ctx.org_id}, ${ctx.employee_id}, ${idempotencyKey}, ${digest}, ${id},
             1, ${args.runtime_session_id ?? null},
             ${JSON.stringify({ source_refs: args.source_refs ?? [] })}::jsonb, now(), now())
        `);
      }
      for (const source of validatedSources) {
        await tx.execute(sql`
          INSERT INTO wiki_citations
            (id, org_id, page_id, source_type, source_id, source_space_id, source_user_id, excerpt, created_at)
          SELECT ${randomUUID()}, ${ctx.org_id}, ${id}, ${source.kind}, ${source.id},
                 ${source.source_space_id}, ${source.source_user_id},
                 ${source.excerpt?.slice(0, 500) ?? null}, now()
          WHERE NOT EXISTS (
            SELECT 1 FROM wiki_citations
            WHERE org_id = ${ctx.org_id} AND page_id = ${id}
              AND source_type = ${source.kind} AND source_id = ${source.id}
          )
        `);
      }
      return { id, slug: first.slug, version: first.version, replayed: false, updated: false };
    });

    if (!result) return errorResult(ctx.replayOnly!);
    // A stopped agent's exact retry must not even update the search index.
    if (!ctx.replayOnly) await db.execute(sql`
      UPDATE wiki_pages SET search_vector =
        setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
        setweight(to_tsvector('english', COALESCE(summary, '')), 'B') ||
        setweight(to_tsvector('english', COALESCE(content, '')), 'C')
      WHERE id = ${result.id}
    `);

    // Phase 12 review fix — plan §4.2 I3: invalidate platform_context cache
    // on any memory_write so the next turn sees the new wiki page.
    invalidatePlatformContextCacheFor(ctx.employee_id);

    return textResult({
      page_id: result.id,
      slug: String(result.slug),
      version: Number(result.version),
      content_digest: digest,
      replayed: result.replayed,
      updated: result.updated,
    });
  } catch (err) {
    const databaseCode = (err as { code?: string; cause?: { code?: string } })?.code
      ?? (err as { cause?: { code?: string } })?.cause?.code;
    if (databaseCode === '23505') {
      const replayRows = await db.execute(sql`
        SELECT wiki_pages.id, wiki_pages.slug, wiki_pages.version, s.content_digest
        FROM wiki_memory_syncs s
        JOIN wiki_pages ON wiki_pages.id = s.page_id AND wiki_pages.org_id = s.org_id
        WHERE NOT wiki_pages.is_deleted AND ${noteVisible ?? sql`true`} AND s.org_id = ${ctx.org_id}
          AND s.agent_employee_id = ${ctx.employee_id}
          AND s.idempotency_key = ${idempotencyKey}
        LIMIT 1
      `);
      const replay = queryRows(replayRows)[0];
      if (replay?.content_digest === digest) {
        invalidatePlatformContextCacheFor(ctx.employee_id);
        return textResult({
          page_id: replay.id,
          slug: replay.slug,
          version: Number(replay.version),
          content_digest: digest,
          replayed: true,
          updated: false,
        });
      }
      return errorResult('This note could not be saved. Try again with a new key.');
    }
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`memory_write failed: ${msg}`);
  }
}

// ─── memory_list ──────────────────────────────────────────────────────────

export type MemoryListArgs = {
  caller_employee_slug: string;
  type?: string;
  limit?: number;
  /** Not in the tool's schema; honoured when a runtime sends it. */
  space_id?: string;
};

export async function memoryList(
  args: MemoryListArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const limit = Math.min(Math.max(1, args.limit ?? 25), 100);

  try {
    const [employee] = await db
      .select({ user_id: agentEmployees.user_id })
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id)))
      .limit(1);
    if (!employee?.user_id) {
      return errorResult('memory_list: employee shadow user not found');
    }
    // Inside a room (the delivery's, else one named; naming another room
    // than the delivery's is refused), the list holds company and room pages
    // to what everyone who can read that room can see.
    const room = await resolveMemoryReadRoom('memory_list', args.space_id, ctx);
    if ('error' in room) return room.error;
    const audience = await audienceForRead(ctx, room.spaceId, employee.user_id);
    const conditions = [
      eq(wikiPages.org_id, ctx.org_id),
      eq(wikiPages.is_deleted, false),
      employeeMcpWikiVisibilityCondition(ctx.employee_id, employee.user_id, ctx.org_id),
      wikiScopeCondition('all', ctx.employee_id),
      orgPageEveryReaderSeesCondition(audience),
      roomPageEveryReaderSeesCondition(audience),
    ];
    if (args.type && VALID_TYPES.has(args.type)) {
      conditions.push(eq(wikiPages.type, args.type as 'fact'));
    }

    const rows = await db
      .select({
        slug: wikiPages.slug,
        title: wikiPages.title,
        summary: wikiPages.summary,
        type: wikiPages.type,
        confidence: wikiWeightSql,
        tags: wikiPages.tags,
        updated_at: wikiPages.updated_at,
      })
      .from(wikiPages)
      .where(and(...conditions))
      .orderBy(desc(wikiPages.updated_at))
      .limit(limit);

    return textResult(
      rows.map((r) => ({
        slug: r.slug,
        title: r.title,
        summary: r.summary,
        type: r.type,
        confidence: r.confidence,
        ...decisionState(r),
        updated_at: r.updated_at,
      })),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`memory_list failed: ${msg}`);
  }
}
