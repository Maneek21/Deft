import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { agentEmployees, moduleRecords, orgMembers, orgs, users } from '@deft/db/schema';
import type { ModuleRecordUpdateRequest } from '@deft/shared/modules';
import { db, closeDb } from '../src/lib/db.js';
import {
  createModuleRecord, deftyModuleActor, employeeModuleActor, getModuleRecord,
  humanModuleActor, installModuleFromManifest, preflightModuleMutation,
  updateModuleInstallation, updateModuleRecord, upgradeModuleInstallationToManifest,
} from '../src/lib/module-service.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

function manifest(version = '1.0.0', ownerType = 'member') {
  return {
    schema_version: '1', id: 'com.example.hostile-edit', slug: 'hostile-edit',
    name: 'Fictional hostile edit', version,
    collections: [{ key: 'visits', name: 'Visits', fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      { key: 'owner', label: 'Owner', type: ownerType },
      { key: 'backup', label: 'Backup', type: 'member' },
      { key: 'crew', label: 'Crew', type: 'member', multiple: true },
      { key: 'reserve', label: 'Reserve', type: 'member', multiple: true },
    ], search: { title_field: 'title', fields: ['title'] } }],
  };
}

async function seed() {
  const orgId = randomUUID(), ownerId = randomUUID(), leaver = randomUUID();
  const second = randomUUID(), guestId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Fictional hostile org', slug: 'hostile-' + orgId });
  await db.insert(users).values([ownerId, leaver, second, guestId].map(id => ({
    id, name: 'Fictional person ' + id, email: id + '@example.test',
  })));
  await db.insert(orgMembers).values([ownerId, leaver, second, guestId].map(id => ({
    id: randomUUID(), org_id: orgId, user_id: id,
    role: id === ownerId ? 'owner' as const : id === guestId ? 'guest' as const : 'member' as const,
    is_active: true,
  })));
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner' });
  const installed = await installModuleFromManifest(actor, manifest(), { source: 'sideloaded' });
  const createInput = (data: Record<string, unknown>) => ({
    module_id: installed.module_id, collection_key: 'visits', data,
    expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID(),
  });
  const created = await createModuleRecord(actor, createInput({
    title: 'Fictional visit', owner: leaver, backup: ownerId, crew: [leaver, ownerId], reserve: [],
  }));
  const record = created.record!;
  const active = (id: string, is_active: boolean) => db.update(orgMembers).set({ is_active })
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, id)));
  await active(leaver, false);
  await active(second, false);
  const input = (patch: Record<string, unknown>, revision = record.revision, unset_fields: string[] = []): ModuleRecordUpdateRequest => ({
    record_id: record.id, patch: patch as ModuleRecordUpdateRequest['patch'], unset_fields,
    expected_revision: revision, expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID(),
  });
  const read = () => getModuleRecord(actor, record.id);
  return { orgId, ownerId, leaver, second, guestId, actor, installed, record, input, active, createInput, read };
}

