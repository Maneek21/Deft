// An App import waiting for approval reads as an App import: the approval card
// shows the App, the record count and a few names instead of the rows, the
// home page chips say "App", never "Module", and the home page does not call
// the inbox empty while an approval waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  formatAttentionTitle,
  hasWaitingApproval,
  heroLedeState,
  waitingApprovalCount,
  humanizeAgentActionName,
} from '../src/app/(app)/dashboard/lib/dashboard-helpers';
import type { DashboardCore } from '../src/app/(app)/dashboard/lib/facade';
import { stripHtml } from '../src/lib/strip-html';

const cardText = readFileSync(new URL('../src/components/agent-action-card.tsx', import.meta.url), 'utf8');
const card = ts.createSourceFile('card.tsx', cardText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const cardFunctions = ['getStringParam', 'getSubtaskDraftText', 'getDraftDetailText']
  .map((name) => card.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)!.getText(card))
  .join('\n');
const details = vm.runInNewContext(
  ts.transpileModule(`${cardFunctions};getDraftDetailText`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
  { getTaskReviewAssignment: () => [], stripHtml },
) as (action: string, params: Record<string, unknown>) => string;

const people = ['Mara Quill', 'Ben Ortiz', 'Ada Park', 'Theo Lane', 'Nia Holt', 'Ravi Dutt', 'Lena Moss', 'Omar Fikri', 'June Ash', 'Kai Rowe', 'Ivy Stone', 'Pia Vale'];
const importParams = {
  module_id: 'com.deft.contacts',
  module_name: 'Contacts',
  collection_key: 'contacts',
  collection_name: 'Contacts',
  expected_manifest_digest: `sha256:${'a'.repeat(64)}`,
  idempotency_key: 'import-batch-7',
  source_file_name: 'harbor-leads.csv',
  rows: people.map((name, index) => ({ data: { name, email: `person${index}@example.test`, notes: 'x'.repeat(400) } })),
};

function core(overrides: Partial<DashboardCore> = {}): DashboardCore {
  return {
    greeting: 'Good morning', standup: null, due_today: [], due_this_week: [], overdue: [], in_progress: [],
    my_work: [], unread_spaces: [], recent_activity: [], projects: [], ...overrides,
  };
}

test('the approval card summarises an App import: App, count and three names, not the rows', () => {
  const text = details('module_record_bulk_create', importParams);
  assert.equal(text, [
    'App: Contacts',
    'Records: 12',
    'Includes: Mara Quill, Ben Ortiz, Ada Park and 9 more',
    'From file: harbor-leads.csv',
  ].join('\n'));
  for (const raw of ['{', 'person0@example.test', 'xxxx', 'sha256:', 'import-batch-7', 'Theo Lane']) {
    assert.ok(!text.includes(raw), `the summary leaves out ${raw}`);
  }
});

test('the import summary keeps long names short and copes with few, unnamed or withheld rows', () => {
  const long = 'Q'.repeat(300);
  const short = details('module_record_bulk_create', { module_name: 'Contacts', rows: [{ data: { name: long } }, { data: { title: 'Pier 4 audit' } }] });
  assert.match(short, /^App: Contacts\nRecords: 2\nIncludes: Q{57}\.\.\., Pier 4 audit$/);
  const unnamed = details('module_record_bulk_create', { collection_key: 'contacts', rows: [{ data: { score: 4 } }, { data: { city: 'Lisbon' } }] });
  assert.equal(unnamed, 'App: contacts\nRecords: 2\nIncludes: Lisbon and 1 more');
  // Names come from any row, not only the first three.
  const late = details('module_record_bulk_create', {
    module_name: 'Contacts',
    rows: [{ data: {} }, { data: {} }, { data: {} }, { data: { name: 'Juno Park' } }, { data: { name: 'Ada Vale' } }],
  });
  assert.equal(late, 'App: Contacts\nRecords: 5\nIncludes: Juno Park, Ada Vale and 3 more');
  // A history row keeps only the count (sanitizeModuleBulkCreateParamsForHistory).
  assert.equal(details('module_record_bulk_create', { module_name: 'Contacts', row_count: 40 }), 'App: Contacts\nRecords: 40');
  assert.equal(details('module_record_bulk_create', {}), 'Records: 0');
});

test('the card names an App import in words and does not list its raw parameters', () => {
  const labels = card.statements.find((node) => ts.isVariableStatement(node)
    && node.declarationList.declarations[0]?.name.getText(card) === 'ACTION_LABELS')!.getText(card);
  assert.match(labels, /module_record_bulk_create: 'Import App records'/);
  // GenericParams lists raw parameters only for actions without a label.
  assert.match(cardText, /!\(action\.action in ACTION_LABELS\) && <GenericParams/);
});

test('home page chips say App, never Module, for every App action', () => {
  assert.equal(
    formatAttentionTitle({ title: 'Agent needs approval: module_record_bulk_create' }),
    'Agent needs approval: App record import',
  );
  for (const action of ['module_record_create', 'module_record_bulk_create', 'module_record_update', 'module_record_archive',
    'module_record_task_link', 'module_record_task_unlink', 'module_install', 'modules_sync']) {
    const label = humanizeAgentActionName(action);
    assert.doesNotMatch(label, /module/i, `${action} -> ${label}`);
    assert.match(label, /App/, `${action} -> ${label}`);
    assert.doesNotMatch(formatAttentionTitle({ title: `Ops Bot action failed: ${action}` }), /module/i);
  }
  assert.equal(humanizeAgentActionName('wiki_write'), 'Wiki update');
});

test('the home page does not call the inbox empty while an approval waits', () => {
  const approval = { kind: 'agent_approval', severity: 'warning', title: 'Agent needs approval: module_record_bulk_create', href: '/inbox?tab=approvals', at: null };
  assert.equal(heroLedeState(core(), null), 'empty');
  assert.equal(hasWaitingApproval(core()), false);
  assert.equal(heroLedeState(core({ attention: [approval] }), null), 'summary');
  assert.equal(hasWaitingApproval(core({ attention: [approval] })), true);
  const decision = { kind: 'recent_decision', severity: 'info', title: 'Ship it', at: null };
  assert.equal(heroLedeState(core({ attention: [decision] }), null), 'empty');
  // An older approval outside the recent list still counts: the pending queue
  // (the Inbox's own list) has it.
  assert.equal(heroLedeState(core({ attention: [decision] }), null, 1), 'summary');
  assert.equal(hasWaitingApproval(core(), 1), true);
  assert.equal(waitingApprovalCount(core({ attention: [approval] }), 0), 1);
  assert.equal(waitingApprovalCount(core({ attention: [approval] }), 3), 3);
  assert.equal(waitingApprovalCount(core({ attention: [approval, approval] }), 1), 2);
  assert.equal(heroLedeState(null, null, 2), 'error');
  const page = readFileSync(new URL('../src/app/(app)/dashboard/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /usePendingApprovals\(\)/);
  assert.match(page, /heroLedeState\(core, coreError, pendingApprovals\)/);
  assert.match(page, /hasWaitingApproval\(core, pendingApprovals\) && \(/);
  assert.match(page, /href="\/inbox\?tab=approvals"/);
});

test('Home waits for the approval queue before calling the inbox empty', () => {
  const hook = readFileSync(new URL('../src/hooks/use-pending-approvals.ts', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../src/app/(app)/dashboard/page.tsx', import.meta.url), 'utf8');
  // Render the actual dashboard message and hook with a local SWR snapshot.
  const queue = hook.slice(hook.indexOf('async function fetchPending')).replace('export function', 'function');
  const counts = page.slice(page.indexOf('const totalUnread'), page.indexOf('const handleRetry'));
  const lede = page.match(/<p\s+className="lede"[^]*?<\/p>/)?.[0];
  assert.ok(lede);
  const script = ts.transpileModule(`${queue}\n${counts}\n(${lede})`, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  function message(isLoading: boolean, data: { id: string }[]) {
    return renderToStaticMarkup(vm.runInNewContext(script, {
      React, Link: 'a', Stat: () => null, core: core(), coreError: null,
      heroLedeState, hasWaitingApproval, waitingApprovalCount,
      useSWR: () => ({ data, isLoading }),
    }));
  }

  assert.match(message(false, []), /your inbox is empty/);
  assert.match(message(false, [{ id: 'waiting' }]), /An approval is waiting in your Inbox/);
  const loading = message(true, []);
  assert.doesNotMatch(loading, /your inbox is empty|approval is waiting/i);
});
