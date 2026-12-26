import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db.js';
import { events, messages, projects, spaceMembers, spaces, tasks } from '@deft/db/schema';
import { visibleTaskCondition } from '../../task-visibility.js';
import { canAddTasksToProjectSql, visibleListedProjectSql, visibleProjectSql } from '../../project-visibility.js';
import { isDeletedProject, PROJECT_DELETED } from '../../deleted-project.js';
import { errorResult, type ToolResult } from '../types.js';
import { liveHumanCalendarEventCondition } from '../../calendar-event-visibility.js';
import { canReadSpace, readableSpaceSql } from '../../space-membership.js';
import { resolveProjectTargetFromRows } from '../../resolve-project-target.js';
import { toPlainText } from '../../plain-text.js';
import { peopleViewer, personVisibleSql, withoutHiddenEmails } from '../../people-visibility.js';

export type HumanToolContext = {
  org_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  scopes: string[];
  token_id?: string;
  client_id?: string;
  grant_id?: string;
  principal_kind?: 'human' | 'oauth';
  profile?: import('../../mcp-tool-profiles.js').McpToolProfile;
  private_tools?: readonly { name: string }[];
  /** Ends with the caller's request. */
  signal?: AbortSignal;
};

export type HumanToolHandler = (args: any, ctx: HumanToolContext) => Promise<ToolResult>;

export function hasScope(ctx: HumanToolContext, scope: string): boolean {
  return ctx.scopes.includes(scope);
}

export function requireScope(ctx: HumanToolContext, scope: string): ToolResult | null {
  return hasScope(ctx, scope) ? null : errorResult(`Missing MCP scope: ${scope}`);
}

export async function userCanSeeSpace(ctx: HumanToolContext, spaceId: string): Promise<boolean> {
  return canReadSpace(spaceId, ctx.user_id, ctx.org_id);
}

export async function userIsSpaceMember(ctx: HumanToolContext, spaceId: string): Promise<boolean> {
  const [member] = await db
    .select({ id: spaceMembers.id })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(
      eq(spaceMembers.space_id, spaceId),
      eq(spaceMembers.user_id, ctx.user_id),
      eq(spaces.org_id, ctx.org_id),
    ))
    .limit(1);
  return Boolean(member);
}

export async function userCanSeeTask(ctx: HumanToolContext, taskId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(
      eq(tasks.id, taskId),
      eq(tasks.org_id, ctx.org_id),
      eq(tasks.is_deleted, false),
      visibleTaskCondition(ctx.user_id),
    ))
    .limit(1);
  return Boolean(row);
}

export async function userCanSeeProject(ctx: HumanToolContext, projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, ctx.org_id), eq(projects.is_archived, false), eq(projects.is_deleted, false),
      // A guest sees only the projects connected to what they can see (lib/project-visibility.ts).
      visibleProjectSql(ctx.user_id)))
    .limit(1);
  return Boolean(row);
}

export async function userCanSeeEvent(ctx: HumanToolContext, eventId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.id, eventId), liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)))
    .limit(1);
  return Boolean(row);
}

function hasAnyScope(ctx: HumanToolContext, scopes: string[]): boolean {
  return scopes.some((scope) => hasScope(ctx, scope));
}

export function requireAnyScope(ctx: HumanToolContext, scopes: string[]): ToolResult | null {
  return hasAnyScope(ctx, scopes) ? null : errorResult(`Missing MCP scope: ${scopes.join(' or ')}`);
}

export function taskReference(projectPrefix: string | null, number: number | null): string | null {
  if (!projectPrefix || !number) return null;
  return `${projectPrefix}-${number}`;
}

export function parseOptionalDate(value: unknown, field: string): Date | null | ToolResult {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' && !(value instanceof Date)) return errorResult(`${field} must be an ISO date string`);
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return errorResult(`${field} must be a valid ISO date string`);
  return parsed;
}

