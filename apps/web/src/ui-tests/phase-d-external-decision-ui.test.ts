import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  EXTERNAL_DECISION_DISCLOSURE,
  WORK_RECORD_RECONCILIATION_WARNING,
  buildExternalDecisionStepper,
  describeExternalDecisionState,
  formatPinnedTargetDetails,
  summarizeWorkRecordHandoff,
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
    accepted: { label: 'Accepted', stepIndex: 0, badgeTone: 'neutral' },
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
  const expectedStages = ['Accepted', 'Authorized', 'Reported', 'Verified'];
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
      targetRef: 'gmail:draft/88',
      targetVersion: null,
      audienceHash: '   ',
      commitSha: undefined,
    }),
    [{ label: 'Target', value: 'gmail:draft/88' }],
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
});
