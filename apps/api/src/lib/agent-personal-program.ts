/**
 * The program people run on their own computer for their @claude or @codex
 * (packages/agent-bridge). It answers only the agent's owner, and one agent
 * runs in one window: the last start gets the work.
 */
import { and, eq, inArray, isNull, not, sql, type SQLWrapper } from 'drizzle-orm';
import { agentChannelConnections, agentChannelTokens, agentEmployees } from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';
import { currentAgentOwnerSql } from './agent-owner-rule.js';
import type { AgentChannelAdapterMode, AgentChannelPrincipal } from './agent-channel.js';

/** Channel clients and manual MCP claims have distinct worker names. */
export function channelWorkerId(requested: string) {
  const worker = requested.trim();
  return (worker.startsWith('mcp-manual:') ? `channel:${worker}` : worker).slice(0, 200);
}

/** Declared by that program at /connect, and by no other runtime. */
export const PERSONAL_PROGRAM_CAPABILITY = 'personal_program_v1';

// The employee's runtime is durable. A personal adapter on another runtime
// can also restrict it, but losing that connection can never widen these two.
const PERSONAL_RUNTIMES = ['claude_code', 'codex'] as const;

export function isOwnAgent(kind?: string | null): kind is (typeof PERSONAL_RUNTIMES)[number] {
  return PERSONAL_RUNTIMES.some(runtime => runtime === kind);
}

export function answersOnlyItsOwnerSql(agent: { orgId: SQLWrapper; employeeId: SQLWrapper; runtimeKind: SQLWrapper }) {
  return sql<boolean>`(${inArray(agent.runtimeKind, PERSONAL_RUNTIMES)} or exists (
    select 1 from agent_channel_connections connection
    where connection.org_id = ${agent.orgId} and connection.agent_employee_id = ${agent.employeeId}
      and connection.metadata -> 'runtime_capabilities' @> ${JSON.stringify([PERSONAL_PROGRAM_CAPABILITY])}::jsonb))`;
}

/** Keep these columns qualified inside the connection lookup, even in a single-table SELECT. */
export function personalEmployeeSql() {
  return answersOnlyItsOwnerSql({
    orgId: sql`agent_employees.org_id`, employeeId: sql`agent_employees.id`, runtimeKind: sql`agent_employees.runtime_kind`,
  });
}

/** Who owns the `agent_employees` row `alias` now, and whether it answers only them. */
export function agentOwnership(alias: string) {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return {
    liveOwner: currentAgentOwnerSql({ orgId: column('org_id'), ownerId: column('created_by'), overrides: column('heartbeat_overrides') }),
    personal: answersOnlyItsOwnerSql({ orgId: column('org_id'), employeeId: column('id'), runtimeKind: column('runtime_kind') }),
  };
}

/** A running program is heard at least every 20 seconds; after this it has gone. */
export const STILL_RUNNING_MS = 45_000;

type AgentKey = Pick<AgentChannelPrincipal, 'org_id' | 'employee_id'>;

/**
 * Serialize starts, claims and renewals with one another and with manageAgent.
 * The account exists even before the first connection. Take it before event
 * locks, in the same order as the settings routes.
 */
export async function lockProgram(tx: DbTransaction, agent: AgentKey) {
  await tx.execute(sql`SELECT u.id FROM users u JOIN agent_employees e ON e.user_id = u.id
    WHERE e.org_id = ${agent.org_id} AND e.id = ${agent.employee_id}
    FOR NO KEY UPDATE OF u`);
}

interface PersonalProgram {
  worker_id: string;
  since: string | null;
  running: boolean;
  paused: boolean;
  unavailable: boolean;
}

function programStateColumns() {
  return {
    paused: sql<boolean>`${agentChannelConnections.paused_at} IS NOT NULL OR ${agentChannelConnections.status} = 'paused'`,
    unavailable: sql<boolean>`${agentChannelConnections.status} IN ('disconnected','incompatible')
      OR coalesce(${agentChannelConnections.metadata}->>'program_state', 'ready') IN ('signed_out','not_installed')`,
  };
}

