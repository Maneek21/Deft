/**
 * End-to-End Qualification & Conformance Drills.
 *
 * Exercises real production logic across compact work records, voluntary
 * external decisions, portable agent bridge workers, access presets,
 * offboarding cutoffs, everyday mention routing, and personal MCP boundaries
 * without touching PostgreSQL or external networks.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import 'zod';
import { Hono } from 'hono';
import {
  agentEmployees,
  orgMembers,
  projects,
  tasks,
  teamMembers,
  teams,
  users,
} from '@deft/db/schema';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  DeftAgentBridgeClient,
  DeftAgentBridgeError,
  DeftAgentBridgeWorker,
  isClaimOrAuthCutoffError,
  isTransientBridgeError,
  type AgentChannelEvent,
  type FetchLike,
} from '../../../packages/agent-bridge/src/index.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';
import {
  CORE_HUMAN_TOOL_NAMES,
  WORK_HUMAN_TOOL_NAMES,
  filterHumanCatalogByProfile,
  parseMcpToolProfile,
} from '../src/lib/mcp-tool-profiles.js';
import {
  formatProviderUnavailableReply,
  resolveMentionHandleDestination,
} from '../src/lib/mention-handle-routing.js';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import type {
  ResolvedEmployeeOwner,
  ResolvedHumanOwner,
  StoredWorkRecordRow,
  WorkRecordDeps,
  WorkRecordSource,
} from '../src/lib/agent-work-records.js';
import type { ExternalDecisionDeps } from '../src/lib/external-decisions.js';

// ─── In-Memory DB & Queue Harness (Zero-Postgres Backing for Real Logic) ─────

type InMemoryUserRow = {
  id: string;
  name: string;
  email: string;
  kind: 'human' | 'agent' | 'system';
  is_agent: boolean;
  agent_employee_id: string | null;
};

type InMemoryEmployeeRow = {
  id: string;
  org_id: string;
  user_id: string;
  name: string;
  slug: string;
  created_by: string;
  is_active: boolean;
  is_deleted: boolean;
  is_byoa: boolean;
  runtime_kind: string;
  disabled_tools: string[];
  project_ids: string[] | null;
  space_ids: string[] | null;
  heartbeat_overrides: Record<string, unknown> | null;
};

type InMemoryTaskRow = {
  id: string;
  org_id: string;
  project_id: string;
  project_prefix: string | null;
  number: number;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assignee_id: string | null;
  is_deleted: boolean;
};

type InMemoryDbState = {
  users: Map<string, InMemoryUserRow>;
  activeMembers: Array<{ org_id: string; user_id: string }>;
  employees: InMemoryEmployeeRow[];
  teams: Array<{ id: string; org_id: string; is_archived: boolean }>;
  teamMembers: Array<{ org_id: string; team_id: string; user_id: string }>;
  projects: Array<{ id: string; org_id: string; is_archived: boolean; is_deleted: boolean }>;
  tasks: InMemoryTaskRow[];
  enqueuedJobs: Array<{ queue: string; name: string; data: unknown; opts: unknown }>;
};

const dbState: InMemoryDbState = {
  users: new Map(),
  activeMembers: [],
  employees: [],
  teams: [],
  teamMembers: [],
  projects: [],
  tasks: [],
  enqueuedJobs: [],
};

function extractBoundStrings(node: unknown, out: string[] = []): string[] {
  if (node === null || node === undefined) return out;
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractBoundStrings(item, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if ('value' in node && 'encoder' in node) {
    const val = (node as { value: unknown }).value;
    if (typeof val === 'string') {
      out.push(val);
      return out;
    }
    if (Array.isArray(val)) {
      for (const item of val) extractBoundStrings(item, out);
      return out;
    }
  }
  if ('queryChunks' in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
      extractBoundStrings(chunk, out);
    }
  }
  return out;
}

function makeQueryResult(rows: unknown[]) {
  const promise = Promise.resolve(rows) as Promise<unknown[]> & {
    innerJoin: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    leftJoin: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    where: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    orderBy: (...args: unknown[]) => ReturnType<typeof makeQueryResult>;
    limit: (...args: unknown[]) => Promise<unknown[]>;
  };
  promise.innerJoin = () => makeQueryResult(rows);
  promise.leftJoin = () => makeQueryResult(rows);
  promise.where = () => makeQueryResult(rows);
  promise.orderBy = () => makeQueryResult(rows);
  promise.limit = () => Promise.resolve(rows);
  return promise;
}

const mockDb = {
  select: () => ({
    from: (table: unknown) => {
      if (table === users) {
        return {
          where: (cond: unknown) => {
            const bound = extractBoundStrings(cond);
            const matched = bound
              .map((id) => dbState.users.get(id))
              .filter((row): row is InMemoryUserRow => Boolean(row));
            return makeQueryResult(matched);
          },
        };
      }
      if (table === orgMembers) {
        return {
          where: (cond: unknown) => {
            const bound = new Set(extractBoundStrings(cond));
            return makeQueryResult(dbState.activeMembers
              .filter(member => bound.has(member.org_id) && bound.has(member.user_id))
              .map(member => ({ id: member.user_id })));
          },
        };
      }
      if (table === agentEmployees) {
        return {
          where: (cond: unknown) => {
            const bound = new Set(extractBoundStrings(cond));
            const matched = dbState.employees.filter(
              (emp) => bound.has(emp.org_id) && bound.has(emp.id),
            );
            return makeQueryResult(matched);
          },
        };
      }
      if (table === teamMembers) {
        const handleWhere = (cond: unknown) => {
          const bound = new Set(extractBoundStrings(cond));
          const activeTeamIds = new Set(
            dbState.teams
              .filter((t) => !t.is_archived && bound.has(t.org_id))
              .map((t) => t.id),
          );
          const matched = dbState.teamMembers.filter(
            (tm) =>
              bound.has(tm.org_id)
              && bound.has(tm.user_id)
              && bound.has(tm.team_id)
              && activeTeamIds.has(tm.team_id),
          );
          return makeQueryResult(matched.map((tm) => ({ team_id: tm.team_id })));
        };
        return {
          innerJoin: () => ({ where: handleWhere }),
          where: handleWhere,
        };
      }
      if (table === tasks) {
        const handleWhere = (cond: unknown) => {
          const bound = new Set(extractBoundStrings(cond));
          const activeProjectIds = new Set(
            dbState.projects
              .filter((p) => !p.is_deleted && bound.has(p.org_id))
              .map((p) => p.id),
          );
          const matched = dbState.tasks.filter(
            (t) =>
              !t.is_deleted
              && bound.has(t.id)
              && bound.has(t.org_id)
              && activeProjectIds.has(t.project_id),
          );
          return makeQueryResult(
            matched.map((t) => ({
              id: t.id,
              project_id: t.project_id,
              project_prefix: t.project_prefix,
            })),
          );
        };
        return {
          innerJoin: () => ({ where: handleWhere }),
          where: handleWhere,
        };
      }
      if (table === projects) {
        return {
          where: (cond: unknown) => {
            const bound = new Set(extractBoundStrings(cond));
            const matched = dbState.projects.filter(
              (p) => !p.is_deleted && !p.is_archived && bound.has(p.org_id),
            );
            return makeQueryResult(matched.map((p) => ({ id: p.id })));
          },
        };
      }
      return makeQueryResult([]);
    },
  }),
};

mock.module(new URL('../src/lib/db.ts', import.meta.url).href, {
  namedExports: {
    db: mockDb,
    createQueueWakeListenerConnector: () => async () => ({}),
    connectQueueWakeListener: async () => ({}),
    adaptQueueWakeListener: () => ({}),
    ordinaryPoolUsage: () => ({ max: 1, total: 0, idle: 0, waiting: 0 }),
    withDbAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
    ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS: 3_000,
    withDbAdvisoryLease: async (_key: string, fn: () => Promise<unknown>) => ({
      acquired: true,
      value: await fn(),
    }),
    writeUnderDbAdvisoryLease: async (_key: string, fn: () => Promise<unknown>) => ({
      held: true,
      value: await fn(),
    }),
    closeDb: async () => {},
  },
});

mock.module(new URL('../src/lib/queues.ts', import.meta.url).href, {
  namedExports: {
    QUEUE_NAMES: {
      AGENT_JOBS: 'agent-jobs',
      SCHEDULED_JOBS: 'scheduled-jobs',
      EMAIL_SYNC: 'email-sync',
      OBSERVATION: 'observation',
    },
    RetryLaterJobError: class RetryLaterJobError extends Error {},
    jobPriorityRank: () => 0,
    enqueue: async (queue: string, name: string, data: unknown, opts?: unknown) => {
      dbState.enqueuedJobs.push({ queue, name, data, opts });
    },
    enqueueMany: async (queue: string, name: string, jobs: Array<{ data: unknown; delay?: unknown; orgId?: unknown; dedupeKey?: unknown }>, opts?: Record<string, unknown>) => {
      for (const job of jobs) {
        dbState.enqueuedJobs.push({ queue, name, data: job.data, opts: { ...opts, delay: job.delay, orgId: job.orgId, dedupeKey: job.dedupeKey } });
      }
    },
    enqueueOrRearmFailed: async () => {},
    dequeueJob: async () => null,
    renewJobLease: async () => true,
    completeJob: async () => {},
    failJob: async () => {},
    deferJob: async () => {},
    ensureCronJob: async () => {},
    cleanupStaleJobs: async () => 0,
    pruneFinishedJobs: async () => 0,
  },
});

// Dynamically import production modules AFTER db/queue harness mocks are registered.
const { dispatchAgentEmployeeTask } = await import('../src/lib/dispatch-agent-task.js');
const {
  canActorInvokeEmployee,
  canUserInvokeAgent,
  readAgentAccessPolicy,
} = await import('../src/lib/agent-access-policy.js');
const {
  WorkRecordError,
  getWorkRecord,
  projectWorkRecordForViewer,
  reconcileWorkRecordExternalOp,
  takeoverWorkRecord,
  upsertWorkRecord,
} = await import('../src/lib/agent-work-records.js');
const {
  EXTERNAL_DECISION_DISCLOSURE,
  authorizeExternalDecision,
  createExternalDecisionProposal,
  createInMemoryExternalDecisionStore,
  invalidateExternalDecisionsForTarget,
  reportExternalDecisionOutcome,
  verifyExternalDecisionOutcome,
} = await import('../src/lib/external-decisions.js');
const {
  filterUnclaimedChannelWork,
  isChannelLeaseActive,
} = await import('../src/lib/agent-work-lease.js');
const { createWorkRecordRoutes } = await import('../src/routes/work-records.js');
const {
  buildHumanToolSchemas,
  humanToolChallengeScope,
  humanToolHasRequiredScope,
  humanToolScopeError,
} = await import('../src/lib/mcp-tools/human.js');
const { toolSchemas } = await import('../src/lib/mcp-tools/index.js');
const {
  REMOTE_MCP_DEFAULT_READ_SCOPES,
  REMOTE_MCP_WRITE_SCOPES,
  normalizeScopes,
  profileForScopes,
} = await import('../src/lib/oauth-mcp.js');

// ─── Reusable In-Memory Work-Record Harness ──────────────────────────────────

type WorkRecordHarness = {
  rows: Map<string, StoredWorkRecordRow>;
  humans: Map<string, ResolvedHumanOwner>;
  employees: Map<string, ResolvedEmployeeOwner>;
  teamMemberships: Map<string, Set<string>>;
  taskAccess: Map<string, Set<string>>;
  documentAccess: Map<string, Set<string>>;
  spaceAccess: Map<string, Set<string>>;
  driveFileAccess: Map<string, Set<string>>;
  threadAccess: Map<string, Set<string>>;
  nowMs: number;
  idCounter: number;
  deps: WorkRecordDeps;
};

function k(orgId: string, id: string): string {
  return `${orgId}::${id}`;
}

function grantAccess(map: Map<string, Set<string>>, orgId: string, resourceId: string, userIds: string[]): void {
  const key = k(orgId, resourceId);
  const existing = map.get(key) ?? new Set<string>();
  for (const uid of userIds) existing.add(uid);
  map.set(key, existing);
}

function revokeAccess(map: Map<string, Set<string>>, orgId: string, resourceId: string, userId: string): void {
  map.get(k(orgId, resourceId))?.delete(userId);
}

function createWorkRecordHarness(): WorkRecordHarness {
  const harness: WorkRecordHarness = {
    rows: new Map(),
    humans: new Map(),
    employees: new Map(),
    teamMemberships: new Map(),
    taskAccess: new Map(),
    documentAccess: new Map(),
    spaceAccess: new Map(),
    driveFileAccess: new Map(),
    threadAccess: new Map(),
    nowMs: Date.parse('2026-12-18T16:00:00.000Z'),
    idCounter: 0,
    deps: {},
  };

  harness.deps = {
    now: () => {
      harness.nowMs += 1_000;
      return new Date(harness.nowMs);
    },
    generateId: () => {
      harness.idCounter += 1;
      return `wr_drill_${harness.idCounter}`;
    },
    findRecordRow: async (orgId, workRecordId) => {
      const stored = harness.rows.get(k(orgId, workRecordId));
      return stored ? structuredClone(stored) : null;
    },
    listRecordRows: async (orgId) => {
      const results: StoredWorkRecordRow[] = [];
      for (const row of harness.rows.values()) {
        if (row.orgId === orgId) results.push(structuredClone(row));
      }
      return results;
    },
    insertRecordRow: async (row) => {
      const key = k(row.orgId, row.record.work_record_id);
      if (harness.rows.has(key)) return false;
      harness.rows.set(key, structuredClone(row));
      return true;
    },
    updateRecordRow: async (row, expectedVersion, expectedOwner) => {
      const key = k(row.orgId, row.record.work_record_id);
      const current = harness.rows.get(key);
      if (!current) return false;
      if (current.record.version !== expectedVersion) return false;
      if (expectedOwner?.ownerKind !== undefined && current.record.owner_kind !== expectedOwner.ownerKind) {
        return false;
      }
      if (expectedOwner?.ownerId !== undefined && current.record.owner_id !== expectedOwner.ownerId) {
        return false;
      }
      harness.rows.set(key, structuredClone(row));
      return true;
    },
    findHumanMember: async (orgId, userId) => {
      const found = harness.humans.get(k(orgId, userId));
      return found ? { ...found } : null;
    },
    findEmployee: async (orgId, employeeId) => {
      const found = harness.employees.get(k(orgId, employeeId));
      return found ? structuredClone(found) : null;
    },
    canActorInvokeEmployee: async (orgId, employee, actorUserId) => {
      const policy = readAgentAccessPolicy(employee);
      const teamIds = Array.from(harness.teamMemberships.get(k(orgId, actorUserId)) ?? []);
      return canUserInvokeAgent({
        policy,
        ownerUserId: employee.created_by ?? '',
        actorUserId,
        actorTeamIds: teamIds,
      });
    },
    checkTaskAccess: async ({ orgId, userId, taskId }) =>
      Boolean(harness.taskAccess.get(k(orgId, taskId))?.has(userId)),
    checkDocumentAccess: async ({ orgId, userId, documentId }) =>
      Boolean(harness.documentAccess.get(k(orgId, documentId))?.has(userId)),
    checkSpaceAccess: async ({ orgId, userId, spaceId }) =>
      Boolean(harness.spaceAccess.get(k(orgId, spaceId))?.has(userId)),
    checkDriveFileAccess: async ({ orgId, userId, driveFileId }) =>
      Boolean(harness.driveFileAccess.get(k(orgId, driveFileId))?.has(userId)),
    checkThreadAccess: async ({ orgId, userId, threadId }) =>
      Boolean(harness.threadAccess.get(k(orgId, threadId))?.has(userId)),
  };

  return harness;
}

// ─── Reusable Shared In-Memory Channel v2 Contract Server ────────────────────

const CHANNEL_BASE_URL = 'https://deft.local/api/agent-channel/v1';
const CHANNEL_TOKEN = 'deft_ch_qualification_drill_secret_token_001';

type PostedChannelReply = {
  eventId: string;
  claimToken: string;
  workerId: string | null;
  content: string;
  idempotencyKey: string;
  outcome: string;
};

type ChannelServerHandle = {
  fetchImpl: FetchLike;
  events: AgentChannelEvent[];
  postedReplies: PostedChannelReply[];
  expireLeaseFor: (eventId: string) => void;
  setPaused: (paused: boolean) => void;
  setRevoked: (revoked: boolean) => void;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createInMemoryChannelV2Server(options: {
  initialEvents: Array<Partial<AgentChannelEvent> & { id: string; kind: string }>;
  token?: string;
  onStatusCall?: (details: {
    eventId?: string;
    claimToken?: string;
    workerId?: string;
    state: string;
    callCount: number;
  }) => void;
}): ChannelServerHandle {
  const validToken = options.token ?? CHANNEL_TOKEN;
  const events: AgentChannelEvent[] = options.initialEvents.map((item) => ({
    id: item.id,
    kind: item.kind,
    source_kind: item.source_kind ?? 'task',
    source_id: item.source_id ?? `src-${item.id}`,
    space_id: item.space_id !== undefined ? item.space_id : 'space-eng',
    thread_id: item.thread_id ?? null,
    payload: item.payload ?? {},
    status: item.status ?? 'pending',
    claim_token: item.claim_token ?? null,
    claim_owner: item.claim_owner ?? null,
    claimed_at: item.claimed_at ?? null,
    lease_expires_at: item.lease_expires_at ?? null,
    delivery_count: item.delivery_count ?? 0,
  }));

  const postedReplies: PostedChannelReply[] = [];
  const replyByIdempotencyKey = new Map<string, PostedChannelReply>();
  let paused = false;
  let revoked = false;
  let statusCallCount = 0;

  const isClaimable = (ev: AgentChannelEvent, nowMs: number): boolean => {
    if (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'cancelled') {
      return false;
    }
    if (!ev.claim_token || !ev.lease_expires_at) return true;
    const expiresMs = Date.parse(ev.lease_expires_at);
    return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
  };

  const hasValidClaim = (ev: AgentChannelEvent, claimToken: unknown, nowMs: number): boolean => {
    if (typeof claimToken !== 'string' || !claimToken.trim()) return false;
    if (ev.claim_token !== claimToken) return false;
    if (!ev.lease_expires_at) return false;
    return Date.parse(ev.lease_expires_at) > nowMs;
  };

  const fetchImpl: FetchLike = async (input, init) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization');
    const body = typeof init?.body === 'string' && init.body.length > 0
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : null;

    if (revoked || authorization !== `Bearer ${validToken}`) {
      return jsonResponse({ error: 'Channel token revoked or unauthorized', code: 'UNAUTHORIZED' }, 401);
    }
    if (paused) {
      return jsonResponse({ error: 'Agent employee is paused or inactive', code: 'FORBIDDEN' }, 403);
    }

    const routePath = url.pathname.slice('/api/agent-channel/v1'.length);
    const nowMs = Date.now();

    if (method === 'GET' && routePath === '/connect') {
      return jsonResponse({
        ok: true,
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
      });
    }

    if (method === 'GET' && routePath === '/events') {
      const limit = Math.max(1, Number(url.searchParams.get('limit') ?? '1'));
      const leaseMs = Math.max(50, Number(url.searchParams.get('lease_ms') ?? '120000'));
      const workerId = url.searchParams.get('worker_id') ?? 'unknown-worker';
      const claimed: AgentChannelEvent[] = [];

      for (const ev of events) {
        if (claimed.length >= limit) break;
        if (!isClaimable(ev, nowMs)) continue;
        ev.status = 'delivered';
        ev.claim_token = `claim_${workerId}_${randomUUID()}`;
        ev.claim_owner = workerId;
        ev.claimed_at = new Date(nowMs).toISOString();
        ev.lease_expires_at = new Date(nowMs + leaseMs).toISOString();
        ev.delivery_count = (ev.delivery_count ?? 0) + 1;
        claimed.push({ ...ev, payload: { ...ev.payload } });
      }

      return jsonResponse({
        ok: true,
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
        cursor: null,
        events: claimed,
      });
    }

    if (method === 'POST' && routePath === '/ack') {
      const eventId = String(body?.event_id ?? '');
      const claimToken = body?.claim_token;
      const state = String(body?.state ?? 'received');
      const leaseMs = Math.max(50, Number(body?.lease_ms ?? 120_000));
      const ev = events.find((item) => item.id === eventId);
      if (!ev) return jsonResponse({ error: 'Event not found', code: 'NOT_FOUND' }, 404);
      if (!hasValidClaim(ev, claimToken, nowMs)) {
        return jsonResponse({ error: 'Stale claim token or expired lease', code: 'STALE_CLAIM' }, 409);
      }

      if (state === 'received') {
        ev.status = 'acknowledged';
        ev.lease_expires_at = new Date(nowMs + leaseMs).toISOString();
      } else {
        ev.status = state;
        ev.claim_token = null;
        ev.claim_owner = null;
        ev.lease_expires_at = null;
      }
      return jsonResponse({ ok: true, event: { ...ev } });
    }

    if (method === 'POST' && routePath === '/status') {
      statusCallCount += 1;
      const eventId = typeof body?.event_id === 'string' ? body.event_id : undefined;
      const claimToken = typeof body?.claim_token === 'string' ? body.claim_token : undefined;
      const workerId = typeof body?.worker_id === 'string' ? body.worker_id : undefined;
      const state = String(body?.state ?? 'working');
      const leaseMs = Math.max(50, Number(body?.lease_ms ?? 120_000));

      options.onStatusCall?.({
        eventId,
        claimToken,
        workerId,
        state,
        callCount: statusCallCount,
      });

      // Re-check auth/pause in case the callback simulated an immediate cutoff.
      if (revoked) {
        return jsonResponse({ error: 'Channel token revoked or unauthorized', code: 'UNAUTHORIZED' }, 401);
      }
      if (paused) {
        return jsonResponse({ error: 'Agent employee is paused or inactive', code: 'FORBIDDEN' }, 403);
      }

      if (eventId) {
        const ev = events.find((item) => item.id === eventId);
        if (!ev) return jsonResponse({ error: 'Event not found', code: 'NOT_FOUND' }, 404);
        if (!hasValidClaim(ev, claimToken, Date.now())) {
          return jsonResponse({ error: 'Stale claim token or expired lease', code: 'STALE_CLAIM' }, 409);
        }
        ev.status = 'running';
        ev.lease_expires_at = new Date(Date.now() + leaseMs).toISOString();
        return jsonResponse({
          ok: true,
          state,
          detail: typeof body?.detail === 'string' ? body.detail : null,
          lease_expires_at: ev.lease_expires_at,
          event: { id: ev.id, status: ev.status, lease_expires_at: ev.lease_expires_at },
        });
      }

      return jsonResponse({ ok: true, state, detail: null });
    }

    if (method === 'POST' && routePath === '/reply') {
      const eventId = String(body?.event_id ?? '');
      const claimToken = body?.claim_token;
      const content = String(body?.content ?? '');
      const idempotencyKey = String(body?.idempotency_key ?? '');
      const outcome = String(body?.outcome ?? 'completed');
      const ev = events.find((item) => item.id === eventId);
      if (!ev) return jsonResponse({ error: 'Event not found', code: 'NOT_FOUND' }, 404);
      if (!hasValidClaim(ev, claimToken, nowMs)) {
        return jsonResponse({ error: 'Stale claim token or expired lease', code: 'STALE_CLAIM' }, 409);
      }

      if (idempotencyKey && replyByIdempotencyKey.has(idempotencyKey)) {
        return jsonResponse({
          ok: true,
          idempotent: true,
          outcome,
          result: replyByIdempotencyKey.get(idempotencyKey),
        });
      }

      const record: PostedChannelReply = {
        eventId,
        claimToken: String(claimToken),
        workerId: ev.claim_owner ?? null,
        content,
        idempotencyKey,
        outcome,
      };
      postedReplies.push(record);
      if (idempotencyKey) replyByIdempotencyKey.set(idempotencyKey, record);

      ev.status = outcome;
      ev.claim_token = null;
      ev.claim_owner = null;
      ev.lease_expires_at = null;

      return jsonResponse({
        ok: true,
        idempotent: false,
        outcome,
        result: { message_id: `msg_${postedReplies.length}`, content },
      });
    }

    return jsonResponse({ error: `Unhandled route ${method} ${routePath}`, code: 'NOT_FOUND' }, 404);
  };

  return {
    fetchImpl,
    events,
    postedReplies,
    expireLeaseFor: (eventId: string) => {
      const ev = events.find((item) => item.id === eventId);
      if (ev) {
        ev.lease_expires_at = new Date(Date.now() - 10_000).toISOString();
      }
    },
    setPaused: (value: boolean) => {
      paused = value;
    },
    setRevoked: (value: boolean) => {
      revoked = value;
    },
  };
}

// ─── Drill 1 — Marketing Revision, Audience Invalidation & Portable Handoff ──

let prevExternalDecisionCardsFlag: string | undefined;
before(() => {
  prevExternalDecisionCardsFlag = process.env.DEFT_EXTERNAL_DECISION_CARDS;
  process.env.DEFT_EXTERNAL_DECISION_CARDS = 'true';
});
after(() => {
  if (prevExternalDecisionCardsFlag === undefined) delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
  else process.env.DEFT_EXTERNAL_DECISION_CARDS = prevExternalDecisionCardsFlag;
});

describe('Drill 1 — Marketing Revision, Audience Invalidation & Portable Handoff', () => {
  test('invalidates stale audience approvals, preserves unresolved external ops on takeover, redacts revoked source IDs, and requires independent verification', async () => {
    const ORG_ID = 'org-acme-marketing';
    const REVIEWER_ALICE = 'user-alice-marketing-lead';
    const OPERATOR_BOB = 'user-bob-campaign-ops';
    const EMP_CAMPAIGN_A = 'emp-campaign-primary';
    const EMP_CAMPAIGN_A_USER = 'user-agent-campaign-primary';

    const TASK_CAMPAIGN_BRIEF = 'task-q4-launch-campaign';
    const DOC_PUBLIC_BRIEF = 'doc-public-campaign-brief';
    const DOC_CONFIDENTIAL_BOARD_MEMO = 'doc-confidential-board-memo';
    const TARGET_REF = 'hubspot:campaign:q4-product-launch';

    const harness = createWorkRecordHarness();
    harness.humans.set(k(ORG_ID, REVIEWER_ALICE), {
      userId: REVIEWER_ALICE,
      label: 'Alice Marketing Lead',
      role: 'admin',
      isActive: true,
    });
    harness.humans.set(k(ORG_ID, OPERATOR_BOB), {
      userId: OPERATOR_BOB,
      label: 'Bob Campaign Operator',
      role: 'member',
      isActive: true,
    });
    harness.employees.set(k(ORG_ID, EMP_CAMPAIGN_A), {
      employeeId: EMP_CAMPAIGN_A,
      userId: EMP_CAMPAIGN_A_USER,
      label: 'Campaign Planner',
      createdBy: REVIEWER_ALICE,
      heartbeatOverrides: { access_policy: { preset: 'workspace' } },
      projectIds: ['proj-marketing'],
      spaceIds: ['space-marketing'],
      disabledTools: [],
      isActive: true,
      isDeleted: false,
    });

    // Anchor task and public campaign brief are accessible to all participants.
    grantAccess(harness.taskAccess, ORG_ID, TASK_CAMPAIGN_BRIEF, [
      REVIEWER_ALICE,
      OPERATOR_BOB,
      EMP_CAMPAIGN_A_USER,
    ]);
    grantAccess(harness.documentAccess, ORG_ID, DOC_PUBLIC_BRIEF, [
      REVIEWER_ALICE,
      OPERATOR_BOB,
      EMP_CAMPAIGN_A_USER,
    ]);
    // Confidential board memo is accessible to Alice and the primary agent, NOT Bob.
    grantAccess(harness.documentAccess, ORG_ID, DOC_CONFIDENTIAL_BOARD_MEMO, [
      REVIEWER_ALICE,
      EMP_CAMPAIGN_A_USER,
    ]);

    const publicBriefSource: WorkRecordSource = {
      kind: 'document',
      id: DOC_PUBLIC_BRIEF,
      revision: 'rev-12',
      label: 'Q4 Launch Campaign Brief',
    };
    const confidentialMemoSource: WorkRecordSource = {
      kind: 'document',
      id: DOC_CONFIDENTIAL_BOARD_MEMO,
      revision: 'rev-3',
      label: 'Confidential Board Pricing Memo',
    };

    // Step 1: Create compact work record with both permitted sources and creative v3 output.
    const createdWorkRecord = await upsertWorkRecord(
      {
        org_id: ORG_ID,
        anchor_kind: 'task',
        anchor_id: TASK_CAMPAIGN_BRIEF,
        goal: 'Prepare and dispatch Q4 launch email campaign after review',
        owner_kind: 'employee',
        owner_id: EMP_CAMPAIGN_A,
        owner_label: 'Campaign Planner',
        permitted_sources: [publicBriefSource, confidentialMemoSource],
        outputs: [
          {
            kind: 'creative_asset',
            id: 'asset-launch-email',
            revision: 'v3',
            summary: 'Q4 launch email creative draft v3',
          },
        ],
      },
      harness.deps,
    );

    assert.equal(createdWorkRecord.created, true);
    assert.equal(createdWorkRecord.record.status, 'active');
    assert.equal(createdWorkRecord.record.permitted_sources.length, 2);
    assert.equal(createdWorkRecord.record.outputs.length, 1);
    assert.equal(createdWorkRecord.record.outputs[0]?.revision, 'v3');
    const workRecordId = createdWorkRecord.record.work_record_id;

    // Step 2: Propose external decisions (hubspot send_email) pinned to v3 + audience launch_v1.
    const decisionStore = createInMemoryExternalDecisionStore({
      employeeUsers: { [EMP_CAMPAIGN_A]: REVIEWER_ALICE },
    });
    let decisionClockMs = Date.parse('2026-12-18T16:10:00.000Z');
    const decisionDeps: ExternalDecisionDeps = {
      store: decisionStore,
      now: () => {
        decisionClockMs += 1_000;
        return new Date(decisionClockMs);
      },
      signingSecret: 'drill-1-signing-secret',
    };
    const expiresAt = new Date(decisionClockMs + 60 * 60 * 1000).toISOString();

    const v3PendingProposal = await createExternalDecisionProposal(
      {
        orgId: ORG_ID,
        employeeId: EMP_CAMPAIGN_A,
        employeeSlug: 'campaign-planner',
        proposal: {
          external_system: 'hubspot',
          external_operation: 'send_email',
          summary: 'Send Q4 launch email v3 to launch_v1 audience segment',
          target_ref: TARGET_REF,
          target_version: 'v3',
          audience_hash: 'aud:sha256:launch_v1',
          expires_at: expiresAt,
          idempotency_key: 'hubspot:send:q4-launch:v3-pending',
        },
      },
      decisionDeps,
    );
    assert.equal(v3PendingProposal.ok, true);
    if (!v3PendingProposal.ok) throw new Error('expected v3 proposal to succeed');
    assert.equal(v3PendingProposal.state, 'accepted');
    assert.equal(v3PendingProposal.decision.disclosure, EXTERNAL_DECISION_DISCLOSURE);
    assert.equal(v3PendingProposal.decision.verified, false);

    // Also create a second v3 decision that was already authorized before the upstream audience change.
    const v3PreAuthorizedProposal = await createExternalDecisionProposal(
      {
        orgId: ORG_ID,
        employeeId: EMP_CAMPAIGN_A,
        employeeSlug: 'campaign-planner',
        proposal: {
          external_system: 'hubspot',
          external_operation: 'send_email',
          summary: 'Send Q4 launch email v3 batch B to launch_v1 audience segment',
          target_ref: TARGET_REF,
          target_version: 'v3',
          audience_hash: 'aud:sha256:launch_v1',
          expires_at: expiresAt,
          idempotency_key: 'hubspot:send:q4-launch:v3-preauth',
        },
      },
      decisionDeps,
    );
    assert.equal(v3PreAuthorizedProposal.ok, true);
    if (!v3PreAuthorizedProposal.ok) throw new Error('expected second v3 proposal to succeed');

    const preAuth = await authorizeExternalDecision(
      {
        orgId: ORG_ID,
        decisionId: v3PreAuthorizedProposal.decision.decision_id,
        actorUserId: REVIEWER_ALICE,
        liveSnapshot: {
          target_ref: TARGET_REF,
          target_version: 'v3',
          audience_hash: 'aud:sha256:launch_v1',
        },
        requireLiveSnapshot: true,
      },
      decisionDeps,
    );
    assert.equal(preAuth.ok, true);

    // Step 3: Audience definition changes from aud:sha256:launch_v1 to aud:sha256:launch_v2.
    // 3a) Direct authorization attempt against the pending v3 decision MUST reject with AUDIENCE_DRIFT.
    const driftedAuth = await authorizeExternalDecision(
      {
        orgId: ORG_ID,
        decisionId: v3PendingProposal.decision.decision_id,
        actorUserId: REVIEWER_ALICE,
        liveSnapshot: {
          target_ref: TARGET_REF,
          target_version: 'v3',
          audience_hash: 'aud:sha256:launch_v2',
        },
        requireLiveSnapshot: true,
      },
      decisionDeps,
    );
    assert.equal(driftedAuth.ok, false);
    if (driftedAuth.ok) throw new Error('expected AUDIENCE_DRIFT rejection');
    assert.equal(driftedAuth.code, 'AUDIENCE_DRIFT');
    assert.equal(driftedAuth.state, 'invalidated');
    assert.equal(driftedAuth.decision?.authorization_digest, null);

    // 3b) Upstream invalidation sweeps the pre-authorized v3 decision as well.
    const invalidated = await invalidateExternalDecisionsForTarget(
      {
        orgId: ORG_ID,
        targetRef: TARGET_REF,
        currentAudienceHash: 'aud:sha256:launch_v2',
        reason: 'Marketing excluded churned enterprise accounts from launch segment.',
        actorUserId: REVIEWER_ALICE,
      },
      decisionDeps,
    );
    assert.equal(invalidated.ok, true);
    assert.equal(invalidated.invalidated_count, 1);
    assert.equal(invalidated.invalidated[0]?.decision_id, v3PreAuthorizedProposal.decision.decision_id);
    assert.equal(invalidated.invalidated[0]?.code, 'AUDIENCE_DRIFT');
    assert.equal(invalidated.invalidated[0]?.state, 'invalidated');

    // Old review can never authorize or report a changed send.
    const staleReAuth = await authorizeExternalDecision(
      {
        orgId: ORG_ID,
        decisionId: v3PreAuthorizedProposal.decision.decision_id,
        actorUserId: REVIEWER_ALICE,
        liveSnapshot: {
          target_ref: TARGET_REF,
          target_version: 'v3',
          audience_hash: 'aud:sha256:launch_v2',
        },
      },
      decisionDeps,
    );
    assert.equal(staleReAuth.ok, false);
    if (staleReAuth.ok) throw new Error('expected stale decision re-auth to fail');
    assert.equal(staleReAuth.code, 'AUDIENCE_DRIFT');
    assert.equal(staleReAuth.state, 'invalidated');

    const staleReport = await reportExternalDecisionOutcome(
      {
        orgId: ORG_ID,
        employeeId: EMP_CAMPAIGN_A,
        employeeSlug: 'campaign-planner',
        report: {
          decision_id: v3PreAuthorizedProposal.decision.decision_id,
          outcome_status: 'reported',
          external_id: 'hs_stale_should_fail',
        },
      },
      decisionDeps,
    );
    assert.equal(staleReport.ok, false);
    if (staleReport.ok) throw new Error('expected stale decision report to fail');
    assert.equal(staleReport.code, 'DECISION_INVALIDATED');

    // Step 4: Propose fresh v4 decision pinned to target_version v4 + aud:sha256:launch_v2 and authorize.
    const v4Proposal = await createExternalDecisionProposal(
      {
        orgId: ORG_ID,
        employeeId: EMP_CAMPAIGN_A,
        employeeSlug: 'campaign-planner',
        proposal: {
          external_system: 'hubspot',
          external_operation: 'send_email',
          summary: 'Send revised Q4 launch email v4 to updated launch_v2 audience',
          target_ref: TARGET_REF,
          target_version: 'v4',
          audience_hash: 'aud:sha256:launch_v2',
          expires_at: expiresAt,
          idempotency_key: 'hubspot:send:q4-launch:v4',
        },
      },
      decisionDeps,
    );
    assert.equal(v4Proposal.ok, true);
    if (!v4Proposal.ok) throw new Error('expected v4 proposal to succeed');

    const v4Auth = await authorizeExternalDecision(
      {
        orgId: ORG_ID,
        decisionId: v4Proposal.decision.decision_id,
        actorUserId: REVIEWER_ALICE,
        liveSnapshot: {
          target_ref: TARGET_REF,
          target_version: 'v4',
          audience_hash: 'aud:sha256:launch_v2',
        },
        requireLiveSnapshot: true,
        note: 'Reviewed v4 copy and updated launch_v2 audience.',
      },
      decisionDeps,
    );
    assert.equal(v4Auth.ok, true);
    if (!v4Auth.ok) throw new Error('expected v4 authorization to succeed');
    assert.equal(v4Auth.state, 'authorized');
    assert.ok(v4Auth.authorization_digest.startsWith('hmac-sha256:'));
    assert.equal(v4Auth.decision.result.freshness_verification_mode, 'snapshot_verified');

    // Step 5: Simulate lost confirmation after HubSpot dispatch — record unresolved external op.
    const opId = 'op-hubspot-send-v4';
    const opIdempotencyKey = 'hubspot:send_email:q4-launch:v4';
    const withUnresolvedOp = await upsertWorkRecord(
      {
        org_id: ORG_ID,
        work_record_id: workRecordId,
        anchor_kind: 'task',
        anchor_id: TASK_CAMPAIGN_BRIEF,
        goal: 'Prepare and dispatch Q4 launch email campaign after review',
        owner_kind: 'employee',
        owner_id: EMP_CAMPAIGN_A,
        outputs: [
          {
            kind: 'creative_asset',
            id: 'asset-launch-email',
            revision: 'v4',
            summary: 'Revised Q4 launch email creative v4',
          },
        ],
        unresolved_external_ops: [
          {
            op_id: opId,
            external_system: 'hubspot',
            operation: 'send_email',
            target_ref: TARGET_REF,
            target_version: 'v4',
            audience_hash: 'aud:sha256:launch_v2',
            state: 'submitted_unconfirmed',
            idempotency_key: opIdempotencyKey,
            detail: 'HTTP timeout before HubSpot confirmation returned; check external send log before retrying.',
          },
        ],
        expected_version: createdWorkRecord.record.version,
      },
      harness.deps,
    );
    assert.equal(withUnresolvedOp.record.status, 'waiting_external');
    assert.equal(withUnresolvedOp.requires_external_reconciliation, true);
    assert.equal(withUnresolvedOp.record.unresolved_external_ops.length, 1);
    assert.equal(withUnresolvedOp.record.unresolved_external_ops[0]?.state, 'submitted_unconfirmed');

    // Step 6: Execute portable takeover to Bob (who lacks access to the confidential board memo).
    const takeover = await takeoverWorkRecord(
      {
        org_id: ORG_ID,
        work_record_id: workRecordId,
        next_owner_kind: 'human',
        next_owner_id: OPERATOR_BOB,
        initiated_by_user_id: REVIEWER_ALICE,
        reason: 'Primary runtime timed out awaiting HubSpot delivery confirmation.',
        expected_version: withUnresolvedOp.record.version,
      },
      harness.deps,
    );

    // Confidential board memo is stripped from permitted_sources and recorded internally.
    assert.deepEqual(
      takeover.permitted_sources.map((s) => s.id),
      [DOC_PUBLIC_BRIEF],
    );
    assert.deepEqual(
      takeover.revoked_sources.map((s) => s.id),
      [DOC_CONFIDENTIAL_BOARD_MEMO],
    );
    assert.deepEqual(
      takeover.record.permitted_sources.map((s) => s.id),
      [DOC_PUBLIC_BRIEF],
    );
    assert.equal(takeover.record.handoff_history.length, 1);
    assert.deepEqual(
      takeover.record.handoff_history[0]?.revoked_source_ids,
      [DOC_CONFIDENTIAL_BOARD_MEMO],
    );
    assert.equal(takeover.record.handoff_history[0]?.unresolved_ops_carried, 1);

    // Unresolved external op is preserved intact so the replacement cannot duplicate the send.
    assert.equal(takeover.requires_external_reconciliation, true);
    assert.equal(takeover.record.status, 'waiting_external');
    assert.equal(takeover.record.unresolved_external_ops.length, 1);
    assert.equal(takeover.record.unresolved_external_ops[0]?.op_id, opId);
    assert.equal(takeover.record.unresolved_external_ops[0]?.state, 'submitted_unconfirmed');
    assert.equal(takeover.record.unresolved_external_ops[0]?.idempotency_key, opIdempotencyKey);

    // Viewer projection for Bob redacts raw revoked_source_ids and exposes only revoked_source_count: 1.
    const bobView = await projectWorkRecordForViewer(
      ORG_ID,
      'human',
      OPERATOR_BOB,
      takeover.record,
      harness.deps,
    );
    assert.deepEqual(
      bobView.permitted_sources.map((s) => s.id),
      [DOC_PUBLIC_BRIEF],
    );
    assert.deepEqual(bobView.handoff_history[0]?.revoked_source_ids, []);
    assert.equal(bobView.handoff_history[0]?.revoked_source_count, 1);
    assert.equal(
      JSON.stringify(bobView).includes(DOC_CONFIDENTIAL_BOARD_MEMO),
      false,
      'Viewer projection must never leak the confidential board memo ID',
    );

    // Step 7: Reconcile the external op once HubSpot send receipt is confirmed.
    const reconciled = await reconcileWorkRecordExternalOp(
      {
        org_id: ORG_ID,
        work_record_id: workRecordId,
        op_id_or_key: opId,
        state: 'resolved',
        external_id: 'hs_email_batch_98765',
        detail: 'Confirmed single delivery in HubSpot activity log.',
        expected_version: takeover.record.version,
      },
      harness.deps,
    );
    assert.equal(reconciled.idempotent_replay, false);
    assert.equal(reconciled.op.state, 'resolved');
    assert.equal(reconciled.op.external_id, 'hs_email_batch_98765');
    assert.equal(reconciled.requires_external_reconciliation, false);
    assert.equal(reconciled.record.status, 'active');

    // Step 8: Agent reports the external outcome -> verified remains false.
    const reported = await reportExternalDecisionOutcome(
      {
        orgId: ORG_ID,
        employeeId: EMP_CAMPAIGN_A,
        employeeSlug: 'campaign-planner',
        requireLiveSnapshot: true,
        report: {
          decision_id: v4Proposal.decision.decision_id,
          outcome_status: 'reported',
          external_id: 'hs_email_batch_98765',
          external_url: 'https://app.hubspot.com/email/98765',
          detail: 'Confirmed HubSpot batch send completed for v4 launch_v2.',
          live_snapshot: {
            target_ref: TARGET_REF,
            target_version: 'v4',
            audience_hash: 'aud:sha256:launch_v2',
          },
          idempotency_key: 'report:hubspot:q4-launch:v4',
        },
      },
      decisionDeps,
    );
    assert.equal(reported.ok, true);
    if (!reported.ok) throw new Error('expected outcome report to succeed');
    assert.equal(reported.state, 'reported');
    assert.equal(reported.verified, false);
    assert.equal(reported.decision.verified, false);

    // Step 9: Operator independently verifies the external outcome -> verified flips to true.
    const verified = await verifyExternalDecisionOutcome(
      {
        orgId: ORG_ID,
        decisionId: v4Proposal.decision.decision_id,
        verifiedByUserId: REVIEWER_ALICE,
        verificationSource: 'hubspot_delivery_receipt',
        verificationNote: 'Checked HubSpot send log: 1 batch sent to launch_v2.',
        externalId: 'hs_email_batch_98765',
        externalUrl: 'https://app.hubspot.com/email/98765',
      },
      decisionDeps,
    );
    assert.equal(verified.ok, true);
    if (!verified.ok) throw new Error('expected independent verification to succeed');
    assert.equal(verified.state, 'verified');
    assert.equal(verified.verified, true);
    assert.equal(verified.decision.verified, true);
    assert.equal(verified.decision.result.verified_by_user_id, REVIEWER_ALICE);
  });
});

// ─── Drill 2 — Engineering PR Commit Rotation & Second Independent Bridge Worker Recovery ──

describe('Drill 2 — Engineering PR Commit Rotation & Second Independent Bridge Worker Recovery', () => {
  test('refuses authorization and outcome reporting with COMMIT_DRIFT when a new commit lands mid-check', async () => {
    const ORG_ID = 'org-acme-eng';
    const REVIEWER_ID = 'user-eng-reviewer';
    const EMP_RELEASE_BOT = 'emp-release-bot';
    const PR_REF = 'github:acme/core#482';

    const store = createInMemoryExternalDecisionStore({
      employeeUsers: { [EMP_RELEASE_BOT]: REVIEWER_ID },
    });
    let clockMs = Date.parse('2026-12-18T17:00:00.000Z');
    const deps: ExternalDecisionDeps = {
      store,
      now: () => {
        clockMs += 1_000;
        return new Date(clockMs);
      },
      signingSecret: 'drill-2-signing-secret',
    };
    const expiresAt = new Date(clockMs + 30 * 60 * 1000).toISOString();

    // Case A: Commit rotates before authorization -> authorizeExternalDecision rejects with COMMIT_DRIFT.
    const pendingProposal = await createExternalDecisionProposal(
      {
        orgId: ORG_ID,
        employeeId: EMP_RELEASE_BOT,
        employeeSlug: 'release-bot',
        proposal: {
          external_system: 'github',
          external_operation: 'merge_pull_request',
          summary: 'Merge PR #482 at sha_initial_111',
          target_ref: PR_REF,
          commit_sha: 'sha_initial_111',
          expires_at: expiresAt,
          idempotency_key: 'gh:merge:482:pre-auth',
        },
      },
      deps,
    );
    assert.equal(pendingProposal.ok, true);
    if (!pendingProposal.ok) throw new Error('expected PR merge proposal to succeed');

    const driftedAuth = await authorizeExternalDecision(
      {
        orgId: ORG_ID,
        decisionId: pendingProposal.decision.decision_id,
        actorUserId: REVIEWER_ID,
        liveSnapshot: {
          target_ref: PR_REF,
          commit_sha: 'sha_updated_222',
        },
        requireLiveSnapshot: true,
      },
      deps,
    );
    assert.equal(driftedAuth.ok, false);
    if (driftedAuth.ok) throw new Error('expected COMMIT_DRIFT during authorization');
    assert.equal(driftedAuth.code, 'COMMIT_DRIFT');
    assert.equal(driftedAuth.state, 'invalidated');

    // Case B: Authorized on sha_initial_111, then sha_updated_222 lands mid-check -> report refuses with COMMIT_DRIFT.
    const midCheckProposal = await createExternalDecisionProposal(
      {
        orgId: ORG_ID,
        employeeId: EMP_RELEASE_BOT,
        employeeSlug: 'release-bot',
        proposal: {
          external_system: 'github',
          external_operation: 'merge_pull_request',
          summary: 'Merge PR #482 at sha_initial_111 after checks pass',
          target_ref: PR_REF,
          commit_sha: 'sha_initial_111',
          expires_at: expiresAt,
          idempotency_key: 'gh:merge:482:mid-check',
        },
      },
      deps,
    );
    assert.equal(midCheckProposal.ok, true);
    if (!midCheckProposal.ok) throw new Error('expected second PR merge proposal to succeed');

    const authorized = await authorizeExternalDecision(
      {
        orgId: ORG_ID,
        decisionId: midCheckProposal.decision.decision_id,
        actorUserId: REVIEWER_ID,
        liveSnapshot: {
          target_ref: PR_REF,
          commit_sha: 'sha_initial_111',
        },
        requireLiveSnapshot: true,
      },
      deps,
    );
    assert.equal(authorized.ok, true);

    const driftedReport = await reportExternalDecisionOutcome(
      {
        orgId: ORG_ID,
        employeeId: EMP_RELEASE_BOT,
        employeeSlug: 'release-bot',
        requireLiveSnapshot: true,
        report: {
          decision_id: midCheckProposal.decision.decision_id,
          outcome_status: 'reported',
          external_id: 'gh_merge_commit_stale',
          live_snapshot: {
            target_ref: PR_REF,
            commit_sha: 'sha_updated_222',
          },
        },
      },
      deps,
    );
    assert.equal(driftedReport.ok, false);
    if (driftedReport.ok) throw new Error('expected COMMIT_DRIFT during outcome report');
    assert.equal(driftedReport.code, 'COMMIT_DRIFT');
    assert.equal(driftedReport.state, 'invalidated');

    // Stale check cannot close or verify the invalidated job.
    const blockedVerify = await verifyExternalDecisionOutcome(
      {
        orgId: ORG_ID,
        decisionId: midCheckProposal.decision.decision_id,
        verifiedByUserId: REVIEWER_ID,
        verificationSource: 'github_api',
      },
      deps,
    );
    assert.equal(blockedVerify.ok, false);
    if (blockedVerify.ok) throw new Error('expected verify on invalidated decision to fail');
    assert.equal(blockedVerify.code, 'NOT_REPORTED');
    assert.equal(blockedVerify.state, 'invalidated');
  });

  test('aborts worker-a immediately on 409 STALE_CLAIM during lease renewal and recovers cleanly via independent worker-b with exactly one final reply', async () => {
    const EVENT_ID = 'evt-pr-482-ci-check';
    let workerAAborted = false;
    let workerACutoffPhase: string | null = null;
    let workerACutoffError: unknown = null;
    let workerAClaimToken: string | null = null;
    let workerBClaimToken: string | null = null;
    let expiredOnce = false;

    const server = createInMemoryChannelV2Server({
      initialEvents: [
        {
          id: EVENT_ID,
          kind: 'task.assigned',
          source_kind: 'task',
          source_id: 'task-pr-482',
          payload: { pr_number: 482, commit_sha: 'sha_updated_222' },
        },
      ],
      onStatusCall: ({ eventId, workerId }) => {
        // Simulate worker-a losing its lease due to a network drop right before its first lease renewal.
        if (eventId === EVENT_ID && workerId === 'worker-a' && !expiredOnce) {
          expiredOnce = true;
          server.expireLeaseFor(EVENT_ID);
        }
      },
    });

    const clientA = new DeftAgentBridgeClient({
      channelUrl: CHANNEL_BASE_URL,
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-a',
      fetchImpl: server.fetchImpl,
    });
    const clientB = new DeftAgentBridgeClient({
      channelUrl: CHANNEL_BASE_URL,
      channelToken: CHANNEL_TOKEN,
      workerId: 'worker-b',
      fetchImpl: server.fetchImpl,
    });

    const workerA = new DeftAgentBridgeWorker({
      client: clientA,
      leaseMs: 120,
      onError: (err, ctx) => {
        if (ctx.phase === 'lease_renew_cutoff') {
          workerACutoffPhase = ctx.phase;
          workerACutoffError = err;
        }
      },
      handler: async (event, ctx) => {
        workerAClaimToken = event.claim_token ?? null;
        // Verify unified lease visibility while worker-a holds an active lease.
        const liveRow = server.events[0]!;
        assert.equal(isChannelLeaseActive(liveRow, Date.now()), true);
        const manualPullWhileLeased = filterUnclaimedChannelWork(
          [{ id: liveRow.id, channel_event_id: liveRow.id }],
          new Set([liveRow.id]),
          new Set(),
        );
        assert.equal(manualPullWhileLeased.length, 0);

        // Wait until the renewal cutoff aborts ctx.signal.
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            workerAAborted = true;
            resolve();
            return;
          }
          ctx.signal.addEventListener(
            'abort',
            () => {
              workerAAborted = true;
              resolve();
            },
            { once: true },
          );
        });

        // Even if the handler returns a reply after abort, worker-a MUST NOT post it.
        return {
          replyContent: 'Stale reply from worker-a that must never be posted',
          outcome: 'completed',
        };
      },
    });

    const workerB = new DeftAgentBridgeWorker({
      client: clientB,
      leaseMs: 5_000,
      handler: async (event, ctx) => {
        workerBClaimToken = event.claim_token ?? null;
        assert.equal(ctx.signal.aborted, false);
        await ctx.reportProgress('Re-running checks against sha_updated_222');
        return {
          replyContent: 'PR #482 verified on sha_updated_222 by worker-b.',
          outcome: 'completed',
        };
      },
    });

    // Run worker-a: claims event, hits 409 STALE_CLAIM on renewal, aborts immediately, posts no reply.
    const workerACount = await workerA.runOnce();
    assert.equal(workerACount, 1);
    assert.equal(workerAAborted, true);
    assert.equal(workerACutoffPhase, 'lease_renew_cutoff');
    assert.ok(workerACutoffError instanceof DeftAgentBridgeError);
    assert.equal(workerACutoffError.status, 409);
    assert.equal(workerACutoffError.code, 'STALE_CLAIM');
    assert.equal(isClaimOrAuthCutoffError(workerACutoffError), true);
    assert.equal(server.postedReplies.length, 0);

    // Expired lease is no longer active and becomes claimable again.
    assert.equal(isChannelLeaseActive(server.events[0], Date.now()), false);
    const manualPullAfterExpiry = filterUnclaimedChannelWork(
      [{ id: EVENT_ID, channel_event_id: EVENT_ID }],
      new Set(),
      new Set(),
    );
    assert.equal(manualPullAfterExpiry.length, 1);

    // Run independent worker-b: polls, claims with a fresh fencing token, posts exactly ONE reply.
    const workerBCount = await workerB.runOnce();
    assert.equal(workerBCount, 1);
    assert.ok(workerAClaimToken && workerBClaimToken);
    assert.notEqual(workerBClaimToken, workerAClaimToken);
    assert.equal(server.postedReplies.length, 1);
    assert.equal(server.postedReplies[0]?.workerId, 'worker-b');
    assert.equal(server.postedReplies[0]?.claimToken, workerBClaimToken);
    assert.equal(
      server.postedReplies[0]?.content,
      'PR #482 verified on sha_updated_222 by worker-b.',
    );

    // Any late reply attempt using worker-a's stale claim token is rejected with 409 STALE_CLAIM.
    await assert.rejects(
      () =>
        clientA.replyEvent({
          eventId: EVENT_ID,
          claimToken: workerAClaimToken!,
          content: 'Late duplicate attempt from worker-a',
        }),
      (err: unknown) =>
        err instanceof DeftAgentBridgeError
        && err.status === 409
        && err.code === 'STALE_CLAIM',
    );
    assert.equal(server.postedReplies.length, 1);
  });
});

// ─── Drill 3 — Offboarding & Zero Post-Revocation Grace Period ───────────────

describe('Drill 3 — Offboarding & Zero Post-Revocation Grace Period', () => {
  const ORG_ID = 'org-acme-security';
  const OWNER_ALICE = 'user-alice-owner';
  const ADMIN_CAROL = 'user-carol-admin';
  const MEMBER_BOB = 'user-bob-member';
  const ACTIVE_ADMIN_DAVE = 'user-dave-admin';

  const TEAM_ENG = 'team-engineering';
  const PROJ_CORE = 'proj-core';
  const TASK_SEC = 'task-security-audit';

  const EMP_PRIVATE = 'emp-alice-private';
  const EMP_PRIVATE_USER = 'user-agent-alice-private';
  const EMP_TEAM = 'emp-eng-team';
  const EMP_TEAM_USER = 'user-agent-eng-team';
  const EMP_POSTING_ONLY = 'emp-announcements-only';
  const EMP_POSTING_ONLY_USER = 'user-agent-announcements-only';
  const EMP_BACKUP = 'emp-ops-backup';
  const EMP_BACKUP_USER = 'user-agent-ops-backup';

  beforeEach(() => {
    dbState.users = new Map([
      [OWNER_ALICE, { id: OWNER_ALICE, name: 'Alice Owner', email: 'alice@acme.test', kind: 'human', is_agent: false, agent_employee_id: null }],
      [ADMIN_CAROL, { id: ADMIN_CAROL, name: 'Carol Admin', email: 'carol@acme.test', kind: 'human', is_agent: false, agent_employee_id: null }],
      [MEMBER_BOB, { id: MEMBER_BOB, name: 'Bob Engineer', email: 'bob@acme.test', kind: 'human', is_agent: false, agent_employee_id: null }],
      [EMP_PRIVATE_USER, { id: EMP_PRIVATE_USER, name: 'Alice Private Assistant', email: 'priv@agent.local', kind: 'agent', is_agent: true, agent_employee_id: EMP_PRIVATE }],
      [EMP_TEAM_USER, { id: EMP_TEAM_USER, name: 'Eng Team Assistant', email: 'eng@agent.local', kind: 'agent', is_agent: true, agent_employee_id: EMP_TEAM }],
      [EMP_POSTING_ONLY_USER, { id: EMP_POSTING_ONLY_USER, name: 'Status Announcer', email: 'announce@agent.local', kind: 'agent', is_agent: true, agent_employee_id: EMP_POSTING_ONLY }],
    ]);
    dbState.activeMembers = [OWNER_ALICE, ADMIN_CAROL, MEMBER_BOB].map(user_id => ({ org_id: ORG_ID, user_id }));
    dbState.teams = [{ id: TEAM_ENG, org_id: ORG_ID, is_archived: false }];
    dbState.teamMembers = [{ org_id: ORG_ID, team_id: TEAM_ENG, user_id: MEMBER_BOB }];
    dbState.projects = [{ id: PROJ_CORE, org_id: ORG_ID, is_archived: false, is_deleted: false }];
    dbState.tasks = [
      {
        id: TASK_SEC,
        org_id: ORG_ID,
        project_id: PROJ_CORE,
        project_prefix: 'SEC',
        number: 19,
        title: 'Rotate customer credentials on offboarding',
        description: 'Verify immediate access cutoff.',
        status: 'in_progress',
        priority: 'p0',
        assignee_id: EMP_TEAM_USER,
        is_deleted: false,
      },
    ];
    dbState.employees = [
      {
        id: EMP_PRIVATE,
        org_id: ORG_ID,
        user_id: EMP_PRIVATE_USER,
        name: 'Alice Private Assistant',
        slug: 'alice-private',
        created_by: OWNER_ALICE,
        is_active: true,
        is_deleted: false,
        is_byoa: true,
        runtime_kind: 'byoa',
        disabled_tools: [],
        project_ids: [PROJ_CORE],
        space_ids: ['space-private'],
        heartbeat_overrides: {
          access_policy: { preset: 'private', allowed_user_ids: [], allowed_team_ids: [] },
        },
      },
      {
        id: EMP_TEAM,
        org_id: ORG_ID,
        user_id: EMP_TEAM_USER,
        name: 'Eng Team Assistant',
        slug: 'eng-team',
        created_by: OWNER_ALICE,
        is_active: true,
        is_deleted: false,
        is_byoa: true,
        runtime_kind: 'byoa',
        disabled_tools: [],
        project_ids: [PROJ_CORE],
        space_ids: ['space-eng'],
        heartbeat_overrides: {
          access_policy: { preset: 'team', allowed_user_ids: [], allowed_team_ids: [TEAM_ENG] },
        },
      },
      {
        id: EMP_POSTING_ONLY,
        org_id: ORG_ID,
        user_id: EMP_POSTING_ONLY_USER,
        name: 'Status Announcer',
        slug: 'status-announcer',
        created_by: OWNER_ALICE,
        is_active: true,
        is_deleted: false,
        is_byoa: true,
        runtime_kind: 'byoa',
        disabled_tools: [POST_MESSAGES_ONLY_MARKER],
        project_ids: [PROJ_CORE],
        space_ids: ['space-eng'],
        heartbeat_overrides: {
          access_policy: { preset: 'workspace', allowed_user_ids: [], allowed_team_ids: [] },
        },
      },
    ];
    dbState.enqueuedJobs = [];
  });

  test('enforces private agent ACL against teammates and workspace admins, and immediately revokes team agent access when team membership ends', async () => {
    const privateEmployee = dbState.employees.find((e) => e.id === EMP_PRIVATE)!;
    const teamEmployee = dbState.employees.find((e) => e.id === EMP_TEAM)!;
    const privatePolicy = readAgentAccessPolicy(privateEmployee);
    const teamPolicy = readAgentAccessPolicy(teamEmployee);

    // Private agent: owner allowed, non-owner teammate rejected, workspace admin STILL rejected.
    assert.equal(
      canUserInvokeAgent({
        policy: privatePolicy,
        ownerUserId: OWNER_ALICE,
        actorUserId: OWNER_ALICE,
      }),
      true,
    );
    assert.equal(
      canUserInvokeAgent({
        policy: privatePolicy,
        ownerUserId: OWNER_ALICE,
        actorUserId: MEMBER_BOB,
        actorTeamIds: [TEAM_ENG],
      }),
      false,
    );
    assert.equal(
      canUserInvokeAgent({
        policy: privatePolicy,
        ownerUserId: OWNER_ALICE,
        actorUserId: ADMIN_CAROL,
        actorIsAdminOrOwner: true,
      }),
      false,
    );

    // Real dispatch path enforces the same private ACL and posting-only boundary.
    const bobDispatchPrivate = await dispatchAgentEmployeeTask({
      taskId: TASK_SEC,
      orgId: ORG_ID,
      assigneeUserId: EMP_PRIVATE_USER,
      assignedBy: MEMBER_BOB,
    });
    assert.deepEqual(bobDispatchPrivate, { queued: false, reason: 'invoke_not_allowed' });

    const adminDispatchPrivate = await dispatchAgentEmployeeTask({
      taskId: TASK_SEC,
      orgId: ORG_ID,
      assigneeUserId: EMP_PRIVATE_USER,
      assignedBy: ADMIN_CAROL,
    });
    assert.deepEqual(adminDispatchPrivate, { queued: false, reason: 'invoke_not_allowed' });

    const ownerDispatchPrivate = await dispatchAgentEmployeeTask({
      taskId: TASK_SEC,
      orgId: ORG_ID,
      assigneeUserId: EMP_PRIVATE_USER,
      assignedBy: OWNER_ALICE,
    });
    assert.deepEqual(ownerDispatchPrivate, { queued: true, employeeId: EMP_PRIVATE });

    const postingOnlyDispatch = await dispatchAgentEmployeeTask({
      taskId: TASK_SEC,
      orgId: ORG_ID,
      assigneeUserId: EMP_POSTING_ONLY_USER,
      assignedBy: OWNER_ALICE,
    });
    assert.deepEqual(postingOnlyDispatch, { queued: false, reason: 'posting_only' });

    // Team agent: Bob succeeds while on Engineering team.
    assert.equal(
      canUserInvokeAgent({
        policy: teamPolicy,
        ownerUserId: OWNER_ALICE,
        actorUserId: MEMBER_BOB,
        actorTeamIds: [TEAM_ENG],
      }),
      true,
    );
    assert.equal(await canActorInvokeEmployee(ORG_ID, teamEmployee, MEMBER_BOB), true);
    const bobBeforeRemoval = await dispatchAgentEmployeeTask({
      taskId: TASK_SEC,
      orgId: ORG_ID,
      assigneeUserId: EMP_TEAM_USER,
      assignedBy: MEMBER_BOB,
    });
    assert.deepEqual(bobBeforeRemoval, { queued: true, employeeId: EMP_TEAM });

    // Bob loses Engineering team membership -> immediately rejected with zero grace period.
    dbState.teamMembers = [];
    assert.equal(
      canUserInvokeAgent({
        policy: teamPolicy,
        ownerUserId: OWNER_ALICE,
        actorUserId: MEMBER_BOB,
        actorTeamIds: [],
      }),
      false,
    );
    assert.equal(await canActorInvokeEmployee(ORG_ID, teamEmployee, MEMBER_BOB), false);
    const bobAfterRemoval = await dispatchAgentEmployeeTask({
      taskId: TASK_SEC,
      orgId: ORG_ID,
      assigneeUserId: EMP_TEAM_USER,
      assignedBy: MEMBER_BOB,
    });
    assert.deepEqual(bobAfterRemoval, { queued: false, reason: 'invoke_not_allowed' });
  });

  test('cuts off active bridge workers immediately on 403 FORBIDDEN (paused) and 401 UNAUTHORIZED (revoked) with zero grace period', async () => {
    // Pure cutoff classification checks.
    assert.equal(isClaimOrAuthCutoffError(new DeftAgentBridgeError('Paused', 403, 'FORBIDDEN')), true);
    assert.equal(isClaimOrAuthCutoffError(new DeftAgentBridgeError('Revoked', 401, 'UNAUTHORIZED')), true);
    assert.equal(isClaimOrAuthCutoffError(new DeftAgentBridgeError('Stale', 409, 'STALE_CLAIM')), true);
    assert.equal(isClaimOrAuthCutoffError(new DeftAgentBridgeError('Unavailable', 503, 'SERVICE_UNAVAILABLE')), false);
    assert.equal(isTransientBridgeError(new DeftAgentBridgeError('Unavailable', 503, 'SERVICE_UNAVAILABLE')), true);

    // Scenario A: Active employee paused -> lease renewal hits 403 FORBIDDEN -> immediate abort, zero replies.
    let pausedAbortTriggered = false;
    let pausedError: unknown = null;
    const pausedServer = createInMemoryChannelV2Server({
      initialEvents: [{ id: 'evt-offboard-pause', kind: 'task.assigned', payload: {} }],
      onStatusCall: ({ state }) => {
        if (state === 'working') pausedServer.setPaused(true);
      },
    });
    const pausedWorker = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: CHANNEL_BASE_URL,
        channelToken: CHANNEL_TOKEN,
        workerId: 'worker-paused',
        fetchImpl: pausedServer.fetchImpl,
      }),
      leaseMs: 120,
      onError: (err, ctx) => {
        if (ctx.phase === 'lease_renew_cutoff') pausedError = err;
      },
      handler: async (_event, ctx) => {
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            pausedAbortTriggered = true;
            resolve();
            return;
          }
          ctx.signal.addEventListener(
            'abort',
            () => {
              pausedAbortTriggered = true;
              resolve();
            },
            { once: true },
          );
        });
        return { replyContent: 'Must never post after employee pause' };
      },
    });

    await pausedWorker.runOnce();
    assert.equal(pausedAbortTriggered, true);
    assert.ok(pausedError instanceof DeftAgentBridgeError);
    assert.equal(pausedError.status, 403);
    assert.equal(pausedError.code, 'FORBIDDEN');
    assert.equal(isClaimOrAuthCutoffError(pausedError), true);
    assert.equal(pausedServer.postedReplies.length, 0);

    // Scenario B: Token revoked -> lease renewal hits 401 UNAUTHORIZED -> immediate abort, zero replies.
    let revokedAbortTriggered = false;
    let revokedError: unknown = null;
    const revokedServer = createInMemoryChannelV2Server({
      initialEvents: [{ id: 'evt-offboard-revoke', kind: 'task.assigned', payload: {} }],
      onStatusCall: ({ state }) => {
        if (state === 'working') revokedServer.setRevoked(true);
      },
    });
    const revokedWorker = new DeftAgentBridgeWorker({
      client: new DeftAgentBridgeClient({
        channelUrl: CHANNEL_BASE_URL,
        channelToken: CHANNEL_TOKEN,
        workerId: 'worker-revoked',
        fetchImpl: revokedServer.fetchImpl,
      }),
      leaseMs: 120,
      onError: (err, ctx) => {
        if (ctx.phase === 'lease_renew_cutoff') revokedError = err;
      },
      handler: async (_event, ctx) => {
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            revokedAbortTriggered = true;
            resolve();
            return;
          }
          ctx.signal.addEventListener(
            'abort',
            () => {
              revokedAbortTriggered = true;
              resolve();
            },
            { once: true },
          );
        });
        return { replyContent: 'Must never post after token revocation' };
      },
    });

    await revokedWorker.runOnce();
    assert.equal(revokedAbortTriggered, true);
    assert.ok(revokedError instanceof DeftAgentBridgeError);
    assert.equal(revokedError.status, 401);
    assert.equal(revokedError.code, 'UNAUTHORIZED');
    assert.equal(isClaimOrAuthCutoffError(revokedError), true);
    assert.equal(revokedServer.postedReplies.length, 0);
  });

  test('rejects demoted and inactive members on POST /external-decisions/:id/verify with 403', async () => {
    const harness = createWorkRecordHarness();
    harness.humans.set(k(ORG_ID, OWNER_ALICE), {
      userId: OWNER_ALICE,
      label: 'Alice Owner',
      role: 'owner',
      isActive: true,
    });
    harness.humans.set(k(ORG_ID, ADMIN_CAROL), {
      userId: ADMIN_CAROL,
      label: 'Carol Demoted',
      role: 'member', // Live membership was demoted even if an older session token claims admin.
      isActive: true,
    });
    harness.humans.set(k(ORG_ID, MEMBER_BOB), {
      userId: MEMBER_BOB,
      label: 'Bob Member',
      role: 'member',
      isActive: true,
    });
    harness.humans.set(k(ORG_ID, ACTIVE_ADMIN_DAVE), {
      userId: ACTIVE_ADMIN_DAVE,
      label: 'Dave Active Admin',
      role: 'admin',
      isActive: true,
    });

    const decisionStore = createInMemoryExternalDecisionStore({
      employeeUsers: { [EMP_TEAM]: OWNER_ALICE },
    });
    let clockMs = Date.parse('2026-12-18T18:00:00.000Z');
    const decisionDeps: ExternalDecisionDeps = {
      store: decisionStore,
      now: () => {
        clockMs += 1_000;
        return new Date(clockMs);
      },
    };
    const expiresAt = new Date(clockMs + 30 * 60 * 1000).toISOString();

    const proposed = await createExternalDecisionProposal(
      {
        orgId: ORG_ID,
        employeeId: EMP_TEAM,
        employeeSlug: 'eng-team',
        proposal: {
          external_system: 'github',
          external_operation: 'publish_release',
          summary: 'Publish release tag v2.4.0',
          target_ref: 'github:acme/core:releases/v2.4.0',
          commit_sha: 'sha_release_240',
          expires_at: expiresAt,
        },
      },
      decisionDeps,
    );
    assert.equal(proposed.ok, true);
    if (!proposed.ok) throw new Error('expected proposal to succeed');
    const decisionId = proposed.decision.decision_id;

    const authorized = await authorizeExternalDecision(
      {
        orgId: ORG_ID,
        decisionId,
        actorUserId: OWNER_ALICE,
        liveSnapshot: {
          target_ref: 'github:acme/core:releases/v2.4.0',
          commit_sha: 'sha_release_240',
        },
      },
      decisionDeps,
    );
    assert.equal(authorized.ok, true);

    const reported = await reportExternalDecisionOutcome(
      {
        orgId: ORG_ID,
        employeeId: EMP_TEAM,
        employeeSlug: 'eng-team',
        report: {
          decision_id: decisionId,
          outcome_status: 'reported',
          external_id: 'gh_release_240',
        },
      },
      decisionDeps,
    );
    assert.equal(reported.ok, true);

    // Mount real work-record routes with a test auth middleware injecting the caller context.
    let activeCaller: { id: string; org_id: string; role: string } = {
      id: MEMBER_BOB,
      org_id: ORG_ID,
      role: 'member',
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user' as never, activeCaller as never);
      await next();
    });
    app.route('/api/work-records', createWorkRecordRoutes(harness.deps, decisionDeps));

    const postVerify = () =>
      app.request(`/api/work-records/external-decisions/${decisionId}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          verification_source: 'github_release_page',
          verification_note: 'Verified release artifact digest.',
        }),
      });

    // 1. Regular member who was not the original reviewer -> 403.
    activeCaller = { id: MEMBER_BOB, org_id: ORG_ID, role: 'member' };
    const bobRes = await postVerify();
    assert.equal(bobRes.status, 403);
    assert.equal(((await bobRes.json()) as { code: string }).code, 'FORBIDDEN');

    // 2. Demoted member whose stale caller role still says 'admin' -> live role check rejects with 403.
    activeCaller = { id: ADMIN_CAROL, org_id: ORG_ID, role: 'admin' };
    const demotedRes = await postVerify();
    assert.equal(demotedRes.status, 403);
    assert.equal(((await demotedRes.json()) as { code: string }).code, 'FORBIDDEN');

    // 3. Offboarded original reviewer (Alice deactivated) -> live active check rejects immediately with 403.
    harness.humans.set(k(ORG_ID, OWNER_ALICE), {
      userId: OWNER_ALICE,
      label: 'Alice Owner',
      role: 'owner',
      isActive: false,
    });
    activeCaller = { id: OWNER_ALICE, org_id: ORG_ID, role: 'owner' };
    const offboardedRes = await postVerify();
    assert.equal(offboardedRes.status, 403);
    assert.equal(((await offboardedRes.json()) as { code: string }).code, 'FORBIDDEN');

    // 4. Active workspace admin Dave succeeds with 200 and verified: true.
    activeCaller = { id: ACTIVE_ADMIN_DAVE, org_id: ORG_ID, role: 'admin' };
    const daveRes = await postVerify();
    assert.equal(daveRes.status, 200);
    const daveBody = (await daveRes.json()) as { ok: boolean; state: string; verified: boolean };
    assert.equal(daveBody.ok, true);
    assert.equal(daveBody.state, 'verified');
    assert.equal(daveBody.verified, true);
  });

  test('rejects takeover to posting-only, unauthorized private, or offboarded targets and strips sources whose live access was revoked', async () => {
    const DOC_SHARED = 'doc-runbook-shared';
    const DOC_REVOKED = 'doc-customer-pii-sheet';

    const harness = createWorkRecordHarness();
    harness.humans.set(k(ORG_ID, OWNER_ALICE), {
      userId: OWNER_ALICE,
      label: 'Alice Owner',
      role: 'owner',
      isActive: true,
    });
    harness.humans.set(k(ORG_ID, ADMIN_CAROL), {
      userId: ADMIN_CAROL,
      label: 'Carol Admin',
      role: 'admin',
      isActive: true,
    });
    harness.humans.set(k(ORG_ID, MEMBER_BOB), {
      userId: MEMBER_BOB,
      label: 'Bob Offboarded',
      role: 'member',
      isActive: false,
    });
    harness.employees.set(k(ORG_ID, EMP_TEAM), {
      employeeId: EMP_TEAM,
      userId: EMP_TEAM_USER,
      label: 'Eng Team Assistant',
      createdBy: OWNER_ALICE,
      heartbeatOverrides: { access_policy: { preset: 'workspace' } },
      projectIds: [PROJ_CORE],
      spaceIds: ['space-eng'],
      disabledTools: [],
      isActive: true,
      isDeleted: false,
    });
    harness.employees.set(k(ORG_ID, EMP_POSTING_ONLY), {
      employeeId: EMP_POSTING_ONLY,
      userId: EMP_POSTING_ONLY_USER,
      label: 'Status Announcer',
      createdBy: OWNER_ALICE,
      heartbeatOverrides: { access_policy: { preset: 'workspace' } },
      projectIds: [PROJ_CORE],
      spaceIds: ['space-eng'],
      disabledTools: [POST_MESSAGES_ONLY_MARKER],
      isActive: true,
      isDeleted: false,
    });
    harness.employees.set(k(ORG_ID, EMP_PRIVATE), {
      employeeId: EMP_PRIVATE,
      userId: EMP_PRIVATE_USER,
      label: 'Alice Private Assistant',
      createdBy: OWNER_ALICE,
      heartbeatOverrides: {
        access_policy: { preset: 'private', allowed_user_ids: [], allowed_team_ids: [] },
      },
      projectIds: [PROJ_CORE],
      spaceIds: ['space-private'],
      disabledTools: [],
      isActive: true,
      isDeleted: false,
    });
    harness.employees.set(k(ORG_ID, EMP_BACKUP), {
      employeeId: EMP_BACKUP,
      userId: EMP_BACKUP_USER,
      label: 'Ops Backup Assistant',
      createdBy: OWNER_ALICE,
      heartbeatOverrides: { access_policy: { preset: 'workspace' } },
      projectIds: [PROJ_CORE],
      spaceIds: ['space-eng'],
      disabledTools: [],
      isActive: true,
      isDeleted: false,
    });

    grantAccess(harness.taskAccess, ORG_ID, TASK_SEC, [
      OWNER_ALICE,
      ADMIN_CAROL,
      EMP_TEAM_USER,
      EMP_PRIVATE_USER,
      EMP_BACKUP_USER,
    ]);
    grantAccess(harness.documentAccess, ORG_ID, DOC_SHARED, [
      OWNER_ALICE,
      ADMIN_CAROL,
      EMP_TEAM_USER,
      EMP_BACKUP_USER,
    ]);
    // Initially granted to EMP_BACKUP_USER, then revoked live before takeover.
    grantAccess(harness.documentAccess, ORG_ID, DOC_REVOKED, [
      OWNER_ALICE,
      EMP_TEAM_USER,
      EMP_BACKUP_USER,
    ]);

    const initial = await upsertWorkRecord(
      {
        org_id: ORG_ID,
        anchor_kind: 'task',
        anchor_id: TASK_SEC,
        goal: 'Complete offboarding rotation audit',
        owner_kind: 'employee',
        owner_id: EMP_TEAM,
        permitted_sources: [
          { kind: 'document', id: DOC_SHARED, label: 'Shared Runbook' },
          { kind: 'document', id: DOC_REVOKED, label: 'Restricted Customer Sheet' },
        ],
      },
      harness.deps,
    );
    const workRecordId = initial.record.work_record_id;

    // 1. Posting-only employee cannot take over work.
    await assert.rejects(
      () =>
        takeoverWorkRecord(
          {
            org_id: ORG_ID,
            work_record_id: workRecordId,
            next_owner_kind: 'employee',
            next_owner_id: EMP_POSTING_ONLY,
            initiated_by_user_id: OWNER_ALICE,
          },
          harness.deps,
        ),
      (err: unknown) =>
        err instanceof WorkRecordError
        && err.status === 404
        && err.code === 'target_owner_not_found',
    );

    // 2. Unauthorized private employee takeover initiated by a workspace admin is refused with 403.
    await assert.rejects(
      () =>
        takeoverWorkRecord(
          {
            org_id: ORG_ID,
            work_record_id: workRecordId,
            next_owner_kind: 'employee',
            next_owner_id: EMP_PRIVATE,
            initiated_by_user_id: ADMIN_CAROL,
          },
          harness.deps,
        ),
      (err: unknown) =>
        err instanceof WorkRecordError
        && err.status === 403
        && err.code === 'invoke_not_allowed',
    );

    // 3. Offboarded (inactive) human cannot take over work.
    await assert.rejects(
      () =>
        takeoverWorkRecord(
          {
            org_id: ORG_ID,
            work_record_id: workRecordId,
            next_owner_kind: 'human',
            next_owner_id: MEMBER_BOB,
            initiated_by_user_id: OWNER_ALICE,
          },
          harness.deps,
        ),
      (err: unknown) =>
        err instanceof WorkRecordError
        && err.status === 404
        && err.code === 'target_owner_not_found',
    );

    // 4. Revoke live access to DOC_REVOKED right before takeover -> stripped cleanly at handoff.
    revokeAccess(harness.documentAccess, ORG_ID, DOC_REVOKED, EMP_BACKUP_USER);
    const validTakeover = await takeoverWorkRecord(
      {
        org_id: ORG_ID,
        work_record_id: workRecordId,
        next_owner_kind: 'employee',
        next_owner_id: EMP_BACKUP,
        initiated_by_user_id: ADMIN_CAROL,
        reason: 'Transferring audit to backup runtime after source access tightened.',
      },
      harness.deps,
    );

    assert.deepEqual(
      validTakeover.permitted_sources.map((s) => s.id),
      [DOC_SHARED],
    );
    assert.deepEqual(
      validTakeover.revoked_sources.map((s) => s.id),
      [DOC_REVOKED],
    );
    const persisted = await getWorkRecord(ORG_ID, workRecordId, harness.deps);
    assert.deepEqual(
      persisted?.permitted_sources.map((s) => s.id),
      [DOC_SHARED],
    );
    assert.deepEqual(persisted?.handoff_history[0]?.revoked_source_ids, [DOC_REVOKED]);

    const backupView = await projectWorkRecordForViewer(
      ORG_ID,
      'employee',
      EMP_BACKUP,
      validTakeover.record,
      harness.deps,
    );
    assert.deepEqual(backupView.handoff_history[0]?.revoked_source_ids, []);
    assert.equal(backupView.handoff_history[0]?.revoked_source_count, 1);
  });
});

// ─── Drill 4 — Everyday Mentions & Direct Personal MCP Boundaries ────────────

describe('Drill 4 — Everyday Mentions & Direct Personal MCP Boundaries', () => {
  const DEFTY_USER_ID = 'user-system-defty';

  test('resolves everyday mentions collision-safely when a human named Claude collides with @claude and gives honest guidance for unbound @chatgpt', () => {
    const claudeEmployee = {
      userId: 'user-agent-claude',
      name: 'Claude',
      slug: 'claude',
    };

    // 1. Human named "Claude" collides with an active employee named @claude.
    const collisionWithEmployee = resolveMentionHandleDestination({
      handle: '@claude',
      activeEmployees: [claudeEmployee],
      humanNames: ['Claude', 'Alex'],
      deftyUserId: DEFTY_USER_ID,
      deftyProviderReady: true,
    });
    assert.equal(collisionWithEmployee.kind, 'ambiguous');
    assert.equal(collisionWithEmployee.handle, 'claude');
    assert.deepEqual(collisionWithEmployee.candidates, [
      { kind: 'human', label: 'Claude' },
      { kind: 'employee', label: 'Claude' },
    ]);

    // Human named "Claude" with no agent is NEVER hijacked.
    const humanOnly = resolveMentionHandleDestination({
      handle: '@claude',
      activeEmployees: [],
      humanNames: ['Claude'],
      deftyUserId: DEFTY_USER_ID,
      deftyProviderReady: true,
    });
    assert.equal(humanOnly.kind, 'unbound');
    assert.match(humanOnly.guidance, /matches a workspace member, not an agent/i);

    // Plain mention normalization refuses to commandeer @claude when a human shares the name.
    const normalizedPlain = normalizePlainAgentMentions(
      'Hey @claude can you review the draft?',
      [claudeEmployee],
      ['Claude'],
    );
    assert.equal(normalizedPlain.content, 'Hey @claude can you review the draft?');
    assert.deepEqual(normalizedPlain.resolvedUserIds, []);
    assert.deepEqual(normalizedPlain.ambiguousAliases, ['claude']);

    // Without a human collision, an active connected employee owns @claude cleanly.
    const connectedClaude = resolveMentionHandleDestination({
      handle: '@claude',
      activeEmployees: [claudeEmployee],
      humanNames: ['Alex'],
      deftyUserId: DEFTY_USER_ID,
      deftyProviderReady: true,
    });
    assert.equal(connectedClaude.kind, 'employee');
    assert.equal(connectedClaude.employee.userId, 'user-agent-claude');

    // 2. Unbound @chatgpt returns honest two-path setup guidance with zero silent fallback to Defty.
    const unboundChatGpt = resolveMentionHandleDestination({
      handle: '@chatgpt',
      activeEmployees: [claudeEmployee],
      humanNames: ['Alex'],
      deftyUserId: DEFTY_USER_ID,
      deftyProviderReady: true,
    });
    assert.equal(unboundChatGpt.kind, 'unbound');
    assert.equal(unboundChatGpt.handle, 'chatgpt');
    assert.match(unboundChatGpt.guidance, /not connected/i);
    assert.match(unboundChatGpt.guidance, /Personal AI connections \(MCP\)/i);
    assert.match(unboundChatGpt.guidance, /Connected Agent/i);
    assert.doesNotMatch(unboundChatGpt.guidance, /workspace route|Settings -> AI/i);

    // 3. Explicit @defty resolves to Defty.
    const explicitDefty = resolveMentionHandleDestination({
      handle: '@defty',
      activeEmployees: [claudeEmployee],
      humanNames: ['Alex'],
      deftyUserId: DEFTY_USER_ID,
      deftyProviderReady: true,
    });
    assert.equal(explicitDefty.kind, 'defty');
    assert.equal(explicitDefty.userId, DEFTY_USER_ID);
    assert.equal(explicitDefty.label, 'Defty');

    // 4. Missing reasoning provider yields honest role-aware guidance without silent substitution.
    const adminGuidance = formatProviderUnavailableReply({ role: 'admin', provider: 'anthropic' });
    const memberGuidance = formatProviderUnavailableReply({ role: 'member', provider: 'anthropic' });
    assert.match(adminGuidance, /Settings → AI/);
    assert.match(adminGuidance, /Settings → Personal AI connections/);
    assert.match(memberGuidance, /Ask a workspace admin/);
    assert.match(memberGuidance, /Settings → Personal AI connections/);
  });

  test('strictly subsets personal MCP catalogs across core/work/full without granting extra permissions and keeps approve:actions distinct from read-only grants', () => {
    // Parse profile inputs safely.
    assert.equal(parseMcpToolProfile('core'), 'core');
    assert.equal(parseMcpToolProfile('WORK'), 'work');
    assert.equal(parseMcpToolProfile(' full '), 'full');
    assert.equal(parseMcpToolProfile('unknown-profile'), 'full');
    assert.equal(parseMcpToolProfile(undefined), 'full');

    // Build the real full personal MCP tool catalog.
    const fullCatalog = buildHumanToolSchemas(
      toolSchemas as unknown as Array<Record<string, unknown>>,
    );
    const coreCatalog = filterHumanCatalogByProfile(fullCatalog, 'core');
    const workCatalog = filterHumanCatalogByProfile(fullCatalog, 'work');
    const explicitFullCatalog = filterHumanCatalogByProfile(fullCatalog, 'full');

    const coreNames = new Set(coreCatalog.map((t) => String(t.name)));
    const workNames = new Set(workCatalog.map((t) => String(t.name)));
    const fullNames = new Set(explicitFullCatalog.map((t) => String(t.name)));

    // Strict subset chain: core ⊂ work ⊂ full.
    assert.ok(coreNames.size > 0);
    assert.ok(coreNames.size < workNames.size, 'core must be strictly smaller than work');
    assert.ok(workNames.size < fullNames.size, 'work must be strictly smaller than full');
    for (const name of coreNames) {
      assert.equal(CORE_HUMAN_TOOL_NAMES.has(name), true);
      assert.equal(workNames.has(name), true, `core tool ${name} must exist in work`);
    }
    for (const name of workNames) {
      assert.equal(WORK_HUMAN_TOOL_NAMES.has(name), true);
      assert.equal(fullNames.has(name), true, `work tool ${name} must exist in full`);
    }

    // Profile narrowing NEVER grants extra permissions beyond the token's OAuth scopes.
    const readOnlyScopes = [...REMOTE_MCP_DEFAULT_READ_SCOPES];
    assert.deepEqual(normalizeScopes(undefined), readOnlyScopes);
    assert.equal(readOnlyScopes.includes('approve:actions' as never), false);
    assert.equal(REMOTE_MCP_WRITE_SCOPES.includes('approve:actions'), true);

    const readOnlyFull = fullCatalog.filter((tool) =>
      humanToolHasRequiredScope(readOnlyScopes, String(tool.name)),
    );
    const readOnlyCore = filterHumanCatalogByProfile(readOnlyFull, 'core');
    const readOnlyWork = filterHumanCatalogByProfile(readOnlyFull, 'work');
    const readOnlyFullNames = new Set(readOnlyFull.map((t) => String(t.name)));

    assert.ok(readOnlyCore.length <= readOnlyWork.length);
    assert.ok(readOnlyWork.length <= readOnlyFull.length);
    for (const tool of [...readOnlyCore, ...readOnlyWork]) {
      const name = String(tool.name);
      assert.equal(readOnlyFullNames.has(name), true);
      assert.equal(humanToolHasRequiredScope(readOnlyScopes, name), true);
    }

    const writeToolsBlockedOnReadOnly = [
      'task_create',
      'task_update',
      'send_message',
      'document_edit',
      'memory_write',
      'approval_approve',
      'approval_reject',
    ];
    for (const writeTool of writeToolsBlockedOnReadOnly) {
      assert.equal(
        humanToolHasRequiredScope(readOnlyScopes, writeTool),
        false,
        `read-only grant must never permit ${writeTool}`,
      );
      assert.equal(readOnlyFullNames.has(writeTool), false);
    }

    // approve:actions scope compatibility stays distinct from read-only grants and unrelated writes.
    assert.equal(humanToolChallengeScope('approval_approve', readOnlyScopes), 'approve:actions');
    assert.match(humanToolScopeError('approval_approve') ?? '', /approve:actions/);

    const approveGrantScopes = normalizeScopes(`${readOnlyScopes.join(' ')} approve:actions`);
    assert.equal(approveGrantScopes.includes('approve:actions'), true);
    assert.equal(humanToolHasRequiredScope(approveGrantScopes, 'approval_approve'), true);
    assert.equal(humanToolHasRequiredScope(approveGrantScopes, 'approval_reject'), true);
    assert.equal(humanToolHasRequiredScope(approveGrantScopes, 'task_create'), false);
    assert.equal(humanToolHasRequiredScope(approveGrantScopes, 'send_message'), false);
    assert.equal(humanToolHasRequiredScope(approveGrantScopes, 'document_edit'), false);

    // Broad write:workspace remains compatible with approval actions, while read-only profile stays 'knowledge'.
    assert.equal(humanToolHasRequiredScope(['write:workspace'], 'approval_approve'), true);
    assert.equal(humanToolHasRequiredScope(['write:workspace'], 'approval_reject'), true);
    assert.equal(profileForScopes(readOnlyScopes), 'knowledge');
    assert.equal(profileForScopes(approveGrantScopes), 'task-helper');
    assert.notEqual(profileForScopes(approveGrantScopes), profileForScopes(readOnlyScopes));
  });
});
