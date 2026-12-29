import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, mock } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { formatModuleRecordResourceId, type DeftModuleManifest } from '@deft/shared/modules';
import { closeDb, db } from '../src/lib/db.js';
import { createModuleRecord, deftyModuleActor, employeeModuleActor, humanModuleActor, installModuleFromManifest, listModuleInstallations,
  listModuleNavigation, listModuleSummaries, updateModuleInstallation } from '../src/lib/module-service.js';
import { linkModuleRecordToTask, listTaskModuleRecordLinks } from '../src/lib/module-task-links.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { DAMAGED_MARK, damageAppFile } from './fixtures/damaged-app-file.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// One app whose stored file cannot be used is left out of the lists. The other apps keep working, and owners and
// admins are told which one is missing.
const options = { skip: !safeTestDatabaseUrl() };
after(closeDb);

const manifest = (slug: string, name: string) => ({ schema_version: '1', id: `workspace.${slug}`, slug, version: '1.0.0', name,
  collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
    search: { title_field: 'name', subtitle_fields: [], fields: ['name'] } }] }) as DeftModuleManifest;

for (const how of ['unreadable', 'digest'] as const) test(`one damaged app file (${how}) leaves the other apps in every list`, options, async (t) => {
  const ws = await createAgentAccessWorkspace('Damaged file');
  const people: string[] = [];
  t.after(() => dropWorkspace(ws.orgId, people));
  const [owner, admin, member, guest] = [await ws.person('Olive', 'owner'), await ws.person('Ada', 'admin'), await ws.person('Mina'), await ws.person('Gus', 'guest')];
  people.push(owner, admin, member, guest);
  const human = (userId: string, role: 'owner' | 'admin' | 'member' | 'guest') => humanModuleActor({ orgId: ws.orgId, userId, role, source: 'rest' });
  const actor = human(owner, 'owner');
  const taskId = await ws.task(owner);
  const apps: Record<string, string> = {}, records: Record<string, string> = {};
  for (const [slug, name] of [['boat-register', 'Boat register'], ['vendor-tracker', 'Vendor tracker']] as const) {
    const app = await installModuleFromManifest(actor, manifest(slug, name), { source: 'sideloaded' });
    await updateModuleInstallation(actor, slug, { agent_access: 'read' });
    apps[slug] = app.id;
    records[slug] = (await createModuleRecord(actor, { module_id: app.module_id, collection_key: 'rows', data: { name }, relations: {},
      expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() } as never)).record!.id;
    await linkModuleRecordToTask(actor, taskId, formatModuleRecordResourceId(records[slug]!));
  }
  /** GET as one person. */
  const get = async (userId: string, role: string, path = '') => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user', { id: userId, org_id: ws.orgId, role, email: 'x@test.invalid', name: 'x' }); await next(); });
    app.route('/api/modules', moduleRoutes);
    const response = await app.request(`/api/modules${path}`);
    return { status: response.status, body: await response.json() as { modules: Array<{ slug: string }>; unreadable_modules?: unknown } };
  };
  const before = await get(owner, 'owner');
  assert.deepEqual(before.body.modules.map((app) => app.slug), ['boat-register', 'vendor-tracker']);
  const restore = await damageAppFile(apps['vendor-tracker']!, how);

  const warn = mock.method(console, 'warn', () => {});
  try {
    const missing = [{ id: apps['vendor-tracker'], slug: 'vendor-tracker', module_id: 'workspace.vendor-tracker', source: 'sideloaded', enabled: true }];
    for (const [userId, role] of [[owner, 'owner'], [admin, 'admin']] as const) {
      const { status, body } = await get(userId, role);
      assert.equal(status, 200);
      assert.deepEqual(body.modules, [before.body.modules[0]], 'the readable app is as before');
      assert.deepEqual(body.unreadable_modules, missing);
      assert.ok(!JSON.stringify(body).includes(DAMAGED_MARK), 'nothing of the damaged file is used');
    }
    const asMember = await get(member, 'member');
    assert.equal(asMember.status, 200);
    assert.deepEqual(asMember.body.modules.map((app) => app.slug), ['boat-register']);
    assert.deepEqual(Object.keys(asMember.body), ['modules'], 'a member is not told');
    const asGuest = await get(guest, 'guest');
    assert.notEqual(asGuest.status, 200);
    assert.ok(!JSON.stringify(asGuest.body).includes('vendor-tracker'));

    assert.deepEqual((await get(member, 'member', '/navigation')).body.modules.map((app) => app.slug), ['boat-register']);
    assert.deepEqual((await listModuleNavigation(actor)).map((app) => app.slug), ['boat-register']);
    const agent = await ws.agent('Robin', owner);
    people.push(agent.userId);
    for (const one of [
      deftyModuleActor({ orgId: ws.orgId, userId: owner, role: 'owner' }),
      employeeModuleActor({ orgId: ws.orgId, employeeId: agent.id, trustLevel: 'standard', scopes: ['read:modules'] }),
    ]) {
      const summaries = await listModuleSummaries(one);
      assert.deepEqual(summaries.map((app) => app.slug), ['boat-register']);
      assert.ok(!JSON.stringify(summaries).includes('vendor'));
    }
    assert.deepEqual((await listTaskModuleRecordLinks(actor, taskId)).map((link) => link.record_id), [records['boat-register']]);

    const lines = warn.mock.calls.map((call) => call.arguments.map(String).join(' '));
    assert.equal(lines.filter((line) => line.includes(apps['vendor-tracker']!)).length, 1, 'said once in the log');
    assert.ok(!lines.some((line) => line.includes(DAMAGED_MARK)));
  } finally { warn.mock.restore(); }

  // Turned off, it is still named to those who manage apps, and its records are still there.
  await restore();
  await updateModuleInstallation(actor, 'vendor-tracker', { enabled: false });
  await damageAppFile(apps['vendor-tracker']!, how);
  assert.equal(((await get(owner, 'owner')).body.unreadable_modules as Array<{ enabled: boolean }>)[0]!.enabled, false);
  assert.equal((await db.execute(sql`SELECT 1 FROM module_records WHERE id = ${records['vendor-tracker']}`)).rows.length, 1);

  // A database that does not answer is an error, not a shorter list.
  const broken = mock.method(db, 'select', () => { throw new Error('connection lost'); });
  try { await assert.rejects(listModuleInstallations(actor), /connection lost/); }
  finally { broken.mock.restore(); }
});
