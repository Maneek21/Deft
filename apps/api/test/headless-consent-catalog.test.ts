import assert from 'node:assert/strict';
import test from 'node:test';
import { selectCatalog, STARTER_NAMES } from '../src/lib/headless-consent-catalog.js';

test('starter names exist in the personal read catalog', async () => {
  const { HUMAN_READ_TOOLS } = await import('../src/lib/mcp-tools/human.js');
  for (const name of STARTER_NAMES) assert.ok(HUMAN_READ_TOOLS.has(name), name);
});

test('an explicit selection can only narrow the live catalog', () => {
  assert.ok(STARTER_NAMES.length >= 10 && STARTER_NAMES.length <= 15);
  assert.equal(new Set(STARTER_NAMES).size, STARTER_NAMES.length);
  const live = [
    { name: 'search', group: 'knowledge-drive' },
    { name: 'message_post', group: 'chat' },
    { name: 'task_update', group: 'tasks' },
    { name: 'note_get', group: 'knowledge-drive', alias: true },
  ] as const;
  assert.deepEqual(selectCatalog(live), live);
  assert.deepEqual(selectCatalog(live, []), [live[0]]);
  assert.deepEqual(selectCatalog(live, ['tasks', 'knowledge-drive']), [live[0], live[2]]);
  assert.deepEqual(selectCatalog([], ['apps', 'personal', 'management', 'calendar']), []);
});