async function denied(promise: Promise<unknown>, code = 'MODULE_VALIDATION_ERROR') {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ModuleError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

async function bothDenied(s: Awaited<ReturnType<typeof seed>>, input: ModuleRecordUpdateRequest) {
  const before = await s.read();
  await denied(preflightModuleMutation(s.actor, 'module_record_update', input));
  await denied(updateModuleRecord(s.actor, input));
  assert.deepEqual(await s.read(), before, 'refused operations leave the record unchanged');
}

test('reordering retained departed people cannot lose history', { skip: !canRun }, async () => {
  const s = await seed();
  const input = s.input({ crew: [s.ownerId, s.leaver] });
  await preflightModuleMutation(s.actor, 'module_record_update', input);
  const saved = await updateModuleRecord(s.actor, input);
  assert.deepEqual(saved.record!.data.crew, [s.ownerId, s.leaver]);
  assert.equal(saved.record!.data.owner, s.leaver);
});

test('duplicate ids are rejected consistently whether active or retained departed', { skip: !canRun }, async () => {
  const s = await seed();
  await bothDenied(s, s.input({ crew: [s.leaver, s.ownerId, s.ownerId] }));
  await bothDenied(s, s.input({ crew: [s.leaver, s.leaver, s.ownerId] }));
});

test('duplicates cannot camouflage an additional departed person', { skip: !canRun }, async () => {
  const s = await seed();
  await bothDenied(s, s.input({ crew: [s.leaver, s.leaver, s.ownerId, s.second, s.second] }));
});

test('retention is scoped to the field even when moving scalar to list or list to scalar', { skip: !canRun }, async () => {
  const s = await seed();
  await bothDenied(s, s.input({ reserve: [s.leaver] }));
  await bothDenied(s, s.input({ backup: s.leaver }, s.record.revision, ['owner', 'crew']));
});

test('clearing scalar and list revokes retention on the next edit', { skip: !canRun }, async () => {
  const s = await seed();
  const cleared = await updateModuleRecord(s.actor, s.input({ crew: [] }, s.record.revision, ['owner']));
  assert.equal(cleared.record!.data.owner, undefined);
  assert.deepEqual(cleared.record!.data.crew, []);
  await bothDenied(s, s.input({ owner: s.leaver }, cleared.record!.revision));
  await bothDenied(s, s.input({ crew: [s.leaver] }, cleared.record!.revision));
});

test('patch and unset together cannot authorize a departed assignment to a different field', { skip: !canRun }, async () => {
  const s = await seed();
  await bothDenied(s, s.input({ owner: s.leaver, backup: s.leaver }, s.record.revision, ['owner']));
});

test('unset wins over a same-field patch and history cannot then be restored', { skip: !canRun }, async () => {
  const s = await seed();
  const input = s.input({ owner: s.leaver, crew: [s.leaver] }, s.record.revision, ['owner', 'crew']);
  await preflightModuleMutation(s.actor, 'module_record_update', input);
  const saved = await updateModuleRecord(s.actor, input);
  assert.equal(saved.record!.data.owner, undefined);
  assert.equal(saved.record!.data.crew, undefined);
  await bothDenied(s, s.input({ owner: s.leaver }, saved.record!.revision));
});

test('foreign active and departed members and nonmembers are rejected on both proposal and edit', { skip: !canRun }, async () => {
  const s = await seed();
  const other = randomUUID(), foreignActive = randomUUID(), foreignDeparted = randomUUID(), stranger = randomUUID();
  await db.insert(orgs).values({ id: other, name: 'Fictional other org', slug: 'other-' + other });
  await db.insert(users).values([foreignActive, foreignDeparted, stranger].map(id => ({
    id, name: 'Fictional foreign ' + id, email: id + '@example.test',
  })));
  await db.insert(orgMembers).values([foreignActive, foreignDeparted].map(id => ({
    id: randomUUID(), org_id: other, user_id: id, role: 'member' as const, is_active: id === foreignActive,
  })));
  // A retained local leaver also active elsewhere must still be retained locally.
  await db.insert(orgMembers).values({ id: randomUUID(), org_id: other, user_id: s.leaver, role: 'member', is_active: true });
  for (const id of [foreignActive, foreignDeparted, stranger, randomUUID()]) {
    await bothDenied(s, s.input({ backup: id }));
    await bothDenied(s, s.input({ crew: [s.leaver, id] }));
  }
});

test('an imported foreign departed id is never grandfathered by being present already', { skip: !canRun }, async () => {
  const s = await seed();
  const other = randomUUID(), foreign = randomUUID();
  await db.insert(orgs).values({ id: other, name: 'Fictional foreign history', slug: 'other-' + other });
  await db.insert(users).values({ id: foreign, name: 'Fictional foreign historical person', email: foreign + '@example.test' });
  await db.insert(orgMembers).values({ id: randomUUID(), org_id: other, user_id: foreign, role: 'member', is_active: false });
  await db.update(moduleRecords).set({ data: { ...s.record.data, owner: foreign, crew: [foreign, s.leaver] } })
    .where(and(eq(moduleRecords.org_id, s.orgId), eq(moduleRecords.id, s.record.id)));
  await bothDenied(s, s.input({ title: 'Fictional imported edit' }));
  const cleared = await updateModuleRecord(s.actor, s.input({}, s.record.revision, ['owner', 'crew']));
  assert.equal(cleared.record!.data.owner, undefined);
});

test('reactivation allows reassignment and a second departure retains only the then-current fields', { skip: !canRun }, async () => {
  const s = await seed();
  await s.active(s.leaver, true);
  const assigned = await updateModuleRecord(s.actor, s.input({ backup: s.leaver, reserve: [s.leaver], owner: s.ownerId }));
  await s.active(s.leaver, false);
  const input = s.input({ title: 'Fictional second departure' }, assigned.record!.revision);
  await preflightModuleMutation(s.actor, 'module_record_update', input);
  const retained = await updateModuleRecord(s.actor, input);
  assert.equal(retained.record!.data.backup, s.leaver);
  assert.deepEqual(retained.record!.data.reserve, [s.leaver]);
  await bothDenied(s, s.input({ owner: s.leaver }, retained.record!.revision));
});

test('idempotency replay after clearing history cannot resurrect a departed assignment', { skip: !canRun }, async () => {
  const s = await seed();
  const original = s.input({ title: 'Fictional original edit', owner: s.leaver });
  const saved = await updateModuleRecord(s.actor, original);
  const cleared = await updateModuleRecord(s.actor, s.input({}, saved.record!.revision, ['owner', 'crew']));
  const replay = await updateModuleRecord(s.actor, original);
  assert.equal(replay.replayed, true);
  assert.equal((await s.read()).data.owner, undefined);
  await bothDenied(s, s.input({ owner: s.leaver }, cleared.record!.revision));
});

test('concurrent retention and clearing has one winner and no later resurrection', { skip: !canRun }, async () => {
  const s = await seed();
  const results = await Promise.allSettled([
    updateModuleRecord(s.actor, s.input({ title: 'Fictional competing retention' })),
    updateModuleRecord(s.actor, s.input({}, s.record.revision, ['owner', 'crew'])),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  const current = await s.read();
  const cleared = await updateModuleRecord(s.actor, s.input({}, current.revision, ['owner', 'crew']));
  await bothDenied(s, s.input({ owner: s.leaver }, cleared.record!.revision));
});

test('preflight before another edit clears history grants no durable permission to restore it', { skip: !canRun }, async () => {
  const s = await seed();
  const proposed = s.input({ title: 'Fictional delayed proposal', owner: s.leaver });
  await preflightModuleMutation(s.actor, 'module_record_update', proposed);
  const cleared = await updateModuleRecord(s.actor, s.input({}, s.record.revision, ['owner', 'crew']));
  await assert.rejects(updateModuleRecord(s.actor, proposed), (error: unknown) => error instanceof ModuleError);
  assert.equal((await s.read()).data.owner, undefined);
  await bothDenied(s, { ...proposed, expected_revision: cleared.record!.revision, idempotency_key: randomUUID() });
});

test('Defty and employee preflight retain history but refuse newly chosen departed people', { skip: !canRun }, async () => {
  const s = await seed();
  await updateModuleInstallation(s.actor, 'hostile-edit', { agent_access: 'write' });
  const employeeId = randomUUID();
  await db.insert(agentEmployees).values({
    id: employeeId, org_id: s.orgId, user_id: s.ownerId, name: 'Fictional employee',
    slug: 'employee-' + employeeId, role: 'custom', system_prompt: 'Fictional test',
    trust_level: 'autonomous', is_byoa: true, is_active: true, created_by: s.ownerId,
  });
  for (const actor of [
    deftyModuleActor({ orgId: s.orgId, userId: s.ownerId, role: 'owner' }),
    employeeModuleActor({ orgId: s.orgId, employeeId, trustLevel: 'autonomous', source: 'runtime' }),
  ]) {
    await preflightModuleMutation(actor, 'module_record_update', s.input({ title: 'Fictional agent edit' }));
    await denied(preflightModuleMutation(actor, 'module_record_update', s.input({ backup: s.leaver })));
    await denied(preflightModuleMutation(actor, 'module_record_update', s.input({ crew: [s.leaver, s.second] })));
  }
});

test('guest cannot use historical member retention to gain write access', { skip: !canRun }, async () => {
  const s = await seed();
  const guest = humanModuleActor({ orgId: s.orgId, userId: s.guestId, role: 'guest' });
  const before = await s.read();
  // A guest asking for an App record by id gets the not-found answer (guest-app-id-answer-db.test.ts).
  await denied(preflightModuleMutation(guest, 'module_record_update', s.input({ title: 'Fictional guest edit' })), 'MODULE_NOT_FOUND');
  await denied(updateModuleRecord(guest, s.input({ title: 'Fictional guest edit' })), 'MODULE_NOT_FOUND');
  assert.deepEqual(await s.read(), before);
});

test('upgrade retains history but create and post-upgrade reassignment still reject departed people', { skip: !canRun }, async () => {
  const s = await seed();
  const upgraded = await upgradeModuleInstallationToManifest(s.actor, 'hostile-edit', manifest('1.1.0'), {
    source: 'sideloaded', expected_active_manifest_digest: s.installed.manifest_digest,
  });
  const input = { ...s.input({ title: 'Fictional upgraded edit' }), expected_manifest_digest: upgraded.manifest_digest };
  await preflightModuleMutation(s.actor, 'module_record_update', input);
  const saved = await updateModuleRecord(s.actor, input);
  assert.equal(saved.record!.data.owner, s.leaver);
  await denied(createModuleRecord(s.actor, { ...s.createInput({ title: 'Fictional forbidden create', crew: [s.leaver] }), expected_manifest_digest: upgraded.manifest_digest }));
  const newAssignment = { ...s.input({ backup: s.leaver }, saved.record!.revision), expected_manifest_digest: upgraded.manifest_digest };
  await denied(preflightModuleMutation(s.actor, 'module_record_update', newAssignment));
  await denied(updateModuleRecord(s.actor, newAssignment));
});

test('member-to-text-to-member upgrade cannot launder a departed id back into a member field', { skip: !canRun }, async () => {
  const s = await seed();
  const text = await upgradeModuleInstallationToManifest(s.actor, 'hostile-edit', manifest('1.1.0', 'text'), {
    source: 'sideloaded', expected_active_manifest_digest: s.installed.manifest_digest,
  });
  const before = await s.read();
  await denied(upgradeModuleInstallationToManifest(s.actor, 'hostile-edit', manifest('1.2.0'), {
    source: 'sideloaded', expected_active_manifest_digest: text.manifest_digest,
  }));
  assert.deepEqual(await s.read(), before);
});
