import { rejectKey, suppliedKey } from '../unkeyed-policy.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { z } from 'zod';
import { NativeMentionSourceSchema, nativeMentionToken } from '@deft/shared';
import { searchNativeMentions, publishNativeMentions } from '../../../native-mentions.js';
import { orgMembers, orgs, users } from '@deft/db/schema';
import { getActiveOrgMembership } from '../../../org-membership.js';
import { taskAliasColumns, visibleTaskSql } from '../../../task-visibility.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { getTeamContext, getTeamProfile, listTeamSummaries } from '../../team-context.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { peopleViewer, personVisibleSql, withoutHiddenEmails } from '../../../people-visibility.js';
import {
  type HumanToolContext,
  hasScope,
  requireScope,
  requireAnyScope,
  resolveVisibleSpace,
  rankResolverCandidates,
  buildResolverResponse,
  type HumanToolDescriptor,
} from '../shared.js';
import { activeHumanMemberSql, currentRoomNameSql, liveRoomPersonSql, roomRoster, rosterNameSql, humanResolveProject } from './tasks.js';
import { personalMentionGuidance, personalMentionQuery, read } from '../schema-helpers.js';

// Resolve the current role, workspace and caller together before any trigger lookups.
export async function activeWorkspace(ctx: HumanToolContext) {
  const [workspace] = await db.select({
    org: {id: orgs.id, name: orgs.name},
    user: {id: users.id, name: users.name, email: users.email},
    role: orgMembers.role,
  }).from(orgs)
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, orgs.id), eq(orgMembers.user_id, ctx.user_id), eq(orgMembers.is_active, true)))
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(eq(orgs.id, ctx.org_id)).limit(1);
  return workspace;
}

