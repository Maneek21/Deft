// An approve that answers "failed" keeps its card on screen with the reason,
// on every surface that approves through the shared approval card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { failedApprovalSnapshot, getAgentActionDisplayStatus } from './agent-action-presentation';

const reason = 'The wiki page changed after this update was proposed, so it was not applied. Review the current page and propose the update again.';

test('a failed approve answer keeps the action as approved with its reason', () => {
  const action = { id: 'a1', action: 'wiki_update', params: {}, approval_status: 'pending' };
  const failed = failedApprovalSnapshot(action, { status: 'failed', message: 'approved, but it did not complete', error: reason, code: 'WIKI_PAGE_CHANGED' });
  assert.ok(failed);
  assert.equal(failed.error, reason);
  assert.equal(getAgentActionDisplayStatus(failed), 'failed');
  assert.equal(failedApprovalSnapshot(action, { status: 'failed' })?.error, 'The approved action did not complete.');
});

test('other approve answers keep nothing', () => {
  const action = { id: 'a1' };
  for (const answer of [{ status: 'approved' }, { status: 'rejected' }, { status: 'executing' }, null, undefined]) {
    assert.equal(failedApprovalSnapshot(action, answer), null);
  }
});

test('every approve surface keeps its failed approvals after the refresh', () => {
  for (const path of ['../app/(app)/inbox/page.tsx', '../components/notification-panel.tsx', '../components/space-chat.tsx', '../components/thread-panel.tsx']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /useRetainedApprovalFailures\(\)/, path);
  }
  const inbox = readFileSync(new URL('../app/(app)/inbox/page.tsx', import.meta.url), 'utf8');
  // Kept before the list is read again (lib/approval-decision.ts; approval-decision.test.ts holds what is kept).
  assert.match(inbox, /onApprove=\{\(mark\) => handleApprove\(action, mark\)\}/);
  assert.match(inbox, /decide\(tab, action, 'approve', refresh, mark\)/);
  assert.match(inbox, /items\.length === 0 && failedApprovals\.length === 0/);
  const panel = readFileSync(new URL('../components/notification-panel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /onApprove=\{\(mark\) => mutateApproval\(card, 'approve', mark\)\}/);
  assert.match(panel, /decide\('needs_you', card, action, refresh, mark\)/);
  assert.match(panel, /items\.length === 0 && failedApprovals\.length === 0/);
  for (const path of ['../components/space-chat.tsx', '../components/thread-panel.tsx']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    // A card can sit under the agent's later message (lib/approval-place.ts): the decision and the kept failure
    // still name the message it was asked in.
    assert.match(source, /onApprove=\{\(mark\) => decide\(sourceId, action, 'approve', refreshApprovals, mark\)\}/, path);
    assert.match(source, /retainedFailures\((msgId|id)\)/, path);
    assert.match(source, /keepIn=\{sourceId\}/, `${path}: what is kept stays with the request`);
  }
});