/** Whether `agent_channel_connections.metadata` is of a person's own program. */
export function isPersonalProgram(metadata: unknown): boolean {
  const capabilities = (metadata as { runtime_capabilities?: unknown } | null | undefined)?.runtime_capabilities;
  return Array.isArray(capabilities) && capabilities.includes(PERSONAL_PROGRAM_CAPABILITY);
}

/** Older bridges identify their adapter, but do not understand handoff. */
export function olderBridge(adapterVersion: string, capabilities: readonly string[]) {
  return adapterVersion.startsWith('@deft/agent-bridge/') && !capabilities.includes(PERSONAL_PROGRAM_CAPABILITY);
}

export async function olderBridgeRunning(tx: DbTransaction, agent: AgentKey) {
  const [row] = await tx.select({ metadata: agentChannelConnections.metadata }).from(agentChannelConnections)
    .where(and(eq(agentChannelConnections.org_id, agent.org_id), eq(agentChannelConnections.agent_employee_id, agent.employee_id),
      sql`${agentChannelConnections.status} <> 'disconnected'
        AND ${agentChannelConnections.last_seen_at} > clock_timestamp() - (${STILL_RUNNING_MS} * interval '1 millisecond')`));
  const version = row?.metadata.adapter_version;
  return typeof version === 'string' && version.startsWith('@deft/agent-bridge/') && !isPersonalProgram(row?.metadata);
}

/** A legacy poll must not take work or change presence behind the new window. */
export async function warnAboutOlderBridge(tx: Pick<typeof db, 'select' | 'update'>, agent: AgentKey) {
  // A capability without a live, named window cannot take a handoff.
  const current = await personalProgramOf(agent, tx);
  if (!current?.running) return false;
  const [warned] = await tx.update(agentChannelConnections)
    .set({ metadata: sql`${agentChannelConnections.metadata} || '{"older_program_running":true}'::jsonb` })
    .where(and(
      eq(agentChannelConnections.org_id, agent.org_id), eq(agentChannelConnections.agent_employee_id, agent.employee_id),
      sql`${agentChannelConnections.metadata}->'runtime_capabilities' ? ${PERSONAL_PROGRAM_CAPABILITY}
        AND ${agentChannelConnections.metadata}->>'worker_id' = ${current.worker_id}
        AND ${agentChannelConnections.status} <> 'disconnected'
        AND ${agentChannelConnections.last_seen_at} > clock_timestamp() - (${STILL_RUNNING_MS} * interval '1 millisecond')`,
    )).returning({ id: agentChannelConnections.id });
  return !!warned;
}

/** The program that connected last, when it is a person's own. */
export async function personalProgramOf(agent: AgentKey, reader: Pick<typeof db, 'select'> = db): Promise<PersonalProgram | null> {
  const [connection] = await reader
    .select({
      ...programStateColumns(),
      running: sql<boolean>`${agentChannelConnections.status} <> 'disconnected'
        AND ${agentChannelConnections.last_seen_at} > clock_timestamp() - (${STILL_RUNNING_MS} * interval '1 millisecond')`,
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
    running: connection?.running === true,
    paused: connection?.paused === true,
    unavailable: connection?.unavailable === true,
  };
}

/** Management holds the same account lock as a new connection. Keep unrelated diagnostics. */
export async function resetPersonalProgram(tx: DbTransaction, agent: AgentKey) {
  await tx.update(agentChannelConnections).set({
    status: 'disconnected',
    metadata: sql`(${agentChannelConnections.metadata} - 'runtime_capabilities' - 'worker_id' - 'connected_at'
        - 'program_state' - 'adapter_version' - 'older_program_running') || '{"program_reset":true}'::jsonb`,
    updated_at: sql`now()`,
  }).where(and(
    eq(agentChannelConnections.org_id, agent.org_id),
    eq(agentChannelConnections.agent_employee_id, agent.employee_id),
    sql`(${agentChannelConnections.metadata}->'runtime_capabilities' ? ${PERSONAL_PROGRAM_CAPABILITY}
      OR ${agentChannelConnections.metadata}->>'adapter_version' LIKE '@deft/agent-bridge/%'
      OR ${agentChannelConnections.metadata}->>'program_state' IS NOT NULL)`,
  ));
}

// Callers may have loaded only the access policy. Check the employee itself,
// even before its first connection, and do not grant access to a missing row.
export async function answersOnlyItsOwner(orgId: string, employeeId: string): Promise<boolean> {
  const [shareable] = await db.select({ shareableId: agentEmployees.id }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId), eq(agentEmployees.is_deleted, false),
    not(personalEmployeeSql()),
  )).limit(1);
  return !shareable;
}

