import { and, eq, type SQL } from 'drizzle-orm';
import { projectSpaces, projects, spaceMembers, spaces } from '@deft/db/schema';
import { isWorkspaceGuest } from './connected-tool-access.js';
import { db } from './db.js';
import { canAddTasksToProjectSql } from './project-visibility.js';

export type ProjectTargetRow = {
  id: string;
  name: string;
  prefix: string | null;
  is_archived: boolean;
  is_deleted: boolean;
};

export type RankedProjectTarget<T extends ProjectTargetRow = ProjectTargetRow> = T & {
  confidence: number;
  match_reason: string;
  linked_to_source: boolean;
};

export type ProjectTargetResolution<T extends ProjectTargetRow = ProjectTargetRow> =
  | { status: 'resolved'; project: RankedProjectTarget<T>; candidates: RankedProjectTarget<T>[] }
  | { status: 'missing'; message: string; candidates: RankedProjectTarget<T>[] }
  | { status: 'ambiguous'; message: string; matches: RankedProjectTarget<T>[]; candidates: RankedProjectTarget<T>[] };

export function normalizeProjectTargetName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compact(value: unknown): string {
  return normalizeProjectTargetName(value).replace(/\s+/g, '');
}

function scorePart(query: string, value: unknown, reason: string): { confidence: number; reason: string } {
  const normalizedQuery = normalizeProjectTargetName(query);
  const normalizedValue = normalizeProjectTargetName(value);
  if (!normalizedQuery || !normalizedValue) return { confidence: 0, reason };

  if (normalizedQuery === normalizedValue || compact(query) === compact(value)) {
    return { confidence: 1, reason: `${reason}: exact` };
  }

  // A planner may return a canonical name followed by explanatory prose. A
  // complete, contiguous project name is safe to recover; token fragments are not.
  const paddedQuery = ` ${normalizedQuery} `;
  const paddedValue = ` ${normalizedValue} `;
  if (paddedQuery.includes(paddedValue)) {
    return { confidence: 0.98, reason: `${reason}: complete name in text` };
  }

  if (normalizedValue.startsWith(normalizedQuery) || compact(value).startsWith(compact(query))) {
    return { confidence: 0.92, reason: `${reason}: prefix` };
  }

  const queryTokens = normalizedQuery.split(' ').filter(Boolean);
  const valueTokens = normalizedValue.split(' ').filter(Boolean);
  const querySet = new Set(queryTokens);
  const matchedValueTokens = valueTokens.filter((token) => querySet.has(token)).length;
  if (valueTokens.length > 1 && matchedValueTokens === valueTokens.length) {
    return { confidence: 0.9, reason: `${reason}: all project words` };
  }

  return { confidence: 0, reason };
}