export function cleanSnippet(value: unknown, max = 240): string {
  const text = toPlainText(String(value ?? ''));
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

type ResolverStatus = 'resolved' | 'ambiguous' | 'not_found';

type ResolverPart = {
  value: unknown;
  reason: string;
  weight?: number;
};

type RankedResolverCandidate<T extends Record<string, unknown>> = T & {
  confidence: number;
  match_reason: string;
};

function normalizeResolverText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .toLowerCase()
    .replace(/^[@#]/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactResolverText(value: unknown): string {
  return normalizeResolverText(value).replace(/\s+/g, '');
}

function resolverTokens(value: unknown): string[] {
  return normalizeResolverText(value).split(' ').filter(Boolean);
}

function scoreResolverPart(query: string, part: ResolverPart): { score: number; reason: string } {
  const normalizedQuery = normalizeResolverText(query);
  const compactQuery = compactResolverText(query);
  const normalizedPart = normalizeResolverText(part.value);
  const compactPart = compactResolverText(part.value);
  if (!normalizedQuery || !normalizedPart) return { score: 0, reason: part.reason };

  let score = 0;
  let reason = part.reason;
  if (normalizedPart === normalizedQuery || compactPart === compactQuery) {
    score = 1;
    reason = `${part.reason}: exact`;
  } else if (normalizedPart.startsWith(normalizedQuery) || compactPart.startsWith(compactQuery)) {
    score = 0.92;
    reason = `${part.reason}: prefix`;
  } else if (compactQuery && compactPart.includes(compactQuery)) {
    score = 0.84;
    reason = `${part.reason}: compact contains`;
  } else {
    const queryTokens = resolverTokens(query);
    const partTokens = new Set(resolverTokens(part.value));
    const matched = queryTokens.filter((token) => partTokens.has(token)).length;
    if (queryTokens.length > 0 && matched === queryTokens.length) {
      score = 0.8;
      reason = `${part.reason}: all words`;
    } else if (queryTokens.length > 0 && matched > 0) {
      score = 0.48 + (matched / queryTokens.length) * 0.24;
      reason = `${part.reason}: partial words`;
    }
  }

  return { score: Math.min(1, score * (part.weight ?? 1)), reason };
}

export function rankResolverCandidates<T extends Record<string, unknown>>(
  query: string,
  candidates: T[],
  getParts: (candidate: T) => ResolverPart[],
): Array<RankedResolverCandidate<T>> {
  return candidates
    .map((candidate) => {
      const scored = getParts(candidate)
        .map((part) => scoreResolverPart(query, part))
        .sort((a, b) => b.score - a.score)[0] ?? { score: 0, reason: 'no match' };
      return {
        ...candidate,
        confidence: Number(scored.score.toFixed(2)),
        match_reason: scored.reason,
      };
    })
    .filter((candidate) => candidate.confidence > 0)
    .sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return String(a.name ?? a.email ?? a.id ?? '').localeCompare(String(b.name ?? b.email ?? b.id ?? ''));
    });
}

export function buildResolverResponse<T extends Record<string, unknown>>(
  query: string,
  ranked: Array<RankedResolverCandidate<T>>,
  options: { limit?: number; resolvedThreshold?: number; ambiguityDelta?: number } = {},
): {
  query: string;
  status: ResolverStatus;
  selected: RankedResolverCandidate<T> | null;
  candidates: Array<RankedResolverCandidate<T>>;
  needs_confirmation: boolean;
  confidence: number;
} {
  const limit = Math.min(Math.max(1, options.limit ?? 5), 20);
  const candidates = ranked.slice(0, limit);
  const top = candidates[0] ?? null;
  const second = candidates[1] ?? null;
  const resolvedThreshold = options.resolvedThreshold ?? 0.78;
  const ambiguityDelta = options.ambiguityDelta ?? 0.12;

  let status: ResolverStatus = 'not_found';
  if (top) {
    const tooWeak = top.confidence < resolvedThreshold;
    const exactTop = top.confidence >= 0.99;
    const exactTie = Boolean(second && second.confidence >= 0.99);
    const tooClose = exactTop ? exactTie : Boolean(second && top.confidence - second.confidence < ambiguityDelta);
    status = tooWeak || tooClose ? 'ambiguous' : 'resolved';
  }

  return {
    query,
    status,
    selected: status === 'resolved' ? top : null,
    candidates,
    needs_confirmation: status !== 'resolved',
    confidence: top?.confidence ?? 0,
  };
}

