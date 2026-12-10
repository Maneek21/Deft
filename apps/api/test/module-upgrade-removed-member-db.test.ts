import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { moduleRecords, orgMembers, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import {
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
  upgradeModuleInstallationToManifest,
} from '../src/lib/module-service.js';
import { ModuleError } from '../src/lib/module-errors.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Removing a member keeps their membership row, inactive. An App's records
// may still name them in a person field, as history. Updating the App
// checks every stored record again against the new version: a record that
// names someone who has left must not block the update. A new assignment
// still needs an active member, and an id that was never a member of this
// workspace still blocks the update.

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

function contacts(version: string) {
  return {
    schema_version: '1',
    id: 'com.example.removed-member',
    slug: 'removed-member',
    version,
    name: 'Contacts',
    collections: [{
      key: 'people',
      name: 'People',
      fields: [
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'owner', label: 'Owner', type: 'member' },
        // The new version adds a field, so the update is a real one.
        ...(version === '1.0.0' ? [] : [{ key: 'notes', label: 'Notes', type: 'long_text' }]),
      ],
      search: { title_field: 'name', fields: ['name'] },
    }],
  };
}

async function seed() {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const leaverId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Removed member', slug: `removed-member-${orgId}` });
  await db.insert(users).values([
    { id: ownerId, name: 'Made-up owner', email: `${ownerId}@example.test` },
    { id: leaverId, name: 'Made-up leaver', email: `${leaverId}@example.test` },
  ]);
  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: orgId, user_id: ownerId, role: 'owner', is_active: true },
    { id: randomUUID(), org_id: orgId, user_id: leaverId, role: 'member', is_active: true },
  ]);
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installed = await installModuleFromManifest(actor, contacts('1.0.0'), { source: 'sideloaded' });
  const create = (name: string, owner: string) => createModuleRecord(actor, {
    module_id: installed.module_id,
    collection_key: 'people',
    data: { name, owner },
    relations: {},
    expected_manifest_digest: installed.manifest_digest,
    idempotency_key: randomUUID(),
  });
  // A record owned by someone who then leaves: removal keeps the row, inactive.
  const kept = await create('Ada Example', leaverId);
  await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, leaverId)));
  return { orgId, ownerId, leaverId, actor, installed, keptId: kept.record!.id };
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

test('a record that names a member who has left does not block the App update, and keeps them', { skip: !canRun }, async () => {
  const { actor, installed, leaverId, keptId, orgId } = await seed();
  const upgraded = await upgradeModuleInstallationToManifest(actor, 'removed-member', contacts('1.1.0'), {
    source: 'sideloaded',
    expected_active_manifest_digest: installed.manifest_digest,
  });
  assert.equal(upgraded.manifest.version, '1.1.0');
  const [kept] = await db.select({ data: moduleRecords.data }).from(moduleRecords)
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, keptId)));
  assert.equal((kept!.data as Record<string, unknown>).owner, leaverId);
});

test('a new record still cannot name a member who has left', { skip: !canRun }, async () => {
  const { actor, installed, leaverId } = await seed();
  const error = await refusal(createModuleRecord(actor, {
    module_id: installed.module_id,
    collection_key: 'people',
    data: { name: 'Grace Example', owner: leaverId },
    relations: {},
    expected_manifest_digest: installed.manifest_digest,
    idempotency_key: randomUUID(),
  }));
  assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
  // The refusal says which field and who, so the person knows what to clear.
  assert.equal(error.message, 'The "Owner" field names Made-up leaver, who is no longer an active member. Clear or replace them to save.');
  assert.deepEqual(error.details?.invalid_member_fields, ['owner']);
});

test('a record that names someone who was never a member of this workspace still blocks the update', { skip: !canRun }, async () => {
  const { actor, installed, orgId, keptId } = await seed();
  const stranger = randomUUID();
  await db.insert(users).values({ id: stranger, name: 'Made-up stranger', email: `${stranger}@example.test` });
  // Written directly, as an older import could have left it.
  const [row] = await db.select({ data: moduleRecords.data }).from(moduleRecords)
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, keptId)));
  await db.update(moduleRecords).set({ data: { ...(row!.data as Record<string, unknown>), owner: stranger } })
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, keptId)));
  const error = await refusal(upgradeModuleInstallationToManifest(actor, 'removed-member', contacts('1.1.0'), {
    source: 'sideloaded',
    expected_active_manifest_digest: installed.manifest_digest,
  }));
  assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
  assert.deepEqual(error.details?.invalid_member_ids, [stranger]);
  // Never a name for someone who was never in this workspace.
  assert.equal(error.message, 'The "Owner" field names someone who isn\'t in this workspace. Clear or replace them in those records, then update the App again.');
  assert.doesNotMatch(error.message, /Made-up stranger/);
});

test('a field that becomes a person field in the update cannot bring in someone who has left', { skip: !canRun }, async () => {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const leaverId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Removed member', slug: `removed-member-text-${orgId}` });
  await db.insert(users).values([
    { id: ownerId, name: 'Made-up owner', email: `${ownerId}@example.test` },
    { id: leaverId, name: 'Made-up leaver', email: `${leaverId}@example.test` },
  ]);
  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: orgId, user_id: ownerId, role: 'owner', is_active: true },
    { id: randomUUID(), org_id: orgId, user_id: leaverId, role: 'member', is_active: false },
  ]);
  const actor = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const manifest = (version: string, contactType: 'text' | 'member') => ({
    schema_version: '1', id: 'com.example.removed-member-text', slug: 'removed-member-text', version, name: 'Contacts',
    collections: [{
      key: 'people', name: 'People',
      fields: [
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'contact', label: 'Contact', type: contactType },
      ],
      search: { title_field: 'name', fields: ['name'] },
    }],
  });
  const installed = await installModuleFromManifest(actor, manifest('1.0.0', 'text'), { source: 'sideloaded' });
  // A text field happens to hold the id of someone who has left.
  await createModuleRecord(actor, {
    module_id: installed.module_id, collection_key: 'people', data: { name: 'Ada Example', contact: leaverId },
    relations: {}, expected_manifest_digest: installed.manifest_digest, idempotency_key: randomUUID(),
  });
  const error = await refusal(upgradeModuleInstallationToManifest(actor, 'removed-member-text', manifest('1.1.0', 'member'), {
    source: 'sideloaded',
    expected_active_manifest_digest: installed.manifest_digest,
  }));
  assert.equal(error.code, 'MODULE_VALIDATION_ERROR');
  assert.deepEqual(error.details?.invalid_member_ids, [leaverId]);
});