export function rankProjectTargets<T extends ProjectTargetRow>(
  query: string,
  rows: T[],
  linkedProjectIds: ReadonlySet<string> = new Set(),
): RankedProjectTarget<T>[] {
  return rows
    .filter((project) => !project.is_archived && !project.is_deleted)
    .map((project) => {
      const nameScore = scorePart(query, project.name, 'name');
      const prefixScore = scorePart(query, project.prefix, 'prefix');
      const best = nameScore.confidence >= prefixScore.confidence ? nameScore : prefixScore;
      return {
        ...project,
        confidence: best.confidence,
        match_reason: best.reason,
        linked_to_source: linkedProjectIds.has(project.id),
      };
    })
    .filter((project) => project.confidence > 0)
    .sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      const nameLengthDelta = normalizeProjectTargetName(b.name).length - normalizeProjectTargetName(a.name).length;
      if (nameLengthDelta !== 0) return nameLengthDelta;
      if (a.linked_to_source !== b.linked_to_source) return a.linked_to_source ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

function asRanked<T extends ProjectTargetRow>(project: T, linkedProjectIds: ReadonlySet<string>): RankedProjectTarget<T> {
  return {
    ...project,
    confidence: 1,
    match_reason: linkedProjectIds.has(project.id) ? 'single project linked to source space' : 'single accessible active project',
    linked_to_source: linkedProjectIds.has(project.id),
  };
}

/** Said to a person or an agent whose task has no project to go to. */
export const NO_PROJECT_FOR_TASK = 'There is no project to put this task in yet. Ask an owner or admin to create one.';
/** A guest sees only projects shared with them, so there may be others. */
export const NO_PROJECT_FOR_GUEST_TASK = 'There is no project you can add this task to. Ask a member of the workspace to share one with you.';

/** Whether a text is (or starts with) one of the two answers above. */
export function isNoProjectAnswer(text: string): boolean {
  return [NO_PROJECT_FOR_TASK, NO_PROJECT_FOR_GUEST_TASK].some((answer) => text.startsWith(answer));
}

async function noProjectMessage(orgId: string, requesterId?: string): Promise<string> {
  return requesterId && await isWorkspaceGuest(orgId, requesterId) ? NO_PROJECT_FOR_GUEST_TASK : NO_PROJECT_FOR_TASK;
}

/** Why `requesterId` cannot have any new task at all: there is no active project they may add one to. Null when there is one. */
export async function noProjectForTask(orgId: string, requesterId: string): Promise<string | null> {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.org_id, orgId), eq(projects.is_archived, false), eq(projects.is_deleted, false), canAddTasksToProjectSql(requesterId)))
    .limit(1);
  return project ? null : noProjectMessage(orgId, requesterId);
}

/** The refusal when `userId` may not add a task to a project they can see (canAddTasksToProjectSql), else null. */
export async function taskAddRefusal(
  orgId: string, userId: string, projectId: string, executor: Pick<typeof db, 'select'> = db,
): Promise<{ error: string; code: 'FORBIDDEN' } | null> {
  const [allowed] = await executor.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, orgId), canAddTasksToProjectSql(userId)))
    .limit(1);
  return allowed ? null : {
    error: "Guests can add tasks only in a project shared with one of their rooms. Ask a member of the workspace to add this one.", code: 'FORBIDDEN',
  };
}

export function resolveProjectTargetFromRows<T extends ProjectTargetRow>(
  rows: T[],
  args: { projectId?: unknown; projectName?: unknown; linkedProjectIds?: ReadonlySet<string> },
): ProjectTargetResolution<T> {
  const activeRows = rows.filter((project) => !project.is_archived && !project.is_deleted);
  const linkedProjectIds = args.linkedProjectIds ?? new Set<string>();
  const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  const projectName = typeof args.projectName === 'string' ? args.projectName.trim() : '';

  if (projectId) {
    const exact = activeRows.find((project) => project.id === projectId);
    if (exact) {
      const project = asRanked(exact, linkedProjectIds);
      return { status: 'resolved', project, candidates: [project] };
    }
    return {
      status: 'missing',
      message: 'I could not find that active project. Choose an existing project and I will draft it again.',
      candidates: [],
    };
  }

  if (!projectName) {
    const linked = activeRows.filter((project) => linkedProjectIds.has(project.id));
    if (linked.length === 1) {
      const project = asRanked(linked[0]!, linkedProjectIds);
      return { status: 'resolved', project, candidates: [project] };
    }
    if (activeRows.length === 1) {
      const project = asRanked(activeRows[0]!, linkedProjectIds);
      return { status: 'resolved', project, candidates: [project] };
    }
    const matches = (linked.length > 1 ? linked : activeRows)
      .slice(0, 5).map((project) => asRanked(project, linkedProjectIds));
    if (matches.length > 0) {
      return {
        status: 'ambiguous',
        message: `Which project should this task belong to: ${matches.map((project) => project.name).join(', ')}?`,
        matches,
        candidates: matches,
      };
    }
    return {
      status: 'missing',
      message: NO_PROJECT_FOR_TASK,
      candidates: [],
    };
  }

  const candidates = rankProjectTargets(projectName, activeRows, linkedProjectIds);
  const top = candidates[0];
  const second = candidates[1];
  if (!top || top.confidence < 0.9) {
    return {
      status: 'missing',
      message: 'I could not confidently match the target project. Name the project exactly and I will draft it again.',
      candidates: candidates.slice(0, 5),
    };
  }

  const normalizedTopName = normalizeProjectTargetName(top.name);
  const normalizedSecondName = second ? normalizeProjectTargetName(second.name) : '';
  const topIsSpecificVersionOfSecond = Boolean(
    second
    && normalizedTopName.startsWith(`${normalizedSecondName} `)
    && normalizeProjectTargetName(projectName).startsWith(`${normalizedTopName} `),
  );
  const exactTie = Boolean(second && top.confidence === 1 && second.confidence === 1);
  const closeNonExactMatch = Boolean(
    second
    && top.confidence < 1
    && top.confidence - second.confidence < 0.1
    && !topIsSpecificVersionOfSecond,
  );
  if (exactTie || closeNonExactMatch) {
    const matches = candidates.filter((candidate) => top.confidence - candidate.confidence < 0.1).slice(0, 5);
    return {
      status: 'ambiguous',
      message: `I found several possible projects: ${matches.map((project) => project.name).join(', ')}. Which one should I use?`,
      matches,
      candidates: candidates.slice(0, 5),
    };
  }

  return { status: 'resolved', project: top, candidates: candidates.slice(0, 5) };
}

