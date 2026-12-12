import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { moduleRecords, moduleVersions, orgMembers, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import {
  backfillDefaultModuleRecordSearch,
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
  updateModuleRecord,
  upgradeModuleInstallationToManifest,
} from '../src/lib/module-service.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { searchAuthorizedModuleResources } from '../src/lib/resource-search-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// An App whose file has no search block: its records are still found by
// their title (a text field named "title" or "name", else the first field) in
// Ctrl K and the task's record picker, which both search through
// searchAuthorizedModuleResources. Nothing else of the record is searched.
// Records saved before this are given their title by a backfill.

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

const manifest = {
  schema_version: '1',
  id: 'com.example.default-search',
  slug: 'default-search',
  version: '1.0.0',
  name: 'Boat register',
  collections: [{
    key: 'boats',
    name: 'Boats',
    // No search block. "code" comes first; "name" is the title.
    fields: [
      { key: 'code', label: 'Code', type: 'text' },
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'notes', label: 'Notes', type: 'long_text' },
    ],
  }],
};

async function seed() {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Default search', slug: `default-search-${orgId}` });
  await db.insert(users).values({ id: ownerId, name: 'Made-up owner', email: `${ownerId}@example.test` });
  await db.insert(orgMembers).values({ id: randomUUID(), org_id: orgId, user_id: ownerId, role: 'owner', is_active: true });
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installed = await installModuleFromManifest(actor, manifest, { source: 'sideloaded' });
  const create = async (data: Record<string, string>) => (await createModuleRecord(actor, {
    module_id: installed.module_id,
    collection_key: 'boats',
    data,
    relations: {},
    expected_manifest_digest: installed.manifest_digest,
    idempotency_key: randomUUID(),
  })).record!;
  return { orgId, actor, installed, create };
}

const titles = async (actor: ReturnType<typeof humanModuleActor>, query: string) => (
  (await searchAuthorizedModuleResources(actor, { query, limit: 25 })).items.map((item) => item.title)
);

test('a record of an App without a search block is found by its name, and named by it', { skip: !canRun }, async () => {
  const { actor, create } = await seed();
  const record = await create({ code: 'BT-17', name: 'Saltmarsh Wren', notes: 'Hull repainted with copperline' });
  const hits = await searchAuthorizedModuleResources(actor, { query: 'Saltmarsh', limit: 25 });
  assert.equal(hits.items.length, 1);
  assert.equal(hits.items[0]!.record_id, record.id);
  assert.equal(hits.items[0]!.title, 'Saltmarsh Wren');
  assert.equal(hits.items[0]!.module_name, 'Boat register');
  assert.deepEqual(await titles(actor, 'saltmarsh wren'), ['Saltmarsh Wren']);
});

test('only the title is searched: other fields are not', { skip: !canRun }, async () => {
  const { actor, create } = await seed();
  await create({ code: 'BT-18', name: 'Copper Finch', notes: 'Keel inspected by the yardmaster' });
  assert.deepEqual(await titles(actor, 'yardmaster'), []);
  assert.deepEqual(await titles(actor, 'BT-18'), []);
});

test('an edit keeps the record found under its new name', { skip: !canRun }, async () => {
  const { actor, installed, create } = await seed();
  const record = await create({ name: 'Grey Heron' });
  await updateModuleRecord(actor, {
    record_id: record.id,
    patch: { name: 'Grey Heron II' },
    unset_fields: [],
    relations: {},
    expected_revision: record.revision,
    expected_manifest_digest: installed.manifest_digest,
    idempotency_key: randomUUID(),
  });
  assert.deepEqual(await titles(actor, 'Heron'), ['Grey Heron II']);
});

test('another workspace never finds them', { skip: !canRun }, async () => {
  const { create } = await seed();
  await create({ name: 'Marram Tern' });
  const other = await seed();
  assert.deepEqual(await titles(other.actor, 'Marram'), []);
});

test('records saved before are given their title once, keeping revision and last edit', { skip: !canRun }, async () => {
  const { orgId, actor, create } = await seed();
  const record = await create({ code: 'BT-20', name: 'Sandpiper Rose', notes: 'Older record' });
  // As saved before this change: no search title.
  await db.update(moduleRecords).set({ search_title: '', search_subtitle: null, search_text: '' })
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  const [before] = await db.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  assert.deepEqual(await titles(actor, 'Sandpiper'), []);

  assert.ok(await backfillDefaultModuleRecordSearch(2) >= 1);
  const [afterRow] = await db.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  assert.equal(afterRow!.search_title, 'Sandpiper Rose');
  assert.equal(afterRow!.search_text, 'Sandpiper Rose');
  assert.equal(afterRow!.revision, before!.revision);
  assert.equal(afterRow!.updated_at.toISOString(), before!.updated_at.toISOString());
  assert.deepEqual(await titles(actor, 'Sandpiper'), ['Sandpiper Rose']);

  // A second pass finds nothing more of this record to do.
  await backfillDefaultModuleRecordSearch();
  const [again] = await db.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  assert.equal(again!.search_title, 'Sandpiper Rose');
  assert.equal(again!.revision, before!.revision);
});

