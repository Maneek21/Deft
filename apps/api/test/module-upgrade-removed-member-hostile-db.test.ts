import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { moduleRecordRelations, moduleRecords, moduleVersions, orgMembers, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import {
  createModuleRecord, humanModuleActor, installModuleFromManifest,
  updateModuleRecord, upgradeModuleInstallationToManifest,
} from '../src/lib/module-service.js';
import { getBundledModule } from '../src/lib/bundled-modules.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

function manifest(version = '1.0.0') {
  return {
    schema_version: '1', id: 'com.example.hostile-members', slug: 'hostile-members',
    name: 'Hostile members', version,
    collections: [{
      key: 'people', name: 'People',
      fields: [
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'owners', label: 'Owners', type: 'member', multiple: true },
      ],
      search: { title_field: 'name', fields: ['name'] },
    }],
  };
}

async function seed(bundled = false) {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const guestId = randomUUID();
  const agentId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Fictional hostile workspace', slug: 'hostile-' + orgId });
  await db.insert(users).values([
    { id: ownerId, name: 'Fictional owner', email: ownerId + '@example.test' },
    { id: guestId, name: 'Fictional guest', email: guestId + '@example.test' },
    { id: agentId, name: 'Fictional agent', email: agentId + '@example.test', kind: 'agent' },
  ]);
  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: orgId, user_id: ownerId, role: 'owner', is_active: true },
    { id: randomUUID(), org_id: orgId, user_id: guestId, role: 'guest', is_active: true },
    { id: randomUUID(), org_id: orgId, user_id: agentId, role: 'member', is_active: true },
  ]);
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const initial = bundled ? structuredClone(getBundledModule('contacts')!) : manifest();
  assert.ok(initial);
  const source = bundled ? 'bundled' as const : 'sideloaded' as const;
  const installed = await installModuleFromManifest(actor, initial, { source });
  const create = (data: Record<string, unknown>, digest = installed.manifest_digest, relations: Record<string, string[]> = {}, collection = bundled ? 'contacts' : 'people') =>
    createModuleRecord(actor, {
      module_id: installed.module_id, collection_key: collection, data, relations,
      expected_manifest_digest: digest, idempotency_key: randomUUID(),
    });
  const leave = (id: string, active = false) => db.update(orgMembers).set({ is_active: active })
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, id)));
  const rows = () => db.select().from(moduleRecords).where(eq(moduleRecords.org_id, orgId));
  const upgrade = (next = manifest('1.1.0')) => upgradeModuleInstallationToManifest(actor, initial.slug, next, {
    source, expected_active_manifest_digest: installed.manifest_digest,
  });
  return { orgId, ownerId, guestId, agentId, actor, initial, installed, create, leave, rows, upgrade };
}

async function refusal(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    assert.ok(error instanceof ModuleError, String(error));
    assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
    return error;
  }
  assert.fail('expected validation refusal');
}

test('mixed active, departed guest and departed agent survive across records without changing revisions or timestamps', { skip: !canRun }, async () => {
  const s = await seed();
  await s.create({ name: 'Fictional mixed record', owners: [s.ownerId, s.guestId, s.agentId] });
  await s.create({ name: 'Fictional second record', owners: [s.agentId] });
  await s.leave(s.guestId);
  await s.leave(s.agentId);
  const before = await s.rows();
  await s.upgrade();
  const after = await s.rows();
  for (const old of before) {
    const kept = after.find(row => row.id === old.id)!;
    assert.deepEqual(kept.data, old.data);
    assert.equal(kept.revision, old.revision);
    assert.equal(kept.updated_at.getTime(), old.updated_at.getTime());
    assert.notEqual(kept.validated_version_id, old.validated_version_id);
  }
});

test('foreign active and inactive memberships plus a stranger are rejected in a mixed list and the upgrade rolls back', { skip: !canRun }, async () => {
  const s = await seed();
  await s.create({ name: 'Fictional valid first record', owners: [s.guestId] });
  const bad = await s.create({ name: 'Fictional imported record', owners: [s.ownerId] });
  await s.leave(s.guestId);
  const foreignOrg = randomUUID();
  const foreignActive = randomUUID();
  const foreignInactive = randomUUID();
  const stranger = randomUUID();
  await db.insert(orgs).values({ id: foreignOrg, name: 'Fictional foreign org', slug: 'foreign-' + foreignOrg });
  await db.insert(users).values([foreignActive, foreignInactive, stranger].map(id => ({
    id, name: 'Fictional stranger', email: id + '@example.test',
  })));
  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: foreignOrg, user_id: s.guestId, role: 'member', is_active: true },
    { id: randomUUID(), org_id: foreignOrg, user_id: foreignActive, role: 'member', is_active: true },
    { id: randomUUID(), org_id: foreignOrg, user_id: foreignInactive, role: 'guest', is_active: false },
  ]);
  await db.update(moduleRecords).set({ data: {
    name: 'Fictional imported record', owners: [s.ownerId, s.guestId, foreignActive, foreignInactive, stranger],
  } }).where(and(eq(moduleRecords.org_id, s.orgId), eq(moduleRecords.id, bad.record!.id)));
  const before = await s.rows();
  const versionsBefore = await db.select().from(moduleVersions).where(eq(moduleVersions.org_id, s.orgId));
  const error = await refusal(s.upgrade());
  assert.deepEqual(error.details?.invalid_member_ids, [foreignActive, foreignInactive, stranger].sort());
  // Members of another workspace and a stranger are never named, active or not.
  assert.equal(error.message, 'The "Owners" field names 3 people who aren\'t in this workspace. Clear or replace them in those records, then update the App again.');
  assert.doesNotMatch(error.message, /Fictional/);
  assert.deepEqual(error.details?.invalid_member_fields, ['owners']);
  assert.deepEqual(await s.rows(), before);
  assert.deepEqual(await db.select().from(moduleVersions).where(eq(moduleVersions.org_id, s.orgId)), versionsBefore);
});