function resolverError(label: string, query: string, response: { status: ResolverStatus; candidates: Array<Record<string, unknown>> }): ToolResult {
  if (response.status === 'not_found' || response.candidates.length === 0) {
    return errorResult(`${label}: "${query}" not found. Use an id or call the matching resolve_* tool first.`);
  }
  const matches = response.candidates
    .map((row) => String(row.name ?? row.email ?? row.id ?? 'unknown'))
    .join(', ');
  return errorResult(`${label}: ambiguous "${query}". Confirm one of: ${matches}. Use the matching resolve_* tool and retry with the selected id.`);
}

export async function resolveActiveMember(
  ctx: HumanToolContext,
  params: { user_id?: unknown; email?: unknown; name?: unknown; label: string },
): Promise<{ user: { id: string; name: string | null; email: string | null } | null; error?: ToolResult }> {
  const userId = typeof params.user_id === 'string' ? params.user_id.trim() : '';
  const name = typeof params.name === 'string' ? params.name.trim() : '';
  // A guest resolves only the people who share a space with them, never by
  // email address (an email is ignored; a name given with it is used), and
  // sees no email address (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const givenEmail = typeof params.email === 'string' ? params.email.trim().toLowerCase() : '';
  const email = viewer.guest ? '' : givenEmail;
  if (!userId && !email && !name) {
    return givenEmail ? { user: null, error: errorResult(`${params.label}: member not found`) } : { user: null };
  }

  if (userId || email) {
    const rows = await db.execute(sql`
      SELECT u.id, u.name, u.email
      FROM org_members om
      JOIN users u ON u.id = om.user_id
      WHERE om.org_id = ${ctx.org_id}
        AND om.is_active = true
        AND (${userId ? sql`u.id = ${userId}` : sql`lower(u.email) = ${email}`})
        AND ${personVisibleSql(viewer, sql`u.id`)}
      ORDER BY u.is_agent ASC, u.name ASC
      LIMIT 1
    `);
    const match = withoutHiddenEmails(viewer, ((rows as any).rows ?? []) as Array<{ id: string; name: string | null; email: string | null }>, (row) => row.id)[0] ?? null;
    return match ? { user: match } : { user: null, error: errorResult(`${params.label}: member not found`) };
  }

  const rows = await db.execute(sql`
    SELECT u.id, u.name, u.email
    FROM org_members om
    JOIN users u ON u.id = om.user_id
    WHERE om.org_id = ${ctx.org_id}
      AND om.is_active = true
      AND ${personVisibleSql(viewer, sql`u.id`)}
    ORDER BY u.is_agent ASC, u.name ASC
    LIMIT 200
  `);
  const members = withoutHiddenEmails(viewer, ((rows as any).rows ?? []) as Array<{ id: string; name: string | null; email: string | null }>, (row) => row.id);
  const ranked = rankResolverCandidates(name, members, (row) => [
    { value: row.name, reason: 'name' },
    { value: row.email, reason: 'email', weight: 0.96 },
  ]);
  const response = buildResolverResponse(name, ranked, { limit: 5, resolvedThreshold: 0.76 });
  if (!response.selected) return { user: null, error: resolverError(params.label, name, response) };
  return { user: response.selected };
}

