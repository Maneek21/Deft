import { describe, test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
  agentEmployees,
  messages,
  orgMembers,
  orgs,
  spaceMembers,
  spaces,
  users,
} from '@deft/db/schema';
import { encrypt } from '../src/lib/encryption.js';
import { env } from '../src/lib/env.js';
import { HOSTED_AI_ADDRESS_REFUSED } from '../src/lib/ai-provider-address.js';
import type { ModelRoute } from '@deft/shared';

const ORG_ID = 'org-phase-a';
const USER_ID = 'user-alice';
const SPACE_ID = 'space-general';
const DEFTY_ID = 'user-defty';
const TRIGGER_MSG_ID = 'msg-trigger-1';

type MockDbState = {
  aiConfig: Record<string, unknown>;
  orgName: string;
  memberRole: 'owner' | 'admin' | 'member';
  spaceType: 'public' | 'private' | 'dm' | 'group_dm' | 'agent_conversation';
  spaceName: string;
  triggerContent: string;
  employees: Array<{ userId: string; name: string; slug: string; heartbeatOverrides?: unknown }>;
  humanNames: Array<{ name: string }>;
  insertedMessages: Array<Record<string, unknown>>;
  enqueuedJobs: Array<{ queue: string; name: string; data: unknown; opts: unknown }>;
  persistedReplies: Array<Record<string, unknown>>;
  agentLlmCalls: number;
  threadFollowLatestDefty: { createdAt: Date; metadata: Record<string, unknown> } | null;
};

const state: MockDbState = {
  aiConfig: {},
  orgName: 'Acme Corp',
  memberRole: 'owner',
  spaceType: 'public',
  spaceName: 'general',
  triggerContent: `<@${DEFTY_ID}|Defty> summarize the sprint`,
  employees: [],
  humanNames: [{ name: 'Alice' }],
  insertedMessages: [],
  enqueuedJobs: [],
  persistedReplies: [],
  agentLlmCalls: 0,
  threadFollowLatestDefty: null,
};

function resetState() {
  state.aiConfig = {};
  state.orgName = 'Acme Corp';
  state.memberRole = 'owner';
  state.spaceType = 'public';
  state.spaceName = 'general';
  state.triggerContent = `<@${DEFTY_ID}|Defty> summarize the sprint`;
  state.employees = [];
  state.humanNames = [{ name: 'Alice' }];
  state.insertedMessages = [];
  state.enqueuedJobs = [];
  state.persistedReplies = [];
  state.agentLlmCalls = 0;
  state.threadFollowLatestDefty = null;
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
  select: (fields?: Record<string, unknown>) => ({
    from: (table: unknown) => {
      if (table === orgs) {
        return makeQueryResult([{ ai_config: state.aiConfig, name: state.orgName }]);
      }
      if (table === orgMembers) {
        if (fields && 'name' in fields) {
          return makeQueryResult(state.humanNames);
        }
        return makeQueryResult([{ role: state.memberRole }]);
      }
      if (table === agentEmployees) {
        return makeQueryResult(state.employees);
      }
      if (table === users) {
        if (fields && 'name' in fields) {
          return makeQueryResult([{ name: 'Alice' }]);
        }
        return makeQueryResult([{ id: DEFTY_ID }]);
      }
      if (table === spaces) {
        return makeQueryResult([{ type: state.spaceType, name: state.spaceName }]);
      }
      if (table === spaceMembers) {
        if (state.spaceType === 'dm' || state.spaceType === 'agent_conversation') {
          return makeQueryResult([{ user_id: DEFTY_ID }]);
        }
        return makeQueryResult([]);
      }
      if (table === messages) {
        if (fields && 'created_at' in fields) {
          return makeQueryResult([{ created_at: new Date('2026-04-20T00:00:00Z'), content: state.triggerContent }]);
        }
        if (state.threadFollowLatestDefty) {
          if (fields && 'kind' in fields && 'isAgent' in fields && 'spaceType' in fields) {
            return makeQueryResult([{
              createdAt: new Date(state.threadFollowLatestDefty.createdAt.getTime() + 60_000),
              kind: 'human',
              isAgent: false,
              spaceType: state.spaceType,
            }]);
          }
          if (fields && 'userId' in fields && 'createdAt' in fields) {
            return makeQueryResult([{
              id: 'msg-defty-reply',
              userId: DEFTY_ID,
              content: 'Here are two suggestions.',
              kind: 'agent',
              isAgent: true,
              createdAt: state.threadFollowLatestDefty.createdAt,
              metadata: state.threadFollowLatestDefty.metadata,
            }]);
          }
          if (fields && 'metadata' in fields) {
            return makeQueryResult([{ metadata: state.threadFollowLatestDefty.metadata }]);
          }
          if (fields && 'id' in fields) {
            return makeQueryResult([{ id: 'msg-parent-1' }]);
          }
        }
        return makeQueryResult([]);
      }
      return makeQueryResult([]);
    },
  }),
  selectDistinct: () => ({
    from: () => makeQueryResult([]),
  }),
  update: (table: unknown) => ({
    set: (values: Record<string, unknown>) => ({
      where: () => {
        if (table === orgs && 'ai_config' in values) {
          state.aiConfig = values.ai_config as Record<string, unknown>;
        }
        return Promise.resolve([]);
      },
    }),
  }),
  insert: (table: unknown) => ({
    values: (values: Record<string, unknown>) => ({
      returning: () => {
        const row = { id: `inserted-${state.insertedMessages.length + 1}`, ...values };
        if (table === messages) state.insertedMessages.push(row);
        return Promise.resolve([row]);
      },
    }),
  }),
  execute: async () => ({ rows: [], rowCount: 0 }),
  transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(mockDb),
};

