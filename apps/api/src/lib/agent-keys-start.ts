/**
 * An agent's key belongs to the membership of the person who made it: it ends
 * when they leave the workspace or become a guest (lib/agent-ownership.ts).
 * The server checks this once at every start, before it listens, and ends what
 * is left over the same way. Usually there is nothing to do.
 *
 * Only a known maker counts, and only a person: a key without a maker, or one
 * made by an agent or system account, stays. So does a personal connection.
 * The agents stay on; an owner or admin makes them a new key on their page.
 *
 * Each workspace is one transaction: all of it or none. A second server
 * starting at the same time waits and then finds nothing. If the check can't be
 * finished in a few tries and two minutes, this throws and the server does not
 * listen; what a finished workspace ended stays ended. Once the time is over
 * nothing more is ended, also by a transaction that is still open then.
 * A paused start writes nothing (lib/paused-start.ts).
 */
import { sql } from 'drizzle-orm';
import { agentChannelTokens, agentEmployees, agentWebhooks, apiKeys, auditLog, mcpTokens, orgMembers, users } from '@deft/db/schema';
import type { AgentManagementTx } from './agent-management.js';
import { agentsHoldingKeysOf, endAgentKeysMadeByInTx } from './agent-ownership.js';
import { lockAffectedAgentsInTx } from './agent-stopped-work.js';
import { db } from './db.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { logNumber } from './log-metadata.js';
import { lockMembership } from './membership-guard.js';
import { isPausedStart } from './paused-start.js';

/** Live agent keys whose maker is a person with no membership here, or a guest's. `endAgentKeysMadeByInTx` ends each of them. */
async function keysLeftOver(tx: AgentManagementTx, orgIds?: readonly string[]) {
  const sameKey = (table: typeof apiKeys | typeof mcpTokens, hash: typeof apiKeys.key_hash | typeof mcpTokens.token_hash) => sql`
    select ${table.org_id}, ${table.agent_employee_id}, ${table.created_by} from ${table}
    join ${agentEmployees} on ${agentEmployees.org_id} = ${table.org_id} and ${agentEmployees.id} = ${table.agent_employee_id}
      and ${agentEmployees.mcp_token_hash} = ${hash} and ${agentEmployees.runtime_kind} <> ${DEFTY_SYSTEM_RUNTIME_KIND}`;
  const { rows } = await tx.execute(sql`
    select live.org_id, live.agent_id, live.maker_id from (
      select ${mcpTokens.org_id} as org_id, ${mcpTokens.agent_employee_id} as agent_id, ${mcpTokens.created_by} as maker_id from ${mcpTokens}
        where ${mcpTokens.agent_employee_id} is not null and ${mcpTokens.revoked_at} is null
      union select ${apiKeys.org_id}, ${apiKeys.agent_employee_id}, ${apiKeys.created_by} from ${apiKeys}
        where ${apiKeys.agent_employee_id} is not null and ${apiKeys.is_active}
      union select ${agentChannelTokens.org_id}, ${agentChannelTokens.agent_employee_id}, ${agentChannelTokens.created_by} from ${agentChannelTokens}
        where ${agentChannelTokens.is_active}
      union select ${agentWebhooks.org_id}, ${agentWebhooks.agent_employee_id}, ${agentWebhooks.created_by} from ${agentWebhooks}
        where ${agentWebhooks.enabled}
      union ${sameKey(apiKeys, apiKeys.key_hash)}
      union ${sameKey(mcpTokens, mcpTokens.token_hash)}
    ) live join ${users} on ${users.id} = live.maker_id and ${users.kind} = 'human'
    where ${orgIds ? sql`live.org_id in (${sql.join(orgIds.map((id) => sql`${id}`), sql`, `)})` : sql`true`}
      and not exists (select 1 from ${orgMembers} where ${orgMembers.org_id} = live.org_id
        and ${orgMembers.user_id} = live.maker_id and ${orgMembers.is_active} and ${orgMembers.role} <> 'guest')
    order by live.org_id, live.maker_id, live.agent_id`);
  return rows as Array<{ org_id: string; agent_id: string; maker_id: string }>;
}

