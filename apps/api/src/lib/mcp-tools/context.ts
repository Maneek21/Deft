import { NATIVE_MENTION_AGENT_GUIDANCE } from '../native-mention-agent-contract.js';
import { nativeMentionsEnabled } from '../native-mentions.js';
/**
 * platform_context MCP tool — "NC1" in the Deft Agentic Vision plan.
 *
 * This is the tool the AGENTS.md system prompt instructs every employee to
 * call as their first tool call on every turn. It returns the dynamic JSON
 * blob the employee needs to reason: today's date, org + employee identity,
 * teammates, active projects, relevant wiki snippets scoped to the employee,
 * and the trigger descriptor.
 *
 * The blob is assembled here rather than being baked into a dynamic system
 * prompt (NC1 fix): the system prompt is owned by the agent runtime and
 * stays immutable, while per-turn context flows through this tool.
 *
 * Cache: 60-second LRU keyed by (employee_id + project scope + query hash) so a busy agent
 * calling `platform_context` repeatedly inside a single session doesn't
 * thrash the DB. Cache is cleared on context-changing writes, including
 * memory updates and employee project-scope updates.
 */
import { createHash } from 'node:crypto';
import { sql, and, eq, or, desc, inArray } from 'drizzle-orm';
import { db } from '../db.js';
import {
  orgs,
  orgMembers,
  users,
  wikiPages,
  messages,
  projects,
} from '@deft/db/schema';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';
import {
  orgPageEveryReaderSeesCondition,
  retrieveContext,
  startContextEmbedding,
  roomPageEveryReaderSeesCondition,
  type ContextResult,
} from '../retrieve-context.js';
import { personVisibleToAudienceSql, projectVisibleToAudienceSql, type DeftyAudience } from '../defty-audience.js';
import { listTeamSummaries, teamAccessForEmployee } from './team-context.js';
import { employeeCanAccessSpace } from './employee-space-access.js';
import { audienceForRead, resolveChannelEventSpaceId } from './cited-message.js';
import { PERSONAL_TOOL_REFUSAL, withoutRefusedTools } from './personal-access.js';
import { ROOM_GUEST_REFUSAL } from './room-reads.js';
import { readEmployeeModuleDiscovery } from '../module-discovery.js';
import { loadEmployeeProjectAccess } from './employee-project-access.js';
import { peopleViewer, personVisibleSql, withoutHiddenEmails } from '../people-visibility.js';
import { visibleProjectSql } from '../project-visibility.js';
import { calendarDayInZone, isValidTimezone } from '../task-dates.js';
import { guardedOriginMessageIdSql, guardedSpaceIdSql, loadReadableSpaceIdSet } from '../wiki-provenance.js';
import { decisionState, wikiWeightSql } from '../wiki-low-confidence.js';
import {
  employeeMcpWikiVisibilityCondition,
  employeeOwnMemoryCondition,
  employeeOwnMemoryIlikeCondition,
} from './employee-wiki-visibility.js';

type TriggerDescriptor = {
  kind: string;
  space_id?: string | null;
  triggering_message_id?: string | null;
  [k: string]: unknown;
};

type PlatformContextArgs = {
  caller_employee_slug: string;
  trigger?: TriggerDescriptor;
};

