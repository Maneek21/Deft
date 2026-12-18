/**
 * Phase C / WP4 — Unified Manual + Channel v2 Lease Claim & Fail-Closed Cutoff.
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

const ORG_ID = 'org-wp4-1';
const EMPLOYEE_ID = 'emp-wp4-1';
const EMPLOYEE_USER_ID = 'user-agent-wp4-1';
const EMPLOYEE_SLUG = 'wp4-agent';
const HUMAN_USER_ID = 'user-human-wp4-1';
const SPACE_ID = 'space-wp4-1';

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

function resolveSelect(tableName: string, whereClause: SQL | undefined): unknown[] {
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
      return Array.from(state.events.values()).filter((evt) => (
        compiled.params.includes(evt.org_id)
        && compiled.params.includes(evt.agent_employee_id)
        && (evt.status === 'delivered' || evt.status === 'acknowledged')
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
    return state.actions.filter((act) => act.org_id === ORG_ID && act.agent_employee_id === EMPLOYEE_ID);
  }

  if (tableName === 'messages') {
    return state.messages.filter((msg) => msg.org_id === ORG_ID);
  }

  return [];
}

function makeSelectChain() {
  let tableName = '';
  let whereClause: SQL | undefined;
  let limitVal: number | undefined;

  const run = () => {
    const rows = resolveSelect(tableName, whereClause);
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
  select: () => makeSelectChain(),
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

    // 3. Cancel unified lease
    if (compiled.sql.includes("SET status = 'cancelled'")) {
      const [reason, eventId, orgId, employeeId, claimToken] = compiled.params as [
        string | null,
        string,
        string,
        string,
        string,
      ];
      const evt = state.events.get(eventId);
      if (!evt || evt.org_id !== orgId || evt.agent_employee_id !== employeeId) {
        return { rows: [] };
      }
      if (['completed', 'failed', 'cancelled'].includes(evt.status)) {
        return { rows: [] };
      }
      if (evt.claim_token !== claimToken) {
        return { rows: [] };
      }

      const nowDate = new Date(state.nowMs);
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
  isChannelLeaseActive,
  filterUnclaimedChannelWork,
  claimUnifiedWorkLease,
  renewUnifiedWorkLease,
  cancelUnifiedWorkLease,
  loadActiveLeasedWorkRefs,
} = await import('../src/lib/agent-work-lease.js');

const { pollPendingWork } = await import('../src/lib/mcp-tools/cooperative.js');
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

describe('Phase C / WP4 — Unified Manual + Channel v2 Work Lease', () => {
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
    liveEvent.lease_expires_at = new Date(Date.now() + 120_000);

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

    const cancelled = await cancelUnifiedWorkLease({
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      eventId: 'evt-cancel-1',
      claimToken: claim.claimToken,
      reason: 'operator cancelled job',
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
});
