import { beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import {
  agentEmployees,
  messages,
  orgMembers,
  projects,
  spaceMembers,
  spaces,
  tasks,
  teamMembers,
  teams,
  userGroups,
  users,
} from '@deft/db/schema';
import { DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';

const ORG_ID = 'org-phase-c';
const OTHER_ORG_ID = 'org-other';
const SPACE_PUBLIC_ID = 'space-public-eng';
const SPACE_PRIVATE_ID = 'space-private-ops';
const PARENT_MSG_ID = 'msg-root-1';

const OWNER_ALICE_ID = 'user-alice-owner';
const ADMIN_CAROL_ID = 'user-carol-admin';
const MEMBER_BOB_ID = 'user-bob-member';
const MEMBER_DAVE_ID = 'user-dave-member';
const OUTSIDER_USER_ID = 'user-other-org';

const TEAM_ENG_ID = 'team-eng';
const TEAM_OPS_ID = 'team-ops';
const TEAM_ARCHIVED_ID = 'team-archived';
const TEAM_OTHER_ORG_ID = 'team-other-org';

const PROJ_CORE_ID = 'proj-core';
const PROJ_WEB_ID = 'proj-web';
const PROJ_OTHER_ORG_ID = 'proj-other-org';

const PRIVATE_EMP_ID = 'emp-private';
const PRIVATE_EMP_USER_ID = 'user-agent-private';
const TEAM_EMP_ID = 'emp-team';
const TEAM_EMP_USER_ID = 'user-agent-team';
const WORKSPACE_EMP_ID = 'emp-workspace';
const WORKSPACE_EMP_USER_ID = 'user-agent-workspace';

type MockEmployee = {
  id: string;
  org_id: string;
  user_id: string;
  name: string;
  slug: string;
  role: string;
  system_prompt: string;
  created_by: string;
  is_active: boolean;
  is_deleted: boolean;
  runtime_kind: string;
  wake_mode: string;
  disabled_tools: string[];
  project_ids: string[] | null;
  space_ids: string[] | null;
  heartbeat_overrides: Record<string, unknown> | null;
  last_verified_at: Date | null;
  mcp_token_hash: string | null;
};

type MockUserRow = {
  id: string;
  name: string;
  email: string;
  kind: 'human' | 'agent' | 'system';
  is_agent: boolean;
  agent_employee_id?: string | null;
};

type MockTaskRow = {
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

type MockMessageRow = {
  id: string;
  userId: string;
  content: string;
  createdAt: Date;
};

type MockState = {
  spaceType: 'public' | 'private' | 'dm' | 'group_dm' | 'agent_conversation';
  spaceMemberIds: string[];
  orgMembers: Array<{ org_id: string; user_id: string; role: 'owner' | 'admin' | 'member' | 'guest'; is_active: boolean }>;
  teams: Array<{ id: string; org_id: string; is_archived: boolean }>;
  teamMembers: Array<{ org_id: string; team_id: string; user_id: string }>;
  projects: Array<{ id: string; org_id: string; is_archived: boolean; is_deleted: boolean }>;
  tasks: MockTaskRow[];
  usersById: Map<string, MockUserRow>;
  employees: MockEmployee[];
  threadMessages: MockMessageRow[];
  personalProgram: boolean;
  throwOnOwnerLookup: boolean;
  throwOnTeamLookup: boolean;
  enqueuedJobs: Array<{ queue: string; name: string; data: unknown; opts: unknown }>;
  publishedChannelEvents: Array<Record<string, unknown>>;
  employeeUpdates: Array<{ id: string; set: Record<string, unknown> }>;
  manageAgentCalls: number;
  txEmployeeSelects: number;
  onBeforeManageAgentWork: (() => void) | null;
  invalidatedContextEmployeeIds: string[];
};

const state: MockState = {
  spaceType: 'public',
  spaceMemberIds: [],
  orgMembers: [],
  teams: [],
  teamMembers: [],
  projects: [],
  tasks: [],
  usersById: new Map(),
  employees: [],
  threadMessages: [],
  personalProgram: false,
  throwOnOwnerLookup: false,
  throwOnTeamLookup: false,
  enqueuedJobs: [],
  publishedChannelEvents: [],
  employeeUpdates: [],
  manageAgentCalls: 0,
  txEmployeeSelects: 0,
  onBeforeManageAgentWork: null,
  invalidatedContextEmployeeIds: [],
};

function resetState() {
  state.spaceType = 'public';
  state.spaceMemberIds = [
    OWNER_ALICE_ID,
    ADMIN_CAROL_ID,
    MEMBER_BOB_ID,
    MEMBER_DAVE_ID,
    PRIVATE_EMP_USER_ID,
    TEAM_EMP_USER_ID,
    WORKSPACE_EMP_USER_ID,
  ];
  state.orgMembers = [
    { org_id: ORG_ID, user_id: OWNER_ALICE_ID, role: 'owner', is_active: true },
    { org_id: ORG_ID, user_id: ADMIN_CAROL_ID, role: 'admin', is_active: true },
    { org_id: ORG_ID, user_id: MEMBER_BOB_ID, role: 'member', is_active: true },
    { org_id: ORG_ID, user_id: MEMBER_DAVE_ID, role: 'member', is_active: true },
    { org_id: OTHER_ORG_ID, user_id: OUTSIDER_USER_ID, role: 'member', is_active: true },
  ];
  state.teams = [
    { id: TEAM_ENG_ID, org_id: ORG_ID, is_archived: false },
    { id: TEAM_OPS_ID, org_id: ORG_ID, is_archived: false },
    { id: TEAM_ARCHIVED_ID, org_id: ORG_ID, is_archived: true },
    { id: TEAM_OTHER_ORG_ID, org_id: OTHER_ORG_ID, is_archived: false },
  ];
  state.teamMembers = [
    { org_id: ORG_ID, team_id: TEAM_ENG_ID, user_id: MEMBER_BOB_ID },
    { org_id: ORG_ID, team_id: TEAM_ARCHIVED_ID, user_id: MEMBER_DAVE_ID },
  ];
  state.projects = [
    { id: PROJ_CORE_ID, org_id: ORG_ID, is_archived: false, is_deleted: false },
    { id: PROJ_WEB_ID, org_id: ORG_ID, is_archived: false, is_deleted: false },
    { id: PROJ_OTHER_ORG_ID, org_id: OTHER_ORG_ID, is_archived: false, is_deleted: false },
  ];
  state.tasks = [
    {
      id: 'task-private-1',
      org_id: ORG_ID,
      project_id: PROJ_CORE_ID,
      project_prefix: 'CORE',
      number: 7,
      title: 'Private agent assigned task',
      description: 'Handle owner-scoped workflow',
      status: 'in_progress',
      priority: 'p1',
      assignee_id: PRIVATE_EMP_USER_ID,
      is_deleted: false,
    },
  ];
  state.usersById = new Map<string, MockUserRow>([
    [OWNER_ALICE_ID, { id: OWNER_ALICE_ID, name: 'Alice Owner', email: 'alice@acme.test', kind: 'human', is_agent: false }],
    [ADMIN_CAROL_ID, { id: ADMIN_CAROL_ID, name: 'Carol Admin', email: 'carol@acme.test', kind: 'human', is_agent: false }],
    [MEMBER_BOB_ID, { id: MEMBER_BOB_ID, name: 'Bob Eng', email: 'bob@acme.test', kind: 'human', is_agent: false }],
    [MEMBER_DAVE_ID, { id: MEMBER_DAVE_ID, name: 'Dave Other', email: 'dave@acme.test', kind: 'human', is_agent: false }],
    [PRIVATE_EMP_USER_ID, { id: PRIVATE_EMP_USER_ID, name: 'Alice Private Bot', email: 'priv@agent.local', kind: 'agent', is_agent: true, agent_employee_id: PRIVATE_EMP_ID }],
    [TEAM_EMP_USER_ID, { id: TEAM_EMP_USER_ID, name: 'Eng Team Bot', email: 'team@agent.local', kind: 'agent', is_agent: true, agent_employee_id: TEAM_EMP_ID }],
    [WORKSPACE_EMP_USER_ID, { id: WORKSPACE_EMP_USER_ID, name: 'Workspace Bot', email: 'ws@agent.local', kind: 'agent', is_agent: true, agent_employee_id: WORKSPACE_EMP_ID }],
  ]);
  state.employees = [
    {
      id: PRIVATE_EMP_ID,
      org_id: ORG_ID,
      user_id: PRIVATE_EMP_USER_ID,
      name: 'Alice Private Bot',
      slug: 'alice-private-bot',
      role: 'custom',
      system_prompt: 'Private assistant prompt',
      created_by: OWNER_ALICE_ID,
      is_active: true,
      is_deleted: false,
      runtime_kind: 'byoa',
      wake_mode: 'manual',
      disabled_tools: [],
      project_ids: [PROJ_CORE_ID],
      space_ids: [SPACE_PRIVATE_ID],
      heartbeat_overrides: {
        checklist: ['Check personal notes'],
        cadence_minutes: 15,
        access_policy: {
          preset: 'private',
          allowed_user_ids: [],
          allowed_team_ids: [],
        },
      },
      last_verified_at: new Date('2026-12-18T12:00:00Z'),
      mcp_token_hash: 'secret-hash',
    },
    {
      id: TEAM_EMP_ID,
      org_id: ORG_ID,
      user_id: TEAM_EMP_USER_ID,
      name: 'Eng Team Bot',
      slug: 'eng-team-bot',
      role: 'engineering_lead',
      system_prompt: 'Eng team prompt',
      created_by: OWNER_ALICE_ID,
      is_active: true,
      is_deleted: false,
      runtime_kind: 'byoa',
      wake_mode: 'polling',
      disabled_tools: [],
      project_ids: [PROJ_CORE_ID],
      space_ids: [SPACE_PUBLIC_ID],
      heartbeat_overrides: {
        checklist: ['Review open PRs'],
        cadence_minutes: 30,
        access_policy: {
          preset: 'team',
          allowed_user_ids: [ADMIN_CAROL_ID],
          allowed_team_ids: [TEAM_ENG_ID],
        },
      },
      last_verified_at: new Date('2026-12-18T11:00:00Z'),
      mcp_token_hash: 'secret-hash',
    },
    {
      id: WORKSPACE_EMP_ID,
      org_id: ORG_ID,
      user_id: WORKSPACE_EMP_USER_ID,
      name: 'Workspace Bot',
      slug: 'workspace-bot',
      role: 'project_manager',
      system_prompt: 'Workspace prompt',
      created_by: OWNER_ALICE_ID,
      is_active: true,
      is_deleted: false,
      runtime_kind: 'byoa',
      wake_mode: 'webhook',
      disabled_tools: [],
      project_ids: null,
      space_ids: null,
      heartbeat_overrides: null,
      last_verified_at: null,
      mcp_token_hash: 'secret-hash',
    },
  ];
  state.threadMessages = [];
  state.personalProgram = false;
  state.throwOnOwnerLookup = false;
  state.throwOnTeamLookup = false;
  state.enqueuedJobs = [];
  state.publishedChannelEvents = [];
  state.employeeUpdates = [];
  state.manageAgentCalls = 0;
  state.txEmployeeSelects = 0;
  state.onBeforeManageAgentWork = null;
  state.invalidatedContextEmployeeIds = [];
}

function extractBoundStrings(node: unknown, out: string[] = []): string[] {
  if (!node) return out;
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
    for: () => ReturnType<typeof makeQueryResult>;
    limit: (n: number) => ReturnType<typeof makeQueryResult>;
  };
  promise.innerJoin = () => makeQueryResult(rows);
  promise.leftJoin = () => makeQueryResult(rows);
  promise.where = () => makeQueryResult(rows);
  promise.orderBy = () => makeQueryResult(rows);
  promise.for = () => makeQueryResult(rows);
  promise.limit = (n) => makeQueryResult(rows.slice(0, n));
  return promise;
}

function buildMockExecutor(isTx = false) {
  return {
    // The access preview and update both look for queued requests. This fixture has none.
    execute: async () => ({ rows: [] }),
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === spaces) {
          return makeQueryResult([{ type: state.spaceType }]);
        }
        if (table === spaceMembers) {
          return makeQueryResult(state.spaceMemberIds.map((user_id) => ({ user_id })));
        }
        if (table === userGroups) {
          return makeQueryResult([]);
        }
        if (table === users) {
          return {
            where: (cond: unknown) => {
              const ids = extractBoundStrings(cond);
              const found = ids.map((id) => state.usersById.get(id)).filter((u): u is MockUserRow => Boolean(u));
              return makeQueryResult(found.map((u) => ({
                id: u.id,
                name: u.name,
                kind: u.kind,
                is_agent: u.is_agent,
                agent_employee_id: u.agent_employee_id ?? null,
              })));
            },
          };
        }
        if (table === tasks) {
          const handleTaskWhere = (cond: unknown) => {
            const bound = new Set(extractBoundStrings(cond));
            const matched = state.tasks.filter(
              (t) => !t.is_deleted && bound.has(t.id) && bound.has(t.org_id),
            );
            return makeQueryResult(matched.map((t) => ({
              id: t.id,
              project_id: t.project_id,
              project_prefix: t.project_prefix,
            })));
          };
          return {
            innerJoin: () => ({ where: handleTaskWhere }),
            where: handleTaskWhere,
          };
        }
        if (table === messages) {
          return {
            innerJoin: () => ({
              where: () => {
                const rows = state.threadMessages.map((msg) => {
                  const u = state.usersById.get(msg.userId);
                  return {
                    id: msg.id,
                    userId: msg.userId,
                    content: msg.content,
                    createdAt: msg.createdAt,
                    userName: u?.name ?? 'Unknown',
                    userEmail: u?.email ?? 'unknown@acme.test',
                    userKind: u?.kind ?? 'human',
                    userIsAgent: u?.is_agent ?? false,
                  };
                });
                return makeQueryResult(rows);
              },
            }),
          };
        }
        if (table === orgMembers) {
          const matching = (cond: unknown) => {
            const bound = new Set(extractBoundStrings(cond));
            return state.orgMembers.filter(
              (m) => m.is_active && bound.has(m.org_id) && bound.has(m.user_id),
            );
          };
          return {
            innerJoin: () => ({
              where: (cond: unknown) => makeQueryResult(
                matching(cond).map((m) => ({ id: m.user_id, name: state.usersById.get(m.user_id)?.name })),
              ),
            }),
            where: (cond: unknown) => {
              return makeQueryResult(matching(cond));
            },
          };
        }
        if (table === teams) {
          return {
            where: (cond: unknown) => {
              const bound = new Set(extractBoundStrings(cond));
              const matched = state.teams.filter(
                (t) => !t.is_archived && bound.has(t.org_id) && bound.has(t.id),
              );
              return makeQueryResult(matched.map((t) => ({ id: t.id })));
            },
          };
        }
        if (table === projects) {
          return {
            where: (cond: unknown) => {
              const bound = new Set(extractBoundStrings(cond));
              const matched = state.projects.filter(
                (p) => !p.is_archived && !p.is_deleted && bound.has(p.org_id) && bound.has(p.id),
              );
              return makeQueryResult(matched.map((p) => ({ id: p.id })));
            },
          };
        }
        if (table === teamMembers) {
          const handleWhere = (cond: unknown) => {
            if (state.throwOnTeamLookup) {
              return Promise.reject(new Error('simulated db error during team lookup'));
            }
            const bound = new Set(extractBoundStrings(cond));
            const activeTeamIds = new Set(
              state.teams.filter((t) => !t.is_archived && bound.has(t.org_id)).map((t) => t.id),
            );
            const matched = state.teamMembers.filter(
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
        if (table === agentEmployees) {
          if (fields && 'ownedId' in fields && state.throwOnOwnerLookup) throw new Error('Owner lookup failed');
          if (fields && 'shareableId' in fields && state.personalProgram) return makeQueryResult([]);
          if (isTx) state.txEmployeeSelects += 1;
          return {
            where: (cond: unknown) => {
              const bound = new Set(extractBoundStrings(cond));
              const activeOnly = Boolean(fields && 'created_by' in fields && !('is_active' in fields));
              const singleEmployeeByIdQuery = Boolean(fields && 'disabled_tools' in fields && !('id' in fields));
              const rows = state.employees.filter((emp) => {
                if (emp.is_deleted) return false;
                if (bound.has(emp.org_id) === false) return false;
                if (singleEmployeeByIdQuery && !bound.has(emp.id)) return false;
                // If an employee ID was explicitly bound, filter to it.
                const matchesSpecificId = state.employees.some((e) => bound.has(e.id));
                if (matchesSpecificId && !bound.has(emp.id)) return false;
                // If an employee user_id was explicitly bound, filter to it.
                const matchesSpecificUserId = state.employees.some((e) => bound.has(e.user_id));
                if (matchesSpecificUserId && !bound.has(emp.user_id)) return false;
                if (activeOnly) {
                  return (
                    emp.is_active
                    && emp.runtime_kind !== DEFTY_SYSTEM_RUNTIME_KIND
                    && !emp.disabled_tools.includes(POST_MESSAGES_ONLY_MARKER)
                  );
                }
                return true;
              });
              return makeQueryResult(rows);
            },
          };
        }
        return makeQueryResult([]);
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: (cond: unknown) => ({
          returning: async () => {
            if (table !== agentEmployees) return [];
            const bound = new Set(extractBoundStrings(cond));
            const target = state.employees.find((emp) => bound.has(emp.id) && bound.has(emp.org_id));
            if (!target) return [];
            Object.assign(target, values);
            state.employeeUpdates.push({ id: target.id, set: { ...values } });
            return [{ ...target }];
          },
        }),
      }),
    }),
  };
}

