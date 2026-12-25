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
import {
  agentChannelDeliveryAttempts,
  agentChannelEvents,
  agentEmployees,
  tasks,
} from '@deft/db/schema';

const ORG_ID = 'org-inplace-1';
const EMPLOYEE_ID = 'emp-supervised-1';
const EMPLOYEE_SLUG = 'code-reviewer';
const AGENT_USER_ID = 'user-agent-reviewer-1';
const CHANNEL_TOKEN = 'deft_ch_live_phase_f_supervised_inplace_token_12345';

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
  completed_at: Date | null;
  delivery_count: number;
  runtime_session_key: string | null;
  work_outcome: string | null;
  outcome_detail: string | null;
  outcome_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

type StoredTask = {
  id: string;
  project_id: string;
  visible: boolean;
  is_deleted: boolean;
};

type StoredAttempt = {
  id: string;
  org_id: string;
  agent_employee_id: string;
  event_id: string;
  direction: string;
  idempotency_key: string;
  status: string;
  request_json: Record<string, unknown>;
  response_json: Record<string, unknown> | null;
  error: string | null;
  updated_at: Date;
};

type AnchorCheckResult =
  | {
      ok: true;
      role: 'comment' | 'edit' | 'full';
      canComment: boolean;
      canEdit: boolean;
      blockId: string | null;
      anchor: Record<string, unknown> | null;
      documentRevision: number | null;
    }
  | {
      ok: false;
      reason: 'access_revoked' | 'comment_missing' | 'anchor_stale';
      detail: string;
    };

class MockCommentRefusal extends Error {
  constructor(readonly status: 400 | 403 | 404, readonly code: string, message: string) {
    super(message);
    this.name = 'CommentRefusal';
  }
}

const eventsById = new Map<string, StoredChannelEvent>();
const tasksById = new Map<string, StoredTask>();
const allowedProjectIds = new Set<string>();
const attemptsByKey = new Map<string, StoredAttempt>();
const postedTaskComments: Array<{ taskId: string; comment: string; employeeSlug: string; channelEventId?: string }> = [];
const postedDocumentReplies: Array<{ userId: string; orgId: string; documentId: string; commentId: string; body: unknown }> = [];
const sentMessages: Array<{ spaceId: string; content: string; parentId?: string | null }> = [];
const anchorVerificationCalls: Array<Record<string, unknown>> = [];
const cursorUpdates: Array<{ lastAckedEventId?: string | null }> = [];
const replyResponses: Array<{ status: number; body: Record<string, unknown> }> = [];

let lastSelectedEventId: string | null = null;
let lastReplyIdempotencyKey: string | null = null;
let activeAttemptKey: string | null = null;
let nextAnchorCheckResult: AnchorCheckResult = {
  ok: true,
  role: 'comment',
  canComment: true,
  canEdit: false,
  blockId: 'block-intro-1',
  anchor: { quote: 'quarterly rollout plan', from: '12', to: '34' },
  documentRevision: 4,
};

function resetState() {
  eventsById.clear();
  tasksById.clear();
  allowedProjectIds.clear();
  attemptsByKey.clear();
  postedTaskComments.length = 0;
  postedDocumentReplies.length = 0;
  sentMessages.length = 0;
  anchorVerificationCalls.length = 0;
  cursorUpdates.length = 0;
  replyResponses.length = 0;
  lastSelectedEventId = null;
  lastReplyIdempotencyKey = null;
  activeAttemptKey = null;
  nextAnchorCheckResult = {
    ok: true,
    role: 'comment',
    canComment: true,
    canEdit: false,
    blockId: 'block-intro-1',
    anchor: { quote: 'quarterly rollout plan', from: '12', to: '34' },
    documentRevision: 4,
  };
}

