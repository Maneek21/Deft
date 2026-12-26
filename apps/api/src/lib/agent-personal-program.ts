/**
 * The program people run on their own computer for their @claude or @codex
 * (packages/agent-bridge). It answers only the agent's owner, and one agent
 * runs in one window: the last start gets the work.
 */
import { and, eq, inArray, isNull, not, sql, type SQLWrapper } from 'drizzle-orm';
import { agentChannelConnections, agentChannelTokens, agentEmployees } from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';
import { currentAgentOwnerSql } from './agent-owner-rule.js';
import { isPersonalAgentSql } from './personal-agent-rule.js';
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
  const liveOwner = currentAgentOwnerSql({ orgId: column('org_id'), ownerId: column('created_by'), overrides: column('heartbeat_overrides') });
  return {
    liveOwner,
    /** Who may read and decide its proposals. For a member's personal agent never anyone else, not even once they have left. */
    reviewer: sql<string | null>`coalesce(${liveOwner}, case when ${isPersonalAgentSql(column('heartbeat_overrides'))} then ${column('created_by')} end)`,
    personal: answersOnlyItsOwnerSql({ orgId: column('org_id'), employeeId: column('id'), runtimeKind: column('runtime_kind') }),
  };
}

/** On agent_employees: a member's personal agent that may do nothing now, because its owner may not or the workspace has them off. */
export function personalAgentBlockedSql() {
  const column = (name: string) => sql.raw(`agent_employees.${name}`);
  return sql<boolean>`(${isPersonalAgentSql(column('heartbeat_overrides'))} and ${agentOwnership('agent_employees').liveOwner} is null)`;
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
  disconnected: boolean;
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
      status: agentChannelConnections.status,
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
    disconnected: connection?.status === 'disconnected',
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
export async function answersOnlyItsOwner(orgId: string, employeeId: string, reader: Pick<typeof db, 'select'> = db): Promise<boolean> {
  const [shareable] = await reader.select({ shareableId: agentEmployees.id }).from(agentEmployees).where(and(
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

type AgentColumns = { org_id: string | SQLWrapper; employee_id: string | SQLWrapper };

function earlierClaim(agent: AgentColumns, workerId: string | SQLWrapper) {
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

/** What an idle round needs to know, for one agent or for the agent of each row read. */
function queueColumns(agent: AgentColumns, workerId: string | SQLWrapper, personal: boolean, mode: AgentChannelAdapterMode) {
  // Accepted autonomous deliveries have no claim token, but cannot be polled again.
  const statuses = mode === 'autonomous_platform'
    ? sql`('pending', 'delivered')`
    : sql`('pending', 'delivered', 'acknowledged', 'running', 'approval_pending')`;
  return {
    metadata: agentChannelConnections.metadata,
    status: agentChannelConnections.status,
    recent: sql<boolean>`${agentChannelConnections.last_seen_at} > clock_timestamp() - interval '1 second'`,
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
  };
}

const connectionOfKey = and(
  eq(agentChannelConnections.org_id, agentChannelTokens.org_id),
  eq(agentChannelConnections.agent_employee_id, agentChannelTokens.agent_employee_id),
);
const employeeOfKey = and(
  eq(agentEmployees.org_id, agentChannelTokens.org_id),
  eq(agentEmployees.id, agentChannelTokens.agent_employee_id),
);
/** Whether to record that a key is in use, at most every 15 seconds. */
export const channelKeyUseDueSql = sql<boolean>`${agentChannelTokens.last_used_at} IS NULL OR ${agentChannelTokens.last_used_at} < clock_timestamp() - interval '15 seconds'`;
const keyColumns = { org_id: agentChannelTokens.org_id, employee_id: agentChannelTokens.agent_employee_id };
const mayPoll = and(eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false), eq(agentEmployees.unhealthy, false), not(personalAgentBlockedSql()));

/**
 * Read-only hint. A question arriving just afterwards waits for the next
 * poll. Only the locked claim below the route's fast path may hand it out.
 */
export async function checkProgramQueue(
  agent: AgentChannelPrincipal, workerId: string, personal: boolean, mode: AgentChannelAdapterMode = 'supervised_runtime',
) {
  const [row] = await db.select(queueColumns(agent, workerId, personal, mode)).from(agentChannelTokens)
    .leftJoin(agentChannelConnections, connectionOfKey)
    .where(activeChannelKey(agent));
  return row;
}

/**
 * The key, its agent and the queue in one read. The caller still compares the
 * whole key. It can only show that there is nothing to do: everything else,
 * refusals included, goes through the separate checks and the locked claim.
 */
export async function readIdlePolls(keyPrefix: string, workerId: string, personal: boolean, mode: AgentChannelAdapterMode) {
  return db.select({
    ...queueColumns(keyColumns, workerId, personal, mode),
    token_id: agentChannelTokens.id,
    token_hash: agentChannelTokens.token_hash,
    record_use: channelKeyUseDueSql,
    org_id: agentEmployees.org_id,
    employee_id: agentEmployees.id,
    employee_user_id: agentEmployees.user_id,
    employee_slug: agentEmployees.slug,
    trust_level: agentEmployees.trust_level,
    runtime_kind: agentEmployees.runtime_kind,
  }).from(agentChannelTokens)
    .innerJoin(agentEmployees, employeeOfKey)
    .leftJoin(agentChannelConnections, connectionOfKey)
    .where(and(
      eq(agentChannelTokens.token_prefix, keyPrefix), eq(agentChannelTokens.is_active, true),
      isNull(agentChannelTokens.revoked_at), mayPoll,
    ));
}

/** The same hint for every key at once. A key or an agent that may no longer poll has no row. */
async function readHeldQueues(tokenIds: string[]) {
  // A row for another window ends that wait, so the connection's own window is the one to ask about.
  const rows = await db.select({
    ...queueColumns(keyColumns, sql`${agentChannelConnections.metadata}->>'worker_id'`, true, 'supervised_runtime'),
    token_id: agentChannelTokens.id,
  }).from(agentChannelTokens)
    .innerJoin(agentEmployees, employeeOfKey)
    .leftJoin(agentChannelConnections, connectionOfKey)
    .where(and(
      inArray(agentChannelTokens.id, tokenIds), eq(agentChannelTokens.is_active, true),
      isNull(agentChannelTokens.revoked_at), mayPoll,
    ));
  return new Map(rows.map(row => [row.token_id, row]));
}

let nextRead: { tokenIds: Set<string>; rows: ReturnType<typeof readHeldQueues> } | null = null;

/** Checks that start together share one read. A later check never gets an earlier answer. */
export async function checkHeldQueue(tokenId: string) {
  if (!nextRead) {
    const tokenIds = new Set<string>();
    nextRead = { tokenIds, rows: Promise.resolve().then(() => {
      nextRead = null;
      return readHeldQueues([...tokenIds]);
    }).catch((error: unknown) => {
      // Said once here, not once for every program that waits on it.
      console.error('[agent-channel] shared queue check failed');
      throw error;
    }) };
  }
  nextRead.tokenIds.add(tokenId);
  return (await nextRead.rows).get(tokenId);
}

// No connection is held between checks. All held polls look on the same beat,
// so one read a second serves them all. Notifications prompt an extra look
// without moving the regular checks for missed commits and expired leases.
const held = new Set<{ agent: AgentKey; end: () => void; notice: () => void; check: () => void }>();
let stopping = false;
let beat: ReturnType<typeof setInterval> | undefined;

export const programPolls = {
  limit: 128,
  get size() { return held.size; },
  get stopping() { return stopping; },
  stop() {
    stopping = true;
    for (const poll of held) poll.end();
  },
  notify(orgId: string, employeeId: string) {
    for (const { agent, notice } of held) {
      if (agent.org_id === orgId && agent.employee_id === employeeId) notice();
    }
  },
  /**
   * True when `changed` found something. After five seconds, and one last look, the program asks
   * again: a longer hold would leave a dead connection more time to take work.
   * One failed look is tried again at the next beat; a second in a row, or a failed last one, ends the wait.
   */
  async wait(agent: AgentKey, signal: AbortSignal, changed: () => Promise<boolean>) {
    if (stopping || signal.aborted || held.size >= this.limit) return false;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const ready = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    let found = false;
    let checking = false;
    let noticed = false;
    let failed = false;
    // The five seconds are over: the next look to start is the last.
    let closing = false;
    // Once set, no new look starts.
    let ending = false;
    // The caller is gone or the server stops: whatever a look finds now is for the next poll.
    let cancelled = false;
    const end = () => {
      cancelled = true;
      ending = true;
      resolve();
    };
    const check = async () => {
      if (checking || ending) return;
      const last = closing;
      checking = true;
      noticed = false;
      try {
        found = await changed();
        failed = false;
        if (found || last) ending = true;
      } catch (error) {
        if (failed || last) {
          ending = true;
          reject(error);
        }
        failed = true;
      } finally {
        checking = false;
        if (ending) resolve();
      }
      // After a failure the next beat looks for the notice too.
      if (closing || (noticed && !failed)) void check();
    };
    const notice = () => {
      noticed = true;
      if (!failed) void check();
    };
    const poll = { agent, end, notice, check };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      held.add(poll);
      beat ??= setInterval(() => { for (const each of held) each.check(); }, 1000);
      deadline = setTimeout(() => {
        // A look under way may have read before a change: the last one follows it.
        closing = true;
        void check();
      }, 5000);
      signal.addEventListener('abort', end, { once: true });
      await ready;
      return found && !cancelled;
    } finally {
      held.delete(poll);
      if (!held.size) {
        clearInterval(beat);
        beat = undefined;
      }
      clearTimeout(deadline);
      signal.removeEventListener('abort', end);
    }
  },
};
