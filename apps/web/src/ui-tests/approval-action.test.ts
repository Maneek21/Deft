// The one place a response about an approval becomes a card's action
// (lib/approval-action.ts), and what the card says from it: who proposed it
// and where it goes (lib/agent-action-presentation.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actionFromApproval } from '../lib/approval-action';
import { getAgentActionPresentation, getAgentActionProposerName } from '../lib/agent-action-presentation';

const FACTS = {
  review_level: 'card', connected_tool: false, content_withheld: false, proposer: 'defty',
  target: { kind: 'space', id: 'room-1', name: 'beacon-2-launch' },
} as const;
const approval = {
  action: 'post_message', params: { space_id: 'room-1', resolved_space_id: 'room-2', content: 'Hi' }, approval_tier: 'full', source: 'native',
  employee_name: null, has_receipt: true, viewer_can_approve: true, viewer_can_reject: false, ...FACTS,
};

test('a card keeps every fact, from each shape a response has', () => {
  const shapes = {
    Notifications: { id: 'item', created_at: '2026-12-14T09:00:00.000Z', approval: { id: 'a1', approval_status: 'pending', result: null, error: null, ...approval } },
    Inbox: { id: 'approval:a1', created_at: '2026-12-14T09:00:00.000Z', approval: { action_id: 'a1', ...approval } },
    'chat and Home': { id: 'a1', created_at: '2026-12-14T09:00:00.000Z', approval_status: 'pending', ...approval },
  };
  for (const [name, shape] of Object.entries(shapes)) {
    const action = actionFromApproval(shape);
    assert.equal(action.id, 'a1', name);
    assert.equal(action.created_at, '2026-12-14T09:00:00.000Z', name);
    for (const [key, value] of Object.entries(approval)) assert.deepEqual((action as Record<string, unknown>)[key], value, `${name}: ${key}`);
    assert.equal(action.content_redacted, false, name);
  }
  const hidden = actionFromApproval({ id: 'a2', action: 'create_task', params: { summary: 'x' }, ...FACTS, target: null, content_withheld: true, content_redacted: true });
  assert.equal(hidden.content_withheld, true);
  assert.equal(hidden.content_redacted, true);
  assert.equal(hidden.target, null);
});

test('an approval that does not say how carefully to read it is confirmed', () => {
  for (const review_level of [undefined, null, 'whatever']) {
    assert.equal(actionFromApproval({ id: 'a', action: 'create_task', params: {}, review_level }).review_level, 'confirm', String(review_level));
  }
  const old = actionFromApproval({ id: 'a', action: 'mcp__books__send_invoice', params: null });
  assert.equal(old.connected_tool, true);
  assert.deepEqual(old.params, {});
  assert.equal(old.target, undefined, 'an older server said nothing of the place');
});

test('an answer that leaves out a fact is confirmed, and one that says null is not', () => {
  const whole = { id: 'a', ...approval };
  assert.equal(actionFromApproval(whole).review_level, 'card');
  for (const fact of ['connected_tool', 'content_withheld', 'target', 'proposer'] as const) {
    const { [fact]: _left, ...partial } = whole;
    assert.equal(actionFromApproval(partial).review_level, 'confirm', `without ${fact}`);
    assert.equal(actionFromApproval({ id: 'item', approval: { ...partial, action_id: 'a' } }).review_level, 'confirm', `in an item, without ${fact}`);
  }
  assert.equal(actionFromApproval({ ...whole, target: null }).review_level, 'card', 'the server says it lands nowhere');
});

test('the chat and a thread read approvals through the same place', () => {
  for (const file of ['space-chat', 'thread-panel']) {
    const source = readFileSync(new URL(`../components/${file}.tsx`, import.meta.url), 'utf8');
    assert.ok(/useRoomPendingApprovals\(spaceId\b/.test(source), file);
  }
  const receipts = readFileSync(new URL('../hooks/use-room-receipts.ts', import.meta.url), 'utf8');
  assert.ok(/\.push\(actionFromApproval\(\w+\)\)/.test(receipts), 'use-room-receipts maps pending rows through actionFromApproval');
});

test('the card names the place the server names, not the one the params hint at', () => {
  const title = (target: unknown) => getAgentActionPresentation(actionFromApproval({ id: 'a', ...approval, target }), {
    spaces: [{ id: 'room-2', name: 'beacon-old', type: 'public' }], orgMembers: [],
  }).title;
  assert.equal(title(FACTS.target), 'Post to #beacon-2-launch');
  assert.equal(title({ kind: 'space', id: 'g', name: 'Asha, Bo', direct: true }), 'Post to Asha, Bo');
  assert.equal(title({ kind: 'person', id: 'u', name: 'Asha' }), 'Post to Asha');
  assert.equal(title({ kind: 'thread', id: 'm', name: 'beacon-2-launch', room_name: 'beacon-2-launch' }), 'Post to a thread in #beacon-2-launch');
  assert.equal(title({ kind: 'thread', id: 'm', name: 'Asha', room_name: 'Asha', direct: true }), 'Post to a thread in Asha');
  assert.equal(title({ kind: 'space', id: 'room-2', name: null }), 'Post to chat', 'a place it cannot name is never guessed');
  assert.equal(title(undefined), 'Post to chat', 'without a server answer, the first room id is the one posted to, and the directory has no name for it');
});

test('someone nobody can name is an agent, never Defty', () => {
  const name = (proposer: string, source: string) => getAgentActionProposerName({ action: 'create_task', params: {}, proposer, source });
  assert.equal(name('unknown', 'mcp_api'), 'An agent');
  assert.equal(name('unknown', 'native'), 'An agent');
  assert.equal(name('defty', 'mcp'), 'Defty');
  // Without the server's word nothing is guessed from where the action came from.
  for (const source of ['native', 'mention', 'app_run', undefined]) {
    const action = { action: 'module_record_create', params: { module_name: 'Contacts' }, source };
    assert.equal(getAgentActionProposerName(action), 'An agent', String(source));
    const { headline, sourceLabel } = getAgentActionPresentation(action);
    assert.match(headline, /^An /, String(source));
    assert.doesNotMatch(`${headline} ${sourceLabel}`, /Defty/, String(source));
  }
});

test('Notifications, the bell and Home build their cards in one place', () => {
  for (const file of ['../app/(app)/inbox/page.tsx', '../components/notification-panel.tsx', '../app/(app)/dashboard/lib/facade.ts']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /actionFromApproval\(/, file);
  }
});
