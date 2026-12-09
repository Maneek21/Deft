import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { archiveModuleRecord, backfillDefaultModuleRecordSearch, createModuleRecord, deftyModuleActor, employeeModuleActor, humanModuleActor, installModuleFromManifest, updateModuleInstallation, updateModuleRecord } from '../src/lib/module-service.js';
import { searchAuthorizedModuleResources } from '../src/lib/resource-search-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const options = { skip: !url };
const fixtures: { orgId: string; ownerId: string }[] = [];
const client = new pg.Client({ connectionString: url });
let connected = false;
after(async () => {
  if (connected) {
    for (const { orgId, ownerId } of fixtures.reverse()) {
      for (const table of ['cross_references', 'audit_log', 'module_record_relations', 'module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'agent_employees', 'org_members']) {
        await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
      }
      await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
      await client.query('DELETE FROM users WHERE id=$1', [ownerId]);
    }
    await client.end();
  }
  await closeDb();
});

async function seed(explicit = false) {
  if (!connected) { await client.connect(); connected = true; }
  const orgId = randomUUID(), ownerId = randomUUID(), slug = `hostile-${randomUUID().slice(0, 8)}`;
  await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$1,$1)', [orgId]);
  await client.query('INSERT INTO users (id,name,email) VALUES ($1,$2,$3)', [ownerId, 'Fictional tester', `${ownerId}@example.test`]);
  await client.query("INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true)", [randomUUID(), orgId, ownerId]);
  fixtures.push({ orgId, ownerId });
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const manifest = { schema_version: '1', id: `test.${slug}`, slug, version: '1.0.0', name: 'Fictional register', collections: [{ key: 'rows', name: 'Rows', fields: [
    { key: 'code', label: 'Code', type: 'text', required: explicit },
    { key: 'heading', label: 'Title', type: 'text' },
    { key: 'notes', label: 'Notes', type: 'long_text' },
  ], ...(explicit ? { search: { title_field: 'code', fields: ['code', 'notes'] } } : {}) }] };
  const installed = await installModuleFromManifest(actor, manifest, { source: 'sideloaded' });
  const create = async (data: Record<string, string>) => (await createModuleRecord(actor, { module_id: installed.module_id, collection_key: 'rows', data,
    expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID() })).record!;
  return { actor, orgId, ownerId, slug, installed, create };
}
const search = async (actor: Parameters<typeof searchAuthorizedModuleResources>[0], query: string, limit = 25) => (await searchAuthorizedModuleResources(actor, { query, limit })).items;
async function eraseProjection(id: string) {
  await client.query("UPDATE module_records SET search_title='',search_text='',search_subtitle=NULL WHERE id=$1", [id]);
}
async function row(id: string) { return (await client.query('SELECT * FROM module_records WHERE id=$1', [id])).rows[0]; }

test('label-selected title is searchable, but neither first field nor notes leak', options, async () => {
  const f = await seed();
  const r = await f.create({ code: 'SecretCodexq', heading: 'PublicHarborxq', notes: 'SecretNotexq' });
  const hits = await search(f.actor, 'PublicHarborxq');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.title, 'PublicHarborxq');
  assert.equal(hits[0]!.record_id, r.id);
  assert.deepEqual(await search(f.actor, 'SecretCodexq'), []);
  assert.deepEqual(await search(f.actor, 'SecretNotexq'), []);
});

test('explicit search overrides a labelled Title, including notes eligibility', options, async () => {
  const f = await seed(true);
  await f.create({ code: 'DeclaredCodexq', heading: 'HiddenHeadingxq', notes: 'DeclaredNotexq' });
  assert.equal((await search(f.actor, 'DeclaredNotexq'))[0]?.title, 'DeclaredCodexq');
  assert.deepEqual(await search(f.actor, 'HiddenHeadingxq'), []);
});

test('removing the optional title clears stale index entries without indexing other fields', options, async () => {
  const f = await seed();
  const r = await f.create({ code: 'HiddenCodexq', heading: 'OldHeadingxq', notes: 'HiddenNotexq' });
  await updateModuleRecord(f.actor, { record_id: r.id, patch: {}, unset_fields: ['heading'], relations: {}, expected_revision: r.revision,
    expected_manifest_digest: f.installed.manifest_digest, idempotency_key: randomUUID() });
  for (const q of ['OldHeadingxq', 'HiddenCodexq', 'HiddenNotexq']) assert.deepEqual(await search(f.actor, q), []);
  await backfillDefaultModuleRecordSearch(2);
  for (const q of ['OldHeadingxq', 'HiddenCodexq', 'HiddenNotexq']) assert.deepEqual(await search(f.actor, q), []);
});

test('default titles respect workspace isolation and guest denial', options, async () => {
  const f = await seed(), other = await seed();
  await f.create({ heading: 'IsolatedHarborxq' });
  assert.deepEqual(await search(other.actor, 'IsolatedHarborxq'), []);
  const guest = humanModuleActor({ orgId: f.orgId, userId: f.ownerId, role: 'guest', source: 'rest' });
  await assert.rejects(() => search(guest, 'IsolatedHarborxq'), /Guests cannot access workspace apps/);
});

