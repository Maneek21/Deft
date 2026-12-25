import assert from 'node:assert/strict';
import test from 'node:test';
import { versionCredit, versionDisplayLabel } from './version-labels';

// How History names a version (DOCS-UI U13, design 3.6, O4): an undo's stored name "Undo of Agent edit: …" reads
// "Undid {Agent}'s edit: …", with the agent named only through the viewer's own names (C4).

const names = new Map([['u-defty', 'Defty'], ['u-olive', 'Olive Owner']]);

test('the undo mapping names the agent when the viewer may see them', () => {
  assert.equal(versionDisplayLabel({ kind: 'restore', name: 'Undo of Agent edit: Tighten the retry section', agent_user_id: 'u-defty' }, names),
    "Undid Defty's edit: Tighten the retry section");
});

test('the undo mapping says "an agent edit" when the agent is hidden or unknown', () => {
  const hidden = { kind: 'restore' as const, name: 'Undo of Agent edit: Tighten the retry section' };
  assert.equal(versionDisplayLabel({ ...hidden, agent_user_id: 'u-hidden' }, names), 'Undid an agent edit: Tighten the retry section');
  assert.equal(versionDisplayLabel({ ...hidden, agent_user_id: null }, names), 'Undid an agent edit: Tighten the retry section');
  assert.doesNotMatch(versionDisplayLabel({ ...hidden, agent_user_id: 'u-hidden' }, names), /u-hidden/);
  // The stored names with no summary.
  assert.equal(versionDisplayLabel({ kind: 'restore', name: 'Undo of Agent edit', agent_user_id: null }, names), 'Undid an agent edit');
  assert.equal(versionDisplayLabel({ kind: 'restore', name: 'Undo of an agent edit', agent_user_id: 'u-defty' }, names), "Undid Defty's edit");
});

test('a named version keeps its own name', () => {
  assert.equal(versionDisplayLabel({ kind: 'named', name: 'Sent to client, v2', agent_user_id: null }, names), 'Sent to client, v2');
  assert.equal(versionDisplayLabel({ kind: 'agent', name: 'Agent edit: Tighten the retry section', agent_user_id: 'u-defty' }, names),
    'Agent edit: Tighten the retry section');
});

test('an automatic version says what made it', () => {
  assert.equal(versionDisplayLabel({ kind: 'auto', name: null, agent_user_id: null }, names), 'Automatic save');
  assert.equal(versionDisplayLabel({ kind: 'auto', name: '  ', agent_user_id: null }, names), 'Automatic save');
});

test('line 2: "by {name}", or "{Agent} for {Asker}" for an agent version when both are visible; nothing for someone hidden', () => {
  assert.equal(versionCredit({ kind: 'named', created_by: 'u-olive', agent_user_id: null }, names), ' · by Olive Owner');
  assert.equal(versionCredit({ kind: 'agent', created_by: 'u-olive', agent_user_id: 'u-defty' }, names), ' · Defty for Olive Owner');
  assert.equal(versionCredit({ kind: 'agent', created_by: 'u-hidden', agent_user_id: 'u-defty' }, names), ' · by Defty');
  assert.equal(versionCredit({ kind: 'agent', created_by: 'u-olive', agent_user_id: 'u-hidden' }, names), '');
  assert.equal(versionCredit({ kind: 'auto', created_by: 'u-hidden', agent_user_id: null }, names), '');
});

test('an edit through a person\'s own app is credited to the app, not to the person twice', () => {
  const own = { kind: 'agent' as const, created_by: 'nadia', agent_user_id: 'nadia' };
  const people = new Map([['nadia', 'Nadia']]);
  assert.equal(versionCredit({ ...own, app_name: 'Claude' }, people), ' · Claude (AI app) for Nadia');
  assert.equal(versionCredit({ ...own, app_name: null }, people), ' · AI app for Nadia');
  assert.equal(versionCredit({ ...own, app_name: 'Claude' }, new Map()), ' · by Claude (AI app)');
});
