/**
 * Unified Manual + Channel v2 Lease Claim & Fail-Closed Cutoff.
 *
 * Pure zero-DB unit tests using node:test module mocks against an in-memory
 * stateful store shared across Channel v2 lease operations (`agent-work-lease.ts`)
 * and manual MCP pull tools (`pollPendingWork`, `fetchUnread`).
 *
 * Run:
 *   pnpm --filter @deft/api exec tsx --experimental-test-module-mocks --test test/phase-c-unified-work-lease.test.ts
 */
import { describe, test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();

const ORG_ID = 'org-lease-1';
const EMPLOYEE_ID = 'emp-lease-1';
const EMPLOYEE_USER_ID = 'user-agent-lease-1';
const EMPLOYEE_SLUG = 'lease-agent';
const HUMAN_USER_ID = 'user-human-lease-1';
const SPACE_ID = 'space-lease-1';

type FakeEmployee = {
  id: string;
  org_id: string;
  user_id: string;
  is_active: boolean;
  is_deleted: boolean;
  disabled_tools: string[];
};

type FakeChannelEvent = {
  id: string;
  org_id: string;
  agent_employee_id: string;
  kind: string;
  source_kind: string | null;
  source_id: string | null;
  idempotency_key: string;
  payload: Record<string, unknown>;
  status: string;
  delivery_count: number;
  claim_owner: string | null;
  claim_token: string | null;
  claimed_at: Date | null;
  lease_expires_at: Date | null;
  delivered_at: Date | null;
  completed_at: Date | null;
  work_outcome: string | null;
  outcome_detail: string | null;
  outcome_at: Date | null;
  authorized: boolean;
};

type FakeAction = {
  id: string;
  org_id: string;
  agent_employee_id: string;
  user_id: string;
  channel_event_id: string | null;
  message_id: string | null;
  action: string;
  params: Record<string, unknown>;
  status: string;
  approval_tier: string;
  created_at: Date;
};

type FakeMessage = {
  id: string;
  org_id: string;
  space_id: string;
  user_id: string;
  user_name: string;
  content: string;
  parent_id: string | null;
  space_type: string;
  created_at: Date;
};

const state = {
  nowMs: Date.parse('2026-12-18T15:00:00.000Z'),
  employees: new Map<string, FakeEmployee>(),
  events: new Map<string, FakeChannelEvent>(),
  actions: [] as FakeAction[],
  messages: [] as FakeMessage[],
  executedSql: [] as string[],
  onBeforeClaim: null as ((eventId: string) => void) | null,
};

function isEmployeeEligible(emp: FakeEmployee | undefined): boolean {
  if (!emp) return false;
  if (!emp.is_active || emp.is_deleted) return false;
  if (emp.disabled_tools.includes('deft:post-messages-only')) return false;
  return true;
}

function resetState() {
  state.nowMs = Date.parse('2026-12-18T15:00:00.000Z');
  state.employees.clear();
  state.events.clear();
  state.actions = [];
  state.messages = [];
  state.executedSql = [];
  state.onBeforeClaim = null;

  state.employees.set(EMPLOYEE_ID, {
    id: EMPLOYEE_ID,
    org_id: ORG_ID,
    user_id: EMPLOYEE_USER_ID,
    is_active: true,
    is_deleted: false,
    disabled_tools: [],
  });
}

function seedEvent(overrides: Partial<FakeChannelEvent> & { id: string }): FakeChannelEvent {
  const row: FakeChannelEvent = {
    org_id: ORG_ID,
    agent_employee_id: EMPLOYEE_ID,
    kind: 'message.created',
    source_kind: 'message',
    source_id: null,
    idempotency_key: `idem:${overrides.id}`,
    payload: {},
    status: 'pending',
    delivery_count: 0,
    claim_owner: null,
    claim_token: null,
    claimed_at: null,
    lease_expires_at: null,
    delivered_at: null,
    completed_at: null,
    work_outcome: null,
    outcome_detail: null,
    outcome_at: null,
    authorized: true,
    ...overrides,
  };
  state.events.set(row.id, row);
  return row;
}

function compileWhere(whereClause: SQL | undefined): { sql: string; params: unknown[] } {
  if (!whereClause) return { sql: '', params: [] };
  return dialect.sqlToQuery(whereClause);
}

function extractBoundList(placeholderList: string, params: unknown[]): Set<string> {
  const values = new Set<string>();
  for (const match of placeholderList.matchAll(/\$(\d+)/g)) {
    const idx = Number(match[1]) - 1;
    const val = params[idx];
    if (typeof val === 'string') values.add(val);
  }
  return values;
}

function resolveSelect(
  tableName: string,
  whereClause: SQL | undefined,
  fields?: Record<string, unknown>,
): unknown[] {
  const compiled = compileWhere(whereClause);

  if (tableName === 'agent_employees') {
    const idParam = compiled.params.find((p): p is string => typeof p === 'string' && state.employees.has(p));
    if (idParam) {
      const emp = state.employees.get(idParam);
      if (emp && (!compiled.params.some((p) => typeof p === 'string' && p.startsWith('org-')) || compiled.params.includes(emp.org_id))) {
        return [emp];
      }
      return [];
    }
    return [];
  }

  if (tableName === 'agent_channel_events') {
    // Distinguish active-lease query (loadActiveLeasedWorkRefs) vs single-event lookup by id.
    if (compiled.sql.includes('lease_expires_at')) {
      const dateParam = compiled.params.find((p): p is Date | string =>
        p instanceof Date || (typeof p === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(p)),
      );
      const cutoffMs = dateParam instanceof Date
        ? dateParam.getTime()
        : typeof dateParam === 'string'
          ? Date.parse(dateParam)
          : state.nowMs;
      const statusMatch = /"agent_channel_events"\."status"\s+in\s*\(([^)]+)\)/i.exec(compiled.sql);
      const allowedStatuses = statusMatch
        ? extractBoundList(statusMatch[1]!, compiled.params)
        : new Set<string>();
      return Array.from(state.events.values()).filter((evt) => (
        compiled.params.includes(evt.org_id)
        && compiled.params.includes(evt.agent_employee_id)
        && allowedStatuses.has(evt.status)
        && evt.claim_token !== null
        && evt.lease_expires_at !== null
        && evt.lease_expires_at.getTime() > cutoffMs
      ));
    }

    const eventId = compiled.params.find((p): p is string => typeof p === 'string' && state.events.has(p));
    if (!eventId) return [];
    const evt = state.events.get(eventId);
    if (!evt) return [];
    if (!compiled.params.includes(evt.org_id) || !compiled.params.includes(evt.agent_employee_id)) {
      return [];
    }
    const emp = state.employees.get(evt.agent_employee_id);
    return [{
      ...evt,
      authorized: evt.authorized && isEmployeeEligible(emp),
    }];
  }

  if (tableName === 'agent_actions') {
    let rows = state.actions
      .filter((act) => act.org_id === ORG_ID && act.agent_employee_id === EMPLOYEE_ID)
      .slice()
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

    const exclusions: Array<{ col: keyof FakeAction; values: Set<string>; allowNull: boolean }> = [];
    const inclusions: Array<{ col: keyof FakeAction; values: Set<string> }> = [];
    const colRegex = /"agent_actions"\."(id|channel_event_id|message_id)"\s+(not\s+)?in\s*\(([^)]+)\)/gi;
    for (const match of compiled.sql.matchAll(colRegex)) {
      const col = match[1] as keyof FakeAction;
      const isNot = Boolean(match[2]);
      const values = extractBoundList(match[3]!, compiled.params);
      if (isNot) {
        const allowNull = compiled.sql.includes(`"agent_actions"."${col}" is null`);
        exclusions.push({ col, values, allowNull });
      } else {
        inclusions.push({ col, values });
      }
    }

    if (exclusions.length > 0) {
      rows = rows.filter((act) =>
        exclusions.every(({ col, values, allowNull }) => {
          const val = act[col];
          if (val === null || val === undefined) return allowNull || col === 'id';
          return !values.has(String(val));
        }),
      );
    }
    if (inclusions.length > 0) {
      rows = rows.filter((act) =>
        inclusions.some(({ col, values }) => {
          const val = act[col];
          return typeof val === 'string' && values.has(val);
        }),
      );
    }

    if (fields && 'count' in fields) {
      return [{ count: rows.length }];
    }
    return rows;
  }

  if (tableName === 'messages') {
    let rows = state.messages
      .filter((msg) => msg.org_id === ORG_ID)
      .slice()
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

    const neUserMatch = /"messages"\."user_id"\s*<>\s*\$(\d+)/i.exec(compiled.sql);
    if (neUserMatch) {
      const excludedUserId = compiled.params[Number(neUserMatch[1]) - 1];
      if (typeof excludedUserId === 'string') {
        rows = rows.filter((msg) => msg.user_id !== excludedUserId);
      }
    }

    const idInMatch = /"messages"\."id"\s+(not\s+)?in\s*\(([^)]+)\)/i.exec(compiled.sql);
    if (idInMatch) {
      const isNot = Boolean(idInMatch[1]);
      const values = extractBoundList(idInMatch[2]!, compiled.params);
      rows = rows.filter((msg) => (isNot ? !values.has(msg.id) : values.has(msg.id)));
    }

    if (fields && 'count' in fields) {
      return [{ count: rows.length }];
    }
    return rows;
  }

  return [];
}

