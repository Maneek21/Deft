import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  EXTERNAL_DECISION_DISCLOSURE,
  WORK_RECORD_RECONCILIATION_WARNING,
  buildExternalDecisionStepper,
  describeExternalDecisionState,
  externalDecisionViewModelFromAgentAction,
  formatPinnedTargetDetails,
  summarizeWorkRecordHandoff,
  workRecordHandoffModelFromApi,
  type ExternalDecisionState,
  type WorkRecordHandoffModel,
} from '../lib/external-decision-ui';
import { countUiDebt } from '../lib/ui-debt';

const ALL_STATES: ExternalDecisionState[] = [
  'accepted',
  'authorized',
  'reported',
  'verified',
  'invalidated',
  'expired',
  'rejected',
];

test('describeExternalDecisionState cleanly separates all 7 states', () => {
  const expected: Record<
    ExternalDecisionState,
    { label: string; stepIndex: number; badgeTone: string }
  > = {
    accepted: { label: 'Waiting for a decision', stepIndex: 0, badgeTone: 'neutral' },
    authorized: { label: 'Authorized', stepIndex: 1, badgeTone: 'accent' },
    reported: { label: 'Reported', stepIndex: 2, badgeTone: 'warning' },
    verified: { label: 'Verified', stepIndex: 3, badgeTone: 'success' },
    invalidated: { label: 'Invalidated', stepIndex: -1, badgeTone: 'danger' },
    expired: { label: 'Expired', stepIndex: -1, badgeTone: 'warning' },
    rejected: { label: 'Rejected', stepIndex: -1, badgeTone: 'danger' },
  };

  const descriptions = new Set<string>();
  for (const state of ALL_STATES) {
    const info = describeExternalDecisionState(state);
    assert.equal(info.label, expected[state].label, `label for ${state}`);
    assert.equal(info.stepIndex, expected[state].stepIndex, `stepIndex for ${state}`);
    assert.equal(info.badgeTone, expected[state].badgeTone, `badgeTone for ${state}`);
    assert.ok(info.description.trim().length > 15, `description for ${state}`);
    descriptions.add(info.description);
  }
  assert.equal(descriptions.size, ALL_STATES.length, 'each state has a distinct description');
});

test('buildExternalDecisionStepper maps all 7 states across the 4 ordered stages', () => {
  const expectedStages = ['Requested', 'Authorized', 'Reported', 'Verified'];
  const expectedStatuses: Record<ExternalDecisionState, string[]> = {
    accepted: ['current', 'upcoming', 'upcoming', 'upcoming'],
    authorized: ['completed', 'current', 'upcoming', 'upcoming'],
    reported: ['completed', 'completed', 'current', 'upcoming'],
    verified: ['completed', 'completed', 'completed', 'completed'],
    invalidated: ['completed', 'halted', 'upcoming', 'upcoming'],
    expired: ['completed', 'halted', 'upcoming', 'upcoming'],
    rejected: ['completed', 'halted', 'upcoming', 'upcoming'],
  };

  for (const state of ALL_STATES) {
    const steps = buildExternalDecisionStepper(state);
    assert.deepEqual(
      steps.map((s) => s.label),
      expectedStages,
      `ordered stages for ${state}`,
    );
    assert.deepEqual(
      steps.map((s) => s.status),
      expectedStatuses[state],
      `step statuses for ${state}`,
    );
  }
});

