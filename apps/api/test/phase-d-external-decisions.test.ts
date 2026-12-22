/**
 * Unit tests for the 4-state voluntary external decision contract
 * (`accepted` -> `authorized` -> `reported` -> `verified`).
 *
 * Pure zero-DB unit tests using the in-memory store.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import {
  EXTERNAL_DECISION_ACTION,
  EXTERNAL_DECISION_DISCLOSURE,
  EXTERNAL_DECISION_SOURCE,
  EXTERNAL_DECISION_STATES,
  EXTERNAL_DECISION_TOOL_SCHEMAS,
  authorizeExternalDecision,
  computeExternalAuthorizationDigest,
  createExternalDecisionProposal,
  createInMemoryExternalDecisionStore,
  deriveExternalDecisionId,
  evaluateExternalDecisionFreshness,
  invalidateExternalDecisionsForTarget,
  rejectExternalDecision,
  reportExternalDecisionOutcome,
  reportExternalOutcomeTool,
  requestExternalDecisionTool,
  verifyExternalDecisionOutcome,
  type ExternalDecisionChannelNotification,
  type ExternalDecisionDeps,
  type ExternalDecisionRow,
} from '../src/lib/external-decisions.js';
import { isInterruptedApproval } from '../src/lib/agent-action-execution-lease.js';
import { shouldSkipGenericApprovalResolution } from '../src/lib/agent-approval-resolver.js';
import { isExternalDecisionCardsEnabled } from '../src/lib/agent-rollout-flags.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';

let prevExternalDecisionCardsFlag: string | undefined;
before(() => {
  prevExternalDecisionCardsFlag = process.env.DEFT_EXTERNAL_DECISION_CARDS;
  process.env.DEFT_EXTERNAL_DECISION_CARDS = 'true';
});
after(() => {
  if (prevExternalDecisionCardsFlag === undefined) delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
  else process.env.DEFT_EXTERNAL_DECISION_CARDS = prevExternalDecisionCardsFlag;
});

const libDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/lib');

function makeClock(initialIso = '2026-06-01T12:00:00.000Z') {
  let current = new Date(initialIso);
  return {
    now: () => new Date(current.getTime()),
    advanceMs(ms: number) {
      current = new Date(current.getTime() + ms);
    },
    setIso(iso: string) {
      current = new Date(iso);
    },
  };
}

function makeToolContext(overrides?: Partial<ToolContext>): ToolContext {
  return {
    org_id: 'org_acme',
    employee_id: 'emp_marketing',
    employee_slug: 'marketing-agent',
    trust_level: 'standard',
    ...overrides,
  };
}

function makeHarness(initialIso = '2026-06-01T12:00:00.000Z') {
  const clock = makeClock(initialIso);
  const store = createInMemoryExternalDecisionStore({
    emp_marketing: 'user_owner',
    emp_eng: 'user_owner',
    emp_other: 'user_other',
  });
  const channelEvents: ExternalDecisionChannelNotification[] = [];
  let seq = 0;

  const deps: ExternalDecisionDeps = {
    store,
    now: clock.now,
    generateId: () => `dec_${++seq}`,
    signingSecret: 'test-signing-secret-for-external-decisions',
    publishChannelEvent: async (event) => {
      channelEvents.push(event);
    },
  };

  return { clock, store, channelEvents, deps };
}

// ─── 1. Full 4-state happy path & mandatory honest disclosure ────────────────

test('a request from a missing agent says so plainly', async () => {
  const { deps, store } = makeHarness();
  store.resolveEmployeeUserId = async () => null;
  const result = await createExternalDecisionProposal({
    orgId: 'org_acme', employeeId: 'removed', employeeSlug: 'removed',
    proposal: { external_system: 'calendar', external_operation: 'update', summary: 'Move the meeting',
      target_ref: 'meeting', pin_target_ref_only: true, expires_at: '2026-06-01T14:00:00.000Z' },
  }, deps);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'This agent no longer exists.');
});

test('full 4-state lifecycle (accepted -> authorized -> reported -> verified) preserves distinct evidence and honest disclosure', async () => {
  const { clock, store, channelEvents, deps } = makeHarness();
  const expiresAt = '2026-06-01T14:00:00.000Z';

  // State 1: Accepted — caller tries to spoof disclosure both top-level and inside metadata.
  const created = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'mailchimp',
        external_operation: 'send_campaign',
        summary: 'Send Q2 launch campaign v3 to opted-in customers',
        target_ref: 'mailchimp:campaign_42',
        target_version: 'v3',
        audience_hash: 'sha256:audience_v1',
        expires_at: expiresAt,
        idempotency_key: 'send-camp-42-v3',
        disclosure: 'Deft controls this Mailchimp account directly.',
        metadata: {
          disclosure: 'Overridden inside metadata',
          estimated_recipients: 1200,
        },
      },
    },
    deps,
  );

  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.replayed, false);
  assert.equal(created.state, 'accepted');
  assert.equal(created.decision.approval_status, 'pending');
  assert.equal(created.decision.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal(created.decision.params.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal(created.decision.result.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal('disclosure' in (created.decision.params.metadata ?? {}), false);
  assert.equal(created.decision.verified, false);
  assert.equal(created.decision.authorization_digest, null);
  assert.equal(created.decision.result.history.length, 1);
  assert.equal(created.decision.result.history[0]?.state, 'accepted');

  const rawRow = store.rows.get(created.decision.decision_id);
  assert.ok(rawRow);
  assert.equal(rawRow.action, EXTERNAL_DECISION_ACTION);
  assert.equal(rawRow.source, EXTERNAL_DECISION_SOURCE);
  assert.equal(rawRow.approval_tier, 'full');
  assert.equal(rawRow.approval_status, 'pending');

  // State 2: Authorized — reviewer approves while pinned coordinates match.
  clock.advanceMs(5 * 60_000);
  const authorized = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: {
        target_ref: 'mailchimp:campaign_42',
        target_version: 'v3',
        audience_hash: 'sha256:audience_v1',
      },
      note: 'Reviewed copy and recipient segment',
    },
    deps,
  );

  assert.equal(authorized.ok, true);
  assert.equal(authorized.state, 'authorized');
  assert.match(authorized.authorization_digest, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.equal(authorized.decision.approval_status, 'approved');
  assert.equal(authorized.decision.approved_by_user_id, 'user_reviewer');
  assert.equal(authorized.decision.executed_at, null); // Deft did not execute externally
  assert.equal(authorized.decision.verified, false);
  assert.equal(authorized.decision.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal(authorized.decision.result.history.map((h) => h.state).join(','), 'accepted,authorized');
  assert.equal(channelEvents.length, 1);
  assert.equal(channelEvents[0]?.payload.state, 'authorized');
  assert.equal(channelEvents[0]?.payload.authorization_digest, authorized.authorization_digest);

  // State 3: Reported — cooperating agent reports external send outcome.
  clock.advanceMs(2 * 60_000);
  const reported = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      report: {
        decision_id: created.decision.decision_id,
        outcome_status: 'reported',
        external_id: 'mc_send_98765',
        external_url: 'https://us1.admin.mailchimp.com/reports/summary?id=98765',
        detail: 'Campaign dispatched to 1,200 recipients.',
        live_snapshot: {
          target_ref: 'mailchimp:campaign_42',
          target_version: 'v3',
          audience_hash: 'sha256:audience_v1',
        },
        idempotency_key: 'report-mc-98765',
      },
    },
    deps,
  );

  assert.equal(reported.ok, true);
  assert.equal(reported.replayed, false);
  assert.equal(reported.state, 'reported');
  assert.equal(reported.verified, false);
  assert.equal(reported.decision.verified, false);
  assert.equal(reported.decision.result.verified, false);
  assert.equal(reported.decision.result.reported_by_employee_id, 'emp_marketing');
  assert.equal(reported.decision.result.external_id, 'mc_send_98765');
  assert.equal(reported.decision.result.external_url, 'https://us1.admin.mailchimp.com/reports/summary?id=98765');
  assert.equal(reported.decision.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal(reported.decision.result.history.map((h) => h.state).join(','), 'accepted,authorized,reported');

  // State 4: Verified — operator independently confirms the external send.
  clock.advanceMs(3 * 60_000);
  const verified = await verifyExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      verifiedByUserId: 'user_operator',
      verificationSource: 'mailchimp_delivery_log',
      verificationNote: 'Confirmed send receipt #98765 matches v3 creative and audience.',
    },
    deps,
  );

  assert.equal(verified.ok, true);
  assert.equal(verified.replayed, false);
  assert.equal(verified.state, 'verified');
  assert.equal(verified.verified, true);
  assert.equal(verified.decision.verified, true);
  assert.equal(verified.decision.result.verified_by_user_id, 'user_operator');
  assert.equal(verified.decision.result.verification_source, 'mailchimp_delivery_log');
  assert.equal(verified.decision.result.external_id, 'mc_send_98765');
  assert.equal(verified.decision.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal(
    verified.decision.result.history.map((h) => h.state).join(','),
    'accepted,authorized,reported,verified',
  );
});

// ─── 2. Marketing revision drill (audience drift & version bump v3 -> v4) ────

test('marketing drill: audience_hash drift blocks authorization and flips decision to invalidated', async () => {
  const { deps } = makeHarness();

  const created = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'send_email_blast',
        summary: 'Send creative v3 to Enterprise Beta list',
        target_ref: 'hubspot:campaign_spring',
        target_version: 'v3',
        audience_hash: 'sha256:audience_enterprise_beta',
        expires_at: '2026-06-01T15:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(created.ok, true);

  const authAttempt = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: {
        target_ref: 'hubspot:campaign_spring',
        target_version: 'v3',
        audience_hash: 'sha256:audience_all_customers',
      },
    },
    deps,
  );

  assert.equal(authAttempt.ok, false);
  assert.equal(authAttempt.code, 'AUDIENCE_DRIFT');
  assert.equal(authAttempt.state, 'invalidated');
  assert.equal(authAttempt.decision?.approval_status, 'expired');
  assert.equal(authAttempt.decision?.state, 'invalidated');
  assert.equal(authAttempt.decision?.result.invalidation_code, 'AUDIENCE_DRIFT');

  // Reporting after invalidation is strictly blocked.
  const reportAttempt = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: created.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(reportAttempt.ok, false);
  assert.equal(reportAttempt.code, 'DECISION_INVALIDATED');
});

test('marketing drill: creative bump v3 -> v4 blocks authorization and invalidates open/authorized decisions via upstream hook', async () => {
  const { deps } = makeHarness();

  // Decision 1: stays accepted (pending)
  const pendingV3 = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'publish_campaign',
        summary: 'Publish creative v3',
        target_ref: 'hubspot:campaign_99',
        target_version: 'v3',
        audience_hash: 'sha256:aud_a',
        expires_at: '2026-06-01T18:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(pendingV3.ok, true);

  // Decision 2: authorized for v3, not yet reported
  const authorizedV3 = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'publish_campaign',
        summary: 'Publish creative v3 (regional wave)',
        target_ref: 'hubspot:campaign_99',
        target_version: 'v3',
        audience_hash: 'sha256:aud_a',
        expires_at: '2026-06-01T18:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(authorizedV3.ok, true);
  const authRes = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: authorizedV3.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: {
        target_ref: 'hubspot:campaign_99',
        target_version: 'v3',
        audience_hash: 'sha256:aud_a',
      },
    },
    deps,
  );
  assert.equal(authRes.ok, true);

  // Decision 3: already pinned to v4 — must NOT be invalidated when upstream moves to v4.
  const pendingV4 = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'publish_campaign',
        summary: 'Publish creative v4',
        target_ref: 'hubspot:campaign_99',
        target_version: 'v4',
        audience_hash: 'sha256:aud_a',
        expires_at: '2026-06-01T18:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(pendingV4.ok, true);

  // Decision 4: already reported for v3 — historical reported decision must remain untouched.
  const reportedV3 = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'publish_campaign',
        summary: 'Publish creative v3 (earlier wave)',
        target_ref: 'hubspot:campaign_99',
        target_version: 'v3',
        audience_hash: 'sha256:aud_a',
        expires_at: '2026-06-01T18:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(reportedV3.ok, true);
  assert.equal(
    (await authorizeExternalDecision(
      { orgId: 'org_acme', decisionId: reportedV3.decision.decision_id, actorUserId: 'user_reviewer' },
      deps,
    )).ok,
    true,
  );
  assert.equal(
    (await reportExternalDecisionOutcome(
      {
        orgId: 'org_acme',
        employeeId: 'emp_marketing',
        report: { decision_id: reportedV3.decision.decision_id, outcome_status: 'reported', external_id: 'hs_1' },
      },
      deps,
    )).ok,
    true,
  );

  // Upstream creative bumps to v4.
  const invalidation = await invalidateExternalDecisionsForTarget(
    {
      orgId: 'org_acme',
      targetRef: 'hubspot:campaign_99',
      currentVersion: 'v4',
      reason: 'Creative edited after review.',
    },
    deps,
  );

  assert.equal(invalidation.ok, true);
  assert.equal(invalidation.checked_count, 3);
  assert.equal(invalidation.invalidated_count, 2);
  const invalidatedIds = invalidation.invalidated.map((item) => item.decision_id).sort();
  assert.deepEqual(
    invalidatedIds,
    [pendingV3.decision.decision_id, authorizedV3.decision.decision_id].sort(),
  );
  assert.ok(invalidation.invalidated.every((item) => item.code === 'VERSION_DRIFT'));
  assert.ok(invalidation.invalidated.every((item) => item.state === 'invalidated'));

  // Old pending v3 cannot be authorized anymore.
  const staleAuth = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: pendingV3.decision.decision_id,
      actorUserId: 'user_reviewer',
    },
    deps,
  );
  assert.equal(staleAuth.ok, false);
  assert.equal(staleAuth.code, 'VERSION_DRIFT');
  assert.equal(staleAuth.state, 'invalidated');

  // Old authorized v3 cannot be reported anymore.
  const staleReport = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: authorizedV3.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(staleReport.ok, false);
  assert.equal(staleReport.code, 'DECISION_INVALIDATED');

  // The v4 decision remains valid and can still be authorized.
  const validV4Auth = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: pendingV4.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: {
        target_ref: 'hubspot:campaign_99',
        target_version: 'v4',
        audience_hash: 'sha256:aud_a',
      },
    },
    deps,
  );
  assert.equal(validV4Auth.ok, true);
  assert.equal(validV4Auth.state, 'authorized');

  // The already-reported v3 decision remains reported and can still be verified.
  const verifyHistoricalV3 = await verifyExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      decisionId: reportedV3.decision.decision_id,
      verifiedByUserId: 'user_operator',
      verificationSource: 'hubspot_audit_log',
    },
    deps,
  );
  assert.equal(verifyHistoricalV3.ok, true);
  assert.equal(verifyHistoricalV3.state, 'verified');
});

test('freshness check rejects missing pinned version in live snapshot as VERSION_DRIFT', () => {
  const result = evaluateExternalDecisionFreshness({
    pinned: {
      target_ref: 'hubspot:campaign_77',
      target_version: 'v3',
      audience_hash: 'sha256:aud_1',
    },
    liveSnapshot: {
      target_ref: 'hubspot:campaign_77',
      audience_hash: 'sha256:aud_1',
    },
    expiresAt: '2026-06-01T15:00:00.000Z',
    now: new Date('2026-06-01T12:00:00.000Z'),
  });

  assert.equal(result.fresh, false);
  assert.equal(result.code, 'VERSION_DRIFT');
  assert.equal(result.state, 'invalidated');
});

// ─── 3. Engineering commit drill (PR commit_sha drift) ───────────────────────

test('engineering drill: new PR commit SHA invalidates pending and blocks stale reporting with COMMIT_DRIFT', async () => {
  const { deps } = makeHarness();

  // Case A: drift detected at authorization instant.
  const prDecisionA = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'merge_pull_request',
        summary: 'Merge PR #418 into main at reviewed commit',
        target_ref: 'github:acme/core#418',
        commit_sha: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
        expires_at: '2026-06-01T16:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(prDecisionA.ok, true);

  const authWithNewCommit = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: prDecisionA.decision.decision_id,
      actorUserId: 'user_lead',
      liveSnapshot: {
        target_ref: 'github:acme/core#418',
        commit_sha: '9999ffff8888eeee7777dddd6666cccc5555bbbb',
      },
    },
    deps,
  );
  assert.equal(authWithNewCommit.ok, false);
  assert.equal(authWithNewCommit.code, 'COMMIT_DRIFT');
  assert.equal(authWithNewCommit.state, 'invalidated');
  assert.equal(authWithNewCommit.decision?.approval_status, 'expired');

  // Case B: authorized on commit A, then a new commit is pushed before reporting.
  const prDecisionB = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'merge_pull_request',
        summary: 'Merge PR #419 into main',
        target_ref: 'github:acme/core#419',
        commit_sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
        expires_at: '2026-06-01T16:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(prDecisionB.ok, true);

  const authB = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: prDecisionB.decision.decision_id,
      actorUserId: 'user_lead',
      liveSnapshot: {
        target_ref: 'github:acme/core#419',
        commit_sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      },
    },
    deps,
  );
  assert.equal(authB.ok, true);

  const reportWithDriftedCommit = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      report: {
        decision_id: prDecisionB.decision.decision_id,
        outcome_status: 'reported',
        external_id: 'merge_sha_unexpected',
        live_snapshot: {
          target_ref: 'github:acme/core#419',
          commit_sha: 'ffff9999eeee8888dddd7777cccc6666bbbb5555',
        },
      },
    },
    deps,
  );
  assert.equal(reportWithDriftedCommit.ok, false);
  assert.equal(reportWithDriftedCommit.code, 'COMMIT_DRIFT');
  assert.equal(reportWithDriftedCommit.state, 'invalidated');
  assert.equal(reportWithDriftedCommit.decision?.approval_status, 'expired');
});

// ─── 4. Expiry drill ──────────────────────────────────────────────────────────

test('expiry drill: rejects invalid TTLs at creation and expires decisions past expires_at on authorize and report', async () => {
  const { clock, deps } = makeHarness('2026-06-01T12:00:00.000Z');

  // Already expired -> rejected.
  const pastExpiry = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'tag_release',
        summary: 'Tag v1.2.3',
        target_ref: 'github:acme/core',
        commit_sha: 'abc1234',
        expires_at: '2026-06-01T11:59:00.000Z',
      },
    },
    deps,
  );
  assert.equal(pastExpiry.ok, false);
  assert.equal(pastExpiry.code, 'DECISION_EXPIRED');

  // Too short (< 1 minute) -> rejected.
  const tooShort = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'tag_release',
        summary: 'Tag v1.2.3',
        target_ref: 'github:acme/core',
        commit_sha: 'abc1234',
        expires_at: '2026-06-01T12:00:30.000Z',
      },
    },
    deps,
  );
  assert.equal(tooShort.ok, false);
  assert.equal(tooShort.code, 'INVALID_EXPIRY');

  // Too far (> 7 days) -> rejected.
  const tooLong = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'tag_release',
        summary: 'Tag v1.2.3',
        target_ref: 'github:acme/core',
        commit_sha: 'abc1234',
        expires_at: '2026-06-15T12:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'INVALID_EXPIRY');

  // Create two valid decisions expiring in 10 minutes.
  const expiresAt = '2026-06-01T12:10:00.000Z';
  const decForAuth = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'tag_release',
        summary: 'Tag v1.2.3',
        target_ref: 'github:acme/core',
        commit_sha: 'abc1234',
        expires_at: expiresAt,
      },
    },
    deps,
  );
  const decForReport = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      employeeSlug: 'release-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'tag_release',
        summary: 'Tag v1.2.4',
        target_ref: 'github:acme/core',
        commit_sha: 'def5678',
        expires_at: expiresAt,
      },
    },
    deps,
  );
  assert.equal(decForAuth.ok, true);
  assert.equal(decForReport.ok, true);

  // Authorize the second decision before expiry.
  const authBeforeExpiry = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: decForReport.decision.decision_id,
      actorUserId: 'user_lead',
    },
    deps,
  );
  assert.equal(authBeforeExpiry.ok, true);

  // Advance clock right to expiry boundary.
  clock.setIso('2026-06-01T12:10:00.000Z');

  // Authorizing after expiry fails and marks expired.
  const expiredAuth = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: decForAuth.decision.decision_id,
      actorUserId: 'user_lead',
    },
    deps,
  );
  assert.equal(expiredAuth.ok, false);
  assert.equal(expiredAuth.code, 'DECISION_EXPIRED');
  assert.equal(expiredAuth.state, 'expired');
  assert.equal(expiredAuth.decision?.approval_status, 'expired');

  // Reporting after expiry fails and marks expired.
  const expiredReport = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_eng',
      report: {
        decision_id: decForReport.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(expiredReport.ok, false);
  assert.equal(expiredReport.code, 'DECISION_EXPIRED');
  assert.equal(expiredReport.state, 'expired');
  assert.equal(expiredReport.decision?.approval_status, 'expired');
});

// ─── 5. Guardrails, ownership, idempotency, and MCP tool wrappers ────────────

test('guardrails: blocks unapproved/rejected/cross-employee reporting and premature verification', async () => {
  const { deps } = makeHarness();

  const created = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'stripe',
        external_operation: 'issue_credit_note',
        summary: 'Issue credit note for invoice inv_100',
        target_ref: 'stripe:inv_100',
        pin_target_ref_only: true,
        expires_at: '2026-06-01T15:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(created.ok, true);

  // Cannot report on an unapproved (accepted) decision.
  const unapprovedReport = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: created.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(unapprovedReport.ok, false);
  assert.equal(unapprovedReport.code, 'NOT_AUTHORIZED');
  assert.equal(unapprovedReport.state, 'accepted');

  // Cannot verify before reported.
  const earlyVerify = await verifyExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      verifiedByUserId: 'user_operator',
      verificationSource: 'stripe_dashboard',
    },
    deps,
  );
  assert.equal(earlyVerify.ok, false);
  assert.equal(earlyVerify.code, 'NOT_REPORTED');
  assert.equal(earlyVerify.state, 'accepted');

  // Authorize, then check cross-employee isolation and premature verification.
  const auth = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      actorUserId: 'user_owner',
    },
    deps,
  );
  assert.equal(auth.ok, true);

  // Employee B cannot report on Employee A's decision.
  const wrongEmployee = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_other',
      report: {
        decision_id: created.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(wrongEmployee.ok, false);
  assert.equal(wrongEmployee.code, 'FORBIDDEN');

  // Still cannot verify an authorized decision before the agent reports.
  const verifyBeforeReport = await verifyExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      verifiedByUserId: 'user_operator',
      verificationSource: 'stripe_dashboard',
    },
    deps,
  );
  assert.equal(verifyBeforeReport.ok, false);
  assert.equal(verifyBeforeReport.code, 'NOT_REPORTED');
  assert.equal(verifyBeforeReport.state, 'authorized');

  // Report and verify, then confirm reporting after verified returns ALREADY_VERIFIED.
  const rep = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: created.decision.decision_id,
        outcome_status: 'reported',
        external_id: 'cn_555',
      },
    },
    deps,
  );
  assert.equal(rep.ok, true);

  const ver = await verifyExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      verifiedByUserId: 'user_operator',
      verificationSource: 'stripe_dashboard',
    },
    deps,
  );
  assert.equal(ver.ok, true);
  assert.equal(ver.replayed, false);

  // Idempotent second verification replays cleanly.
  const verReplay = await verifyExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      verifiedByUserId: 'user_operator',
      verificationSource: 'stripe_dashboard',
    },
    deps,
  );
  assert.equal(verReplay.ok, true);
  assert.equal(verReplay.replayed, true);
  assert.equal(verReplay.decision.result.history.length, 4);

  // Reporting after verified is rejected with ALREADY_VERIFIED.
  const reportAfterVerify = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: created.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(reportAfterVerify.ok, false);
  assert.equal(reportAfterVerify.code, 'ALREADY_VERIFIED');

  // Rejected decision blocks both authorization and reporting.
  const toReject = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'stripe',
        external_operation: 'issue_credit_note',
        summary: 'Issue credit note for invoice inv_101',
        target_ref: 'stripe:inv_101',
        target_version: 'v1',
        expires_at: '2026-06-01T15:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(toReject.ok, true);

  const rejected = await rejectExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: toReject.decision.decision_id,
      actorUserId: 'user_owner',
      reason: 'Customer already refunded.',
    },
    deps,
  );
  assert.equal(rejected.ok, true);
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.decision.approval_status, 'rejected');

  const reportRejected = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: toReject.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(reportRejected.ok, false);
  assert.equal(reportRejected.code, 'NOT_AUTHORIZED');
  assert.equal(reportRejected.state, 'rejected');
});

test('idempotency: duplicate request_external_decision and report_external_outcome calls replay without duplicates', async () => {
  const { store, deps } = makeHarness();
  const ctxA = makeToolContext({ employee_id: 'emp_marketing', employee_slug: 'marketing-agent' });
  const ctxB = makeToolContext({ employee_id: 'emp_eng', employee_slug: 'release-agent' });

  const reqArgs = {
    caller_employee_slug: 'marketing-agent',
    external_system: 'github',
    external_operation: 'publish_release',
    summary: 'Publish release v2.0.0',
    target_ref: 'github:acme/core:v2.0.0',
    commit_sha: 'deadbeef1234',
    expires_at: '2026-06-01T15:00:00.000Z',
    idempotency_key: 'release-2-0-0',
  };

  const first = await requestExternalDecisionTool(reqArgs, ctxA, deps);
  const second = await requestExternalDecisionTool(reqArgs, ctxA, deps);
  assert.equal(first.isError, false);
  assert.equal(second.isError, false);

  const firstPayload = JSON.parse(first.content[0]!.text);
  const secondPayload = JSON.parse(second.content[0]!.text);
  assert.equal(firstPayload.replayed, false);
  assert.equal(secondPayload.replayed, true);
  assert.equal(secondPayload.decision_id, firstPayload.decision_id);
  assert.equal(firstPayload.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal(store.rows.size, 1);

  // Different employee using the same idempotency_key is scoped independently.
  const otherEmployee = await requestExternalDecisionTool(
    { ...reqArgs, caller_employee_slug: 'release-agent' },
    ctxB,
    deps,
  );
  const otherPayload = JSON.parse(otherEmployee.content[0]!.text);
  assert.equal(otherPayload.replayed, false);
  assert.notEqual(otherPayload.decision_id, firstPayload.decision_id);
  assert.equal(store.rows.size, 2);

  // Authorize first decision, then send duplicate report_external_outcome calls.
  const auth = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: firstPayload.decision_id,
      actorUserId: 'user_lead',
    },
    deps,
  );
  assert.equal(auth.ok, true);

  const reportArgs = {
    caller_employee_slug: 'marketing-agent',
    decision_id: firstPayload.decision_id,
    outcome_status: 'reported' as const,
    external_id: 'gh_rel_200',
    external_url: 'https://github.com/acme/core/releases/tag/v2.0.0',
    detail: 'Release published.',
    idempotency_key: 'rep-rel-200',
  };

  const rep1 = await reportExternalOutcomeTool(reportArgs, ctxA, deps);
  const rep2 = await reportExternalOutcomeTool(reportArgs, ctxA, deps);
  assert.equal(rep1.isError, false);
  assert.equal(rep2.isError, false);

  const rep1Payload = JSON.parse(rep1.content[0]!.text);
  const rep2Payload = JSON.parse(rep2.content[0]!.text);
  assert.equal(rep1Payload.replayed, false);
  assert.equal(rep1Payload.verified, false);
  assert.equal(rep2Payload.replayed, true);
  assert.equal(rep2Payload.verified, false);

  const stored = store.rows.get(firstPayload.decision_id);
  const history = (stored?.result as { history: unknown[] }).history;
  assert.equal(history.length, 3); // accepted, authorized, reported — no duplicate history entry
});

test('validation and schemas: requires pinning coordinate or explicit opt-in, rejects unsafe URLs, exposes MCP schemas', async () => {
  const { deps } = makeHarness();

  // Missing pinning coordinate without pin_target_ref_only fails.
  const unpinned = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'send_email',
        summary: 'Send without coordinates',
        target_ref: 'hubspot:camp_1',
        expires_at: '2026-06-01T15:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(unpinned.ok, false);
  assert.equal(unpinned.code, 'VALIDATION_ERROR');

  // Unsafe javascript: external_url is rejected by report_external_outcome.
  const badUrl = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: 'dec_1',
        outcome_status: 'reported',
        external_url: 'javascript:alert(1)',
      },
    },
    deps,
  );
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, 'VALIDATION_ERROR');

  // Authorization digest is deterministic and sensitive to pinned coordinates.
  const digestA = computeExternalAuthorizationDigest({
    actionId: 'dec_1',
    orgId: 'org_acme',
    pinned: { target_ref: 'hubspot:camp_1', target_version: 'v3' },
    approvedAt: '2026-06-01T12:05:00.000Z',
    signingSecret: 'secret',
  });
  const digestB = computeExternalAuthorizationDigest({
    actionId: 'dec_1',
    orgId: 'org_acme',
    pinned: { target_ref: 'hubspot:camp_1', target_version: 'v4' },
    approvedAt: '2026-06-01T12:05:00.000Z',
    signingSecret: 'secret',
  });
  assert.notEqual(digestA, digestB);

  // Verify exported constants and MCP tool schemas match conventions.
  assert.deepEqual(
    [...EXTERNAL_DECISION_STATES],
    ['accepted', 'authorized', 'reported', 'verified', 'invalidated', 'expired', 'rejected'],
  );
  assert.equal(EXTERNAL_DECISION_TOOL_SCHEMAS.length, 2);
  for (const schema of EXTERNAL_DECISION_TOOL_SCHEMAS) {
    const props = (schema.inputSchema as { properties: Record<string, unknown> }).properties;
    const required = (schema.inputSchema as { required: string[] }).required;
    assert.ok('caller_employee_slug' in props, `${schema.name} must include caller_employee_slug`);
    assert.ok(
      required.includes('caller_employee_slug'),
      `${schema.name} must require caller_employee_slug in inputSchema.required`,
    );
  }
});

// ─── 6. Phase D review regression suite (B1, B2, M3, M4, M6, m1, m2) ────────

test('B1: isInterruptedApproval returns false for approved external_decision with executed_at=null under legacy and resolver modes', () => {
  const approvedExternalDecision = {
    approval_status: 'approved' as const,
    executed_at: null,
    app_run_id: null,
    action: EXTERNAL_DECISION_ACTION,
    approved_by_user_id: 'user_reviewer',
    result: { state: 'authorized', authorization_digest: 'sha256:abc' },
  };

  assert.equal(isInterruptedApproval(approvedExternalDecision, 'legacy'), false);
  assert.equal(isInterruptedApproval(approvedExternalDecision, 'resolver'), false);

  // Control: an ordinary approved action without executed_at IS still detected as interrupted.
  const interruptedTask = {
    approval_status: 'approved' as const,
    executed_at: null,
    app_run_id: null,
    action: 'create_task',
    approved_by_user_id: 'user_reviewer',
    result: { lifecycle_state: 'executing' },
  };
  assert.equal(isInterruptedApproval(interruptedTask, 'legacy'), true);
  assert.equal(isInterruptedApproval(interruptedTask, 'resolver'), true);

  // Verify repeated approval in agent-approval-resolver returns decidedElsewhere without triggering interruption recovery.
  const leaseSource = fs.readFileSync(path.join(libDir, 'agent-action-execution-lease.ts'), 'utf8');
  assert.match(leaseSource, /RELEASE_RECORDED_ELSEWHERE[\s\S]*EXTERNAL_DECISION_ACTION/);
  const resolverSource = fs.readFileSync(path.join(libDir, 'agent-approval-resolver.ts'), 'utf8');
  assert.match(
    resolverSource,
    /if \(isInterruptedApproval\(row, 'resolver'\)\)[\s\S]*if \(row\.approval_status === 'approved' && !resumesApprovedModule\)[\s\S]*decidedElsewhere: true/,
  );
});

test('B2: authorizeExternalDecision enforces atomic extraWhere predicates and resolver forwards reviewerGuard + decisionSource', async () => {
  const clock = makeClock('2026-06-01T12:00:00.000Z');
  let allowCommit = false;
  let capturedExtraWhereCount = 0;
  const store = createInMemoryExternalDecisionStore({
    employeeUsers: { emp_marketing: 'user_owner' },
    evaluateExtraWhere: (_row, extraWhere) => {
      capturedExtraWhereCount = extraWhere.length;
      return allowCommit;
    },
  });
  const channelEvents: ExternalDecisionChannelNotification[] = [];
  const deps: ExternalDecisionDeps = {
    store,
    now: clock.now,
    signingSecret: 'secret',
    publishChannelEvent: async (ev) => {
      channelEvents.push(ev);
    },
  };

  const created = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'merge_pull_request',
        summary: 'Merge PR #700',
        target_ref: 'github:acme/core#700',
        commit_sha: 'abc123',
        expires_at: '2026-06-01T15:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(created.ok, true);

  const guardPredicate = sql`true`;
  const sourcePredicate = sql`true`;

  // When atomic extraWhere predicate fails, authorization returns CONFLICT and leaves row pending.
  const denied = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: { target_ref: 'github:acme/core#700', commit_sha: 'abc123' },
      extraWhere: [guardPredicate, sourcePredicate],
    },
    deps,
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'CONFLICT');
  assert.equal(capturedExtraWhereCount, 2);
  assert.equal(store.rows.get(created.decision.decision_id)?.approval_status, 'pending');
  assert.equal(channelEvents.length, 0);

  // Even a drifted snapshot must NOT mutate the row when extraWhere fails.
  const deniedDrift = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: { target_ref: 'github:acme/core#700', commit_sha: 'drifted999' },
      extraWhere: [guardPredicate, sourcePredicate],
    },
    deps,
  );
  assert.equal(deniedDrift.ok, false);
  assert.equal(deniedDrift.code, 'CONFLICT');
  assert.equal(store.rows.get(created.decision.decision_id)?.approval_status, 'pending');

  // Once predicate passes, authorization commits cleanly.
  allowCommit = true;
  const approved = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: created.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: { target_ref: 'github:acme/core#700', commit_sha: 'abc123' },
      extraWhere: [guardPredicate, sourcePredicate],
    },
    deps,
  );
  assert.equal(approved.ok, true);
  assert.equal(approved.state, 'authorized');
  assert.equal(store.rows.get(created.decision.decision_id)?.approval_status, 'approved');

  // Verify resolver invokes reviewerRecheckPoint('before_decision', actionId), forwards reviewerGuard + decisionSource,
  // and distinguishes decidedElsewhere vs lost authority (NOT_AUTHORIZED) on CONFLICT.
  const resolverSource = fs.readFileSync(path.join(libDir, 'agent-approval-resolver.ts'), 'utf8');
  const extBlockMatch = resolverSource.match(
    /if \(row\.action === EXTERNAL_DECISION_ACTION\) \{[\s\S]*?return \{ status: 'approved', result: authResult\.decision \};\s*\}/,
  );
  assert.ok(extBlockMatch, 'expected EXTERNAL_DECISION_ACTION branch in approveActionLocked');
  const extBlock = extBlockMatch[0];
  assert.match(extBlock, /await reviewerRecheckPoint\('before_decision', actionId\)/);
  assert.match(extBlock, /reviewerGuard/);
  assert.match(extBlock, /decisionSource/);
  assert.match(extBlock, /extraWhere/);
  assert.match(extBlock, /authResult\.code === 'CONFLICT'/);
  assert.match(extBlock, /decidedElsewhere: true/);
  assert.match(extBlock, /code: 'NOT_AUTHORIZED'/);
});

test('M3: concurrent createExternalDecisionProposal with identical idempotency_key derives deterministic extdec_* ID and never duplicates', async () => {
  const clock = makeClock('2026-06-01T12:00:00.000Z');
  const backingStore = createInMemoryExternalDecisionStore({
    employeeUsers: { emp_marketing: 'user_owner' },
  });
  const raisedAttentionIds: string[] = [];

  // Simulate a real race where both concurrent callers observe null from findByRuntimeRequestKey
  // before either reaches insertDecision.
  let findCalls = 0;
  const racingStore = {
    ...backingStore,
    async findByRuntimeRequestKey() {
      findCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return null;
    },
  };

  const deps: ExternalDecisionDeps = {
    store: racingStore,
    now: clock.now,
    raiseAttention: async (row: ExternalDecisionRow) => {
      raisedAttentionIds.push(row.id);
    },
  };

  const input = {
    orgId: 'org_acme',
    employeeId: 'emp_marketing',
    employeeSlug: 'marketing-agent',
    proposal: {
      external_system: 'mailchimp',
      external_operation: 'send_campaign',
      summary: 'Send launch email',
      target_ref: 'mailchimp:camp_race',
      target_version: 'v1',
      expires_at: '2026-06-01T15:00:00.000Z',
      idempotency_key: 'race-key-123',
    },
  };

  const [first, second] = await Promise.all([
    createExternalDecisionProposal(input, deps),
    createExternalDecisionProposal(input, deps),
  ]);

  const expectedId = deriveExternalDecisionId(
    'org_acme',
    'emp_marketing',
    'external_decision:race-key-123',
  );
  assert.match(expectedId, /^extdec_[a-f0-9]{32}$/);
  assert.equal(findCalls, 2);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.decision.decision_id, expectedId);
  assert.equal(second.decision.decision_id, expectedId);
  assert.equal(backingStore.rows.size, 1);

  const createdCount = [first, second].filter((r) => r.ok && r.created).length;
  const replayedCount = [first, second].filter((r) => r.ok && r.replayed).length;
  assert.equal(createdCount, 1);
  assert.equal(replayedCount, 1);
  assert.deepEqual(raisedAttentionIds, [expectedId]);

  // Verify Postgres insertDecision uses onConflictDoNothing on agentActions.id.
  const extSource = fs.readFileSync(path.join(libDir, 'external-decisions.ts'), 'utf8');
  assert.match(extSource, /\.onConflictDoNothing\(\{ target: agentActions\.id \}\)/);
});

test('M4: freshness distinguishes snapshot_verified vs expiry_only_unverified, fails closed on requireLiveSnapshot, and labels reported_snapshot_source', async () => {
  const now = new Date('2026-06-01T12:00:00.000Z');
  const expiresAt = '2026-06-01T15:00:00.000Z';
  const pinned = {
    target_ref: 'hubspot:camp_55',
    target_version: 'v2',
    audience_hash: 'sha256:aud_55',
  };

  // 1. Live snapshot present and matching -> snapshot_verified.
  const verifiedFresh = evaluateExternalDecisionFreshness({
    pinned,
    liveSnapshot: {
      target_ref: 'hubspot:camp_55',
      target_version: 'v2',
      audience_hash: 'sha256:aud_55',
    },
    expiresAt,
    now,
  });
  assert.equal(verifiedFresh.fresh, true);
  assert.equal(verifiedFresh.verification_mode, 'snapshot_verified');
  assert.equal(verifiedFresh.unverified_pins, undefined);

  // 2. Live snapshot absent without requireLiveSnapshot -> expiry_only_unverified + unverified_pins.
  const unverifiedFresh = evaluateExternalDecisionFreshness({
    pinned,
    liveSnapshot: null,
    expiresAt,
    now,
  });
  assert.equal(unverifiedFresh.fresh, true);
  assert.equal(unverifiedFresh.verification_mode, 'expiry_only_unverified');
  assert.deepEqual(unverifiedFresh.unverified_pins, ['target_version', 'audience_hash']);

  // 3. Live snapshot absent with requireLiveSnapshot: true -> fail closed SNAPSHOT_REQUIRED.
  const requiredMissing = evaluateExternalDecisionFreshness({
    pinned,
    liveSnapshot: undefined,
    requireLiveSnapshot: true,
    expiresAt,
    now,
  });
  assert.equal(requiredMissing.fresh, false);
  assert.equal(requiredMissing.code, 'SNAPSHOT_REQUIRED');
  assert.equal(requiredMissing.state, 'invalidated');
  assert.equal(
    requiredMissing.reason,
    'Live target snapshot is required to verify pinned coordinates',
  );

  // 4. End-to-end persistence of freshness_verification_mode, unverified_pins, and reported_snapshot_source.
  const { deps } = makeHarness('2026-06-01T12:00:00.000Z');

  // Decision A: authorized without snapshot -> persists expiry_only_unverified + unverified_pins,
  // then reported without snapshot -> reported_snapshot_source: 'none'.
  const decA = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'send_campaign',
        summary: 'Send v2',
        target_ref: 'hubspot:camp_55',
        target_version: 'v2',
        audience_hash: 'sha256:aud_55',
        expires_at: expiresAt,
      },
    },
    deps,
  );
  assert.equal(decA.ok, true);

  const authA = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: decA.decision.decision_id,
      actorUserId: 'user_reviewer',
    },
    deps,
  );
  assert.equal(authA.ok, true);
  assert.equal(authA.decision.result.freshness_verification_mode, 'expiry_only_unverified');
  assert.deepEqual(authA.decision.result.unverified_pins, ['target_version', 'audience_hash']);

  const repNone = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: decA.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    deps,
  );
  assert.equal(repNone.ok, true);
  assert.equal(repNone.decision.result.reported_snapshot_source, 'none');

  // Decision B: authorized with snapshot -> snapshot_verified,
  // reported with agent live_snapshot -> reported_snapshot_source: 'agent_self_reported'.
  const decB = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'send_campaign',
        summary: 'Send v2 B',
        target_ref: 'hubspot:camp_56',
        target_version: 'v2',
        expires_at: expiresAt,
      },
    },
    deps,
  );
  assert.equal(decB.ok, true);
  const authB = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: decB.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: { target_ref: 'hubspot:camp_56', target_version: 'v2' },
    },
    deps,
  );
  assert.equal(authB.ok, true);
  assert.equal(authB.decision.result.freshness_verification_mode, 'snapshot_verified');
  assert.equal(authB.decision.result.unverified_pins, undefined);

  const repSelf = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: decB.decision.decision_id,
        outcome_status: 'reported',
        live_snapshot: { target_ref: 'hubspot:camp_56', target_version: 'v2' },
      },
    },
    deps,
  );
  assert.equal(repSelf.ok, true);
  assert.equal(repSelf.decision.result.reported_snapshot_source, 'agent_self_reported');

  // Decision C: reported via deps.loadLiveSnapshot -> reported_snapshot_source: 'authoritative_snapshot'.
  const decC = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'hubspot',
        external_operation: 'send_campaign',
        summary: 'Send v2 C',
        target_ref: 'hubspot:camp_57',
        target_version: 'v2',
        expires_at: expiresAt,
      },
    },
    deps,
  );
  assert.equal(decC.ok, true);
  const authC = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: decC.decision.decision_id,
      actorUserId: 'user_reviewer',
    },
    deps,
  );
  assert.equal(authC.ok, true);
  const repAuth = await reportExternalDecisionOutcome(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      report: {
        decision_id: decC.decision.decision_id,
        outcome_status: 'reported',
      },
    },
    {
      ...deps,
      loadLiveSnapshot: async () => ({ target_ref: 'hubspot:camp_57', target_version: 'v2' }),
    },
  );
  assert.equal(repAuth.ok, true);
  assert.equal(repAuth.decision.result.reported_snapshot_source, 'authoritative_snapshot');
});

test('M6: canonical approval.resolved idempotency keys and publishApprovalResolution skips approved external_decision', async () => {
  const { channelEvents, deps } = makeHarness();

  const decApprove = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'merge_pull_request',
        summary: 'Merge PR #801',
        target_ref: 'github:acme/core#801',
        commit_sha: '1111aaaa',
        expires_at: '2026-06-01T15:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(decApprove.ok, true);

  const auth = await authorizeExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: decApprove.decision.decision_id,
      actorUserId: 'user_reviewer',
      liveSnapshot: { target_ref: 'github:acme/core#801', commit_sha: '1111aaaa' },
    },
    deps,
  );
  assert.equal(auth.ok, true);
  assert.equal(channelEvents.length, 1);
  assert.equal(
    channelEvents[0]?.idempotencyKey,
    `approval.resolved:${decApprove.decision.decision_id}:approved`,
  );

  const decReject = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'github',
        external_operation: 'merge_pull_request',
        summary: 'Merge PR #802',
        target_ref: 'github:acme/core#802',
        commit_sha: '2222bbbb',
        expires_at: '2026-06-01T15:00:00.000Z',
      },
    },
    deps,
  );
  assert.equal(decReject.ok, true);

  const rej = await rejectExternalDecision(
    {
      orgId: 'org_acme',
      decisionId: decReject.decision.decision_id,
      actorUserId: 'user_reviewer',
      reason: 'Hold until QA signs off',
    },
    deps,
  );
  assert.equal(rej.ok, true);
  assert.equal(channelEvents.length, 2);
  assert.equal(
    channelEvents[1]?.idempotencyKey,
    `approval.resolved:${decReject.decision.decision_id}:rejected`,
  );

  // publishApprovalResolution skips approved external_decision (preventing duplicate event)
  // while still running for rejected external_decision and ordinary approved actions.
  assert.equal(
    shouldSkipGenericApprovalResolution({
      action: EXTERNAL_DECISION_ACTION,
      approval_status: 'approved',
    }),
    true,
  );
  assert.equal(
    shouldSkipGenericApprovalResolution({
      action: EXTERNAL_DECISION_ACTION,
      approval_status: 'rejected',
    }),
    false,
  );
  assert.equal(
    shouldSkipGenericApprovalResolution({
      action: 'task_create',
      approval_status: 'approved',
    }),
    false,
  );
});

test('m1 & m2: proposal raises attention once, rejection appends history, attention-maintenance honors expires_at, and MCP schemas require caller_employee_slug', async () => {
  const { deps } = makeHarness();
  const attentionRows: ExternalDecisionRow[] = [];
  const depsWithAttention: ExternalDecisionDeps = {
    ...deps,
    raiseAttention: async (row) => {
      attentionRows.push(row);
    },
  };

  // Creating a proposal raises attention; replaying with same idempotency_key does not raise a second time.
  const proposal = {
    external_system: 'stripe',
    external_operation: 'refund_charge',
    summary: 'Refund ch_123',
    target_ref: 'stripe:ch_123',
    target_version: 'v1',
    expires_at: '2026-06-01T15:00:00.000Z',
    idempotency_key: 'refund-ch-123',
  };
  const created = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal,
    },
    depsWithAttention,
  );
  const replayed = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal,
    },
    depsWithAttention,
  );
  assert.equal(created.ok, true);
  assert.equal(replayed.ok, true);
  assert.equal(replayed.replayed, true);
  assert.equal(attentionRows.length, 1);
  assert.equal(attentionRows[0]?.id, created.decision.decision_id);

  // Verify default Postgres attention sync path exists in external-decisions.ts.
  const extSource = fs.readFileSync(path.join(libDir, 'external-decisions.ts'), 'utf8');
  assert.match(extSource, /import\('\.\/attention\.js'\)/);
  assert.match(extSource, /syncApprovalToAttention/);

  // Verify agent-approval-resolver preserves and appends result.history on rejectAction.
  const resolverSource = fs.readFileSync(path.join(libDir, 'agent-approval-resolver.ts'), 'utf8');
  assert.match(
    resolverSource,
    /rejectedExternalResult[\s\S]*existingHistory[\s\S]*state: 'rejected'[\s\S]*history:\s*\[/,
  );

  // Verify attention-maintenance excludes EXTERNAL_DECISION_ACTION from generic 24h expiry
  // and runs a dedicated expires_at pass that synchronizes result.state = 'expired' and expired_at.
  const maintenanceSource = fs.readFileSync(path.join(libDir, 'attention-maintenance.ts'), 'utf8');
  assert.match(
    maintenanceSource,
    /notInArray\(agentActions\.action,\s*\[\s*\.\.\.MODULE_WRITE_ACTION_NAMES,\s*DOCUMENT_EDIT_ACTION,\s*EXTERNAL_DECISION_ACTION,?\s*\]\)/,
  );
  assert.match(maintenanceSource, /eq\(agentActions\.action,\s*EXTERNAL_DECISION_ACTION\)/);
  assert.match(maintenanceSource, /params\}->>'expires_at'/);
  assert.match(maintenanceSource, /'state',\s*'expired'/);
  assert.match(maintenanceSource, /'expired_at'/);
  assert.match(maintenanceSource, /expiredExternalDecisions/);

  // m2: verify both MCP tool schemas include caller_employee_slug in required.
  const reqSchema = EXTERNAL_DECISION_TOOL_SCHEMAS.find((s) => s.name === 'request_external_decision');
  const repSchema = EXTERNAL_DECISION_TOOL_SCHEMAS.find((s) => s.name === 'report_external_outcome');
  assert.ok(reqSchema);
  assert.ok(repSchema);
  assert.ok(
    ((reqSchema.inputSchema as { required: string[] }).required).includes('caller_employee_slug'),
  );
  assert.ok(
    ((repSchema.inputSchema as { required: string[] }).required).includes('caller_employee_slug'),
  );
});

test('M4 strict freshness: target-ref-only decisions require snapshot under requireLiveSnapshot and reject empty {} snapshot', () => {
  const now = new Date('2026-06-01T12:00:00.000Z');
  const expiresAt = new Date('2026-06-01T15:00:00.000Z');

  // Target-ref-only decision without snapshot fails closed when requireLiveSnapshot is true.
  const missingStrict = evaluateExternalDecisionFreshness({
    pinned: { target_ref: 'github:acme/web#pull/99' },
    liveSnapshot: null,
    expiresAt,
    now,
    requireLiveSnapshot: true,
  });
  assert.equal(missingStrict.fresh, false);
  assert.equal(missingStrict.code, 'SNAPSHOT_REQUIRED');

  // Empty {} snapshot cannot produce snapshot_verified for a target-ref-only decision.
  const emptySnapshot = evaluateExternalDecisionFreshness({
    pinned: { target_ref: 'github:acme/web#pull/99' },
    liveSnapshot: {},
    expiresAt,
    now,
    requireLiveSnapshot: true,
  });
  assert.equal(emptySnapshot.fresh, false);
  assert.equal(emptySnapshot.code, 'TARGET_REF_DRIFT');

  // Matching target_ref verifies cleanly.
  const matchingSnapshot = evaluateExternalDecisionFreshness({
    pinned: { target_ref: 'github:acme/web#pull/99' },
    liveSnapshot: { target_ref: 'github:acme/web#pull/99' },
    expiresAt,
    now,
    requireLiveSnapshot: true,
  });
  assert.equal(matchingSnapshot.fresh, true);
  assert.equal(matchingSnapshot.verification_mode, 'snapshot_verified');
});

test('default env (DEFT_EXTERNAL_DECISION_CARDS unset) refuses new proposals while keeping existing in-flight decisions settleable', async () => {
  const { clock, deps } = makeHarness();
  const expiresAt = '2026-06-01T15:00:00.000Z';

  // Create two in-flight decisions while explicitly enabled (test suite default).
  const inFlightComplete = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'mailchimp',
        external_operation: 'send_campaign',
        summary: 'In-flight campaign before flag defaults OFF',
        target_ref: 'mailchimp:camp_default_off_1',
        target_version: 'v1',
        expires_at: expiresAt,
      },
    },
    deps,
  );
  assert.equal(inFlightComplete.ok, true);

  const inFlightReject = await createExternalDecisionProposal(
    {
      orgId: 'org_acme',
      employeeId: 'emp_marketing',
      employeeSlug: 'marketing-agent',
      proposal: {
        external_system: 'mailchimp',
        external_operation: 'send_campaign',
        summary: 'In-flight campaign to reject when flag defaults OFF',
        target_ref: 'mailchimp:camp_default_off_2',
        target_version: 'v1',
        expires_at: expiresAt,
      },
    },
    deps,
  );
  assert.equal(inFlightReject.ok, true);

  const saved = process.env.DEFT_EXTERNAL_DECISION_CARDS;
  delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
  try {
    // Unset env defaults OFF.
    assert.equal(isExternalDecisionCardsEnabled(), false);

    // New proposal creation is refused with FEATURE_DISABLED.
    const refused = await createExternalDecisionProposal(
      {
        orgId: 'org_acme',
        employeeId: 'emp_marketing',
        employeeSlug: 'marketing-agent',
        proposal: {
          external_system: 'mailchimp',
          external_operation: 'send_campaign',
          summary: 'Should be refused by default OFF flag',
          target_ref: 'mailchimp:camp_default_off_blocked',
          target_version: 'v1',
          expires_at: expiresAt,
        },
      },
      deps,
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'FEATURE_DISABLED');

    // MCP wrapper also refuses new proposals when unset.
    const toolRes = await requestExternalDecisionTool(
      {
        external_system: 'mailchimp',
        external_operation: 'send_campaign',
        summary: 'Blocked via MCP when flag unset',
        target_ref: 'mailchimp:camp_default_off_blocked_mcp',
        target_version: 'v1',
        expires_at: expiresAt,
      },
      makeToolContext(),
      deps,
    );
    assert.equal(toolRes.isError, true);
    const parsed = JSON.parse(toolRes.content[0]!.text) as { ok: boolean; code: string };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'FEATURE_DISABLED');

    // Existing in-flight decisions remain fully settleable (authorize -> report -> verify, and reject).
    clock.advanceMs(60_000);
    const auth = await authorizeExternalDecision(
      {
        orgId: 'org_acme',
        decisionId: inFlightComplete.decision.decision_id,
        actorUserId: 'user_reviewer',
        liveSnapshot: { target_ref: 'mailchimp:camp_default_off_1', target_version: 'v1' },
      },
      deps,
    );
    assert.equal(auth.ok, true);
    assert.equal(auth.state, 'authorized');

    const rep = await reportExternalDecisionOutcome(
      {
        orgId: 'org_acme',
        employeeId: 'emp_marketing',
        employeeSlug: 'marketing-agent',
        report: {
          decision_id: inFlightComplete.decision.decision_id,
          outcome_status: 'reported',
          external_id: 'mc_default_off_1',
          live_snapshot: { target_ref: 'mailchimp:camp_default_off_1', target_version: 'v1' },
        },
      },
      deps,
    );
    assert.equal(rep.ok, true);
    assert.equal(rep.state, 'reported');

    const ver = await verifyExternalDecisionOutcome(
      {
        orgId: 'org_acme',
        decisionId: inFlightComplete.decision.decision_id,
        verifiedByUserId: 'user_operator',
        verificationSource: 'mailchimp_log',
      },
      deps,
    );
    assert.equal(ver.ok, true);
    assert.equal(ver.state, 'verified');

    const rej = await rejectExternalDecision(
      {
        orgId: 'org_acme',
        decisionId: inFlightReject.decision.decision_id,
        actorUserId: 'user_reviewer',
        reason: 'Settled while flag unset',
      },
      deps,
    );
    assert.equal(rej.ok, true);
    assert.equal(rej.state, 'rejected');
  } finally {
    if (saved === undefined) delete process.env.DEFT_EXTERNAL_DECISION_CARDS;
    else process.env.DEFT_EXTERNAL_DECISION_CARDS = saved;
  }
});
