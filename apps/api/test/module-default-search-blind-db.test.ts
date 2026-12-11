import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { db, closeDb } from '../src/lib/db.js';
import {
  backfillDefaultModuleRecordSearch,
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
  updateModuleInstallation,
  upgradeAppOwnedModuleAdditivelyWithExecutor,
  upgradeModuleInstallationToManifest,
} from '../src/lib/module-service.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { searchAuthorizedModuleResources } from '../src/lib/resource-search-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Blind tests (PR #758): records of an App without a search block are found by
// their title only, named by it everywhere, given it by a one-time backfill,
// and protected from App updates that would leave them without a name.

const url = safeTestDatabaseUrl();
const options = { skip: !url };
const client = new pg.Client({ connectionString: url });
let connected = false;
const fixtures: { orgId: string; ownerId: string }[] = [];
after(async () => {
  if (connected) {
    // Disposable test tenants only. App lifecycle rows are append-only in
    // normal operation, so cleanup uses a transaction-local replica setting.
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

type Field = { key: string; label: string; type: string; required?: boolean; options?: { value: string; label: string }[] };
const code: Field = { key: 'code', label: 'Code', type: 'text' };
const heading: Field = { key: 'heading', label: 'Title', type: 'text' };
const notes: Field = { key: 'notes', label: 'Notes', type: 'long_text' };
const nameField: Field = { key: 'name', label: 'Name', type: 'text' };
const titleField: Field = { key: 'title', label: 'Title', type: 'text' };

async function seed(fields: Field[], opts: { owned?: boolean; slug?: string } = {}) {
  if (!connected) { await client.connect(); connected = true; }
  const orgId = randomUUID(), ownerId = randomUUID();
  const slug = opts.slug ?? `blind-${randomUUID().slice(0, 8)}`;
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$1,$1)', [orgId]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [ownerId, 'Fictional Iris Moor', `${ownerId}@example.test`]);
  await client.query("INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true)", [randomUUID(), orgId, ownerId]);
  fixtures.push({ orgId, ownerId });
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const manifest = { schema_version: '1', id: `test.${slug}`, slug, name: 'Fictional ledger', version: '1.0.0',
    collections: [{ key: 'rows', name: 'Rows', fields }] };
  const installed = await installModuleFromManifest(actor, manifest, { source: 'sideloaded' });
  const appId = randomUUID();
  if (opts.owned) {
    const appVersionId = randomUUID();
    await client.query(`INSERT INTO app_installations (id,org_id,app_id,lineage_key,lineage_authority_type,lineage_authority_id,
      source,state,installed_by_actor_type,installed_by_actor_id,updated_by_actor_type,updated_by_actor_id)
      VALUES ($1,$2,$3,$3,'local_user',$4,'local','staged','human',$4,'human',$4)`, [appId, orgId, `test.${slug}`, ownerId]);
    const digest = `sha256:${'b'.repeat(64)}`;
    await client.query(`INSERT INTO app_versions (id,org_id,installation_id,version,protocol_version,manifest,manifest_digest,
      package_digest,package,created_by_actor_type,created_by_actor_id)
      VALUES ($1,$2,$3,'1.0.0','0','{}',$4,$4,'{}','human',$5)`, [appVersionId, orgId, appId, digest, ownerId]);
    const version = (await client.query('SELECT id FROM module_versions WHERE installation_id=$1 AND is_active', [installed.id])).rows[0];
    await client.query(`INSERT INTO app_module_bindings (id,org_id,app_installation_id,app_version_id,module_installation_id,module_version_id,module_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), orgId, appId, appVersionId, installed.id, version.id, installed.module_id]);
  }
  const create = async (data: Record<string, unknown>) => (await createModuleRecord(actor, { module_id: installed.module_id,
    collection_key: 'rows', data, expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID() } as never)).record!;
  const next = (nextFields: Field[]) => ({ ...manifest, version: '1.1.0',
    collections: [{ ...manifest.collections[0]!, fields: nextFields }] });
  const upgrade = (value: unknown) => opts.owned
    ? db.transaction(tx => upgradeAppOwnedModuleAdditivelyWithExecutor(tx, actor, { app_installation_id: appId,
      module_installation_id: installed.id, expected_active_manifest_digest: installed.manifest_digest, manifest: value }))
    : upgradeModuleInstallationToManifest(actor, slug, value, { source: 'sideloaded', expected_active_manifest_digest: installed.manifest_digest });
  return { actor, orgId, ownerId, slug, installed, create, next, upgrade };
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
async function eraseProjection(id: string) {
  await client.query("UPDATE module_records SET search_title='',search_text='',search_subtitle=NULL WHERE id=$1", [id]);
}
const hits = async (actor: ReturnType<typeof humanModuleActor>, query: string) => (await searchAuthorizedModuleResources(actor, { query, limit: 25 })).items;
const titlesOf = async (actor: ReturnType<typeof humanModuleActor>, query: string) => (await hits(actor, query)).map(item => item.title).sort();

const uploadedRefusal = (from: string, to: string, count: number) => (e: unknown) => {
  assert.ok(e instanceof ModuleError, String(e));
  assert.equal(e.status, 409);
  assert.equal(e.code, 'MODULE_VALIDATION_ERROR');
  assert.match(e.message, new RegExp(`leave ${count} rows record\\(s\\) without a name`));
  assert.ok(e.message.includes(`from ${from} to ${to}`), e.message);
  assert.ok(e.message.includes(`Keep ${from} as their title`), e.message);
  return true;
};
const ownedRefusal = (from: string, to: string) => (e: unknown) => {
  assert.ok(e instanceof ModuleError, String(e));
  assert.equal(e.status, 409);
  assert.equal(e.code, 'MODULE_VALIDATION_ERROR');
  assert.ok(e.message.includes(`(${from} to ${to})`), e.message);
  assert.ok(e.message.includes(`Keep ${from} as their title`), e.message);
  return true;
};

// --- Spec 1/2: found by title only, named by it -----------------------------

test('only the title is searchable: number, select label, long text and other text fields are not', options, async () => {
  const colour: Field = { key: 'colour', label: 'Colour', type: 'single_select', options: [{ value: 'teal', label: 'Teal Optblq' }] };
  const amount: Field = { key: 'amount', label: 'Amount', type: 'number' };
  const f = await seed([code, amount, colour, notes, heading]);
  const r = await f.create({ code: 'CodeLeakblq', amount: 7350291, colour: 'teal', notes: 'NotesLeakblq', heading: 'Lantern Quayblq' });
  const found = await hits(f.actor, 'Lantern Quayblq');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.record_id, r.id);
  assert.equal(found[0]!.title, 'Lantern Quayblq');
  assert.equal(found[0]!.subtitle, null);
  for (const leak of ['CodeLeakblq', '7350291', 'Teal Optblq', 'teal', 'NotesLeakblq']) {
    assert.ok(!JSON.stringify(found[0]).includes(leak), `hit carries ${leak}`);
    assert.deepEqual(await hits(f.actor, leak), [], `found by ${leak}`);
  }
});

test('LIKE wildcards in a query are literal, never match-anything', options, async () => {
  const f = await seed([code, nameField]);
  await f.create({ name: '100% Pure_blq' });
  await f.create({ name: 'Plain Harborblq' });
  await f.create({ name: 'Under_scoreblq' });
  assert.deepEqual(await titlesOf(f.actor, '%'), ['100% Pure_blq']);
  assert.deepEqual(await titlesOf(f.actor, '_'), ['100% Pure_blq', 'Under_scoreblq']);
  assert.deepEqual(await titlesOf(f.actor, '100% Pure_blq'), ['100% Pure_blq']);
  assert.deepEqual(await titlesOf(f.actor, '\\'), []);
});

test('unicode titles are found and named verbatim', options, async () => {
  const f = await seed([code, nameField]);
  const r = await f.create({ code: 'SecretUnicodeblq', name: 'Ørkney 🚢 Wharf 船blq' });
  for (const q of ['🚢 Wharf', 'Ørkney', '船blq']) {
    const found = await hits(f.actor, q);
    assert.equal(found.length, 1, q);
    assert.equal(found[0]!.record_id, r.id);
    assert.equal(found[0]!.title, 'Ørkney 🚢 Wharf 船blq');
  }
});

test('a very long title is stored cut to 200 characters without a broken surrogate, and is still found', options, async () => {
  const f = await seed([nameField]);
  const long = 'LongPrefixblq' + 'y'.repeat(400);
  const boundary = 'Boundaryblq' + 'a'.repeat(188) + '🚢' + 'tail';
  assert.equal(('Boundaryblq' + 'a'.repeat(188)).length, 199);
  const a = await f.create({ name: long });
  const b = await f.create({ name: boundary });
  const storedA = await row(a.id), storedB = await row(b.id);
  assert.equal(storedA.search_title, long.slice(0, 200));
  assert.ok(storedB.search_title.length <= 200);
  assert.ok(boundary.startsWith(storedB.search_title));
  assert.ok(!/[\ud800-\udbff]$/.test(storedB.search_title));
  assert.ok(!storedB.search_title.includes('�'));
  const foundA = await hits(f.actor, 'LongPrefixblq');
  assert.equal(foundA.length, 1);
  assert.ok(foundA[0]!.title.startsWith('LongPrefixblq'));
  assert.ok(foundA[0]!.title.length <= 200);
  assert.equal((await hits(f.actor, 'Boundaryblq'))[0]?.record_id, b.id);
});

test('records with an empty or whitespace-only title are found by nothing, not even their other fields', options, async () => {
  const f = await seed([code, nameField, notes]);
  await f.create({ code: 'BlankCodeblq', name: '   ', notes: 'BlankNotesblq' });
  await f.create({ code: 'MissingCodeblq', notes: 'MissingNotesblq' });
  for (const q of ['BlankCodeblq', 'BlankNotesblq', 'MissingCodeblq', 'MissingNotesblq', '   ']) {
    assert.deepEqual(await hits(f.actor, q), [], q);
  }
});

// --- Spec 5: scoping -------------------------------------------------------

test('the same App installed in two workspaces: each finds only its own records, before and after the backfill', options, async () => {
  const slug = `blind-twin-${randomUUID().slice(0, 8)}`;
  const a = await seed([code, nameField], { slug });
  const b = await seed([code, nameField], { slug });
  assert.equal(a.installed.module_id, b.installed.module_id);
  const ra = await a.create({ name: 'Twin Harbor Alphablq' });
  const rb = await b.create({ name: 'Twin Harbor Betablq' });
  const check = async () => {
    assert.deepEqual((await hits(a.actor, 'Twin Harbor')).map(h => h.record_id), [ra.id]);
    assert.deepEqual((await hits(b.actor, 'Twin Harbor')).map(h => h.record_id), [rb.id]);
    assert.deepEqual(await hits(a.actor, 'Betablq'), []);
    assert.deepEqual(await hits(b.actor, 'Alphablq'), []);
    const scoped = await searchAuthorizedModuleResources(a.actor, { query: 'Twin Harbor', limit: 25, module_id: b.installed.module_id });
    assert.deepEqual(scoped.items.map(h => h.record_id), [ra.id]);
  };
  await check();
  await eraseProjection(ra.id);
  await eraseProjection(rb.id);
  await backfillDefaultModuleRecordSearch(1);
  await check();
});

test('a disabled App gets its legacy titles backfilled but exposes them only once enabled again', options, async () => {
  const f = await seed([code, nameField]);
  const r = await f.create({ name: 'Dormant Pierblq' });
  await updateModuleInstallation(f.actor, f.slug, { enabled: false });
  await eraseProjection(r.id);
  await backfillDefaultModuleRecordSearch(3);
  assert.deepEqual(await hits(f.actor, 'Dormant Pierblq'), []);
  await updateModuleInstallation(f.actor, f.slug, { enabled: true });
  assert.equal((await hits(f.actor, 'Dormant Pierblq'))[0]?.record_id, r.id);
});

// --- Spec 3: backfill ------------------------------------------------------

test('backfill across small batches fills every titled legacy record exactly once and leaves untitled ones untouched', options, async () => {
  const f = await seed([code, heading, notes]);
  const titled = [] as { id: string; title: string }[];
  for (let i = 0; i < 5; i++) {
    const title = `Batch Lighthouse ${i}blq`;
    const r = await f.create({ code: `BatchSecret${i}blq`, heading: title, notes: `BatchNotes${i}blq` });
    titled.push({ id: r.id, title });
  }
  const blankA = await f.create({ code: 'BlankBatchAblq', heading: '  ' });
  const blankB = await f.create({ code: 'BlankBatchBblq' });
  const fresh = await f.create({ heading: 'Fresh Lighthouseblq' });
  for (const r of [...titled, blankA, blankB]) await eraseProjection(r.id);
  const before = new Map<string, Record<string, unknown>>();
  for (const r of [...titled, blankA, blankB, fresh]) before.set(r.id, await row(r.id));

  // Other files may run the global backfill concurrently, so its count is not asserted.
  await backfillDefaultModuleRecordSearch(2);
  for (const { id, title } of titled) {
    const saved = await row(id);
    const prior = before.get(id)! as { revision: number; updated_at: Date; data: unknown; validated_version_id: string };
    assert.equal(saved.search_title, title);
    assert.equal(saved.search_text, title);
    assert.equal(saved.search_subtitle, null);
    assert.equal(saved.revision, prior.revision);
    assert.equal(saved.updated_at.toISOString(), prior.updated_at.toISOString());
    assert.deepEqual(saved.data, prior.data);
    assert.equal(saved.validated_version_id, prior.validated_version_id);
  }
  assert.deepEqual(await row(blankA.id), before.get(blankA.id));
  assert.deepEqual(await row(blankB.id), before.get(blankB.id));
  assert.deepEqual(await row(fresh.id), before.get(fresh.id));
  assert.deepEqual((await hits(f.actor, 'Batch Lighthouse')).map(h => h.title).sort(), titled.map(t => t.title).sort());
  for (const q of ['BatchSecret', 'BatchNotes', 'BlankBatch']) assert.deepEqual(await hits(f.actor, q), [], q);

  const once = await Promise.all([...titled, blankA, blankB, fresh].map(r => row(r.id)));
  await backfillDefaultModuleRecordSearch(1);
  await backfillDefaultModuleRecordSearch();
  assert.deepEqual(await Promise.all([...titled, blankA, blankB, fresh].map(r => row(r.id))), once);
});

test('two backfills running at once still give each record its title once, keeping revision and last edit', options, async () => {
  const f = await seed([code, nameField]);
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push((await f.create({ name: `Parallel Buoy ${i}blq`, code: `ParallelSecret${i}blq` })).id);
  for (const id of ids) await eraseProjection(id);
  const before = await Promise.all(ids.map(row));
  await Promise.all([backfillDefaultModuleRecordSearch(1), backfillDefaultModuleRecordSearch(3)]);
  for (const [index, id] of ids.entries()) {
    const saved = await row(id);
    assert.equal(saved.search_title, `Parallel Buoy ${index}blq`);
    assert.equal(saved.revision, before[index].revision);
    assert.equal(saved.updated_at.toISOString(), before[index].updated_at.toISOString());
  }
  assert.equal((await hits(f.actor, 'Parallel Buoy')).length, 4);
  assert.deepEqual(await hits(f.actor, 'ParallelSecret'), []);
});

// --- Spec 4: App updates without a search block -----------------------------

test('uploaded: changing the title field\'s type off text refuses when a named record would lose its name, atomically', options, async () => {
  const f = await seed([code, nameField, notes]);
  await f.create({ name: 'Typed Nameblq' });
  await f.create({ code: 'HasCodeblq', name: 'Also Namedblq' });
  const before = await snapshot(f.installed.id);
  await assert.rejects(f.upgrade(f.next([code, { ...nameField, type: 'long_text' }, notes])), uploadedRefusal('name', 'code', 1));
  assert.deepEqual(await snapshot(f.installed.id), before);
  assert.equal((await hits(f.actor, 'Typed Nameblq')).length, 1);
});

test('uploaded: changing the title field\'s type off text is allowed when every named record keeps a name, and only the new title is searched', options, async () => {
  const f = await seed([code, nameField, notes]);
  const r = await f.create({ code: 'Successor Codeblq', name: 'Former Nameblq' });
  await f.upgrade(f.next([code, { ...nameField, type: 'long_text' }, notes]));
  assert.equal((await hits(f.actor, 'Successor Codeblq'))[0]?.record_id, r.id);
  assert.deepEqual(await hits(f.actor, 'Former Nameblq'), []);
});

test('uploaded: relabelling the title field away from "Title" refuses when its records have no first-field value', options, async () => {
  const f = await seed([code, heading, notes]);
  await f.create({ heading: 'Relabel Onlyblq' });
  await f.create({ heading: 'Relabel Twoblq', code: '' });
  await f.create({ heading: 'Relabel Safeblq', code: 'Relabel Fallbackblq' });
  const before = await snapshot(f.installed.id);
  await assert.rejects(f.upgrade(f.next([code, { ...heading, label: 'Heading' }, notes])), uploadedRefusal('heading', 'code', 2));
  assert.deepEqual(await snapshot(f.installed.id), before);
});

test('uploaded: reordering two title-like fields refuses when the new first one is empty on a named record', options, async () => {
  const f = await seed([titleField, nameField]);
  await f.create({ title: 'Reorder Onlyblq' });
  const before = await snapshot(f.installed.id);
  await assert.rejects(f.upgrade(f.next([nameField, titleField])), uploadedRefusal('title', 'name', 1));
  assert.deepEqual(await snapshot(f.installed.id), before);
  assert.equal((await hits(f.actor, 'Reorder Onlyblq')).length, 1);
});

test('uploaded: reordering two title-like fields with both filled moves the title and the old one is no longer searched', options, async () => {
  const f = await seed([titleField, nameField]);
  const r = await f.create({ title: 'Reorder Oldblq', name: 'Reorder Newblq' });
  const prior = await row(r.id);
  await f.upgrade(f.next([nameField, titleField]));
  const saved = await row(r.id);
  assert.equal(saved.search_title, 'Reorder Newblq');
  assert.equal(saved.revision, prior.revision);
  assert.equal((await hits(f.actor, 'Reorder Newblq'))[0]?.record_id, r.id);
  assert.deepEqual(await hits(f.actor, 'Reorder Oldblq'), []);
});

test('uploaded: records whose only title is whitespace are not named, so the title may move past them', options, async () => {
  const f = await seed([code, heading, notes]);
  await f.create({ heading: '   ', code: '' });
  await f.create({ heading: '\t\n', notes: 'Whitespace Notesblq' });
  await f.upgrade(f.next([code, { key: 'alias', label: 'Name', type: 'text' }, heading, notes]));
  assert.deepEqual(await hits(f.actor, 'Whitespace Notesblq'), []);
});

test('uploaded: a legacy record awaiting the backfill whose new title is filled may move, and is then found by the new title', options, async () => {
  const f = await seed([code, heading, notes]);
  const r = await f.create({ heading: 'Legacy Oldblq', code: 'Legacy Newblq' });
  await eraseProjection(r.id);
  await f.upgrade(f.next([{ ...code, label: 'Name' }, heading, notes]));
  assert.equal((await hits(f.actor, 'Legacy Newblq'))[0]?.record_id, r.id);
  assert.deepEqual(await hits(f.actor, 'Legacy Oldblq'), []);
  const saved = await row(r.id);
  await backfillDefaultModuleRecordSearch(2);
  assert.deepEqual(await row(r.id), saved);
});

test('App-owned: reordering two title-like fields is refused even when both are filled, changing nothing', options, async () => {
  const f = await seed([titleField, nameField], { owned: true });
  await f.create({ title: 'Owned Oldblq', name: 'Owned Newblq' });
  const before = await snapshot(f.installed.id);
  await assert.rejects(f.upgrade(f.next([nameField, titleField])), ownedRefusal('title', 'name'));
  assert.deepEqual(await snapshot(f.installed.id), before);
  assert.equal((await hits(f.actor, 'Owned Oldblq')).length, 1);
  assert.deepEqual(await hits(f.actor, 'Owned Newblq'), []);
});

test('App-owned: an additive update that keeps the title passes and keeps titles searchable', options, async () => {
  const f = await seed([code, heading], { owned: true });
  const r = await f.create({ heading: 'Owned Keepblq', code: 'Owned Secretblq' });
  await f.upgrade(f.next([code, heading, { key: 'alias', label: 'Name', type: 'text' }]));
  assert.equal((await hits(f.actor, 'Owned Keepblq'))[0]?.record_id, r.id);
  assert.deepEqual(await hits(f.actor, 'Owned Secretblq'), []);
});
