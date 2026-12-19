/**
 * Pure unit tests for independent runtime feature flags and rollback safety
 * across Personal MCP compact profiles, implicit agent thread follow-up, and
 * external decision cards (default OFF).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_ROLLOUT_FLAG_ENV_VARS,
  getAgentRolloutFlagsSnapshot,
  isAgentThreadFollowEnabled,
  isExternalDecisionCardsEnabled,
  isMcpCompactProfilesEnabled,
} from '../src/lib/agent-rollout-flags.js';
import {
  CORE_HUMAN_TOOL_NAMES,
  filterHumanCatalogByProfile,
  parseMcpToolProfile,
} from '../src/lib/mcp-tool-profiles.js';
import { HUMAN_READ_TOOLS, HUMAN_TOOLS, HUMAN_WRITE_TOOLS } from '../src/lib/mcp-tools/human/registry.js';
import { resolveMentionHandleDestination } from '../src/lib/mention-handle-routing.js';
import {
  decideEmployeeThreadFollow,
  hasExplicitChatMention,
  resolveEmployeeThreadFollowTarget,
} from '../src/lib/employee-thread-follow.js';
import {
  hasExplicitNonDeftyHandleMention,
  shouldFollowThread,
} from '../src/lib/defty-thread-follow.js';
import {
  authorizeExternalDecision,
  createExternalDecisionProposal,
  createInMemoryExternalDecisionStore,
  invalidateExternalDecisionsForTarget,
  rejectExternalDecision,
  reportExternalDecisionOutcome,
  requestExternalDecisionTool,
  verifyExternalDecisionOutcome,
  type ExternalDecisionDeps,
} from '../src/lib/external-decisions.js';

const ALL_FLAG_KEYS = Object.values(AGENT_ROLLOUT_FLAG_ENV_VARS);

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const key of new Set([...ALL_FLAG_KEYS, ...Object.keys(overrides)])) {
    previous.set(key, process.env[key]);
  }
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function makeExternalDecisionHarness() {
  let current = new Date('2026-06-01T12:00:00.000Z');
  const store = createInMemoryExternalDecisionStore({
    employeeOwners: { emp_marketing: 'user_owner' },
  });
  let seq = 0;
  const deps: ExternalDecisionDeps = {
    store,
    now: () => new Date(current.getTime()),
    generateId: () => `dec_rollback_${++seq}`,
    signingSecret: 'rollback-test-signing-secret',
  };
  return {
    store,
    deps,
    advanceMs(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

const ACTIVE_STUDIO_EMPLOYEE = {
  id: 'emp_studio',
  userId: 'user_studio',
  isActive: true,
  isDeleted: false,
  isPostingOnly: false,
  hasSpaceAccess: true,
};

const SAMPLE_THREAD_FOLLOW_INPUT = {
  spaceType: 'public',
  parentId: 'msg_root_1',
  actorUserId: 'user_alice',
  actorIsAgent: false,
  content: 'Can you also check staging?',
  priorMessages: [
    { userId: 'user_alice', content: '<@user_studio|Studio> check build' },
    {
      userId: 'user_studio',
      content: 'Build is green.',
      employee: ACTIVE_STUDIO_EMPLOYEE,
      isAgentUser: true,
    },
  ],
};

describe('Independent agent rollout flags and kill-switch parsing', () => {
  test('only the three real flags exist; mcp_compact_profiles & agent_thread_follow default ON, external_decision_cards defaults OFF', () => {
    assert.deepEqual(AGENT_ROLLOUT_FLAG_ENV_VARS, {
      mcp_compact_profiles: 'DEFT_MCP_COMPACT_PROFILES',
      agent_thread_follow: 'DEFT_AGENT_THREAD_FOLLOW',
      external_decision_cards: 'DEFT_EXTERNAL_DECISION_CARDS',
    });
    assert.equal('handle_route_aliases' in AGENT_ROLLOUT_FLAG_ENV_VARS, false);

    assert.deepEqual(getAgentRolloutFlagsSnapshot({}), {
      mcp_compact_profiles: true,
      agent_thread_follow: true,
      external_decision_cards: false,
    });

    // Default-ON flags disable only on false/0/off (case-insensitive, trimmed).
    const defaultOnCases: Array<{
      key: string;
      check: (env?: Record<string, string | undefined>) => boolean;
      snapshotField: 'mcp_compact_profiles' | 'agent_thread_follow';
    }> = [
      {
        key: 'DEFT_MCP_COMPACT_PROFILES',
        check: isMcpCompactProfilesEnabled,
        snapshotField: 'mcp_compact_profiles',
      },
      {
        key: 'DEFT_AGENT_THREAD_FOLLOW',
        check: isAgentThreadFollowEnabled,
        snapshotField: 'agent_thread_follow',
      },
    ];

    for (const item of defaultOnCases) {
      assert.equal(item.check({}), true, `${item.key} should default ON when unset`);

      for (const offValue of ['false', '0', 'off', 'FALSE', 'OFF', '  False  ', ' 0 ', ' Off ']) {
        const env = { [item.key]: offValue };
        assert.equal(item.check(env), false, `${item.key}=${JSON.stringify(offValue)} should disable flag`);
        const snapshot = getAgentRolloutFlagsSnapshot(env);
        assert.equal(snapshot[item.snapshotField], false);
        assert.equal(snapshot.external_decision_cards, false);
        for (const other of defaultOnCases) {
          if (other.key !== item.key) {
            assert.equal(snapshot[other.snapshotField], true, `disabling ${item.key} must not affect ${other.key}`);
          }
        }
      }

      for (const onValue of ['true', 'TRUE', '1', 'on', 'yes', '']) {
        const env = { [item.key]: onValue };
        assert.equal(item.check(env), true, `${item.key}=${JSON.stringify(onValue)} should keep flag ON`);
        assert.equal(getAgentRolloutFlagsSnapshot(env)[item.snapshotField], true);
      }
    }

    // Default-OFF flag (DEFT_EXTERNAL_DECISION_CARDS) is enabled ONLY on true/1/on (case-insensitive, trimmed).
    assert.equal(isExternalDecisionCardsEnabled({}), false);
    for (const offValue of ['', '   ', 'false', '0', 'off', 'FALSE', 'yes', 'enabled', '2']) {
      const env = { DEFT_EXTERNAL_DECISION_CARDS: offValue };
      assert.equal(
        isExternalDecisionCardsEnabled(env),
        false,
        `DEFT_EXTERNAL_DECISION_CARDS=${JSON.stringify(offValue)} must stay OFF`,
      );
      assert.deepEqual(getAgentRolloutFlagsSnapshot(env), {
        mcp_compact_profiles: true,
        agent_thread_follow: true,
        external_decision_cards: false,
      });
    }

    for (const onValue of ['true', 'TRUE', '  True  ', '1', ' 1 ', 'on', 'ON', '  On ']) {
      const env = { DEFT_EXTERNAL_DECISION_CARDS: onValue };
      assert.equal(
        isExternalDecisionCardsEnabled(env),
        true,
        `DEFT_EXTERNAL_DECISION_CARDS=${JSON.stringify(onValue)} must enable flag`,
      );
      assert.deepEqual(getAgentRolloutFlagsSnapshot(env), {
        mcp_compact_profiles: true,
        agent_thread_follow: true,
        external_decision_cards: true,
      });
    }
  });

  test('flags evaluate dynamically from process.env at call time', async () => {
    await withEnv(
      {
        DEFT_MCP_COMPACT_PROFILES: undefined,
        DEFT_AGENT_THREAD_FOLLOW: undefined,
        DEFT_EXTERNAL_DECISION_CARDS: undefined,
      },
      () => {
        assert.deepEqual(getAgentRolloutFlagsSnapshot(), {
          mcp_compact_profiles: true,
          agent_thread_follow: true,
          external_decision_cards: false,
        });

        process.env.DEFT_MCP_COMPACT_PROFILES = 'off';
        assert.equal(isMcpCompactProfilesEnabled(), false);
        assert.equal(isAgentThreadFollowEnabled(), true);
        assert.equal(isExternalDecisionCardsEnabled(), false);

        process.env.DEFT_EXTERNAL_DECISION_CARDS = 'on';
        assert.equal(isExternalDecisionCardsEnabled(), true);

        process.env.DEFT_MCP_COMPACT_PROFILES = 'true';
        delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
        assert.equal(isMcpCompactProfilesEnabled(), true);
        assert.equal(isExternalDecisionCardsEnabled(), false);
      },
    );
  });
});

describe('Independent rollback rehearsals across all three rollout flags', () => {
  test('rehearsal 1: DEFT_MCP_COMPACT_PROFILES=false degrades ?profile=core/work to full without expanding permissions', async () => {
    const allTools = Object.keys(HUMAN_TOOLS).map((name) => ({ name }));
    const readOnlyAuthorized = [...HUMAN_READ_TOOLS].map((name) => ({ name }));

    await withEnv(
      {
        DEFT_MCP_COMPACT_PROFILES: 'false',
        DEFT_AGENT_THREAD_FOLLOW: undefined,
        DEFT_EXTERNAL_DECISION_CARDS: 'true',
      },
      async () => {
        assert.deepEqual(getAgentRolloutFlagsSnapshot(), {
          mcp_compact_profiles: false,
          agent_thread_follow: true,
          external_decision_cards: true,
        });

        // Compact profile requests degrade cleanly to 'full'.
        assert.equal(parseMcpToolProfile('core'), 'full');
        assert.equal(parseMcpToolProfile('work'), 'full');
        assert.equal(parseMcpToolProfile('CORE'), 'full');
        assert.equal(parseMcpToolProfile('full'), 'full');
        assert.equal(parseMcpToolProfile(undefined), 'full');

        // Catalog narrowing is bypassed cleanly while strictly preserving authorization scope.
        const fullFromCore = filterHumanCatalogByProfile(allTools, 'core');
        assert.equal(fullFromCore.length, allTools.length);
        assert.ok(fullFromCore.length > CORE_HUMAN_TOOL_NAMES.size);

        const readOnlyResult = filterHumanCatalogByProfile(readOnlyAuthorized, 'core');
        assert.equal(readOnlyResult.length, readOnlyAuthorized.length);
        for (const tool of readOnlyResult) {
          assert.equal(
            HUMAN_WRITE_TOOLS.has(tool.name),
            false,
            `rollback of compact profiles must never expand read-only grant with write tool: ${tool.name}`,
          );
        }

        // Other routes remain active and unaffected.
        const followRes = decideEmployeeThreadFollow(SAMPLE_THREAD_FOLLOW_INPUT);
        assert.deepEqual(followRes, {
          followEmployeeId: 'emp_studio',
          reason: 'single_employee_thread',
        });

        const { deps } = makeExternalDecisionHarness();
        const proposalRes = await createExternalDecisionProposal(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            proposal: {
              external_system: 'mailchimp',
              external_operation: 'send_campaign',
              summary: 'Send Q2 newsletter',
              target_ref: 'mailchimp:campaign_1',
              target_version: 'v1',
              expires_at: '2026-06-01T14:00:00.000Z',
            },
          },
          deps,
        );
        assert.equal(proposalRes.ok, true);
      },
    );
  });

  test('rehearsal 2: DEFT_AGENT_THREAD_FOLLOW=false stops implicit thread follow-ups cleanly while explicit mentions stay unaffected', async () => {
    await withEnv(
      {
        DEFT_MCP_COMPACT_PROFILES: undefined,
        DEFT_AGENT_THREAD_FOLLOW: 'false',
        DEFT_EXTERNAL_DECISION_CARDS: 'true',
      },
      async () => {
        assert.deepEqual(getAgentRolloutFlagsSnapshot(), {
          mcp_compact_profiles: true,
          agent_thread_follow: false,
          external_decision_cards: true,
        });

        // Pure decision function suppresses implicit follow cleanly.
        const pureDecision = decideEmployeeThreadFollow(SAMPLE_THREAD_FOLLOW_INPUT);
        assert.deepEqual(pureDecision, {
          followEmployeeId: null,
          reason: 'thread_follow_disabled',
        });

        // Async resolver short-circuits before any database lookup when disabled.
        const resolvedDecision = await resolveEmployeeThreadFollowTarget({
          orgId: 'org_acme',
          spaceId: 'space_eng',
          parentId: 'msg_root_1',
          actorUserId: 'user_alice',
          content: 'Can you also check staging?',
        });
        assert.deepEqual(resolvedDecision, {
          followEmployeeId: null,
          reason: 'thread_follow_disabled',
        });

        // Explicit mention detection and routing remain completely unaffected.
        assert.equal(
          hasExplicitChatMention({
            content: '<@user_studio|Studio> please check staging',
            mentionedUserIds: ['user_studio'],
          }),
          true,
        );
        const explicitEmployee = resolveMentionHandleDestination({
          handle: '@studio',
          activeEmployees: [{ userId: 'user_studio', name: 'Studio', slug: 'studio' }],
          humanNames: ['Alice'],
          deftyUserId: 'user_defty',
          deftyProviderReady: true,
        });
        assert.equal(explicitEmployee.kind, 'employee');

        // Unbound @claude stays unbound with honest two-path guidance.
        const unboundClaude = resolveMentionHandleDestination({
          handle: 'claude',
          activeEmployees: [],
          humanNames: ['Alice'],
          deftyUserId: 'user_defty',
          deftyProviderReady: true,
        });
        assert.equal(unboundClaude.kind, 'unbound');

        // Other routes remain active and unaffected.
        assert.equal(parseMcpToolProfile('core'), 'core');

        const { deps } = makeExternalDecisionHarness();
        const proposalRes = await createExternalDecisionProposal(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            proposal: {
              external_system: 'mailchimp',
              external_operation: 'send_campaign',
              summary: 'Send Q2 newsletter',
              target_ref: 'mailchimp:campaign_3',
              target_version: 'v1',
              expires_at: '2026-06-01T14:00:00.000Z',
            },
          },
          deps,
        );
        assert.equal(proposalRes.ok, true);
      },
    );
  });

  test('rehearsal 3: DEFT_EXTERNAL_DECISION_CARDS defaults OFF and when disabled refuses new proposals while allowing in-flight decisions to settle', async () => {
    const { deps, advanceMs } = makeExternalDecisionHarness();
    const expiresAt = '2026-06-01T15:00:00.000Z';

    // Step 0: With default env (unset), new proposals are refused immediately.
    await withEnv(
      {
        DEFT_MCP_COMPACT_PROFILES: undefined,
        DEFT_AGENT_THREAD_FOLLOW: undefined,
        DEFT_EXTERNAL_DECISION_CARDS: undefined,
      },
      async () => {
        const defaultBlocked = await createExternalDecisionProposal(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            proposal: {
              external_system: 'mailchimp',
              external_operation: 'send_campaign',
              summary: 'Blocked by default-OFF policy',
              target_ref: 'mailchimp:campaign_default_off',
              target_version: 'v1',
              expires_at: expiresAt,
            },
          },
          deps,
        );
        assert.equal(defaultBlocked.ok, false);
        assert.equal(defaultBlocked.code, 'FEATURE_DISABLED');
      },
    );

    // Step 1: With flag explicitly ON, create three in-flight decisions.
    let inFlightCompleteId = '';
    let inFlightRejectId = '';
    let inFlightInvalidateId = '';
    await withEnv(
      {
        DEFT_EXTERNAL_DECISION_CARDS: 'true',
      },
      async () => {
        const inFlightComplete = await createExternalDecisionProposal(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            proposal: {
              external_system: 'mailchimp',
              external_operation: 'send_campaign',
              summary: 'Send approved Q2 launch email',
              target_ref: 'mailchimp:campaign_42',
              target_version: 'v3',
              audience_hash: 'sha256:audience_v1',
              expires_at: expiresAt,
              idempotency_key: 'rollback-inflight-1',
            },
          },
          deps,
        );
        assert.equal(inFlightComplete.ok, true);
        inFlightCompleteId = inFlightComplete.decision.decision_id;

        const inFlightReject = await createExternalDecisionProposal(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            proposal: {
              external_system: 'mailchimp',
              external_operation: 'send_campaign',
              summary: 'Draft campaign to reject during rollback',
              target_ref: 'mailchimp:campaign_43',
              target_version: 'v1',
              expires_at: expiresAt,
              idempotency_key: 'rollback-inflight-2',
            },
          },
          deps,
        );
        assert.equal(inFlightReject.ok, true);
        inFlightRejectId = inFlightReject.decision.decision_id;

        const inFlightInvalidate = await createExternalDecisionProposal(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            proposal: {
              external_system: 'mailchimp',
              external_operation: 'send_campaign',
              summary: 'Campaign invalidated by upstream revision during rollback',
              target_ref: 'mailchimp:campaign_44',
              target_version: 'v1',
              expires_at: expiresAt,
              idempotency_key: 'rollback-inflight-3',
            },
          },
          deps,
        );
        assert.equal(inFlightInvalidate.ok, true);
        inFlightInvalidateId = inFlightInvalidate.decision.decision_id;
      },
    );

    // Step 2: Turn DEFT_EXTERNAL_DECISION_CARDS back OFF.
    await withEnv(
      {
        DEFT_MCP_COMPACT_PROFILES: undefined,
        DEFT_AGENT_THREAD_FOLLOW: undefined,
        DEFT_EXTERNAL_DECISION_CARDS: 'false',
      },
      async () => {
        assert.deepEqual(getAgentRolloutFlagsSnapshot(), {
          mcp_compact_profiles: true,
          agent_thread_follow: true,
          external_decision_cards: false,
        });

        // New proposals are cleanly refused with FEATURE_DISABLED.
        const blockedProposal = await createExternalDecisionProposal(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            proposal: {
              external_system: 'mailchimp',
              external_operation: 'send_campaign',
              summary: 'New campaign blocked during rollback',
              target_ref: 'mailchimp:campaign_99',
              target_version: 'v1',
              expires_at: expiresAt,
            },
          },
          deps,
        );
        assert.equal(blockedProposal.ok, false);
        assert.equal(blockedProposal.code, 'FEATURE_DISABLED');
        assert.equal(
          blockedProposal.reason,
          'External decision cards are disabled by workspace operator configuration.',
        );
        assert.equal(
          blockedProposal.error,
          'External decision cards are disabled by workspace operator configuration.',
        );

        // MCP tool wrapper surfaces FEATURE_DISABLED cleanly as well.
        const toolResult = await requestExternalDecisionTool(
          {
            external_system: 'mailchimp',
            external_operation: 'send_campaign',
            summary: 'New campaign via MCP blocked during rollback',
            target_ref: 'mailchimp:campaign_100',
            target_version: 'v1',
            expires_at: expiresAt,
          },
          {
            org_id: 'org_acme',
            employee_id: 'emp_marketing',
            employee_slug: 'marketing-agent',
            trust_level: 'standard',
          },
          deps,
        );
        assert.equal(toolResult.isError, true);
        const parsedToolError = JSON.parse(toolResult.content[0]!.text) as {
          ok: boolean;
          code: string;
          error: string;
        };
        assert.equal(parsedToolError.ok, false);
        assert.equal(parsedToolError.code, 'FEATURE_DISABLED');

        // Prior in-flight decision completes authorize -> report -> verify cleanly.
        advanceMs(5 * 60_000);
        const authorized = await authorizeExternalDecision(
          {
            orgId: 'org_acme',
            decisionId: inFlightCompleteId,
            actorUserId: 'user_reviewer',
            liveSnapshot: {
              target_ref: 'mailchimp:campaign_42',
              target_version: 'v3',
              audience_hash: 'sha256:audience_v1',
            },
          },
          deps,
        );
        assert.equal(authorized.ok, true);
        assert.equal(authorized.state, 'authorized');

        advanceMs(2 * 60_000);
        const reported = await reportExternalDecisionOutcome(
          {
            orgId: 'org_acme',
            employeeId: 'emp_marketing',
            employeeSlug: 'marketing-agent',
            report: {
              decision_id: inFlightCompleteId,
              outcome_status: 'reported',
              external_id: 'mc_send_777',
              detail: 'Sent after authorization during rollback window.',
              live_snapshot: {
                target_ref: 'mailchimp:campaign_42',
                target_version: 'v3',
                audience_hash: 'sha256:audience_v1',
              },
            },
          },
          deps,
        );
        assert.equal(reported.ok, true);
        assert.equal(reported.state, 'reported');

        advanceMs(2 * 60_000);
        const verified = await verifyExternalDecisionOutcome(
          {
            orgId: 'org_acme',
            decisionId: inFlightCompleteId,
            verifiedByUserId: 'user_operator',
            verificationSource: 'mailchimp_delivery_log',
            verificationNote: 'Confirmed send receipt during rollback.',
          },
          deps,
        );
        assert.equal(verified.ok, true);
        assert.equal(verified.state, 'verified');
        assert.equal(verified.verified, true);

        // Prior in-flight decision can also be rejected cleanly.
        const rejected = await rejectExternalDecision(
          {
            orgId: 'org_acme',
            decisionId: inFlightRejectId,
            actorUserId: 'user_reviewer',
            reason: 'Holding send until next week.',
          },
          deps,
        );
        assert.equal(rejected.ok, true);
        assert.equal(rejected.state, 'rejected');

        // Upstream invalidation of open decisions also keeps working cleanly.
        const invalidated = await invalidateExternalDecisionsForTarget(
          {
            orgId: 'org_acme',
            targetRef: 'mailchimp:campaign_44',
            currentVersion: 'v2',
          },
          deps,
        );
        assert.equal(invalidated.ok, true);
        assert.equal(invalidated.invalidated_count, 1);
        assert.equal(invalidated.invalidated[0]?.decision_id, inFlightInvalidateId);

        // Other routes remain active and unaffected.
        assert.equal(parseMcpToolProfile('core'), 'core');
        assert.deepEqual(decideEmployeeThreadFollow(SAMPLE_THREAD_FOLLOW_INPUT), {
          followEmployeeId: 'emp_studio',
          reason: 'single_employee_thread',
        });
      },
    );
  });

  test('regression: non-Defty @handle mentions (including sentence-final punctuation) suppress implicit Defty thread follow-up', async () => {
    const now = new Date('2026-06-01T12:05:00.000Z');
    const recentDeftyAt = new Date('2026-06-01T12:04:00.000Z');

    // Plain @claude / @chatgpt addresses another handle (including sentence-final punctuation); @defty / @agent / emails / code do not.
    assert.equal(hasExplicitNonDeftyHandleMention('@claude please review this brief'), true);
    assert.equal(hasExplicitNonDeftyHandleMention('Please check this @claude.'), true);
    assert.equal(hasExplicitNonDeftyHandleMention('hey @chatgpt summarize this'), true);
    assert.equal(hasExplicitNonDeftyHandleMention('@defty please help'), false);
    assert.equal(hasExplicitNonDeftyHandleMention('Please check this @defty.'), false);
    assert.equal(hasExplicitNonDeftyHandleMention('email ops@claude.ai about it'), false);
    assert.equal(hasExplicitNonDeftyHandleMention('check `@claude` in code'), false);

    const loadContext = async () => ({
      deftyUserId: 'user_defty',
      authorIsHuman: true,
      latest: { userId: 'user_defty', createdAt: recentDeftyAt },
      pending: null,
      participantFirstNames: ['Alex'],
    });

    // Unaddressed follow-up inside a recent Defty thread still follows normally.
    const unaddressedFollow = await shouldFollowThread(
      {
        orgId: 'org_acme',
        spaceId: 'space_gen',
        triggerMessageId: 'msg_2',
        spaceType: 'public',
        parentId: 'msg_1',
        authorId: 'user_alex',
        content: 'Can you expand bullet 2?',
        mentionsHuman: false,
      },
      { loadContext, now: () => now },
    );
    assert.equal(unaddressedFollow, true);

    // Explicitly addressing @claude (including sentence-final "@claude.") MUST NOT wake Defty via implicit follow-up!
    const nonDeftyFollow = await shouldFollowThread(
      {
        orgId: 'org_acme',
        spaceId: 'space_gen',
        triggerMessageId: 'msg_3',
        spaceType: 'public',
        parentId: 'msg_1',
        authorId: 'user_alex',
        content: '@claude can you check this instead?',
        mentionsHuman: false,
      },
      { loadContext, now: () => now },
    );
    assert.equal(nonDeftyFollow, false);

    const trailingPeriodFollow = await shouldFollowThread(
      {
        orgId: 'org_acme',
        spaceId: 'space_gen',
        triggerMessageId: 'msg_4',
        spaceType: 'public',
        parentId: 'msg_1',
        authorId: 'user_alex',
        content: 'Please check this @claude.',
        mentionsHuman: false,
      },
      { loadContext, now: () => now },
    );
    assert.equal(trailingPeriodFollow, false);

    // Verify defty-wake.ts suppresses implicit follow-up for non-Defty handles and has zero handle_routes references.
    const fs = await import('node:fs');
    const deftyWakeSource = fs.readFileSync(
      new URL('../src/lib/defty-wake.ts', import.meta.url),
      'utf8',
    );
    assert.match(
      deftyWakeSource,
      /if\s*\(hasExplicitNonDeftyHandleMention\(input\.content\)\)\s*return none;/,
      'planDeftyWake must suppress implicit thread follow-up for explicitly addressed non-Defty handles',
    );
    assert.doesNotMatch(
      deftyWakeSource,
      /handle_routes|isHandleRouteAliasesEnabled|modelRouteOverride|routedHandle/,
      'defty-wake.ts must not contain legacy handle-route routing code',
    );
  });
});
