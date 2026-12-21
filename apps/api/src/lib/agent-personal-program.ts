/**
 * The program people run on their own computer for their @claude or @codex
 * (packages/agent-bridge). It answers only the agent's owner, and one agent
 * runs in one window: the last start gets the work.
 */
import { and, eq, sql } from 'drizzle-orm';
import { agentChannelConnections, agentEmployees } from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';
import type { AgentChannelPrincipal } from './agent-channel.js';

/** Declared by that program at /connect, and by no other runtime. */
export const PERSONAL_PROGRAM_CAPABILITY = 'personal_program_v1';

/** A running program is heard at least every 20 seconds; after this it has gone. */
const STILL_RUNNING_MS = 45_000;

type AgentKey = Pick<AgentChannelPrincipal, 'org_id' | 'employee_id'>;

interface PersonalProgram {
  worker_id: string;
  since: string | null;
  running: boolean;
}

/** Whether `agent_channel_connections.metadata` is of a person's own program. */
export function isPersonalProgram(metadata: unknown): boolean {
  const capabilities = (metadata as { runtime_capabilities?: unknown } | null | undefined)?.runtime_capabilities;
  return Array.isArray(capabilities) && capabilities.includes(PERSONAL_PROGRAM_CAPABILITY);
}

/** The program that connected last, when it is a person's own. */
export async function personalProgramOf(agent: AgentKey, reader: Pick<typeof db, 'select'> = db): Promise<PersonalProgram | null> {
  const [connection] = await reader
    .select({
      status: agentChannelConnections.status,
      last_seen_at: agentChannelConnections.last_seen_at,
      metadata: agentChannelConnections.metadata,
    })
    .from(agentChannelConnections)
    .where(and(
      eq(agentChannelConnections.org_id, agent.org_id),
      eq(agentChannelConnections.agent_employee_id, agent.employee_id),
    ))
    .limit(1);
  const metadata = (connection?.metadata ?? {}) as Record<string, unknown>;
  if (!isPersonalProgram(metadata) || typeof metadata.worker_id !== 'string') return null;
  return {
    worker_id: metadata.worker_id,
    since: typeof metadata.connected_at === 'string' ? metadata.connected_at : null,
    running: connection!.status !== 'disconnected'
      && Date.now() - (connection!.last_seen_at?.getTime() ?? 0) < STILL_RUNNING_MS,
  };
}

/** Management holds the same account lock as a new connection. Keep unrelated diagnostics. */
export async function resetPersonalProgram(tx: DbTransaction, agent: AgentKey) {
  await tx.update(agentChannelConnections).set({
    status: 'disconnected',
    metadata: sql`${agentChannelConnections.metadata} - 'runtime_capabilities' - 'worker_id' - 'connected_at' - 'program_state'`,
    updated_at: sql`now()`,
  }).where(and(
    eq(agentChannelConnections.org_id, agent.org_id),
    eq(agentChannelConnections.agent_employee_id, agent.employee_id),
    sql`(${agentChannelConnections.metadata}->'runtime_capabilities' ? ${PERSONAL_PROGRAM_CAPABILITY}
      OR ${agentChannelConnections.metadata}->>'program_state' IS NOT NULL)`,
  ));
}

/**
 * Whether what is connected as this agent is a person's own program, which
 * refuses everybody but the agent's owner: nobody else's question is sent to it.
 */
export async function answersOnlyItsOwner(orgId: string, employeeId: string): Promise<boolean> {
  const [connection] = await db.select({ metadata: agentChannelConnections.metadata })
    .from(agentChannelConnections)
    .innerJoin(agentEmployees, and(
      eq(agentEmployees.id, agentChannelConnections.agent_employee_id),
      eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_deleted, false),
    ))
    .where(and(eq(agentChannelConnections.org_id, orgId), eq(agentChannelConnections.agent_employee_id, employeeId)))
    .limit(1);
  return isPersonalProgram(connection?.metadata);
}

/**
 * A new start takes over from the program that was there. That one may finish
 * the answer it is working on, for as long as it keeps saying so; what a
 * crashed one was working on comes free within a minute.
 */
export async function takeOverFromEarlierProgram(
  agent: AgentKey,
  workerId: string,
): Promise<{ worker_id: string; since: string | null } | null> {
  const earlier = await personalProgramOf(agent);
  if (!earlier || earlier.worker_id === workerId) return null;
  await db.execute(sql`
    UPDATE agent_channel_events
    SET lease_expires_at = LEAST(lease_expires_at, now() + (${earlier.running ? STILL_RUNNING_MS : 0} * interval '1 millisecond'))
    WHERE org_id = ${agent.org_id}
      AND agent_employee_id = ${agent.employee_id}
      AND claim_owner = ${earlier.worker_id}
      AND lease_expires_at > now()
  `);
  return earlier.running ? { worker_id: earlier.worker_id, since: earlier.since } : null;
}

/**
 * True while an earlier program finishes its answer. One agent works on one
 * thing at a time, so new work handed out now would only sit in its queue.
 */
export async function earlierProgramIsAnswering(agent: AgentKey, workerId: string): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT 1 FROM agent_channel_events
    WHERE org_id = ${agent.org_id}
      AND agent_employee_id = ${agent.employee_id}
      AND claim_token IS NOT NULL
      AND claim_owner <> ${workerId}
      AND lease_expires_at > now()
      AND status IN ('delivered', 'acknowledged', 'running')
    LIMIT 1
  `);
  return (Array.isArray(result) ? result : result.rows).length > 0;
}
