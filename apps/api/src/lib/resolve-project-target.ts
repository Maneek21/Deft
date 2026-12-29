import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import { projectSpaces, projects, spaceMembers, spaces } from '@deft/db/schema';
import { isWorkspaceGuest } from './connected-tool-access.js';
import { db } from './db.js';
import { canAddTasksToProjectSql, visibleProjectSql } from './project-visibility.js';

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

/** The words of a name. C++ and C# are two words, and 1.2 is not 12. */
export function normalizeProjectTargetName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const words = value
    .normalize('NFC')
    // The signs that only say how a picture is drawn are marks, but no part of a word.
    .replace(/[\uFE00-\uFE0F\u20E3]/g, '')
    .trim()
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+(?:(?<=\p{N})\.(?=\p{N})[\p{L}\p{M}\p{N}]+)*(?:[+#%]+(?!\p{L}))?/gu);
  return words?.join(' ') ?? '';
}

function compact(value: unknown): string {
  return normalizeProjectTargetName(value).replace(/\s+/g, '');
}

function scorePart(query: string, value: unknown, reason: string): { confidence: number; reason: string } {
  const normalizedQuery = normalizeProjectTargetName(query);
  const normalizedValue = normalizeProjectTargetName(value);
  if (!normalizedQuery || !normalizedValue) return { confidence: 0, reason };

  if (normalizedQuery === normalizedValue) {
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
      const best = nameScore.confidence < 1 && withKey([project], query).length > 0
        ? { confidence: plain(project.prefix) === plain(query) ? 1 : 0.98, reason: 'key' } : nameScore;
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

export async function noProjectMessage(orgId: string, requesterId?: string): Promise<string> {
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

export type TaskProject = Pick<ProjectTargetRow, 'id' | 'name' | 'prefix'>;

const plain = (value: unknown) => typeof value === 'string' ? value.normalize('NFC').replace(/[\uFE00-\uFE0F]/g, '').trim().replace(/\s+/g, ' ').toLowerCase() : '';

const isNamed = (project: TaskProject, text: unknown) => plain(text) !== '' && [project.name, project.prefix].some((own) => plain(own) === plain(text));

/** Whether another project, open or closed, has exactly this name or key while `project` has not this name. */
export function namesAnother(text: unknown, project: TaskProject, all: TaskProject[]): boolean {
  return plain(project.name) !== plain(text) && all.some((other) => other.id !== project.id && isNamed(other, text));
}

/** The projects a key says. MKT-18 is a task of the project MKT, or the project MKT-18 itself: keys may have a hyphen. */
export function withKey<T extends { prefix: string | null }>(rows: T[], key: unknown): T[] {
  const keys = [plain(key), plain(key).replace(/^(\S+)-\d+$/, '$1')];
  return rows.filter((row) => plain(row.prefix) !== '' && keys.includes(plain(row.prefix)));
}

/** Whether the name and the key that came with a project's id say that project too. */
export function saysProject(project: TaskProject, { name, key }: { name?: unknown; key?: unknown }): boolean {
  return (!plain(name) || plain(project.name) === plain(name)) && (!plain(key) || withKey([project], key).length === 1);
}

/** Said the same way whether or not the other name is a project. */
export const PROJECT_SAID_TWICE = 'No task was made: the project_id and the name or key sent with it do not say the same project. Send only the project_id of the project this task goes to.';

/** The one open project a text says that may be a name or a key. A closed one keeps its key, but not a name another has now. */
export function exactlyNamed<T extends ProjectTargetRow>(all: T[], text: string): T | undefined {
  const open = all.filter((row) => !row.is_archived && !row.is_deleted);
  const named = all.filter((row) => plain(row.name) === plain(text));
  const [found, ...others] = [...new Set([...named, ...withKey(all, text)])].filter((row) => open.includes(row) || !named.includes(row));
  return found && others.length === 0 && open.includes(found) && !namesAnother(text, found, all) ? found : undefined;
}

/**
 * The project of a new task that came without the id of one. Who reads a task depends on its project, so nothing is
 * guessed: the one with exactly this name is taken, or, when none is named, the only one there is. Otherwise there is
 * no `project`, and whoever asked has to choose one of `possible`. A `key` is a key and a name is a name: the word SEO
 * may be the key of one project and stand in the name of another. What is said twice has to say the same project.
 *
 * `may`: the projects the asker may add a task to. `here`: those of them everybody who reads the answer can open; only
 * these are taken or named. The only one here is not taken unnamed when the asker has others: the task may be for those.
 *
 * `limit`: the projects an agent was given. It takes and lists only those. When one of them and another one that can be
 * opened here have the name that was said, neither is taken, and `shared` says why: the other one may be meant. `beside`
 * says for those other ones who can open them, when that is not what `here` says.
 */
export async function projectForTask(
  orgId: string, { id, name, key, may, here, limit, beside = here }: { id?: unknown; name?: unknown; key?: unknown; may?: SQL; here?: SQL; limit?: SQL; beside?: SQL },
): Promise<{ project?: TaskProject; possible: TaskProject[]; shared?: true }> {
  const every = await db.select({
    id: projects.id, name: projects.name, prefix: projects.prefix, closed: projects.is_archived, own: sql<boolean>`${limit ?? sql`true`}`,
    here: sql<boolean>`CASE WHEN ${limit ?? sql`true`} THEN ${here ?? sql`true`} ELSE ${beside ?? sql`true`} END`,
  })
    .from(projects)
    .where(and(eq(projects.org_id, orgId), eq(projects.is_deleted, false), may))
    .orderBy(asc(projects.name), asc(projects.id));
  const all = every.filter((row) => row.own);
  const rows = all.filter((row) => !row.closed);
  const possible: TaskProject[] = rows.filter((row) => row.here).map((row) => ({ id: row.id, name: row.name, prefix: row.prefix }));
  const only = (found: TaskProject[]) => ({ project: found.length === 1 ? found[0] : undefined, possible });

  if (typeof id === 'string' && id.trim()) return only(possible.filter((row) => row.id === id.trim() && saysProject(row, { name, key })));
  if (!plain(key) && !plain(name)) return rows.length === 1 ? only(possible) : { possible };
  const named = (row: TaskProject) => !plain(name) || plain(row.name) === plain(name);
  if (plain(name) && possible.some(named) && every.some((row) => !row.own && !row.closed && row.here && named(row))) return { possible, shared: true };
  if (!plain(key)) return rows.filter(named).length === 1 ? only(possible.filter(named)) : { possible };
  // An archived project keeps its key: the only open one is not taken when the key says both. Nor is Q4 for Q4-2026, when that is a name.
  const [keyed, ...others] = withKey(all, key);
  const sure = keyed && others.length === 0 && (plain(keyed.prefix) === plain(key) || !namesAnother(key, keyed, all));
  return only(sure ? possible.filter((row) => row.id === keyed.id && named(row)) : []);
}

/** What the maker of a plan reads when a step's project is not clear. A plan's readers are not known: no project is named. */
export const PLAN_TASK_NEEDS_PROJECT = 'Project not found. Name the project: give its exact name in project_name, or its id in project_id. If more than one project has that name, ask first which one is meant.';

/**
 * What whoever asked has to do when `projectForTask` found no project, though there are some. The same words however
 * many are listed: an agent that holds two requests may see only the project of the other one here.
 */
export function nameTheProject(possible: TaskProject[]): string {
  const shown = possible.slice(0, 20).map((project) => `${project.name} (${project.id})`).join(', ');
  const more = possible.length > 20 ? `, and ${possible.length - 20} more` : '';
  return `No task was made. Name the project this task goes to: take it from the request and send its id as project_id. Here you can use: ${shown}${more}. `
    + 'If the project of the request is not in this list, do not choose another one: ask which project is meant, or answer in the room the request came from.';
}

/** Said to an agent that works in only one of the projects with the name it sent. Neither is listed: it would take its own. */
export const NAME_OF_ANOTHER_TOO = 'No task was made: more than one project has this name, and the one that is meant may be one you cannot work in. '
  + 'Do not take yours: ask which one is meant. If it is yours, send its project_id. If it is not, say that you cannot add tasks there.';

const SEVERAL_PROJECTS = 'I found several possible projects: ';
const PROJECT_GONE = 'I could not find that active project. Choose an existing project and I will draft it again.';

export function severalProjects(matches: ReadonlyArray<{ name: string }>): string {
  return `${SEVERAL_PROJECTS}${matches.map((project) => project.name).join(', ')}. Which one should I use?`;
}

/** Whether a question of Defty asks which project is meant: one of these here, or one its model wrote. */
export function asksWhichProject(question: string): boolean {
  return question.includes(SEVERAL_PROJECTS) || question.includes(PROJECT_GONE)
    || /\b(?:which|what|target|name the)(?: of (?:these|those|the))?(?: \p{L}+){0,2} projects?\b(?! (?:members?|leads?|managers?|owners?)\b)/iu.test(question);
}

export const PROJECT_NOT_MATCHED = 'I could not confidently match the target project. Name the project exactly and I will draft it again.';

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
      message: PROJECT_GONE,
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
  // Without its exact name in the text: a key or the beginning of a name may stand in the name of another project too, and
  // then says neither. SEO-7 is a task of SEO for sure, but not beside a project named SEO7.
  const said = ` ${normalizeProjectTargetName(projectName)} `;
  const key = ` ${normalizeProjectTargetName(top?.prefix)} `;
  const words = !top || ` ${plain(projectName)} `.includes(` ${plain(top.name)} `) ? [] : [
    ...(/exact|complete/.test(top.match_reason) ? [] : [said]),
    ...(key.trim() && said.includes(key) && !/^\S+-\d+$/.test(projectName) ? [key] : []),
  ];
  const others = activeRows.filter((row) => row.id !== top?.id
    && (withKey([row], projectName).length > 0 || words.some((word) => ` ${normalizeProjectTargetName(row.name)} `.includes(word))));
  // Sure is the whole name in the text, the key, a task's number, or the beginning of the name up to the end of a word.
  const sure = top && (top.confidence >= 0.98 || ` ${normalizeProjectTargetName(top.name)} `.startsWith(said));
  if (top && (!sure || others.length > 0)) {
    const close = candidates.filter((candidate) => top.confidence - candidate.confidence < 0.1);
    const matches = [...close, ...others.filter((row) => !close.some((candidate) => candidate.id === row.id))
      .map((row) => ({ ...asRanked(row, linkedProjectIds), confidence: 0.9, match_reason: 'name: word in it' }))].slice(0, 5);
    return {
      status: 'ambiguous',
      message: matches.length === 1 ? `Which project should this task belong to: ${matches[0]!.name}?`
        : severalProjects(matches),
      matches,
      candidates: matches,
    };
  }
  const second = candidates[1];
  if (!top || top.confidence < 0.9) {
    return {
      status: 'missing',
      message: PROJECT_NOT_MATCHED,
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
    && (top.confidence < 1 || top.match_reason === 'key')
    && top.confidence - second.confidence < 0.1
    && !topIsSpecificVersionOfSecond,
  );
  if (exactTie || closeNonExactMatch) {
    const matches = candidates.filter((candidate) => top.confidence - candidate.confidence < 0.1).slice(0, 5);
    return {
      status: 'ambiguous',
      message: severalProjects(matches),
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

  const resolution = resolveProjectTargetFromRows(rows, {
    projectId: args.projectId,
    projectName: args.projectName,
    linkedProjectIds,
  });
  // When the name is exactly that of a project the task cannot go to, such as an archived one or one that others here
  // cannot open, a similar one is not taken instead.
  if (resolution.status === 'resolved' && !args.projectId && plain(args.projectName) && plain(resolution.project.name) !== plain(args.projectName)) {
    const known = await db.select({ id: projects.id, name: projects.name, prefix: projects.prefix }).from(projects)
      .where(and(eq(projects.org_id, orgId), args.requesterId ? visibleProjectSql(args.requesterId) : undefined));
    const project = resolution.project;
    if (namesAnother(args.projectName, project, known) || withKey(known, args.projectName).some((row) => row.id !== project.id)) return { status: 'missing', message: PROJECT_NOT_MATCHED, candidates: resolution.candidates };
  }
  return resolution;
}
