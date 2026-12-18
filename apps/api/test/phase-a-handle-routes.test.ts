import { describe, test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  employees: Array<{ userId: string; name: string; slug: string }>;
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
              userId: DEFTY_ID,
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
    RetryLaterJobError: class RetryLaterJobError extends Error {
      constructor(message: string, readonly delayMs: number) {
        super(message);
      }
    },
    jobPriorityRank: () => 0,
    enqueue: async (queue: string, name: string, data: unknown, opts?: unknown) => {
      state.enqueuedJobs.push({ queue, name, data, opts });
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
    sharedAudience: () => null,
    answersAsDefty: async () => true,
    withLeftOutLine: (text: string) => text,
    LEFT_OUT_LINE: '',
    DOCUMENT_HELD_READS: new Set(),
    projectVisibleToAudience: async () => true,
    projectVisibleToAudienceSql: () => undefined,
    roomReadableByAudience: async () => true,
    roomReadableByAudienceSql: () => undefined,
    roomReadableBySql: () => undefined,
    documentVisibleToAudienceSql: () => undefined,
    documentsVisibleToAudience: async () => new Set(),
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
  setOrgHandleRoute,
  getOrgAIConfig,
  resolveReasonProvider,
  resolveReasonProviderFromConfig,
  resolveHandleRouteProvider,
} = await import('../src/lib/org-ai-config.js');
const { orgRoutes } = await import('../src/routes/org.js');
const {
  normalizeChatMentions,
  planDeftyWake,
  enqueueDeftyWake,
  finishDeftyWake,
  formatRoutedHandleUnavailableReply,
} = await import('../src/lib/defty-wake.js');
const { runAgentQuery } = await import('../src/lib/agent-runner.js');
const {
  handleAgentReply,
  buildRoutedReplyMetadata,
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

describe('Phase A — Handle Routes Backend + Execution', () => {
  beforeEach(() => {
    resetState();
  });

  describe('1. setOrgHandleRoute normalization, clearing, and reserved/broadcast rejection', () => {
    test('normalizes handle to lowercase/trimmed, stores under orgs.ai_config.handle_routes, and deletes on null', async () => {
      const claudeRoute: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
      const gptRoute: ModelRoute = { provider: 'openai', model: 'gpt-5' };

      await setOrgHandleRoute(ORG_ID, '  Claude  ', claudeRoute);
      await setOrgHandleRoute(ORG_ID, 'ChatGPT_1', gptRoute);

      const cfg = await getOrgAIConfig(ORG_ID);
      assert.deepEqual(cfg.handle_routes, {
        claude: claudeRoute,
        chatgpt_1: gptRoute,
      });

      // Clearing deletes only the specified handle key.
      await setOrgHandleRoute(ORG_ID, 'CLAUDE', null);
      const afterClear = await getOrgAIConfig(ORG_ID);
      assert.deepEqual(afterClear.handle_routes, {
        chatgpt_1: gptRoute,
      });
      assert.equal('claude' in (afterClear.handle_routes ?? {}), false);
    });

    test('rejects broadcast handles (here/all/everyone/channel), reserved handles (defty/deft/agent), and malformed handles', async () => {
      const route: ModelRoute = { provider: 'openai', model: 'gpt-5' };
      for (const bad of ['here', 'ALL', 'everyone', 'channel', 'defty', 'Deft', 'AGENT', '', '   ', '-bad', '_bad', '@claude', 'bad handle', 'a'.repeat(41)]) {
        await assert.rejects(
          setOrgHandleRoute(ORG_ID, bad, route),
          /reserved|must be 1-40/i,
          `expected "${bad}" to be rejected`,
        );
      }
      assert.deepEqual(state.aiConfig, {});
    });
  });

  describe('2. resolveReasonProvider / resolveHandleRouteProvider with explicit routeOverride fail closed', () => {
    test('never silently falls back to Anthropic when OpenAI routeOverride has no OpenAI key', async () => {
      await withEnvKeys({ ANTHROPIC_API_KEY: 'env-anthropic-key' }, false, async () => {
        state.aiConfig = {
          api_keys: { anthropic: encrypt('org-anthropic-key') },
          ai_models: { reason: { provider: 'anthropic', model: 'claude-sonnet-4-5' } },
        };

        const routeOverride: ModelRoute = { provider: 'openai', model: 'gpt-5' };

        // Pure config helper fails closed on target provider.
        const fromConfig = resolveReasonProviderFromConfig(
          { api_keys: { anthropic: 'org-anthropic-key' }, ai_models: { reason: { provider: 'anthropic', model: 'claude-sonnet-4-5' } } },
          routeOverride,
        );
        assert.equal(fromConfig.provider, 'openai');
        assert.equal(fromConfig.model, 'gpt-5');
        assert.equal(fromConfig.apiKey, '');

        // Async resolveReasonProvider with routeOverride fails closed too.
        const resolved = await resolveReasonProvider(ORG_ID, routeOverride);
        assert.equal(resolved.provider, 'openai');
        assert.equal(resolved.model, 'gpt-5');
        assert.equal(resolved.apiKey, '');

        // resolveHandleRouteProvider returns ready=false and apiKey='' with no fallback.
        const handleResolved = await resolveHandleRouteProvider(ORG_ID, 'chatgpt', routeOverride);
        assert.equal(handleResolved.ready, false);
        assert.equal(handleResolved.provider, 'openai');
        assert.equal(handleResolved.model, 'gpt-5');
        assert.equal(handleResolved.apiKey, '');
        assert.equal(handleResolved.handle, 'chatgpt');

        // runAgentQuery also fails closed before ever calling createAgentMessage.
        await assert.rejects(
          runAgentQuery({
            content: 'hello',
            orgId: ORG_ID,
            userId: USER_ID,
            orgName: 'Acme',
            routedHandle: 'chatgpt',
            modelRouteOverride: routeOverride,
          }),
          /@chatgpt route openai API key not configured/i,
        );
        assert.equal(state.agentLlmCalls, 0);
      });
    });

    test('fails closed in hosted mode when handle route uses Ollama or a custom baseUrl', async () => {
      await withEnvKeys({ OPENAI_API_KEY: 'env-openai-key' }, true, async () => {
        state.aiConfig = {
          api_keys: { openai: encrypt('org-openai-key') },
          ollama_url: 'http://10.0.0.5:11434',
        };

        const customRoute: ModelRoute = { provider: 'openai', model: 'gpt-5', baseUrl: 'http://internal.lan/v1' };
        const customResolved = await resolveHandleRouteProvider(ORG_ID, 'chatgpt', customRoute);
        assert.equal(customResolved.ready, false);
        assert.equal(customResolved.apiKey, '');
        assert.equal(customResolved.baseUrl, undefined);
        assert.match(customResolved.reason ?? '', /hosted Deft/i);

        const ollamaRoute: ModelRoute = { provider: 'ollama', model: 'llama3.1' };
        const ollamaResolved = await resolveHandleRouteProvider(ORG_ID, 'local', ollamaRoute);
        assert.equal(ollamaResolved.ready, false);
        assert.equal(ollamaResolved.apiKey, '');
        assert.equal(ollamaResolved.baseUrl, undefined);
        assert.match(ollamaResolved.reason ?? '', /hosted Deft/i);
      });
    });
  });

  describe('3. PUT /api/org/ai-config validation & hosted address policy on handle_routes', () => {
    test('saves valid handle_routes, normalizes handle keys, and clears on null', async () => {
      await withEnvKeys({}, false, async () => {
        const app = buildOrgApp('owner');
        const res = await app.request('/api/org/ai-config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            handle_routes: {
              Claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
              chatgpt: { provider: 'openai', model: 'gpt-5' },
            },
          }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as { handle_routes: Record<string, ModelRoute> };
        assert.deepEqual(body.handle_routes, {
          claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
          chatgpt: { provider: 'openai', model: 'gpt-5' },
        });

        const clearRes = await app.request('/api/org/ai-config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            handle_routes: {
              chatgpt: null,
            },
          }),
        });
        assert.equal(clearRes.status, 200);
        const cleared = (await clearRes.json()) as { handle_routes: Record<string, ModelRoute> };
        assert.deepEqual(cleared.handle_routes, {
          claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        });
      });
    });

    test('rejects reserved, broadcast, and invalid handle names with 400 VALIDATION_ERROR without mutating config', async () => {
      await withEnvKeys({}, false, async () => {
        const app = buildOrgApp('admin');
        for (const badHandle of ['defty', 'deft', 'agent', 'here', 'all', 'everyone', '-bad', 'bad name']) {
          const res = await app.request('/api/org/ai-config', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              handle_routes: {
                [badHandle]: { provider: 'openai', model: 'gpt-5' },
              },
            }),
          });
          assert.equal(res.status, 400, `expected 400 for "${badHandle}"`);
          const body = (await res.json()) as { code: string };
          assert.equal(body.code, 'VALIDATION_ERROR');
        }
        assert.deepEqual(state.aiConfig, {});
      });
    });

    test('enforces hosted address policy on handle_routes identically to ai_models', async () => {
      await withEnvKeys({}, true, async () => {
        const app = buildOrgApp('owner');
        const customRes = await app.request('/api/org/ai-config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            handle_routes: {
              chatgpt: { provider: 'openai', model: 'gpt-5', baseUrl: 'http://169.254.169.254/v1' },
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
            handle_routes: {
              local: { provider: 'ollama', model: 'llama3.1' },
            },
          }),
        });
        assert.equal(ollamaRes.status, 400);
        const ollamaBody = (await ollamaRes.json()) as { code: string };
        assert.equal(ollamaBody.code, HOSTED_AI_ADDRESS_REFUSED);

        // Nothing written on refused requests.
        assert.deepEqual(state.aiConfig, {});
      });
    });
  });

  describe('4. routedHandle + modelRouteOverride threading into AgentReplyJobData and reply metadata', () => {
    test('threads routedHandle and modelRouteOverride from normalizeChatMentions -> planDeftyWake -> enqueueAgentReply', async () => {
      await withEnvKeys({}, false, async () => {
        const claudeRoute: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
        state.aiConfig = {
          api_keys: { anthropic: encrypt('org-anthropic-key') },
          handle_routes: { claude: claudeRoute },
        };

        const normalized = await normalizeChatMentions(ORG_ID, 'Hey @claude summarize this thread');
        assert.equal(normalized.ok, true);
        if (!normalized.ok) return;
        assert.equal(normalized.content, `Hey <@${DEFTY_ID}|Defty> summarize this thread`);
        assert.deepEqual(normalized.matchedRoutes, [{ handle: 'claude', route: claudeRoute }]);

        const wakeInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: normalized.content,
          mentionedUserIds: [DEFTY_ID],
          routedHandle: normalized.matchedRoutes?.[0]?.handle,
          modelRouteOverride: normalized.matchedRoutes?.[0]?.route,
        };
        const plan = await planDeftyWake(wakeInput);
        assert.equal(plan.explicit, true);
        assert.equal(plan.providerReady, true);
        assert.equal(plan.routedHandle, 'claude');
        assert.deepEqual(plan.modelRouteOverride, claudeRoute);

        const outcome = await enqueueDeftyWake(mockDb as never, plan, { ...wakeInput, messageId: TRIGGER_MSG_ID });
        assert.equal(outcome.woke, true);
        assert.equal(outcome.providerReady, true);
        assert.equal(state.enqueuedJobs.length, 1);

        const job = state.enqueuedJobs[0]!;
        assert.equal(job.name, 'agent-reply');
        const jobData = job.data as Record<string, unknown>;
        assert.equal(jobData.routedHandle, 'claude');
        assert.deepEqual(jobData.modelRouteOverride, claudeRoute);
      });
    });

    test('replies honestly when @chatgpt maps to OpenAI with no OpenAI key (even when Anthropic key exists)', async () => {
      await withEnvKeys({ ANTHROPIC_API_KEY: 'env-anthropic-key' }, false, async () => {
        const gptRoute: ModelRoute = { provider: 'openai', model: 'gpt-5' };
        state.aiConfig = {
          api_keys: { anthropic: encrypt('org-anthropic-key') },
          handle_routes: { chatgpt: gptRoute },
        };
        state.memberRole = 'owner';

        const normalized = await normalizeChatMentions(ORG_ID, '@chatgpt draft a summary');
        assert.equal(normalized.ok, true);
        if (!normalized.ok) return;

        const wakeInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: normalized.content,
          mentionedUserIds: [DEFTY_ID],
          routedHandle: normalized.matchedRoutes?.[0]?.handle,
          modelRouteOverride: normalized.matchedRoutes?.[0]?.route,
        };
        const plan = await planDeftyWake(wakeInput);
        assert.equal(plan.explicit, true);
        assert.equal(plan.providerReady, false);
        assert.equal(plan.routedHandle, 'chatgpt');
        assert.equal(plan.providerReason?.provider, 'openai');
        assert.equal(plan.providerReason?.apiKey, '');

        const outcome = await enqueueDeftyWake(mockDb as never, plan, { ...wakeInput, messageId: TRIGGER_MSG_ID });
        assert.equal(outcome.woke, true);
        assert.equal(outcome.providerReady, false);
        // Must NOT enqueue an agent-reply job that would fall back to Anthropic.
        assert.equal(state.enqueuedJobs.length, 0);

        await finishDeftyWake(outcome, { ...wakeInput, messageId: TRIGGER_MSG_ID });
        assert.equal(state.insertedMessages.length, 1);
        const reply = state.insertedMessages[0]!;
        assert.match(String(reply.content), /@chatgpt/);
        assert.match(String(reply.content), /OpenAI/);
        assert.match(String(reply.content), /no usable OpenAI API key/i);
        assert.equal((reply.metadata as Record<string, unknown>).routed_handle, 'chatgpt');
        assert.equal((reply.metadata as Record<string, unknown>).routed_model, 'Defty · gpt-5');
      });
    });

    test('handleAgentReply passes routedHandle + modelRouteOverride to runQuery and stamps reply metadata', async () => {
      const claudeRoute: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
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
            routedHandle: 'claude',
            modelRouteOverride: claudeRoute,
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
      assert.equal((capturedRunParams as Record<string, unknown>).routedHandle, 'claude');
      assert.deepEqual((capturedRunParams as Record<string, unknown>).modelRouteOverride, claudeRoute);

      assert.equal(state.persistedReplies.length, 1);
      const metadata = state.persistedReplies[0]!.metadata as Record<string, unknown>;
      assert.equal(metadata.routed_handle, 'claude');
      assert.equal(metadata.routed_model, 'Defty · claude-sonnet-4-5');
      assert.equal(metadata.model, 'claude-sonnet-4-5');
    });

    test('helper unit checks: buildRoutedReplyMetadata, deftyReplyForProviderError, formatRoutedHandleUnavailableReply', () => {
      assert.deepEqual(
        buildRoutedReplyMetadata({ routedHandle: 'Claude', model: 'claude-sonnet-4-5' }),
        { routed_handle: 'claude', routed_model: 'Defty · claude-sonnet-4-5' },
      );
      assert.deepEqual(
        buildRoutedReplyMetadata({
          routedHandle: 'chatgpt',
          model: 'agent-unconfigured',
          modelRouteOverride: { provider: 'openai', model: 'gpt-5' },
        }),
        { routed_handle: 'chatgpt', routed_model: 'Defty · gpt-5' },
      );
      assert.deepEqual(buildRoutedReplyMetadata({ model: 'claude-sonnet-4-5' }), {});

      const errReply = deftyReplyForProviderError(
        new Error('@chatgpt route openai API key not configured (org or env)'),
        { routedHandle: 'chatgpt', modelRouteOverride: { provider: 'openai', model: 'gpt-5' } },
      );
      assert.match(errReply, /@chatgpt/);
      assert.match(errReply, /openai API key/i);
      assert.match(errReply, /Settings → AI/);

      const memberUnavailable = formatRoutedHandleUnavailableReply({
        role: 'member',
        handle: 'chatgpt',
        provider: 'openai',
        model: 'gpt-5',
      });
      assert.match(memberUnavailable, /@chatgpt/);
      assert.match(memberUnavailable, /Ask a workspace admin/);
      assert.match(memberUnavailable, /Personal AI connections/);
    });

    test('concurrent @claude and @chatgpt messages with identical text never cross-talk and hyphenated @agent-sales is not partially rewritten', async () => {
      await withEnvKeys({}, false, async () => {
        const claudeRoute: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
        const gptRoute: ModelRoute = { provider: 'openai', model: 'gpt-5' };
        const salesRoute: ModelRoute = { provider: 'openai', model: 'gpt-5-mini' };
        state.aiConfig = {
          api_keys: {
            anthropic: encrypt('org-anthropic-key'),
            openai: encrypt('org-openai-key'),
          },
          handle_routes: {
            claude: claudeRoute,
            chatgpt: gptRoute,
            'agent-sales': salesRoute,
          },
        };

        const [normClaude, normChatgpt, normDefty, normSales] = await Promise.all([
          normalizeChatMentions(ORG_ID, '@claude hello'),
          normalizeChatMentions(ORG_ID, '@chatgpt hello'),
          normalizeChatMentions(ORG_ID, '@defty hello'),
          normalizeChatMentions(ORG_ID, '@agent-sales hello'),
        ]);

        assert.equal(normClaude.ok, true);
        assert.equal(normChatgpt.ok, true);
        assert.equal(normDefty.ok, true);
        assert.equal(normSales.ok, true);
        if (!normClaude.ok || !normChatgpt.ok || !normDefty.ok || !normSales.ok) return;

        // Every message gets its exact own route even when normalized content is identical.
        assert.equal(normSales.content, `<@${DEFTY_ID}|Defty> hello`, '@agent-sales must not be partially rewritten as <@defty|Defty>-sales');
        assert.equal(normSales.matchedRoutes?.[0]?.handle, 'agent-sales');

        const [planClaude, planChatgpt, planDefty, planSales] = await Promise.all([
          planDeftyWake({
            orgId: ORG_ID, userId: USER_ID, spaceId: SPACE_ID,
            content: normClaude.content, mentionedUserIds: [DEFTY_ID],
            routedHandle: normClaude.matchedRoutes?.[0]?.handle,
            modelRouteOverride: normClaude.matchedRoutes?.[0]?.route,
          }),
          planDeftyWake({
            orgId: ORG_ID, userId: USER_ID, spaceId: SPACE_ID,
            content: normChatgpt.content, mentionedUserIds: [DEFTY_ID],
            routedHandle: normChatgpt.matchedRoutes?.[0]?.handle,
            modelRouteOverride: normChatgpt.matchedRoutes?.[0]?.route,
          }),
          planDeftyWake({
            orgId: ORG_ID, userId: USER_ID, spaceId: SPACE_ID,
            content: normDefty.content, mentionedUserIds: [DEFTY_ID],
          }),
          planDeftyWake({
            orgId: ORG_ID, userId: USER_ID, spaceId: SPACE_ID,
            content: normSales.content, mentionedUserIds: [DEFTY_ID],
            routedHandle: normSales.matchedRoutes?.[0]?.handle,
            modelRouteOverride: normSales.matchedRoutes?.[0]?.route,
          }),
        ]);

        assert.equal(planClaude.routedHandle, 'claude');
        assert.deepEqual(planClaude.modelRouteOverride, claudeRoute);
        assert.equal(planChatgpt.routedHandle, 'chatgpt');
        assert.deepEqual(planChatgpt.modelRouteOverride, gptRoute);
        assert.equal(planDefty.routedHandle, undefined);
        assert.equal(planSales.routedHandle, 'agent-sales');
        assert.deepEqual(planSales.modelRouteOverride, salesRoute);
      });
    });

    test('usesCustomAiAddress detects custom endpoints configured exclusively through handle_routes', async () => {
      const { usesCustomAiAddress } = await import('../src/lib/ai-key-check.js');
      await withEnvKeys({}, false, async () => {
        assert.equal(
          usesCustomAiAddress('openai', {
            handle_routes: { chatgpt: { provider: 'openai', model: 'gpt-5', baseUrl: 'https://proxy.example.internal/v1' } },
          }),
          true,
        );
        assert.equal(
          usesCustomAiAddress('openai', {
            handle_routes: { chatgpt: { provider: 'openai', model: 'gpt-5' } },
          }),
          false,
        );
      });
    });
  });

  describe('5. Thread model continuity across untagged follow-ups, multi-handle disambiguation, and UI attribution', () => {
    test('untagged follow-up in a @claude (Anthropic) thread inside an OpenAI-default workspace stays on Anthropic', async () => {
      await withEnvKeys({}, false, async () => {
        const claudeRoute: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
        const openaiDefault: ModelRoute = { provider: 'openai', model: 'gpt-5' };
        state.aiConfig = {
          api_keys: {
            openai: encrypt('org-openai-key'),
            anthropic: encrypt('org-anthropic-key'),
          },
          ai_models: { reason: openaiDefault },
          handle_routes: { claude: claudeRoute },
        };
        state.spaceType = 'public';
        state.threadFollowLatestDefty = {
          createdAt: new Date(Date.now() - 60_000),
          metadata: {
            is_agent_reply: true,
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
        assert.equal(plan.routedHandle, 'claude');
        assert.equal(plan.modelRouteOverride?.provider, 'anthropic');
        assert.equal(plan.modelRouteOverride?.model, 'claude-sonnet-4-5');
        assert.equal(plan.providerReason?.provider, 'anthropic');

        const outcome = await enqueueDeftyWake(mockDb as never, plan, { ...followInput, messageId: 'msg-follow-1' });
        assert.equal(outcome.woke, true);
        assert.equal(outcome.providerReady, true);
        assert.equal(outcome.routedHandle, 'claude');
        assert.deepEqual(outcome.modelRouteOverride, claudeRoute);
        assert.equal(state.enqueuedJobs.length, 1);

        const jobData = state.enqueuedJobs[0]!.data as Record<string, unknown>;
        assert.equal(jobData.followed, true);
        assert.equal(jobData.routedHandle, 'claude');
        assert.deepEqual(jobData.modelRouteOverride, claudeRoute);
      });
    });

    test('untagged follow-up in a @chatgpt (OpenAI) thread inside an Anthropic-default workspace stays on OpenAI', async () => {
      await withEnvKeys({}, false, async () => {
        const gptRoute: ModelRoute = { provider: 'openai', model: 'gpt-5' };
        const anthropicDefault: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
        state.aiConfig = {
          api_keys: {
            anthropic: encrypt('org-anthropic-key'),
            openai: encrypt('org-openai-key'),
          },
          ai_models: { reason: anthropicDefault },
          handle_routes: { chatgpt: gptRoute },
        };
        state.spaceType = 'private';
        state.threadFollowLatestDefty = {
          createdAt: new Date(Date.now() - 60_000),
          metadata: {
            is_agent_reply: true,
            routed_handle: 'chatgpt',
            routed_model: 'Defty · gpt-5',
          },
        };

        const followInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          parentId: 'msg-parent-2',
          content: 'Turn that into a checklist.',
          mentionedUserIds: [],
        };
        const plan = await planDeftyWake(followInput);
        assert.equal(plan.explicit, false);
        assert.equal(plan.followSpaceType, 'private');
        assert.equal(plan.providerReady, true);
        assert.equal(plan.routedHandle, 'chatgpt');
        assert.equal(plan.modelRouteOverride?.provider, 'openai');
        assert.equal(plan.modelRouteOverride?.model, 'gpt-5');
        assert.equal(plan.providerReason?.provider, 'openai');

        const outcome = await enqueueDeftyWake(mockDb as never, plan, { ...followInput, messageId: 'msg-follow-2' });
        assert.equal(outcome.woke, true);
        assert.equal(outcome.providerReady, true);
        assert.equal(outcome.routedHandle, 'chatgpt');
        assert.deepEqual(outcome.modelRouteOverride, gptRoute);
        assert.equal(state.enqueuedJobs.length, 1);

        const jobData = state.enqueuedJobs[0]!.data as Record<string, unknown>;
        assert.equal(jobData.followed, true);
        assert.equal(jobData.routedHandle, 'chatgpt');
        assert.deepEqual(jobData.modelRouteOverride, gptRoute);
      });
    });

    test('untagged follow-up in a @claude thread fails closed with honest notice when @claude is removed or handle routes are disabled', async () => {
      await withEnvKeys({}, false, async () => {
        const openaiDefault: ModelRoute = { provider: 'openai', model: 'gpt-5' };
        state.aiConfig = {
          api_keys: {
            openai: encrypt('org-openai-key'),
            anthropic: encrypt('org-anthropic-key'),
          },
          ai_models: { reason: openaiDefault },
          handle_routes: {}, // @claude was removed after turn 1
        };
        state.spaceType = 'public';
        state.threadFollowLatestDefty = {
          createdAt: new Date(Date.now() - 60_000),
          metadata: {
            is_agent_reply: true,
            routed_handle: 'claude',
            routed_model: 'Defty · claude-sonnet-4-5',
          },
        };

        const followInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          parentId: 'msg-parent-3',
          content: 'What about Q3?',
          mentionedUserIds: [],
        };

        // Case A: @claude removed from workspace config -> MUST NOT switch to OpenAI default.
        const removedPlan = await planDeftyWake(followInput);
        assert.equal(removedPlan.followSpaceType, 'public');
        assert.equal(removedPlan.providerReady, false);
        assert.equal(removedPlan.routedHandle, 'claude');
        assert.match(removedPlan.providerReasonMessage ?? '', /@claude/i);
        assert.match(removedPlan.providerReasonMessage ?? '', /no longer configured/i);

        const removedOutcome = await enqueueDeftyWake(mockDb as never, removedPlan, { ...followInput, messageId: 'msg-follow-3a' });
        assert.equal(removedOutcome.woke, true);
        assert.equal(removedOutcome.providerReady, false);
        assert.equal(removedOutcome.routedHandle, 'claude');
        assert.equal(state.enqueuedJobs.length, 0);

        await finishDeftyWake(removedOutcome, { ...followInput, messageId: 'msg-follow-3a' });
        assert.equal(state.insertedMessages.length, 1);
        assert.match(String(state.insertedMessages[0]!.content), /@claude/);
        assert.match(String(state.insertedMessages[0]!.content), /no longer configured/i);

        // Case B: @claude still configured, but DEFT_HANDLE_ROUTE_ALIASES=false -> MUST NOT switch to OpenAI default.
        state.aiConfig = {
          ...state.aiConfig,
          handle_routes: { claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' } },
        };
        const prevFlag = process.env.DEFT_HANDLE_ROUTE_ALIASES;
        process.env.DEFT_HANDLE_ROUTE_ALIASES = 'false';
        try {
          const disabledPlan = await planDeftyWake(followInput);
          assert.equal(disabledPlan.followSpaceType, 'public');
          assert.equal(disabledPlan.providerReady, false);
          assert.equal(disabledPlan.routedHandle, 'claude');
          assert.match(disabledPlan.providerReasonMessage ?? '', /@claude/i);
          assert.match(disabledPlan.providerReasonMessage ?? '', /currently disabled/i);

          const disabledOutcome = await enqueueDeftyWake(mockDb as never, disabledPlan, { ...followInput, messageId: 'msg-follow-3b' });
          assert.equal(disabledOutcome.woke, true);
          assert.equal(disabledOutcome.providerReady, false);
          assert.equal(disabledOutcome.routedHandle, 'claude');
          assert.equal(state.enqueuedJobs.length, 0);

          await finishDeftyWake(disabledOutcome, { ...followInput, messageId: 'msg-follow-3b' });
          assert.equal(state.insertedMessages.length, 2);
          assert.match(String(state.insertedMessages[1]!.content), /@claude/);
          assert.match(String(state.insertedMessages[1]!.content), /currently disabled/i);
        } finally {
          if (prevFlag === undefined) delete process.env.DEFT_HANDLE_ROUTE_ALIASES;
          else process.env.DEFT_HANDLE_ROUTE_ALIASES = prevFlag;
        }
      });
    });

    test('untagged threaded reply inside a Defty DM preserves @claude route and fails closed if removed or disabled', async () => {
      await withEnvKeys({}, false, async () => {
        const claudeRoute: ModelRoute = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
        state.spaceType = 'dm';
        state.aiConfig = {
          provider: 'openai',
          models: { reason: 'gpt-5' },
          api_keys: {
            openai: encrypt('org-openai-key'),
            anthropic: encrypt('org-anthropic-key'),
          },
          handle_routes: { claude: claudeRoute },
        };
        state.threadFollowLatestDefty = {
          createdAt: new Date('2026-04-20T12:00:00Z'),
          metadata: { is_agent_reply: true, routed_handle: 'claude', routed_model: 'Defty · claude-sonnet-4-5' },
        };

        const dmFollowInput = {
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          parentId: 'msg-dm-root-1',
          content: 'Continue that in a table',
          mentionedUserIds: [] as string[],
        };

        // Active @claude route in DM thread stays on Anthropic (never switches to OpenAI default).
        const dmPlan = await planDeftyWake(dmFollowInput);
        assert.equal(dmPlan.explicit, true);
        assert.equal(dmPlan.providerReady, true);
        assert.equal(dmPlan.routedHandle, 'claude');
        assert.deepEqual(dmPlan.modelRouteOverride, claudeRoute);
        assert.equal(dmPlan.providerReason?.provider, 'anthropic');

        const dmOutcome = await enqueueDeftyWake(mockDb as never, dmPlan, { ...dmFollowInput, messageId: 'msg-dm-follow-1' });
        assert.equal(dmOutcome.woke, true);
        assert.equal(dmOutcome.providerReady, true);
        assert.equal(state.enqueuedJobs.length, 1);
        assert.equal((state.enqueuedJobs[0]!.data as Record<string, unknown>).routedHandle, 'claude');
        assert.deepEqual((state.enqueuedJobs[0]!.data as Record<string, unknown>).modelRouteOverride, claudeRoute);

        // Removing @claude route fails closed in DM thread instead of silently switching to OpenAI.
        state.aiConfig = { ...state.aiConfig, handle_routes: {} };
        const removedDmPlan = await planDeftyWake(dmFollowInput);
        assert.equal(removedDmPlan.explicit, true);
        assert.equal(removedDmPlan.providerReady, false);
        assert.equal(removedDmPlan.routedHandle, 'claude');
        assert.match(removedDmPlan.providerReasonMessage ?? '', /no longer configured/i);

        // Disabling DEFT_HANDLE_ROUTE_ALIASES also fails closed in DM thread.
        state.aiConfig = { ...state.aiConfig, handle_routes: { claude: claudeRoute } };
        const prevFlag = process.env.DEFT_HANDLE_ROUTE_ALIASES;
        process.env.DEFT_HANDLE_ROUTE_ALIASES = 'false';
        try {
          const disabledDmPlan = await planDeftyWake(dmFollowInput);
          assert.equal(disabledDmPlan.explicit, true);
          assert.equal(disabledDmPlan.providerReady, false);
          assert.equal(disabledDmPlan.routedHandle, 'claude');
          assert.match(disabledDmPlan.providerReasonMessage ?? '', /currently disabled/i);
        } finally {
          if (prevFlag === undefined) delete process.env.DEFT_HANDLE_ROUTE_ALIASES;
          else process.env.DEFT_HANDLE_ROUTE_ALIASES = prevFlag;
        }

        // Explicit @defty in the same DM thread intentionally routes to the default workspace model.
        const explicitDefaultPlan = await planDeftyWake({
          ...dmFollowInput,
          content: '@defty use the workspace default now',
          mentionedUserIds: [DEFTY_ID],
        });
        assert.equal(explicitDefaultPlan.explicit, true);
        assert.equal(explicitDefaultPlan.providerReady, true);
        assert.equal(explicitDefaultPlan.routedHandle, undefined);
        assert.equal(explicitDefaultPlan.providerReason?.provider, 'openai');
      });
    });

    test('multi-handle messages (@claude @chatgpt and @chatgpt @claude) return AMBIGUOUS_AGENT_MENTION instead of silently picking the first handle', async () => {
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
          },
        };

        const claudeFirst = await normalizeChatMentions(ORG_ID, '@claude @chatgpt compare these approaches');
        assert.equal(claudeFirst.ok, false);
        if (!claudeFirst.ok) {
          assert.equal(claudeFirst.code, 'AMBIGUOUS_AGENT_MENTION');
          assert.equal(
            claudeFirst.error,
            'This message mentions multiple workspace AI handles (@claude, @chatgpt). Mention one handle per message so Deft routes it to the model you intend.',
          );
        }

        const chatgptFirst = await normalizeChatMentions(ORG_ID, '@chatgpt @claude compare these approaches');
        assert.equal(chatgptFirst.ok, false);
        if (!chatgptFirst.ok) {
          assert.equal(chatgptFirst.code, 'AMBIGUOUS_AGENT_MENTION');
          assert.equal(
            chatgptFirst.error,
            'This message mentions multiple workspace AI handles (@chatgpt, @claude). Mention one handle per message so Deft routes it to the model you intend.',
          );
        }

        // Repeating the SAME handle twice in one message is unambiguous and still routes cleanly.
        const repeatedSingle = await normalizeChatMentions(ORG_ID, '@claude check part 1, then @claude check part 2');
        assert.equal(repeatedSingle.ok, true);
        if (repeatedSingle.ok) {
          assert.deepEqual(repeatedSingle.matchedRoutes, [{ handle: 'claude', route: claudeRoute }]);
        }

        // Calling planDeftyWake directly on an unnormalized multi-handle string must also NOT pick the first handle.
        const directPlan = await planDeftyWake({
          orgId: ORG_ID,
          userId: USER_ID,
          spaceId: SPACE_ID,
          content: '@claude @chatgpt compare these approaches',
          mentionedUserIds: [],
        });
        assert.equal(directPlan.explicit, false);
        assert.equal(directPlan.routedHandle, undefined);
        assert.equal(directPlan.modelRouteOverride, undefined);
      });
    });

    test('web chat message component renders routed_handle / routed_model attribution with semantic tokens and zero raw colors', () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const chatComponentSource = readFileSync(
        resolve(here, '..', '..', 'web', 'src', 'components', 'space-chat.tsx'),
        'utf8',
      );
      assert.match(chatComponentSource, /routed_handle/);
      assert.match(chatComponentSource, /routed_model/);
      assert.match(chatComponentSource, /via @\$\{rawHandle\}/);
      assert.match(chatComponentSource, /data-defty-route-attribution/);

      const badgeMatch = chatComponentSource.match(/data-defty-route-attribution[\s\S]*?<\/span>/);
      assert.ok(badgeMatch, 'expected route attribution pill markup in space-chat.tsx');
      const badgeSnippet = badgeMatch[0];
      assert.match(badgeSnippet, /var\(--surface-container-high\)/);
      assert.match(badgeSnippet, /var\(--on-surface-variant\)/);
      assert.doesNotMatch(
        badgeSnippet,
        /#[0-9a-fA-F]{3,8}\b|\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-\d{2,3})?\b/,
      );
    });
  });
});