// Mock DB and side-effect modules BEFORE importing the modules under test.
// Zero real Postgres connection is ever opened.
mock.module(new URL('../src/lib/db.ts', import.meta.url).href, {
  namedExports: {
    db: mockDb,
    closeDb: async () => undefined,
    createQueueWakeListenerConnector: () => async () => { throw new Error('mock'); },
    connectQueueWakeListener: async () => { throw new Error('mock'); },
    adaptQueueWakeListener: () => ({}),
    ordinaryPoolUsage: () => ({ max: 4, total: 0, idle: 0, waiting: 0 }),
    withDbAdvisoryLock: async <T>(_key: string, run: () => Promise<T>) => run(),
    ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS: 3_000,
    withDbAdvisoryLease: async <T>(_key: string, _opts: unknown, run: (lease: { lost: boolean }) => Promise<T>) => ({
      acquired: true,
      value: await run({ lost: false }),
    }),
    writeUnderDbAdvisoryLease: async <T>(_lease: unknown, write: (tx: unknown) => Promise<T>) => ({
      held: true,
      value: await write(mockDb),
    }),
  },
});

mock.module(new URL('../src/lib/queues.ts', import.meta.url).href, {
  namedExports: {
    QUEUE_NAMES: { AGENT_JOBS: 'agent-jobs', SCHEDULED_JOBS: 'scheduled-jobs' },
    EXPIRED_QUESTION: 'expired',
    JobTimeoutError: class JobTimeoutError extends Error {},
    RetryLaterJobError: class RetryLaterJobError extends Error {
      constructor(message: string, readonly delayMs: number) {
        super(message);
      }
    },
    jobPriorityRank: () => 0,
    enqueue: async (queue: string, name: string, data: unknown, opts?: unknown) => {
      state.enqueuedJobs.push({ queue, name, data, opts });
    },
    enqueueMany: async (queue: string, name: string, jobs: Array<{ data: unknown; delay?: unknown; orgId?: unknown; dedupeKey?: unknown }>, opts?: Record<string, unknown>) => {
      for (const job of jobs) {
        state.enqueuedJobs.push({ queue, name, data: job.data, opts: { ...opts, delay: job.delay, orgId: job.orgId, dedupeKey: job.dedupeKey } });
      }
    },
    enqueueOrRearmFailed: async (queue: string, name: string, data: unknown, opts?: unknown) => {
      state.enqueuedJobs.push({ queue, name, data, opts });
    },
    dequeueJob: async () => null,
    renewJobLease: async () => true,
    completeJob: async () => undefined,
    failJob: async () => undefined,
    deferJob: async () => undefined,
    ensureCronJob: async () => undefined,
    cleanupStaleJobs: async () => 0,
    pruneFinishedJobs: async () => 0,
  },
});

mock.module(new URL('../src/lib/ensure-defty-membership.ts', import.meta.url).href, {
  namedExports: {
    DEFTY_EMAIL: 'deft-agent@system.local',
    DEFTY_NAME: 'Defty',
    DEFTY_SYSTEM_EMPLOYEE_SLUG: 'defty',
    DEFTY_SYSTEM_RUNTIME_KIND: 'defty_system',
    ensureDeftyMembership: async () => DEFTY_ID,
    ensureDeftyEmployee: async () => ({ id: 'emp-defty', user_id: DEFTY_ID }),
    ensureDeftyEmployeeRow: async () => true,
    backfillDeftyEmployeeRows: async () => 0,
    ensureDeftyDm: async () => 'space-dm-defty',
  },
});

mock.module(new URL('../src/lib/app-private-defty-message-guard.ts', import.meta.url).href, {
  namedExports: {
    isPrivateDeftySpace: async () => false,
    hasReservedPrivateDeftyMetadata: () => false,
  },
});

