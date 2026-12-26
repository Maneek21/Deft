import assert from 'node:assert/strict';
import { test } from 'node:test';

test('a change of a project is told in every tab, and reading again after a lost connection only in its own', async () => {
  const sent: unknown[] = [];
  Object.assign(globalThis, { window: globalThis, BroadcastChannel: class { onmessage = null; postMessage(change: unknown) { sent.push(change); } } });
  const { announceProjectChange, announceProjectsAgain, onProjectChange } = await import('../lib/project-changes');
  const heard: unknown[] = [];
  onProjectChange((change) => heard.push(change));
  announceProjectChange({ id: 'p1', action: 'archived' });
  announceProjectsAgain();
  assert.deepEqual(heard, [{ id: 'p1', action: 'archived' }, { id: '', action: 'updated' }]);
  assert.deepEqual(sent, [{ id: 'p1', action: 'archived' }]);
});
