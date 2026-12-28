import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { spaceMembers, spaces, users } from '@deft/db/schema';
import { visibleLiveMemberForOrg } from './member-visibility.js';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';

type Reader = { id: string; org_id: string };

/** The row of `spaces` is a conversation of two or a group message. */
export const isDirectChatSql = sql`${spaces.type} IN ('dm', 'group_dm')`;

/**
 * Whether `reader` is told that `users` is in a direct chat of theirs. They
 * are, also of somebody who left the workspace. A guest is told of a paused or
 * deleted agent only where it is a whole name in the chat's stored name.
 */
export function directChatPersonToldSql(reader: Reader): SQL<boolean> {
  return sql<boolean>`(${visibleLiveMemberForOrg(reader.org_id)} OR ${fullWorkspaceViewSql(reader.id, sql`${reader.org_id}`)}
    OR strpos(', ' || ${spaces.name} || ', ', ', ' || ${users.name} || ', ') > 0)`;
}

/**
 * The names a direct chat is stored under, without one of the reader's own
 * (`own`). Only they still tell who was in it once somebody is removed from the
 * workspace, as their row in the chat goes too. The whole stored name where
 * `own` is not in it, also a group's title; null where it names nobody else.
 */
export function namedOthersSql(own: SQLWrapper): SQL<string | null> {
  const names = sql`(', ' || ${spaces.name} || ', ')`;
  const name = sql`(', ' || ${own} || ', ')`;
  return sql<string | null>`CASE WHEN strpos(${names}, ${name}) > 0
    THEN NULLIF(btrim(overlay(${names} PLACING ', ' FROM strpos(${names}, ${name}) FOR length(${name})), ', '), '')
    WHEN strpos(${spaces.name}, ', ') > 0 OR ${spaces.type} = 'group_dm' THEN ${spaces.name} END`;
}

/**
 * What `reader` calls the direct chat in the row of `spaces`: the other people
 * in it they are told of, left out by id and never by name; where there is
 * nobody, the names of those who were in it, or the reader. Null for a channel. (A direct chat is stored
 * under everyone's names, the reader's too, as they were when it was made.)
 */
export function directChatLabelSql(reader: Reader): SQL<string | null> {
  return sql<string | null>`CASE WHEN ${isDirectChatSql} THEN COALESCE(
    (SELECT string_agg(${users.name}, ', ' ORDER BY ${spaceMembers.joined_at}, ${spaceMembers.id})
      FROM ${spaceMembers} JOIN ${users} ON ${users.id} = ${spaceMembers.user_id}
      WHERE ${spaceMembers.space_id} = ${spaces.id} AND ${spaceMembers.user_id} <> ${reader.id} AND ${directChatPersonToldSql(reader)}),
    (SELECT COALESCE(${namedOthersSql(users.name)}, ${users.name}) FROM ${users} WHERE ${users.id} = ${reader.id})) END`;
}

/**
 * The names a direct chat was made with, the reader's own left out, where fewer
 * people are in it now: search finds it by somebody who is gone as well. Null
 * for any other row of `spaces`.
 */
export function formerDirectChatLabelSql(reader: Reader): SQL<string | null> {
  return sql<string | null>`CASE WHEN ${isDirectChatSql}
    AND cardinality(string_to_array(${spaces.name}, ', ')) > (SELECT count(*) FROM ${spaceMembers} WHERE ${spaceMembers.space_id} = ${spaces.id})
    THEN (SELECT ${namedOthersSql(users.name)} FROM ${users} WHERE ${users.id} = ${reader.id}) END`;
}
