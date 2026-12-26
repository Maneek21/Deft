// The filters of message search (routes/search.ts): a person, a room, and the
// first and last day in the reader's time zone; and the people and rooms
// suggested for them.
//
// A filter only ever narrows. What a reader may read stays decided by the
// search itself, so a room they can't read finds nothing, like a room that
// doesn't exist. A person they can't see (lib/people-visibility.ts) finds
// nothing either: otherwise a guest could tell who wrote in a room of theirs
// and left it.
import { and, asc, eq, ilike, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { agentEmployees, messages, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { visibleLiveMemberForOrg } from './member-visibility.js';
import { peopleViewer } from './people-visibility.js';
import { fullWorkspaceViewSql, personVisibleSql, sharedSpacePeopleSql } from './people-visibility-sql.js';
import { escapeSearchLike } from './search-like.js';
import { unjoinedPublicSpaceReadableSql } from './space-membership.js';
import { isValidTimezone, resolveViewerTimezone } from './task-dates.js';

type Reader = { id: string; org_id: string };

// ---------------------------------------------------------------------------
// Days

/** A real calendar day, written YYYY-MM-DD, in a year Postgres and Date both hold. */
function isCalendarDay(day: string): boolean {
  if (!/^[12]\d{3}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/**
 * The first instant of `day` (YYYY-MM-DD) in `zone`: midnight, or when the
 * clocks skip midnight that day, the moment they skip to. No zone is more
 * than 14 hours ahead of UTC or 12 behind, so it is searched for in between.
 */
export function startOfDay(day: string, zone: string): Date {
  const local = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const utc = Date.parse(`${day}T00:00:00Z`);
  let before = utc - 15 * 3_600_000;
  let from = utc + 15 * 3_600_000;
  while (from - before > 1) {
    const middle = Math.floor((before + from) / 2);
    if (local.format(middle) >= day) from = middle; else before = middle;
  }
  return new Date(from);
}

// ---------------------------------------------------------------------------
// Filters

// Postgres text can't hold NUL. An empty value is no filter, as before.
const filterId = z.string().max(200).refine((value) => !value.includes('\u0000')).optional();
// The years isCalendarDay takes. NaN, no date, is in none of them.
const instant = z.string().max(100).refine((value) => {
  const year = new Date(value).getUTCFullYear();
  return value === '' || (year >= 1000 && year <= 2999);
}).optional();
const calendarDay = z.string().refine(isCalendarDay).optional();

/**
 * The filters in a query string: `author_id`, `space_id`; `after` and
 * `before`, days that both count whole, in the zone `tz` (the reader's own
 * when it is left out); `date_from` and `date_to`, instants.
 */
export const messageFiltersSchema = z.object({
  author_id: filterId, space_id: filterId, date_from: instant, date_to: instant,
  after: calendarDay, before: calendarDay, tz: z.string().max(100).refine(isValidTimezone).optional(),
}).transform((query): MessageFilters => ({
  authorId: query.author_id, spaceId: query.space_id, dateFrom: query.date_from, dateTo: query.date_to,
  after: query.after, before: query.before, tz: query.tz,
}));
export type MessageFilters = {
  authorId?: string; spaceId?: string; dateFrom?: string; dateTo?: string; after?: string; before?: string; tz?: string;
};

/** Whether any filter is set. A time zone alone is none. */
export function hasMessageFilter({ tz: _tz, ...filters }: MessageFilters): boolean {
  return Object.values(filters).some(Boolean);
}

/** The filters as conditions on `messages`, read by `reader`. */
export async function messageFilterConditions(reader: Reader, filters: MessageFilters): Promise<SQL[]> {
  const conditions: SQL[] = [];
  if (filters.authorId) {
    conditions.push(eq(messages.user_id, filters.authorId));
    conditions.push(sql`(${messages.user_id} = ${reader.id} OR ${fullWorkspaceViewSql(reader.id, sql`${reader.org_id}`)}
      OR ${messages.user_id} IN (${sharedSpacePeopleSql({ orgId: reader.org_id, userId: reader.id })}))`);
  }
  if (filters.spaceId) conditions.push(eq(messages.space_id, filters.spaceId));
  if (filters.dateFrom) conditions.push(sql`${messages.created_at} >= ${new Date(filters.dateFrom).toISOString()}::timestamp`);
  if (filters.dateTo) conditions.push(sql`${messages.created_at} <= ${new Date(filters.dateTo).toISOString()}::timestamp`);
  if (filters.after || filters.before) {
    const zone = await resolveViewerTimezone({ requestedTz: filters.tz, userId: reader.id, orgId: reader.org_id });
    if (filters.after) conditions.push(sql`${messages.created_at} >= ${startOfDay(filters.after, zone).toISOString()}::timestamp`);
    if (filters.before) conditions.push(sql`${messages.created_at} < ${startOfDay(nextDay(filters.before), zone).toISOString()}::timestamp`);
  }
  return conditions;
}

// ---------------------------------------------------------------------------
// Suggestions

export const SUGGESTION_LIMIT = 8;

export const suggestionQuerySchema = z.object({
  kind: z.enum(['from', 'in']),
  q: z.string().max(200).refine((value) => !value.includes('\u0000')).default(''),
});

/**
 * A person or room for a filter. `detail` tells namesakes apart. `match` says
 * how the name fits what was typed: all of it, a whole word of it, or a part.
 */
export type FilterSuggestion = {
  id: string; name: string; kind: string; detail: string | null; match: 'exact' | 'word' | 'part';
};

const plain = (value: string) => value.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ');

function matchOf(typed: string, name: string, address: string | null = null): FilterSuggestion['match'] {
  if (plain(name) === typed || (address !== null && plain(address) === typed)) return 'exact';
  return plain(name).split(' ').includes(typed) ? 'word' : 'part';
}

/** Whole names first, then names with `typed` as a word, then names that begin with it, then by name. */
function bestFirst(name: SQL, typed: string): SQL[] {
  const like = escapeSearchLike(typed);
  return [
    sql`(lower(${name}) = ${typed}) DESC`, sql`(' ' || ${name} || ' ' ILIKE ${`% ${like} %`}) DESC`,
    sql`(${name} ILIKE ${`${like}%`}) DESC`, sql`lower(${name})`,
  ];
}

/**
 * The people the reader can see (active ones, as the people group of search)
 * whose name holds `q`; for someone who sees everyone's address, also by
 * address. A guest is shown a room they share instead of an address.
 */
async function suggestPeople(reader: Reader, q: string): Promise<FilterSuggestion[]> {
  const typed = plain(q.replace(/^@/, ''));
  const viewer = await peopleViewer(reader.org_id, reader.id);
  const pattern = `%${escapeSearchLike(typed)}%`;
  const rows = await db.select({
    id: users.id, name: users.name, kind: users.kind, email: users.email,
    slug: sql<string | null>`(SELECT ${agentEmployees.slug} FROM ${agentEmployees} WHERE ${agentEmployees.user_id} = ${users.id}
      AND ${agentEmployees.org_id} = ${reader.org_id} AND ${agentEmployees.is_active} = true AND ${agentEmployees.is_deleted} = false LIMIT 1)`,
    shared: viewer.guest ? sql<string[] | null>`(SELECT array_agg(shared_room.name ORDER BY shared_room.name) FROM ${spaces} shared_room
      JOIN ${spaceMembers} shared_mine ON shared_mine.space_id = shared_room.id AND shared_mine.user_id = ${reader.id}
      JOIN ${spaceMembers} shared_theirs ON shared_theirs.space_id = shared_room.id AND shared_theirs.user_id = ${users.id}
      WHERE shared_room.org_id = ${reader.org_id} AND shared_room.type IN ('public', 'private') AND shared_room.is_archived = false)`
      : sql<string[] | null>`NULL`,
  })
    .from(users)
    .innerJoin(orgMembers, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, reader.org_id), eq(orgMembers.is_active, true),
      visibleLiveMemberForOrg(orgMembers.org_id), personVisibleSql(viewer, users.id),
      viewer.guest ? ilike(users.name, pattern) : or(ilike(users.name, pattern), and(eq(users.kind, 'human'), ilike(users.email, pattern))),
    ))
    .orderBy(...bestFirst(sql`${users.name}`, typed), asc(users.id))
    .limit(SUGGESTION_LIMIT);
  return rows.map((row) => {
    const address = !viewer.guest && row.kind === 'human' ? row.email : null;
    const rooms = (row.shared ?? []).slice(0, 3).map((name) => `#${name}`).join(', ');
    const detail = row.kind === 'agent' ? (row.slug && !viewer.guest ? `@${row.slug}` : null) : address ?? (rooms ? `In ${rooms}` : null);
    return { id: row.id, name: row.name, kind: row.kind, detail, match: matchOf(typed, row.name, address) };
  });
}

/**
 * The rooms the reader can read (search's rule), direct messages left out,
 * whose name holds `q`, with how many people suggestPeople can show are in each.
 */
async function suggestRooms(reader: Reader, q: string): Promise<FilterSuggestion[]> {
  const typed = plain(q.replace(/^#/, ''));
  const rows = await db.select({
    id: spaces.id, name: spaces.name, type: spaces.type, created_at: spaces.created_at,
    people: sql<number>`(SELECT count(*)::int FROM ${spaceMembers} room_seat
      JOIN ${orgMembers} room_person ON room_person.user_id = room_seat.user_id AND room_person.org_id = ${reader.org_id} AND room_person.is_active = true
      JOIN ${users} ON ${users.id} = room_seat.user_id
      WHERE room_seat.space_id = ${spaces.id} AND ${visibleLiveMemberForOrg(reader.org_id)})`,
  })
    .from(spaces)
    .leftJoin(spaceMembers, and(eq(spaces.id, spaceMembers.space_id), eq(spaceMembers.user_id, reader.id)))
    .where(and(
      eq(spaces.org_id, reader.org_id), eq(spaces.is_archived, false), sql`${spaces.type} IN ('public', 'private')`,
      ilike(spaces.name, `%${escapeSearchLike(typed)}%`), or(isNotNull(spaceMembers.id), unjoinedPublicSpaceReadableSql(reader.id)),
    ))
    .orderBy(...bestFirst(sql`${spaces.name}`, typed), asc(spaces.id))
    .limit(SUGGESTION_LIMIT);
  return rows.map((row) => {
    const about = `${row.type === 'private' ? 'Private' : 'Public'} · ${row.people} ${row.people === 1 ? 'member' : 'members'}`;
    const namesake = rows.some((other) => other.id !== row.id && plain(other.name) === plain(row.name));
    return {
      id: row.id, name: row.name, kind: row.type, match: matchOf(typed, row.name),
      detail: namesake ? `${about} · made ${row.created_at.toISOString().slice(0, 10)}` : about,
    };
  });
}

export function filterSuggestions(reader: Reader, input: z.infer<typeof suggestionQuerySchema>): Promise<FilterSuggestion[]> {
  return input.kind === 'from' ? suggestPeople(reader, input.q) : suggestRooms(reader, input.q);
}
