import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { agentChannelEvents, spaces } from '@deft/db/schema';

const ORG_ID = 'org-1';
const OPERATOR_USER_ID = 'user-operator-1';
const AGENT_USER_ID = 'user-agent-1';
const EMPLOYEE_ID = 'emp-studio-1';
const EMPLOYEE_SLUG = 'studio';

const ensuredSpaces: Array<{
  orgId: string;
  userId: string;
  agentUserId: string;
  conversationId: string;
  title: string;
  hasExecutor: boolean;
}> = [];

const publishedEvents: Array<Record<string, unknown>> = [];
const storedSpaces: Array<{
  id: string;
  org_id: string;
  name: string;
  type: string;
  is_archived: boolean;
  created_by: string;
  created_at: Date;
  members: string[];
}> = [];
const storedEvents: Array<Record<string, any>> = [];
let eventSeq = 0;
let storedEvent: Record<string, unknown> | null = null;
let capturedReplySendArgs: Record<string, unknown> | null = null;

// In-memory mock DB chain tailored for the route calls exercised in this test.
function makeSelectChain(rows: unknown[]) {
  const result = Promise.resolve(rows);
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => result,
    then: result.then.bind(result),
    catch: result.catch.bind(result),
    finally: result.finally.bind(result),
  };
  return chain;
}

let selectQueue: unknown[][] = [];
function resetMocks() {
  ensuredSpaces.length = 0;
  publishedEvents.length = 0;
  storedSpaces.length = 0;
  storedEvents.length = 0;
  eventSeq = 0;
  storedEvent = null;
  capturedReplySendArgs = null;
  selectQueue = [];
}

function makeTxSelectChain() {
  let table: unknown = null;
  const resolveRows = () => {
    if (table === agentChannelEvents) {
      return Promise.resolve([...storedEvents].reverse());
    }
    if (table === spaces) {
      return Promise.resolve(
        [...storedSpaces]
          .filter((space) => !space.is_archived && space.type === 'agent_conversation')
          .reverse(),
      );
    }
    return Promise.resolve([]);
  };
  const chain: any = {
    from: (t: unknown) => {
      table = t;
      return chain;
    },
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: (n: number) => resolveRows().then((rows) => rows.slice(0, n)),
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      resolveRows().then(resolve, reject),
    catch: (reject: (e: unknown) => unknown) => resolveRows().catch(reject),
    finally: (cb: () => void) => resolveRows().finally(cb),
  };
  return chain;
}

const mockTx = {
  __tx: true,
  select: () => makeTxSelectChain(),
};

const mockDb = {
  select: () => makeSelectChain(selectQueue.shift() ?? []),
  insert: () => ({
    values: (vals: any) => ({
      onConflictDoNothing: () => ({
        returning: () => Promise.resolve([{
          id: 'attempt-1',
          org_id: ORG_ID,
          agent_employee_id: EMPLOYEE_ID,
          event_id: storedEvent?.id ?? 'evt-1',
          status: 'started',
          request_json: vals?.request_json ?? {},
          updated_at: new Date(),
        }]),
      }),
      returning: () => Promise.resolve([]),
    }),
  }),
  delete: () => ({
    where: () => Promise.resolve([]),
  }),
  update: () => ({
    set: () => ({
      where: () => ({
        returning: () => Promise.resolve([{
          ...(storedEvent ?? {}),
          status: 'completed',
          work_outcome: 'completed',
          outcome_at: new Date(),
        }]),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
      }),
    }),
  }),
  execute: () => Promise.resolve({
    rows: [{
      event_id: storedEvent?.id ?? 'evt-channel-test-1',
      reply_id: 'agent-channel-certification-reply:evt-channel-test-1',
      reply_content: String(capturedReplySendArgs?.content ?? 'reply ok'),
    }],
  }),
};

