/**
 * The sets of links that an erased app leaves behind (resource_relation_sets)
 * go after it, in small parts (lib/deleted-app-erase.ts). Real database; the
 * rows are written with SQL.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/deleted-app-erase-sets-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { eraseDeletedApp } from '../src/lib/deleted-app-erase.js';
import { humanModuleActor, installModuleFromManifest } from '../src/lib/module-service.js';
import { handleDeletedAppErase } from '../src/workers/handlers/deleted-app-erase.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const opts = { skip: !safeTestDatabaseUrl() && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const HOUR = 3_600_000;
type Workspace = { orgId: string; owner: string };
let here: Workspace, elsewhere: Workspace;

const q = async (query: ReturnType<typeof sql>) => (await db.execute(query)).rows as Array<Record<string, any>>;
const run = (clocks: Parameters<typeof handleDeletedAppErase>[1] = {}, data = {}) => handleDeletedAppErase({ data }, { uptimeMs: 2 * HOUR, ...clocks });

/** An app with this many linked records: for each a set, a link and a receipt. */
async function appWithSets(count: number, state: 'on' | 'off' | { deletedHoursAgo: number }, { orgId, owner }: Workspace = here): Promise<string> {
  const slug = `a-${randomUUID().slice(0, 8)}`;
  const app = await installModuleFromManifest(humanModuleActor({ orgId, userId: owner, role: 'owner', source: 'rest' }), {
    schema_version: '1', id: `test.${slug}`, slug, version: '1.0.0', name: 'Made-up app',
    collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: { title_field: 'name', fields: ['name'] } }],
  }, { source: 'sideloaded' });
  const each = sql`FROM generate_series(1, ${count}::int) n`;
  await q(sql`INSERT INTO resource_relation_sets (id, org_id, source_provider_kind, source_provider_instance_id, source_resource_type, source_resource_id, relation_key, revision, updated_by_actor_type, updated_by_actor_id)
    SELECT ${app.id} || ':' || n, ${orgId}, 'module', ${app.id}, 'rows', 'r' || n, 'linked', 7, 'human', ${owner} ${each}`);
  await q(sql`INSERT INTO resource_relation_edges (id, org_id, relation_set_id, target_provider_kind, target_provider_instance_id, target_resource_type, target_resource_id, position, created_by_actor_type, created_by_actor_id)
    SELECT ${app.id} || ':e' || n, ${orgId}, ${app.id} || ':' || n, 'module', 'x', 'rows', 'r', 0, 'human', ${owner} ${each}`);
  await q(sql`INSERT INTO resource_relation_receipts (id, org_id, relation_set_id, actor_type, actor_id, idempotency_key, input_digest, result_revision, result_refs)
    SELECT ${app.id} || ':r' || n, ${orgId}, ${app.id} || ':' || n, 'human', ${owner}, ${app.id} || n, ${'sha256:'} || repeat('a', 64), 7, '[]'::jsonb ${each}`);
  if (state === 'off') await q(sql`UPDATE module_installations SET is_enabled = false, disabled_at = now() WHERE id = ${app.id}`);
  if (typeof state === 'object') {
    await q(sql`UPDATE module_installations SET is_deleted = true, deleted_at = (now() AT TIME ZONE 'UTC') - ${state.deletedHoursAgo} * interval '1 hour', deleted_by_actor_type = 'human',
      deleted_by_actor_id = ${owner}, is_enabled = false, disabled_at = now() WHERE id = ${app.id}`);
  }
  return app.id;
}
const due = { deletedHoursAgo: 721 };
const setsOf = (app: string) => q(sql`SELECT * FROM resource_relation_sets WHERE source_provider_instance_id = ${app} ORDER BY id`);
const count = async (app: string) => (await setsOf(app)).length;
const isThere = async (app: string) => (await q(sql`SELECT 1 FROM module_installations WHERE id = ${app}`)).length === 1;
const laterRuns = () => q(sql`SELECT data, extract(epoch FROM run_at - now()::timestamp)::float8 AS seconds FROM job_queue WHERE name = 'deleted-app-erase' AND dedupe_key LIKE '%more%'`);

before(async () => {
  if (opts.skip) return;
  const make = async (label: string) => {
    const ws = await createAgentAccessWorkspace(label);
    return { orgId: ws.orgId, owner: await ws.person('Owner', 'owner') };
  };
  [here, elsewhere] = [await make('Sets'), await make('Sets elsewhere')];
});
beforeEach(async () => { if (!opts.skip) await q(sql`DELETE FROM job_queue WHERE name = 'deleted-app-erase'`); });
after(async () => {
  if (here) {
    await q(sql`DELETE FROM job_queue WHERE name = 'deleted-app-erase'`);
    for (const { orgId, owner } of [here, elsewhere]) await dropWorkspace(orgId, [owner]);
  }
  await closeDb();
});