/**
 * A new start takes over from the program that was there. That one may finish
 * the answer it is working on, for as long as it keeps saying so; what a
 * crashed one was working on comes free within a minute.
 */
export async function takeOverFromEarlierProgram(
  tx: DbTransaction,
  agent: AgentKey,
  workerId: string | null,
): Promise<{ worker_id: string; since: string | null } | null> {
  // A revoked key (no successor yet) or a legacy bridge cannot finish a
  // handoff. Release those claims now, preserving the event and its identity.
  const earlier = workerId ? await personalProgramOf(agent, tx) : null;
  if (earlier?.worker_id === workerId) return null;
  // A third start must also find the first window's work. Its own event,
  // not the second window's connection, records its last progress.
  const cutoff = earlier ? sql`
    CASE WHEN e.claim_owner = ${earlier.worker_id} AND NOT ${earlier.running} THEN clock_timestamp()
         ELSE (CASE WHEN e.claim_owner = ${earlier.worker_id} THEN
           (SELECT c.last_seen_at FROM agent_channel_connections c
            WHERE c.org_id = e.org_id AND c.agent_employee_id = e.agent_employee_id)
           ELSE e.updated_at END) + (${STILL_RUNNING_MS} * interval '1 millisecond') END`
    : sql`clock_timestamp()`;
  await tx.execute(sql`
    UPDATE agent_channel_events AS e
    SET lease_expires_at = LEAST(e.lease_expires_at, ${cutoff},
      clock_timestamp() + (${STILL_RUNNING_MS} * interval '1 millisecond'))
    WHERE e.org_id = ${agent.org_id} AND e.agent_employee_id = ${agent.employee_id}
      AND e.claim_owner IS DISTINCT FROM ${workerId}
      AND e.claim_owner NOT LIKE 'mcp-manual:%'
      AND e.status IN ('delivered', 'acknowledged', 'running', 'approval_pending')
      AND e.lease_expires_at > clock_timestamp()
  `);
  return earlier?.running ? { worker_id: earlier.worker_id, since: earlier.since } : null;
}

function earlierClaim(agent: AgentKey, workerId: string) {
  return sql`
    SELECT 1 FROM agent_channel_events
    WHERE org_id = ${agent.org_id}
      AND agent_employee_id = ${agent.employee_id}
      AND claim_token IS NOT NULL
      AND claim_owner <> ${workerId}
      AND claim_owner NOT LIKE 'mcp-manual:%'
      AND lease_expires_at > clock_timestamp()
      AND status IN ('delivered', 'acknowledged', 'running', 'approval_pending')
    LIMIT 1
  `;
}

/** While a previous window finishes, keep the next question in the queue. */
export async function earlierProgramIsAnswering(tx: DbTransaction, agent: AgentKey, workerId: string): Promise<boolean> {
  const result = await tx.execute(earlierClaim(agent, workerId));
  return (Array.isArray(result) ? result : result.rows).length > 0;
}