const mockDb = buildMockExecutor(false);
const mockTx = buildMockExecutor(true);

class MockRefused extends Error {
  constructor(readonly refusal: { status: 403 | 404 | 409; error: string; code: 'FORBIDDEN' | 'NOT_FOUND' | 'OWNER_LEFT' }) {
    super(refusal.error);
  }
}

mock.module(new URL('../src/lib/db.ts', import.meta.url).href, {
  namedExports: {
    db: mockDb,
    createQueueWakeListenerConnector: () => async () => ({}),
    connectQueueWakeListener: async () => ({}),
    adaptQueueWakeListener: () => ({}),
    ordinaryPoolUsage: () => ({ max: 1, total: 0, idle: 0, waiting: 0 }),
    withDbAdvisoryLock: async (_k: string, fn: () => Promise<unknown>) => fn(),
    ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS: 3_000,
    withDbAdvisoryLease: async (_k: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
    writeUnderDbAdvisoryLease: async (_k: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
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
      state.enqueuedJobs.push({ queue, name, data, opts });
    },
    enqueueMany: async (queue: string, name: string, jobs: Array<{ data: unknown; delay?: unknown; orgId?: unknown; dedupeKey?: unknown }>, opts?: Record<string, unknown>) => {
      for (const job of jobs) {
        state.enqueuedJobs.push({ queue, name, data: job.data, opts: { ...opts, delay: job.delay, orgId: job.orgId, dedupeKey: job.dedupeKey } });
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

mock.module(new URL('../src/lib/people-visibility.ts', import.meta.url).href, {
  namedExports: {
    peopleViewer: async (orgId: string, userId: string) => ({ orgId, userId, guest: false }),
    personVisibleSql: () => sql`true`,
    canSeePerson: () => true,
    visiblePersonIds: async () => null,
    noticeSenderName: async (_orgId: string, sender: { name?: string | null }) => sender.name ?? 'Someone',
    emailFor: (_viewer: unknown, _personId: string, email: string | null) => email,
    isGuestRole: (role: string) => role === 'guest',
    visibleEmailSql: () => sql`true`,
    withoutHiddenEmails: <T>(rows: T[]) => rows,
  },
});

mock.module(new URL('../src/lib/agent-management.ts', import.meta.url).href, {
  namedExports: {
    PROTECTED_AGENT_REFUSAL: 'Only the owner can manage an agent that is or was an owner or admin',
    PERSONAL_AGENT_REFUSAL: 'Only the owner of this personal agent can send it work.',
    PERSONAL_AGENT_CHANGE_REFUSAL: 'Only the owner of this personal agent can change it. An owner or admin of the workspace can pause it.',
    personalAccountRefusal: () => { throw new Error('Unexpected change of a membership'); },
    AgentSetGrew: class AgentSetGrew extends Error {},
    agentOwnerLeftSql: () => sql`false`,
    requireWorkSender: () => { throw new Error('Unexpected start of personal work'); },
    requireCurrentOwner: (agent: { ownerLeft: boolean }) => {
      if (agent.ownerLeft) throw new MockRefused({ status: 409, code: 'OWNER_LEFT', error: 'Its owner has left. Take it over first.' });
    },
    authorizeAgentManagement: async () => ({ employeeId: '', userId: null, protected: false }),
    manageAgentIfBound: async () => ({ ok: true as const, value: null, agent: null }),
    ownerOnlyAgentUsers: async () => new Set<string>(),
    managementFor: (role: string | null | undefined, ownerOnly: boolean) => ({
      owner_only: ownerOnly,
      can_manage: role === 'owner' || (role === 'admin' && !ownerOnly),
    }),
    agentManagementView: async (actor: { role?: string | null }) => ({
      owner_only: false,
      can_manage: actor.role === 'owner' || actor.role === 'admin',
    }),
    refuseAgentManagement: (refusal: { status: 403 | 404; error: string; code: 'FORBIDDEN' | 'NOT_FOUND' }) => {
      throw new MockRefused(refusal);
    },
    manageAgent: async (
      actor: { userId: string; orgId: string },
      employeeId: string,
      work: (tx: typeof mockTx, agent: { employeeId: string; userId: string | null; protected: boolean }) => Promise<unknown>,
    ) => {
      state.manageAgentCalls += 1;
      const emp = state.employees.find((e) => e.id === employeeId && e.org_id === actor.orgId);
      if (!emp) {
        return { ok: false as const, status: 404 as const, error: 'Agent employee not found', code: 'NOT_FOUND' as const };
      }
      try {
        if (state.onBeforeManageAgentWork) {
          state.onBeforeManageAgentWork();
        }
        const value = await work(mockTx, { employeeId: emp.id, userId: emp.user_id, protected: false });
        return { ok: true as const, value, agent: { employeeId: emp.id, userId: emp.user_id, protected: false } };
      } catch (err) {
        if (err instanceof MockRefused) {
          return { ok: false as const, ...err.refusal };
        }
        throw err;
      }
    },
    manageAgents: async () => ({ ok: true as const, value: null, agent: { employeeId: '', userId: null, protected: false } }),
  },
});

mock.module(new URL('../src/lib/mcp-tools/context.ts', import.meta.url).href, {
  namedExports: {
    _clearPlatformContextCache: () => {},
    invalidatePlatformContextCacheFor: (employeeId: string) => {
      state.invalidatedContextEmployeeIds.push(employeeId);
    },
    mergeFreshEmployeeDiscovery: async (ctx: unknown) => ctx,
    platformContext: async () => ({}),
  },
});

mock.module(new URL('../src/lib/agent-channel.ts', import.meta.url).href, {
  namedExports: {
    AGENT_CHANNEL_PROTOCOL_VERSION: '1.0',
    AGENT_CHANNEL_CAPABILITIES: [],
    AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES: [],
    DEFT_RELEASE_VERSION: '0.0.0-test',
    claimableChannelEventSql: () => sql`true`,
    channelEventTextAudienceSql: () => sql`true`,
    issueAgentChannelToken: async () => ({ token: 'tok', prefix: 'tok' }),
    publishAgentChannelEvent: async (input: Record<string, unknown>) => {
      state.publishedChannelEvents.push(input);
      return { event: { id: `evt-${state.publishedChannelEvents.length}`, ...input }, created: true };
    },
  },
});

mock.module(new URL('../src/lib/job-scheduler.ts', import.meta.url).href, {
  namedExports: {
    rescheduleHeartbeat: async () => {},
  },
});

const {
  canActorInvokeEmployee,
  canUserInvokeAgent,
  describeAgentOperatorProfile,
  isOnlyForItsOwner,
  mergeAccessPolicyIntoHeartbeatOverrides,
  previewAccessPresetTransition,
  readAgentAccessPolicy,
} = await import('../src/lib/agent-access-policy.js');
const { dispatchAgentEmployeeMessage, resolveAgentEmployeeMessageTargets } = await import(
  '../src/lib/dispatch-agent-message.js'
);
const {
  dispatchAgentEmployeeTask,
  publishTaskChannelEventForAssignee,
} = await import('../src/lib/dispatch-agent-task.js');
const { agentEmployeeRoutes, buildInitialEmployeeHeartbeatOverrides } = await import('../src/routes/agent-employees.js');

function buildRouteApp(actor: { id: string; org_id: string; role: 'owner' | 'admin' | 'member' }) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, actor as never);
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  return app;
}

describe('Shared Agent Access Presets, Invoke-ACL & Unified Operator Profile', () => {
  beforeEach(() => {
    resetState();
  });

  describe('Pure invoke-ACL: canUserInvokeAgent', () => {
    test('private agent allows owner and explicitly listed users, rejects other room members including admins', () => {
      const policy = { preset: 'private' as const, allowed_user_ids: [MEMBER_BOB_ID] };

      // Owner allowed
      assert.equal(
        canUserInvokeAgent({ policy, ownerUserId: OWNER_ALICE_ID, actorUserId: OWNER_ALICE_ID }),
        true,
      );
      // Explicitly allowed user allowed
      assert.equal(
        canUserInvokeAgent({ policy, ownerUserId: OWNER_ALICE_ID, actorUserId: MEMBER_BOB_ID }),
        true,
      );
      // Admin NOT allowed even with actorIsAdminOrOwner: true
      assert.equal(
        canUserInvokeAgent({
          policy,
          ownerUserId: OWNER_ALICE_ID,
          actorUserId: ADMIN_CAROL_ID,
          actorIsAdminOrOwner: true,
        }),
        false,
      );
      // Other workspace member NOT allowed even if they belong to a team
      assert.equal(
        canUserInvokeAgent({
          policy,
          ownerUserId: OWNER_ALICE_ID,
          actorUserId: MEMBER_DAVE_ID,
          actorTeamIds: [TEAM_ENG_ID],
        }),
        false,
      );
    });

    test('team agent allows owner, team members, and explicit allowlist; rejects non-team members', () => {
      const policy = {
        preset: 'team' as const,
        allowed_user_ids: [ADMIN_CAROL_ID],
        allowed_team_ids: [TEAM_ENG_ID],
      };

      assert.equal(
        canUserInvokeAgent({ policy, ownerUserId: OWNER_ALICE_ID, actorUserId: OWNER_ALICE_ID }),
        true,
      );
      assert.equal(
        canUserInvokeAgent({
          policy,
          ownerUserId: OWNER_ALICE_ID,
          actorUserId: MEMBER_BOB_ID,
          actorTeamIds: [TEAM_ENG_ID],
        }),
        true,
      );
      assert.equal(
        canUserInvokeAgent({
          policy,
          ownerUserId: OWNER_ALICE_ID,
          actorUserId: ADMIN_CAROL_ID,
          actorTeamIds: [],
        }),
        true,
      );
      assert.equal(
        canUserInvokeAgent({
          policy,
          ownerUserId: OWNER_ALICE_ID,
          actorUserId: MEMBER_DAVE_ID,
          actorTeamIds: [TEAM_OPS_ID],
        }),
        false,
      );
    });

    test('workspace agent allows any active workspace member', () => {
      const policy = { preset: 'workspace' as const };
      assert.equal(
        canUserInvokeAgent({ policy, ownerUserId: OWNER_ALICE_ID, actorUserId: MEMBER_DAVE_ID }),
        true,
      );
      assert.equal(
        canUserInvokeAgent({ policy, ownerUserId: OWNER_ALICE_ID, actorUserId: '' }),
        false,
      );
    });
  });

  describe('Policy reading, legacy_broad_project_access & transition diff preview', () => {
    test('legacy employees without access_policy default to workspace and flag legacy_broad_project_access', () => {
      const legacyBroad = readAgentAccessPolicy({ heartbeat_overrides: null, project_ids: null });
      assert.equal(legacyBroad.preset, 'workspace');
      assert.equal(legacyBroad.is_default_legacy, true);
      assert.equal(legacyBroad.legacy_broad_project_access, true);

      const legacyEmptyProjects = readAgentAccessPolicy({
        heartbeat_overrides: { checklist: ['Daily standup'] },
        project_ids: [],
      });
      assert.equal(legacyEmptyProjects.preset, 'workspace');
      assert.equal(legacyEmptyProjects.legacy_broad_project_access, true);

      const scoped = readAgentAccessPolicy({
        heartbeat_overrides: { access_policy: { preset: 'team', allowed_team_ids: [TEAM_ENG_ID] } },
        project_ids: [PROJ_CORE_ID],
      });
      assert.equal(scoped.preset, 'team');
      assert.equal(scoped.is_default_legacy, false);
      assert.equal(scoped.legacy_broad_project_access, false);
      assert.deepEqual(scoped.allowed_team_ids, [TEAM_ENG_ID]);
    });

    test('previewAccessPresetTransition preserves project_ids and space_ids and never silently widens access', () => {
      const employee = {
        heartbeat_overrides: { access_policy: { preset: 'private' } },
        project_ids: [PROJ_CORE_ID],
        space_ids: [SPACE_PRIVATE_ID],
      };

      // Switching from private -> workspace without project_ids MUST keep existing project_ids and space_ids
      const preview = previewAccessPresetTransition(employee, { preset: 'workspace' });
      assert.equal(preview.current.preset, 'private');
      assert.equal(preview.proposed.preset, 'workspace');
      assert.deepEqual(preview.proposed.project_ids, [PROJ_CORE_ID]);
      assert.deepEqual(preview.proposed.space_ids, [SPACE_PRIVATE_ID]);
      assert.equal(preview.current.legacy_broad_project_access, false);
      assert.equal(preview.proposed.legacy_broad_project_access, false);
      assert.equal(preview.changes_broad_project_access, false);
      assert.ok(preview.warnings.includes('Everyone in the workspace will be able to use this agent.'));

      // Explicitly clearing project_ids flags changes_broad_project_access and emits warning
      const widenPreview = previewAccessPresetTransition(employee, { preset: 'workspace' }, null);
      assert.equal(widenPreview.proposed.project_ids, null);
      assert.equal(widenPreview.proposed.legacy_broad_project_access, true);
      assert.equal(widenPreview.changes_broad_project_access, true);
      assert.ok(widenPreview.warnings.includes('The agent will be able to work in every project.'));

      // Widening a personal Claude Code or Codex CLI agent beyond owner warns clearly
      const cliEmployee = {
        runtime_kind: 'claude_code',
        heartbeat_overrides: { access_policy: { preset: 'private' } },
        project_ids: [PROJ_CORE_ID],
        space_ids: [SPACE_PRIVATE_ID],
      };
      const cliWiden = previewAccessPresetTransition(cliEmployee, { preset: 'team', allowed_team_ids: [TEAM_ENG_ID] });
      assert.ok(cliWiden.warnings.some((w) => w.includes('plan is for one person')));

      const cliAllowedUser = previewAccessPresetTransition(
        { ...cliEmployee, runtime_kind: 'codex' },
        { preset: 'private', allowed_user_ids: [MEMBER_BOB_ID] },
      );
      assert.ok(cliAllowedUser.warnings.some((w) => w.includes('plan is for one person')));

      const cliStayPrivate = previewAccessPresetTransition(cliEmployee, { preset: 'private' });
      assert.equal(cliStayPrivate.warnings.some((w) => w.includes('plan is for one person')), false);
    });

    test('mergeAccessPolicyIntoHeartbeatOverrides preserves checklist and cadence_minutes', () => {
      const merged = mergeAccessPolicyIntoHeartbeatOverrides(
        { checklist: ['Keep me'], cadence_minutes: 20, custom_flag: true },
        { preset: 'team', allowed_team_ids: [TEAM_ENG_ID], allowed_user_ids: [MEMBER_BOB_ID] },
      );
      assert.deepEqual(merged.checklist, ['Keep me']);
      assert.equal(merged.cadence_minutes, 20);
      assert.equal(merged.custom_flag, true);
      assert.deepEqual(merged.access_policy, {
        preset: 'team',
        allowed_user_ids: [MEMBER_BOB_ID],
        allowed_team_ids: [TEAM_ENG_ID],
      });
    });
  });

  describe('Unified Operator Profile: describeAgentOperatorProfile', () => {
    test('reports paused, manual_pickup, and listener pickup modes accurately', () => {
      const paused = describeAgentOperatorProfile({
        created_by: OWNER_ALICE_ID,
        is_active: false,
        wake_mode: 'polling',
        project_ids: [PROJ_CORE_ID],
        space_ids: [SPACE_PUBLIC_ID],
        heartbeat_overrides: { access_policy: { preset: 'private' } },
        last_verified_at: null,
      });
      assert.equal(paused.pickup_mode, 'paused');
      assert.equal(paused.preset, 'private');
      assert.equal(paused.owner_user_id, OWNER_ALICE_ID);
      assert.equal(paused.legacy_broad_project_access, false);
      assert.equal(paused.invoke_summary, 'Only the owner');

      const manual = describeAgentOperatorProfile({
        created_by: OWNER_ALICE_ID,
        is_active: true,
        wake_mode: 'manual',
        project_ids: null,
        space_ids: null,
        heartbeat_overrides: null,
        last_verified_at: new Date('2026-12-18T12:00:00Z'),
      });
      assert.equal(manual.pickup_mode, 'manual_pickup');
      assert.equal(manual.preset, 'workspace');
      assert.equal(manual.legacy_broad_project_access, true);
      assert.ok(manual.last_verified_at instanceof Date);
      assert.equal(manual.invoke_summary, 'Everyone in the workspace');
      assert.equal(manual.resource_summary, 'All projects and the chats it has joined');

      const listener = describeAgentOperatorProfile({
        created_by: OWNER_ALICE_ID,
        is_active: true,
        wake_mode: 'polling',
        project_ids: [PROJ_CORE_ID, PROJ_WEB_ID],
        space_ids: [SPACE_PUBLIC_ID],
        heartbeat_overrides: { access_policy: { preset: 'team', allowed_team_ids: [TEAM_ENG_ID] } },
        last_verified_at: null,
      });
      assert.equal(listener.pickup_mode, 'listener');
      assert.equal(listener.preset, 'team');
      assert.equal(listener.invoke_summary, 'The owner and 1 team');
      assert.equal(listener.resource_summary, '2 projects and 1 chat');
    });
  });

  describe('DB helper: canActorInvokeEmployee fail-closed behavior', () => {
    test('fails closed when owner membership lookup throws, even for a padded id', async () => {
      const privateEmp = state.employees.find(e => e.id === PRIVATE_EMP_ID)!;
      assert.equal(await canActorInvokeEmployee(ORG_ID, privateEmp, ` ${OWNER_ALICE_ID} `), true);
      state.throwOnOwnerLookup = true;
      assert.equal(await canActorInvokeEmployee(ORG_ID, privateEmp, ` ${OWNER_ALICE_ID} `), false);
      assert.equal(await canActorInvokeEmployee(ORG_ID, privateEmp, OWNER_ALICE_ID), false);
    });

    test('a personal program recognizes its owner with the same trimming as the access policy', async () => {
      state.personalProgram = true;
      const employee = state.employees.find((e) => e.id === WORKSPACE_EMP_ID)!;
      assert.equal(await canActorInvokeEmployee(ORG_ID, employee, ` ${MEMBER_BOB_ID} `), false);
      assert.equal(await canActorInvokeEmployee(ORG_ID, employee, ` ${OWNER_ALICE_ID} `), true);
    });

    test('fails closed when team membership lookup throws', async () => {
      state.throwOnTeamLookup = true;
      const teamEmp = state.employees.find((e) => e.id === TEAM_EMP_ID)!;
      // Bob is in TEAM_ENG_ID normally, but DB error must fail closed.
      const allowed = await canActorInvokeEmployee(ORG_ID, teamEmp, MEMBER_BOB_ID);
      assert.equal(allowed, false);
    });
  });

  describe('dispatch-agent-message invoke-ACL enforcement', () => {
    test('blocks unauthorized teammate and admin from invoking private agent in a shared public or private channel', async () => {
      // Shared public channel: Alice (owner) can invoke, Admin Carol and Member Bob cannot.
      state.spaceType = 'public';
      const ownerResult = await dispatchAgentEmployeeMessage({
        spaceId: SPACE_PUBLIC_ID,
        orgId: ORG_ID,
        actorUserId: OWNER_ALICE_ID,
        content: `<@${PRIVATE_EMP_USER_ID}|Alice Private Bot> run report`,
        messageId: 'msg-owner-pub',
      });
      assert.deepEqual(ownerResult.queuedEmployeeIds, [PRIVATE_EMP_ID]);
      assert.equal(state.enqueuedJobs.length, 1);

      state.enqueuedJobs = [];
      // Shared private channel where BOTH Carol (admin) and Private Bot are members: still blocked!
      state.spaceType = 'private';
      const adminResult = await dispatchAgentEmployeeMessage({
        spaceId: SPACE_PRIVATE_ID,
        orgId: ORG_ID,
        actorUserId: ADMIN_CAROL_ID,
        content: `<@${PRIVATE_EMP_USER_ID}|Alice Private Bot> run report`,
        messageId: 'msg-admin-priv',
      });
      assert.deepEqual(adminResult.queuedEmployeeIds, []);
      assert.equal(state.enqueuedJobs.length, 0);
    });

    test('enforces team preset in dispatch-agent-message: allows team member & explicit user, blocks non-team member', async () => {
      state.spaceType = 'public';

      // Bob is in TEAM_ENG_ID -> allowed
      const bobRes = await dispatchAgentEmployeeMessage({
        spaceId: SPACE_PUBLIC_ID,
        orgId: ORG_ID,
        actorUserId: MEMBER_BOB_ID,
        content: `<@${TEAM_EMP_USER_ID}|Eng Team Bot> check CI`,
        messageId: 'msg-bob-team',
      });
      assert.deepEqual(bobRes.queuedEmployeeIds, [TEAM_EMP_ID]);

      // Carol is in allowed_user_ids -> allowed
      const carolRes = await dispatchAgentEmployeeMessage({
        spaceId: SPACE_PUBLIC_ID,
        orgId: ORG_ID,
        actorUserId: ADMIN_CAROL_ID,
        content: `<@${TEAM_EMP_USER_ID}|Eng Team Bot> check CI`,
        messageId: 'msg-carol-team',
      });
      assert.deepEqual(carolRes.queuedEmployeeIds, [TEAM_EMP_ID]);

      // Dave is NOT in TEAM_ENG_ID (only in archived team) -> rejected before queueing
      state.enqueuedJobs = [];
      const daveRes = await dispatchAgentEmployeeMessage({
        spaceId: SPACE_PUBLIC_ID,
        orgId: ORG_ID,
        actorUserId: MEMBER_DAVE_ID,
        content: `<@${TEAM_EMP_USER_ID}|Eng Team Bot> check CI`,
        messageId: 'msg-dave-team',
      });
      assert.deepEqual(daveRes.queuedEmployeeIds, []);
      assert.equal(state.enqueuedJobs.length, 0);
    });

    test('enforces invoke-ACL on implicit thread follow-up so teammates cannot wake someone else’s private agent', async () => {
      state.spaceType = 'public';
      state.threadMessages = [
        {
          id: PARENT_MSG_ID,
          userId: OWNER_ALICE_ID,
          content: `<@${PRIVATE_EMP_USER_ID}|Alice Private Bot> draft notes`,
          createdAt: new Date('2026-12-18T10:00:00Z'),
        },
        {
          id: 'msg-priv-reply-1',
          userId: PRIVATE_EMP_USER_ID,
          content: 'Drafted initial notes.',
          createdAt: new Date('2026-12-18T10:01:00Z'),
        },
      ];

      // Owner replying in thread wakes private agent via implicit follow-up
      const ownerFollow = await resolveAgentEmployeeMessageTargets({
        spaceId: SPACE_PUBLIC_ID,
        orgId: ORG_ID,
        actorUserId: OWNER_ALICE_ID,
        actorIsAgent: false,
        parentId: PARENT_MSG_ID,
        content: 'Can you expand section 2?',
      });
      assert.deepEqual(ownerFollow.employeeIds, [PRIVATE_EMP_ID]);
      assert.equal(ownerFollow.followed, true);

      // Admin Carol replying in the exact same thread MUST NOT wake Alice's private agent
      const carolFollow = await resolveAgentEmployeeMessageTargets({
        spaceId: SPACE_PUBLIC_ID,
        orgId: ORG_ID,
        actorUserId: ADMIN_CAROL_ID,
        actorIsAgent: false,
        parentId: PARENT_MSG_ID,
        content: 'Can you share that with me too?',
      });
      assert.deepEqual(carolFollow.employeeIds, []);
      assert.equal(carolFollow.followed, false);
    });

    test('workspace preset allows any active workspace member to invoke via mention', async () => {
      state.spaceType = 'public';
      const res = await dispatchAgentEmployeeMessage({
        spaceId: SPACE_PUBLIC_ID,
        orgId: ORG_ID,
        actorUserId: MEMBER_DAVE_ID,
        content: `<@${WORKSPACE_EMP_USER_ID}|Workspace Bot> status update?`,
        messageId: 'msg-dave-ws',
      });
      assert.deepEqual(res.queuedEmployeeIds, [WORKSPACE_EMP_ID]);
      assert.equal(state.enqueuedJobs.length, 1);
    });
  });

  describe('Routes: GET access_profile & PUT /:id/access-preset', () => {
    test('GET / and GET /:id include access_profile', async () => {
      const app = buildRouteApp({ id: OWNER_ALICE_ID, org_id: ORG_ID, role: 'owner' });

      const listRes = await app.request('/api/agent-employees');
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as Array<{ id: string; access_profile: { preset: string; pickup_mode: string; owner_name: string | null } }>;
      assert.equal(listBody.length, 3);
      const priv = listBody.find((e) => e.id === PRIVATE_EMP_ID)!;
      assert.equal(priv.access_profile.preset, 'private');
      assert.equal(priv.access_profile.pickup_mode, 'manual_pickup');
      assert.equal(priv.access_profile.owner_name, state.usersById.get(OWNER_ALICE_ID)!.name);

      const detailRes = await app.request(`/api/agent-employees/${TEAM_EMP_ID}`);
      assert.equal(detailRes.status, 200);
      const detailBody = (await detailRes.json()) as { id: string; access_profile: { preset: string; pickup_mode: string; owner_user_id: string; owner_name: string | null } };
      assert.equal(detailBody.access_profile.preset, 'team');
      assert.equal(detailBody.access_profile.pickup_mode, 'listener');
      assert.equal(detailBody.access_profile.owner_user_id, OWNER_ALICE_ID);
      assert.equal(detailBody.access_profile.owner_name, state.usersById.get(OWNER_ALICE_ID)!.name);
    });

    test('PUT /:id/access-preset with dry_run: true returns preview without writing', async () => {
      const app = buildRouteApp({ id: OWNER_ALICE_ID, org_id: ORG_ID, role: 'owner' });

      const res = await app.request(`/api/agent-employees/${PRIVATE_EMP_ID}/access-preset`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          preset: 'team',
          allowed_team_ids: [TEAM_ENG_ID],
          allowed_user_ids: [MEMBER_BOB_ID],
          dry_run: true,
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        dry_run: boolean;
        preview: {
          current: { preset: string; project_ids: string[] | null };
          proposed: { preset: string; allowed_team_ids: string[]; project_ids: string[] | null };
          requests_stopped: number;
          changes_broad_project_access: boolean;
        };
      };
      assert.equal(body.dry_run, true);
      assert.equal(body.preview.current.preset, 'private');
      assert.equal(body.preview.proposed.preset, 'team');
      assert.deepEqual(body.preview.proposed.allowed_team_ids, [TEAM_ENG_ID]);
      // Omitted project_ids preserved, never widened
      assert.deepEqual(body.preview.proposed.project_ids, [PROJ_CORE_ID]);
      assert.equal(body.preview.changes_broad_project_access, false);
      assert.equal(body.preview.requests_stopped, 0);

      // Zero writes occurred
      assert.equal(state.employeeUpdates.length, 0);
      // Asked once whether this person may manage the agent, as saving asks
      assert.equal(state.manageAgentCalls, 1);
      assert.equal(
        (state.employees.find((e) => e.id === PRIVATE_EMP_ID)!.heartbeat_overrides as Record<string, any>).access_policy.preset,
        'private',
      );
    });

    test('PUT /:id/access-preset persists merged heartbeat_overrides without clobbering checklist or cadence_minutes', async () => {
      const app = buildRouteApp({ id: ADMIN_CAROL_ID, org_id: ORG_ID, role: 'admin' });

      const res = await app.request(`/api/agent-employees/${PRIVATE_EMP_ID}/access-preset`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          preset: 'team',
          allowed_team_ids: [TEAM_ENG_ID],
          allowed_user_ids: [MEMBER_BOB_ID],
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        access_profile: { preset: string; legacy_broad_project_access: boolean };
        preview: { proposed: { project_ids: string[] | null }; requests_stopped: number };
      };
      assert.equal(body.ok, true);
      assert.equal(body.access_profile.preset, 'team');
      assert.equal(body.access_profile.legacy_broad_project_access, false);
      assert.equal(body.preview.requests_stopped, 0);
      assert.deepEqual(body.preview.proposed.project_ids, [PROJ_CORE_ID]);

      // Went through manageAgent choke point and wrote merged overrides
      assert.equal(state.manageAgentCalls, 1);
      assert.equal(state.employeeUpdates.length, 1);

      const persisted = state.employees.find((e) => e.id === PRIVATE_EMP_ID)!;
      assert.deepEqual(persisted.project_ids, [PROJ_CORE_ID]);
      assert.deepEqual(persisted.heartbeat_overrides, {
        checklist: ['Check personal notes'],
        cadence_minutes: 15,
        access_policy: {
          preset: 'team',
          allowed_user_ids: [MEMBER_BOB_ID],
          allowed_team_ids: [TEAM_ENG_ID],
        },
      });
    });

    test('PUT /:id/access-preset rejects non-admin members (403) and cross-org references (400)', async () => {
      const memberApp = buildRouteApp({ id: MEMBER_BOB_ID, org_id: ORG_ID, role: 'member' });
      const forbiddenRes = await memberApp.request(`/api/agent-employees/${PRIVATE_EMP_ID}/access-preset`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset: 'workspace' }),
      });
      assert.equal(forbiddenRes.status, 403);

      const ownerApp = buildRouteApp({ id: OWNER_ALICE_ID, org_id: ORG_ID, role: 'owner' });
      const badUserRes = await ownerApp.request(`/api/agent-employees/${PRIVATE_EMP_ID}/access-preset`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset: 'private', allowed_user_ids: [OUTSIDER_USER_ID] }),
      });
      assert.equal(badUserRes.status, 400);

      const badTeamRes = await ownerApp.request(`/api/agent-employees/${PRIVATE_EMP_ID}/access-preset`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset: 'team', allowed_team_ids: [TEAM_OTHER_ORG_ID] }),
      });
      assert.equal(badTeamRes.status, 400);

      const badProjectRes = await ownerApp.request(`/api/agent-employees/${PRIVATE_EMP_ID}/access-preset`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset: 'workspace', project_ids: [PROJ_OTHER_ORG_ID] }),
      });
      assert.equal(badProjectRes.status, 400);
      assert.equal(state.employeeUpdates.length, 0);
    });
  });

  describe('policy & dispatch regressions', () => {
    test('publishTaskChannelEventForAssignee blocks unauthorized or missing actor on private assignee and allows owner or explicitly allowed user', async () => {
      const privEmp = state.employees.find((e) => e.id === PRIVATE_EMP_ID)!;
      privEmp.heartbeat_overrides = {
        checklist: ['Check personal notes'],
        cadence_minutes: 15,
        access_policy: {
          preset: 'private',
          allowed_user_ids: [MEMBER_BOB_ID],
          allowed_team_ids: [],
        },
      };
      const task = {
        id: 'task-private-1',
        project_id: PROJ_CORE_ID,
        number: 7,
        title: 'Private agent assigned task',
        description: 'Handle owner-scoped workflow',
        status: 'in_progress',
        priority: 'p1',
        assignee_id: PRIVATE_EMP_USER_ID,
      };

      // Unauthorized admin (not owner, not in allowed_user_ids) MUST NOT wake private assignee
      await publishTaskChannelEventForAssignee({
        orgId: ORG_ID,
        task,
        actorUserId: ADMIN_CAROL_ID,
        kind: 'task.commented',
        idempotencyKey: 'comment:c-unauth',
        payload: { comment_id: 'c-unauth', content: 'ping' },
      });
      assert.equal(state.publishedChannelEvents.length, 0);

      // Blank/whitespace actorUserId fails closed
      await publishTaskChannelEventForAssignee({
        orgId: ORG_ID,
        task,
        actorUserId: '   ',
        kind: 'task.commented',
        idempotencyKey: 'comment:c-blank',
        payload: { comment_id: 'c-blank', content: 'ping' },
      });
      assert.equal(state.publishedChannelEvents.length, 0);

      // Owner IS allowed
      await publishTaskChannelEventForAssignee({
        orgId: ORG_ID,
        task,
        actorUserId: OWNER_ALICE_ID,
        kind: 'task.commented',
        idempotencyKey: 'comment:c-owner',
        payload: { comment_id: 'c-owner', content: 'status check' },
      });
      assert.equal(state.publishedChannelEvents.length, 1);
      assert.equal(state.publishedChannelEvents[0]!.employeeId, PRIVATE_EMP_ID);
      assert.equal(state.publishedChannelEvents[0]!.actorUserId, OWNER_ALICE_ID);

      // Explicitly allowed user IS allowed
      await publishTaskChannelEventForAssignee({
        orgId: ORG_ID,
        task,
        actorUserId: MEMBER_BOB_ID,
        kind: 'task.status_changed',
        idempotencyKey: 'status:s-bob',
        payload: { old_status: 'todo', new_status: 'in_progress' },
      });
      assert.equal(state.publishedChannelEvents.length, 2);
      assert.equal(state.publishedChannelEvents[1]!.employeeId, PRIVATE_EMP_ID);
      assert.equal(state.publishedChannelEvents[1]!.actorUserId, MEMBER_BOB_ID);
    });

    test('dispatchAgentEmployeeTask fails closed when assignedBy is blank, unauthorized on private employee, or employee row is missing', async () => {
      // Blank assignedBy -> invoke_not_allowed
      const blankRes = await dispatchAgentEmployeeTask({
        taskId: 'task-private-1',
        orgId: ORG_ID,
        assigneeUserId: PRIVATE_EMP_USER_ID,
        assignedBy: '   ',
      });
      assert.deepEqual(blankRes, { queued: false, reason: 'invoke_not_allowed' });
      assert.equal(state.enqueuedJobs.length, 0);

      // Unauthorized actor (admin Carol) on private employee -> invoke_not_allowed
      const unauthRes = await dispatchAgentEmployeeTask({
        taskId: 'task-private-1',
        orgId: ORG_ID,
        assigneeUserId: PRIVATE_EMP_USER_ID,
        assignedBy: ADMIN_CAROL_ID,
      });
      assert.deepEqual(unauthRes, { queued: false, reason: 'invoke_not_allowed' });
      assert.equal(state.enqueuedJobs.length, 0);

      // Shadow user pointing to missing employee row -> not_agent (fail closed)
      state.usersById.set('user-orphan-agent', {
        id: 'user-orphan-agent',
        name: 'Orphan Bot',
        email: 'orphan@agent.local',
        kind: 'agent',
        is_agent: true,
        agent_employee_id: 'emp-does-not-exist',
      });
      const missingEmpRes = await dispatchAgentEmployeeTask({
        taskId: 'task-private-1',
        orgId: ORG_ID,
        assigneeUserId: 'user-orphan-agent',
        assignedBy: OWNER_ALICE_ID,
      });
      assert.deepEqual(missingEmpRes, { queued: false, reason: 'not_agent' });
      assert.equal(state.enqueuedJobs.length, 0);

      // Owner assigning private employee -> queued
      const ownerRes = await dispatchAgentEmployeeTask({
        taskId: 'task-private-1',
        orgId: ORG_ID,
        assigneeUserId: PRIVATE_EMP_USER_ID,
        assignedBy: OWNER_ALICE_ID,
      });
      assert.deepEqual(ownerRes, { queued: true, employeeId: PRIVATE_EMP_ID });
      assert.equal(state.enqueuedJobs.length, 1);
    });

    test('PATCH /:id with heartbeat_cadence_minutes reads and merges heartbeat_overrides inside manageAgent (tx) without clobbering concurrent access_policy commit', async () => {
      const app = buildRouteApp({ id: OWNER_ALICE_ID, org_id: ORG_ID, role: 'owner' });

      // Simulate a concurrent PUT /:id/access-preset commit landing right after PATCH reads `existing`
      // from `db` and right before manageAgent runs its locked `tx` callback.
      state.onBeforeManageAgentWork = () => {
        const target = state.employees.find((e) => e.id === PRIVATE_EMP_ID)!;
        target.heartbeat_overrides = {
          ...(target.heartbeat_overrides ?? {}),
          access_policy: {
            preset: 'team',
            allowed_user_ids: [MEMBER_BOB_ID],
            allowed_team_ids: [TEAM_ENG_ID],
          },
        };
      };

      const res = await app.request(`/api/agent-employees/${PRIVATE_EMP_ID}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ heartbeat_cadence_minutes: 45 }),
      });
      assert.equal(res.status, 200);
      assert.equal(state.manageAgentCalls, 1);
      assert.equal(state.txEmployeeSelects, 1, 'must re-read locked heartbeat_overrides inside manageAgent tx');

      const persisted = state.employees.find((e) => e.id === PRIVATE_EMP_ID)!;
      assert.deepEqual(persisted.heartbeat_overrides, {
        checklist: ['Check personal notes'],
        cadence_minutes: 45,
        access_policy: {
          preset: 'team',
          allowed_user_ids: [MEMBER_BOB_ID],
          allowed_team_ids: [TEAM_ENG_ID],
        },
      });
    });

    test("there is no access to ask for to a person's own Claude or Codex, even on a legacy shared row", () => {
      const agent = (runtime_kind: string, policy?: Record<string, unknown>) => ({
        runtime_kind, project_ids: null, heartbeat_overrides: policy ? { access_policy: policy } : null,
      });
      for (const kind of ['claude_code', 'codex']) {
        assert.equal(isOnlyForItsOwner(agent(kind, { preset: 'private' }), false), true, kind);
        assert.equal(isOnlyForItsOwner(agent(kind, { preset: 'private', allowed_user_ids: [MEMBER_BOB_ID] }), false), true, kind);
        assert.equal(isOnlyForItsOwner(agent(kind, { preset: 'workspace' }), false), true, kind);
        assert.equal(isOnlyForItsOwner(agent(kind), false), true, `${kind}: no policy`);
        assert.equal(isOnlyForItsOwner(agent(kind, { preset: 'workspace' }), true), true, `${kind}: the program refuses everybody else`);
      }
      assert.equal(isOnlyForItsOwner(agent('custom', { preset: 'private' }), false), false, 'its owner can share it');
    });

    test('readAgentAccessPolicy keeps absent access_policy as legacy workspace, but fails closed to private on malformed explicit access_policy', () => {
      const absentOverrides = readAgentAccessPolicy({ heartbeat_overrides: null, project_ids: [PROJ_CORE_ID] });
      assert.equal(absentOverrides.preset, 'workspace');
      assert.equal(absentOverrides.is_default_legacy, true);
      assert.equal(absentOverrides.is_malformed_policy, undefined);

      const omittedPolicy = readAgentAccessPolicy({
        heartbeat_overrides: { checklist: ['Standup'] },
        project_ids: [PROJ_CORE_ID],
      });
      assert.equal(omittedPolicy.preset, 'workspace');
      assert.equal(omittedPolicy.is_default_legacy, true);
      assert.equal(omittedPolicy.is_malformed_policy, undefined);

      // Explicit access_policy: null is malformed and fails closed to private
      const nullPolicy = readAgentAccessPolicy({
        heartbeat_overrides: { checklist: ['Standup'], access_policy: null },
        project_ids: [PROJ_CORE_ID],
      });
      assert.deepEqual(nullPolicy, {
        preset: 'private',
        allowed_user_ids: [],
        allowed_team_ids: [],
        is_default_legacy: false,
        legacy_broad_project_access: false,
        is_malformed_policy: true,
      });

      const bogusPreset = readAgentAccessPolicy({
        heartbeat_overrides: { access_policy: { preset: 'bogus' } },
        project_ids: [PROJ_CORE_ID],
      });
      assert.deepEqual(bogusPreset, {
        preset: 'private',
        allowed_user_ids: [],
        allowed_team_ids: [],
        is_default_legacy: false,
        legacy_broad_project_access: false,
        is_malformed_policy: true,
      });

      const stringPolicy = readAgentAccessPolicy({
        heartbeat_overrides: { access_policy: 'corrupt' },
        project_ids: null,
      });
      assert.deepEqual(stringPolicy, {
        preset: 'private',
        allowed_user_ids: [],
        allowed_team_ids: [],
        is_default_legacy: false,
        legacy_broad_project_access: true,
        is_malformed_policy: true,
      });
    });

    test('buildInitialEmployeeHeartbeatOverrides persists explicit Private preset atomically on new creations without altering legacy rows', () => {
      // Default creation with no explicit preset -> explicit Private (never legacy workspace)
      const defaultOverrides = buildInitialEmployeeHeartbeatOverrides({});
      const resolvedDefault = readAgentAccessPolicy({
        heartbeat_overrides: defaultOverrides,
        project_ids: null,
      });
      assert.equal(resolvedDefault.preset, 'private');
      assert.equal(resolvedDefault.is_default_legacy, false);
      assert.deepEqual(resolvedDefault.allowed_user_ids, []);
      assert.deepEqual(resolvedDefault.allowed_team_ids, []);

      // Explicit workspace or team override + sanitized handle_aliases
      const customOverrides = buildInitialEmployeeHeartbeatOverrides({
        access_policy: {
          preset: 'team',
          allowed_user_ids: [MEMBER_BOB_ID],
          allowed_team_ids: [TEAM_ENG_ID],
        },
        handle_aliases: ['@claude', 'defty', 'all', 'claude-ops'],
      });
      const resolvedCustom = readAgentAccessPolicy({
        heartbeat_overrides: customOverrides,
        project_ids: [PROJ_CORE_ID],
      });
      assert.equal(resolvedCustom.preset, 'team');
      assert.equal(resolvedCustom.is_default_legacy, false);
      assert.deepEqual(resolvedCustom.allowed_user_ids, [MEMBER_BOB_ID]);
      assert.deepEqual(resolvedCustom.allowed_team_ids, [TEAM_ENG_ID]);
      assert.deepEqual(customOverrides.handle_aliases, ['claude', 'claude-ops']);

      // Clone creation path also persists initial Private heartbeat_overrides atomically
      const routeSource = readFileSync(
        resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'routes', 'agent-employees.ts'),
        'utf8',
      );
      const cloneInsertIdx = routeSource.indexOf('heartbeat_overrides: buildInitialEmployeeHeartbeatOverrides({})');
      assert.ok(cloneInsertIdx > 0, 'POST /:id/clone must persist atomic Private heartbeat_overrides');
    });
  });
});