function seedEvent(overrides: Partial<StoredChannelEvent> = {}): StoredChannelEvent {
  const now = new Date();
  const event: StoredChannelEvent = {
    id: overrides.id ?? `evt-${crypto.randomUUID().slice(0, 8)}`,
    org_id: ORG_ID,
    agent_employee_id: EMPLOYEE_ID,
    kind: 'task.assigned',
    source_kind: 'task',
    source_id: 'task-1',
    space_id: null,
    thread_id: null,
    actor_user_id: 'user-human-1',
    payload: {},
    idempotency_key: `idem-${crypto.randomUUID().slice(0, 8)}`,
    status: 'pending',
    claim_owner: null,
    claim_token: null,
    claimed_at: null,
    lease_expires_at: null,
    acked_at: null,
    delivered_at: null,
    completed_at: null,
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

function makeSelectChain(cols?: Record<string, unknown>) {
  let selectedTable: unknown = null;
  const resolveRows = () => {
    if (selectedTable === agentEmployees) {
      return Promise.resolve([{ id: EMPLOYEE_ID, user_id: AGENT_USER_ID, disabled_tools: [] }]);
    }
    if (selectedTable === tasks) {
      const currentEvent = (lastSelectedEventId ? eventsById.get(lastSelectedEventId) : null)
        ?? [...eventsById.values()][0]
        ?? null;
      const task = currentEvent?.source_id ? tasksById.get(currentEvent.source_id) : null;
      if (!task || task.is_deleted) return Promise.resolve([]);
      return Promise.resolve([{
        id: task.id,
        project_id: task.project_id,
        visible: task.visible,
      }]);
    }
    if (selectedTable === agentChannelDeliveryAttempts) {
      if (cols && 'event_id' in cols && Object.keys(cols).length === 1) {
        const match = [...attemptsByKey.values()].find(
          (row) => row.event_id === lastSelectedEventId && row.direction === 'outbound_runtime',
        );
        return Promise.resolve(match ? [{ event_id: match.event_id }] : []);
      }
      if (lastReplyIdempotencyKey) {
        const match = attemptsByKey.get(`inbound_reply:${lastReplyIdempotencyKey}`) ?? null;
        return Promise.resolve(match ? [match] : []);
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

const mockDb = {
  select: (cols?: Record<string, unknown>) => makeSelectChain(cols),
  transaction: async <T>(fn: (tx: typeof mockDb) => Promise<T>): Promise<T> => fn(mockDb),
  insert: (table?: unknown) => ({
    values: (vals: Record<string, unknown>) => {
      const makeAttemptRow = (): StoredAttempt => ({
        id: `att-${crypto.randomUUID().slice(0, 8)}`,
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        event_id: String(vals?.event_id ?? lastSelectedEventId ?? ''),
        direction: String(vals?.direction ?? 'inbound_reply'),
        idempotency_key: String(vals?.idempotency_key ?? ''),
        status: String(vals?.status ?? 'started'),
        request_json: (vals?.request_json as Record<string, unknown>) ?? {},
        response_json: null,
        error: null,
        updated_at: new Date(),
      });
      return {
        onConflictDoNothing: () => {
          const insertNow = () => {
            if (table === agentChannelDeliveryAttempts) {
              const direction = String(vals?.direction ?? 'inbound_reply');
              const idemKey = String(vals?.idempotency_key ?? '');
              const compositeKey = `${direction}:${idemKey}`;
              if (attemptsByKey.has(compositeKey)) {
                return [];
              }
              const row = makeAttemptRow();
              attemptsByKey.set(compositeKey, row);
              if (direction === 'inbound_reply') {
                activeAttemptKey = compositeKey;
              }
              return [row];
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
        if (table === agentChannelDeliveryAttempts) {
          const key = activeAttemptKey ?? (lastReplyIdempotencyKey ? `inbound_reply:${lastReplyIdempotencyKey}` : null);
          const attempt = key ? attemptsByKey.get(key) : null;
          if (attempt && patch && typeof patch === 'object') {
            if (typeof patch.status === 'string') attempt.status = patch.status;
            if ('response_json' in patch) {
              attempt.response_json = (patch.response_json as Record<string, unknown> | null) ?? null;
            }
            if ('error' in patch) {
              attempt.error = typeof patch.error === 'string' ? patch.error : null;
            }
            attempt.updated_at = new Date();
          }
          const updated = attempt ? [{ id: attempt.id }] : [{ id: 'updated-attempt' }];
          return {
            returning: () => Promise.resolve(updated),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve(updated).then(resolve),
          };
        }
        if (table === agentChannelEvents) {
          const target = (lastSelectedEventId ? eventsById.get(lastSelectedEventId) : null)
            ?? [...eventsById.values()][0]
            ?? null;
          if (target && patch && typeof patch === 'object') {
            if (typeof patch.status === 'string') target.status = patch.status;
            if (patch.acked_at instanceof Date) target.acked_at = patch.acked_at;
            if (patch.completed_at instanceof Date) target.completed_at = patch.completed_at;
            if (patch.lease_expires_at instanceof Date || patch.lease_expires_at === null) {
              target.lease_expires_at = patch.lease_expires_at;
            }
            if (typeof patch.work_outcome === 'string' || patch.work_outcome === null) {
              target.work_outcome = patch.work_outcome;
            }
            if (typeof patch.outcome_detail === 'string' || patch.outcome_detail === null) {
              target.outcome_detail = patch.outcome_detail;
            }
            if (patch.outcome_at instanceof Date) target.outcome_at = patch.outcome_at;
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
    const target = (lastSelectedEventId ? eventsById.get(lastSelectedEventId) : null)
      ?? [...eventsById.values()][0]
      ?? null;
    return Promise.resolve({
      rows: target ? [{
        event_id: target.id,
        reply_id: null,
        reply_content: null,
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

// Use the REAL production hasActiveAgentChannelClaim implementation (unmocked!)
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
    getAgentChannelPrincipal: async () => ({
      org_id: ORG_ID,
      employee_id: EMPLOYEE_ID,
      employee_user_id: AGENT_USER_ID,
      employee_slug: EMPLOYEE_SLUG,
      trust_level: 'standard',
      runtime_kind: 'openclaw',
    }),
    findIdlePoll: async () => undefined,
    resolveAgentChannelBearer: async (rawBearer: string | undefined) => {
      const normalized = rawBearer?.startsWith('Bearer ') ? rawBearer.slice(7).trim() : rawBearer?.trim();
      if (!normalized || normalized !== CHANNEL_TOKEN) {
        throw new McpAuthError(401, 'unauthorized', 'Invalid channel token');
      }
      return {
        org_id: ORG_ID,
        employee_id: EMPLOYEE_ID,
        employee_user_id: AGENT_USER_ID,
        employee_slug: EMPLOYEE_SLUG,
        trust_level: 'standard',
        runtime_kind: 'openclaw',
      };
    },
    hasActiveAgentChannelClaim: realProductionHasActiveAgentChannelClaim,
    listPendingChannelEvents: async (params: { workerId: string; leaseMs?: number; limit?: number }) => {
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
      if (!evt || !realProductionHasActiveAgentChannelClaim(evt, params.claimToken)) return null;
      const nowMs = Date.now();
      const leaseMs = Math.min(Math.max(params.leaseMs ?? 120_000, 1), 600_000);
      evt.lease_expires_at = new Date(nowMs + leaseMs);
      evt.updated_at = new Date(nowMs);
      return { ...evt };
    },
    touchAgentChannelConnection: async () => ({ id: 'conn-1', status: 'connected' }),
    updateAgentChannelCursor: async (params: { lastAckedEventId?: string | null }) => {
      cursorUpdates.push({ lastAckedEventId: params.lastAckedEventId ?? null });
    },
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
    executeTaskUpdate: async (
      args: { caller_employee_slug: string; task_id: string; patch: { comment?: string } },
      ctx: { channel_event_id?: string },
    ) => {
      const commentText = args.patch.comment ?? '';
      postedTaskComments.push({
        taskId: args.task_id,
        comment: commentText,
        employeeSlug: args.caller_employee_slug,
        channelEventId: ctx.channel_event_id,
      });
      const commentId = `task-comment-${postedTaskComments.length}`;
      return {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            id: args.task_id,
            task_id: args.task_id,
            comment_id: commentId,
            content: commentText,
            updated_at: new Date().toISOString(),
          }),
        }],
      };
    },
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

mock.module('../src/lib/mcp-tools/employee-project-access.js', {
  namedExports: {
    employeeCanAccessProject: async (_ctx: unknown, projectId: string) => allowedProjectIds.has(projectId),
    employeeProjectAccessAllows: () => true,
    loadEmployeeProjectAccess: async () => ({
      resolved: true,
      userId: AGENT_USER_ID,
      unrestricted: false,
      projectIds: [...allowedProjectIds],
    }),
    defaultTaskProjectId: async () => [...allowedProjectIds][0] ?? null,
    noTaskProjectMessage: () => 'No project available',
    noProjectForNewTask: async () => null,
  },
});

mock.module('../src/lib/mcp-tools/employee-space-access.js', {
  namedExports: {
    employeeCanAccessSpace: async () => true,
  },
});

mock.module('../src/lib/employee-chat-post-guard.js', {
  namedExports: {
    checkEmployeeChatPost: async () => ({ ok: true }),
    chargeEmployeeChatPostOncePerAttempt: async () => ({ ok: true }),
  },
});

mock.module('../src/lib/agent-document-comment-dispatch.js', {
  namedExports: {
    DOCUMENT_COMMENT_EVENT_KIND: 'document.commented',
    DOCUMENT_COMMENT_SOURCE_KIND: 'document_comment',
    documentCommentEventIdempotencyKey: () => 'doc-comment-idem',
    extractDocumentCommentAnchorMetadata: () => ({ anchorQuote: null, anchorPosition: null }),
    dispatchMentionedAgentsOnDocumentComment: async () => ({ dispatched: [], skipped: [] }),
    verifyDocumentCommentReplyAnchor: async (params: Record<string, unknown>) => {
      anchorVerificationCalls.push(params);
      return nextAnchorCheckResult;
    },
  },
});

mock.module('../src/lib/document-comments.js', {
  namedExports: {
    CommentRefusal: MockCommentRefusal,
    replyToComment: async (
      userId: string,
      orgId: string,
      documentId: string,
      commentId: string,
      body: unknown,
    ) => {
      postedDocumentReplies.push({ userId, orgId, documentId, commentId, body });
      return { id: `doc-reply-${postedDocumentReplies.length}` };
    },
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
    activeAttemptKey = null;
    lastReplyIdempotencyKey = null;
    if (init?.body && typeof init.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as { event_id?: unknown; idempotency_key?: unknown };
        if (typeof parsed.event_id === 'string' && parsed.event_id) {
          lastSelectedEventId = parsed.event_id;
        }
        if (typeof parsed.idempotency_key === 'string' && parsed.idempotency_key) {
          lastReplyIdempotencyKey = parsed.idempotency_key;
        }
      } catch {
        // ignore non-json
      }
    }
    const req = new Request(rawUrl, init);
    const res = await app.request(req);
    if (rawUrl.endsWith('/reply')) {
      const cloned = await res.clone().json().catch(() => ({})) as Record<string, unknown>;
      replyResponses.push({ status: res.status, body: cloned });
    }
    return res;
  };
}

describe('Phase F — Supervised In-Place Replies for Tasks & Anchored Document Comments', () => {
  test('1) supervised worker replies in-place to task.assigned (space_id: null) with 200, posts 1 task comment, settles completed, and deduplicates retries', async () => {
    resetState();
    allowedProjectIds.add('proj-eng-1');
    tasksById.set('task-assign-1', {
      id: 'task-assign-1',
      project_id: 'proj-eng-1',
      visible: true,
      is_deleted: false,
    });
    seedEvent({
      id: 'evt-task-assigned-1',
      kind: 'task.assigned',
      source_kind: 'task',
      source_id: 'task-assign-1',
      space_id: null,
      payload: { task_id: 'task-assign-1', title: 'Fix billing race' },
    });

    const app = createProductionChannelApp();
    const appFetch = makeAppFetch(app);
    const client = new DeftAgentBridgeClient({
      channelUrl: 'http://deft.local/api/agent-channel/v1',
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-task-assigned',
      fetchImpl: appFetch,
    });

    let capturedClaimToken = '';
    const worker = new DeftAgentBridgeWorker({
      client,
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      handler: async (event) => {
        capturedClaimToken = event.claim_token ?? '';
        return {
          content: 'Picked up this task and reproduced the race condition.',
          outcome: 'completed',
        };
      },
    });

    const count = await worker.runOnce();
    assert.equal(count, 1);
    assert.equal(replyResponses.length, 1);
    assert.equal(replyResponses[0]?.status, 200);
    assert.equal(replyResponses[0]?.body.ok, true);
    assert.equal(replyResponses[0]?.body.reply_target, 'task_comment');
    assert.equal((replyResponses[0]?.body.result as Record<string, unknown>)?.comment_id, 'task-comment-1');
    assert.equal((replyResponses[0]?.body.event as Record<string, unknown>)?.status, 'completed');

    assert.equal(postedTaskComments.length, 1);
    assert.equal(postedTaskComments[0]?.taskId, 'task-assign-1');
    assert.equal(postedTaskComments[0]?.comment, 'Picked up this task and reproduced the race condition.');
    assert.equal(sentMessages.length, 0);

    const settled = eventsById.get('evt-task-assigned-1')!;
    assert.equal(settled.status, 'completed');
    assert.equal(settled.work_outcome, 'completed');
    assert.equal(settled.lease_expires_at, null);
    assert.ok(cursorUpdates.some((u) => u.lastAckedEventId === 'evt-task-assigned-1'));

    // Lost-response retry with the exact same idempotency key must NOT post a second task comment.
    const replay = await client.replyEvent({
      eventId: 'evt-task-assigned-1',
      claimToken: capturedClaimToken,
      content: 'Picked up this task and reproduced the race condition.',
      idempotencyKey: [...attemptsByKey.values()].find((a) => a.direction === 'inbound_reply')!.idempotency_key,
    });
    assert.equal(replay.ok, true);
    assert.equal((replay as unknown as Record<string, unknown>).idempotent, true);
    assert.equal((replay as unknown as Record<string, unknown>).reply_target, 'task_comment');
    assert.equal(postedTaskComments.length, 1);
  });

  test('2) supervised worker replies in-place to task.commented (space_id: null) with 200, posts 1 task comment, and settles completed', async () => {
    resetState();
    allowedProjectIds.add('proj-eng-2');
    tasksById.set('task-comment-42', {
      id: 'task-comment-42',
      project_id: 'proj-eng-2',
      visible: true,
      is_deleted: false,
    });
    seedEvent({
      id: 'evt-task-commented-42',
      kind: 'task.commented',
      source_kind: 'task',
      source_id: 'task-comment-42',
      space_id: null,
      payload: { task_id: 'task-comment-42', comment: '@code-reviewer please check retry backoff' },
    });

    const app = createProductionChannelApp();
    const client = new DeftAgentBridgeClient({
      channelUrl: 'http://deft.local/api/agent-channel/v1',
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-task-commented',
      fetchImpl: makeAppFetch(app),
    });

    const worker = new DeftAgentBridgeWorker({
      client,
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      handler: async () => ({
        content: 'Checked the retry backoff — capped jitter looks safe.',
        outcome: 'completed',
      }),
    });

    const count = await worker.runOnce();
    assert.equal(count, 1);
    assert.equal(replyResponses.length, 1);
    assert.equal(replyResponses[0]?.status, 200);
    assert.equal(replyResponses[0]?.body.reply_target, 'task_comment');
    assert.equal(postedTaskComments.length, 1);
    assert.equal(postedTaskComments[0]?.taskId, 'task-comment-42');
    assert.equal(postedTaskComments[0]?.comment, 'Checked the retry backoff — capped jitter looks safe.');
    assert.equal(sentMessages.length, 0);

    const settled = eventsById.get('evt-task-commented-42')!;
    assert.equal(settled.status, 'completed');
    assert.equal(settled.work_outcome, 'completed');
    assert.equal(settled.lease_expires_at, null);
  });

  test('3) supervised worker replies in-place to document.commented (space_id: null) after verifyDocumentCommentReplyAnchor, posts 1 thread reply, settles completed, and deduplicates retries', async () => {
    resetState();
    seedEvent({
      id: 'evt-doc-comment-1',
      kind: 'document.commented',
      source_kind: 'document_comment',
      source_id: 'comment-thread-99',
      space_id: null,
      payload: {
        document_id: 'doc-spec-1',
        comment_id: 'comment-thread-99',
        block_id: 'block-intro-1',
        anchor_quote: 'quarterly rollout plan',
        anchor_position: { block_id: 'block-intro-1', from: '12', to: '34' },
        text: '@code-reviewer does this timeline account for QA freeze?',
      },
    });

    const app = createProductionChannelApp();
    const client = new DeftAgentBridgeClient({
      channelUrl: 'http://deft.local/api/agent-channel/v1',
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-doc-comment',
      fetchImpl: makeAppFetch(app),
    });

    let capturedClaimToken = '';
    const worker = new DeftAgentBridgeWorker({
      client,
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      handler: async (event) => {
        capturedClaimToken = event.claim_token ?? '';
        return {
          content: 'We should add 3 days for QA freeze before launch.',
          outcome: 'completed',
        };
      },
    });

    const count = await worker.runOnce();
    assert.equal(count, 1);
    assert.equal(anchorVerificationCalls.length, 1);
    assert.equal(anchorVerificationCalls[0]?.orgId, ORG_ID);
    assert.equal(anchorVerificationCalls[0]?.documentId, 'doc-spec-1');
    assert.equal(anchorVerificationCalls[0]?.commentId, 'comment-thread-99');
    assert.equal(anchorVerificationCalls[0]?.employeeUserId, AGENT_USER_ID);
    assert.equal(anchorVerificationCalls[0]?.requiredRole, 'comment');
    assert.equal(anchorVerificationCalls[0]?.expectedBlockId, 'block-intro-1');
    assert.equal(anchorVerificationCalls[0]?.expectedAnchorQuote, 'quarterly rollout plan');
    assert.deepEqual(anchorVerificationCalls[0]?.expectedAnchorPosition, {
      block_id: 'block-intro-1',
      from: '12',
      to: '34',
    });

    assert.equal(postedDocumentReplies.length, 1);
    assert.equal(postedDocumentReplies[0]?.userId, AGENT_USER_ID);
    assert.equal(postedDocumentReplies[0]?.orgId, ORG_ID);
    assert.equal(postedDocumentReplies[0]?.documentId, 'doc-spec-1');
    assert.equal(postedDocumentReplies[0]?.commentId, 'comment-thread-99');
    assert.equal((postedDocumentReplies[0]?.body as { type?: string })?.type, 'doc');
    assert.equal(sentMessages.length, 0);
    assert.equal(postedTaskComments.length, 0);

    assert.equal(replyResponses.length, 1);
    assert.equal(replyResponses[0]?.status, 200);
    assert.equal(replyResponses[0]?.body.ok, true);
    assert.equal(replyResponses[0]?.body.reply_target, 'document_comment_reply');
    assert.equal((replyResponses[0]?.body.result as Record<string, unknown>)?.document_id, 'doc-spec-1');
    assert.equal((replyResponses[0]?.body.result as Record<string, unknown>)?.comment_id, 'comment-thread-99');
    assert.equal((replyResponses[0]?.body.result as Record<string, unknown>)?.reply_id, 'doc-reply-1');

    const settled = eventsById.get('evt-doc-comment-1')!;
    assert.equal(settled.status, 'completed');
    assert.equal(settled.work_outcome, 'completed');
    assert.equal(settled.lease_expires_at, null);

    // Lost-response retry with the exact same idempotency key must NOT post a duplicate document comment reply.
    const replay = await client.replyEvent({
      eventId: 'evt-doc-comment-1',
      claimToken: capturedClaimToken,
      content: 'We should add 3 days for QA freeze before launch.',
      idempotencyKey: [...attemptsByKey.values()].find((a) => a.direction === 'inbound_reply')!.idempotency_key,
    });
    assert.equal(replay.ok, true);
    assert.equal((replay as unknown as Record<string, unknown>).idempotent, true);
    assert.equal((replay as unknown as Record<string, unknown>).reply_target, 'document_comment_reply');
    assert.equal(postedDocumentReplies.length, 1);
  });

  test('4) stale claim token on supervised task or document comment reply fails closed with 409 STALE_CLAIM and writes zero comments/replies', async () => {
    resetState();
    allowedProjectIds.add('proj-eng-1');
    tasksById.set('task-stale-1', {
      id: 'task-stale-1',
      project_id: 'proj-eng-1',
      visible: true,
      is_deleted: false,
    });
    seedEvent({
      id: 'evt-task-stale-1',
      kind: 'task.assigned',
      source_kind: 'task',
      source_id: 'task-stale-1',
      space_id: null,
      status: 'delivered',
      claim_owner: 'worker-b',
      claim_token: 'tok-active-worker-b',
      lease_expires_at: new Date(Date.now() + 60_000),
    });
    seedEvent({
      id: 'evt-doc-stale-1',
      kind: 'document.commented',
      source_kind: 'document_comment',
      source_id: 'comment-stale-1',
      space_id: null,
      status: 'delivered',
      claim_owner: 'worker-b',
      claim_token: 'tok-active-worker-b',
      lease_expires_at: new Date(Date.now() + 60_000),
      payload: {
        document_id: 'doc-spec-1',
        comment_id: 'comment-stale-1',
        block_id: 'block-intro-1',
      },
    });

    const app = createProductionChannelApp();
    const client = new DeftAgentBridgeClient({
      channelUrl: 'http://deft.local/api/agent-channel/v1',
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-stale-a',
      fetchImpl: makeAppFetch(app),
    });

    await assert.rejects(
      () => client.replyEvent({
        eventId: 'evt-task-stale-1',
        claimToken: 'tok-expired-worker-a',
        content: 'Stale task comment that must not land',
        idempotencyKey: 'reply:evt-task-stale-1:stale',
      }),
      (err: any) => err?.status === 409 && err?.code === 'STALE_CLAIM',
    );

    await assert.rejects(
      () => client.replyEvent({
        eventId: 'evt-doc-stale-1',
        claimToken: 'tok-expired-worker-a',
        content: 'Stale doc reply that must not land',
        idempotencyKey: 'reply:evt-doc-stale-1:stale',
      }),
      (err: any) => err?.status === 409 && err?.code === 'STALE_CLAIM',
    );

    assert.equal(postedTaskComments.length, 0);
    assert.equal(postedDocumentReplies.length, 0);
    assert.equal(anchorVerificationCalls.length, 0);
  });

  test('5) revoked document access (403 DOCUMENT_ACCESS_REVOKED), missing thread (404 COMMENT_NOT_FOUND), and stale anchor (409 ANCHOR_STALE) fail closed with zero replies', async () => {
    const app = createProductionChannelApp();

    // 5a: access_revoked -> 403 DOCUMENT_ACCESS_REVOKED
    resetState();
    nextAnchorCheckResult = {
      ok: false,
      reason: 'access_revoked',
      detail: 'Employee no longer has comment access to this document',
    };
    seedEvent({
      id: 'evt-doc-revoked-1',
      kind: 'document.commented',
      source_kind: 'document_comment',
      source_id: 'comment-revoked-1',
      space_id: null,
      payload: {
        document_id: 'doc-private-1',
        comment_id: 'comment-revoked-1',
        block_id: 'block-1',
        anchor_quote: 'sensitive quote',
      },
    });
    const errorsRevoked: Array<{ phase: string; status?: number; code?: string }> = [];
    const workerRevoked = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: 'http://deft.local/api/agent-channel/v1',
        channelToken: CHANNEL_TOKEN,
        workerId: 'worker-doc-revoked',
        fetchImpl: makeAppFetch(app),
      }),
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        errorsRevoked.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async () => ({ content: 'Reply after doc access revoked', outcome: 'completed' }),
    });
    await workerRevoked.runOnce();
    assert.equal(postedDocumentReplies.length, 0);
    assert.ok(
      errorsRevoked.some((e) => e.phase === 'reply' && e.status === 403 && e.code === 'DOCUMENT_ACCESS_REVOKED'),
      `Expected 403 DOCUMENT_ACCESS_REVOKED, got ${JSON.stringify(errorsRevoked)}`,
    );

    // 5b: anchor_stale -> 409 ANCHOR_STALE
    resetState();
    nextAnchorCheckResult = {
      ok: false,
      reason: 'anchor_stale',
      detail: 'Anchored block was deleted or is no longer present in the document',
    };
    seedEvent({
      id: 'evt-doc-stale-anchor-1',
      kind: 'document.commented',
      source_kind: 'document_comment',
      source_id: 'comment-anchor-1',
      space_id: null,
      payload: {
        document_id: 'doc-spec-2',
        comment_id: 'comment-anchor-1',
        block_id: 'block-removed-9',
        anchor_quote: 'deleted section',
      },
    });
    const errorsStale: Array<{ phase: string; status?: number; code?: string }> = [];
    const workerStale = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: 'http://deft.local/api/agent-channel/v1',
        channelToken: CHANNEL_TOKEN,
        workerId: 'worker-doc-stale-anchor',
        fetchImpl: makeAppFetch(app),
      }),
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        errorsStale.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async () => ({ content: 'Reply on stale anchor', outcome: 'completed' }),
    });
    await workerStale.runOnce();
    assert.equal(postedDocumentReplies.length, 0);
    assert.ok(
      errorsStale.some((e) => e.phase === 'reply' && e.status === 409 && e.code === 'ANCHOR_STALE'),
      `Expected 409 ANCHOR_STALE, got ${JSON.stringify(errorsStale)}`,
    );

    // 5c: comment_missing -> 404 COMMENT_NOT_FOUND
    resetState();
    nextAnchorCheckResult = {
      ok: false,
      reason: 'comment_missing',
      detail: 'Comment thread does not exist or has been deleted',
    };
    seedEvent({
      id: 'evt-doc-missing-1',
      kind: 'document.commented',
      source_kind: 'document_comment',
      source_id: 'comment-deleted-1',
      space_id: null,
      payload: {
        document_id: 'doc-spec-2',
        comment_id: 'comment-deleted-1',
      },
    });
    const errorsMissing: Array<{ phase: string; status?: number; code?: string }> = [];
    const workerMissing = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: 'http://deft.local/api/agent-channel/v1',
        channelToken: CHANNEL_TOKEN,
        workerId: 'worker-doc-missing',
        fetchImpl: makeAppFetch(app),
      }),
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        errorsMissing.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async () => ({ content: 'Reply on deleted comment thread', outcome: 'completed' }),
    });
    await workerMissing.runOnce();
    assert.equal(postedDocumentReplies.length, 0);
    assert.ok(
      errorsMissing.some((e) => e.phase === 'reply' && e.status === 404 && e.code === 'COMMENT_NOT_FOUND'),
      `Expected 404 COMMENT_NOT_FOUND, got ${JSON.stringify(errorsMissing)}`,
    );
  });

  test('6) revoked project access or task visibility on supervised task reply fails closed with 403 FORBIDDEN and writes zero task comments', async () => {
    const app = createProductionChannelApp();

    // 6a: employee project access revoked mid-flight (employeeCanAccessProject -> false)
    resetState();
    allowedProjectIds.add('proj-secret-1');
    tasksById.set('task-revoked-proj-1', {
      id: 'task-revoked-proj-1',
      project_id: 'proj-secret-1',
      visible: true,
      is_deleted: false,
    });
    seedEvent({
      id: 'evt-task-revoked-proj-1',
      kind: 'task.assigned',
      source_kind: 'task',
      source_id: 'task-revoked-proj-1',
      space_id: null,
    });
    const errorsProj: Array<{ phase: string; status?: number; code?: string }> = [];
    const workerProj = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: 'http://deft.local/api/agent-channel/v1',
        channelToken: CHANNEL_TOKEN,
        workerId: 'worker-task-revoked-proj',
        fetchImpl: makeAppFetch(app),
      }),
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        errorsProj.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async () => {
        // Revoke project access before reply commit!
        allowedProjectIds.delete('proj-secret-1');
        return { content: 'Task comment after project access revoked', outcome: 'completed' };
      },
    });
    await workerProj.runOnce();
    assert.equal(postedTaskComments.length, 0);
    assert.ok(
      errorsProj.some((e) => e.phase === 'reply' && e.status === 403 && e.code === 'FORBIDDEN'),
      `Expected 403 FORBIDDEN for revoked project access, got ${JSON.stringify(errorsProj)}`,
    );

    // 6b: task restricted / visibility revoked mid-flight (visibleTaskSql -> false)
    resetState();
    allowedProjectIds.add('proj-eng-1');
    tasksById.set('task-restricted-1', {
      id: 'task-restricted-1',
      project_id: 'proj-eng-1',
      visible: true,
      is_deleted: false,
    });
    seedEvent({
      id: 'evt-task-restricted-1',
      kind: 'task.commented',
      source_kind: 'task',
      source_id: 'task-restricted-1',
      space_id: null,
    });
    const errorsVis: Array<{ phase: string; status?: number; code?: string }> = [];
    const workerVis = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: 'http://deft.local/api/agent-channel/v1',
        channelToken: CHANNEL_TOKEN,
        workerId: 'worker-task-restricted',
        fetchImpl: makeAppFetch(app),
      }),
      leaseMs: 60_000,
      replyMaxAttempts: 2,
      replyRetryBaseDelayMs: 5,
      onError: (err: any, ctx) => {
        errorsVis.push({ phase: ctx.phase, status: err?.status, code: err?.code });
      },
      handler: async () => {
        // Restrict task visibility before reply commit!
        tasksById.get('task-restricted-1')!.visible = false;
        return { content: 'Task comment after task restricted', outcome: 'completed' };
      },
    });
    await workerVis.runOnce();
    assert.equal(postedTaskComments.length, 0);
    assert.ok(
      errorsVis.some((e) => e.phase === 'reply' && e.status === 403 && e.code === 'FORBIDDEN'),
      `Expected 403 FORBIDDEN for restricted task visibility, got ${JSON.stringify(errorsVis)}`,
    );
  });
});
