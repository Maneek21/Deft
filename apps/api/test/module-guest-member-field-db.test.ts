// A guest can't be chosen in an App's person field: not on a new record, not
// moved to another field, not by an App update. An AI employee can. A record
// that already names someone who is a guest keeps them in that field, through
// an unrelated edit, an App update and a merge.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { orgMembers, orgs, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { ModuleError } from '../src/lib/module-errors.js';
import {
  createModuleRecord, getModuleRecord, humanModuleActor, installModuleFromManifest, preflightModuleMutation,
  previewModuleMerge, updateModuleRecord, upgradeModuleInstallationToManifest,
} from '../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

function manifest(version = '1.0.0') {
  return {
    schema_version: '1', id: 'com.example.guest-fields', slug: 'guest-fields', name: 'Fictional visits', version,
    collections: [{ key: 'visits', name: 'Visits', fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      { key: 'owner', label: 'Owner', type: 'member' },
      { key: 'backup', label: 'Backup', type: 'member' },
      { key: 'crew', label: 'Crew', type: 'member', multiple: true },
    ], search: { title_field: 'title', fields: ['title'] } }],
  };
}

async function seed() {
  const orgId = randomUUID();
  const ids = { owner: randomUUID(), colleague: randomUUID(), guest: randomUUID(), secondGuest: randomUUID(), agent: randomUUID() };
  await db.insert(orgs).values({ id: orgId, name: 'Guest fields', slug: `guest-fields-${orgId}` });
  await db.insert(users).values([
    { id: ids.owner, name: 'Nadia Brook', email: `${ids.owner}@example.test` },
    { id: ids.colleague, name: 'Omar Fenwick', email: `${ids.colleague}@example.test` },
    { id: ids.guest, name: 'Gita Rao', email: `${ids.guest}@example.test` },
    { id: ids.secondGuest, name: 'Priya Holt', email: `${ids.secondGuest}@example.test` },
    { id: ids.agent, name: 'Scout', email: `${ids.agent}@example.test`, kind: 'agent' as const, is_agent: true },
  ]);
  const role = { owner: 'owner', colleague: 'member', guest: 'guest', secondGuest: 'guest', agent: 'member' } as const;
  await db.insert(orgMembers).values((Object.keys(ids) as Array<keyof typeof ids>).map((key) => ({
    id: randomUUID(), org_id: orgId, user_id: ids[key], role: role[key], is_active: true,
  })));
  const actor = humanModuleActor({ orgId, userId: ids.owner, role: 'owner', source: 'rest' });
  const installed = await installModuleFromManifest(actor, manifest(), { source: 'sideloaded' });
  const createInput = (data: Record<string, unknown>) => ({
    module_id: installed.module_id, collection_key: 'visits', data,
    expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID(),
  });
  const create = async (data: Record<string, unknown>) => (await createModuleRecord(actor, createInput(data))).record!;
  const setRole = (userId: string, next: 'member' | 'guest') => db.update(orgMembers).set({ role: next })
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId)));
  const edit = (record: { id: string; revision: number }, patch: Record<string, unknown>, digest = installed.manifest_digest) => ({
    record_id: record.id, patch: patch as never, expected_revision: record.revision, expected_manifest_digest: digest, idempotency_key: randomUUID(),
  });
  return { orgId, ids, actor, installed, createInput, create, setRole, edit };
}

async function refusal(promise: Promise<unknown>): Promise<ModuleError> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof ModuleError, String(error));
    assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
    return error;
  }
  return assert.fail('expected a refusal');
}

test('a new record naming a guest is refused, names the guest and says why; an AI employee is accepted', { skip: !canRun }, async () => {
  const s = await seed();
  const one = s.createInput({ title: 'Harbour visit', owner: s.ids.guest });
  for (const attempt of [
    () => preflightModuleMutation(s.actor, 'module_record_create', one),
    () => createModuleRecord(s.actor, one),
  ]) {
    const error = await refusal(attempt());
    assert.equal(error.message, 'The "Owner" field names Gita Rao, who is a guest. Guests can\'t be chosen here. Clear or replace them to save.');
    assert.deepEqual(error.details?.invalid_member_ids, [s.ids.guest]);
    assert.deepEqual(error.details?.invalid_member_fields, ['owner']);
  }
  const two = await refusal(createModuleRecord(s.actor, s.createInput({ title: 'Two guests', crew: [s.ids.guest, s.ids.colleague, s.ids.secondGuest] })));
  assert.equal(two.message, 'The "Crew" field names Gita Rao and Priya Holt, who are guests. Guests can\'t be chosen here. Clear or replace them to save.');
  const kept = await s.create({ title: 'Scout visit', owner: s.ids.agent, crew: [s.ids.agent, s.ids.colleague] });
  assert.equal(kept.data.owner, s.ids.agent);
});

test('a record that already names a guest keeps them through an unrelated edit, and only in that field', { skip: !canRun }, async () => {
  const s = await seed();
  // Named while a member, a guest since.
  const record = await s.create({ title: 'Named before', owner: s.ids.colleague, crew: [s.ids.colleague, s.ids.owner] });
  await s.setRole(s.ids.colleague, 'guest');
  const renamed = s.edit(record, { title: 'Renamed' });
  await preflightModuleMutation(s.actor, 'module_record_update', renamed);
  const saved = (await updateModuleRecord(s.actor, renamed)).record!;
  assert.equal(saved.data.owner, s.ids.colleague);
  assert.deepEqual(saved.data.crew, [s.ids.colleague, s.ids.owner]);
  const moved = await refusal(updateModuleRecord(s.actor, s.edit(saved, { backup: s.ids.colleague })));
  assert.match(moved.message, /^The "Backup" field names Omar Fenwick, who is a guest\./);
  const cleared = (await updateModuleRecord(s.actor, s.edit(saved, { owner: s.ids.owner }))).record!;
  await refusal(updateModuleRecord(s.actor, s.edit(cleared, { owner: s.ids.colleague })));
});

test('an App update and a merge keep a guest the record already names', { skip: !canRun }, async () => {
  const s = await seed();
  const first = await s.create({ title: 'First visit', owner: s.ids.colleague });
  const second = await s.create({ title: 'Second visit', crew: [s.ids.colleague] });
  await s.setRole(s.ids.colleague, 'guest');
  const merge = await previewModuleMerge(s.actor, s.installed.id, {
    source_record_id: first.id, target_record_id: second.id, expected_manifest_digest: s.installed.manifest_digest,
    field_choices: { title: 'target' }, relation_choices: {},
  });
  assert.equal(merge.ready, true, 'the merge is not refused for the guest it already names');
  await upgradeModuleInstallationToManifest(s.actor, 'guest-fields', manifest('1.1.0'), {
    source: 'sideloaded', expected_active_manifest_digest: s.installed.manifest_digest,
  });
  assert.equal((await getModuleRecord(s.actor, first.id)).data.owner, s.ids.colleague);
});

test('someone who left, or was never here, is refused in the words used before', { skip: !canRun }, async () => {
  const s = await seed();
  await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, s.orgId), eq(orgMembers.user_id, s.ids.guest)));
  const left = await refusal(createModuleRecord(s.actor, s.createInput({ title: 'Left', owner: s.ids.guest, crew: [randomUUID(), s.ids.secondGuest] })));
  assert.equal(left.message, 'The "Owner" field names Gita Rao, who is no longer an active member. The "Crew" field names Priya Holt, who is a guest. Guests can\'t be chosen here. '
    + 'The "Crew" field names someone who isn\'t in this workspace. Clear or replace them to save.');
});
