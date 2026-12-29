/**
 * The name that is typed to delete an app is the app's name also when one of
 * the two writes an accent as a sign of its own. Real database.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/module-deletion-typed-name-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { deleteApp } from '../src/lib/module-deletion.js';
import { humanModuleActor, installModuleFromManifest } from '../src/lib/module-service.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const opts = { skip: !safeTestDatabaseUrl() && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;

before(async () => {
  if (opts.skip) return;
  ws = await createAgentAccessWorkspace('Names');
  owner = await ws.person('Owner', 'owner');
});
after(async () => {
  if (ws) await dropWorkspace(ws.orgId, [owner]);
  await closeDb();
});

const [composed, split] = ['Caf\u00e9 orders', 'Cafe\u0301 orders'];
for (const [what, slug, stored, typed] of [['stored', 'cafe-one', split, composed], ['typed', 'cafe-two', composed, split]] as const) {
  test(`an accent that is ${what} as two signs is the same letter`, opts, async () => {
    const actor = humanModuleActor({ orgId: ws.orgId, userId: owner, role: 'owner', source: 'rest' });
    const app = await installModuleFromManifest(actor, { schema_version: '1', id: `test.${slug}`, slug, version: '1.0.0', name: stored,
      collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: { title_field: 'name', fields: ['name'] } }] }, { source: 'sideloaded' });
    const remove = (name: string) => deleteApp(actor, app.id, { typed_name: name, active_version_id: app.active_version_id });
    await assert.rejects(remove('Cafe orders'), { code: 'MODULE_DELETE_NAME_MISMATCH' });
    assert.equal((await remove(` ${typed} `)).name, stored);
  });
}