test('disabled and deleted Apps never expose default titles', options, async () => {
  const f = await seed();
  await f.create({ heading: 'LifecycleHarborxq' });
  await updateModuleInstallation(f.actor, f.slug, { enabled: false });
  assert.deepEqual(await search(f.actor, 'LifecycleHarborxq'), []);
  await updateModuleInstallation(f.actor, f.slug, { enabled: true });
  assert.equal((await search(f.actor, 'LifecycleHarborxq')).length, 1);
  await client.query('UPDATE module_installations SET is_deleted=true,deleted_at=now(),deleted_by_actor_type=\'human\',deleted_by_actor_id=$2 WHERE id=$1', [f.installed.id, f.ownerId]);
  assert.deepEqual(await search(f.actor, 'LifecycleHarborxq'), []);
});

test('archived records stay hidden before and after backfill', options, async () => {
  const f = await seed();
  const r = await f.create({ heading: 'ArchivedHarborxq' });
  await archiveModuleRecord(f.actor, { record_id: r.id, expected_revision: r.revision, expected_manifest_digest: f.installed.manifest_digest, idempotency_key: randomUUID() });
  await eraseProjection(r.id);
  await backfillDefaultModuleRecordSearch(2);
  assert.deepEqual(await search(f.actor, 'ArchivedHarborxq'), []);
});

test('Defty and employee access is gated and immediately revoked', options, async () => {
  const f = await seed();
  await f.create({ heading: 'AgentHarborxq' });
  const employeeId = randomUUID();
  await client.query("INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by) VALUES ($1,$2,$3,'Fictional employee',$4,'custom','Test','conservative',$3)", [employeeId, f.orgId, f.ownerId, `tester-${employeeId}`]);
  const actors = [deftyModuleActor({ orgId: f.orgId, userId: f.ownerId, role: 'owner' }), employeeModuleActor({ orgId: f.orgId, employeeId, trustLevel: 'conservative', source: 'mcp' })];
  for (const access of ['none', 'read', 'write', 'none'] as const) {
    await updateModuleInstallation(f.actor, f.slug, { agent_access: access });
    for (const actor of actors) assert.equal((await search(actor, 'AgentHarborxq')).length, access === 'none' ? 0 : 1, `${actor.kind}/${access}`);
  }
});

test('backfill keeps timestamps and revision and does not overwrite an existing projection', options, async () => {
  const f = await seed();
  const old = await f.create({ heading: 'HistoricalHarborxq', notes: 'HistoricalSecretxq' });
  const current = await f.create({ heading: 'CurrentHarborxq' });
  await eraseProjection(old.id);
  const before = await row(old.id), currentBefore = await row(current.id);
  await backfillDefaultModuleRecordSearch(2);
  const afterRow = await row(old.id);
  assert.equal(afterRow.search_title, 'HistoricalHarborxq');
  assert.equal(afterRow.search_text, 'HistoricalHarborxq');
  assert.equal(afterRow.revision, before.revision);
  assert.equal(afterRow.updated_at.toISOString(), before.updated_at.toISOString());
  assert.deepEqual(await row(current.id), currentBefore);
  assert.deepEqual(await search(f.actor, 'HistoricalSecretxq'), []);
  await backfillDefaultModuleRecordSearch(2);
  assert.deepEqual(await row(old.id), afterRow);
});

test('backfill honors declared search instead of inferring a labelled title', options, async () => {
  const f = await seed(true);
  const r = await f.create({ code: 'DeclaredLegacyxq', heading: 'InferredLegacyxq', notes: 'DeclaredLegacyNotesxq' });
  await eraseProjection(r.id);
  const before = await row(r.id);
  await backfillDefaultModuleRecordSearch(2);
  const result = await row(r.id);
  assert.equal(result.search_title, 'DeclaredLegacyxq');
  assert.equal(result.search_text, 'DeclaredLegacyxq\nDeclaredLegacyNotesxq');
  assert.equal(result.revision, before.revision);
  assert.equal(result.updated_at.toISOString(), before.updated_at.toISOString());
  assert.deepEqual(await search(f.actor, 'InferredLegacyxq'), []);
});

test('a save committed while backfill waits is never replaced by the old title', options, async () => {
  const f = await seed();
  const r = await f.create({ heading: 'BeforeConcurrentxq' });
  await eraseProjection(r.id);
  const locker = new pg.Client({ connectionString: url });
  await locker.connect();
  let running: Promise<unknown> | undefined;
  try {
    await locker.query('BEGIN');
    const pid = (await locker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await locker.query('SELECT id FROM module_records WHERE id=$1 FOR UPDATE', [r.id]);
    let settled = false;
    running = backfillDefaultModuleRecordSearch(100).finally(() => { settled = true; });
    // Observe a real lock wait, rather than guessing how long the candidate scan takes.
    let blocked = false;
    for (let i = 0; i < 100 && !settled; i++) {
      const q = await client.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked', [pid]);
      if (q.rows[0].blocked) { blocked = true; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(blocked, 'backfill reached the locked legacy record');
    await locker.query("UPDATE module_records SET data=jsonb_set(data,'{heading}',to_jsonb('AfterConcurrentxq'::text)),revision=revision+1,updated_at=now(),search_title='AfterConcurrentxq',search_text='AfterConcurrentxq' WHERE id=$1", [r.id]);
    const saved = (await locker.query('SELECT * FROM module_records WHERE id=$1', [r.id])).rows[0];
    await locker.query('COMMIT');
    await running;
    assert.deepEqual(await row(r.id), saved);
    assert.deepEqual(await search(f.actor, 'BeforeConcurrentxq'), []);
    assert.equal((await search(f.actor, 'AfterConcurrentxq'))[0]?.title, 'AfterConcurrentxq');
  } finally {
    await locker.query('ROLLBACK');
    await running;
    await locker.end();
  }
});
