import { sql, type SQL } from 'drizzle-orm';
import { spaceMembers, spaces, users } from '@deft/db/schema';
import { visibleLiveMemberForOrg } from './member-visibility.js';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';

type Reader = { id: string; org_id: string };

/** The row of `spaces` is a conversation of two or a group message. */
export const isDirectChatSql = sql`${spaces.type} IN ('dm', 'group_dm')`;

/**
 * The name of `users` in a direct chat of `reader`, also of somebody who left
 * the workspace and of a paused agent. A guest is told a paused agent's name
 * only where it is a whole name in the chat's stored name: its list of people leaves it out.
 */
export function directChatPersonNameSql(reader: Reader): SQL<string> {
  return sql<string>`CASE WHEN ${visibleLiveMemberForOrg(reader.org_id)} OR ${fullWorkspaceViewSql(reader.id, sql`${reader.org_id}`)}
    OR strpos(', ' || ${spaces.name} || ', ', ', ' || ${users.name} || ', ') > 0 THEN ${users.name} ELSE 'Someone' END`;
}

/**
 * What `reader` calls the direct chat in the row of `spaces`: the other people
 * in it, left out by id and never by name, or the reader where nobody else is.
 * Null for a channel. (A direct chat is stored under everyone's names, the
 * reader's too, as they were when it was made.)
 */
export function directChatLabelSql(reader: Reader): SQL<string | null> {
  return sql<string | null>`CASE WHEN ${isDirectChatSql} THEN COALESCE(
    (SELECT string_agg(${directChatPersonNameSql(reader)}, ', ' ORDER BY ${spaceMembers.joined_at}, ${spaceMembers.id})
      FROM ${spaceMembers} JOIN ${users} ON ${users.id} = ${spaceMembers.user_id}
      WHERE ${spaceMembers.space_id} = ${spaces.id} AND ${spaceMembers.user_id} <> ${reader.id}),
    (SELECT ${users.name} FROM ${users} WHERE ${users.id} = ${reader.id})) END`;
}
