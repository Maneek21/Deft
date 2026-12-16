// An App import waiting for approval reads as an App import: the approval card
// shows the App, the file and every record (170: nobody approves what they have
// not been shown), the home page chips say "App", never "Module", and the home page does not call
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
  withoutDecided,
  heroLedeState,
  waitingApprovalCount,
  humanizeAgentActionName,
} from '../src/app/(app)/dashboard/lib/dashboard-helpers';
import type { DashboardCore } from '../src/app/(app)/dashboard/lib/facade';
import { approvalRequest } from '../src/lib/agent-action-presentation';
import { approvalContent, compactBlocks } from '../src/lib/approval-content';
import { blocksText, contentText } from '../src/ui-tests/approval-content-text';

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

test('the approval card names the App and the file and lists every record of an import, without the ids of the request', () => {
  const text = contentText('module_record_bulk_create', importParams);
  assert.match(text, /App: Contacts/);
  assert.match(text, /From file: harbor-leads\.csv/);
  people.forEach((name, index) => {
    assert.match(text, new RegExp(`${index + 1}\\. ${name}, `), name);
    assert.ok(text.includes(`person${index}@example.test`), `${name}, every field`);
  });
  for (const raw of ['{', 'sha256:', 'import-batch-7']) assert.ok(!text.includes(raw), `the card leaves out ${raw}`);
  // The compact card starts the list and says it is not all of it.
  const compact = compactBlocks(approvalContent({ id: 'a', action: 'module_record_bulk_create', params: importParams }).blocks);
  assert.equal(compact.cut, true);
  const start = blocksText(compact.blocks);
  assert.match(start, /3\. Ada Park/);
  assert.doesNotMatch(start, /Theo Lane/);
});

test('an import shows long names whole and copes with few, unnamed or withheld rows', () => {
  const long = 'Q'.repeat(300);
  const few = contentText('module_record_bulk_create', { module_name: 'Contacts', rows: [{ data: { name: long } }, { data: { title: 'Pier 4 audit' } }] });
  assert.ok(few.includes(long));
  assert.match(few, /2\. Pier 4 audit/);
  const unnamed = contentText('module_record_bulk_create', { collection_key: 'contacts', rows: [{ data: { score: 4 } }, { data: { city: 'Lisbon' } }] });
  assert.match(unnamed, /1\. Score: 4/);
  assert.match(unnamed, /2\. City: Lisbon/);
  // A history row keeps only the count (sanitizeModuleBulkCreateParamsForHistory), and is never taken for the whole import.
  const counted = approvalContent({ id: 'a', action: 'module_record_bulk_create', params: { module_name: 'Contacts', row_count: 40 } });
  assert.match(blocksText(counted.blocks), /Records: 40/);
  assert.equal(counted.part, 'You see 0 of 40 rows.');
});

test('the card names an App import in words', () => {
  const request = (params: Record<string, unknown>) => approvalRequest({ action: 'module_record_bulk_create', params, proposer: 'employee', employee_name: 'Forge' });
  assert.deepEqual(request(importParams), { headline: 'Forge wants to import 12 records into Contacts', verb: 'Import records' });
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
  assert.match(page, /heroLedeState\(settled, coreError, pendingApprovals\)/);
  assert.match(page, /hasWaitingApproval\(settled, pendingApprovals\) && \(/);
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
  function message(isLoading: boolean, data: { id: string }[], error?: Error) {
    return renderToStaticMarkup(vm.runInNewContext(script, {
      React, Link: 'a', SENTENCE_LINK: '', core: core(), coreError: null,
      heroLedeState, hasWaitingApproval, waitingApprovalCount, withoutDecided, badge: 0, badgeKnown: true, activityUnsure: false,
      useSWR: () => ({ data, isLoading, error }),
    }));
  }

  assert.match(message(false, []), /nothing is waiting on you/);
  assert.match(message(false, [{ id: 'waiting' }]), /One thing needs you\./);
  const loading = message(true, []);
  assert.doesNotMatch(loading, /nothing is waiting|needs you/i);
  // A failed request is not a queue of none (170).
  assert.doesNotMatch(message(false, [], new Error('down')), /nothing is waiting/);
});