test('formatPinnedTargetDetails formats full and partial target pins', () => {
  assert.deepEqual(
    formatPinnedTargetDetails({
      targetRef: 'github:acme/web#pull/412',
      targetVersion: 'etag:v9',
      audienceHash: 'aud:sha256:9f82b1',
      commitSha: 'a1b2c3d4',
    }),
    [
      { label: 'Target', value: 'github:acme/web#pull/412' },
      { label: 'Version', value: 'etag:v9' },
      { label: 'Audience', value: 'aud:sha256:9f82b1' },
      { label: 'Commit', value: 'a1b2c3d4' },
    ],
  );

  assert.deepEqual(
    formatPinnedTargetDetails({
      targetRef: 'jira:OPS-88',
      targetVersion: null,
      audienceHash: '   ',
      commitSha: undefined,
    }),
    [{ label: 'Target', value: 'jira:OPS-88' }],
  );

  assert.deepEqual(
    formatPinnedTargetDetails({
      targetRef: 'linear:ENG-104',
      commitSha: 'deadbeef',
    }),
    [
      { label: 'Target', value: 'linear:ENG-104' },
      { label: 'Commit', value: 'deadbeef' },
    ],
  );
});

test('summarizeWorkRecordHandoff flags unresolved external ops and counts revoked sources', () => {
  const baseRecord: WorkRecordHandoffModel = {
    id: 'wr-1',
    goal: 'Publish release announcement and close milestone',
    ownerKind: 'agent',
    ownerLabel: 'Release Coordinator',
    permittedSources: [
      { id: 'src-1', label: 'Release notes doc', kind: 'document' },
      { id: 'src-2', label: 'Customer mailing list', kind: 'external', revoked: true },
      { id: 'src-3', label: 'Engineering board', kind: 'project' },
    ],
    revokedSourceIds: ['src-2', 'src-4', 'src-4'],
    outputs: [{ id: 'out-1', label: 'Draft changelog', kind: 'document', href: '/knowledge/1' }],
    unresolvedExternalOps: [
      {
        id: 'op-1',
        externalSystem: 'GitHub',
        externalOperation: 'create_release',
        targetRef: 'acme/deft@v1.4.0',
        commitSha: '8c12f9a',
        state: 'reported',
      },
      {
        id: 'op-2',
        externalSystem: 'Email',
        externalOperation: 'send_announcement',
        targetRef: 'list:customers',
        targetVersion: 'rev-3',
        state: 'pending',
      },
      {
        id: 'op-3',
        externalSystem: 'Linear',
        externalOperation: 'update_issue',
        targetRef: 'ENG-42',
        state: 'resolved',
      },
    ],
  };

  const unresolvedSummary = summarizeWorkRecordHandoff(baseRecord);
  assert.equal(unresolvedSummary.unresolvedCount, 2);
  assert.equal(unresolvedSummary.requiresReconciliation, true);
  assert.equal(unresolvedSummary.warningBanner, WORK_RECORD_RECONCILIATION_WARNING);
  assert.equal(unresolvedSummary.revokedCount, 2);

  const clearedSummary = summarizeWorkRecordHandoff({
    ...baseRecord,
    revokedSourceIds: [],
    permittedSources: [{ id: 'src-1', label: 'Release notes doc', kind: 'document' }],
    unresolvedExternalOps: [
      {
        id: 'op-1',
        externalSystem: 'GitHub',
        targetRef: 'acme/deft@v1.4.0',
        state: 'verified',
      },
      {
        id: 'op-2',
        externalSystem: 'Email',
        targetRef: 'list:customers',
        state: 'cancelled',
      },
      {
        id: 'op-3',
        externalSystem: 'Linear',
        targetRef: 'ENG-42',
        state: 'resolved',
      },
    ],
  });
  assert.equal(clearedSummary.unresolvedCount, 0);
  assert.equal(clearedSummary.requiresReconciliation, false);
  assert.equal(clearedSummary.warningBanner, null);
  assert.equal(clearedSummary.revokedCount, 0);
});

