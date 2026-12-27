// Which linked agents of a team a caller is given by name.
import { sql, type SQL } from 'drizzle-orm';
import { agentEmployees, teamResources } from '@deft/db/schema';
import { fullWorkspaceViewSql, personVisibleSql } from './people-visibility-sql.js';

/**
 * For a query over `team_resources`: false for a guest when it links an agent
 * that is in none of their rooms: it is left out as if it were not linked.
 * True for every other one and everyone else.
 */
export function linkedAgentNamedSql(userId: string, orgId: string): SQL {
  return sql`(${teamResources.resource_type}::text <> 'agent_employee' OR ${fullWorkspaceViewSql(userId, sql`${orgId}`)}
    OR EXISTS (SELECT 1 FROM ${agentEmployees} linked_agent WHERE linked_agent.id = ${teamResources.resource_id} AND linked_agent.org_id = ${orgId}
      AND ${personVisibleSql({ orgId, userId, guest: true }, sql`linked_agent.user_id`)}))`;
}