test('create and edit still reject inactive ids after upgrade; clearing them allows editing and reactivation allows reassignment', { skip: !canRun }, async () => {
  const s = await seed();
  const created = await s.create({ name: 'Fictional retained record', owners: [s.ownerId, s.guestId] });
  await s.leave(s.guestId);
  const upgraded = await s.upgrade();
  const digest = upgraded.manifest_digest;
  const error = await refusal(s.create({ name: 'Fictional new record', owners: [s.ownerId, s.guestId] }, digest));
  assert.deepEqual(error.details?.invalid_member_ids, [s.guestId]);
  const edit = (patch: Record<string, unknown>, revision: number) => updateModuleRecord(s.actor, {
    record_id: created.record!.id, patch, expected_revision: revision,
    expected_manifest_digest: digest, idempotency_key: randomUUID(),
  });
  // Deliberately pins the existing full-record validation contract for unrelated edits.
  const unrelated = await refusal(edit({ name: 'Fictional renamed record' }, created.record!.revision));
  assert.deepEqual(unrelated.details?.invalid_member_ids, [s.guestId]);
  // A known limit: the edit is refused, and the refusal names who to clear, and where.
  assert.equal(unrelated.message, 'The "Owners" field names Fictional guest, who is no longer an active member. Clear or replace them to save.');
  const replaced = await edit({ owners: [s.ownerId] }, created.record!.revision);
  await s.leave(s.guestId, true);
  const reassigned = await edit({ owners: [s.ownerId, s.guestId] }, replaced.record!.revision);
  assert.deepEqual(reassigned.record!.data.owners, [s.ownerId, s.guestId]);
});

for (const operation of ['removed', 'renamed'] as const) {
  test('departed member field ' + operation + ' remains a named misfit without mutating stored history', { skip: !canRun }, async () => {
    const s = await seed();
    await s.create({ name: 'Fictional historical record', owners: [s.guestId] });
    await s.leave(s.guestId);
    const next = manifest('1.1.0');
    next.collections[0]!.fields = next.collections[0]!.fields.filter(field => field.key !== 'owners');
    if (operation === 'renamed') next.collections[0]!.fields.push({ key: 'assignees', label: 'Assignees', type: 'member', multiple: true });
    const before = await s.rows();
    const error = await refusal(s.upgrade(next));
    assert.equal(error.details?.record_count, 1);
    assert.match(error.message, /Owners/);
    assert.match(error.message, /Fictional historical record/);
    assert.deepEqual(await s.rows(), before);
  });
}

test('bundled Contacts update preserves a departed owner and company relation', { skip: !canRun }, async () => {
  const s = await seed(true);
  const company = await s.create({ name: 'Fictional company' }, s.installed.manifest_digest, {}, 'companies');
  const contact = await s.create({ name: 'Fictional contact', owner: s.guestId },
    s.installed.manifest_digest, { company_id: [company.record!.id] });
  await s.leave(s.guestId);
  const linksBefore = await db.select().from(moduleRecordRelations).where(eq(moduleRecordRelations.org_id, s.orgId));
  assert.equal(linksBefore.length, 1);
  const next = structuredClone(s.initial);
  const parts = next.version.split('.').map(Number);
  next.version = parts[0] + '.' + parts[1] + '.' + (parts[2]! + 1);
  const result = await upgradeModuleInstallationToManifest(s.actor, next.slug, next, {
    source: 'bundled', expected_active_manifest_digest: s.installed.manifest_digest,
  });
  assert.equal(result.manifest.version, next.version);
  assert.deepEqual(await db.select().from(moduleRecordRelations).where(eq(moduleRecordRelations.org_id, s.orgId)), linksBefore);
  const kept = (await s.rows()).find(row => row.id === contact.record!.id)!;
  assert.equal((kept.data as Record<string, unknown>).owner, s.guestId);
  // A relation-only edit validates the retained member too; replace it explicitly.
  const edited = await updateModuleRecord(s.actor, {
    record_id: kept.id, patch: { owner: s.ownerId }, relations: { company_id: [company.record!.id] },
    expected_revision: kept.revision, expected_manifest_digest: result.manifest_digest,
    idempotency_key: randomUUID(),
  });
  assert.ok(edited.record);
});



test('schema misfits across records still take precedence over imported invalid members', { skip: !canRun }, async () => {
  const s = await seed();
  const first = await s.create({ name: 'Fictional missing summary one', owners: [s.guestId] });
  await s.create({ name: 'Fictional missing summary two', owners: [s.agentId] });
  await s.leave(s.guestId);
  await s.leave(s.agentId);
  await db.update(moduleRecords).set({ data: {
    name: 'Fictional missing summary one', owners: [randomUUID()],
  } }).where(and(eq(moduleRecords.org_id, s.orgId), eq(moduleRecords.id, first.record!.id)));
  const next = manifest('1.1.0');
  next.collections[0]!.fields.push({ key: 'summary', label: 'Summary', type: 'text', required: true });
  const before = await s.rows();
  const error = await refusal(s.upgrade(next));
  assert.equal(error.details?.record_count, 2);
  assert.equal(error.details?.invalid_member_ids, undefined);
  assert.match(error.message, /Fictional missing summary one/);
  assert.match(error.message, /Fictional missing summary two/);
  assert.deepEqual(await s.rows(), before);
});