export async function resolveProjectTarget(
  orgId: string,
  args: { projectId?: unknown; projectName?: unknown; sourceSpaceId?: unknown; requesterId?: string },
  /** An extra condition on the candidate `projects` rows (who may see them). */
  where?: SQL,
): Promise<ProjectTargetResolution> {
  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      prefix: projects.prefix,
      is_archived: projects.is_archived,
      is_deleted: projects.is_deleted,
    })
    .from(projects)
    .where(and(eq(projects.org_id, orgId), eq(projects.is_archived, false), eq(projects.is_deleted, false),
      // A guest requester resolves only projects they may add a task to (project-visibility.ts).
      args.requesterId ? canAddTasksToProjectSql(args.requesterId) : undefined,
      where));
  // Naming the project better cannot help when there is none to name.
  if (rows.length === 0 && !args.projectId) {
    return { status: 'missing', message: await noProjectMessage(orgId, args.requesterId), candidates: [] };
  }

  const sourceSpaceId = typeof args.sourceSpaceId === 'string' ? args.sourceSpaceId.trim() : '';
  const linkedProjectIds = new Set<string>();
  // A source-space hint may only affect resolution when the requester can
  // read that conversation. Active projects are org-readable, except to a guest.
  const sourceMembership = sourceSpaceId && args.requesterId
    ? await db.select({ spaceId: spaceMembers.space_id }).from(spaceMembers)
      .innerJoin(spaces, and(eq(spaces.id, spaceMembers.space_id), eq(spaces.org_id, orgId), eq(spaces.is_archived, false))).where(and(
      eq(spaceMembers.space_id, sourceSpaceId),
      eq(spaceMembers.user_id, args.requesterId),
    )).limit(1)
    : [];
  if (sourceSpaceId && sourceMembership.length > 0) {
    const links = await db
      .select({ projectId: projectSpaces.project_id })
      .from(projectSpaces)
      .innerJoin(projects, and(
        eq(projectSpaces.project_id, projects.id),
        eq(projects.org_id, orgId),
        eq(projects.is_archived, false),
        eq(projects.is_deleted, false),
      ))
      .where(eq(projectSpaces.space_id, sourceSpaceId));
    for (const link of links) linkedProjectIds.add(link.projectId);
  }

  return resolveProjectTargetFromRows(rows, {
    projectId: args.projectId,
    projectName: args.projectName,
    linkedProjectIds,
  });
}
