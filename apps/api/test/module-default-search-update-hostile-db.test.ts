import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { db, closeDb } from '../src/lib/db.js';
import { backfillDefaultModuleRecordSearch, createModuleRecord, humanModuleActor, installModuleFromManifest,
  upgradeModuleInstallationToManifest, upgradeAppOwnedModuleAdditivelyWithExecutor } from '../src/lib/module-service.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { searchAuthorizedModuleResources } from '../src/lib/resource-search-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const options = { skip: !url };
const client = new pg.Client({ connectionString: url });
let connected = false;
const fixtures: { orgId: string; ownerId: string }[] = [];
after(async () => {
  if (connected) {
    // These are disposable test tenants only. App lifecycle rows are append-only
    // in normal operation, so cleanup uses a transaction-local replica setting.
    for (const { orgId, ownerId } of fixtures.reverse()) {
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role = 'replica'");
      for (const table of ['cross_references', 'audit_log', 'app_module_bindings', 'app_versions', 'app_installations',
        'module_record_relations', 'module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'org_members']) {
        await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      }
      await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
      await client.query('DELETE FROM users WHERE id=$1', [ownerId]);
      await client.query('COMMIT');
    }
    await client.end();
  }
  await closeDb();
});
type Field = { key: string; label: string; type: string; required?: boolean };
const code: Field = { key: 'code', label: 'Code', type: 'text' };
const heading: Field = { key: 'heading', label: 'Title', type: 'text' };
const notes: Field = { key: 'notes', label: 'Notes', type: 'long_text' };
const intruder: Field = { key: 'alias', label: '  nAmE  ', type: 'text' };
async function seed(fields: Field[], owned: boolean) {
  if (!connected) { await client.connect(); connected = true; }
  const orgId = randomUUID(), ownerId = randomUUID(), slug = `roundthree-${randomUUID().slice(0, 8)}`;
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$1,$1)', [orgId]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [ownerId, 'Fictional Mara Vale', `${ownerId}@example.test`]);
  await client.query("INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true)", [randomUUID(), orgId, ownerId]);
  fixtures.push({ orgId, ownerId });
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const manifest = { schema_version: '1', id: `test.${slug}`, slug, name: 'Fictional register', version: '1.0.0',
    collections: [{ key: 'rows', name: 'Rows', fields }] };
  const installed = await installModuleFromManifest(actor, manifest, { source: 'sideloaded' });
  const appId = randomUUID();
  if (owned) {
    const appVersionId = randomUUID();
    await client.query(`INSERT INTO app_installations (id,org_id,app_id,lineage_key,lineage_authority_type,lineage_authority_id,
      source,state,installed_by_actor_type,installed_by_actor_id,updated_by_actor_type,updated_by_actor_id)
      VALUES ($1,$2,$3,$3,'local_user',$4,'local','staged','human',$4,'human',$4)`, [appId, orgId, `test.${slug}`, ownerId]);
    const digest = `sha256:${'a'.repeat(64)}`;
    await client.query(`INSERT INTO app_versions (id,org_id,installation_id,version,protocol_version,manifest,manifest_digest,
      package_digest,package,created_by_actor_type,created_by_actor_id)
      VALUES ($1,$2,$3,'1.0.0','0','{}',$4,$4,'{}','human',$5)`, [appVersionId, orgId, appId, digest, ownerId]);
    const version = (await client.query('SELECT id FROM module_versions WHERE installation_id=$1 AND is_active', [installed.id])).rows[0];
    await client.query(`INSERT INTO app_module_bindings (id,org_id,app_installation_id,app_version_id,module_installation_id,module_version_id,module_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), orgId, appId, appVersionId, installed.id, version.id, installed.module_id]);
  }
  const create = async (data: Record<string, string>) => (await createModuleRecord(actor, { module_id: installed.module_id,
    collection_key: 'rows', data, expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID() })).record!;
  const next = (fields: Field[], search?: { title_field: string; fields: string[] }) => ({ ...manifest, version: '1.1.0',
    collections: [{ ...manifest.collections[0]!, fields, ...(search ? { search } : {}) }] });
  const upgrade = (value: unknown) => owned
    ? db.transaction(tx => upgradeAppOwnedModuleAdditivelyWithExecutor(tx, actor, { app_installation_id: appId,
      module_installation_id: installed.id, expected_active_manifest_digest: installed.manifest_digest, manifest: value }))
    : upgradeModuleInstallationToManifest(actor, slug, value, { source: 'sideloaded', expected_active_manifest_digest: installed.manifest_digest });
  return { actor, orgId, installed, create, next, upgrade };
}
async function snapshot(installationId: string) {
  return {
    installation: (await client.query('SELECT * FROM module_installations WHERE id=$1', [installationId])).rows,
    versions: (await client.query('SELECT * FROM module_versions WHERE installation_id=$1 ORDER BY id', [installationId])).rows,
    records: (await client.query('SELECT * FROM module_records WHERE installation_id=$1 ORDER BY id', [installationId])).rows,
    audit: (await client.query('SELECT * FROM audit_log WHERE org_id=(SELECT org_id FROM module_installations WHERE id=$1) ORDER BY id', [installationId])).rows,
  };
}
async function row(id: string) { return (await client.query('SELECT * FROM module_records WHERE id=$1', [id])).rows[0]; }
const hits = async (actor: ReturnType<typeof humanModuleActor>, query: string) => (await searchAuthorizedModuleResources(actor, { query, limit: 25 })).items;

const conflict = (from: string, to: string, count?: number) => (e: unknown) => {
  assert.ok(e instanceof ModuleError);
  assert.equal(e.status, 409);
  assert.equal(e.code, 'MODULE_VALIDATION_ERROR');
  if (count !== undefined) {
    assert.match(e.message, new RegExp(`leave ${count} rows record`));
    assert.ok(e.message.includes(`from ${from} to ${to}`));
    assert.ok(e.message.endsWith(`Keep ${from} as their title: add new fields after it, under a key and label other than "title" or "name".`));
  } else {
    assert.ok(e.message.includes(`(${from} to ${to})`));
    assert.match(e.message, /add new fields after it/);
    assert.match(e.message, /key and label other than "title" or "name"/);
  }
  return true;
};
const scenarios = [
  { name: 'case/whitespace label takeover', initial: [code, heading, notes], next: [code, intruder, heading, notes], from: 'heading', to: 'alias' },
  { name: 'new first-field fallback', initial: [code, notes], next: [{ key: 'prefix', label: 'Prefix', type: 'text' }, code, notes], from: 'code', to: 'prefix' },
  { name: 'Name appended after first-field fallback', initial: [code, notes], next: [code, notes, intruder], from: 'code', to: 'alias' },
];
for (const owned of [false, true]) {
  for (const scenario of scenarios) {
    test(`${owned ? 'App-owned' : 'uploaded'} refuses ${scenario.name} atomically`, options, async () => {
      const f = await seed(scenario.initial, owned);
      await f.create({ [scenario.from]: 'FictionalNamedHarborqz' });
      const before = await snapshot(f.installed.id);
      await assert.rejects(f.upgrade(f.next(scenario.next)), conflict(scenario.from, scenario.to, owned ? undefined : 1));
      assert.deepEqual(await snapshot(f.installed.id), before);
      assert.equal((await hits(f.actor, 'FictionalNamedHarborqz')).length, 1);
    });
  }
  test(`${owned ? 'App-owned' : 'uploaded'} empty collection title move`, options, async () => {
    const f = await seed([code, heading, notes], owned);
    if (owned) await assert.rejects(f.upgrade(f.next([code, intruder, heading, notes])), conflict('heading', 'alias'));
    else await f.upgrade(f.next([code, intruder, heading, notes]));
  });
  test(`${owned ? 'App-owned' : 'uploaded'} keeps title when a nontext Name precedes it and text Name follows`, options, async () => {
    const f = await seed([code, heading, notes], owned);
    const r = await f.create({ code: 'SecretCodeqz', heading: 'RetainedHarborqz', notes: 'SecretNotesqz' });
    const before = await row(r.id);
    await f.upgrade(f.next([{ key: 'metric', label: 'Name', type: 'number' }, code, heading, notes, intruder]));
    assert.equal((await hits(f.actor, 'RetainedHarborqz'))[0]?.record_id, r.id);
    for (const q of ['SecretCodeqz', 'SecretNotesqz']) assert.deepEqual(await hits(f.actor, q), []);
    const saved = await row(r.id);
    assert.equal(saved.revision, before.revision);
    assert.equal(saved.updated_at.toISOString(), before.updated_at.toISOString());
    await backfillDefaultModuleRecordSearch(2);
    assert.deepEqual(await row(r.id), saved);
  });
}

test('uploaded counts only named records that lose a title and rolls all changes back', options, async () => {
  const f = await seed([code, heading, notes], false);
  await f.create({ heading: 'MissingOneqz' });
  await f.create({ heading: 'MissingTwoqz', code: '   ' });
  await f.create({ heading: 'SafeOldqz', code: 'SafeNewqz' });
  await f.create({ notes: 'NeverNamedqz' });
  const before = await snapshot(f.installed.id);
  await assert.rejects(f.upgrade(f.next([{ ...code, label: 'Name' }, heading, notes])), conflict('heading', 'code', 2));
  assert.deepEqual(await snapshot(f.installed.id), before);
});

test('uploaded moves populated titles, clears old titles, and preserves edits for every record', options, async () => {
  const f = await seed([code, heading, notes], false);
  const a = await f.create({ heading: 'OldAlphaqz', code: 'NewAlphaqz', notes: 'SecretAlphaqz' });
  const b = await f.create({ heading: 'OldBetaqz', code: 'NewBetaqz' });
  const c = await f.create({ notes: 'UnnamedSecretqz' });
  const before = await Promise.all([a, b, c].map(r => row(r.id)));
  await f.upgrade(f.next([{ ...code, label: 'Name' }, heading, notes]));
  for (const [index, title] of ['NewAlphaqz', 'NewBetaqz', ''].entries()) {
    const saved = await row([a,b,c][index]!.id);
    assert.equal(saved.search_title, title);
    assert.equal(saved.search_text, title);
    assert.equal(saved.revision, before[index].revision);
    assert.equal(saved.updated_at.toISOString(), before[index].updated_at.toISOString());
    assert.notEqual(saved.validated_version_id, before[index].validated_version_id);
  }
  for (const q of ['OldAlphaqz', 'OldBetaqz', 'SecretAlphaqz', 'UnnamedSecretqz']) assert.deepEqual(await hits(f.actor, q), []);
  assert.equal((await hits(f.actor, 'NewAlphaqz'))[0]?.record_id, a.id);
  assert.equal((await hits(f.actor, 'NewBetaqz'))[0]?.record_id, b.id);
});

test('App-owned rejects a move even when every replacement title is filled', options, async () => {
  const f = await seed([code, heading, notes], true);
  await f.create({ heading: 'OldOwnedqz', code: 'NewOwnedqz' });
  const before = await snapshot(f.installed.id);
  await assert.rejects(f.upgrade(f.next([{ ...code, label: 'Name' }, heading, notes])), conflict('heading', 'code'));
  assert.deepEqual(await snapshot(f.installed.id), before);
});

test('uploaded explicit search permits a deliberate title change and wider search', options, async () => {
  const f = await seed([{ ...code, required: true }, heading, notes], false);
  const r = await f.create({ code: 'DeclaredHarborqz', heading: 'FormerHarborqz', notes: 'ExpandedNotesqz' });
  await f.upgrade(f.next([{ ...code, required: true }, intruder, heading, notes], { title_field: 'code', fields: ['code', 'notes'] }));
  assert.equal((await hits(f.actor, 'ExpandedNotesqz'))[0]?.title, 'DeclaredHarborqz');
  assert.deepEqual(await hits(f.actor, 'FormerHarborqz'), []);
  const saved = await row(r.id);
  await backfillDefaultModuleRecordSearch(1);
  assert.deepEqual(await row(r.id), saved);
});

test('uploaded protects named legacy records whose search projection has not been backfilled', options, async () => {
  const f = await seed([code, heading, notes], false);
  const r = await f.create({ heading: 'LegacyNamedHarborqz' });
  await client.query("UPDATE module_records SET search_title='',search_text='' WHERE id=$1", [r.id]);
  const before = await snapshot(f.installed.id);
  await assert.rejects(f.upgrade(f.next([code, intruder, heading, notes])), conflict('heading', 'alias', 1));
  assert.deepEqual(await snapshot(f.installed.id), before);
});

test('backfill skips an inactive validated version, then fills it after a valid App update', options, async () => {
  const f = await seed([code, heading, notes], false);
  const r = await f.create({ heading: 'ActiveHarborqz' });
  const original = await row(r.id);
  const inactiveId = randomUUID();
  await client.query(`INSERT INTO module_versions (id,org_id,installation_id,version,manifest,manifest_digest,is_active,created_by_actor_type,created_by_actor_id)
    SELECT $1,org_id,installation_id,'0.9.0',manifest,manifest_digest,false,created_by_actor_type,created_by_actor_id FROM module_versions WHERE id=$2`, [inactiveId, original.validated_version_id]);
  await client.query("UPDATE module_records SET search_title='',search_text='',validated_version_id=$2 WHERE id=$1", [r.id, inactiveId]);
  const before = await row(r.id);
  await backfillDefaultModuleRecordSearch(1);
  assert.deepEqual(await row(r.id), before);
  await f.upgrade(f.next([code, heading, notes, { key: 'extra', label: 'Extra', type: 'text' }]));
  assert.equal((await hits(f.actor, 'ActiveHarborqz'))[0]?.record_id, r.id);
  const saved = await row(r.id);
  await backfillDefaultModuleRecordSearch(1);
  assert.deepEqual(await row(r.id), saved);
});
