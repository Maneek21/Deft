import { isConversationMessageSql, isNotHiddenMessageSql } from '../lib/thread-turns.js';
import { truncatePlainText } from '../lib/plain-text.js';
import { Hono } from 'hono';
import { eq, and, ilike, desc, inArray, notInArray, or, isNotNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { tasks, projects, spaces, users, messages, orgMembers, tags, spaceMembers } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import {
  contextQuerySearches, retrieveContext, startContextEmbedding, type ContextResult,
} from '../lib/retrieve-context.js';
import { visibleTaskCondition } from '../lib/task-visibility.js';
import { visibleDocumentCondition } from '../lib/document-access.js';
import { searchDriveFiles } from '../lib/drive-files.js';
import { visibleDocumentKindCondition } from '../lib/sheets-flag.js';
import { escapeSearchLike } from '../lib/search-like.js';
import {
  filterSuggestions, hasMessageFilter, messageFilterConditions, messageFiltersSchema, suggestionQuerySchema, type MessageFilters,
} from '../lib/message-search-filters.js';
import { directChatLabelSql, formerDirectChatLabelSql, isDirectChatSql } from '../lib/direct-chat-people.js';
import { messageSearchMatch } from '../lib/message-search-match.js';
import { visibleProjectSql } from '../lib/project-visibility.js';
import { liveProjectSql } from '../lib/my-tasks.js';
import { visibleLiveMemberForOrg } from '../lib/member-visibility.js';
import { fullWorkspaceViewSql, personVisibleSql, visibleEmailSql, type PeopleViewer } from '../lib/people-visibility-sql.js';
import { unjoinedPublicSpaceReadableSql } from '../lib/space-membership.js';
import { tagForGuest, tagIdsToldToGuest } from './tags.js';
import { humanModuleActor } from '../lib/module-service.js';
import { searchAuthorizedModuleResourcesWithDiagnostics as searchModuleRecords } from '../lib/resource-search-service.js';
import { withAdditionalAssignees } from '../lib/task-additional-assignees.js';

export const searchRoutes = new Hono();

/** Messages listed in the first page of GET /api/search, before "Show more". */
export const MESSAGE_SEARCH_FIRST_PAGE = 10;
/** One page of GET /api/search/messages: `limit` defaults to this... */
export const MESSAGE_SEARCH_PAGE_DEFAULT = 20;
/** ...and may be at most this. */
export const MESSAGE_SEARCH_PAGE_MAX = 50;

type MessageSearchUser = { id: string; org_id: string };
/** Where the next page starts: the last row's time (to the microsecond, as Postgres keeps it) and id. */
type MessageCursor = { at: string; id: string };

const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;

/** The cursor a client sends back for the next page: opaque base64url JSON. */
export function encodeMessageCursor(cursor: MessageCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id]), 'utf8').toString('base64url');
}

/** The cursor in `raw`, or null when it isn't one this route made. */
export function decodeMessageCursor(raw: string): MessageCursor | null {
  if (raw.length > 512) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [at, id] = value;
    if (typeof at !== 'string' || !CURSOR_AT.test(at)) return null;
    // A real calendar time: Date rolls 2026-02-30 over to 2 March, so the round trip must match.
    const asDate = new Date(`${at.slice(0, 23)}Z`);
    if (Number.isNaN(asDate.getTime()) || asDate.toISOString().slice(0, 23) !== at.slice(0, 23)) return null;
    // Postgres has no year 0.
    if (asDate.getUTCFullYear() < 1) return null;
    // Postgres text can't hold NUL; no id has control characters.
    if (typeof id !== 'string' || id.length < 1 || id.length > 200 || /[\u0000-\u001f]/.test(id)) return null;
    return { at, id };
  } catch {
    return null;
  }
}

/**
 * The messages group of search, one page at a time, newest first (ties by id):
 * messages of the caller's org whose text contains `q`, spaces around it left
 * out (any text when `q` is blank and a filter is set; without one, nothing), never a deleted one,
 * only in a space the caller may read (a space they are in, or a public space
 * a member of the workspace, never a guest, may read before joining: the same
 * rule as the spaces group). Optional filters: author, space, dates
 * (lib/message-search-filters.ts). With a cursor, the page starts after that row. Fetches one row more than `limit`
 * to tell whether another page follows. `space_label` names a direct chat for
 * the reader (lib/direct-chat-people.ts).
 */