export async function resolveProjectForHumanTask(
  ctx: HumanToolContext,
  args: { project_id?: unknown; project_name?: unknown; project_identifier?: unknown },
): Promise<{ project: { id: string; name: string; prefix: string | null } | null; error?: ToolResult }> {
  const projectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  const projectName = typeof args.project_name === 'string' ? args.project_name.trim() : '';
  const projectIdentifier = typeof args.project_identifier === 'string' ? args.project_identifier.trim() : '';
  if (projectId) {
    if (!(await userCanSeeProject(ctx, projectId))) {
      const gone = await isDeletedProject(projectId, ctx.org_id, ctx.user_id);
      return { project: null, error: errorResult(`task_create: ${gone ? PROJECT_DELETED.error : 'project not found'}`) };
    }
    const [project] = await db
      .select({ id: projects.id, name: projects.name, prefix: projects.prefix })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id)))
      .limit(1);
    return { project: project ?? null };
  }

  const query = projectIdentifier || projectName;
  if (query) {
    const lookupQuery = projectIdentifier && projectIdentifier.includes('-') ? (projectIdentifier.split('-')[0] ?? query) : query;
    const rows = await db.execute(sql`
      SELECT id, name, prefix
      FROM projects
      WHERE org_id = ${ctx.org_id}
        AND is_archived = false
        AND is_deleted = false
        AND ${visibleListedProjectSql(ctx.user_id, ctx.org_id)}
      ORDER BY updated_at DESC
      LIMIT 200
    `);
    const projectsRows = (((rows as any).rows ?? []) as Array<{ id: string; name: string; prefix: string | null }>)
      .map((project) => ({ ...project, is_archived: false, is_deleted: false }));
    const resolution = resolveProjectTargetFromRows(projectsRows, { projectName: lookupQuery });
    if (resolution.status === 'resolved') return { project: resolution.project };
    if (resolution.status === 'ambiguous') {
      return {
        project: null,
        error: errorResult(`task_create project: ambiguous target. Confirm one of: ${resolution.matches.map((project) => project.name).join(', ')}.`),
      };
    }
    return { project: null, error: errorResult('task_create project: no active project matched that target.') };
  }

  const [fallback] = await db
    .select({ id: projects.id, name: projects.name, prefix: projects.prefix })
    .from(projects)
    .where(and(eq(projects.org_id, ctx.org_id), eq(projects.is_archived, false), eq(projects.is_deleted, false), canAddTasksToProjectSql(ctx.user_id)))
    .orderBy(desc(projects.updated_at))
    .limit(1);
  return fallback ? { project: fallback } : { project: null, error: errorResult('task_create: no project available') };
}

export async function resolveVisibleSpace(
  ctx: HumanToolContext,
  args: { space_id?: unknown; space_name?: unknown },
): Promise<{ space: { id: string; name: string; type: string } | null; error?: ToolResult }> {
  const spaceId = typeof args.space_id === 'string' ? args.space_id.trim() : '';
  const spaceName = typeof args.space_name === 'string' ? args.space_name.trim().replace(/^#/, '') : '';
  if (spaceId) {
    if (!(await userCanSeeSpace(ctx, spaceId))) return { space: null, error: errorResult('space not found or not visible to user') };
    const [space] = await db
      .select({ id: spaces.id, name: spaces.name, type: spaces.type })
      .from(spaces)
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, ctx.org_id), eq(spaces.is_archived, false)))
      .limit(1);
    return { space: space ?? null };
  }
  if (!spaceName) return { space: null };
  const rows = await db.execute(sql`
    SELECT s.id, s.name, s.type, s.description
    FROM spaces s
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE s.org_id = ${ctx.org_id}
      AND s.is_archived = false
      AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
    ORDER BY s.is_default DESC, s.name ASC
    LIMIT 200
  `);
  const spacesRows = ((rows as any).rows ?? []) as Array<{ id: string; name: string; type: string; description: string | null }>;
  const ranked = rankResolverCandidates(spaceName, spacesRows, (row) => [
    { value: row.name, reason: 'name' },
    { value: row.description, reason: 'description', weight: 0.68 },
  ]);
  const response = buildResolverResponse(spaceName, ranked, { limit: 5, resolvedThreshold: 0.76 });
  if (!response.selected) return { space: null, error: resolverError('space', spaceName, response) };
  return { space: response.selected };
}

export async function verifyReadableSourceMessage(ctx: HumanToolContext, messageId: string): Promise<ToolResult | null> {
  const [message] = await db
    .select({ id: messages.id, space_id: messages.space_id, user_id: messages.user_id, content: messages.content })
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false)))
    .limit(1);
  if (!message) return errorResult(`source_message_id ${messageId} not found`);
  if (!(await userCanSeeSpace(ctx, message.space_id))) return errorResult(`source_message_id ${messageId} is not visible to user`);
  return null;
}

export function canManageWorkspace(ctx: HumanToolContext) { return ctx.role === 'owner' || ctx.role === 'admin'; }

export type HumanToolScopeRequirement = string | readonly string[];

/** A plain object (an edit reply's undo). */
export function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// These positions preserve the independent iteration orders of the public
// handler object, scope object, access sets and compatibility catalog.
export type HumanToolDescriptor = {
  name: string;
  handler: HumanToolHandler;
  order: number;
  mode: 'read' | 'write';
  modeOrder: number;
  scope?: HumanToolScopeRequirement;
  scopeOrder?: number;
  schema?: () => Record<string, unknown>;
  schemaOrder?: number;
};
