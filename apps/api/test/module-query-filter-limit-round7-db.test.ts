import test from 'node:test';
import assert from 'node:assert/strict';
import { db, orgs, users, orgMembers } from '@deft/db';
import { ModuleRecordQueryRequestSchema } from '@deft/shared';
import {
  humanModuleActor, installModuleFromManifest, createModuleRecord, queryModuleRecords,
} from '../src/lib/module-service.js';

// A query request may carry 18 filters: 16 from the list plus a calendar's
// date range. The routes refuse more; the query function refuses more too.
test('queryModuleRecords takes 18 filters and refuses 19', async () => {
  const suffix = crypto.randomUUID();
  const orgId = `limit-org-${suffix}`, userId = `limit-owner-${suffix}`;
  await db.insert(orgs).values({ id: orgId, name: 'Filter limit', slug: orgId });
  await db.insert(users).values({ id: userId, email: `${userId}@test.local`, name: 'Owner' });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: 'owner' });
  const actor = humanModuleActor({ orgId, userId, role: 'owner' });
  const slug = `limit-${suffix.slice(0, 8)}`, moduleId = `test.deft.${slug}`;
  const installed = await installModuleFromManifest(actor, {
    schema_version: '1', id: moduleId, slug, version: '1.0.0', name: 'Filter limit',
    collections: [{ key: 'items', name: 'Items', singular_name: 'Item', fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
    ] }],
  }, { source: 'sideloaded' });
  const record = (await createModuleRecord(actor, {
    module_id: moduleId, collection_key: 'items', data: { name: 'match' },
    expected_manifest_digest: installed.manifest_digest, idempotency_key: crypto.randomUUID(),
  })).record!;
  const input = (count: number) => ({
    module_id: moduleId, collection_key: 'items', limit: 25,
    filters: Array.from({ length: count }, () => ({ field: 'name', operator: 'eq' as const, value: 'match' })),
  });

  assert.equal(ModuleRecordQueryRequestSchema.safeParse(input(18)).success, true);
  const page = await queryModuleRecords(actor, input(18));
  assert.deepEqual(page.records.map((item) => item.id), [record.id]);

  assert.equal(ModuleRecordQueryRequestSchema.safeParse(input(19)).success, false);
  await assert.rejects(
    queryModuleRecords(actor, input(19)),
    (error: unknown) => (error as { code?: string; status?: number }).code === 'MODULE_VALIDATION_ERROR'
      && (error as { status?: number }).status === 400,
  );
  // Fixtures live only in the disposable test database.
});