type WikiSnippet = {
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

type ContextPacket = {
  id: string;
  scope: 'org' | 'space' | 'employee';
  label: string;
  description: string;
  space_id?: string | null;
  employee_id?: string | null;
  retrieval_hint: {
    tool: 'memory_recall';
    args_template: Record<string, unknown>;
  };
  item_count: number;
  items: WikiSnippet[];
};

function snippetFromContextResult(result: ContextResult): WikiSnippet {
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

function isEmployeeSnippet(snippet: WikiSnippet, employeeId: string): boolean {
  return (
    snippet.tier === 'employee' ||
    (snippet.agent_employee_id === employeeId && snippet.scope !== 'org')
  );
}

function isChannelSnippet(snippet: WikiSnippet, spaceId: string | null | undefined): boolean {
  if (!spaceId) return false;
  return (
    snippet.space_id === spaceId ||
    snippet.origin_space_id === spaceId ||
    snippet.matched_space_id === spaceId ||
    (snippet.scope === 'space' && snippet.space_id === spaceId)
  );
}

/**
 * Preserve platform_context's candidate boundary when passing the employee's
 * shadow `user_id` to `retrieveContext`: never widen into user-scoped pages
 * owned by the shadow user with `agent_employee_id IS NULL` when no space
 * trigger matched them.
 */
function matchesPlatformContextCandidateBoundary(
  snippet: WikiSnippet,
  employeeId: string,
  triggerSpaceId: string | null | undefined,
): boolean {
  if (snippet.scope === 'org') return true;
  if (isEmployeeSnippet(snippet, employeeId)) return true;
  if (triggerSpaceId && isChannelSnippet(snippet, triggerSpaceId)) return true;
  return false;
}

function buildContextPackets(
  snippets: WikiSnippet[],
  spaceId: string | null,
  ctx: ToolContext,
): ContextPacket[] {
  const channelItems = spaceId
    ? snippets.filter((snippet) => isChannelSnippet(snippet, spaceId))
    : [];
  const employeeItems = snippets.filter((snippet) => isEmployeeSnippet(snippet, ctx.employee_id));
  const companyItems = snippets.filter((snippet) => {
    if (isEmployeeSnippet(snippet, ctx.employee_id)) return false;
    if (isChannelSnippet(snippet, spaceId)) return false;
    return snippet.scope === 'org' || snippet.tier === 'org' || !snippet.scope;
  });

  const packets: ContextPacket[] = [
    {
      id: 'employee_memory',
      scope: 'employee',
      label: 'Employee memory',
      description: 'Memory owned by or scoped to the calling employee.',
      employee_id: ctx.employee_id,
      retrieval_hint: {
        tool: 'memory_recall',
        args_template: {
          caller_employee_slug: ctx.employee_slug,
          query: '<query>',
          scope: 'own',
        },
      },
      item_count: employeeItems.length,
      items: employeeItems,
    },
    {
      id: 'company_memory',
      scope: 'org',
      label: 'Company memory',
      description: 'Org-wide knowledge that is useful across channels and teams.',
      retrieval_hint: {
        tool: 'memory_recall',
        args_template: {
          caller_employee_slug: ctx.employee_slug,
          query: '<query>',
          scope: 'org',
          // Keeps the room's audience on the company pages a follow-up recall returns.
          ...(spaceId ? { space_id: spaceId } : {}),
        },
      },
      item_count: companyItems.length,
      items: companyItems,
    },
  ];

  if (spaceId) {
    packets.unshift({
      id: `space:${spaceId}:memory`,
      scope: 'space',
      label: 'Channel memory',
      description:
        'Knowledge created in, scoped to, or cited from the current channel. Use this before broad company memory when answering channel-specific questions.',
      space_id: spaceId,
      retrieval_hint: {
        tool: 'memory_recall',
        args_template: {
          caller_employee_slug: ctx.employee_slug,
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

  return packets;
}

function mergeWikiSnippets(existing: WikiSnippet[], additions: WikiSnippet[]): WikiSnippet[] {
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

function wikiPageMatchesSpaceExpr(orgId: string, spaceId: string) {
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

function wikiMatchedSpaceIdExpr(orgId: string, spaceId: string | null | undefined) {
  if (!spaceId) return sql<string | null>`NULL`;
  return sql<string | null>`CASE WHEN ${wikiPageMatchesSpaceExpr(orgId, spaceId)} THEN ${spaceId} ELSE NULL END`;
}

// ─── 60s LRU cache ────────────────────────────────────────────────────────

type CacheEntry = { value: ToolResult; expiresAt: number };
const CACHE: Map<string, CacheEntry> = new Map();
const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 200;

function hashArgs(obj: unknown): string {
  const s = JSON.stringify(obj ?? {});
  return createHash('sha256').update(s).digest('hex');
}

function cacheKey(
  employeeId: string,
  projectScope: { unrestricted: boolean; projectIds: string[] },
  projectLifecycleFingerprint: string,
  trigger: TriggerDescriptor | undefined,
  roomSpaceId: string | undefined,
): string {
  const scopeIdentity = projectScope.unrestricted
    ? 'all'
    : hashArgs([...projectScope.projectIds].sort());
  // The room the answer is for is part of the key: a call bound to a room
  // never shares an entry with an unbound call or one bound elsewhere.
  return `${employeeId}:${scopeIdentity}:${projectLifecycleFingerprint}:${hashArgs(trigger)}:${hashArgs(roomSpaceId ?? null)}`;
}

async function loadProjectLifecycleFingerprint(
  orgId: string,
  projectScope: { unrestricted: boolean; projectIds: string[] },
): Promise<string> {
  const rows = await db
    .select({
      id: projects.id,
      is_archived: projects.is_archived,
      is_deleted: projects.is_deleted,
    })
    .from(projects)
    .where(and(
      eq(projects.org_id, orgId),
      projectScope.unrestricted
        ? undefined
        : inArray(projects.id, projectScope.projectIds),
    ));
  return hashArgs(rows
    .map((project) => [project.id, project.is_archived, project.is_deleted])
    .sort(([left], [right]) => String(left).localeCompare(String(right))));
}

function cacheGet(key: string): ToolResult | null {
  const hit = CACHE.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    CACHE.delete(key);
    return null;
  }
  // bump LRU position
  CACHE.delete(key);
  CACHE.set(key, hit);
  return hit.value;
}

function cacheSet(key: string, value: ToolResult) {
  if (CACHE.size >= CACHE_MAX) {
    const firstKey = CACHE.keys().next().value;
    if (firstKey) CACHE.delete(firstKey);
  }
  CACHE.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

/** Test/debug utility — not exported from the tool registry. */
export function _clearPlatformContextCache() {
  CACHE.clear();
}

/** Phase 4 hook: invalidate all cache entries for an employee after a write. */
export function invalidatePlatformContextCacheFor(employeeId: string) {
  for (const k of Array.from(CACHE.keys())) {
    if (k.startsWith(`${employeeId}:`)) CACHE.delete(k);
  }
}

/**
 * Keeps only the snippets whose page passes `roomPageHold` (a room page of
 * another room that someone in this room cannot open is dropped), checked in
 * SQL by page id whatever tier or scope the snippet reports. A snippet without
 * a page id cannot be checked, so it is dropped too. Unchanged with no hold.
 */
async function heldToRoomReaders(
  snippets: WikiSnippet[],
  orgId: string,
  roomPageHold: ReturnType<typeof roomPageEveryReaderSeesCondition>,
): Promise<WikiSnippet[]> {
  if (!roomPageHold || snippets.length === 0) return snippets;
  const ids = [...new Set(snippets.map((snippet) => snippet.source_id).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return [];
  const held = new Set((await db
    .select({ id: wikiPages.id })
    .from(wikiPages)
    .where(and(eq(wikiPages.org_id, orgId), inArray(wikiPages.id, ids), roomPageHold)))
    .map((row) => row.id));
  return snippets.filter((snippet) => typeof snippet.source_id === 'string' && held.has(snippet.source_id));
}

/** Re-verify cached wiki snippets and context packets against live employee visibility and room provenance. */
async function filterCachedWikiSnippets(
  parsed: Record<string, unknown>,
  ctx: ToolContext,
  employeeUserId: string,
  roomAudience?: DeftyAudience,
): Promise<Record<string, unknown>> {
  const rawSnippets = Array.isArray(parsed.relevant_wiki_snippets)
    ? (parsed.relevant_wiki_snippets as WikiSnippet[])
    : [];
  const rawPackets = Array.isArray(parsed.context_packets)
    ? (parsed.context_packets as ContextPacket[])
    : [];
  const slugs = [
    ...new Set([
      ...rawSnippets.map((s) => s.slug),
      ...rawPackets.flatMap((p) => (Array.isArray(p.items) ? p.items.map((i) => i.slug) : [])),
    ].filter((slug): slug is string => typeof slug === 'string' && slug.length > 0)),
  ];
  if (slugs.length === 0) return parsed;
  const visibleRows = await db
    .select({
      slug: wikiPages.slug,
      space_id: guardedSpaceIdSql(employeeUserId, wikiPages.space_id, ctx.org_id, roomAudience),
      origin_space_id: guardedSpaceIdSql(employeeUserId, wikiPages.origin_space_id, ctx.org_id, roomAudience),
      origin_message_id: guardedOriginMessageIdSql(
        employeeUserId,
        wikiPages.origin_message_id,
        wikiPages.origin_space_id,
        wikiPages.space_id,
        ctx.org_id,
        roomAudience,
      ),
    })
    .from(wikiPages)
    .where(and(
      eq(wikiPages.org_id, ctx.org_id),
      eq(wikiPages.is_deleted, false),
      inArray(wikiPages.slug, slugs),
      employeeMcpWikiVisibilityCondition(ctx.employee_id, employeeUserId, ctx.org_id),
      // Who is in the room now, not when the answer was cached.
      orgPageEveryReaderSeesCondition(roomAudience),
      roomPageEveryReaderSeesCondition(roomAudience),
    ));
  const provenanceBySlug = new Map(visibleRows.map((row) => [row.slug, row]));
  const readableMatchedSpaces = await loadReadableSpaceIdSet(
    ctx.org_id,
    employeeUserId,
    [
      ...rawSnippets.map((s) => s.matched_space_id),
      ...rawPackets.map((p) => p.space_id),
      ...rawPackets.flatMap((p) => (Array.isArray(p.items) ? p.items.map((i) => i.matched_space_id) : [])),
    ],
  );
  const reproject = <T extends {
    slug: string;
    space_id?: string | null;
    origin_space_id?: string | null;
    origin_message_id?: string | null;
    matched_space_id?: string | null;
  }>(item: T): T => {
    const live = provenanceBySlug.get(item.slug);
    return {
      ...item,
      space_id: live?.space_id ?? null,
      origin_space_id: live?.origin_space_id ?? null,
      origin_message_id: live?.origin_message_id ?? null,
      matched_space_id: item.matched_space_id && readableMatchedSpaces.has(item.matched_space_id)
        ? item.matched_space_id
        : null,
    };
  };
  return {
    ...parsed,
    relevant_wiki_snippets: rawSnippets
      .filter((s) => provenanceBySlug.has(s.slug))
      .map((s) => reproject(s)),
    context_packets: rawPackets
      .filter((packet) => !packet.space_id || readableMatchedSpaces.has(packet.space_id))
      .map((packet) => {
        const items = Array.isArray(packet.items)
          ? packet.items
              .filter((item) => provenanceBySlug.has(item.slug))
              .map((item) => reproject(item))
          : [];
        return { ...packet, item_count: items.length, items };
      }),
  };
}

/** Keep security-sensitive discovery fields live when the base context is cached. */
export async function mergeFreshEmployeeDiscovery(
  cachedPayload: Record<string, unknown>,
  ctx: ToolContext,
  load = readEmployeeModuleDiscovery,
): Promise<Record<string, unknown>> {
  return { ...cachedPayload, ...await load(ctx) };
}

/** The workspace's name, its time zone and today's date there, read on every call: an owner can change the name and the time zone at any time. */
async function workspaceNow(orgId: string, now = new Date()) {
  const [org] = await db
    .select({ id: orgs.id, name: orgs.name, timezone: orgs.timezone })
    .from(orgs)
    .where(eq(orgs.id, orgId))
    .limit(1);
  if (!org) return null;
  // events_query reads a time without an offset in this zone too.
  const timeZone = isValidTimezone(org.timezone) ? org.timezone : 'UTC';
  return { date: calendarDayInZone(timeZone, 0, now), time_zone: timeZone, org: { id: org.id, name: org.name } };
}

// ─── Main handler ─────────────────────────────────────────────────────────

export async function platformContext(
  args: PlatformContextArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const trigger = args.trigger;
  // A room the call names must be a real id: an empty or blank one is refused
  // rather than read as "no room", so it can never stand in for the delivery's.
  if (trigger?.space_id != null && (typeof trigger.space_id !== 'string' || trigger.space_id.trim() === '')) {
    return errorResult('The requested space is invalid.');
  }
  const triggerSpaceId = typeof trigger?.space_id === 'string' ? trigger.space_id.trim() : undefined;
  if (ctx.room && ((triggerSpaceId && triggerSpaceId !== ctx.room.request?.space_id)
    || (trigger?.triggering_message_id && trigger.triggering_message_id !== ctx.room.request?.message_id))) {
    return errorResult('This is not the request you are answering.');
  }
  let triggerMessageContent = '';
  let triggerMessageSpaceId: string | null = null;
  let channelEventSpaceId: string | null = null;

  try {
    if (
      triggerSpaceId &&
      !(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, triggerSpaceId))
    ) {
      return errorResult('You do not have access to the requested space.');
    }

    if (trigger?.triggering_message_id) {
      const [message] = await db
        .select({ content: messages.content, space_id: messages.space_id })
        .from(messages)
        .where(
          and(
            eq(messages.id, trigger.triggering_message_id),
            eq(messages.org_id, ctx.org_id),
            eq(messages.is_deleted, false),
          ),
        )
        .limit(1);

      if (!message) {
        return errorResult('The triggering message was not found.');
      }
      if (triggerSpaceId && triggerSpaceId !== message.space_id) {
        return errorResult('The triggering message does not belong to the requested space.');
      }
      if (!(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, message.space_id))) {
        return errorResult('You do not have access to the triggering message.');
      }

      triggerMessageContent = message.content;
      triggerMessageSpaceId = message.space_id;
    }

    // The room of the delivery being handled binds the answer to its
    // readers, whatever room the call names or leaves out.
    channelEventSpaceId = ctx.room ? ctx.room.request?.space_id ?? null : await resolveChannelEventSpaceId(ctx);
    if (
      channelEventSpaceId
      && ((triggerSpaceId && triggerSpaceId !== channelEventSpaceId)
        || (triggerMessageSpaceId && triggerMessageSpaceId !== channelEventSpaceId))
    ) {
      return errorResult('The requested space is not the room of the delivery being handled.');
    }
    if (
      channelEventSpaceId
      && !triggerSpaceId
      && !triggerMessageSpaceId
      && !(await employeeCanAccessSpace(ctx.employee_id, ctx.org_id, channelEventSpaceId))
    ) {
      return errorResult('You do not have access to the requested space.');
    }
  } catch {
    return errorResult('Unable to validate the requested workspace context.');
  }
  // The room the context is for: the delivery's first (verified on the
  // server; any other room named was refused above), else the one named,
  // else the triggering message's.
  const effectiveSpaceId = channelEventSpaceId ?? triggerSpaceId ?? triggerMessageSpaceId ?? undefined;

  const projectAccess = await loadEmployeeProjectAccess(ctx).catch(() => null);
  if (!projectAccess?.resolved) {
    return errorResult('Unable to resolve the employee project access boundary.');
  }
  const projectLifecycleFingerprint = await loadProjectLifecycleFingerprint(
    ctx.org_id,
    projectAccess,
  ).catch(() => 'unavailable');

  // Scope is part of the key, not just an invalidation side effect. This
  // prevents an old-scope request that finishes after invalidation from
  // repopulating the cache entry used by a newly narrowed employee.
  // The agent's own workspace role decides which people it sees, so it is
  // read before the cache: the view is part of the key, and a guest-role
  // agent (whose shared spaces can change at any time) is never served from
  // or stored in the cache (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, projectAccess.userId);
  // Everyone who can read the room the context is for. A company page is
  // shown only when every one of them can see it: with a guest in the room,
  // only company pages that came out of the guest's own rooms.
  let roomAudience: DeftyAudience | undefined;
  try {
    roomAudience = await audienceForRead(ctx, effectiveSpaceId, projectAccess.userId);
  } catch {
    return errorResult('Unable to validate the requested workspace context.');
  }
  // While the agent works on a request, people, projects, teams and apps are
  // held to its readers too (room-reads.ts).
  const readers = ctx.room?.audience;
  const guestReads = ctx.room?.lookups === 'none';
  const companyPageHold = orgPageEveryReaderSeesCondition(roomAudience);
  // Room pages, the employee's own included, are held the same way: a page
  // of another room is shown only when everyone in this room can open it.
  const roomPageHold = roomPageEveryReaderSeesCondition(roomAudience);
  const key = `${cacheKey(
    ctx.employee_id,
    projectAccess,
    projectLifecycleFingerprint,
    trigger,
    effectiveSpaceId,
  )}:${viewer.guest ? 'guest' : 'member'}`;
  // Nor is anything asked while the agent works on a request: who reads that
  // answer can change between two calls.
  const cacheable = !viewer.guest && !ctx.room;
  const cached = cacheable ? cacheGet(key) : undefined;
  if (cached) {
    // Re-emit with the cache flag set so callers (and our tests) can tell.
    // The first content block is a JSON string — we re-parse, tag, re-stringify,
    // and re-verify wiki snippet visibility live so revoked pages never linger.
    try {
      const parsed = JSON.parse(cached.content[0]!.text) as Record<string, unknown>;
      parsed._cache_hit = true;
      const filtered = await filterCachedWikiSnippets(parsed, ctx, projectAccess.userId, roomAudience);
      const current = await workspaceNow(ctx.org_id);
      if (!current) return errorResult(`Org ${ctx.org_id} not found`);
      return textResult(await mergeFreshEmployeeDiscovery({ ...filtered, ...current }, ctx));
    } catch {
      return errorResult('Unable to read cached workspace context. Retry platform_context.');
    }
  }

  try {
    // ─── org + employee + teammates ──────────────────────────────
    const now = new Date();
    const current = await workspaceNow(ctx.org_id, now);
    if (!current) {
      return errorResult(`Org ${ctx.org_id} not found`);
    }

    // An agent an owner made a guest sees only the people who share a space
    // with it, without their email addresses (lib/people-visibility.ts).
    const teammates = withoutHiddenEmails(viewer, await db
      .select({
        id: users.id,
        name: users.name,
        email: guestReads ? sql<string | null>`null` : users.email,
        role: orgMembers.role,
        is_agent: users.is_agent,
      })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.user_id, users.id))
      .where(
        and(
          eq(orgMembers.org_id, ctx.org_id),
          eq(orgMembers.is_active, true),
          personVisibleSql(viewer, users.id),
          personVisibleToAudienceSql(readers, users.id),
        ),
      )
      .limit(100), (row) => row.id);

    // ─── active projects (optional, fail soft) ───────────────────
    let activeProjects: Array<{ id: string; name: string; prefix: string }> = [];
    try {
      activeProjects = await db
        .select({ id: projects.id, name: projects.name, prefix: projects.prefix })
        .from(projects)
        .where(and(
          eq(projects.org_id, ctx.org_id),
          eq(projects.is_archived, false),
          eq(projects.is_deleted, false),
          projectAccess.unrestricted
            ? undefined
            : inArray(projects.id, projectAccess.projectIds),
          // A guest-role agent sees only connected projects (lib/project-visibility.ts).
          visibleProjectSql(projectAccess.userId),
          projectVisibleToAudienceSql(readers),
        ))
        .orderBy(desc(projects.updated_at))
        .limit(25);
    } catch {
      activeProjects = [];
    }

    // ─── wiki snippet query source ───────────────────────────────
    let queryText = triggerMessageContent;
    if (trigger?.triggering_message_id) {
      try {
        const [msg] = await db
          .select({ content: messages.content })
          .from(messages)
          .where(
            and(
              eq(messages.id, trigger.triggering_message_id),
              eq(messages.org_id, ctx.org_id),
              eq(messages.is_deleted, false),
            ),
          )
          .limit(1);
        if (msg?.content) queryText = msg.content;
      } catch {
        // swallow — fall back to top pages
      }
    }

    // ─── relevant wiki snippets ──────────────────────────────────
    // When there is a triggering message, delegate to the retrieveContext
    // gateway (FTS + hybrid ranking, two-tier employee/org scoping).
    // When there is no query text, fall back to top-confidence pages
    // (the gateway requires a non-empty query string, so we keep the
    // direct DB read for the no-query case).
    let wikiSnippets: WikiSnippet[] = [];
    try {
      if (queryText.trim().length > 0) {
        // Both searches below use the same query: its embedding is asked for once.
        const embedding = startContextEmbedding({ query: queryText, org_id: ctx.org_id, types: ['wiki'] });
        const results = await retrieveContext({
          query: queryText,
          org_id: ctx.org_id,
          user_id: projectAccess.userId,
          agent_employee_id: ctx.employee_id,
          space_id: effectiveSpaceId,
          include_org: true,
          org_readers: roomAudience,
          types: ['wiki'],
          limit: 5,
          embedding,
        });
        wikiSnippets = results
          .map(snippetFromContextResult)
          .filter((snippet) =>
            matchesPlatformContextCandidateBoundary(snippet, ctx.employee_id, effectiveSpaceId),
          );
        // Also merge the employee's own memory_write rows (user_id IS NULL),
        // which retrieveContext intentionally omits when user_id is supplied.
        // Mirror retrieveContext's FTS + literal ILIKE fallback inside the employee boundary.
        const cleanedQuery = queryText.replace(/\s+/g, ' ').trim();
        if (cleanedQuery.length >= 2) {
          const ownMemorySelect = {
            id: wikiPages.id,
            slug: wikiPages.slug,
            title: wikiPages.title,
            summary: wikiPages.summary,
            type: wikiPages.type,
            confidence: wikiPages.confidence,
            scope: wikiPages.scope,
            space_id: guardedSpaceIdSql(projectAccess.userId, wikiPages.space_id, ctx.org_id, roomAudience),
            origin_space_id: guardedSpaceIdSql(projectAccess.userId, wikiPages.origin_space_id, ctx.org_id, roomAudience),
            origin_message_id: guardedOriginMessageIdSql(
              projectAccess.userId,
              wikiPages.origin_message_id,
              wikiPages.origin_space_id,
              wikiPages.space_id,
              ctx.org_id,
              roomAudience,
            ),
            created_via: wikiPages.created_via,
            matched_space_id: wikiMatchedSpaceIdExpr(ctx.org_id, effectiveSpaceId),
            agent_employee_id: wikiPages.agent_employee_id,
          };
          let ownMemoryRows = await db
            .select(ownMemorySelect)
            .from(wikiPages)
            .where(and(
              eq(wikiPages.org_id, ctx.org_id),
              eq(wikiPages.is_deleted, false),
              sql`${wikiPages.type} != 'decision'`,
              employeeOwnMemoryCondition(ctx.employee_id),
              roomPageHold,
              sql`search_vector @@ plainto_tsquery('english', ${cleanedQuery})`,
            ))
            .orderBy(desc(wikiPages.confidence), desc(wikiPages.updated_at))
            .limit(2);
          if (ownMemoryRows.length < 2) {
            const ilikeCond = employeeOwnMemoryIlikeCondition(cleanedQuery);
            if (ilikeCond) {
              const fallbackRows = await db
                .select(ownMemorySelect)
                .from(wikiPages)
                .where(and(
                  eq(wikiPages.org_id, ctx.org_id),
                  eq(wikiPages.is_deleted, false),
                  sql`${wikiPages.type} != 'decision'`,
                  employeeOwnMemoryCondition(ctx.employee_id),
                  roomPageHold,
                  ilikeCond,
                ))
                .orderBy(desc(wikiPages.confidence), desc(wikiPages.updated_at))
                .limit(2);
              const seenOwn = new Set(ownMemoryRows.map((r) => r.id));
              ownMemoryRows = [
                ...ownMemoryRows,
                ...fallbackRows.filter((r) => !seenOwn.has(r.id)),
              ].slice(0, 2);
            }
          }
          wikiSnippets = mergeWikiSnippets(
            wikiSnippets,
            ownMemoryRows.map((r) => ({
              source_id: r.id,
              slug: r.slug,
              title: r.title,
              summary: r.summary,
              type: r.type as string,
              confidence: r.confidence,
              scope: r.scope,
              tier: 'employee',
              space_id: r.space_id,
              origin_space_id: r.origin_space_id,
              origin_message_id: r.origin_message_id,
              created_via: r.created_via,
              matched_space_id: r.matched_space_id,
              agent_employee_id: r.agent_employee_id,
            })),
          );
        }
        if (effectiveSpaceId) {
          const employeeResults = await retrieveContext({
            query: queryText,
            org_id: ctx.org_id,
            user_id: projectAccess.userId,
            agent_employee_id: ctx.employee_id,
            org_readers: roomAudience,
            types: ['wiki'],
            limit: 2,
            embedding,
          });
          wikiSnippets = mergeWikiSnippets(
            wikiSnippets,
            employeeResults
              .map(snippetFromContextResult)
              .filter((snippet) => isEmployeeSnippet(snippet, ctx.employee_id)),
          );
        }
        wikiSnippets = await heldToRoomReaders(wikiSnippets, ctx.org_id, roomPageHold);
      } else {
        const noQueryOrderBy = effectiveSpaceId
          ? [
              desc(sql<number>`CASE WHEN ${wikiPageMatchesSpaceExpr(ctx.org_id, effectiveSpaceId)} THEN 1 ELSE 0 END`),
              desc(wikiWeightSql),
              desc(wikiPages.updated_at),
            ]
          : [desc(wikiWeightSql), desc(wikiPages.updated_at)];
        const rows = await db
          .select({
            slug: wikiPages.slug,
            title: wikiPages.title,
            summary: wikiPages.summary,
            type: wikiPages.type,
            confidence: wikiWeightSql,
            tags: wikiPages.tags,
            scope: wikiPages.scope,
            space_id: guardedSpaceIdSql(projectAccess.userId, wikiPages.space_id, ctx.org_id, roomAudience),
            origin_space_id: guardedSpaceIdSql(projectAccess.userId, wikiPages.origin_space_id, ctx.org_id, roomAudience),
            origin_message_id: guardedOriginMessageIdSql(
              projectAccess.userId,
              wikiPages.origin_message_id,
              wikiPages.origin_space_id,
              wikiPages.space_id,
              ctx.org_id,
              roomAudience,
            ),
            created_via: wikiPages.created_via,
            matched_space_id: wikiMatchedSpaceIdExpr(ctx.org_id, effectiveSpaceId),
            agent_employee_id: wikiPages.agent_employee_id,
          })
          .from(wikiPages)
          .where(
            and(
              eq(wikiPages.org_id, ctx.org_id),
              eq(wikiPages.is_deleted, false),
              employeeMcpWikiVisibilityCondition(ctx.employee_id, projectAccess.userId, ctx.org_id),
              companyPageHold,
              roomPageHold,
              or(
                eq(wikiPages.scope, 'org'),
                effectiveSpaceId
                  ? or(
                      and(
                        eq(wikiPages.scope, 'space'),
                        eq(wikiPages.space_id, effectiveSpaceId),
                      ),
                      eq(wikiPages.origin_space_id, effectiveSpaceId),
                    )
                  : undefined,
                and(
                  eq(wikiPages.agent_employee_id, ctx.employee_id),
                  sql`${wikiPages.scope} != 'org'`,
                ),
              ),
            ),
          )
          .orderBy(...noQueryOrderBy)
          .limit(5);
        wikiSnippets = rows.map((r) => ({
          slug: r.slug,
          title: r.title,
          summary: r.summary,
          type: r.type as string,
          confidence: r.confidence,
          ...decisionState(r),
          scope: r.scope,
          tier: r.scope === 'org' ? 'org' : r.agent_employee_id === ctx.employee_id ? 'employee' : null,
          space_id: r.space_id,
          origin_space_id: r.origin_space_id,
          origin_message_id: r.origin_message_id,
          created_via: r.created_via,
          matched_space_id: r.matched_space_id,
          agent_employee_id: r.agent_employee_id,
        }));
      }
    } catch {
      wikiSnippets = [];
    }

    // ─── assemble JSON payload ───────────────────────────────────
    let teamSummaries: Array<Record<string, unknown>> = [];
    // Team discovery follows team_list, including when a guest can read the answer.
    if (!guestReads) {
      try {
        const access = await teamAccessForEmployee(ctx, projectAccess);
        teamSummaries = (await listTeamSummaries(access, { limit: 20 })).map((team) => ({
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
          // A personal agent can't use team_context.
          ...(ctx.room?.personal ? {} : { retrieval_hint: {
            tool: 'team_context',
            args_template: {
              caller_employee_slug: ctx.employee_slug,
              team_id: team.id,
            },
          } }),
        }));
      } catch {
        teamSummaries = [];
      }
    }

    // A guest reads no app, not even its name (module-access-policy.ts), and a personal agent has none.
    const moduleDiscovery = guestReads || ctx.room?.personal
      ? { installed_modules: [], installed_apps: [], module_discovery: { status: 'unavailable' as const, message: ctx.room?.personal ? PERSONAL_TOOL_REFUSAL : ROOM_GUEST_REFUSAL } }
      : await readEmployeeModuleDiscovery(ctx);

    const payload = {
      generated_at: now.toISOString(),
      ...current,
      employee: {
        id: ctx.employee_id,
        slug: ctx.employee_slug,
        trust_level: ctx.trust_level,
      },
      teammates: teammates.map((t) => ({
        id: t.id,
        name: t.name,
        email: t.email,
        role: t.role,
        is_agent: t.is_agent,
      })),
      active_projects: activeProjects,
      teams: teamSummaries,
      ...moduleDiscovery,
      relevant_wiki_snippets: wikiSnippets,
      context_packets: buildContextPackets(wikiSnippets, effectiveSpaceId ?? null, ctx),
      trigger_context: trigger ?? null,
      native_mentions: { enabled: nativeMentionsEnabled(), usage: ctx.room?.personal ? withoutRefusedTools(NATIVE_MENTION_AGENT_GUIDANCE) : NATIVE_MENTION_AGENT_GUIDANCE },
      _cache_hit: false,
    };

    const result = textResult(payload);
    if (cacheable) cacheSet(key, result);
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`platform_context failed: ${msg}`);
  }
}