mock.module(new URL('../src/socket.ts', import.meta.url).href, {
  namedExports: {
    getIO: () => null,
    emitTaskAgentProgress: () => undefined,
    emitOrgTaskEvent: () => undefined,
    emitToUser: () => undefined,
    emitToVisiblePeople: () => undefined,
    emitSpaceAccessLost: () => undefined,
    emitSpaceMemberAdded: () => undefined,
    getOnlineUserIds: () => [],
    getUserStatus: () => 'offline',
    captureRealtimeAccessGeneration: () => 0,
    isRealtimeAccessGenerationCurrent: () => true,
    bumpRealtimeAccessGeneration: () => 1,
    revokeRealtimeAccess: async () => undefined,
    evictActiveHuddleParticipants: async () => 0,
    getHuddleSpaceAccess: async () => null,
    getAccessibleHuddleSpaceIds: async () => new Set(),
    getAuthorizedHuddleRecipientIds: async () => new Set(),
    setupSocket: () => null,
  },
});

mock.module(new URL('../src/lib/agent-llm.ts', import.meta.url).href, {
  namedExports: {
    ANSWER_CUT_OFF: '',
    isOpenAIReasoningModel: () => false,
    createAgentMessage: async () => {
      state.agentLlmCalls += 1;
      return {
        content: [{ type: 'text', text: 'ok' }],
        model: 'mock-model',
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  },
});

mock.module(new URL('../src/lib/defty-reply-guard.ts', import.meta.url).href, {
  namedExports: {
    findExistingDeftyReply: async () => null,
    claimDeftyReplySlot: async () => null,
    assertDeliveryOwnedBeforeCommit: async () => undefined,
    throwIfDeliveryLost: () => undefined,
    isDatabaseWaitTimeout: () => false,
    isDatabaseError: () => false,
    DeftyDeliveryLostError: class DeftyDeliveryLostError extends Error {},
  },
});

mock.module(new URL('../src/lib/defty-audience.ts', import.meta.url).href, {
  namedExports: {
    conversationReadersQuery: () => undefined,
    deftyConversationAudience: async () => null,
    audienceIsWider: () => false,
    sharedAudience: () => null,
    onlyMembersRead: () => true,
    answersAsDefty: async () => true,
    withLeftOutLine: (text: string) => text,
    LEFT_OUT_LINE: '',
    DOCUMENT_HELD_READS: new Set(),
    projectVisibleToAudience: async () => true,
    projectVisibleToAudienceSql: () => undefined,
    projectUpdatesVisibleToAudienceSql: () => undefined,
    peopleVisibleToAudience: async () => new Set(),
    teamVisibleToAudienceSql: () => undefined,
    personVisibleToAudienceSql: () => undefined,
    fullWorkspaceViewForAudienceSql: () => undefined,
    taskAudience: async () => null,
    documentCommentAudience: async () => null,
    NOT_ONE_ROOM: '*',
    roomReadableByAudience: async () => true,
    roomReadableByAudienceSql: () => undefined,
    roomReadableBySql: () => undefined,
    documentVisibleToAudienceSql: () => undefined,
    documentsVisibleToAudience: async () => new Set(),
    orgAgentMemoryVisibleToAudienceSql: () => undefined,
    wikiPageVisibleToAudienceSql: () => undefined,
    taskVisibleToAudienceSql: () => undefined,
    tasksVisibleToAudience: async () => new Set(),
    wikiPagesVisibleToAudience: async () => new Set(),
    AUDIENCE_HELD_READS: new Set(),
    SHARED_CONVERSATION_EDIT_REFUSAL: '',
    SHARED_CONVERSATION_REFUSAL: '',
    SHARED_CONVERSATION_READ_UNAVAILABLE: '',
    SHARED_CONVERSATION_TOOLS: new Set(),
    sharedConversationToolUnavailable: () => '',
    PROJECT_LOOKUPS: new Set(),
    projectsNamedIn: async () => [],
    sharedProjectRefusal: () => '',
  },
});

mock.module(new URL('../src/lib/defty-pending-action.ts', import.meta.url).href, {
  namedExports: {
    parsePendingDeftyDraft: () => null,
    loadPendingDeftyDraft: async () => null,
    pendingDeftyDraftContext: () => '',
    projectPendingDeftyMetadataForOutbound: <T>(m: T) => m,
  },
});

mock.module(new URL('../src/lib/agent-message-attachments.ts', import.meta.url).href, {
  namedExports: {
    fileRecordToUntrustedAgentSection: async () => null,
    getMessageTextAttachments: async () => [],
    getMessageAttachmentContext: async () => [],
  },
});

mock.module(new URL('../src/lib/agent-message-run-details.ts', import.meta.url).href, {
  namedExports: {
    pendingActionMarkers: <T>(v: T) => v,
    hasAgentRunDetails: () => false,
    agentRunDetailAudience: async () => new Set(),
    openableDocumentTitlesQuery: () => undefined,
    emitCurrentMessageToSpaceViewers: async () => undefined,
    emitMessageToSpaceViewers: async () => undefined,
    projectAgentMessageMetadata: <T>(m: T) => m,
    projectMessagesForViewer: async <T>(_v: unknown, rows: T[]) => rows,
  },
});

mock.module(new URL('../src/lib/agent-action-proposals.ts', import.meta.url).href, {
  namedExports: {
    compileDeftyActionDraft: async () => null,
    getActionCompilerTools: () => [],
    getActionCompilerToolsForPrompt: () => [],
    validateCompiledIntentAlignment: () => ({ ok: true }),
    resolveCompiledIntentOutcome: () => null,
    formatDeftyTaskCandidates: () => '',
    normalizeCompiledToolCalls: (v: unknown) => v,
    reconcilePersistedProposalContent: (c: string) => c,
    pendingEditLinkCondition: () => undefined,
    ensureModuleWriteIdempotencyKeys: (actions: unknown[]) => actions,
    formatDeftyApprovalReply: () => null,
    hasUnrequestedWikiPlaceholder: () => false,
    persistAgentReplyWithActions: async (params: Record<string, unknown>) => {
      state.persistedReplies.push(params);
      return {
        replayed: false,
        message: {
          id: 'msg-reply-persisted',
          org_id: params.orgId,
          space_id: params.spaceId,
          user_id: params.agentUserId,
          content: params.content,
          parent_id: params.parentId,
          metadata: params.metadata,
        },
      };
    },
    reconcileProposalTextBlocks: (v: unknown) => v,
    sanitizeAgentReplyActionMetadata: (m: unknown) => m,
    validateRegisteredProposalAction: () => ({ ok: true }),
  },
});

const {
  getOrgAIConfig,
  getOrgAIConfigMasked,
  resolveReasonProvider,
} = await import('../src/lib/org-ai-config.js');
const { orgRoutes } = await import('../src/routes/org.js');
const {
  normalizeChatMentions,
  planDeftyWake,
  enqueueDeftyWake,
  finishDeftyWake,
} = await import('../src/lib/defty-wake.js');
const {
  handleAgentReply,
  deftyReplyForProviderError,
} = await import('../src/workers/handlers/agent-reply.js');

function withEnvKeys(
  values: Partial<Record<'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY' | 'OPENROUTER_API_KEY' | 'OLLAMA_URL', string>>,
  hosted: boolean,
  run: () => Promise<void> | void,
) {
  const prev = {
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: env.OPENAI_API_KEY,
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
    OLLAMA_URL: env.OLLAMA_URL,
    PROCESS_OLLAMA_URL: process.env.OLLAMA_URL,
    DEFT_HOSTED: process.env.DEFT_HOSTED,
  };
  env.ANTHROPIC_API_KEY = values.ANTHROPIC_API_KEY ?? '';
  env.OPENAI_API_KEY = values.OPENAI_API_KEY ?? '';
  env.OPENROUTER_API_KEY = values.OPENROUTER_API_KEY ?? '';
  env.OLLAMA_URL = values.OLLAMA_URL ?? '';
  if (values.OLLAMA_URL) process.env.OLLAMA_URL = values.OLLAMA_URL;
  else delete process.env.OLLAMA_URL;
  if (hosted) process.env.DEFT_HOSTED = 'true';
  else delete process.env.DEFT_HOSTED;

  const restore = () => {
    env.ANTHROPIC_API_KEY = prev.ANTHROPIC_API_KEY;
    env.OPENAI_API_KEY = prev.OPENAI_API_KEY;
    env.OPENROUTER_API_KEY = prev.OPENROUTER_API_KEY;
    env.OLLAMA_URL = prev.OLLAMA_URL;
    if (prev.PROCESS_OLLAMA_URL === undefined) delete process.env.OLLAMA_URL;
    else process.env.OLLAMA_URL = prev.PROCESS_OLLAMA_URL;
    if (prev.DEFT_HOSTED === undefined) delete process.env.DEFT_HOSTED;
    else process.env.DEFT_HOSTED = prev.DEFT_HOSTED;
  };

  try {
    const out = run();
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function buildOrgApp(role: 'owner' | 'admin' | 'member' = 'owner') {
  state.memberRole = role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: USER_ID, org_id: ORG_ID, role } as never);
    await next();
  });
  app.route('/api/org', orgRoutes);
  return app;
}

