import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Hono } from 'hono';
import {
  DeftAgentBridgeClient,
  DeftAgentBridgeWorker,
  type FetchLike,
} from '../../../packages/agent-bridge/src/index.js';
import { McpAuthError } from '../src/lib/mcp-token.js';
import { agentChannelDeliveryAttempts, agentChannelEvents, agentEmployees } from '@deft/db/schema';

const ORG_ID = 'org-fencing-1';
const EMPLOYEE_ID = 'emp-eng-1';
const EMPLOYEE_SLUG = 'eng-reviewer';
const AGENT_USER_ID = 'user-agent-eng-1';
const SPACE_ID = 'space-eng-1';
const CHANNEL_TOKEN = 'deft_ch_live_server_fencing_token_12345';

type StoredChannelEvent = {
  id: string;
  org_id: string;
  agent_employee_id: string;
  kind: string;
  source_kind: string | null;
  source_id: string | null;
  space_id: string | null;
  thread_id: string | null;
  actor_user_id: string | null;
  payload: Record<string, unknown>;
  idempotency_key: string;
  status: string;
  claim_owner: string | null;
  claim_token: string | null;
  claimed_at: Date | null;
  lease_expires_at: Date | null;
  acked_at: Date | null;
  delivered_at: Date | null;
  delivery_count: number;
  runtime_session_key: string | null;
  work_outcome: string | null;
  outcome_detail: string | null;
  outcome_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

let tokenRevoked = false;
let employeePausedOrPostingOnly = false;
const eventsById = new Map<string, StoredChannelEvent>();
const sentMessages: Array<{ spaceId: string; content: string; parentId?: string | null }> = [];
const replyAttemptsByKey = new Map<string, { id: string; event_id: string; status: string; response_json?: unknown }>();

function resetServerState() {
  tokenRevoked = false;
  employeePausedOrPostingOnly = false;
  eventsById.clear();
  sentMessages.length = 0;
  replyAttemptsByKey.clear();
}

function seedChannelEvent(overrides: Partial<StoredChannelEvent> = {}): StoredChannelEvent {
  const now = new Date();
  const event: StoredChannelEvent = {
    id: overrides.id ?? 'evt-prod-1',
    org_id: ORG_ID,
    agent_employee_id: EMPLOYEE_ID,
    kind: 'message.created',
    source_kind: 'message',
    source_id: 'msg-trigger-1',
    space_id: SPACE_ID,
    thread_id: 'msg-trigger-1',
    actor_user_id: 'user-human-1',
    payload: { content: '@eng-reviewer check PR #42', is_dm: false },
    idempotency_key: 'msg:msg-trigger-1:emp-eng-1',
    status: 'pending',
    claim_owner: null,
    claim_token: null,
    claimed_at: null,
    lease_expires_at: null,
    acked_at: null,
    delivered_at: null,
    delivery_count: 0,
    runtime_session_key: null,
    work_outcome: null,
    outcome_detail: null,
    outcome_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
  eventsById.set(event.id, event);
  return event;
}

function makeTableSelectChain(cols?: Record<string, unknown>) {
  let selectedTable: unknown = null;
  const resolveRows = () => {
    if (selectedTable === agentEmployees || (cols && 'disabled_tools' in cols)) {
      return Promise.resolve(
        employeePausedOrPostingOnly
          ? []
          : [{ id: EMPLOYEE_ID, disabled_tools: [] }],
      );
    }
    if (selectedTable === agentChannelDeliveryAttempts) {
      if (cols && 'event_id' in cols && Object.keys(cols).length === 1) {
        const match = [...replyAttemptsByKey.values()].find(
          (row) => row.event_id === lastSelectedEventId,
        );
        return Promise.resolve(match ? [{ event_id: match.event_id }] : []);
      }
      return Promise.resolve([]);
    }
    if (selectedTable === agentChannelEvents || !selectedTable) {
      const target = (lastSelectedEventId ? eventsById.get(lastSelectedEventId) : null)
        ?? [...eventsById.values()][0]
        ?? null;
      return Promise.resolve(target ? [target] : []);
    }
    return Promise.resolve([]);
  };
  const chain: Record<string, unknown> = {
    from: (table: unknown) => {
      selectedTable = table;
      return chain;
    },
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => resolveRows(),
    then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      resolveRows().then(onFulfilled, onRejected),
    catch: (onRejected: (e: unknown) => unknown) => resolveRows().catch(onRejected),
    finally: (onFinally: () => void) => resolveRows().finally(onFinally),
  };
  return chain;
}

let lastSelectedEventId: string | null = null;

const mockDb = {
  select: (cols?: Record<string, unknown>) => makeTableSelectChain(cols),
  transaction: async <T>(fn: (tx: typeof mockDb) => Promise<T>): Promise<T> => fn(mockDb),
  insert: (table?: unknown) => ({
    values: (vals: Record<string, unknown>) => {
      const makeAttemptRow = () => ({
        id: `att-${crypto.randomUUID().slice(0, 8)}`,
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        event_id: String(vals?.event_id ?? lastSelectedEventId ?? ''),
        attempt_kind: String(vals?.attempt_kind ?? 'reply'),
        idempotency_key: String(vals?.idempotency_key ?? vals?.runtime_request_key ?? ''),
        status: 'started',
        request_json: vals?.request_json ?? {},
        updated_at: new Date(),
      });
      return {
        onConflictDoNothing: () => {
          const insertNow = () => {
            if (table === agentChannelDeliveryAttempts) {
              const key = `${String(vals?.direction ?? vals?.attempt_kind ?? 'reply')}:${String(vals?.idempotency_key ?? '')}`;
              if (replyAttemptsByKey.has(key)) {
                return [];
              }
              const rec = makeAttemptRow();
              replyAttemptsByKey.set(key, rec);
              return [rec];
            }
            return [makeAttemptRow()];
          };
          const inserted = insertNow();
          const p = Promise.resolve(inserted);
          return {
            returning: () => p,
            then: p.then.bind(p),
            catch: p.catch.bind(p),
            finally: p.finally.bind(p),
          };
        },
        returning: () => Promise.resolve([makeAttemptRow()]),
      };
    },
  }),
  delete: () => ({
    where: () => Promise.resolve([]),
  }),
  update: (table?: unknown) => ({
    set: (patch: Record<string, unknown>) => ({
      where: () => {
        if (table === agentChannelEvents) {
          const target = (lastSelectedEventId ? eventsById.get(lastSelectedEventId) : null)
            ?? [...eventsById.values()][0]
            ?? null;
          if (target && patch && typeof patch === 'object') {
            if (typeof patch.status === 'string') target.status = patch.status;
            if (patch.acked_at instanceof Date) target.acked_at = patch.acked_at;
            if (patch.lease_expires_at instanceof Date || patch.lease_expires_at === null) {
              target.lease_expires_at = patch.lease_expires_at;
            }
            if (typeof patch.work_outcome === 'string' || patch.work_outcome === null) {
              target.work_outcome = patch.work_outcome;
            }
            target.updated_at = new Date();
          }
          return {
            returning: () => Promise.resolve(target ? [{ ...target }] : []),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve(target ? [{ ...target }] : []).then(resolve),
          };
        }
        return {
          returning: () => Promise.resolve([{ id: 'updated-1' }]),
          then: (resolve: (v: unknown) => unknown) => Promise.resolve([{ id: 'updated-1' }]).then(resolve),
        };
      },
    }),
  }),
  execute: () => {
    if (tokenRevoked || employeePausedOrPostingOnly) {
      return Promise.resolve({ rows: [] });
    }
    const target = (lastSelectedEventId ? eventsById.get(lastSelectedEventId) : null)
      ?? [...eventsById.values()][0]
      ?? null;
    const latestMsg = sentMessages.at(-1) ?? null;
    return Promise.resolve({
      rows: target ? [{
        event_id: target.id,
        reply_id: latestMsg ? `msg-reply-${sentMessages.length}` : null,
        reply_content: latestMsg?.content ?? null,
      }] : [],
    });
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

// Import the REAL production hasActiveAgentChannelClaim implementation (unmocked!)
// so claim validation uses the exact production code path.
const realAgentChannelModule = await import('../src/lib/agent-channel.ts');
const realProductionHasActiveAgentChannelClaim = realAgentChannelModule.hasActiveAgentChannelClaim;

mock.module('../src/lib/agent-channel.js', {
  namedExports: {
    AGENT_CHANNEL_PROTOCOL_VERSION: 'deft.agent_channel.v2',
    AGENT_CHANNEL_CAPABILITIES: [
      'single_flight_claims',
      'renewable_leases',
      'fencing_tokens',
      'terminal_outcomes',
      'identity_bound_mcp',
      'wiki_memory_sync_v1',
      'runtime_reconciliation_v1',
      'runtime_attestation_v1',
    ],
    AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES: ['autonomous_platform_adapter_v1'],
    AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES: [
      'renewable_leases',
      'fencing_tokens',
      'terminal_outcomes',
      'runtime_reconciliation_v1',
      'runtime_attestation_v1',
    ],
    AGENT_CHANNEL_DEFAULT_LEASE_MS: 120_000,
    AGENT_CHANNEL_MIN_LEASE_MS: 30_000,
    AGENT_CHANNEL_MAX_LEASE_MS: 600_000,
    DEFT_BUILD_COMMIT: 'test',
    DEFT_RELEASE_VERSION: '0.3.0-preview.171',
    DEFT_SCHEMA_HEAD: '0.3.0-preview.171.4',
    getActiveAgentChannelRuntimeCorrelation: async () => null,
    channelEventTextAudienceSql: () => ({}),
    issueAgentChannelToken: async () => ({}),
    getAgentChannelPrincipal: async () => {
      if (tokenRevoked) {
        throw new McpAuthError(401, 'token_revoked', 'Channel token revoked or employee inactive');
      }
      return {
        org_id: ORG_ID,
        employee_id: EMPLOYEE_ID,
        employee_slug: EMPLOYEE_SLUG,
        employee_name: 'Eng Reviewer',
        user_id: AGENT_USER_ID,
        trust_level: 'standard',
        token_id: 'tok-live-1',
      };
    },
    findIdlePoll: async () => undefined,
    resolveAgentChannelBearer: async (rawBearer: string | undefined) => {
      const normalized = rawBearer?.startsWith('Bearer ') ? rawBearer.slice(7).trim() : rawBearer?.trim();
      if (!normalized || normalized !== CHANNEL_TOKEN || tokenRevoked) {
        throw new McpAuthError(401, 'unauthorized', 'Channel token revoked or unauthorized');
      }
      return {
        org_id: ORG_ID,
        employee_id: EMPLOYEE_ID,
        employee_slug: EMPLOYEE_SLUG,
        employee_name: 'Eng Reviewer',
        user_id: AGENT_USER_ID,
        trust_level: 'standard',
        token_id: 'tok-live-1',
      };
    },
    hasActiveAgentChannelClaim: realProductionHasActiveAgentChannelClaim,
    listPendingChannelEvents: async (params: { workerId: string; leaseMs?: number; limit?: number }) => {
      if (employeePausedOrPostingOnly) return [];
      const nowMs = Date.now();
      const claimed: StoredChannelEvent[] = [];
      for (const evt of eventsById.values()) {
        if (['completed', 'failed', 'cancelled'].includes(evt.status)) continue;
        const isLeased = Boolean(evt.claim_token && evt.lease_expires_at && evt.lease_expires_at.getTime() > nowMs);
        if (isLeased) continue;
        const leaseMs = Math.min(Math.max(params.leaseMs ?? 120_000, 1), 600_000);
        evt.status = evt.status === 'pending' ? 'delivered' : evt.status;
        evt.claim_owner = params.workerId;
        evt.claim_token = `tok-${params.workerId}-${crypto.randomUUID().slice(0, 8)}`;
        evt.claimed_at = new Date(nowMs);
        evt.lease_expires_at = new Date(nowMs + leaseMs);
        evt.delivery_count += 1;
        evt.delivered_at = evt.delivered_at ?? new Date(nowMs);
        lastSelectedEventId = evt.id;
        claimed.push({ ...evt });
        if (claimed.length >= (params.limit ?? 1)) break;
      }
      return claimed;
    },
    renewAgentChannelEventLease: async (params: { eventId: string; claimToken: string; leaseMs?: number }) => {
      const evt = eventsById.get(params.eventId);
      if (!evt || employeePausedOrPostingOnly) return null;
      if (!realProductionHasActiveAgentChannelClaim(evt, params.claimToken)) return null;
      const nowMs = Date.now();
      const leaseMs = Math.min(Math.max(params.leaseMs ?? 120_000, 1), 600_000);
      evt.lease_expires_at = new Date(nowMs + leaseMs);
      evt.updated_at = new Date(nowMs);
      return { ...evt };
    },
    touchAgentChannelConnection: async () => ({ id: 'conn-1', status: 'connected' }),
    updateAgentChannelCursor: async () => undefined,
    publishAgentChannelEvent: async () => ({ event: null, created: false }),
  },
});

mock.module('../src/lib/mcp-tools/writes.js', {
  namedExports: {
    executeSendMessage: async (args: { spaceId: string; content: string; parentId?: string | null }) => {
      sentMessages.push({ spaceId: args.spaceId, content: args.content, parentId: args.parentId ?? null });
      return {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            message_id: `msg-reply-${sentMessages.length}`,
            space_id: args.spaceId,
            user_id: AGENT_USER_ID,
            content: args.content,
            parent_id: args.parentId ?? null,
            created_at: new Date().toISOString(),
          }),
        }],
      };
    },
    executeTaskUpdate: async () => ({ isError: false, content: [] }),
    verifyParentMessageMatches: async () => true,
    executeTaskCreate: async () => ({ isError: false, content: [] }),
    projectForNewTask: async () => null,
    taskCreate: async () => ({ isError: false, content: [] }),
    taskUpdate: async () => ({ isError: false, content: [] }),
    executeMessagePost: async () => ({ isError: false, content: [] }),
    messagePost: async () => ({ isError: false, content: [] }),
    postingOnlyTargetRefusal: async () => null,
    sendMessage: async () => ({ isError: false, content: [] }),
  },
});