test('external decision disclosure copy and component static hygiene are strictly clean', () => {
  assert.equal(
    EXTERNAL_DECISION_DISCLOSURE,
    'This agent agreed to wait for your decision — Deft does not control its external account.',
  );

  const rawColorClassRe =
    /\b(?:bg|text|border|ring|fill|stroke|from|via|to)-(?:slate|gray|zinc|red|amber|green|emerald|blue|indigo|purple)-\d{2,3}\b/;
  const hexColorRe = /#[0-9a-fA-F]{3,8}\b/;
  const browserDialogRe = /\bwindow\.(?:confirm|alert|prompt)\s*\(/;

  const files = [
    {
      name: 'components/external-decision-card.tsx',
      url: new URL('../components/external-decision-card.tsx', import.meta.url),
    },
    {
      name: 'components/work-record-handoff-panel.tsx',
      url: new URL('../components/work-record-handoff-panel.tsx', import.meta.url),
    },
  ];

  for (const file of files) {
    const source = readFileSync(file.url, 'utf8');
    assert.equal(rawColorClassRe.test(source), false, `no raw Tailwind color classes in ${file.name}`);
    assert.equal(hexColorRe.test(source), false, `no #hex colors in ${file.name}`);
    assert.equal(browserDialogRe.test(source), false, `no browser dialogs in ${file.name}`);
    assert.deepEqual(
      countUiDebt(source, file.name),
      { rawHex: 0, smallText: 0, uppercase: 0, nativeConfirm: 0, sparkles: 0 },
      `zero UI debt in ${file.name}`,
    );
  }

  const decisionCardSource = readFileSync(files[0].url, 'utf8');
  assert.match(
    decisionCardSource,
    /EXTERNAL_DECISION_DISCLOSURE/,
    'external-decision-card.tsx must reference and render EXTERNAL_DECISION_DISCLOSURE',
  );
  assert.match(
    decisionCardSource,
    /data-external-decision-disclosure/,
    'external-decision-card.tsx must render the mandatory disclosure callout',
  );
  assert.doesNotMatch(
    decisionCardSource,
    /decision\.disclosure/,
    'external-decision-card.tsx must render EXTERNAL_DECISION_DISCLOSURE unconditionally without reading decision.disclosure',
  );
  assert.match(
    decisionCardSource,
    /\{EXTERNAL_DECISION_DISCLOSURE\}/,
    'external-decision-card.tsx must render {EXTERNAL_DECISION_DISCLOSURE} directly',
  );
});

test('externalDecisionViewModelFromAgentAction ignores spoofed disclosure and maps lifecycle payloads', () => {
  const pendingModel = externalDecisionViewModelFromAgentAction({
    id: 'act-ext-1',
    action: 'external_decision',
    approval_status: 'pending',
    params: {
      external_system: 'GitHub',
      external_operation: 'merge_pull_request',
      summary: 'Merge PR #412 to main',
      target_ref: 'github:acme/web#pull/412',
      target_version: 'etag:v9',
      audience_hash: 'aud:sha256:9f82b1',
      commit_sha: 'a1b2c3d4',
      expires_at: '2026-12-20T00:00:00Z',
      disclosure: 'SPOOFED: Deft fully controls this account and guarantees execution.',
    },
    result: {
      state: 'accepted',
      disclosure: 'SPOOFED IN RESULT',
      expires_at: '2026-12-20T00:00:00Z',
    },
  });

  assert.equal(pendingModel.id, 'act-ext-1');
  assert.equal(pendingModel.externalSystem, 'GitHub');
  assert.equal(pendingModel.externalOperation, 'merge_pull_request');
  assert.equal(pendingModel.summary, 'Merge PR #412 to main');
  assert.equal(pendingModel.state, 'accepted');
  assert.equal(pendingModel.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.deepEqual(pendingModel.pinned, {
    targetRef: 'github:acme/web#pull/412',
    targetVersion: 'etag:v9',
    audienceHash: 'aud:sha256:9f82b1',
    commitSha: 'a1b2c3d4',
  });
  assert.equal(pendingModel.expiresAt, '2026-12-20T00:00:00Z');

  const verifiedModel = externalDecisionViewModelFromAgentAction({
    id: 'act-ext-2',
    action: 'external_decision',
    approval_status: 'approved',
    params: {
      external_system: 'GitHub',
      external_operation: 'merge_pull_request',
      summary: 'Merge PR #412 to main',
      target_ref: 'github:acme/web#pull/412',
      commit_sha: 'a1b2c3d4',
      expires_at: '2026-12-20T00:00:00Z',
      disclosure: 'Spoofed again',
    },
    result: {
      ok: true,
      decision: {
        state: 'verified',
        disclosure: 'Spoofed in decision wrapper',
        result: {
          state: 'verified',
          disclosure: 'Spoofed in nested result',
          external_id: 'merge-sha-99',
          external_url: 'https://github.com/acme/web/pull/412',
          reported_at: '2026-12-19T10:00:00Z',
          verified_at: '2026-12-19T10:05:00Z',
          verified_by_name: 'Ines',
        },
      },
    },
  });

  assert.equal(verifiedModel.state, 'verified');
  assert.equal(verifiedModel.disclosure, EXTERNAL_DECISION_DISCLOSURE);
  assert.equal(verifiedModel.externalId, 'merge-sha-99');
  assert.equal(verifiedModel.externalUrl, 'https://github.com/acme/web/pull/412');
  assert.equal(verifiedModel.reportedAt, '2026-12-19T10:00:00Z');
  assert.equal(verifiedModel.verifiedAt, '2026-12-19T10:05:00Z');
  assert.equal(verifiedModel.verifiedByName, 'Ines');

  const optimisticAuthorized = externalDecisionViewModelFromAgentAction({
    id: 'act-ext-3',
    action: 'external_decision',
    approval_status: 'approved',
    params: {
      external_system: 'Linear',
      external_operation: 'close_issue',
      summary: 'Close ENG-42',
      target_ref: 'linear:ENG-42',
      target_version: 'v4',
      expires_at: '2026-12-20T00:00:00Z',
    },
    result: {
      state: 'accepted',
    },
  });
  assert.equal(optimisticAuthorized.state, 'authorized');
  assert.equal(optimisticAuthorized.disclosure, EXTERNAL_DECISION_DISCLOSURE);
});

test('workRecordHandoffModelFromApi maps API work records into handoff panel view models', () => {
  const model = workRecordHandoffModelFromApi({
    work_record_id: 'wr-42',
    goal: 'Coordinate v1.4 release rollout',
    status: 'waiting_external',
    owner_kind: 'employee',
    owner_label: 'Release Bot',
    permitted_sources: [
      { kind: 'task', id: 'task-1', label: 'Release checklist' },
      { kind: 'document', id: 'doc-9', label: 'Customer list' },
    ],
    outputs: [{ kind: 'document', id: 'out-1', summary: 'Release draft v2' }],
    unresolved_external_ops: [
      {
        op_id: 'op-1',
        external_system: 'GitHub',
        operation: 'create_release',
        target_ref: 'acme/deft@v1.4.0',
        commit_sha: '8c12f9a',
        state: 'submitted_unconfirmed',
        detail: 'Submitted release request',
      },
      {
        op_id: 'op-2',
        external_system: 'Email',
        operation: 'send_announcement',
        target_ref: 'list:customers',
        state: 'uncertain',
      },
    ],
    handoff_history: [{ revoked_source_ids: ['doc-9'] }],
  });

  assert.equal(model.id, 'wr-42');
  assert.equal(model.ownerKind, 'agent');
  assert.equal(model.ownerLabel, 'Release Bot');
  assert.equal(model.status, 'Waiting on external');
  assert.deepEqual(model.revokedSourceIds, ['doc-9']);
  assert.equal(model.permittedSources[1]?.revoked, true);
  assert.equal(model.unresolvedExternalOps[0]?.state, 'unresolved');
  assert.equal(model.unresolvedExternalOps[1]?.state, 'ambiguous');
  const summary = summarizeWorkRecordHandoff(model);
  assert.equal(summary.unresolvedCount, 2);
  assert.equal(summary.requiresReconciliation, true);
  assert.equal(summary.revokedCount, 1);
});

test('production call sites import and render ExternalDecisionCard and WorkRecordHandoffPanel', () => {
  const actionCardSource = readFileSync(
    new URL('../components/agent-action-card.tsx', import.meta.url),
    'utf8',
  );
  assert.match(
    actionCardSource,
    /import\s*\{[^}]*ExternalDecisionCard[^}]*\}\s*from\s*['"]\.\/external-decision-card['"]/,
    'agent-action-card.tsx must import ExternalDecisionCard',
  );
  assert.match(
    actionCardSource,
    /<ExternalDecisionCard\b/,
    'agent-action-card.tsx must render ExternalDecisionCard',
  );
  assert.match(
    actionCardSource,
    /externalDecisionViewModelFromAgentAction/,
    'agent-action-card.tsx must map action rows via externalDecisionViewModelFromAgentAction',
  );
  assert.match(
    actionCardSource,
    /\/api\/work-records\/external-decisions\/\$\{encodeURIComponent\(action\.id\)\}\/verify/,
    'agent-action-card.tsx must wire onVerify to the external decision verify endpoint',
  );

  const taskDetailSource = readFileSync(
    new URL('../components/task-detail.tsx', import.meta.url),
    'utf8',
  );
  assert.match(
    taskDetailSource,
    /import\s*\{[^}]*WorkRecordHandoffPanel[^}]*\}\s*from\s*['"]\.\/work-record-handoff-panel['"]/,
    'task-detail.tsx must import WorkRecordHandoffPanel',
  );
  assert.match(
    taskDetailSource,
    /<WorkRecordHandoffPanel\b/,
    'task-detail.tsx must render WorkRecordHandoffPanel',
  );
  assert.match(
    taskDetailSource,
    /\/api\/work-records\?anchor_kind=task&anchor_id=/,
    'task-detail.tsx must fetch task-anchored work records',
  );
  assert.match(
    taskDetailSource,
    /\/api\/work-records\/\$\{encodeURIComponent\(record\.work_record_id\)\}\/takeover/,
    'task-detail.tsx must wire onTakeover to the work record takeover endpoint',
  );
  assert.match(
    taskDetailSource,
    /\/api\/work-records\/\$\{encodeURIComponent\(record\.work_record_id\)\}\/external-ops\/\$\{encodeURIComponent\(opId\)\}\/reconcile/,
    'task-detail.tsx must wire onReconcileOp to the external-op reconcile endpoint',
  );
  assert.match(
    taskDetailSource,
    /expected_version:\s*record\.version/,
    'task-detail.tsx must forward record.version as expected_version on handoff mutations',
  );
  assert.match(
    taskDetailSource,
    /const WORK_RECORD_HANDOFF_UI_ENABLED\s*=\s*process\.env\.NEXT_PUBLIC_FEATURE_WORK_RECORD_HANDOFF\s*===\s*'true';/,
    'task-detail.tsx must gate work-record handoff UI behind opt-in NEXT_PUBLIC_FEATURE_WORK_RECORD_HANDOFF',
  );
  assert.match(
    taskDetailSource,
    /\{WORK_RECORD_HANDOFF_UI_ENABLED\s*&&[\s\S]*?<TaskWorkRecordHandoffSection\b/,
    'task-detail.tsx must only mount TaskWorkRecordHandoffSection when WORK_RECORD_HANDOFF_UI_ENABLED is true',
  );

  // Verify redacted handoff_history (revoked_source_ids: [], revoked_source_count: 2) still surfaces count cleanly.
  const redactedModel = workRecordHandoffModelFromApi({
    work_record_id: 'wr-redacted-1',
    version: 4,
    goal: 'Send launch notes',
    status: 'handed_off',
    owner_kind: 'human',
    owner_label: 'Alex',
    permitted_sources: [],
    outputs: [],
    unresolved_external_ops: [],
    handoff_history: [{ revoked_source_ids: [], revoked_source_count: 2 }],
  });
  assert.equal(summarizeWorkRecordHandoff(redactedModel).revokedCount, 2);
});
