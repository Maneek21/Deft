// Which teams, @groups, tags, task labels and skills a caller is given by name.
//
// Owners, admins, members and agents get every one of their workspace, as
// before. A guest gets only those of their own rooms:
//
// - a team they are in or lead, or whose room is one of theirs (a private
//   team only when they are in it or lead it, as for a member);
// - a group they are in, not one that somebody of their room is in: people
//   who work for several customers are in several groups;
// - a tag on something they can see;
// - a label on a task they can see;
// - a skill the workspace wrote when an agent in one of their rooms has it;
//   built-in skills are the same in every workspace.
//
// Any other one is hidden as if it did not exist: lists and searches leave it
// out, and by id it answers like a missing one. A name inside a message or a
// page the guest can read stays there.
//
// Take the caller from `peopleViewer` (their role in org_members, never a
// session's or token's claim). For anyone but a guest each condition is
// `true`, so their statements stay as they are.
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  agentEmployeeSkills, agentEmployees, icsSubscriptions, labels, skills, spaceMembers, spaces, tasks, taskLabels, teamMembers, teamResources, teams, userGroupMembers, userGroups,
} from '@deft/db/schema';
import { fullWorkspaceViewSql, personVisibleSql, type PeopleViewer } from './people-visibility-sql.js';
import { taskAliasColumns, visibleTaskSql } from './task-visibility.js';

const ALL = sql`true`;

/** The guest rule for a row of `teams`, without the role check. Never NULL. */
export function guestTeamSql(userId: string | SQLWrapper): SQL {
  return sql`(COALESCE(${teams.lead_user_id} = ${userId}, false)
    OR EXISTS (SELECT 1 FROM ${teamMembers} named_team_member
      WHERE named_team_member.team_id = ${teams.id} AND named_team_member.user_id = ${userId})
    OR EXISTS (SELECT 1 FROM ${spaceMembers} named_team_seat
      JOIN ${spaces} named_team_room ON named_team_room.id = named_team_seat.space_id AND named_team_room.org_id = ${teams.org_id}
      WHERE named_team_seat.space_id = ${teams.default_space_id} AND named_team_seat.user_id = ${userId}))`;
}

/** For a query over `teams`: the ones the caller may be told of. A private team's own rule comes on top. */
export function teamNamedSql(viewer: PeopleViewer): SQL {
  return viewer.guest ? guestTeamSql(viewer.userId) : ALL;
}

/**
 * For a query over `teams`: the id of the team's room. Null for a guest who
 * is in the team and not in its room. In plain names: a column would lose its
 * table in the list of a one-table select.
 */
export function teamRoomSql(viewer: PeopleViewer | null): SQL<string | null> {
  return viewer?.guest
    ? sql<string | null>`(SELECT seat.space_id FROM space_members seat WHERE seat.space_id = teams.default_space_id AND seat.user_id = ${viewer.userId} LIMIT 1)`
    : sql<string | null>`teams.default_space_id`;
}

/**
 * For a query over `team_resources`: false for a guest when it links an agent
 * that is in none of their rooms or a calendar feed that is not theirs: it is
 * left out as if it were not linked. True for every other one and everyone else.
 */
export function linkedAgentOrFeedNamedSql(userId: string, orgId: string): SQL {
  return sql`(${teamResources.resource_type}::text NOT IN ('agent_employee', 'calendar_feed') OR ${fullWorkspaceViewSql(userId, sql`${orgId}`)}
    OR ${teamResources.resource_type}::text = 'agent_employee' AND EXISTS (SELECT 1 FROM ${agentEmployees} linked_agent WHERE linked_agent.id = ${teamResources.resource_id} AND linked_agent.org_id = ${orgId}
      AND ${personVisibleSql({ orgId, userId, guest: true }, sql`linked_agent.user_id`)})
    OR ${teamResources.resource_type}::text = 'calendar_feed' AND EXISTS (SELECT 1 FROM ${icsSubscriptions} linked_feed WHERE linked_feed.id = ${teamResources.resource_id} AND linked_feed.org_id = ${orgId}
      AND linked_feed.user_id = ${userId}))`;
}

/** For a query over `user_groups`: the ones the caller may be told of. */
export function groupNamedSql(viewer: PeopleViewer): SQL {
  return viewer.guest ? sql`EXISTS (SELECT 1 FROM ${userGroupMembers} named_group_member
    WHERE named_group_member.group_id = ${userGroups.id} AND named_group_member.user_id = ${viewer.userId})` : ALL;
}

/** For a query over `labels` of the viewer's workspace: the ones the caller may be told of. */
export function labelNamedSql(viewer: PeopleViewer): SQL {
  return viewer.guest ? sql`${labels.id} IN (SELECT named_label_link.label_id FROM ${taskLabels} named_label_link
    JOIN ${tasks} named_label_task ON named_label_task.id = named_label_link.task_id
    WHERE named_label_task.org_id = ${viewer.orgId} AND named_label_task.is_deleted = false
      AND ${visibleTaskSql(viewer.userId, taskAliasColumns('named_label_task'), viewer.orgId)})` : ALL;
}

/**
 * For a query over `labels` by id, to put one on a task: also one that is on
 * no task at all. A guest may make a label, and it is on none until then.
 */
export function labelToAddSql(viewer: PeopleViewer): SQL {
  return viewer.guest ? sql`(NOT EXISTS (SELECT 1 FROM ${taskLabels} used_label WHERE used_label.label_id = ${labels.id})
    OR ${labelNamedSql(viewer)})` : ALL;
}

/** For a query over `skills`: the ones the caller may be told of. */
export function skillNamedSql(viewer: PeopleViewer): SQL {
  return viewer.guest ? sql`(${skills.org_id} IS NULL OR ${skills.id} IN (SELECT named_skill_link.skill_id FROM ${agentEmployeeSkills} named_skill_link
    JOIN ${agentEmployees} named_skill_agent ON named_skill_agent.id = named_skill_link.agent_employee_id
    WHERE named_skill_agent.org_id = ${viewer.orgId} AND named_skill_agent.is_deleted = false
      AND ${personVisibleSql(viewer, sql`named_skill_agent.user_id`)}))` : ALL;
}