function makeSelectChain(fields?: Record<string, unknown>) {
  let tableName = '';
  let whereClause: SQL | undefined;
  let limitVal: number | undefined;

  const run = () => {
    const rows = resolveSelect(tableName, whereClause, fields);
    return typeof limitVal === 'number' ? rows.slice(0, limitVal) : rows;
  };

  const chain: any = {
    from: (table: any) => {
      tableName = getTableName(table);
      return chain;
    },
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: (clause: SQL) => {
      whereClause = clause;
      return chain;
    },
    orderBy: () => chain,
    limit: (n: number) => {
      limitVal = n;
      return Promise.resolve(run());
    },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(run()).then(resolve, reject),
    catch: (reject: (e: unknown) => unknown) => Promise.resolve(run()).catch(reject),
    finally: (fn: () => void) => Promise.resolve(run()).finally(fn),
  };
  return chain;
}

const mockDb = {
  transaction: async (fn: (tx: typeof mockDb) => Promise<unknown>): Promise<unknown> => fn(mockDb),
  select: (fields?: Record<string, unknown>) => makeSelectChain(fields),
  // Work from triggers that is over is closed when the agent asks. None of the work here comes from one.
  update: () => ({ set: () => ({ where: async () => [] }) }),
  execute: async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    state.executedSql.push(compiled.sql);

    // 1. Claim unified lease
    if (compiled.sql.includes("SET status = CASE WHEN event.status = 'pending' THEN 'delivered'")) {
      const [workerId, claimToken, leaseMs, eventId, orgId, employeeId] = compiled.params as [
        string,
        string,
        number,
        string,
        string,
        string,
      ];
      state.onBeforeClaim?.(eventId);
      const evt = state.events.get(eventId);
      const emp = state.employees.get(employeeId);
      if (
        !evt
        || evt.org_id !== orgId
        || evt.agent_employee_id !== employeeId
        || !isEmployeeEligible(emp)
        || !evt.authorized
      ) {
        return { rows: [] };
      }
      if (!['pending', 'delivered', 'acknowledged', 'running', 'approval_pending'].includes(evt.status)) {
        return { rows: [] };
      }
      const hasActiveLease =
        evt.claim_token !== null
        && evt.lease_expires_at !== null
        && evt.lease_expires_at.getTime() > state.nowMs;
      if (hasActiveLease) {
        return { rows: [] };
      }

      const nowDate = new Date(state.nowMs);
      const expiresAt = new Date(state.nowMs + leaseMs);
      evt.status = evt.status === 'pending' ? 'delivered' : evt.status;
      evt.delivered_at = evt.delivered_at ?? nowDate;
      evt.delivery_count += 1;
      evt.claim_owner = workerId;
      evt.claim_token = claimToken;
      evt.claimed_at = nowDate;
      evt.lease_expires_at = expiresAt;
      return {
        rows: [{
          id: evt.id,
          claim_token: evt.claim_token,
          lease_expires_at: evt.lease_expires_at,
        }],
      };
    }

    // 2. Renew unified lease
    if (compiled.sql.includes('SET lease_expires_at = now() +') && !compiled.sql.includes('claim_owner =')) {
      const [leaseMs, eventId, orgId, employeeId, claimToken] = compiled.params as [
        number,
        string,
        string,
        string,
        string,
      ];
      const evt = state.events.get(eventId);
      const emp = state.employees.get(employeeId);
      if (
        !evt
        || evt.org_id !== orgId
        || evt.agent_employee_id !== employeeId
        || !isEmployeeEligible(emp)
        || !evt.authorized
      ) {
        return { rows: [] };
      }
      if (!['delivered', 'acknowledged', 'running', 'approval_pending'].includes(evt.status)) {
        return { rows: [] };
      }
      if (evt.claim_token !== claimToken) {
        return { rows: [] };
      }
      if (!evt.lease_expires_at || evt.lease_expires_at.getTime() <= state.nowMs) {
        return { rows: [] };
      }

      evt.lease_expires_at = new Date(state.nowMs + leaseMs);
      return {
        rows: [{
          id: evt.id,
          claim_token: evt.claim_token,
          lease_expires_at: evt.lease_expires_at,
        }],
      };
    }

    // 3. Cancel unified lease (requires LIVE active lease in ACTIVE_LEASE_EVENT_STATUSES with lease_expires_at > now)
    if (compiled.sql.includes("SET status = 'cancelled'")) {
      const params = compiled.params;
      const reason = params[0] as string | null;
      const eventId = params[1] as string;
      const orgId = params[2] as string;
      const employeeId = params[3] as string;
      const statusMatch = /"agent_channel_events"\."status"\s+in\s*\(([^)]+)\)/i.exec(compiled.sql);
      const allowedStatuses = statusMatch
        ? extractBoundList(statusMatch[1]!, params)
        : new Set<string>();
      const claimToken = params[4 + allowedStatuses.size] as string;
      const nowParam = params[5 + allowedStatuses.size];
      const cutoffMs = nowParam instanceof Date
        ? nowParam.getTime()
        : typeof nowParam === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(nowParam)
          ? Date.parse(nowParam)
          : state.nowMs;

      const evt = state.events.get(eventId);
      if (!evt || evt.org_id !== orgId || evt.agent_employee_id !== employeeId) {
        return { rows: [] };
      }
      if (!allowedStatuses.has(evt.status)) {
        return { rows: [] };
      }
      if (evt.claim_token !== claimToken) {
        return { rows: [] };
      }
      if (!evt.lease_expires_at || evt.lease_expires_at.getTime() <= cutoffMs) {
        return { rows: [] };
      }

      const nowDate = new Date(cutoffMs);
      evt.status = 'cancelled';
      evt.work_outcome = 'cancelled';
      evt.outcome_detail = reason ?? evt.outcome_detail;
      evt.outcome_at = nowDate;
      evt.completed_at = evt.completed_at ?? nowDate;
      evt.claim_token = null;
      evt.claim_owner = null;
      evt.claimed_at = null;
      evt.lease_expires_at = null;
      return {
        rows: [{
          id: evt.id,
          status: evt.status,
          outcome_detail: evt.outcome_detail,
        }],
      };
    }

    return { rows: [] };
  },
};