export async function searchMessagesPage(i: {
  user: MessageSearchUser; q: string; filters?: MessageFilters; cursor?: MessageCursor | null; limit: number;
}): Promise<{ messages: Array<{ id: string; content: string; user_name: string; user_kind: 'human' | 'agent' | 'system'; space_id: string; space_name: string; space_type: string; space_label: string | null; created_at: Date }>; next_cursor: string | null }> {
  const { user, q, filters = {}, cursor, limit } = i;
  const words = q.trim();
  const readableSpace = or(isNotNull(spaceMembers.id), unjoinedPublicSpaceReadableSql(user.id));
  const conditions: any[] = [
    eq(messages.org_id, user.org_id),
    eq(messages.is_deleted, false),
    isConversationMessageSql(messages.metadata),
    isNotHiddenMessageSql(messages.metadata),
    ...(words || !hasMessageFilter(filters) ? [messageSearchMatch(words)] : []),
    ...await messageFilterConditions(user, filters),
  ];
  if (cursor) conditions.push(sql`(${messages.created_at}, ${messages.id}) < (${cursor.at}::timestamp, ${cursor.id})`);

  const rows = await db.select({
    id: messages.id, content: messages.content,
    user_name: users.name, user_kind: users.kind, space_id: messages.space_id,
    space_name: spaces.name, space_type: spaces.type, space_label: directChatLabelSql(user),
    created_at: messages.created_at,
    cursor_at: sql<string>`to_char(${messages.created_at}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
  })
    .from(messages)
    .innerJoin(users, eq(messages.user_id, users.id))
    .innerJoin(spaces, eq(messages.space_id, spaces.id))
    .leftJoin(spaceMembers, and(
      eq(messages.space_id, spaceMembers.space_id),
      eq(spaceMembers.user_id, user.id),
    ))
    .where(and(...conditions, readableSpace))
    .orderBy(desc(messages.created_at), desc(messages.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const next_cursor = rows.length > limit && last ? encodeMessageCursor({ at: last.cursor_at, id: last.id }) : null;
  return { messages: page.map(({ cursor_at: _cursor, ...row }) => row), next_cursor };
}

/**
 * The documents group of GET /api/search (a temporary group until H2's
 * search, F15), which the command palette lists: the documents `userId` can
 * open (lib/document-access.ts), documents shared only with them included,
 * whose text matches `q` (full text over search_vector) or whose title
 * contains it. The access check holds for both matches, and a deleted
 * document never matches. A title that starts with `q` comes first, then
 * the full-text rank, then the newest. `q` is trimmed, and the title match
 * ignores case and matches `%`, `_` and `\` as themselves. Exported for its
 * planning-memory test (document-access-planning-db.test.ts).
 */
export function searchRouteDocumentsQuery(i: { orgId: string; userId: string; q: string; limit?: number }) {
  const words = i.q.trim();
  const tsQuery = sql`websearch_to_tsquery('simple', ${words})`;
  const like = escapeSearchLike(words);
  // A blank query matches no title: `%%` would match them all.
  const matches = words
    ? or(sql`${documents.search_vector} @@ ${tsQuery}`, ilike(documents.title, `%${like}%`))
    : sql`${documents.search_vector} @@ ${tsQuery}`;
  return db.select({
    id: documents.id, kind: documents.kind, title: documents.title, icon: documents.icon, drive_id: documents.drive_id, updated_at: documents.updated_at,
  }).from(documents)
    .where(and(
      eq(documents.org_id, i.orgId),
      visibleDocumentCondition(i.userId, i.orgId),
      visibleDocumentKindCondition(),
      matches,
    ))
    .orderBy(
      sql`(${documents.title} ILIKE ${`${like}%`}) DESC`,
      sql`ts_rank(${documents.search_vector}, ${tsQuery}) DESC NULLS LAST`,
      desc(documents.updated_at),
      documents.id,
    )
    .limit(i.limit ?? 8);
}

/**
 * The people group of GET /api/search: active members only (a removed member
 * is not listed). A guest finds only the people who share a space with them,
 * by name only, and sees no email address but their own
 * (lib/people-visibility.ts).
 *
 * One statement. The caller's view is read live inside it
 * (fullWorkspaceViewSql: their active org_members role here, or the agent
 * fallback with no membership), once, in a WITH query; never from the
 * session or token, and never kept between requests. It is the same rule as
 * `peopleViewer`, without a separate lookup first.
 *
 * The statement is the old full-view select and the old guest select, each
 * exactly as before with its own LIMIT 5, joined by UNION ALL. Each is gated
 * by the live view (true for one, false for the other, never null), so only
 * one of them reads rows. A gate that reads no table is a one-time check, so
 * PostgreSQL plans each select as it planned it before and the five people
 * come back in the same order.
 */
export function searchPeopleGroupStatement(i: { orgId: string; userId: string; q: string }): SQL {
  const pattern = `%${escapeSearchLike(i.q)}%`;
  const fullView = sql`(SELECT full_view FROM search_people_viewer)`;
  // The two views. Which one applies comes only from the live gate above.
  const fullViewer: PeopleViewer = { orgId: i.orgId, userId: i.userId, guest: false };
  const guestViewer: PeopleViewer = { orgId: i.orgId, userId: i.userId, guest: true };
  const select = (viewer: PeopleViewer, gate: SQL) => db.select({
    id: users.id, name: users.name,
    email: sql<string | null>`${visibleEmailSql(viewer, users.id, users.email)}`.as('email'),
    avatar_url: users.avatar_url,
  })
    .from(users)
    .innerJoin(orgMembers, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, i.orgId),
      eq(orgMembers.is_active, true),
      visibleLiveMemberForOrg(orgMembers.org_id),
      personVisibleSql(viewer, users.id),
      viewer.guest ? ilike(users.name, pattern) : or(ilike(users.name, pattern), ilike(users.email, pattern)),
      gate,
    ))
    .limit(5);
  return sql`WITH search_people_viewer AS (SELECT ${fullWorkspaceViewSql(i.userId, sql`${i.orgId}`)} AS full_view)
    (${select(fullViewer, sql`${fullView}`)}) UNION ALL (${select(guestViewer, sql`NOT ${fullView}`)})`;
}

type SearchPerson = { id: string; name: string; email: string | null; avatar_url: string | null };

/** The people group of GET /api/search (searchPeopleGroupStatement), as rows. */
export async function searchPeopleGroup(i: { orgId: string; userId: string; q: string }): Promise<SearchPerson[]> {
  const result = await db.execute(searchPeopleGroupStatement(i));
  return ((result as unknown as { rows?: SearchPerson[] }).rows ?? []).map((row) => ({
    id: row.id, name: row.name, email: row.email, avatar_url: row.avatar_url,
  }));
}

const FILTERS_REFUSED = {
  error: 'Filters must be ids, dates (after and before: YYYY-MM-DD) and a time zone', code: 'VALIDATION_ERROR',
} as const;

/**
 * Runs reads at most `size` at a time, in the order they were asked for; a
 * finished read hands its turn straight to the next one waiting.
 */
export function boundedReads(size: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(read: () => Promise<T>): Promise<T> {
    if (running < size) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await read();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

// GET /api/search/messages?q=&cursor=&limit= — more of the messages group: the page after `cursor`
// (GET /api/search's messages_next_cursor, or this route's next_cursor), `limit` messages (default
// MESSAGE_SEARCH_PAGE_DEFAULT, at most MESSAGE_SEARCH_PAGE_MAX), with the same rules and filters.
// The filters (messageFiltersSchema) are author_id, space_id, after and before (days, in tz), date_from and date_to
// (instants). With one set, q may be blank: every message they leave is listed.
searchRoutes.get('/messages', async (c) => {
  try {
    const user = c.get('user');
    const q = c.req.query('q') || '';
    const parsed = messageFiltersSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json(FILTERS_REFUSED, 400);
    if (!q.trim() && !hasMessageFilter(parsed.data)) return c.json({ messages: [], next_cursor: null });
    // Postgres text can't hold NUL.
    if (q.includes('\u0000')) return c.json({ error: 'q is not valid', code: 'VALIDATION_ERROR' }, 400);
    const rawLimit = c.req.query('limit');
    let limit = MESSAGE_SEARCH_PAGE_DEFAULT;
    if (rawLimit !== undefined) {
      if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MESSAGE_SEARCH_PAGE_MAX) {
        return c.json({ error: `limit must be a whole number from 1 to ${MESSAGE_SEARCH_PAGE_MAX}`, code: 'VALIDATION_ERROR' }, 400);
      }
      limit = Number(rawLimit);
    }
    const rawCursor = c.req.query('cursor');
    const cursor = rawCursor ? decodeMessageCursor(rawCursor) : null;
    if (rawCursor && !cursor) return c.json({ error: 'cursor is not valid', code: 'VALIDATION_ERROR' }, 400);
    return c.json(await searchMessagesPage({ user, q, filters: parsed.data, cursor, limit }));
  } catch (err) {
    console.error('Message search error:');
    return c.json({ error: 'Search failed', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/search/suggestions?kind=from|in&q= — the people or rooms to offer for a message filter: only those the
// caller can see, at most SUGGESTION_LIMIT, the best fit first (lib/message-search-filters.ts).
searchRoutes.get('/suggestions', async (c) => {
  try {
    const parsed = suggestionQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'kind must be from or in, and q at most 200 characters', code: 'VALIDATION_ERROR' }, 400);
    return c.json({ items: await filterSuggestions(c.get('user'), parsed.data) });
  } catch {
    console.error('Search suggestions error:');
    return c.json({ error: 'Suggestions failed', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/search?q=query — search across all types. With a message filter set (as GET /api/search/messages takes
// them) only messages are searched, and q may be blank.
searchRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const q = c.req.query('q') || '';

    const parsed = messageFiltersSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json(FILTERS_REFUSED, 400);
    const filtered = hasMessageFilter(parsed.data);
    const nothing = {
      spaces: [], tasks: [], people: [], messages: [], tags: [], documents: [], notes: [],
      wiki: [], privateNotes: [], decisions: [], modules: [], files: [],
    };

    if (!q.trim() && !filtered) return c.json(nothing);
    // Postgres text can't hold NUL.
    if (q.includes('\u0000')) return c.json({ error: 'q is not valid', code: 'VALIDATION_ERROR' }, 400);

    // `%`, `_` and `\` in q match themselves (lib/search-like.ts).
    const pattern = `%${escapeSearchLike(q)}%`;

    if (filtered) {
      const page = await searchMessagesPage({ user, q, filters: parsed.data, limit: MESSAGE_SEARCH_FIRST_PAGE });
      return c.json({ ...nothing, messages: page.messages, messages_next_cursor: page.next_cursor });
    }

    // Every check has passed: from here on the request reads. The knowledge
    // groups' query embedding is asked for first, so that the provider's
    // round trip overlaps the reads below. It is the one request
    // retrieveContext would make itself (same text, same workspace; none for
    // a query too short to search) and holds no database connection while it
    // waits. If the request fails before retrieveContext uses it, it is dropped.
    const knowledgeTypes: Array<'wiki' | 'notes' | 'decisions'> = ['wiki', 'notes', 'decisions'];
    const embedding = startContextEmbedding({ query: q, org_id: user.org_id, types: knowledgeTypes, hybrid: true });
    // The groups below read at most two at a time when the knowledge groups
    // search (they read three at once before), and one at a time otherwise
    // (they never read at once then). The embedding takes one of the two
    // turns until it is in: its workspace settings read is the one database
    // read it makes, before the round trip.
    const read = boundedReads(contextQuerySearches(q) ? 2 : 1);
    const embeddingTurn = embedding ? read(() => embedding.vector.then(() => undefined, () => undefined)) : Promise.resolve();

    // Knowledge groups: wiki, notes (private), decisions. One retrieveContext
    // call for all three knowledge types. The gateway handles hybrid FTS +
    // pgvector ranking internally; its reads share the turns above.
    const knowledgeRead: Promise<ContextResult[]> = retrieveContext({
      query: q,
      org_id: user.org_id,
      user_id: user.id,
      types: knowledgeTypes,
      limit: 5,
      hybrid: true,
      embedding,
      run_read: read,
    }).catch(() => []);

    // Search spaces
    // Spaces and messages the caller may read: spaces they are in, and public
    // spaces a member of the workspace (never a guest) may read before joining.
    const readableSpace = or(isNotNull(spaceMembers.id), unjoinedPublicSpaceReadableSql(user.id));

    // A direct chat is found by, and shown under, the names of the other people
    // in it (`label`), after the channels, so it takes no channel's place.
    // Found by somebody who is gone from it, it shows the names it was made with.
    const label = directChatLabelSql(user);
    const former = formerDirectChatLabelSql(user);
    const spacesRead = read(() => db.select({
      id: spaces.id, name: spaces.name, type: spaces.type,
      label: sql<string | null>`CASE WHEN ${label} ILIKE ${pattern} THEN ${label} ELSE COALESCE(${former}, ${label}) END`,
    })
      .from(spaces)
      .leftJoin(spaceMembers, and(
        eq(spaces.id, spaceMembers.space_id),
        eq(spaceMembers.user_id, user.id),
      ))
      .where(and(eq(spaces.org_id, user.org_id), eq(spaces.is_archived, false), readableSpace,
        sql`CASE WHEN ${isDirectChatSql} THEN (${label} ILIKE ${pattern} OR COALESCE(${former} ILIKE ${pattern}, false)) ELSE ${spaces.name} ILIKE ${pattern} END`))
      .orderBy(isDirectChatSql, sql`COALESCE(${label}, ${spaces.name})`, spaces.id)
      .limit(5));

    // Search tasks (by title or prefix-number)
    const tasksRead = read(async () => {
      // Tasks in deleted or archived projects are not found here.
      const baseConditions: SQL[] = [
        eq(tasks.org_id, user.org_id),
        eq(tasks.is_deleted, false),
        liveProjectSql(),
        visibleTaskCondition(user.id, user.org_id),
      ];
      const selectTasks = (extra: SQL[], orderBy: SQL[] = [desc(tasks.updated_at)]) => db.select({
        id: tasks.id, number: tasks.number, title: tasks.title,
        status: tasks.status, priority: tasks.priority,
        project_prefix: projects.prefix, project_name: projects.name,
      })
        .from(tasks)
        .innerJoin(projects, and(eq(tasks.project_id, projects.id), eq(projects.org_id, user.org_id)))
        .where(and(...baseConditions, ...extra))
        .orderBy(...orderBy)
        .limit(5);
      // Only live, visible projects resolve as keys so archived, deleted or hidden ones never suppress titles.
      const lookupProjects = (prefixes: string[]) => db.select({ id: projects.id, prefix: projects.prefix })
        .from(projects)
        .where(and(
          eq(projects.org_id, user.org_id),
          prefixes.length === 1 ? eq(projects.prefix, prefixes[0]!) : inArray(projects.prefix, prefixes),
          liveProjectSql(),
          // A guest's prefix lookup finds only connected projects (lib/project-visibility.ts).
          visibleProjectSql(user.id),
        ));
      const parseTaskNumber = (digits: string): number | null => {
        const trimmed = digits.replace(/^0+/, '');
        if (!trimmed || trimmed.length > 10) return null;
        const num = Number(trimmed);
        return Number.isSafeInteger(num) && num >= 1 && num <= 2_147_483_647 ? num : null;
      };
      const appendTitleHits = async (keyRows: Awaited<ReturnType<typeof selectTasks>>) => {
        const titleRows = await selectTasks([
          ilike(tasks.title, pattern),
          ...(keyRows.length > 0 ? [notInArray(tasks.id, keyRows.map((row) => row.id))] : []),
        ]);
        return [...keyRows, ...titleRows];
      };

      const hyphenMatch = q.match(/^([A-Z0-9]+)-(\d*)$/i);
      let rows: Awaited<ReturnType<typeof selectTasks>>;
      if (hyphenMatch) {
        const prefix = hyphenMatch[1]!.toUpperCase();
        const digits = hyphenMatch[2]!;
        const num = digits ? parseTaskNumber(digits) : null;
        if (digits && num === null) {
          rows = await selectTasks([ilike(tasks.title, pattern)]);
        } else {
          const [proj] = await lookupProjects([prefix]);
          rows = proj
            ? await selectTasks(num !== null ? [eq(tasks.project_id, proj.id), eq(tasks.number, num)] : [eq(tasks.project_id, proj.id)])
            : await selectTasks([ilike(tasks.title, pattern)]);
        }
      } else if (/^[A-Z0-9]+$/i.test(q)) {
        const upper = q.toUpperCase();
        const compactMatch = upper.match(/^([A-Z0-9]*[A-Z])(\d+)$/);
        const compactPrefix = compactMatch?.[1] ?? null;
        const compactNum = compactMatch ? parseTaskNumber(compactMatch[2]!) : null;
        const prefixes = compactPrefix && compactNum !== null && compactPrefix !== upper ? [upper, compactPrefix] : [upper];
        const matched = await lookupProjects(prefixes);
        const bareProj = matched.find((p) => p.prefix === upper);
        const compactProj = compactPrefix && compactNum !== null ? matched.find((p) => p.prefix === compactPrefix) : undefined;

        if (bareProj && compactProj && compactNum !== null) {
          const exactCompact = and(eq(tasks.project_id, compactProj.id), eq(tasks.number, compactNum))!;
          const keyRows = await selectTasks(
            [or(exactCompact, eq(tasks.project_id, bareProj.id))!],
            [sql`CASE WHEN ${exactCompact} THEN 0 ELSE 1 END`, desc(tasks.updated_at)],
          );
          rows = await appendTitleHits(keyRows);
        } else if (bareProj) {
          rows = await appendTitleHits(await selectTasks([eq(tasks.project_id, bareProj.id)]));
        } else if (compactProj && compactNum !== null) {
          rows = await selectTasks([eq(tasks.project_id, compactProj.id), eq(tasks.number, compactNum)]);
        } else {
          rows = await selectTasks([ilike(tasks.title, pattern)]);
        }
      } else {
        rows = await selectTasks([ilike(tasks.title, pattern)]);
      }

      return withAdditionalAssignees(rows, { orgId: user.org_id, userId: user.id, context: c });
    });

    // Search people (searchPeopleGroup).
    const peopleRead = read(() => searchPeopleGroup({ orgId: user.org_id, userId: user.id, q }));

    // Search messages: the first page;
    // GET /api/search/messages?cursor=messages_next_cursor lists the rest.
    const messagesRead = read(() => searchMessagesPage({
      user, q, limit: MESSAGE_SEARCH_FIRST_PAGE,
    }));

    // Search tags (by name, only if query starts with # or matches tag names)
    const tagQuery = q.startsWith('#') ? q.slice(1) : q;
    const tagsRead = read(async () => {
      const pattern = `%${escapeSearchLike(tagQuery)}%`;
      const matching = and(eq(tags.org_id, user.org_id), ilike(tags.name, pattern));
      // One row, when the workspace has tags: the ones found, or for a guest what kinds of item its tags are on, whatever was asked.
      const [first] = await db.select({
        answer: sql<{ found: Array<{ id: string; name: string; color: string | null }>; kinds?: never } | { found?: never; kinds: string[] }>`
          CASE WHEN ${fullWorkspaceViewSql(user.id, sql`${user.org_id}`)}
          THEN json_build_object('found', (SELECT coalesce(json_agg(hit), '[]'::json)
            FROM (SELECT ${tags.id}, ${tags.name}, ${tags.color} FROM ${tags} WHERE ${matching} LIMIT 5) hit))
          ELSE json_build_object('kinds', ARRAY(SELECT DISTINCT used.entity_type::text FROM entity_tags used WHERE used.org_id = ${user.org_id})) END`,
      }).from(tags).where(eq(tags.org_id, user.org_id)).limit(1);
      if (!first) return [];
      if (first.answer.found) return first.answer.found;
      // A guest finds only tags on something they can see, by name: the order they were made in would tell which was there before.
      const told = await tagIdsToldToGuest(user, first.answer.kinds);
      return told.length === 0 ? [] : (await db.select({ id: tags.id, name: tags.name, color: tags.color }).from(tags)
        .where(and(matching, inArray(tags.id, told))).orderBy(tags.name).limit(5)).map(tagForGuest);
    });

    // Documents (searchRouteDocumentsQuery). `notes` stays, empty, for
    // clients that still read it.
    const documentsRead = read(() => searchRouteDocumentsQuery({ orgId: user.org_id, userId: user.id, q }));

    const modulesRead = read(async () => searchModuleRecords(
      humanModuleActor({
        orgId: user.org_id,
        userId: user.id,
        role: user.role ?? 'member',
        source: 'rest',
      }),
      { query: q, limit: 5 },
    ));

    // Files in drives, by name (lib/drive-files.ts).
    const filesRead = read(() => searchDriveFiles(user, q));

    // Every read is finished before the answer (or the error) goes out. A
    // failed group fails the request, the first in the order they used to
    // run, as before; the others are dropped.
    for (const outcome of await Promise.allSettled([
      spacesRead, tasksRead, peopleRead, messagesRead, tagsRead, documentsRead, knowledgeRead, modulesRead, filesRead, embeddingTurn,
    ])) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }
    const spaceResults = await spacesRead;
    const taskResults = await tasksRead;
    const peopleResults = await peopleRead;
    const messagePage = await messagesRead;
    const tagResults = await tagsRead;
    const documentResults = await documentsRead;
    const knowledgeResults = await knowledgeRead;
    const moduleSearch = await modulesRead;

    // Split by source_type into three display groups.
    const wikiGroup = knowledgeResults
      .filter((r) => r.source_type === 'wiki_page')
      .map((r) => ({
        id: r.source_id,
        title: r.title,
        summary: (r.metadata?.summary as string | null) ?? null,
        slug: (r.metadata?.slug as string | null) ?? null,
        type: (r.metadata?.type as string | null) ?? null,
        source_id: r.source_id,
      }));

    // The notes group of Knowledge reads documents since the move (F15).
    const notesGroup = knowledgeResults
      .filter((r) => r.source_type === 'document')
      .map((r) => ({
        id: r.source_id,
        title: r.title,
        summary: r.content ? truncatePlainText(r.content, 120) : null,
        source_id: r.source_id,
        url: `/d/${r.source_id}`,
      }));

    const decisionsGroup = knowledgeResults
      .filter((r) => r.source_type === 'decision')
      .map((r) => ({
        id: r.source_id,
        title: r.title,
        summary: (r.metadata?.summary as string | null) ?? null,
        slug: (r.metadata?.slug as string | null) ?? null,
        source_id: r.source_id,
      }));

    const moduleGroup = moduleSearch.items.map((item) => ({
      id: item.resource_id,
      type: 'module_record' as const,
      title: item.title,
      snippet: item.snippet ?? item.subtitle,
      url: item.url,
      module_slug: item.module_slug,
      module_name: item.module_name,
      collection_key: item.collection_key,
      collection_name: item.collection_name,
      updated_at: item.updated_at,
      score: item.score,
    }));

    return c.json({
      spaces: spaceResults,
      tasks: taskResults,
      people: peopleResults,
      messages: messagePage.messages,
      messages_next_cursor: messagePage.next_cursor,
      tags: tagResults,
      documents: documentResults.map((row) => ({ ...row, url: `/d/${row.id}` })),
      notes: [],
      wiki: wikiGroup,
      privateNotes: notesGroup,
      decisions: decisionsGroup,
      modules: moduleGroup,
      files: await filesRead,
      search_diagnostics: {
        modules: moduleSearch.diagnostic ?? { source: 'modules', status: 'ready' },
      },
    });
  } catch (err) {
    console.error('Search error:');
    return c.json({ error: 'Search failed', code: 'INTERNAL_ERROR' }, 500);
  }
});