/** A transaction that gives up on a lock instead of waiting without end. The pool already bounds each statement. */
const bounded = <T>(lockWaitMs: number, work: (tx: AgentManagementTx) => Promise<T>) => db.transaction(async (tx) => {
  await tx.execute(sql`select set_config('lock_timeout', ${String(lockWaitMs)}, true)`);
  return work(tx);
});

/** Ends them in one workspace. Lock order as in a removal: the makers, then the agents, then the keys. */
const endInWorkspace = (orgId: string, lockWaitMs: number, inTime: () => void) => bounded(lockWaitMs, async (tx) => {
  const makers = new Set((await keysLeftOver(tx, [orgId])).map((key) => key.maker_id));
  for (const maker of makers) await lockMembership(tx, { orgId, targetUserId: maker });
  // Under the locks: someone may have come back, or another server was first.
  const found = (await keysLeftOver(tx, [orgId])).filter((key) => makers.has(key.maker_id));
  await lockAffectedAgentsInTx(tx, { orgId, employeeIds: [...new Set(found.map((key) => key.agent_id))] });
  // Under the agents' locks too: a key may have been replaced meanwhile.
  const keys = found.length === 0 ? [] : (await keysLeftOver(tx, [orgId])).filter((key) => makers.has(key.maker_id));
  if (keys.length === 0) return 0;
  const agentIds = [...new Set(keys.map((key) => key.agent_id))].sort();
  const makerIds = [...new Set(keys.map((key) => key.maker_id))];
  const at = new Date();
  for (const memberId of makerIds) {
    await endAgentKeysMadeByInTx(tx, { orgId, memberId, at, held: await agentsHoldingKeysOf(tx, orgId, memberId) });
  }
  await tx.insert(auditLog).values({
    org_id: orgId, actor_type: 'system', actor_id: 'startup', action: 'agent_employee.keys_ended', entity_type: 'org', entity_id: orgId,
    metadata: { reason: 'maker_not_a_member', agent_employee_ids: agentIds, maker_user_ids: makerIds },
  });
  inTime();
  return agentIds.length;
});

type Options = { orgIds?: readonly string[]; tries?: number; lockWaitMs?: number; limitMs?: number };

/** `inTime` throws once the time for the check is over. */
async function endLeftOverKeys({ orgIds: only, tries = 4, lockWaitMs = 10_000 }: Options, inTime: () => void): Promise<number> {
  let agents = 0;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const orgIds = [...new Set((await bounded(lockWaitMs, (tx) => keysLeftOver(tx, only))).map((key) => key.org_id))];
      for (const orgId of orgIds) {
        inTime();
        agents += await endInWorkspace(orgId, lockWaitMs, inTime);
      }
      return agents;
    } catch (error) {
      inTime();
      if (attempt >= tries) throw error;
      console.warn(`[startup] The check of agent keys failed (attempt ${logNumber(attempt)}); trying again`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      inTime();
    }
  }
}

/** Every workspace by default (the options are for tests). Returns how many agents had a key end. */
export async function endLeftOverAgentKeysBeforeListen(options: Options = {}): Promise<number> {
  if (isPausedStart() || options.orgIds?.length === 0) return 0;
  const tooLong = new Error('The check took too long');
  let over = false;
  const inTime = () => { if (over) throw tooLong; };
  let timer: NodeJS.Timeout | undefined;
  try {
    // Also when the database takes the connection and then never answers.
    const agents = await Promise.race([endLeftOverKeys(options, inTime), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { over = true; reject(tooLong); }, options.limitMs ?? 120_000);
    })]);
    if (agents > 0) console.log(`[startup] Ended keys of ${logNumber(agents)} agent(s): the person who made them is no longer a member`);
    return agents;
  } catch (cause) {
    // Fixed words: a database error's text can carry the values of a query.
    console.error('[startup] The check of agent keys could not finish, so the server does not listen. See that the database answers and nothing holds a long lock, then start again.');
    throw new Error('The check of agent keys could not finish', { cause });
  } finally {
    clearTimeout(timer);
  }
}