mock.module('../src/lib/db.js', {
  namedExports: {
    db: mockDb,
    createQueueWakeListenerConnector: () => async () => null,
    connectQueueWakeListener: async () => null,
    adaptQueueWakeListener: () => null,
    ordinaryPoolUsage: () => ({ max: 1, total: 0, idle: 0, waiting: 0 }),
    withDbAdvisoryLock: async (_k: unknown, fn: () => Promise<unknown>) => fn(),
    ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS: 3_000,
    withDbAdvisoryLease: async (_k: unknown, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
    writeUnderDbAdvisoryLease: async (_k: unknown, fn: () => Promise<unknown>) => fn(),
    closeDb: async () => undefined,
  },
});

const {
  ACTIVE_LEASE_EVENT_STATUSES,
  isChannelLeaseActive,
  filterUnclaimedChannelWork,
  claimUnifiedWorkLease,
  renewUnifiedWorkLease,
  cancelUnifiedWorkLease,
  loadActiveLeasedWorkRefs,
} = await import('../src/lib/agent-work-lease.js');

const { pollPendingWork, renewWorkLease, cancelWorkLease } = await import('../src/lib/mcp-tools/cooperative.js');
const { fetchUnread } = await import('../src/lib/mcp-tools/messages.js');

function parseToolPayload(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const text = result.content.find((item) => item.type === 'text')?.text;
  assert.ok(text, 'expected JSON text result');
  return JSON.parse(text);
}

const toolCtx = {
  org_id: ORG_ID,
  employee_id: EMPLOYEE_ID,
  employee_slug: EMPLOYEE_SLUG,
  trust_level: 'standard' as const,
};

describe('Unified Manual + Channel v2 Work Lease', () => {
  beforeEach(() => {
    resetState();
  });

  test('isChannelLeaseActive handles status, token, date format, and boundary edge cases', () => {
    const now = Date.parse('2026-12-18T15:00:00.000Z');
    const futureDate = new Date(now + 1_000);
    const futureIso = futureDate.toISOString();
    const boundaryDate = new Date(now);
    const pastDate = new Date(now - 1_000);

    assert.equal(
      isChannelLeaseActive({ status: 'delivered', claim_token: 'tok-1', lease_expires_at: futureDate }, now),
      true,
    );
    assert.equal(
      isChannelLeaseActive({ status: 'acknowledged', claim_token: 'tok-1', lease_expires_at: futureIso }, now),
      true,
    );

    // Non-active statuses
    for (const status of ['pending', 'completed', 'failed', 'cancelled', null, undefined]) {
      assert.equal(
        isChannelLeaseActive({ status, claim_token: 'tok-1', lease_expires_at: futureDate }, now),
        false,
        `expected status=${String(status)} to be inactive`,
      );
    }

    // Missing or blank claim token
    for (const claim_token of ['', '   ', null, undefined]) {
      assert.equal(
        isChannelLeaseActive({ status: 'delivered', claim_token, lease_expires_at: futureDate }, now),
        false,
      );
    }

    // Boundary (lease_expires_at === nowMs), expired, missing, and invalid dates
    assert.equal(
      isChannelLeaseActive({ status: 'delivered', claim_token: 'tok-1', lease_expires_at: boundaryDate }, now),
      false,
    );
    assert.equal(
      isChannelLeaseActive({ status: 'delivered', claim_token: 'tok-1', lease_expires_at: pastDate }, now),
      false,
    );
    assert.equal(
      isChannelLeaseActive({ status: 'delivered', claim_token: 'tok-1', lease_expires_at: null }, now),
      false,
    );
    assert.equal(
      isChannelLeaseActive({ status: 'delivered', claim_token: 'tok-1', lease_expires_at: 'not-a-date' }, now),
      false,
    );
    assert.equal(isChannelLeaseActive(null, now), false);
    assert.equal(isChannelLeaseActive(undefined, now), false);
  });

  test('filterUnclaimedChannelWork filters by event, action, and message refs cleanly', () => {
    const items = [
      { id: 'act-1', channel_event_id: 'evt-leased', label: 'leased by channel_event_id' },
      { id: 'act-2', channel_event_id: null, label: 'leased by action id' },
      { id: 'act-3', event_id: 'evt-leased', label: 'leased by event_id' },
      { id: 'act-4', action_id: 'act-2', label: 'leased by action_id' },
      { id: 'act-5', message_id: 'msg-leased', label: 'leased by message_id' },
      { id: 'act-free', channel_event_id: 'evt-other', label: 'unclaimed' },
    ];

    // Fast path when all sets empty returns shallow copy
    const all = filterUnclaimedChannelWork(items, new Set(), new Set());
    assert.equal(all.length, items.length);
    assert.notEqual(all, items);

    // 3-arg call filters eventIds + actionIds
    const withoutEventsAndActions = filterUnclaimedChannelWork(
      items,
      new Set(['evt-leased']),
      new Set(['act-2']),
    );
    assert.deepEqual(
      withoutEventsAndActions.map((i) => i.id),
      ['act-5', 'act-free'],
    );

    // 4-arg call also filters messageIds
    const withoutMessagesToo = filterUnclaimedChannelWork(
      items,
      new Set(['evt-leased']),
      new Set(['act-2']),
      new Set(['msg-leased']),
    );
    assert.deepEqual(
      withoutMessagesToo.map((i) => i.id),
      ['act-free'],
    );
  });

  test('dual-worker race: Worker A claims lease -> Worker B gets already_claimed and pollPendingWork/fetchUnread skip leased work', async () => {
    seedEvent({
      id: 'evt-race-1',
      kind: 'message.created',
      source_kind: 'message',
      source_id: 'msg-leased-1',
      payload: { message_id: 'msg-leased-1', action_id: 'act-leased-by-id' },
    });

    // Worker A claims the event
    const claimA = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-race-1',
      workerId: 'worker-a',
      leaseMs: 60_000,
      now: new Date(state.nowMs),
    });
    assert.equal(claimA.ok, true);
    if (!claimA.ok) throw new Error('expected claimA to succeed');
    assert.equal(claimA.eventId, 'evt-race-1');
    assert.ok(claimA.claimToken.length > 0);
    assert.equal(claimA.leaseExpiresAt.getTime(), state.nowMs + 60_000);

    // Verify SQL enforces currentAgentChannelEventAuthoritySql + posting-only fail-closed guard
    const claimSql = state.executedSql[state.executedSql.length - 1] ?? '';
    assert.match(claimSql, /authority_chain/, 'claim SQL must enforce currentAgentChannelEventAuthoritySql');
    assert.match(claimSql, /disabled_tools/, 'claim SQL must enforce non-posting-only check');

    // Worker B races on the same event -> fails closed with already_claimed
    const claimB = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-race-1',
      workerId: 'worker-b',
      leaseMs: 60_000,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(claimB, { ok: false, reason: 'already_claimed' });

    // Seed messages + pending actions: mix of leased and unclaimed
    const createdAt = new Date(state.nowMs);
    state.messages.push(
      {
        id: 'msg-leased-1',
        org_id: ORG_ID,
        space_id: SPACE_ID,
        user_id: HUMAN_USER_ID,
        user_name: 'Alice',
        content: 'Handled by live Channel v2 worker',
        parent_id: null,
        space_type: 'public',
        created_at: createdAt,
      },
      {
        id: 'msg-unclaimed-1',
        org_id: ORG_ID,
        space_id: SPACE_ID,
        user_id: HUMAN_USER_ID,
        user_name: 'Alice',
        content: 'Available for manual MCP pull',
        parent_id: null,
        space_type: 'public',
        created_at: createdAt,
      },
    );

    state.actions.push(
      {
        id: 'act-leased-by-event',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: 'evt-race-1',
        message_id: null,
        action: 'task_create',
        params: { title: 'Backed by leased event' },
        status: 'pending',
        approval_tier: 'full',
        created_at: createdAt,
      },
      {
        id: 'act-leased-by-id',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: null,
        message_id: null,
        action: 'task_update',
        params: { title: 'Referenced in leased payload.action_id' },
        status: 'pending',
        approval_tier: 'full',
        created_at: createdAt,
      },
      {
        id: 'act-free-1',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: null,
        message_id: 'msg-unclaimed-1',
        action: 'task_create',
        params: { title: 'Unclaimed action' },
        status: 'pending',
        approval_tier: 'full',
        created_at: createdAt,
      },
    );

    // Verify loadActiveLeasedWorkRefs captures event, action, and message refs
    const refs = await loadActiveLeasedWorkRefs(ORG_ID, EMPLOYEE_ID, new Date(state.nowMs));
    assert.equal(refs.eventIds.has('evt-race-1'), true);
    assert.equal(refs.messageIds.has('msg-leased-1'), true);
    assert.equal(refs.actionIds.has('act-leased-by-id'), true);

    // Override Date.now() temporarily via mock.timers or use future lease relative to real clock:
    // Make the stored lease expire strictly after Date.now() as well so pollPendingWork/fetchUnread
    // (which call loadActiveLeasedWorkRefs with default new Date()) observe the live lease.
    const liveEvent = state.events.get('evt-race-1')!;
    liveEvent.lease_expires_at = new Date(Math.max(Date.now(), state.nowMs) + 120_000);

    // pollPendingWork skips both leased actions and reports skipped_active_leases: 2
    const pollPayload = parseToolPayload(await pollPendingWork({}, toolCtx));
    assert.equal(pollPayload.skipped_active_leases, 2);
    assert.deepEqual(
      pollPayload.pending_actions.map((a: { id: string }) => a.id),
      ['act-free-1'],
    );
    // Preserves existing action shape without leaking internal fields
    assert.equal('user_id' in pollPayload.pending_actions[0], false);
    assert.equal('channel_event_id' in pollPayload.pending_actions[0], false);
    assert.equal(pollPayload.pending_actions[0].action, 'task_create');

    // fetchUnread skips the leased message AND both leased actions
    const unreadPayload = parseToolPayload(
      await fetchUnread({ caller_employee_slug: EMPLOYEE_SLUG }, toolCtx),
    );
    assert.deepEqual(
      unreadPayload.unread_messages.map((m: { id: string }) => m.id),
      ['msg-unclaimed-1'],
    );
    assert.deepEqual(
      unreadPayload.pending_actions.map((a: { id: string }) => a.id),
      ['act-free-1'],
    );
    assert.equal(unreadPayload.skipped_active_leases, 3);
  });

  test('lease expiry: once lease_expires_at <= now, Worker B takes over cleanly and fences Worker A', async () => {
    seedEvent({ id: 'evt-expire-1', source_id: 'msg-exp-1' });

    const claimA = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-expire-1',
      workerId: 'worker-a',
      leaseMs: 30_000,
      now: new Date(state.nowMs),
    });
    assert.equal(claimA.ok, true);
    if (!claimA.ok) throw new Error('expected claimA to succeed');

    // Advance clock to exact expiry boundary (lease_expires_at === now)
    state.nowMs += 30_000;

    // Expired lease is no longer reported by loadActiveLeasedWorkRefs
    const refsAtExpiry = await loadActiveLeasedWorkRefs(ORG_ID, EMPLOYEE_ID, new Date(state.nowMs));
    assert.equal(refsAtExpiry.eventIds.size, 0);

    // Worker B takes over cleanly
    const claimB = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-expire-1',
      workerId: 'worker-b',
      leaseMs: 45_000,
      now: new Date(state.nowMs),
    });
    assert.equal(claimB.ok, true);
    if (!claimB.ok) throw new Error('expected claimB to succeed');
    assert.notEqual(claimB.claimToken, claimA.claimToken);
    assert.equal(claimB.leaseExpiresAt.getTime(), state.nowMs + 45_000);
    assert.equal(state.events.get('evt-expire-1')?.claim_owner, 'worker-b');

    // Worker A's stale fencing token is rejected on both renew and cancel
    const staleRenew = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-expire-1',
      claimToken: claimA.claimToken,
      leaseMs: 60_000,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(staleRenew, { ok: false, reason: 'claim_mismatch' });

    const staleCancel = await cancelUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-expire-1',
      claimToken: claimA.claimToken,
      reason: 'stale worker attempt',
      now: new Date(state.nowMs),
    });
    assert.deepEqual(staleCancel, { ok: false, reason: 'claim_mismatch' });
    assert.equal(state.events.get('evt-expire-1')?.status, 'delivered');
  });

  test('long-job renewal extends lease while active and fails closed on pause, delete, posting-only, auth loss, or token mismatch', async () => {
    seedEvent({ id: 'evt-renew-1' });

    const claim = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      workerId: 'worker-long',
      leaseMs: 60_000,
      now: new Date(state.nowMs),
    });
    assert.equal(claim.ok, true);
    if (!claim.ok) throw new Error('expected initial claim to succeed');

    // Mid-job renewal extends lease_expires_at
    state.nowMs += 30_000;
    const renewed = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      claimToken: claim.claimToken,
      leaseMs: 90_000,
      now: new Date(state.nowMs),
    });
    assert.equal(renewed.ok, true);
    if (!renewed.ok) throw new Error('expected renewal to succeed');
    assert.equal(renewed.claimToken, claim.claimToken);
    assert.equal(renewed.leaseExpiresAt.getTime(), state.nowMs + 90_000);

    // Mismatched claimToken fails closed
    const badToken = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      claimToken: 'wrong-token',
      now: new Date(state.nowMs),
    });
    assert.deepEqual(badToken, { ok: false, reason: 'claim_mismatch' });

    // Employee paused -> fails closed immediately
    const emp = state.employees.get(EMPLOYEE_ID)!;
    emp.is_active = false;
    const pausedRenew = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      claimToken: claim.claimToken,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(pausedRenew, { ok: false, reason: 'employee_inactive' });

    // Employee switched to posting-only -> fails closed immediately on both claim and renew
    emp.is_active = true;
    emp.disabled_tools = ['deft:post-messages-only'];
    const postingOnlyRenew = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      claimToken: claim.claimToken,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(postingOnlyRenew, { ok: false, reason: 'employee_inactive' });

    // Employee deleted -> fails closed immediately
    emp.disabled_tools = [];
    emp.is_deleted = true;
    const deletedRenew = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      claimToken: claim.claimToken,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(deletedRenew, { ok: false, reason: 'employee_inactive' });

    // Source authority revoked -> fails closed immediately
    emp.is_deleted = false;
    state.events.get('evt-renew-1')!.authorized = false;
    const unauthRenew = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      claimToken: claim.claimToken,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(unauthRenew, { ok: false, reason: 'not_found_or_unauthorized' });

    // Restore authority and let lease expire -> returns lease_expired
    state.events.get('evt-renew-1')!.authorized = true;
    state.nowMs += 95_000;
    const expiredRenew = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-renew-1',
      claimToken: claim.claimToken,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(expiredRenew, { ok: false, reason: 'lease_expired' });
  });

  test('explicit cancellation transitions to cancelled, clears all lease columns, and blocks re-claim', async () => {
    seedEvent({ id: 'evt-cancel-1', source_id: 'msg-cancel-1' });

    const claim = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-cancel-1',
      workerId: 'worker-cancel',
      leaseMs: 60_000,
      now: new Date(state.nowMs),
    });
    assert.equal(claim.ok, true);
    if (!claim.ok) throw new Error('expected claim to succeed');

    // Cancelled event cannot be re-claimed after valid live cancel
    const cancelled = await cancelUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-cancel-1',
      claimToken: claim.claimToken,
      reason: 'operator cancelled job',
      now: new Date(state.nowMs),
    });
    assert.deepEqual(cancelled, {
      ok: true,
      eventId: 'evt-cancel-1',
      status: 'cancelled',
      reason: 'operator cancelled job',
    });

    const row = state.events.get('evt-cancel-1')!;
    assert.equal(row.status, 'cancelled');
    assert.equal(row.work_outcome, 'cancelled');
    assert.equal(row.outcome_detail, 'operator cancelled job');
    // Satisfies agent_channel_event_claim_shape_check: all four claim columns NULL
    assert.equal(row.claim_token, null);
    assert.equal(row.claim_owner, null);
    assert.equal(row.claimed_at, null);
    assert.equal(row.lease_expires_at, null);
    assert.equal(isChannelLeaseActive(row, state.nowMs), false);

    // Duplicate cancel reports already_terminal
    const secondCancel = await cancelUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-cancel-1',
      claimToken: claim.claimToken,
      now: new Date(state.nowMs),
    });
    assert.deepEqual(secondCancel, { ok: false, reason: 'already_terminal' });

    // Cancelled event cannot be re-claimed
    const reclaim = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-cancel-1',
      workerId: 'worker-b',
      now: new Date(state.nowMs),
    });
    assert.deepEqual(reclaim, { ok: false, reason: 'not_found_or_unauthorized' });
  });

  test('Finding 1: ACTIVE_LEASE_EVENT_STATUSES covers running & approval_pending across all lease checks and pull tools', async () => {
    assert.deepEqual(ACTIVE_LEASE_EVENT_STATUSES, [
      'delivered',
      'acknowledged',
      'running',
      'approval_pending',
    ]);

    const futureLease = new Date(Math.max(Date.now(), state.nowMs) + 120_000);
    const createdAt = new Date(state.nowMs);

    // isChannelLeaseActive recognizes running and approval_pending
    for (const status of ['running', 'approval_pending'] as const) {
      assert.equal(
        isChannelLeaseActive({ status, claim_token: `tok-${status}`, lease_expires_at: futureLease }, state.nowMs),
        true,
        `expected status=${status} to be active`,
      );
    }

    seedEvent({
      id: 'evt-running-1',
      kind: 'message.created',
      source_kind: 'message',
      source_id: 'msg-running-1',
      status: 'running',
      claim_owner: 'channel-v2-worker',
      claim_token: 'tok-running-1',
      claimed_at: createdAt,
      lease_expires_at: futureLease,
      payload: { message_id: 'msg-running-1', action_id: 'act-running-1' },
    });
    seedEvent({
      id: 'evt-approval-1',
      kind: 'message.created',
      source_kind: 'message',
      source_id: 'msg-approval-1',
      status: 'approval_pending',
      claim_owner: 'channel-v2-worker',
      claim_token: 'tok-approval-1',
      claimed_at: createdAt,
      lease_expires_at: futureLease,
      payload: { message_id: 'msg-approval-1', action_id: 'act-approval-1' },
    });

    // Active leases in running & approval_pending reject concurrent claims
    assert.deepEqual(
      await claimUnifiedWorkLease({
        orgId: ORG_ID,
        employeeId: EMPLOYEE_ID,
        eventId: 'evt-running-1',
        workerId: 'worker-b',
        now: new Date(state.nowMs),
      }),
      { ok: false, reason: 'already_claimed' },
    );
    assert.deepEqual(
      await claimUnifiedWorkLease({
        orgId: ORG_ID,
        employeeId: EMPLOYEE_ID,
        eventId: 'evt-approval-1',
        workerId: 'worker-b',
        now: new Date(state.nowMs),
      }),
      { ok: false, reason: 'already_claimed' },
    );

    // Renew succeeds on both running and approval_pending
    const renewedRunning = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-running-1',
      claimToken: 'tok-running-1',
      leaseMs: 90_000,
      now: new Date(state.nowMs),
    });
    assert.equal(renewedRunning.ok, true);
    state.events.get('evt-running-1')!.lease_expires_at = new Date(Math.max(Date.now(), state.nowMs) + 120_000);

    const renewedApproval = await renewUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-approval-1',
      claimToken: 'tok-approval-1',
      leaseMs: 90_000,
      now: new Date(state.nowMs),
    });
    assert.equal(renewedApproval.ok, true);
    state.events.get('evt-approval-1')!.lease_expires_at = new Date(Math.max(Date.now(), state.nowMs) + 120_000);

    // Seed matching messages + actions + one unclaimed item
    state.messages.push(
      {
        id: 'msg-running-1',
        org_id: ORG_ID,
        space_id: SPACE_ID,
        user_id: HUMAN_USER_ID,
        user_name: 'Alice',
        content: 'In running state',
        parent_id: null,
        space_type: 'public',
        created_at: new Date(state.nowMs + 2_000),
      },
      {
        id: 'msg-approval-1',
        org_id: ORG_ID,
        space_id: SPACE_ID,
        user_id: HUMAN_USER_ID,
        user_name: 'Alice',
        content: 'In approval_pending state',
        parent_id: null,
        space_type: 'public',
        created_at: new Date(state.nowMs + 1_000),
      },
      {
        id: 'msg-free-r1',
        org_id: ORG_ID,
        space_id: SPACE_ID,
        user_id: HUMAN_USER_ID,
        user_name: 'Alice',
        content: 'Unclaimed message',
        parent_id: null,
        space_type: 'public',
        created_at: createdAt,
      },
    );
    state.actions.push(
      {
        id: 'act-running-1',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: 'evt-running-1',
        message_id: 'msg-running-1',
        action: 'task_create',
        params: { title: 'Running action' },
        status: 'pending',
        approval_tier: 'full',
        created_at: new Date(state.nowMs + 2_000),
      },
      {
        id: 'act-approval-1',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: 'evt-approval-1',
        message_id: 'msg-approval-1',
        action: 'task_create',
        params: { title: 'Approval pending action' },
        status: 'pending',
        approval_tier: 'full',
        created_at: new Date(state.nowMs + 1_000),
      },
      {
        id: 'act-free-r1',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: null,
        message_id: 'msg-free-r1',
        action: 'task_create',
        params: { title: 'Free action' },
        status: 'pending',
        approval_tier: 'full',
        created_at: createdAt,
      },
    );

    const pollPayload = parseToolPayload(await pollPendingWork({}, toolCtx));
    assert.deepEqual(pollPayload.pending_actions.map((a: { id: string }) => a.id), ['act-free-r1']);
    assert.equal(pollPayload.skipped_active_leases, 2);

    const unreadPayload = parseToolPayload(await fetchUnread({ caller_employee_slug: EMPLOYEE_SLUG }, toolCtx));
    assert.deepEqual(unreadPayload.unread_messages.map((m: { id: string }) => m.id), ['msg-free-r1']);
    assert.deepEqual(unreadPayload.pending_actions.map((a: { id: string }) => a.id), ['act-free-r1']);
    assert.equal(unreadPayload.skipped_active_leases, 4);

    // Cancel succeeds on live running and approval_pending leases
    const cancelledRunning = await cancelUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-running-1',
      claimToken: 'tok-running-1',
      reason: 'cancelled running',
      now: new Date(state.nowMs),
    });
    assert.equal(cancelledRunning.ok, true);

    const cancelledApproval = await cancelUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-approval-1',
      claimToken: 'tok-approval-1',
      reason: 'cancelled approval_pending',
      now: new Date(state.nowMs),
    });
    assert.equal(cancelledApproval.ok, true);

    // Expired lease in running status CAN be reclaimed by claimUnifiedWorkLease
    seedEvent({
      id: 'evt-expired-running',
      status: 'running',
      claim_owner: 'dead-worker',
      claim_token: 'tok-dead',
      claimed_at: new Date(state.nowMs - 120_000),
      lease_expires_at: new Date(state.nowMs - 1_000),
    });
    const reclaimed = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-expired-running',
      workerId: 'worker-takeover',
      leaseMs: 60_000,
      now: new Date(state.nowMs),
    });
    assert.equal(reclaimed.ok, true);
  });

  test('Finding 2: leased chat action linked via payload.pending_action_id and agent_actions.message_id is excluded by pollPendingWork', async () => {
    const liveExpiry = new Date(Math.max(Date.now(), state.nowMs) + 120_000);
    const createdAt = new Date(state.nowMs);

    // Event 1 links via payload.pending_action_id (as published by agent-employee-message.ts)
    seedEvent({
      id: 'evt-chat-pending-action',
      kind: 'message.created',
      source_kind: 'message',
      source_id: 'msg-chat-1',
      status: 'running',
      claim_owner: 'channel-v2-worker',
      claim_token: 'tok-chat-1',
      claimed_at: createdAt,
      lease_expires_at: liveExpiry,
      payload: {
        message_id: 'msg-chat-1',
        pending_action_id: 'act-linked-via-pending-action-id',
      },
    });

    // Event 2 links only via source_kind='message' / source_id -> matched by agent_actions.message_id
    seedEvent({
      id: 'evt-chat-source-msg',
      kind: 'message.created',
      source_kind: 'message',
      source_id: 'msg-chat-2',
      status: 'delivered',
      claim_owner: 'channel-v2-worker',
      claim_token: 'tok-chat-2',
      claimed_at: createdAt,
      lease_expires_at: liveExpiry,
      payload: {},
    });

    const refs = await loadActiveLeasedWorkRefs(ORG_ID, EMPLOYEE_ID, new Date(state.nowMs));
    assert.equal(refs.actionIds.has('act-linked-via-pending-action-id'), true);
    assert.equal(refs.messageIds.has('msg-chat-1'), true);
    assert.equal(refs.messageIds.has('msg-chat-2'), true);

    state.actions.push(
      {
        id: 'act-linked-via-pending-action-id',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: null,
        message_id: null,
        action: 'chat_mention',
        params: { content: 'Mention 1' },
        status: 'pending',
        approval_tier: 'auto',
        created_at: new Date(state.nowMs + 2_000),
      },
      {
        id: 'act-linked-via-message-id',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: null,
        message_id: 'msg-chat-2',
        action: 'chat_mention',
        params: { content: 'Mention 2' },
        status: 'pending',
        approval_tier: 'auto',
        created_at: new Date(state.nowMs + 1_000),
      },
      {
        id: 'act-unclaimed-chat',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: null,
        message_id: 'msg-chat-free',
        action: 'chat_mention',
        params: { content: 'Unclaimed mention' },
        status: 'pending',
        approval_tier: 'auto',
        created_at: createdAt,
      },
    );

    const pollPayload = parseToolPayload(await pollPendingWork({}, toolCtx));
    assert.deepEqual(
      pollPayload.pending_actions.map((a: { id: string }) => a.id),
      ['act-unclaimed-chat'],
    );
    assert.equal(pollPayload.skipped_active_leases, 2);
    // Internal helper fields are stripped from returned items
    assert.equal('channel_event_id' in pollPayload.pending_actions[0], false);
    assert.equal('message_id' in pollPayload.pending_actions[0], false);
    assert.equal('user_id' in pollPayload.pending_actions[0], false);
  });

  for (const [name, invoke] of [
    ['poll_pending_work', () => pollPendingWork({}, toolCtx)],
    ['fetch_unread', () => fetchUnread({ caller_employee_slug: EMPLOYEE_SLUG }, toolCtx)],
  ] as const) {
    test(name + ' atomically claims linked actions and excludes concurrent race losers', async () => {
      const createdAt = new Date(state.nowMs);
      seedEvent({
        id: 'evt-manual-claim-1',
        status: 'pending',
        source_kind: 'task',
        source_id: 'task-1',
      });
      seedEvent({
        id: 'evt-race-lost-1',
        status: 'pending',
        source_kind: 'task',
        source_id: 'task-2',
      });

      state.actions.push(
        {
          id: 'act-claim-win',
          org_id: ORG_ID,
          agent_employee_id: EMPLOYEE_ID,
          user_id: HUMAN_USER_ID,
          channel_event_id: 'evt-manual-claim-1',
          message_id: null,
          action: 'task_update',
          params: { title: 'Manual poll wins lease' },
          status: 'pending',
          approval_tier: 'full',
          created_at: new Date(state.nowMs + 2_000),
        },
        {
          id: 'act-claim-lose',
          org_id: ORG_ID,
          agent_employee_id: EMPLOYEE_ID,
          user_id: HUMAN_USER_ID,
          channel_event_id: 'evt-race-lost-1',
          message_id: null,
          action: 'task_update',
          params: { title: 'Concurrent Channel v2 wins lease' },
          status: 'pending',
          approval_tier: 'full',
          created_at: new Date(state.nowMs + 1_000),
        },
        {
          id: 'act-no-event',
          org_id: ORG_ID,
          agent_employee_id: EMPLOYEE_ID,
          user_id: HUMAN_USER_ID,
          channel_event_id: null,
          message_id: null,
          action: 'task_create',
          params: { title: 'Non-channel action' },
          status: 'pending',
          approval_tier: 'full',
          created_at: createdAt,
        },
      );

      // Simulate a concurrent Channel v2 worker claiming evt-race-lost-1 right before manual pickup
      state.onBeforeClaim = (eventId: string) => {
        if (eventId === 'evt-race-lost-1') {
          const evt = state.events.get('evt-race-lost-1')!;
          evt.status = 'delivered';
          evt.claim_owner = 'channel-v2-concurrent';
          evt.claim_token = 'tok-channel-v2-won';
          evt.claimed_at = new Date(state.nowMs);
          evt.lease_expires_at = new Date(Math.max(Date.now(), state.nowMs) + 120_000);
        }
      };

      const pollPayload = parseToolPayload(await invoke());
      assert.deepEqual(
        pollPayload.pending_actions.map((a: { id: string }) => a.id),
        ['act-claim-win', 'act-no-event'],
      );
      assert.equal(pollPayload.skipped_active_leases, 1);

      // Winner item carries real fenced lease token, lease_expires_at, AND channel_event_id for renew/cancel
      const wonItem = pollPayload.pending_actions[0];
      const claimedEvt = state.events.get('evt-manual-claim-1')!;
      assert.equal(claimedEvt.status, 'delivered');
      assert.equal(claimedEvt.claim_owner, `mcp-manual:${EMPLOYEE_ID}`);
      assert.equal(wonItem.claim_token, claimedEvt.claim_token);
      assert.equal(wonItem.lease_expires_at, claimedEvt.lease_expires_at?.toISOString());
      assert.equal(wonItem.channel_event_id, 'evt-manual-claim-1');

      // Non-channel item has no claim_token or channel_event_id
      assert.equal('claim_token' in pollPayload.pending_actions[1], false);
      assert.equal('channel_event_id' in pollPayload.pending_actions[1], false);

      // Subsequent Channel v2 claim on evt-manual-claim-1 fails closed with already_claimed
      const secondClaim = await claimUnifiedWorkLease({
        orgId: ORG_ID,
        employeeId: EMPLOYEE_ID,
        eventId: 'evt-manual-claim-1',
        workerId: 'channel-v2-late',
        now: new Date(state.nowMs),
      });
      assert.deepEqual(secondClaim, { ok: false, reason: 'already_claimed' });
    });
  }

  test('Finding 3 & 4: renewWorkLease/cancelWorkLease delegate cleanly and cancelUnifiedWorkLease rejects expired claim_token', async () => {
    // Use real-clock future expiry so helpers using default now() observe the live lease
    state.nowMs = Date.now();
    seedEvent({ id: 'evt-helper-1', source_id: 'msg-helper-1' });

    const claim = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-helper-1',
      workerId: `mcp-manual:${EMPLOYEE_ID}`,
      leaseMs: 60_000,
      now: new Date(state.nowMs),
    });
    assert.equal(claim.ok, true);
    if (!claim.ok) throw new Error('expected claim to succeed');

    // renewWorkLease delegates to renewUnifiedWorkLease using MCP ToolHandler (args, ctx) signature
    const renewRes = parseToolPayload(
      await renewWorkLease(
        {
          event_id: 'evt-helper-1',
          claim_token: claim.claimToken,
          lease_ms: 90_000,
        },
        toolCtx,
      ),
    );
    assert.equal(renewRes.ok, true);
    assert.equal(renewRes.event_id, 'evt-helper-1');
    assert.equal(renewRes.claim_token, claim.claimToken);
    assert.ok(typeof renewRes.lease_expires_at === 'string' && renewRes.lease_expires_at.length > 0);

    // Validation error when required fields missing
    const missingArgsRenew = await renewWorkLease({ event_id: 'evt-helper-1' }, toolCtx);
    assert.equal(missingArgsRenew.isError, true);

    // cancelWorkLease delegates to cancelUnifiedWorkLease on a live lease
    const cancelRes = parseToolPayload(
      await cancelWorkLease(
        {
          event_id: 'evt-helper-1',
          claim_token: claim.claimToken,
          reason: 'manual worker abort',
        },
        toolCtx,
      ),
    );
    assert.deepEqual(cancelRes, {
      ok: true,
      event_id: 'evt-helper-1',
      status: 'cancelled',
      reason: 'manual worker abort',
    });

    // Finding 4: expired claim_token MUST be rejected even before another worker reclaims!
    seedEvent({ id: 'evt-expired-cancel-1', source_id: 'msg-exp-cancel-1' });
    const expClaim = await claimUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-expired-cancel-1',
      workerId: 'worker-stale',
      leaseMs: 30_000,
      now: new Date(state.nowMs),
    });
    assert.equal(expClaim.ok, true);
    if (!expClaim.ok) throw new Error('expected expClaim to succeed');

    // Move clock past expiry WITHOUT any other worker reclaiming the row
    state.nowMs += 35_000;
    const expiredCancel = await cancelUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-expired-cancel-1',
      claimToken: expClaim.claimToken,
      reason: 'late cancel after lease expiry',
      now: new Date(state.nowMs),
    });
    assert.deepEqual(expiredCancel, { ok: false, reason: 'lease_expired_or_mismatch' });
    // Event must NOT have been cancelled
    assert.equal(state.events.get('evt-expired-cancel-1')?.status, 'delivered');

    // cancelWorkLease also surfaces rejection for an expired lease
    state.events.get('evt-expired-cancel-1')!.lease_expires_at = new Date(Math.min(Date.now(), state.nowMs) - 5_000);
    const expiredHelperCancel = await cancelWorkLease(
      {
        event_id: 'evt-expired-cancel-1',
        claim_token: expClaim.claimToken,
        reason: 'late cancel via helper',
      },
      toolCtx,
    );
    assert.equal(expiredHelperCancel.isError, true);
    assert.match(expiredHelperCancel.content[0]?.text ?? '', /lease_expired_or_mismatch/);

    // Verify both renew_work_lease and cancel_work_lease are wired in the MCP tool registry & schemas
    const mcpIndexSource = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../src/lib/mcp-tools/index.ts', import.meta.url), 'utf8'),
    );
    assert.match(mcpIndexSource, /renew_work_lease:\s*renewWorkLease/);
    assert.match(mcpIndexSource, /cancel_work_lease:\s*cancelWorkLease/);
    assert.match(mcpIndexSource, /name:\s*'renew_work_lease'/);
    assert.match(mcpIndexSource, /name:\s*'cancel_work_lease'/);
  });

  test('Finding 5: pagination applies active-lease exclusions BEFORE limit so newer leased rows never hide older available work', async () => {
    const liveExpiry = new Date(Math.max(Date.now(), state.nowMs) + 120_000);
    const baseTime = state.nowMs;

    // 3 NEWEST items are actively leased; 2 OLDER items are unclaimed and available.
    for (let i = 1; i <= 3; i += 1) {
      seedEvent({
        id: `evt-new-leased-${i}`,
        kind: 'message.created',
        source_kind: 'message',
        source_id: `msg-new-leased-${i}`,
        status: i === 1 ? 'running' : i === 2 ? 'approval_pending' : 'delivered',
        claim_owner: 'channel-v2-worker',
        claim_token: `tok-new-${i}`,
        claimed_at: new Date(baseTime + i * 1_000),
        lease_expires_at: liveExpiry,
        payload: {
          message_id: `msg-new-leased-${i}`,
          pending_action_id: `act-new-leased-${i}`,
        },
      });
      state.messages.push({
        id: `msg-new-leased-${i}`,
        org_id: ORG_ID,
        space_id: SPACE_ID,
        user_id: HUMAN_USER_ID,
        user_name: 'Alice',
        content: `Newer leased message ${i}`,
        parent_id: null,
        space_type: 'public',
        created_at: new Date(baseTime + 10_000 + i * 1_000),
      });
      state.actions.push({
        id: `act-new-leased-${i}`,
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: `evt-new-leased-${i}`,
        message_id: `msg-new-leased-${i}`,
        action: 'chat_mention',
        params: { title: `Newer leased action ${i}` },
        status: 'pending',
        approval_tier: 'auto',
        created_at: new Date(baseTime + 10_000 + i * 1_000),
      });
    }

    for (let i = 1; i <= 2; i += 1) {
      state.messages.push({
        id: `msg-older-free-${i}`,
        org_id: ORG_ID,
        space_id: SPACE_ID,
        user_id: HUMAN_USER_ID,
        user_name: 'Alice',
        content: `Older available message ${i}`,
        parent_id: null,
        space_type: 'public',
        created_at: new Date(baseTime + i * 1_000),
      });
      state.actions.push({
        id: `act-older-free-${i}`,
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        user_id: HUMAN_USER_ID,
        channel_event_id: null,
        message_id: `msg-older-free-${i}`,
        action: 'task_create',
        params: { title: `Older available action ${i}` },
        status: 'pending',
        approval_tier: 'full',
        created_at: new Date(baseTime + i * 1_000),
      });
    }

    // With limit=2, pollPendingWork MUST return the 2 older available actions (not empty!)
    const pollPayload = parseToolPayload(await pollPendingWork({ limit: 2 }, toolCtx));
    assert.deepEqual(
      pollPayload.pending_actions.map((a: { id: string }) => a.id),
      ['act-older-free-2', 'act-older-free-1'],
    );
    assert.equal(pollPayload.skipped_active_leases, 3);

    // With limit=2, fetchUnread MUST return both older available messages AND older available actions
    const unreadPayload = parseToolPayload(
      await fetchUnread({ caller_employee_slug: EMPLOYEE_SLUG, limit: 2 }, toolCtx),
    );
    assert.deepEqual(
      unreadPayload.unread_messages.map((m: { id: string }) => m.id),
      ['msg-older-free-2', 'msg-older-free-1'],
    );
    assert.deepEqual(
      unreadPayload.pending_actions.map((a: { id: string }) => a.id),
      ['act-older-free-2', 'act-older-free-1'],
    );
    assert.equal(unreadPayload.skipped_active_leases, 6);
  });
});