export function activeChannelKey(agent: AgentChannelPrincipal) {
  return and(
    eq(agentChannelTokens.org_id, agent.org_id),
    eq(agentChannelTokens.agent_employee_id, agent.employee_id),
    eq(agentChannelTokens.id, agent.channel_token_id!),
    eq(agentChannelTokens.is_active, true),
    isNull(agentChannelTokens.revoked_at),
  );
}

/**
 * Read-only hint. A question arriving just afterwards waits for the next
 * poll. Only the locked claim below the route's fast path may hand it out.
 */
export async function checkProgramQueue(
  agent: AgentChannelPrincipal, workerId: string, personal: boolean, mode: AgentChannelAdapterMode = 'supervised_runtime',
) {
  // Accepted autonomous deliveries have no claim token, but cannot be polled again.
  const statuses = mode === 'autonomous_platform'
    ? sql`('pending', 'delivered')`
    : sql`('pending', 'delivered', 'acknowledged', 'running', 'approval_pending')`;
  const [row] = await db.select({
    ...programStateColumns(),
    metadata: agentChannelConnections.metadata,
    heartbeat: sql<boolean>`${agentChannelConnections.status} IS DISTINCT FROM 'connected'
      OR ${agentChannelConnections.last_seen_at} IS NULL
      OR ${agentChannelConnections.last_seen_at} <= clock_timestamp() - interval '15 seconds'`,
    running: sql<boolean>`${agentChannelConnections.status} <> 'disconnected'
      AND ${agentChannelConnections.last_seen_at} > clock_timestamp() - (${STILL_RUNNING_MS} * interval '1 millisecond')`,
    available: sql<boolean>`EXISTS (
      SELECT 1 FROM agent_channel_events
      WHERE org_id = ${agent.org_id} AND agent_employee_id = ${agent.employee_id}
        AND status IN ${statuses}
        AND (claim_token IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now())
    ) ${personal ? sql`AND NOT EXISTS (${earlierClaim(agent, workerId)})` : sql``}`,
  }).from(agentChannelTokens)
    .leftJoin(agentChannelConnections, and(
      eq(agentChannelConnections.org_id, agentChannelTokens.org_id),
      eq(agentChannelConnections.agent_employee_id, agentChannelTokens.agent_employee_id),
    ))
    .where(activeChannelKey(agent));
  return row;
}

// No connection is held between checks. A publish can precede its transaction's
// commit, and a lease can expire without a publish, so also check once a second.
const held = new Set<{ agent: AgentKey; wake: () => void }>();
let stopping = false;

export const programPolls = {
  limit: 128,
  get size() { return held.size; },
  get stopping() { return stopping; },
  stop() {
    stopping = true;
    for (const poll of held) poll.wake();
  },
  notify(orgId: string, employeeId: string) {
    for (const { agent, wake } of held) {
      if (agent.org_id === orgId && agent.employee_id === employeeId) wake();
    }
  },
  async wait(agent: AgentKey, signal: AbortSignal, changed: () => Promise<boolean>) {
    if (stopping || signal.aborted || held.size >= this.limit) return false;
    let tick: ReturnType<typeof setTimeout> | undefined;
    let wake!: () => void;
    const ready = new Promise<void>((resolve, reject) => {
      wake = resolve;
      const check = async (remaining: number) => {
        try {
          if (await changed()) resolve();
          else if (remaining > 1 && held.has(poll)) tick = setTimeout(check, 1000, remaining - 1);
        } catch (error) {
          reject(error);
        }
      };
      tick = setTimeout(check, 1000, 4);
    });
    const poll = { agent, wake };
    const deadline = setTimeout(wake, 5000);
    held.add(poll);
    signal.addEventListener('abort', wake, { once: true });
    try {
      await ready;
      return true;
    } finally {
      held.delete(poll);
      clearTimeout(tick);
      clearTimeout(deadline);
      signal.removeEventListener('abort', wake);
    }
  },
};
