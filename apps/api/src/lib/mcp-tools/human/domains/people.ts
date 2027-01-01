import { sql } from 'drizzle-orm';
import { awaitsInvitationSql } from '../../../account-sign-in.js';
import { db } from '../../../db.js';
import { z } from 'zod';
import { NativeMentionSourceSchema, nativeMentionToken } from '@deft/shared';
import { searchNativeMentions, publishNativeMentions } from '../../../native-mentions.js';
import { projects, spaces, spaceTypeEnum, users } from '@deft/db/schema';
import { visibleTaskCondition } from '../../../task-visibility.js';
import { finishedDaysAsked, workloadByPerson, workloadDays } from '../../../team-workload.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { getTeamContext, getTeamProfile, listTeamSummaries } from '../../team-context.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { visibleLiveMemberForOrg } from '../../../member-visibility.js';
import { peopleViewer, personVisibleSql, withoutHiddenEmails } from '../../../people-visibility.js';
import {
  type HumanToolContext,
  hasScope,
  requireScope,
  userCanSeeSpace,
  rankResolverCandidates,
  buildResolverResponse,
  type HumanToolDescriptor,
} from '../shared.js';
import { humanResolveProject } from './tasks.js';
import { personalMentionGuidance, personalMentionQuery, read } from '../schema-helpers.js';

export async function humanSpaceList(args: { query?: string; type?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  const type = spaceTypeEnum.enumValues.find((value) => value === args.type);
  if (args.type != null && !type) return errorResult(`type must be one of ${spaceTypeEnum.enumValues.join(', ')}`);
  const query = (args.query ?? '').trim().toLowerCase();
  const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
  const rows = await db.execute(sql`
    SELECT s.id, s.name, s.type, s.description, s.is_default, s.created_at, s.updated_at,
           count(sm_all.id)::int AS member_count
    FROM spaces s
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    LEFT JOIN space_members sm_all ON sm_all.space_id = s.id
    WHERE s.org_id = ${ctx.org_id}
      AND s.is_archived = false
      AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
      AND (${type ? sql`s.type = ${type}` : sql`true`})
      AND (${query ? sql`lower(s.name) LIKE ${`%${query}%`} OR lower(coalesce(s.description, '')) LIKE ${`%${query}%`}` : sql`true`})
    GROUP BY s.id, s.name, s.type, s.description, s.is_default, s.created_at, s.updated_at
    ORDER BY s.is_default DESC, s.name ASC
    LIMIT ${limit}
  `);
  return textResult((rows as any).rows ?? []);
}

export async function humanResolveSpace(args: { query?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  const query = args.query?.trim().replace(/^#/, '');
  if (!query) return errorResult('resolve_space requires query');
  const rows = await db.execute(sql`
    SELECT s.id, s.name, s.type, s.description, s.is_default, s.updated_at
    FROM spaces s
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE s.org_id = ${ctx.org_id}
      AND s.is_archived = false
      AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
    ORDER BY s.is_default DESC, s.name ASC
    LIMIT 200
  `);
  const spacesRows = ((rows as any).rows ?? []) as Array<Record<string, unknown>>;
  const ranked = rankResolverCandidates(query, spacesRows, (row) => [
    { value: row.name, reason: 'name' },
    { value: row.description, reason: 'description', weight: 0.68 },
  ]);
  return textResult(buildResolverResponse(query, ranked, { limit: args.limit, resolvedThreshold: 0.76 }));
}

export async function humanSpaceGet(args: { space_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:messages');
  if (scopeError) return scopeError;
  if (!args.space_id) return errorResult('space_get requires space_id');
  if (!(await userCanSeeSpace(ctx, args.space_id))) return errorResult('space_get: space not found');
  const rows = await db.execute(sql`
    SELECT s.id, s.name, s.type, s.description, s.is_default, s.created_at, s.updated_at
    FROM spaces s
    WHERE s.org_id = ${ctx.org_id}
      AND s.id = ${args.space_id}
      AND s.is_archived = false
    LIMIT 1
  `);
  const space = ((rows as any).rows ?? [])[0];
  if (!space) return errorResult('space_get: space not found');
  const members = await db.execute(sql`
    SELECT ${users.id}, ${users.name}, ${users.email}, ${users.is_agent}
    FROM space_members sm
    JOIN ${users} ON ${users.id} = sm.user_id
    WHERE sm.space_id = ${args.space_id} AND ${visibleLiveMemberForOrg(ctx.org_id)}
    ORDER BY ${users.name} ASC
    LIMIT 100
  `);
  // A guest reads only spaces they belong to, so everyone listed shares one
  // with them; they still see no email address but their own.
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  return textResult({ space, members: withoutHiddenEmails(viewer, ((members as any).rows ?? []) as Array<{ id: string; email: string | null }>, (row) => row.id) });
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
      AND om.is_active = true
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
      AND om.is_active = true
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
      AND om.is_active = true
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
  const days = finishedDaysAsked(args.days);
  // A guest sees the workload of the people who share a space with them only.
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const people = await db.execute(sql`
    SELECT u.id, u.name, (u.kind = 'human' AND ${awaitsInvitationSql({
      password_hash: sql`u.password_hash`, email_verified: sql`u.email_verified`,
    })}) AS pending
    FROM users u
    JOIN org_members om ON om.user_id = u.id AND om.org_id = ${ctx.org_id} AND om.is_active = true
    WHERE u.is_agent = false
      AND ${personVisibleSql(viewer, sql`u.id`)}
    ORDER BY u.name ASC, u.id ASC
  `);
  const counted = await workloadByPerson(ctx.org_id, {
    readable: [visibleTaskCondition(ctx.user_id, ctx.org_id)], days: await workloadDays(ctx.org_id), finishedDays: days,
  });
  const rows = people.rows as Array<{ id: string; name: string; pending: boolean }>;
  const workload = rows.filter(({ id, pending }) => !pending || counted.get(id)?.open).map(({ id, name }) => {
    const own = counted.get(id);
    return { user_id: id, name, open_tasks: own?.open ?? 0, overdue: own?.overdue ?? 0, due_this_week: own?.due_this_week ?? 0, done: own?.done ?? 0 };
  }).sort((a, b) => b.open_tasks - a.open_tasks).slice(0, 50);
  return textResult({ days, workload });
}

export async function humanTeamList(
  args: { query?: string; include_archived?: boolean; limit?: number },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const teams = await listTeamSummaries(ctx, args);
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

export async function humanTeamGet(
  args: { team_id?: string; handle?: string; query?: string; include_archived?: boolean },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  return textResult(await getTeamProfile(teamAccessFromHuman(ctx), args));
}

export async function humanTeamContext(
  args: { team_id?: string; handle?: string; query?: string; include_archived?: boolean; limit?: number },
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  return textResult(await getTeamContext(teamAccessFromHuman(ctx), args));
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
      const parsed = z.object({ source: NativeMentionSourceSchema, content_hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().safeParse(args);
      if (!parsed.success) return errorResult('Invalid mention publication');
      const source = parsed.data.source;
      const scope = source.kind === 'message' ? 'write:messages' : source.kind === 'wiki_page' ? 'write:wiki'
        : source.kind === 'document' || source.kind === 'document_comment' ? 'write:workspace' : 'write:tasks';
      const scopeError = requireScope(ctx, scope); if (scopeError) return scopeError;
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
          type: { type: 'string', enum: spaceTypeEnum.enumValues, description: 'Optional space type.' },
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