test('the erase of an app leaves only emptied sets, and a run without an app that is due takes them away', opts, async () => {
  const app = await appWithSets(45, due);
  assert.equal(await eraseDeletedApp({ id: app, org_id: here.orgId }), true);
  // The server stopped here.
  assert.deepEqual([await isThere(app), await count(app)], [false, 45]);
  for (const table of ['resource_relation_edges', 'resource_relation_receipts']) {
    assert.equal((await q(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE relation_set_id LIKE ${`${app}:%`}`)).length, 0, table);
  }
  await run();
  assert.equal(await count(app), 0);
  assert.equal((await laterRuns()).length, 0);
});

test('one run erases an app and its sets; the sets of every app that is there stay as they are', opts, async () => {
  const gone = [await appWithSets(3, due), await appWithSets(2, due, elsewhere)];
  const kept = [await appWithSets(2, 'on'), await appWithSets(2, 'off'), await appWithSets(2, { deletedHoursAgo: 1 }), await appWithSets(2, 'on', elsewhere)];
  await q(sql`INSERT INTO resource_relation_sets (id, org_id, source_provider_kind, source_provider_instance_id, source_resource_type, source_resource_id, relation_key, revision, updated_by_actor_type, updated_by_actor_id)
    VALUES (${randomUUID()}, ${here.orgId}, 'core', 'tasks', 'task', 'a-task', 'related', 3, 'human', ${here.owner})`);
  const all = async () => [...(await Promise.all(kept.map(setsOf))), await q(sql`SELECT * FROM resource_relation_sets WHERE org_id = ${here.orgId} AND source_provider_kind = 'core'`)];
  const before = await all();
  assert.deepEqual(before.map((sets) => sets.map(({ revision }) => revision)), [[7, 7], [7, 7], [7, 7], [7, 7], [3]]);
  await run();
  for (const app of gone) assert.deepEqual([await isThere(app), await count(app)], [false, 0]);
  assert.deepEqual(await all(), before);
});

test('when the time runs out with sets left, one later run is queued and takes the rest', opts, async () => {
  const app = await appWithSets(45, due);
  let looks = 0;
  // The app, then one part of the sets.
  await run({ beganMs: () => { looks += 1; return looks > 2 ? 60_000 : 59_999; } });
  assert.deepEqual([await isThere(app), await count(app)], [false, 25]);
  const later = await laterRuns();
  assert.equal(later.length, 1);
  assert.ok(Math.abs(later[0]!.seconds - 600) < 30);
  await run({}, later[0]!.data);
  assert.equal(await count(app), 0);
  assert.equal((await laterRuns()).length, 1, 'nothing is left, so no other run');
  // The time is over, but nothing is left.
  await q(sql`DELETE FROM job_queue WHERE name = 'deleted-app-erase'`);
  await run({ beganMs: () => 60_000 });
  assert.equal((await laterRuns()).length, 0);
});

test('a part that fails leaves the app erased, is logged once without names, and waits for the next run', opts, async (t: TestContext) => {
  const app = await appWithSets(3, due);
  const name = `sets_fail_${randomUUID().slice(0, 8)}`;
  await db.execute(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.source_provider_instance_id = '${app}' THEN RAISE EXCEPTION 'secret value'; END IF; RETURN OLD; END $$`));
  await db.execute(sql.raw(`CREATE TRIGGER ${name} BEFORE DELETE ON resource_relation_sets FOR EACH ROW EXECUTE FUNCTION ${name}()`));
  const said: string[] = [];
  for (const kind of ['warn', 'log', 'error'] as const) t.mock.method(console, kind, (...words: unknown[]) => { said.push(words.join(' ')); });
  try { await run(); } finally {
    await db.execute(sql.raw(`DROP TRIGGER ${name} ON resource_relation_sets`));
    await db.execute(sql.raw(`DROP FUNCTION ${name}()`));
  }
  assert.deepEqual([await isThere(app), await count(app)], [false, 3]);
  assert.equal(said.filter((line) => line.includes('could not be deleted')).length, 1);
  assert.doesNotMatch(said.join('\n'), new RegExp(`secret value|Made-up|${app}`));
  assert.equal((await laterRuns()).length, 0);
  await run();
  assert.equal(await count(app), 0);
});

test('two runs at once take the sets away together', opts, async () => {
  const app = await appWithSets(200, due);
  await eraseDeletedApp({ id: app, org_id: here.orgId });
  await Promise.all([run(), run()]);
  assert.equal(await count(app), 0);
});