mock.module('../src/lib/db.js', {
  namedExports: {
    db: {
      ...mockDb,
      transaction: <T>(work: (tx: typeof mockDb) => Promise<T>) => work(mockDb),
    },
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

mock.module('../src/lib/ensure-agent-conversation-space.js', {
  namedExports: {
    ensureAgentConversationSpace: async (args: {
      orgId: string;
      userId: string;
      agentUserId: string;
      conversationId: string;
      title: string;
      executor?: unknown;
    }) => {
      ensuredSpaces.push({
        orgId: args.orgId,
        userId: args.userId,
        agentUserId: args.agentUserId,
        conversationId: args.conversationId,
        title: args.title,
        hasExecutor: Boolean(args.executor),
      });
      if (!storedSpaces.some((space) => space.id === args.conversationId)) {
        storedSpaces.push({
          id: args.conversationId,
          org_id: args.orgId,
          name: args.title,
          type: 'agent_conversation',
          is_archived: false,
          created_by: args.userId,
          created_at: new Date(),
          members: [args.userId, args.agentUserId],
        });
      }
    },
  },
});

class MockAgentManagementRefused extends Error {
  constructor(readonly refusal: { status: 403 | 404 | 409; error: string; code: 'FORBIDDEN' | 'NOT_FOUND' | 'OWNER_LEFT' }) {
    super(refusal.error);
  }
}

mock.module('../src/lib/agent-management.js', {
  namedExports: {
    AgentSetGrew: class AgentSetGrew extends Error {},
    agentOwnerLeftSql: () => sql`false`,
    requireWorkSender: () => { throw new Error('Unexpected start of personal work'); },
    requireCurrentOwner: (agent: { ownerLeft: boolean }) => {
      if (agent.ownerLeft) throw new MockAgentManagementRefused({ status: 409, code: 'OWNER_LEFT', error: 'Its owner has left. Take it over first.' });
    },
    PROTECTED_AGENT_REFUSAL: 'Only the owner can manage an agent that is or was an owner or admin',
    PERSONAL_AGENT_REFUSAL: 'Only the owner of this personal agent can send it work.',
    PERSONAL_AGENT_CHANGE_REFUSAL: 'Only the owner of this personal agent can change it. An owner or admin of the workspace can pause it.',
    personalAccountRefusal: () => { throw new Error('Unexpected change of a membership'); },
    authorizeAgentManagement: async (_tx: unknown, _actor: unknown, employeeId: string) => ({
      employeeId,
      userId: AGENT_USER_ID,
      protected: false,
    }),
    agentManagementView: async () => ({ owner_only: false, can_manage: true }),
    manageAgent: async (_actor: unknown, employeeId: string, fn: (tx: unknown, agent: unknown) => Promise<unknown>) => {
      try {
        const agent = { employeeId, userId: AGENT_USER_ID, protected: false };
        const value = await fn(mockTx, agent);
        return { ok: true, value, agent };
      } catch (err) {
        if (err instanceof MockAgentManagementRefused) return { ok: false, ...err.refusal };
        throw err;
      }
    },
    manageAgents: async () => ({ ok: true, value: null }),
    manageAgentIfBound: async (_actor: unknown, _employeeId: string | null | undefined, fn: (tx: unknown, agent: null) => Promise<unknown>) => {
      try {
        const value = await fn(mockTx, null);
        return { ok: true, value, agent: null };
      } catch (err) {
        if (err instanceof MockAgentManagementRefused) return { ok: false, ...err.refusal };
        throw err;
      }
    },
    managementFor: () => ({ owner_only: false, can_manage: true }),
    ownerOnlyAgentUsers: async () => new Set<string>(),
    refuseAgentManagement: (refusal: { status: 403 | 404; error: string; code: 'FORBIDDEN' | 'NOT_FOUND' }): never => {
      throw new MockAgentManagementRefused(refusal);
    },
  },
});

mock.module('../src/lib/agent-channel.js', {
  namedExports: {
    AGENT_CHANNEL_PROTOCOL_VERSION: 'deft.agent_channel.v2',
    AGENT_CHANNEL_CAPABILITIES: ['events.poll'],
    AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES: [],
    AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES: [],
    AGENT_CHANNEL_DEFAULT_LEASE_MS: 120_000,
    AGENT_CHANNEL_MIN_LEASE_MS: 30_000,
    AGENT_CHANNEL_MAX_LEASE_MS: 600_000,
    DEFT_BUILD_COMMIT: 'test',
    DEFT_RELEASE_VERSION: 'test',
    DEFT_SCHEMA_HEAD: 'test',
    getActiveAgentChannelRuntimeCorrelation: async () => null,
    claimableChannelEventSql: () => sql`true`,
    channelEventTextAudienceSql: () => ({}),
    issueAgentChannelToken: async () => ({}),
    getAgentChannelPrincipal: async () => ({
      org_id: ORG_ID,
      employee_id: EMPLOYEE_ID,
      employee_slug: EMPLOYEE_SLUG,
      employee_name: 'Studio',
      user_id: AGENT_USER_ID,
      trust_level: 'standard',
      token_id: 'tok-1',
    }),
    hasActiveAgentChannelClaim: () => true,
    listPendingChannelEvents: async () => [],
    renewAgentChannelEventLease: async () => null,
    findIdlePoll: async () => undefined,
    resolveAgentChannelBearer: async () => ({
      org_id: ORG_ID,
      employee_id: EMPLOYEE_ID,
      employee_slug: EMPLOYEE_SLUG,
      employee_name: 'Studio',
      user_id: AGENT_USER_ID,
      trust_level: 'standard',
      token_id: 'tok-1',
    }),
    touchAgentChannelConnection: async () => undefined,
    updateAgentChannelCursor: async () => undefined,
    publishAgentChannelEvent: async (input: Record<string, unknown>) => {
      publishedEvents.push(input);
      eventSeq += 1;
      const event = {
        id: `evt-channel-test-${eventSeq}`,
        org_id: input.orgId,
        agent_employee_id: input.employeeId,
        kind: input.kind,
        source_kind: input.sourceKind ?? null,
        source_id: input.sourceId ?? null,
        space_id: input.spaceId ?? null,
        thread_id: input.threadId ?? null,
        actor_user_id: input.actorUserId ?? null,
        payload: input.payload ?? {},
        idempotency_key: input.idempotencyKey,
        status: 'acknowledged',
        acked_at: new Date(),
        created_at: new Date(),
      };
      storedEvents.push(event);
      storedEvent = event;
      return { event, created: true };
    },
  },
});

mock.module('../src/lib/mcp-tools/writes.js', {
  namedExports: {
    approvedMessageChat: async (_params: unknown, spaceId: string) => ({ spaceId }),
    executeSendMessage: async (args: Record<string, unknown>) => {
      capturedReplySendArgs = args;
      return {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            message_id: 'agent-channel-certification-reply:evt-channel-test-1',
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
    loadAccessibleTaskForEmployee: async () => null,
    taskReplyCommentRefusal: async () => null,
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

const { agentEmployeeRoutes } = await import('../src/routes/agent-employees.js');
const { agentChannelRoutes } = await import('../src/routes/agent-channel.js');

function createApp() {
  const app = new Hono();
  app.use('/api/agent-employees/*', async (c, next) => {
    c.set('user' as any, {
      id: OPERATOR_USER_ID,
      org_id: ORG_ID,
      email: 'owner@test.local',
      name: 'Owner',
    });
    await next();
  });
  app.route('/api/agent-employees', agentEmployeeRoutes);
  app.route('/api/agent-channel/v1', agentChannelRoutes);
  return app;
}

describe('private Channel test reply destination', () => {
  test('POST /channel-test/start provisions a private operator-agent reply space and /reply succeeds', async () => {
    resetMocks();
    // 1) requireOwnerOrAdmin -> org_members lookup
    // 2) employee lookup
    selectQueue.push(
      [{ role: 'owner' }],
      [{
        id: EMPLOYEE_ID,
        org_id: ORG_ID,
        user_id: AGENT_USER_ID,
        name: 'Studio',
        slug: EMPLOYEE_SLUG,
      }],
    );

    const app = createApp();
    const startRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(startRes.status, 201);
    const startBody = await startRes.json() as Record<string, any>;

    // Must provision a private agent_conversation space inside the management transaction.
    assert.equal(ensuredSpaces.length, 1, 'channel-test/start must ensure a private reply space');
    const ensured = ensuredSpaces[0]!;
    assert.equal(ensured.orgId, ORG_ID);
    assert.equal(ensured.userId, OPERATOR_USER_ID);
    assert.equal(ensured.agentUserId, AGENT_USER_ID);
    assert.equal(ensured.hasExecutor, true, 'space creation must participate in manageAgent tx');
    assert.ok(ensured.conversationId.length > 0);

    // Emitted event must target that scoped private space and mark top-level DM.
    assert.equal(publishedEvents.length, 1);
    assert.equal(startBody.space_id, ensured.conversationId);
    assert.equal(startBody.conversation_id, ensured.conversationId);
    assert.equal(startBody.event?.space_id, ensured.conversationId);
    assert.equal(startBody.event?.source_id, ensured.conversationId);
    assert.equal(startBody.event?.payload?.is_dm, true);
    assert.equal(startBody.event?.payload?.parent_id, null);

    // Now the runtime replies via POST /api/agent-channel/v1/reply.
    // Select sequence inside /reply:
    // 1) replier (employeeNotPostingOnlyCondition)
    // 2) getEventForPrincipal (entry)
    // 3) existingAttempt lookup
    // 4) getEventForPrincipal (pre-execution authority recheck)
    selectQueue.push(
      [{ id: EMPLOYEE_ID }],
      [storedEvent],
      [],
      [storedEvent],
    );

    const replyRes = await app.request('/api/agent-channel/v1/reply', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-channel-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        event_id: startBody.event.id,
        claim_token: 'claim-1',
        content: `Channel check ok: ${startBody.nonce}`,
      }),
    });

    const replyBody = await replyRes.json() as Record<string, any>;
    assert.equal(replyRes.status, 200, `expected 200 from /reply, got ${replyRes.status}: ${JSON.stringify(replyBody)}`);
    assert.equal(replyBody.ok, true, `unexpected /reply body: ${JSON.stringify(replyBody)}`);
    assert.ok(capturedReplySendArgs, 'reply should dispatch message into the private space');
    assert.equal(capturedReplySendArgs!.spaceId, ensured.conversationId);
    assert.equal(capturedReplySendArgs!.parentId, null, 'private channel test reply must post top-level in the private conversation');
  });

  test('POST /reply still rejects an event that genuinely has no reply target with 409 NO_REPLY_TARGET', async () => {
    resetMocks();
    const targetlessEvent = {
      id: 'evt-no-target',
      org_id: ORG_ID,
      agent_employee_id: EMPLOYEE_ID,
      kind: 'certification.challenge',
      source_kind: 'certification',
      source_id: EMPLOYEE_ID,
      space_id: null,
      thread_id: null,
      actor_user_id: OPERATOR_USER_ID,
      payload: { nonce: 'abc' },
      idempotency_key: 'channel-certification:abc',
      status: 'acknowledged',
      acked_at: new Date(),
      created_at: new Date(),
    };
    selectQueue.push(
      [{ id: EMPLOYEE_ID }],
      [targetlessEvent],
    );

    const app = createApp();
    const res = await app.request('/api/agent-channel/v1/reply', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-channel-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        event_id: targetlessEvent.id,
        content: 'hello',
      }),
    });
    assert.equal(res.status, 409);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.code, 'NO_REPLY_TARGET');
  });

  function enqueueStartAuthAndEmployee() {
    selectQueue.push(
      [{ role: 'owner' }],
      [{
        id: EMPLOYEE_ID,
        org_id: ORG_ID,
        user_id: AGENT_USER_ID,
        name: 'Studio',
        slug: EMPLOYEE_SLUG,
      }],
    );
  }

  test('calling POST /channel-test/start 3 times consecutively deduplicates challenge and reuses 1 private space', async () => {
    resetMocks();
    const app = createApp();

    enqueueStartAuthAndEmployee();
    const firstRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(firstRes.status, 201);
    const firstBody = await firstRes.json() as Record<string, any>;
    assert.equal(firstBody.ok, true);
    assert.equal(firstBody.created, true);
    assert.equal(firstBody.reused, false);
    assert.equal(firstBody.event_id, firstBody.event?.id);
    assert.equal(ensuredSpaces.length, 1);
    assert.equal(publishedEvents.length, 1);

    enqueueStartAuthAndEmployee();
    const secondRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(secondRes.status, 200);
    const secondBody = await secondRes.json() as Record<string, any>;
    assert.equal(secondBody.ok, true);
    assert.equal(secondBody.created, false);
    assert.equal(secondBody.reused, true);
    assert.equal(secondBody.event_id, firstBody.event_id);
    assert.equal(secondBody.event?.id, firstBody.event?.id);
    assert.equal(secondBody.space_id, firstBody.space_id);
    assert.equal(secondBody.conversation_id, firstBody.conversation_id);
    assert.equal(secondBody.nonce, firstBody.nonce);
    assert.equal(ensuredSpaces.length, 1, 'second call must not create another private space');
    assert.equal(publishedEvents.length, 1, 'second call must not create another challenge event');

    enqueueStartAuthAndEmployee();
    const thirdRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(thirdRes.status, 200);
    const thirdBody = await thirdRes.json() as Record<string, any>;
    assert.equal(thirdBody.ok, true);
    assert.equal(thirdBody.created, false);
    assert.equal(thirdBody.reused, true);
    assert.equal(thirdBody.event_id, firstBody.event_id);
    assert.equal(thirdBody.event?.id, firstBody.event?.id);
    assert.equal(thirdBody.space_id, firstBody.space_id);
    assert.equal(thirdBody.conversation_id, firstBody.conversation_id);
    assert.equal(thirdBody.nonce, firstBody.nonce);
    assert.equal(ensuredSpaces.length, 1, 'third call must not create another private space');
    assert.equal(publishedEvents.length, 1, 'third call must not create another challenge event');
  });

  test('calling POST /channel-test/start with { force: true } creates a fresh challenge while reusing the private space', async () => {
    resetMocks();
    const app = createApp();

    enqueueStartAuthAndEmployee();
    const firstRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(firstRes.status, 201);
    const firstBody = await firstRes.json() as Record<string, any>;
    assert.equal(firstBody.reused, false);
    assert.equal(ensuredSpaces.length, 1);
    assert.equal(publishedEvents.length, 1);

    enqueueStartAuthAndEmployee();
    const forcedRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(forcedRes.status, 201);
    const forcedBody = await forcedRes.json() as Record<string, any>;
    assert.equal(forcedBody.ok, true);
    assert.equal(forcedBody.created, true);
    assert.equal(forcedBody.reused, false);
    assert.notEqual(forcedBody.event_id, firstBody.event_id);
    assert.notEqual(forcedBody.event?.id, firstBody.event?.id);
    assert.notEqual(forcedBody.nonce, firstBody.nonce);
    assert.equal(forcedBody.space_id, firstBody.space_id, 'forced start must reuse the existing private space');
    assert.equal(forcedBody.conversation_id, firstBody.conversation_id);
    assert.equal(ensuredSpaces.length, 1, 'forced start must not create a second private space');
    assert.equal(publishedEvents.length, 2, 'forced start must create a fresh challenge event');
  });

  test('creates a fresh challenge while reusing the private space after prior challenge expires or completes', async () => {
    resetMocks();
    const app = createApp();

    enqueueStartAuthAndEmployee();
    const firstRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(firstRes.status, 201);
    const firstBody = await firstRes.json() as Record<string, any>;
    assert.equal(firstBody.reused, false);
    assert.equal(ensuredSpaces.length, 1);
    assert.equal(publishedEvents.length, 1);

    // Expire the first challenge.
    storedEvents[0]!.payload = {
      ...(storedEvents[0]!.payload as Record<string, unknown>),
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    };

    enqueueStartAuthAndEmployee();
    const afterExpiryRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(afterExpiryRes.status, 201);
    const afterExpiryBody = await afterExpiryRes.json() as Record<string, any>;
    assert.equal(afterExpiryBody.ok, true);
    assert.equal(afterExpiryBody.created, true);
    assert.equal(afterExpiryBody.reused, false);
    assert.notEqual(afterExpiryBody.event_id, firstBody.event_id);
    assert.notEqual(afterExpiryBody.nonce, firstBody.nonce);
    assert.equal(afterExpiryBody.space_id, firstBody.space_id, 'post-expiry start must reuse the existing private space');
    assert.equal(ensuredSpaces.length, 1, 'post-expiry start must not create another private space');
    assert.equal(publishedEvents.length, 2);

    // Mark the second challenge completed.
    storedEvents[1]!.status = 'completed';
    storedEvents[1]!.completed_at = new Date();

    enqueueStartAuthAndEmployee();
    const afterCompletedRes = await app.request(`/api/agent-employees/${EMPLOYEE_ID}/channel-test/start`, {
      method: 'POST',
    });
    assert.equal(afterCompletedRes.status, 201);
    const afterCompletedBody = await afterCompletedRes.json() as Record<string, any>;
    assert.equal(afterCompletedBody.ok, true);
    assert.equal(afterCompletedBody.created, true);
    assert.equal(afterCompletedBody.reused, false);
    assert.notEqual(afterCompletedBody.event_id, afterExpiryBody.event_id);
    assert.notEqual(afterCompletedBody.nonce, afterExpiryBody.nonce);
    assert.equal(afterCompletedBody.space_id, firstBody.space_id, 'post-completion start must reuse the existing private space');
    assert.equal(ensuredSpaces.length, 1, 'post-completion start must not create another private space');
    assert.equal(publishedEvents.length, 3);
  });
});