describe('Defty Handle-Routes Removal & Mention Routing Invariants', () => {
  beforeEach(() => {
    resetState();
  });

  describe('1. Legacy orgs.ai_config.handle_routes JSONB is safely ignored without throwing', () => {
    test('getOrgAIConfig, getOrgAIConfigMasked, and /api/org/ai-config ignore legacy handle_routes without exposing or mutating it', async () => {
      await withEnvKeys({}, false, async () => {
        state.aiConfig = {
          api_keys: { anthropic: encrypt('org-anthropic-key') },
          ai_models: { reason: { provider: 'anthropic', model: 'claude-sonnet-4-5' } },
          // Legacy persisted JSONB data from before handle_routes removal:
          handle_routes: {
            claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
            chatgpt: { provider: 'openai', model: 'gpt-5' },
          },
        };

        const runtime = await getOrgAIConfig(ORG_ID);
        assert.equal(runtime.api_keys?.anthropic, 'org-anthropic-key');
        assert.deepEqual(runtime.ai_models?.reason, { provider: 'anthropic', model: 'claude-sonnet-4-5' });
        assert.equal('handle_routes' in runtime, false);

        const masked = await getOrgAIConfigMasked(ORG_ID);
        assert.equal(masked.api_keys.anthropic.configured, true);
        assert.equal('handle_routes' in masked, false);

        const app = buildOrgApp('owner');
        const getRes = await app.request('/api/org/ai-config');
        assert.equal(getRes.status, 200);
        const getBody = (await getRes.json()) as Record<string, unknown>;
        assert.equal('handle_routes' in getBody, false);

        // Sending a legacy handle_routes field in PUT is safely ignored while ai_models updates succeed.
        const putRes = await app.request('/api/org/ai-config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ai_models: { reason: { provider: 'openai', model: 'gpt-5' } },
            handle_routes: { claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' } },
          }),
        });
        assert.equal(putRes.status, 200);
        const putBody = (await putRes.json()) as Record<string, unknown>;
        assert.equal('handle_routes' in putBody, false);
        assert.deepEqual(
          (putBody.ai_models as Record<string, unknown>).reason,
          { provider: 'openai', model: 'gpt-5' },
        );
      });
    });

    test('PUT /api/org/ai-config still enforces hosted address policy on ai_models and ollama_url', async () => {
      await withEnvKeys({}, true, async () => {
        const app = buildOrgApp('owner');
        const customRes = await app.request('/api/org/ai-config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ai_models: {
              reason: { provider: 'openai', model: 'gpt-5', baseUrl: 'http://169.254.169.254/v1' },
            },
          }),
        });
        assert.equal(customRes.status, 400);
        const customBody = (await customRes.json()) as { code: string; error: string };
        assert.equal(customBody.code, HOSTED_AI_ADDRESS_REFUSED);
        assert.match(customBody.error, /hosted Deft/i);

        const ollamaRes = await app.request('/api/org/ai-config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ai_models: {
              reason: { provider: 'ollama', model: 'llama3.1' },
            },
          }),
        });
        assert.equal(ollamaRes.status, 400);
        const ollamaBody = (await ollamaRes.json()) as { code: string };
        assert.equal(ollamaBody.code, HOSTED_AI_ADDRESS_REFUSED);
        assert.deepEqual(state.aiConfig, {});
      });
    });
  });

  describe('2. @claude and @chatgpt NEVER route to Defty via handle_routes', () => {
    test('@claude and @chatgpt stay plain text and never wake Defty even when legacy handle_routes exists in orgs.ai_config', async () => {
      await withEnvKeys({}, false, async () => {
        const claudeRoute: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
        const gptRoute: ModelRoute = { provider: 'openai', model: 'gpt-5' };
        state.aiConfig = {
          api_keys: {
            anthropic: encrypt('org-anthropic-key'),
            openai: encrypt('org-openai-key'),
          },
          handle_routes: {
            claude: claudeRoute,
            chatgpt: gptRoute,
            'agent-sales': { provider: 'openai', model: 'gpt-5-mini' },
          },
        };

        assert.equal(
          await normalizeChatMentions(ORG_ID, 'Hey @claude summarize this thread', USER_ID),
          'Hey @claude summarize this thread',
        );
        assert.equal(
          await normalizeChatMentions(ORG_ID, '@chatgpt draft a summary', USER_ID),
          '@chatgpt draft a summary',
        );
        assert.equal(
          await normalizeChatMentions(ORG_ID, '@agent-sales check the pipeline', USER_ID),
          '@agent-sales check the pipeline',
        );

        const claudePlan = await planDeftyWake({
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: 'Hey @claude summarize this thread',
          mentionedUserIds: [],
        });
        assert.equal(claudePlan.explicit, false);
        const claudeOutcome = await enqueueDeftyWake(mockDb as never, claudePlan, {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: 'Hey @claude summarize this thread',
          mentionedUserIds: [],
          messageId: TRIGGER_MSG_ID,
        });
        assert.equal(claudeOutcome.woke, false);
        assert.equal(state.enqueuedJobs.length, 0);
      });
    });

    test('explicit @defty / @deft / @agent still wake Defty using workspace provider without routed_handle metadata', async () => {
      await withEnvKeys({}, false, async () => {
        state.aiConfig = {
          api_keys: { anthropic: encrypt('org-anthropic-key') },
          ai_models: { reason: { provider: 'anthropic', model: 'claude-sonnet-4-5' } },
        };

        const normalized = await normalizeChatMentions(ORG_ID, 'Hey @defty summarize this thread', USER_ID);
        assert.equal(normalized, `Hey <@${DEFTY_ID}|Defty> summarize this thread`);

        const wakeInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: normalized,
          mentionedUserIds: [DEFTY_ID],
        };
        const plan = await planDeftyWake(wakeInput);
        assert.equal(plan.explicit, true);
        assert.equal(plan.providerReady, true);
        assert.equal(plan.providerReason?.provider, 'anthropic');

        const outcome = await enqueueDeftyWake(mockDb as never, plan, { ...wakeInput, messageId: TRIGGER_MSG_ID });
        assert.equal(outcome.woke, true);
        assert.equal(outcome.providerReady, true);
        assert.equal(state.enqueuedJobs.length, 1);

        const jobData = state.enqueuedJobs[0]!.data as Record<string, unknown>;
        assert.equal('routedHandle' in jobData, false);
        assert.equal('modelRouteOverride' in jobData, false);
      });
    });

    test('handleAgentReply runs Defty cleanly without routedHandle / routed_handle / routed_model metadata', async () => {
      state.spaceType = 'dm';
      state.triggerContent = `<@${DEFTY_ID}|Defty> what is on my plate?`;

      let capturedRunParams: Record<string, unknown> | null = null;
      await handleAgentReply(
        {
          id: 'job-1',
          name: 'agent-reply',
          data: {
            orgId: ORG_ID,
            spaceId: SPACE_ID,
            messageId: TRIGGER_MSG_ID,
            userId: USER_ID,
            orgName: 'Acme Corp',
            content: state.triggerContent,
          },
        } as never,
        {
          io: null,
          runQuery: (async (params: Record<string, unknown>) => {
            capturedRunParams = params;
            return {
              text: 'Here is your summary.',
              citations: [],
              pendingActions: [],
              executedActions: [],
              model: 'claude-sonnet-4-5',
              tokensIn: 120,
              tokensOut: 45,
              assistantBlocks: [{ type: 'text', text: 'Here is your summary.' }],
              metrics: { total_ms: 50, retrieval_ms: 5, reasoning_ms: 45, iterations: 1 },
            };
          }) as never,
        },
      );

      assert.ok(capturedRunParams, 'expected runQuery to be invoked');
      assert.equal('routedHandle' in (capturedRunParams as Record<string, unknown>), false);
      assert.equal('modelRouteOverride' in (capturedRunParams as Record<string, unknown>), false);

      assert.equal(state.persistedReplies.length, 1);
      const metadata = state.persistedReplies[0]!.metadata as Record<string, unknown>;
      assert.equal('routed_handle' in metadata, false);
      assert.equal('routed_model' in metadata, false);
      assert.equal(metadata.model, 'claude-sonnet-4-5');
    });
  });

  describe('3. Active connected agent_employees own @claude / @chatgpt cleanly with human-collision protection', () => {
    test('connected agent employee with slug "claude" resolves to that employee, never Defty', async () => {
      state.employees = [
        { userId: 'user-agent-claude', name: 'Claude Code', slug: 'claude' },
      ];
      state.humanNames = [{ name: 'Alice' }];

      const normalized = await normalizeChatMentions(ORG_ID, 'Hey @claude check PR 42', USER_ID);
      assert.equal(normalized, 'Hey <@user-agent-claude|Claude Code> check PR 42');
    });

    test('human named Claude blocks automatic @claude rewriting (collision protection)', async () => {
      state.employees = [
        { userId: 'user-agent-claude', name: 'Claude Code', slug: 'claude' },
      ];
      state.humanNames = [{ name: 'Claude' }];

      const normalized = await normalizeChatMentions(ORG_ID, 'Hey @claude check PR 42', USER_ID);
      assert.equal(normalized, 'Hey @claude check PR 42');
    });
  });

  describe('4. Implicit Defty thread follow-up & non-Defty handle suppression', () => {
    test('untagged follow-up in a Defty thread uses workspace provider and ignores legacy routed_handle metadata', async () => {
      await withEnvKeys({}, false, async () => {
        const openaiDefault: ModelRoute = { provider: 'openai', model: 'gpt-5' };
        state.aiConfig = {
          api_keys: { openai: encrypt('org-openai-key') },
          ai_models: { reason: openaiDefault },
        };
        state.spaceType = 'public';
        state.threadFollowLatestDefty = {
          createdAt: new Date(Date.now() - 60_000),
          metadata: {
            is_agent_reply: true,
            // Legacy metadata on an older reply must not pin or break thread follow-up.
            routed_handle: 'claude',
            routed_model: 'Defty · claude-sonnet-4-5',
          },
        };

        const followInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          parentId: 'msg-parent-1',
          content: 'Can you expand bullet 2?',
          mentionedUserIds: [],
        };
        const plan = await planDeftyWake(followInput);
        assert.equal(plan.explicit, false);
        assert.equal(plan.followSpaceType, 'public');
        assert.equal(plan.providerReady, true);
        assert.equal(plan.providerReason?.provider, 'openai');

        const outcome = await enqueueDeftyWake(mockDb as never, plan, { ...followInput, messageId: 'msg-follow-1' });
        assert.equal(outcome.woke, true);
        assert.equal(outcome.providerReady, true);
        assert.equal(state.enqueuedJobs.length, 1);

        const jobData = state.enqueuedJobs[0]!.data as Record<string, unknown>;
        assert.equal(jobData.followed, true);
        assert.equal('routedHandle' in jobData, false);
        assert.equal('modelRouteOverride' in jobData, false);
      });
    });

    test('reply addressing @claude (including sentence-final punctuation) suppresses implicit Defty thread follow-up', async () => {
      await withEnvKeys({}, false, async () => {
        state.aiConfig = {
          api_keys: { openai: encrypt('org-openai-key') },
        };
        state.spaceType = 'public';
        state.threadFollowLatestDefty = {
          createdAt: new Date(Date.now() - 60_000),
          metadata: { is_agent_reply: true },
        };

        for (const content of ['@claude can you review this?', 'Please check this @claude.']) {
          const plan = await planDeftyWake({
            orgId: ORG_ID,
            userId: USER_ID,
            spaceId: SPACE_ID,
            parentId: 'msg-parent-1',
            content,
            mentionedUserIds: [],
          });
          assert.equal(plan.explicit, false);
          assert.equal(plan.followSpaceType, null);
        }
      });
    });
  });

  describe('5. Custom AI address check, provider-error reply, and role-aware zero-setup @defty guidance', () => {
    test('usesCustomAiAddress preserves ai_models and embed custom endpoint detection', async () => {
      const { usesCustomAiAddress } = await import('../src/lib/ai-key-check.js');
      await withEnvKeys({}, false, async () => {
        assert.equal(
          usesCustomAiAddress('openai', {
            ai_models: { reason: { provider: 'openai', model: 'gpt-5', baseUrl: 'https://proxy.example.internal/v1' } },
          }),
          true,
        );
        assert.equal(
          usesCustomAiAddress('openai', {
            ai_models: { reason: { provider: 'openai', model: 'gpt-5' } },
          }),
          false,
        );
        assert.equal(
          usesCustomAiAddress('openai', {
            embed: { base_url: 'https://embed.example.internal/v1' },
          }),
          true,
        );
      });
    });

    test('deftyReplyForProviderError and finishDeftyWake post clean workspace guidance without routed_handle fields', async () => {
      await withEnvKeys({}, false, async () => {
        const errReply = deftyReplyForProviderError(
          new Error('anthropic API key not configured (org or env)'),
        );
        assert.match(errReply, /Settings → AI/);

        state.memberRole = 'owner';
        const resolved = await resolveReasonProvider(ORG_ID);
        assert.equal(resolved.apiKey, '');

        const wakeInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: `<@${DEFTY_ID}|Defty> summarize this`,
          mentionedUserIds: [DEFTY_ID],
        };
        const plan = await planDeftyWake(wakeInput);
        assert.equal(plan.explicit, true);
        assert.equal(plan.providerReady, false);

        const outcome = await enqueueDeftyWake(mockDb as never, plan, { ...wakeInput, messageId: TRIGGER_MSG_ID });
        assert.equal(outcome.woke, true);
        assert.equal(outcome.providerReady, false);
        assert.equal(state.enqueuedJobs.length, 0);

        await finishDeftyWake(outcome, { ...wakeInput, messageId: TRIGGER_MSG_ID });
        assert.equal(state.insertedMessages.length, 1);
        const reply = state.insertedMessages[0]!;
        assert.match(String(reply.content), /Settings → AI/);
        assert.match(String(reply.content), /Personal AI connections/);
        const metadata = reply.metadata as Record<string, unknown>;
        assert.equal('routed_handle' in metadata, false);
        assert.equal('routed_model' in metadata, false);
      });
    });

    test('normalizeChatMentions and planDeftyWake protect human named Defty from alias hijack and resolve employee handle_aliases from heartbeat_overrides', async () => {
      // 1. Human named "Defty" blocks BOTH plain @defty rewrite AND explicit Defty wake in planDeftyWake().
      state.humanNames = [{ name: 'Alice' }, { name: 'Defty' }];
      state.employees = [];
      const collidingDefty = await normalizeChatMentions(ORG_ID, 'Hey @defty can you review this?', USER_ID);
      assert.equal(collidingDefty, 'Hey @defty can you review this?');
      const collidingWakePlan = await planDeftyWake({
        orgId: ORG_ID,
        userId: USER_ID,
        spaceId: SPACE_ID,
        content: collidingDefty,
        mentionedUserIds: [],
      });
      assert.equal(collidingWakePlan.explicit, false);

      // Without a competing human named Defty, plain @defty still wakes Defty.
      state.humanNames = [{ name: 'Alice' }];
      const cleanWakePlan = await planDeftyWake({
        orgId: ORG_ID,
        userId: USER_ID,
        spaceId: SPACE_ID,
        content: 'Hey @defty can you review this?',
        mentionedUserIds: [],
      });
      assert.equal(cleanWakePlan.explicit, true);

      // 2. Employee with a custom name ("Release Helper") and persisted handle_aliases: ['claude']
      // resolves @claude directly through normalizeChatMentions().
      state.humanNames = [{ name: 'Alice' }];
      state.employees = [
        {
          userId: 'user-emp-release',
          name: 'Release Helper',
          slug: 'release-helper',
          heartbeatOverrides: { handle_aliases: ['@claude', 'CLAUDE', 'all', 'defty'] },
        },
      ];
      const resolvedAlias = await normalizeChatMentions(ORG_ID, 'Please check @claude on PR #42', USER_ID);
      assert.equal(resolvedAlias, 'Please check <@user-emp-release|Release Helper> on PR #42');

      // 3. A human named "Claude" prevents @claude from resolving to the aliased employee.
      state.humanNames = [{ name: 'Alice' }, { name: 'Claude' }];
      const collidingAlias = await normalizeChatMentions(ORG_ID, 'Please check @claude on PR #42', USER_ID);
      assert.equal(collidingAlias, 'Please check @claude on PR #42');

      // 4. Inside a Defty DM / agent_conversation, unbound @claude / @chatgpt does NOT wake Defty,
      // while ordinary unaddressed DM messages still wake Defty.
      state.humanNames = [{ name: 'Alice' }];
      state.employees = [];
      for (const spaceType of ['dm', 'agent_conversation'] as const) {
        state.spaceType = spaceType;
        const unboundDm = await planDeftyWake({
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: '@claude please summarise',
          mentionedUserIds: [],
        });
        assert.equal(unboundDm.explicit, false, `${spaceType} must not wake Defty on unbound @claude`);

        const normalDm = await planDeftyWake({
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: 'can you review?',
          mentionedUserIds: [],
        });
        assert.equal(normalDm.explicit, true, `${spaceType} must still wake Defty on unaddressed messages`);
      }

      // 5. Inside a Defty DM / agent_conversation, a RESOLVED mention of another
      // connected employee (typed @claude normalized to <@user-agent-claude|Claude Code>
      // OR picker-selected directly) must NOT wake Defty, while explicit <@user-defty|Defty> does.
      const origSelect = mockDb.select;
      try {
        for (const spaceType of ['dm', 'agent_conversation'] as const) {
          state.spaceType = spaceType;
          state.employees = [{ userId: 'user-agent-claude', name: 'Claude Code', slug: 'claude' }];
          for (const raw of ['@claude please check', '<@user-agent-claude|Claude Code> please check']) {
            const normalized = await normalizeChatMentions(ORG_ID, raw, USER_ID);
            const mentionedUserIds = ['user-agent-claude'];
            mockDb.select = (fields?: Record<string, unknown>) => ({
              from: (table: unknown) =>
                table === users && fields?.id && !mentionedUserIds.includes(DEFTY_ID)
                  ? makeQueryResult([])
                  : origSelect(fields).from(table),
            }) as any;
            const resolvedOther = await planDeftyWake({
              orgId: ORG_ID,
              userId: USER_ID,
              spaceId: SPACE_ID,
              content: normalized,
              mentionedUserIds,
            });
            assert.equal(
              resolvedOther.explicit,
              false,
              `${spaceType} must not wake Defty when "${raw}" resolves to another employee`,
            );
          }

          mockDb.select = origSelect;
          const explicitDefty = await planDeftyWake({
            orgId: ORG_ID,
            userId: USER_ID,
            spaceId: SPACE_ID,
            content: `<@${DEFTY_ID}|Defty> please check`,
            mentionedUserIds: [DEFTY_ID],
          });
          assert.equal(explicitDefty.explicit, true, `${spaceType} must wake Defty on explicit Defty mention`);
        }
      } finally {
        mockDb.select = origSelect;
      }
    });
  });
});