mock.module('../src/lib/employee-chat-post-guard.js', {
  namedExports: {
    checkEmployeeChatPost: async () => ({ ok: true }),
    chargeEmployeeChatPostOncePerAttempt: async () => ({ ok: true }),
  },
});

mock.module('../src/lib/mcp-tools/employee-space-access.js', {
  namedExports: {
    employeeCanAccessSpace: async () => true,
  },
});

const { agentChannelRoutes } = await import('../src/routes/agent-channel.js');

function createProductionChannelApp() {
  const app = new Hono();
  app.route('/api/agent-channel/v1', agentChannelRoutes);
  return app;
}

function makeAppFetch(app: Hono): FetchLike {
  return async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (init?.body && typeof init.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as { event_id?: unknown };
        if (typeof parsed.event_id === 'string' && parsed.event_id) {
          lastSelectedEventId = parsed.event_id;
        }
      } catch {
        // ignore non-json
      }
    }
    const req = new Request(rawUrl, init);
    return app.request(req);
  };
}

describe('Phase E — Production Agent Channel v2 Server Fencing & Revocation Enforcement', () => {
  test('two real DeftAgentBridgeWorker instances against production agentChannelRoutes + real hasActiveAgentChannelClaim enforce 409 STALE_CLAIM fencing so only active Worker B commits a reply', async () => {
    resetServerState();
    seedChannelEvent({ id: 'evt-fence-prod-1' });
    const app = createProductionChannelApp();
    const appFetch = makeAppFetch(app);

    const clientA = new DeftAgentBridgeClient({
      channelUrl: 'http://deft.local/api/agent-channel/v1',
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-a',
      fetchImpl: appFetch,
    });
    const clientB = new DeftAgentBridgeClient({
      channelUrl: 'http://deft.local/api/agent-channel/v1',
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-b',
      fetchImpl: appFetch,
    });

    let workerAEntered!: () => void;
    const workerAEnteredPromise = new Promise<void>((resolve) => {
      workerAEntered = resolve;
    });
    let workerAClaimToken = '';
    let workerAAborted = false;
    const workerAErrors: Array<{ phase: string; status?: number; code?: string }> = [];

    const workerA = new DeftAgentBridgeWorker({
      client: clientA,
      leaseMs: 120,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        workerAErrors.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async (event, ctx) => {
        workerAClaimToken = event.claim_token ?? '';
        workerAEntered();
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            workerAAborted = true;
            resolve();
            return;
          }
          ctx.signal.addEventListener('abort', () => {
            workerAAborted = true;
            resolve();
          }, { once: true });
          setTimeout(resolve, 600);
        });
        return { content: 'Stale reply from worker-a that MUST NOT land', outcome: 'completed' };
      },
    });

    const workerB = new DeftAgentBridgeWorker({
      client: clientB,
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      handler: async () => ({
        content: 'Authoritative reply from worker-b',
        outcome: 'completed',
      }),
    });

    // 1) Start Worker A; it polls GET /events, acks POST /ack, and begins executing its handler.
    const workerARun = workerA.runOnce();
    await workerAEnteredPromise;
    assert.ok(workerAClaimToken.startsWith('tok-worker-a-'));

    // 2) Expire Worker A's stored lease and have real Worker B take over via GET /events -> POST /ack -> POST /reply!
    const stored = eventsById.get('evt-fence-prod-1')!;
    stored.lease_expires_at = new Date(Date.now() - 1_000);
    const workerBCount = await workerB.runOnce();
    assert.equal(workerBCount, 1);

    // 3) Wait for Worker A to hit real POST /status -> 409 STALE_CLAIM from production agentChannelRoutes and abort.
    await workerARun;
    assert.equal(workerAAborted, true, 'Worker A ctx.signal must abort on 409 STALE_CLAIM from production /status');
    assert.ok(
      workerAErrors.some((e) => e.status === 409 && e.code === 'STALE_CLAIM'),
      `Expected production 409 STALE_CLAIM error on Worker A, got ${JSON.stringify(workerAErrors)}`,
    );

    // 4) Direct stale reply attempt by Worker A is ALSO fenced by real hasActiveAgentChannelClaim in POST /reply!
    await assert.rejects(
      () => clientA.replyEvent({
        eventId: 'evt-fence-prod-1',
        claimToken: workerAClaimToken,
        content: 'Late stale reply from worker-a',
        idempotencyKey: 'reply:evt-fence-prod-1:worker-a-late',
      }),
      (err: any) => err?.status === 409 && err?.code === 'STALE_CLAIM',
    );

    // 5) Exactly ONE durable message committed — from active Worker B.
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]?.content, 'Authoritative reply from worker-b');
  });

  test('production agentChannelRoutes enforces zero-grace-period revocation between claim and reply commit (401 revoked token & 403 paused/posting-only employee)', async () => {
    // Subcase A: channel token revoked AFTER claim+ack, BEFORE reply commit
    resetServerState();
    seedChannelEvent({ id: 'evt-revoke-token-1' });
    const app = createProductionChannelApp();
    const appFetch = makeAppFetch(app);

    const client = new DeftAgentBridgeClient({
      channelUrl: 'http://deft.local/api/agent-channel/v1',
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-revoke-a',
      fetchImpl: appFetch,
    });

    const errors: Array<{ phase: string; status?: number; code?: string }> = [];
    const worker = new DeftAgentBridgeWorker({
      client,
      leaseMs: 60_000,
      replyMaxAttempts: 3,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        errors.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async () => {
        // Revoke channel token mid-flight right before reply commit!
        tokenRevoked = true;
        return { content: 'Post-revocation reply that MUST be blocked', outcome: 'completed' };
      },
    });

    await worker.runOnce();
    assert.equal(sentMessages.length, 0, 'Revoked token must commit ZERO replies to Deft');
    assert.ok(
      errors.some((e) => e.phase === 'reply' && e.status === 401),
      `Expected production 401 refusal on /reply, got ${JSON.stringify(errors)}`,
    );

    // Subcase B: employee paused / switched to posting-only AFTER claim+ack, BEFORE reply commit
    resetServerState();
    seedChannelEvent({ id: 'evt-revoke-emp-2' });
    const errorsB: Array<{ phase: string; status?: number; code?: string }> = [];
    const workerB = new DeftAgentBridgeWorker({
      client,
      leaseMs: 60_000,
      replyMaxAttempts: 3,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        errorsB.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async () => {
        // Pause / restrict employee mid-flight right before reply commit!
        employeePausedOrPostingOnly = true;
        return { content: 'Post-pause reply that MUST be blocked', outcome: 'completed' };
      },
    });

    await workerB.runOnce();
    assert.equal(sentMessages.length, 0, 'Paused/restricted employee must commit ZERO replies to Deft');
    assert.ok(
      errorsB.some((e) => e.phase === 'reply' && e.status === 403),
      `Expected production 403 refusal on /reply, got ${JSON.stringify(errorsB)}`,
    );
  });
});