export async function humanSpaceList(args: { query?: string; type?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  const query = (args.query ?? '').trim().toLowerCase();
  const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
  // Channel names don't depend on the roster. Only the first page of matching
  // channels can survive the final sort alongside the live DM labels.
  const pattern = `%${query}%`;
  const rows = await db.execute(sql`
    WITH visible AS NOT MATERIALIZED (
      SELECT s.id, s.name, s.type, s.description, s.is_default, s.created_at, s.updated_at
      FROM spaces s
      WHERE s.org_id = ${ctx.org_id} AND NOT s.is_archived
        AND ${activeHumanMemberSql(ctx)} AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
        AND (${args.type ? sql`s.type = ${args.type}` : sql`true`})
    ), channels AS (
      SELECT * FROM visible
      WHERE type NOT IN ('dm', 'group_dm')
        AND (${query ? sql`lower(name) LIKE ${pattern} OR lower(coalesce(description, '')) LIKE ${pattern}` : sql`true`})
      ORDER BY is_default DESC, name ASC
      LIMIT ${limit}
    )
    SELECT s.id, roster.name, s.type, s.description, s.is_default, s.created_at, s.updated_at, roster.member_count
    FROM (
      SELECT * FROM channels
      UNION ALL
      SELECT * FROM visible WHERE type IN ('dm', 'group_dm')
    ) s
    CROSS JOIN LATERAL (
      SELECT ${rosterNameSql(ctx)} AS name, count(*)::int AS member_count
      ${roomRoster(ctx)} WHERE sm.space_id = s.id
    ) roster
    WHERE ${query ? sql`s.type NOT IN ('dm', 'group_dm') OR lower(roster.name) LIKE ${pattern} OR lower(coalesce(s.description, '')) LIKE ${pattern}` : sql`true`}
    ORDER BY s.is_default DESC, roster.name ASC
    LIMIT ${limit}
  `);
  return textResult((rows as any).rows ?? []);
}

export async function humanResolveSpace(args: { query?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  const query = args.query?.trim().replace(/^#/, '');
  if (!query) return errorResult('resolve_space requires query');
  return textResult(await rankedSpaces(ctx, query, args.limit));
}

async function rankedSpaces(ctx: HumanToolContext, query: string, limit?: number) {
  const rows = await db.execute(sql`
    SELECT s.id, ${currentRoomNameSql(ctx)} AS name, s.type, s.description, s.is_default, s.updated_at
    FROM spaces s
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE s.org_id = ${ctx.org_id}
      AND s.is_archived = false
      AND ${activeHumanMemberSql(ctx)} AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
    ORDER BY s.is_default DESC, name ASC
    LIMIT 200
  `);
  const spacesRows = rows.rows as Array<{id: string; name: string; type: string; description: string | null}>;
  const ranked = rankResolverCandidates(query, spacesRows, (row) => [
    { value: row.name, reason: 'name' },
    { value: row.description, reason: 'description', weight: 0.68 },
  ]);
  return buildResolverResponse(query, ranked, { limit, resolvedThreshold: 0.76 });
}

// The shared name resolver ranks stored DM names, including in ambiguous errors.
// Use the same projected candidates as resolve_space before choosing a write target.
export async function resolveHumanSpace(ctx: HumanToolContext, args: {space_id?: unknown; space_name?: unknown}) {
  if (args.space_id === undefined && args.space_name === undefined) return {space: null, error: undefined};
  const missing = () => ({space: null, error: errorResult('space not found or not visible to user')});
  // Clients may send an empty ID alongside a name. A real ID is authoritative.
  if (args.space_id != null && typeof args.space_id !== 'string') return missing();
  if (typeof args.space_id === 'string' && args.space_id.trim()) {
    // A member can read an archived room but the shared active-room lookup
    // returns no row. Only an omitted filter may select all readable rooms.
    const result = await resolveVisibleSpace(ctx, args);
    return result.space || result.error ? result : missing();
  }
  const query = typeof args.space_name === 'string' ? args.space_name.trim().replace(/^#/, '').trim() : '';
  if (!query) return missing();
  const response = await rankedSpaces(ctx, query, 5);
  if (response.selected) return {space: response.selected, error: undefined};
  const matches = response.candidates.map(row => row.name).join(', ');
  return {space: null, error: errorResult(response.status === 'not_found'
    ? `space: "${query}" not found. Use an id or call the matching resolve_* tool first.`
    : `space: ambiguous "${query}". Confirm one of: ${matches}. Use the matching resolve_* tool and retry with the selected id.`)};
}

export async function humanSpaceGet(args: { space_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  if (!args.space_id) return errorResult('space_get requires space_id');
  const rows = await db.execute(sql`
    SELECT s.id, ${currentRoomNameSql(ctx)} AS name, s.type, s.description, s.is_default, s.created_at, s.updated_at
    FROM spaces s
    WHERE s.org_id = ${ctx.org_id}
      AND s.id = ${args.space_id}
      AND ${activeHumanMemberSql(ctx)} AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
      AND s.is_archived = false
    LIMIT 1
  `);
  const space = ((rows as any).rows ?? [])[0];
  if (!space) return errorResult('space_get: space not found');
  const members = await db.execute(sql`
    SELECT u.id, u.name,
      CASE WHEN viewer.role IN ('owner','admin','member') OR viewer.user_id = u.id THEN u.email END AS email, u.is_agent
    ${roomRoster(ctx)}
    JOIN org_members viewer ON viewer.org_id = target.org_id AND viewer.user_id = ${ctx.user_id} AND viewer.is_active
    JOIN spaces room ON room.id = sm.space_id AND room.org_id = ${ctx.org_id}
    WHERE sm.space_id = ${args.space_id} AND room.is_archived = false
      AND ${readableSpaceSql(ctx.user_id, sql`room.id`, sql`room.org_id`)}
    ORDER BY u.name ASC
    LIMIT 100
  `);
  return textResult({ space, members: members.rows });
}

export async function humanMemberList(args: { query?: string; include_agents?: boolean; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const query = (args.query ?? '').trim().toLowerCase();
  // A guest lists only the people who share a space with them, matched by
  // name only, without email addresses (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const matchesQuery = !query
    ? sql`true`
    : viewer.guest
      ? sql`lower(u.name) LIKE ${`%${query}%`}`
      : sql`lower(u.name) LIKE ${`%${query}%`} OR lower(u.email) LIKE ${`%${query}%`}`;
  const rows = await db.execute(sql`
    SELECT u.id, u.name, u.email, om.role, u.is_agent, om.is_active
    FROM org_members om
    JOIN users u ON u.id = om.user_id
    WHERE om.org_id = ${ctx.org_id}
      AND om.is_active = true AND ${activeHumanMemberSql(ctx)} AND ${liveRoomPersonSql(ctx.org_id, 'u')}
      AND (${args.include_agents === false ? sql`u.is_agent = false` : sql`true`})
      AND (${matchesQuery})
      AND ${personVisibleSql(viewer, sql`u.id`)}
    ORDER BY u.is_agent ASC, u.name ASC
    LIMIT ${Math.min(Math.max(1, args.limit ?? 100), 200)}
  `);
  return textResult(withoutHiddenEmails(viewer, ((rows as any).rows ?? []) as Array<{ id: string; email: string | null }>, (row) => row.id));
}

export async function humanResolveMember(args: { query?: string; include_agents?: boolean; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const query = args.query?.trim();
  if (!query) return errorResult('resolve_member requires query');
  // A guest resolves only the people who share a space with them, and sees
  // and matches no email address (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const rows = await db.execute(sql`
    SELECT u.id, u.name, u.email, om.role, u.is_agent, om.is_active
    FROM org_members om
    JOIN users u ON u.id = om.user_id
    WHERE om.org_id = ${ctx.org_id}
      AND om.is_active = true AND ${activeHumanMemberSql(ctx)} AND ${liveRoomPersonSql(ctx.org_id, 'u')}
      AND (${args.include_agents === false ? sql`u.is_agent = false` : sql`true`})
      AND ${personVisibleSql(viewer, sql`u.id`)}
    ORDER BY u.is_agent ASC, u.name ASC
    LIMIT 200
  `);
  const members = withoutHiddenEmails(viewer, ((rows as any).rows ?? []) as Array<Record<string, unknown> & { id: string; email?: string | null }>, (row) => row.id);
  const ranked = rankResolverCandidates(query, members, (row) => [
    { value: row.name, reason: 'name' },
    { value: row.email, reason: 'email', weight: 0.96 },
  ]);
  return textResult(buildResolverResponse(query, ranked, { limit: args.limit, resolvedThreshold: 0.76 }));
}

async function parseResolverToolResult(result: ToolResult): Promise<Record<string, unknown>> {
  if (result.isError) {
    return {
      status: 'error',
      needs_confirmation: true,
      error: result.content.map((item) => item.text).join('\n'),
    };
  }
  try {
    return JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
  } catch {
    return {
      status: 'error',
      needs_confirmation: true,
      error: result.content[0]?.text ?? 'resolver returned invalid JSON',
    };
  }
}

function normalizeResolverBatch(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, 10);
}

export async function humanResolveTargets(
  args: { spaces?: string[]; members?: string[]; projects?: string[]; include_agents?: boolean; limit?: number },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const spacesToResolve = normalizeResolverBatch(args.spaces);
  const membersToResolve = normalizeResolverBatch(args.members);
  const projectsToResolve = normalizeResolverBatch(args.projects);
  if (spacesToResolve.length === 0 && membersToResolve.length === 0 && projectsToResolve.length === 0) {
    return errorResult('resolve_targets requires at least one spaces, members, or projects query');
  }

  const resolved: Record<string, unknown> = {
    spaces: {},
    members: {},
    projects: {},
  };

  for (const query of spacesToResolve) {
    (resolved.spaces as Record<string, unknown>)[query] = await parseResolverToolResult(
      await humanResolveSpace({ query, limit: args.limit }, ctx),
    );
  }
  for (const query of membersToResolve) {
    (resolved.members as Record<string, unknown>)[query] = await parseResolverToolResult(
      await humanResolveMember({ query, include_agents: args.include_agents, limit: args.limit }, ctx),
    );
  }
  for (const query of projectsToResolve) {
    (resolved.projects as Record<string, unknown>)[query] = await parseResolverToolResult(
      await humanResolveProject({ query, limit: args.limit }, ctx),
    );
  }

  return textResult(resolved);
}

export async function humanMemberGet(args: { user_id?: string; email?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  if (!args.user_id && !args.email) return errorResult('member_get requires user_id or email');
  // A guest looks up only the people who share a space with them, never by
  // email address, and sees no email address (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  if (viewer.guest && !args.user_id) return errorResult('member_get: member not found');
  const rows = await db.execute(sql`
    SELECT u.id, u.name, u.email, om.role, u.is_agent, om.is_active
    FROM org_members om
    JOIN users u ON u.id = om.user_id
    WHERE om.org_id = ${ctx.org_id}
      AND om.is_active = true AND ${activeHumanMemberSql(ctx)} AND ${liveRoomPersonSql(ctx.org_id, 'u')}
      AND (${args.user_id ? sql`u.id = ${args.user_id}` : sql`lower(u.email) = ${args.email!.toLowerCase()}`})
      AND ${personVisibleSql(viewer, sql`u.id`)}
    LIMIT 1
  `);
  const member = withoutHiddenEmails(viewer, ((rows as any).rows ?? []) as Array<{ id: string; email: string | null }>, (row) => row.id)[0];
  return member ? textResult(member) : errorResult('member_get: member not found');
}

export async function humanTeamWorkload(args: { days?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  const days = Math.min(Math.max(1, args.days ?? 7), 90);
  // A guest sees the workload of the people who share a space with them only.
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const rows = await db.execute(sql`
    SELECT u.id AS user_id, u.name, count(t.id)::int AS open_tasks
    FROM users u
    JOIN org_members om ON om.user_id = u.id AND om.org_id = ${ctx.org_id} AND om.is_active = true
    LEFT JOIN tasks t ON t.assignee_id = u.id
      AND t.org_id = ${ctx.org_id}
      AND t.is_deleted = false
      AND t.status NOT IN ('done', 'cancelled')
      AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'))}
    WHERE u.is_agent = false AND ${activeHumanMemberSql(ctx)}
      AND ${personVisibleSql(viewer, sql`u.id`)}
    GROUP BY u.id, u.name
    ORDER BY open_tasks DESC, u.name ASC
    LIMIT 50
  `);
  return textResult({ days, workload: (rows as any).rows ?? [] });
}

export async function humanTeamList(
  args: { query?: string; include_archived?: boolean; limit?: number },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const member = await getActiveOrgMembership(ctx.org_id, ctx.user_id);
  if (!member) return errorResult('Workspace membership required');
  const teams = await listTeamSummaries({...ctx, role: member.role}, args);
  return textResult({ teams, count: teams.length });
}

function teamAccessFromHuman(ctx: HumanToolContext) {
  return {
    ...ctx,
    can_read_tasks: hasScope(ctx, 'read:tasks'),
    can_read_messages: hasScope(ctx, 'read:messages'),
    can_read_wiki: hasScope(ctx, 'read:wiki'),
  };
}

// The shared team reader supplies stored room names. Refresh visible direct
// conversations together, including the labels on recent team messages.
async function teamResult(ctx: HumanToolContext,
  profile: Awaited<ReturnType<typeof getTeamProfile>> | Awaited<ReturnType<typeof getTeamContext>>,
): Promise<ToolResult> {
  if (profile.status !== 'resolved') return textResult(profile);
  const direct = profile.resources.filter(row => row.type === 'space' && row.access === 'visible'
    && (row.metadata?.type === 'dm' || row.metadata?.type === 'group_dm'));
  const ids = new Set(direct.map(row => row.resource_id));
  // Resource metadata and recent messages are read independently. A room
  // missing from the earlier visible roster can still contribute a message.
  if ('work' in profile && profile.work.recent_messages.length) {
    const channels = new Set(profile.resources.filter(row => row.type === 'space' && row.access === 'visible'
      && (row.metadata?.type === 'public' || row.metadata?.type === 'private')).map(row => row.resource_id));
    for (const message of profile.work.recent_messages) {
      if (!channels.has(message.space_id)) ids.add(message.space_id);
    }
  }
  if (!ids.size) return textResult(profile);
  const {rows} = await db.execute<{id: string; name: string}>(sql`
    SELECT s.id, ${currentRoomNameSql(ctx)} AS name FROM spaces s
    WHERE s.org_id = ${ctx.org_id} AND ${inArray(sql`s.id`, [...ids])}
      AND ${activeHumanMemberSql(ctx)} AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
  `);
  const names = new Map(rows.map(row => [row.id, row.name]));
  for (const row of direct) {
    if (row.metadata) row.metadata.name = names.get(row.resource_id) ?? 'Unknown';
  }
  if ('work' in profile) {
    for (const message of profile.work.recent_messages) {
      if (ids.has(message.space_id)) message.space_name = names.get(message.space_id) ?? 'Unknown';
    }
  }
  return textResult(profile);
}

export async function humanTeamGet(
  args: { team_id?: string; handle?: string; query?: string; include_archived?: boolean },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const member = await getActiveOrgMembership(ctx.org_id, ctx.user_id);
  if (!member) return errorResult('Workspace membership required');
  return teamResult(ctx, await getTeamProfile(teamAccessFromHuman({...ctx, role: member.role}), args));
}

export async function humanTeamContext(
  args: { team_id?: string; handle?: string; query?: string; include_archived?: boolean; limit?: number },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const member = await getActiveOrgMembership(ctx.org_id, ctx.user_id);
  if (!member) return errorResult('Workspace membership required');
  return teamResult(ctx, await getTeamContext(teamAccessFromHuman({...ctx, role: member.role}), args));
}

export const peopleTools: HumanToolDescriptor[] = [
  {
    name: 'native_mentions_search', order: 5, mode: 'read', modeOrder: 3,
    scope: 'read:workspace', scopeOrder: 0,
    handler: async (args, ctx) => {
      const parsed = z.object({ query: z.string().max(120).default('') }).strict().safeParse(args);
      if (!parsed.success) return errorResult('Invalid mention search');
      const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
      const items = await searchNativeMentions({ orgId: ctx.org_id, userId: ctx.user_id }, parsed.data.query);
      // Documents need read:workspace, as the document tools do (mcp-tools/documents.ts), which this tool already requires.
      return textResult({ items: items.filter(item => item.ref.resource_type === 'person' || item.ref.resource_type === 'document'
        || ctx.scopes.includes(item.ref.resource_type === 'task' ? 'read:tasks' : 'read:wiki')).map(item => ({ ...item, token: nativeMentionToken(item.ref) })) });
    },
    schemaOrder: 1,
    schema: () => read('native_mentions_search', 'Search Native Mentions', personalMentionGuidance, { query: { type: 'string', maxLength: 120, description: personalMentionQuery } }),
  },
  {
    name: 'native_mentions_publish', order: 6, mode: 'write', modeOrder: 2,
    scope: ['write:messages', 'write:tasks', 'write:wiki'], scopeOrder: 1,
    handler: async (args, ctx) => {
      const keyed = suppliedKey(args);
      const input = keyed ? { ...args } : args;
      if (keyed) delete input.idempotency_key;
      const parsed = z.object({ source: NativeMentionSourceSchema, content_hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().safeParse(input);
      if (!parsed.success) return errorResult('Invalid mention publication');
      const source = parsed.data.source;
      const scope = source.kind === 'message' ? 'write:messages' : source.kind === 'wiki_page' ? 'write:wiki'
        : source.kind === 'document' || source.kind === 'document_comment' ? 'write:workspace' : 'write:tasks';
      const scopeError = requireScope(ctx, scope); if (scopeError) return scopeError;
      if (keyed) {
        const base = requireAnyScope(ctx, ['write:messages', 'write:tasks', 'write:wiki']);
        return base ?? rejectKey(ctx);
      }
      return textResult(await publishNativeMentions({ orgId: ctx.org_id, userId: ctx.user_id }, source, parsed.data.content_hash));
    },
    schemaOrder: 2,
    schema: () => ({ name: 'native_mentions_publish', title: 'Publish Native Mentions',
      description: 'Notify newly added people and agents from saved native content. Requires the source write scope and exact SHA-256 content hash. Repeat publication is idempotent.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: { type: 'object', properties: {
        source: { type: 'object', properties: { kind: { type: 'string', enum: ['message', 'task', 'task_comment', 'wiki_page'] }, id: { type: 'string' } }, required: ['kind', 'id'], additionalProperties: false },
        content_hash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      }, required: ['source', 'content_hash'], additionalProperties: false } }),
  },
  {
    name: 'space_list', order: 40, mode: 'read', modeOrder: 26,
    scope: 'read:messages', scopeOrder: 22,
    handler: humanSpaceList,
    schemaOrder: 44,
    schema: () => ({
      name: 'space_list',
      title: 'List Deft Spaces',
      description: 'List public spaces and private spaces the connected user can access. Human personal-MCP read: requires read:messages.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          type: { type: 'string', description: 'Optional space type such as public, private, or dm.' },
          limit: { type: 'number', minimum: 1, maximum: 100 },
        },
      },
    }),
  },
  {
    name: 'resolve_space', order: 41, mode: 'read', modeOrder: 27,
    scope: 'read:messages', scopeOrder: 23,
    handler: humanResolveSpace,
    schemaOrder: 45,
    schema: () => ({
      name: 'resolve_space',
      title: 'Resolve Deft Space',
      description: 'Resolve a human channel/space name to a visible Deft space id before reading or posting messages. Handles #names and hyphen/space differences such as buyer updates -> buyer-updates. Returns resolved/ambiguous/not_found plus candidates and confidence. Human personal-MCP read: requires read:messages.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Space or channel name, with or without #.' },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    }),
  },
  {
    name: 'space_get', order: 42, mode: 'read', modeOrder: 28,
    scope: 'read:messages', scopeOrder: 24,
    handler: humanSpaceGet,
    schemaOrder: 46,
    schema: () => ({
      name: 'space_get',
      title: 'Get Deft Space',
      description: 'Fetch one visible space by id, including members. Human personal-MCP read: requires read:messages.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { space_id: { type: 'string' } },
        required: ['space_id'],
      },
    }),
  },
  {
    name: 'member_list', order: 50, mode: 'read', modeOrder: 30,
    scope: 'read:workspace', scopeOrder: 6,
    handler: humanMemberList,
  },
  {
    name: 'resolve_member', order: 51, mode: 'read', modeOrder: 31,
    scope: 'read:workspace', scopeOrder: 7,
    handler: humanResolveMember,
    schemaOrder: 47,
    schema: () => ({
      name: 'resolve_member',
      title: 'Resolve Deft Member',
      description: 'Resolve a human person name or email to an active Deft member id before assigning work or sending a DM. Returns resolved/ambiguous/not_found plus candidates and confidence. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Person name or email.' },
          include_agents: { type: 'boolean', description: 'Include agent/system users. Defaults to true.' },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    }),
  },
  {
    name: 'resolve_targets', order: 52, mode: 'read', modeOrder: 32,
    scope: 'read:workspace', scopeOrder: 8,
    handler: humanResolveTargets,
    schemaOrder: 48,
    schema: () => ({
      name: 'resolve_targets',
      title: 'Resolve Multiple Deft Targets',
      description: 'Resolve several natural-language Deft targets in one call: spaces, members, and projects. Use this before multi-step owner/operator workflows so later task_create, wiki_upsert, and send_message calls can use confirmed ids instead of guessing. Returns per-query resolved/ambiguous/not_found results. Human personal-MCP read: requires read:workspace and uses read:messages for spaces.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          spaces: { type: 'array', items: { type: 'string' }, maxItems: 10 },
          members: { type: 'array', items: { type: 'string' }, maxItems: 10 },
          projects: { type: 'array', items: { type: 'string' }, maxItems: 10 },
          include_agents: { type: 'boolean', description: 'Include agent/system users in member resolution. Defaults to true.' },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
      },
    }),
  },
  {
    name: 'member_get', order: 53, mode: 'read', modeOrder: 33,
    scope: 'read:workspace', scopeOrder: 9,
    handler: humanMemberGet,
    schemaOrder: 49,
    schema: () => ({
      name: 'member_get',
      title: 'Get Deft Member',
      description: 'Fetch one active org member by user_id or email. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string' },
          email: { type: 'string' },
        },
      },
    }),
  },
  {
    name: 'team_workload', order: 58, mode: 'read', modeOrder: 39,
    scope: 'read:tasks', scopeOrder: 29,
    handler: humanTeamWorkload,
  },
  {
    name: 'team_list', order: 59, mode: 'read', modeOrder: 40,
    scope: 'read:workspace', scopeOrder: 30,
    handler: humanTeamList,
  },
  {
    name: 'team_get', order: 60, mode: 'read', modeOrder: 41,
    scope: 'read:workspace', scopeOrder: 31,
    handler: humanTeamGet,
  },
  {
    name: 'team_context', order: 61, mode: 'read', modeOrder: 42,
    scope: 'read:workspace', scopeOrder: 32,
    handler: humanTeamContext,
  },
];