test('an uploaded App update may not leave named records without a name; it may move the title when none would be', { skip: !canRun }, async () => {
  const { actor, installed, create } = await seed();
  await create({ code: 'BT-30', name: 'Pintail Star' });
  const next = (version: string, fields: typeof manifest.collections[0]['fields']) => ({
    ...manifest, version, collections: [{ ...manifest.collections[0]!, fields }],
  });
  // A new text field labelled "Title" ahead of "name" would take over the title, and Pintail Star leaves it empty.
  const takeover = next('1.1.0', [
    manifest.collections[0]!.fields[0]!,
    { key: 'heading', label: 'Title', type: 'text' },
    ...manifest.collections[0]!.fields.slice(1),
  ]);
  await assert.rejects(
    upgradeModuleInstallationToManifest(actor, manifest.slug, takeover, { source: 'sideloaded', expected_active_manifest_digest: installed.manifest_digest }),
    (error: unknown) => error instanceof ModuleError && error.code === 'MODULE_VALIDATION_ERROR' && error.status === 409
      && error.message === 'This update would leave 1 boats record(s) without a name: their title would move from name to heading, '
        + 'which they leave empty. Keep name as their title: add new fields after it, under a key and label other than "title" or "name".',
  );
  assert.deepEqual(await titles(actor, 'Pintail'), ['Pintail Star']);
  // A new optional field after them is fine, and records stay found by name.
  const added = next('1.1.0', [...manifest.collections[0]!.fields, { key: 'colour', label: 'Colour', type: 'text' }]);
  const updated = await upgradeModuleInstallationToManifest(actor, manifest.slug, added, { source: 'sideloaded', expected_active_manifest_digest: installed.manifest_digest });
  assert.deepEqual(await titles(actor, 'Pintail'), ['Pintail Star']);
  // With no record left unnamed (the new title field is filled in), the title may move.
  const record = (await searchAuthorizedModuleResources(actor, { query: 'Pintail', limit: 5 })).items[0]!;
  const [stored] = await db.select().from(moduleRecords).where(eq(moduleRecords.id, record.record_id));
  await updateModuleRecord(actor, {
    record_id: record.record_id, patch: { colour: 'Teal' }, unset_fields: [], relations: {},
    expected_revision: stored!.revision, expected_manifest_digest: updated.manifest_digest, idempotency_key: randomUUID(),
  });
  const moved = next('1.2.0', [
    { key: 'colour', label: 'Name', type: 'text' },
    ...manifest.collections[0]!.fields.filter((field) => field.key !== 'name'),
    manifest.collections[0]!.fields.find((field) => field.key === 'name')!,
  ]);
  await upgradeModuleInstallationToManifest(actor, manifest.slug, moved, { source: 'sideloaded', expected_active_manifest_digest: updated.manifest_digest });
  assert.deepEqual(await titles(actor, 'Teal'), ['Teal']);
});

test('a record still waiting for its title backfill keeps its name through an uploaded App update', { skip: !canRun }, async () => {
  const { orgId, actor, installed, create } = await seed();
  const record = await create({ name: 'Heron Gate' });
  await db.update(moduleRecords).set({ search_title: '', search_text: '' })
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  const fields = manifest.collections[0]!.fields;
  const next = { ...manifest, version: '1.1.0', collections: [{ ...manifest.collections[0]!,
    fields: [fields[0]!, { key: 'heading', label: 'Title', type: 'text' }, ...fields.slice(1)] }] };
  await assert.rejects(
    upgradeModuleInstallationToManifest(actor, manifest.slug, next, { source: 'sideloaded', expected_active_manifest_digest: installed.manifest_digest }),
    (error: unknown) => error instanceof ModuleError && error.status === 409 && /leave 1 boats record\(s\) without a name/.test(error.message),
  );
});

test('an empty record type may take a new title field in an uploaded App update', { skip: !canRun }, async () => {
  const { actor, installed } = await seed();
  const fields = manifest.collections[0]!.fields;
  const next = { ...manifest, version: '1.1.0', collections: [{ ...manifest.collections[0]!,
    fields: [fields[0]!, { key: 'heading', label: 'Title', type: 'text' }, ...fields.slice(1)] }] };
  await upgradeModuleInstallationToManifest(actor, manifest.slug, next, { source: 'sideloaded', expected_active_manifest_digest: installed.manifest_digest });
});

test('the backfill leaves a record not yet checked against the active version to the App update', { skip: !canRun }, async () => {
  const { orgId, actor, create } = await seed();
  const record = await create({ name: 'Shearwater Blue' });
  // As if an App update were revalidating it right now: it points at a version that is not yet active.
  const [stored] = await db.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  const [active] = await db.select().from(moduleVersions).where(and(eq(moduleVersions.org_id, orgId), eq(moduleVersions.id, stored!.validated_version_id)));
  const pendingVersionId = randomUUID();
  await db.insert(moduleVersions).values({ ...active!, id: pendingVersionId, version: '9.9.9', is_active: false, activated_at: null });
  await db.update(moduleRecords).set({ search_title: '', search_text: '', validated_version_id: pendingVersionId })
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  await backfillDefaultModuleRecordSearch();
  const [row] = await db.select().from(moduleRecords).where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  assert.equal(row!.search_title, '');
  assert.deepEqual(await titles(actor, 'Shearwater'), []);
});
