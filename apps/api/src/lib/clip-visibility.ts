import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { clips, messages, projects, spaceMembers, spaces, tasks } from '@deft/db/schema';
import { visibleProjectSql } from './project-visibility.js';
import { unjoinedPublicSpaceReadableSql } from './space-visibility.js';
import { visibleTaskCondition } from './task-visibility.js';

// Who may use a voice or video clip: one rule for the clip routes, the tags on clips and the workspace export. It
// reads no setting and opens no connection, so the export's own process can use it.

/**
 * `member`: the caller is in the space (every write, and the default).
 * `read`: the caller is in the space, or is a member of the workspace (never
 * a guest) reading a public space before joining it.
 */
export type SpaceAccess = 'member' | 'read';

/** For a query or subquery that selects from `spaces`: the space is not archived and the caller has `access` to it. */
export function spaceAccessSql(userId: string, access: SpaceAccess): SQL {
  const member = sql`EXISTS (SELECT 1 FROM ${spaceMembers}
    WHERE ${spaceMembers.space_id} = ${spaces.id} AND ${spaceMembers.user_id} = ${userId})`;
  return access === 'read'
    ? sql`(${spaces.is_archived} = false AND (${member} OR ${unjoinedPublicSpaceReadableSql(userId)}))`
    : sql`(${spaces.is_archived} = false AND ${member})`;
}

/**
 * The clip access rule as one condition, for a query that selects from
 * `clips`. A clip follows the first of these it has: its chat message (which
 * must not be deleted), its space, then its context (space, thread, task or
 * project); a clip with none of them is its creator's. Lists and counts use
 * this condition directly, so their work does not grow with the number of
 * clips or spaces.
 */
export function accessibleClipSql(orgId: string, userId: string, access: SpaceAccess = 'member'): SQL {
  const message = (messageId: SQLWrapper) => sql`EXISTS (SELECT 1 FROM ${messages}
    INNER JOIN ${spaces} ON ${spaces.id} = ${messages.space_id} AND ${spaces.org_id} = ${orgId}
    WHERE ${messages.id} = ${messageId} AND ${messages.org_id} = ${orgId} AND ${messages.is_deleted} = false
      AND ${spaceAccessSql(userId, access)})`;
  const space = (spaceId: SQLWrapper) => sql`EXISTS (SELECT 1 FROM ${spaces}
    WHERE ${spaces.id} = ${spaceId} AND ${spaces.org_id} = ${orgId} AND ${spaceAccessSql(userId, access)})`;
  const task = sql`EXISTS (SELECT 1 FROM ${tasks}
    INNER JOIN ${projects} ON ${projects.id} = ${tasks.project_id}
    WHERE ${tasks.id} = ${clips.context_id} AND ${tasks.org_id} = ${orgId} AND ${tasks.is_deleted} = false
      AND ${projects.org_id} = ${orgId} AND ${projects.is_deleted} = false AND ${projects.is_archived} = false
      AND ${visibleTaskCondition(userId)!})`;
  const project = sql`EXISTS (SELECT 1 FROM ${projects}
    WHERE ${projects.id} = ${clips.context_id} AND ${projects.org_id} = ${orgId}
      AND ${projects.is_deleted} = false AND ${projects.is_archived} = false
      AND ${visibleProjectSql(userId)})`;
  return sql`(${clips.org_id} = ${orgId} AND ${clips.is_deleted} = false AND CASE
    WHEN ${clips.message_id} IS NOT NULL THEN ${message(clips.message_id)}
    WHEN ${clips.space_id} IS NOT NULL THEN ${space(clips.space_id)}
    WHEN ${clips.context_type} = 'space' THEN ${space(clips.context_id)}
    WHEN ${clips.context_type} = 'thread' THEN ${message(clips.context_id)}
    WHEN ${clips.context_type} = 'task' THEN ${task}
    WHEN ${clips.context_type} = 'project' THEN ${project}
    ELSE ${clips.created_by} = ${userId} END)`;
}
