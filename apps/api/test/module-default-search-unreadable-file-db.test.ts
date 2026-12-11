import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, mock } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { backfillDefaultModuleRecordSearch, createModuleRecord, humanModuleActor, installModuleFromManifest,
  searchModuleRecords, upgradeModuleInstallationToManifest } from '../src/lib/module-service.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { searchAuthorizedModuleResources } from '../src/lib/resource-search-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A stored app file that can no longer be read is treated as "this app
// declares no search block": its records are named from their data, every
// other app keeps working, and nothing throws a server error.

const url = safeTestDatabaseUrl();
const options = { skip: !url };
const client = new pg.Client({ connectionString: url });
let connected = false;
const fixtures: { orgId: string; ownerId: string }[] = [];
after(async () => {
  if (connected) {
    for (const { orgId, ownerId } of fixtures.reverse()) {
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role = 'replica'");
      for (const table of ['cross_references', 'audit_log', 'module_record_relations', 'module_mutation_receipts', 'module_records',
        'module_versions', 'module_installations', 'org_members']) {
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

type Field = { key: string; label: string; type: string };
const code: Field = { key: 'code', label: 'Code', type: 'text' };
const heading: Field = { key: 'heading', label: 'Title', type: 'text' };
const notes: Field = { key: 'notes', label: 'Notes', type: 'long_text' };
const title: Field = { key: 'title', label: 'Title', type: 'text' };
const UNREADABLE = { schema_version: '1', marker: 'UnreadableBodyMarkerqz' };

async function org() {
  if (!connected) { await client.connect(); connected = true; }
  const orgId = randomUUID(), ownerId = randomUUID();
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$1,$1)', [orgId]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [ownerId, 'Fictional Ines Varga', `${ownerId}@example.test`]);
  await client.query("INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true)", [randomUUID(), orgId, ownerId]);
  fixtures.push({ orgId, ownerId });
  return humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
}
async function app(actor: ReturnType<typeof humanModuleActor>, fields: Field[]) {
  const slug = `unreadable-${randomUUID().slice(0, 8)}`;
  const manifest = { schema_version: '1', id: `test.${slug}`, slug, name: 'Fictional boat register', version: '1.0.0',
    collections: [{ key: 'rows', name: 'Rows', fields }] };
  const installed = await installModuleFromManifest(actor, manifest, { source: 'sideloaded' });
  const create = async (data: Record<string, string>) => (await createModuleRecord(actor, { module_id: installed.module_id,
    collection_key: 'rows', data, expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID() })).record!;
  const next = (nextFields: Field[]) => ({ ...manifest, version: '1.1.0', collections: [{ ...manifest.collections[0]!, fields: nextFields }] });
  const upgrade = (value: unknown) => upgradeModuleInstallationToManifest(actor, slug, value,
    { source: 'sideloaded', expected_active_manifest_digest: installed.manifest_digest });
  return { installed, create, next, upgrade };
}
type Breakage = 'unreadable' | 'digest';
// 'unreadable': the stored file no longer parses. 'digest': it parses, but no longer matches its stored digest.
async function breakStoredFile(installationId: string, how: Breakage = 'unreadable') {
  await client.query('BEGIN');
  await client.query("SET LOCAL session_replication_role = 'replica'");
  if (how === 'unreadable') {
    await client.query('UPDATE module_versions SET manifest=$2::jsonb WHERE installation_id=$1 AND is_active', [installationId, JSON.stringify(UNREADABLE)]);
  } else {
    await client.query(`UPDATE module_versions SET manifest=jsonb_set(manifest, '{name}', '"UnreadableBodyMarkerqz"'::jsonb)
      WHERE installation_id=$1 AND is_active`, [installationId]);
  }
  await client.query('COMMIT');
}
async function blankTitles(installationId: string) {
  await client.query("UPDATE module_records SET search_title='',search_text='',search_subtitle=NULL WHERE installation_id=$1", [installationId]);
}
async function row(id: string) { return (await client.query('SELECT * FROM module_records WHERE id=$1', [id])).rows[0]; }
const hits = async (actor: ReturnType<typeof humanModuleActor>, query: string) =>
  (await searchAuthorizedModuleResources(actor, { query, limit: 25 })).items;

for (const how of ['unreadable', 'digest'] as const) test(`backfill names records of an app whose stored file cannot be used (${how}); search and other apps keep working`, options, async () => {
  const actor = await org();
  const broken = await app(actor, [code, title, notes]);
  const fine = await app(actor, [code, heading, notes]);
  const wren = await broken.create({ code: 'K-7', title: 'Saltmarsh Wrenqz Keelqz', notes: 'Second coat' });
  const rose = await fine.create({ heading: 'Sandpiper Roseqz Keelqz' });
  await blankTitles(broken.installed.id);
  await blankTitles(fine.installed.id);
  await breakStoredFile(broken.installed.id, how);
  const before = await row(wren.id);

  const warn = mock.method(console, 'warn', () => {});
  try {
    await backfillDefaultModuleRecordSearch(1);
    await blankTitles(broken.installed.id);
    await backfillDefaultModuleRecordSearch(1);
    const warnings = warn.mock.calls.map((call) => call.arguments.map(String).join(' '))
      .filter((line) => line.includes(broken.installed.id));
    assert.equal(warnings.length, 1, 'one warning per app, not one per run or per record');
    for (const line of warn.mock.calls.map((call) => call.arguments.map(String).join(' '))) {
      assert.ok(!line.includes('UnreadableBodyMarkerqz'), 'the warning never carries the stored file');
    }
  } finally {
    warn.mock.restore();
  }

  const saved = await row(wren.id);
  assert.equal(saved.search_title, 'Saltmarsh Wrenqz Keelqz');
  assert.equal(saved.search_text, 'Saltmarsh Wrenqz Keelqz');
  assert.equal(saved.revision, before.revision);
  assert.equal(saved.updated_at.toISOString(), before.updated_at.toISOString());
  assert.equal((await row(rose.id)).search_title, 'Sandpiper Roseqz Keelqz');

  // Search never fails because of the broken app. Its records cannot be opened until the app is updated, so they are
  // left out; every other app's records are still found, in the same search.
  assert.deepEqual(await hits(actor, 'Saltmarsh Wrenqz'), []);
  assert.deepEqual((await hits(actor, 'Keelqz')).map((hit) => hit.record_id), [rose.id]);
  assert.equal((await hits(actor, 'Sandpiper Roseqz'))[0]?.record_id, rose.id);
  assert.deepEqual(await hits(actor, 'Second coat'), []);
  const direct = await searchModuleRecords(actor, { query: 'Keelqz', limit: 25 });
  assert.deepEqual(direct.items.map((item) => item.record_id), [rose.id]);
});

test('an uploaded app update over an unreadable stored file is not a server error', options, async () => {
  const actor = await org();
  const broken = await app(actor, [code, heading, notes]);
  const record = await broken.create({ heading: 'Larch Clinkerqz' });
  await breakStoredFile(broken.installed.id);
  await broken.upgrade(broken.next([code, heading, notes, { key: 'extra', label: 'Extra', type: 'text' }]));
  assert.equal((await row(record.id)).search_title, 'Larch Clinkerqz');
  assert.equal((await hits(actor, 'Larch Clinkerqz'))[0]?.record_id, record.id);
});

test('an uploaded app update over an unreadable stored file still refuses to leave named records without a name', options, async () => {
  const actor = await org();
  const broken = await app(actor, [code, heading, notes]);
  const record = await broken.create({ heading: 'Oak Transomqz' });
  await breakStoredFile(broken.installed.id);
  const before = await row(record.id);
  await assert.rejects(broken.upgrade(broken.next([code, { key: 'alias', label: 'Name', type: 'text' }, heading, notes])), (error: unknown) => {
    assert.ok(error instanceof ModuleError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
    assert.match(error.message, /leave 1 rows record\(s\) without a name/);
    return true;
  });
  assert.deepEqual(await row(record.id), before);
});
