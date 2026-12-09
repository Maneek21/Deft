import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { moduleRecords, orgMembers, orgs, users } from '@deft/db/schema';
import type { ModuleRecordUpdateRequest } from '@deft/shared/modules';
import { db, closeDb } from '../src/lib/db.js';
import {
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
  preflightModuleMutation,
  updateModuleRecord,
} from '../src/lib/module-service.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A record may name someone who has since left, in a person field, as
// history. Editing that record must not be blocked by them: a person left
// unchanged in the field that already named them stays. Choosing someone who
// has left, newly or in another field, is still refused, and so is anyone who
// was never a member of this workspace.

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

const manifest = {
  schema_version: '1',
  id: 'com.example.edit-departed',
  slug: 'edit-departed',
  version: '1.0.0',
  name: 'Site visits',
  collections: [{
    key: 'visits',
    name: 'Visits',
    fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      { key: 'owner', label: 'Owner', type: 'member' },
      { key: 'backup', label: 'Backup', type: 'member' },
      { key: 'crew', label: 'Crew', type: 'member', multiple: true },
    ],
    search: { title_field: 'title', fields: ['title'] },
  }],
};

async function seed() {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const leaverId = randomUUID();
  const stayerId = randomUUID();
  const secondLeaverId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Edit departed', slug: `edit-departed-${orgId}` });
  await db.insert(users).values([
    { id: ownerId, name: 'Made-up owner', email: `${ownerId}@example.test` },
    { id: leaverId, name: 'Made-up leaver', email: `${leaverId}@example.test` },
    { id: stayerId, name: 'Made-up stayer', email: `${stayerId}@example.test` },
    { id: secondLeaverId, name: 'Made-up second leaver', email: `${secondLeaverId}@example.test` },
  ]);
  await db.insert(orgMembers).values([ownerId, leaverId, stayerId, secondLeaverId].map((userId, index) => ({
    id: randomUUID(), org_id: orgId, user_id: userId, role: index === 0 ? 'owner' as const : 'member' as const, is_active: true,
  })));
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installed = await installModuleFromManifest(actor, manifest, { source: 'sideloaded' });
  const created = await createModuleRecord(actor, {
    module_id: installed.module_id,
    collection_key: 'visits',
    data: { title: 'Pier 4 visit', owner: leaverId, backup: stayerId, crew: [leaverId, stayerId] },
    relations: {},
    expected_manifest_digest: installed.manifest_digest,
    idempotency_key: randomUUID(),
  });
  // Both leavers leave; removal keeps their rows, inactive.
  for (const userId of [leaverId, secondLeaverId]) {
    await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId)));
  }
  const record = created.record!;
  const update = (patch: Record<string, unknown>, unset: string[] = []): ModuleRecordUpdateRequest => ({
    record_id: record.id,
    patch: patch as ModuleRecordUpdateRequest['patch'],
    unset_fields: unset,
    relations: {},
    expected_revision: record.revision,
    expected_manifest_digest: installed.manifest_digest,
    idempotency_key: randomUUID(),
  });
  return { orgId, ownerId, actor, leaverId, stayerId, secondLeaverId, record, update };
}

async function refusal(promise: Promise<unknown>): Promise<ModuleError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ModuleError, String(error));
    return error;
  }
  assert.fail('expected a refusal');
}

test('editing another field of a record that names someone who has left saves, and keeps them', { skip: !canRun }, async () => {
  const { actor, leaverId, stayerId, update } = await seed();
  const input = update({ title: 'Pier 4 visit, moved to Friday' });
  // The check Defty's and an agent's proposals go through, then the edit itself.
  await preflightModuleMutation(actor, 'module_record_update', input);
  const saved = await updateModuleRecord(actor, input);
  assert.equal(saved.record!.data.title, 'Pier 4 visit, moved to Friday');
  assert.equal(saved.record!.data.owner, leaverId);
  assert.deepEqual(saved.record!.data.crew, [leaverId, stayerId]);
});

test('a multi-person field keeps someone who has left while an active person is added', { skip: !canRun }, async () => {
  const { actor, ownerId, leaverId, stayerId, record, update } = await seed();
  const saved = await updateModuleRecord(actor, update({ crew: [leaverId, stayerId, ownerId] }));
  assert.deepEqual(saved.record!.data.crew, [leaverId, stayerId, ownerId]);
  assert.equal(saved.record!.id, record.id);
});

test('clearing the field that names someone who has left saves', { skip: !canRun }, async () => {
  const { actor, update } = await seed();
  const saved = await updateModuleRecord(actor, update({}, ['owner']));
  assert.equal(saved.record!.data.owner, undefined);
});

test('choosing someone who has left is still refused: newly, in another field, or added to a list', { skip: !canRun }, async () => {
  const { actor, leaverId, stayerId, secondLeaverId, update } = await seed();
  for (const [patch, field] of [
    [{ backup: leaverId }, 'Backup'], // moved into another field
    [{ owner: secondLeaverId }, 'Owner'], // a different person who has left
    [{ crew: [leaverId, stayerId, secondLeaverId] }, 'Crew'], // added to the list
  ] as const) {
    const input = update(patch);
    for (const attempt of [() => preflightModuleMutation(actor, 'module_record_update', input), () => updateModuleRecord(actor, input)]) {
      const error = await refusal(attempt());
      assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
      assert.match(error.message, new RegExp(`^The "${field}" field names Made-up (second )?leaver, who is no longer an active member\\. Clear or replace them to save\\.$`));
    }
  }
});

test('someone who was never a member of this workspace is still refused on an edit', { skip: !canRun }, async () => {
  const { actor, update } = await seed();
  const error = await refusal(updateModuleRecord(actor, update({ backup: randomUUID() })));
  assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
  assert.match(error.message, /^The "Backup" field names someone who isn't in this workspace\. Clear or replace them to save\.$/);
});

test('a person of another workspace already stored in the field still blocks an edit, and is not named', { skip: !canRun }, async () => {
  const { orgId, actor, record, update } = await seed();
  const otherOrgId = randomUUID();
  const foreignId = randomUUID();
  await db.insert(orgs).values({ id: otherOrgId, name: 'Other workspace', slug: `edit-departed-other-${otherOrgId}` });
  await db.insert(users).values({ id: foreignId, name: 'Made-up foreign person', email: `${foreignId}@example.test` });
  await db.insert(orgMembers).values({ id: randomUUID(), org_id: otherOrgId, user_id: foreignId, role: 'member', is_active: true });
  // As if stored by an older import: the backup field names them.
  await db.update(moduleRecords).set({ data: { ...record.data, backup: foreignId } })
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id)));
  const input = update({ title: 'Pier 4 visit, renamed' });
  for (const attempt of [() => preflightModuleMutation(actor, 'module_record_update', input), () => updateModuleRecord(actor, input)]) {
    const error = await refusal(attempt());
    assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
    assert.match(error.message, /The "Backup" field names someone who isn't in this workspace\./);
    assert.doesNotMatch(error.message, /Made-up foreign person/);
  }
});
