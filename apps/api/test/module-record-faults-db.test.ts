import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { parseDeftModuleManifest } from '@deft/shared/modules';
import { moduleRecords, orgs, users, orgMembers } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { createModuleRecord, humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../src/lib/module-service.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

/** A workspace with an app whose loans name people, and its routes as one person sees them. */
async function workspace(people: string[] = []) {
  const orgId = randomUUID();
  const suffix = orgId.slice(0, 8).replace(/^[0-9]/, 'a');
  await db.insert(orgs).values({ id: orgId, name: 'Faults', slug: `faults-${orgId}` });
  const ids: Record<string, string> = {};
  for (const name of ['Nadia Brook', ...people]) {
    ids[name] = randomUUID();
    await db.insert(users).values({ id: ids[name]!, name, email: `${ids[name]}@example.test` });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: ids[name]!, role: name === 'Nadia Brook' ? 'owner' : 'member', is_active: true });
  }
  const owner = humanModuleActor({ orgId, userId: ids['Nadia Brook']!, role: 'owner', source: 'rest' });
  const manifest = parseDeftModuleManifest({
    schema_version: '1', id: `com.example.faults-${suffix}`, slug: `faults-${suffix}`, version: '1.0.0', name: 'Secret loans',
    collections: [{ key: 'loans', name: 'Loans', fields: [
      { key: 'title', label: 'Title', type: 'text', required: true },
      { key: 'loan_state', label: 'Status', type: 'single_select', required: false, options: Array.from({ length: 18 }, (_, at) => ({ value: `state_${at + 1}`, label: `State ${at + 1}` })) },
      { key: 'due_on', label: 'Due on', type: 'date', required: false },
      { key: 'mail', label: 'Contact email', type: 'email', required: false },
      { key: 'borrower', label: 'Borrower', type: 'member', required: false, multiple: false },
      { key: 'helpers', label: 'Helpers', type: 'member', required: false, multiple: true },
    ] }],
  });
  const installation = await installModuleFromManifest(owner, manifest, { source: 'sideloaded' });
  const as = (role: 'owner' | 'member' | 'guest') => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user' as never, { id: ids['Nadia Brook'], org_id: orgId, email: 'x@example.test', role } as never); await next(); });
    app.route('/api/modules', moduleRoutes);
    return async (path: string, body?: unknown, method = 'POST') => {
      const response = await app.request(`/api/modules/${manifest.slug}${path}`, body === undefined ? undefined
        : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
  };
  const create = async (data: Record<string, string | string[]>) => (await createModuleRecord(owner, { module_id: installation.module_id, collection_key: 'loans', data, relations: {},
    expected_manifest_digest: installation.manifest_digest, idempotency_key: randomUUID() })).record!;
  return { orgId, ids, owner, installation, as, create };
}

test('record creation and editing reject text containing a null character', { skip: !canRun }, async () => {
  const { installation, as, create } = await workspace();
  const send = as('owner');
  const record = await create({ title: 'First' });
  const expected_manifest_digest = installation.manifest_digest;
  const data = { title: 'one\0two' };
  const added = await send('/records', { collection_key: 'loans', data, expected_manifest_digest, idempotency_key: randomUUID() });
  const edited = await send(`/records/${record.id}`, { patch: data, expected_manifest_digest, expected_revision: record.revision }, 'PATCH');
  assert.deepEqual([added.status, edited.status], [400, 400]);
});

test('import preview and commit reject a null character before matching rows', { skip: !canRun }, async () => {
  const { installation, as } = await workspace();
  const send = as('owner');
  const input = {
    collection_key: 'loans', match_field: 'title', expected_manifest_digest: installation.manifest_digest,
    rows: [{ title: 'private\0title' }],
  };
  const preview = await send('/import/preview', input);
  const commit = await send('/import/commit', {
    ...input, expected_preview_digest: installation.manifest_digest, idempotency_key: randomUUID(),
  });
  assert.deepEqual([preview.status, commit.status], [400, 400]);
  for (const result of [preview, commit]) {
    assert.equal(result.body.code, 'VALIDATION_ERROR');
    assert.doesNotMatch(JSON.stringify(result.body), /private/);
  }
});

test('the import preview says in plain words what is wrong with a row', { skip: !canRun }, async () => {
  const { installation, as } = await workspace();
  const preview = await as('member')('/import/preview', {
    collection_key: 'loans', match_field: 'title', expected_manifest_digest: installation.manifest_digest,
    rows: [
      { title: 'One', loan_state: 'Lost' },
      { title: 'Two', due_on: '31/12/2026', mail: 'ola@nowhere' },
      { due_on: '2026-12-31' },
      { title: '  ' },
      { title: 'Five', borrower: 'somebody', old_column: 'x' },
      { title: 'Six', loan_state: 'state_2' },
    ],
  });
  assert.equal(preview.status, 200);
  const issues = preview.body.rows.map((row: { issues: string[] }) => row.issues);
  assert.deepEqual(issues, [
    ['Status can’t be "Lost". Choose from: State 1, State 2, State 3, State 4, State 5, State 6 and 12 more.'],
    ['Due on must be a real date, written like 2026-12-31. Found "31/12/2026".', 'Contact email must be a full email address, like name@example.com. Found "ola@nowhere".'],
    ['Title is required.'],
    ['Title needs a value in every row, because it is used to find duplicates.'],
    ['This app has no field called "old_column".', 'Borrower can’t be imported. Set it on the record after the import.'],
    [],
  ]);
  assert.equal(preview.body.invalid_count, 5);
});

test('duplicates, merge preview, merge history and the archive name the people in a record, also one who has left', { skip: !canRun }, async () => {
  const { orgId, ids, installation, as, create } = await workspace(['Mia Holt', 'Jonah Reed', 'Ola Lind']);
  // Somebody of another workspace, whom a record of this one must never name.
  const stranger = randomUUID();
  await db.insert(users).values({ id: stranger, name: 'Stranger Danger', email: `${stranger}@example.test` });
  const first = await create({ title: 'Camera', borrower: ids['Mia Holt']!, helpers: [ids['Jonah Reed']!, ids['Ola Lind']!] });
  const second = await create({ title: 'camera', borrower: ids['Jonah Reed']! });
  const third = await create({ title: 'CAMERA', borrower: ids['Ola Lind']! });
  const nameOf = (body: any) => Object.fromEntries((body.members ?? []).map((member: any) => [member.id, member.label]));
  const all = { [ids['Mia Holt']!]: 'Mia Holt', [ids['Jonah Reed']!]: 'Jonah Reed', [ids['Ola Lind']!]: 'Ola Lind' };
  const input = { source_record_id: second.id, target_record_id: first.id, expected_manifest_digest: installation.manifest_digest, field_choices: { title: 'target', borrower: 'target' }, relation_choices: {} };

  const preview = await as('member')('/merge/preview', input);
  assert.equal(preview.status, 200);
  assert.deepEqual(nameOf(preview.body), all);
  const merged = await as('member')('/merge/commit', { ...input, expected_preview_digest: preview.body.preview_digest, idempotency_key: randomUUID() });
  assert.equal(merged.status, 200);

  await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), inArray(orgMembers.user_id, [ids['Mia Holt']!, ids['Ola Lind']!])));
  const duplicates = await as('member')('/duplicates?collection_key=loans&match_field=title');
  assert.deepEqual(nameOf(duplicates.body), all);
  assert.deepEqual(nameOf((await as('member')(`/records/${first.id}/merge-history`)).body), all);
  assert.deepEqual(nameOf((await as('member')(`/records/${second.id}/merge-history`)).body), all);
  assert.deepEqual(nameOf((await as('member')('/archive?collection_key=loans')).body), { [ids['Jonah Reed']!]: 'Jonah Reed' });

  await db.update(moduleRecords).set({ data: { title: 'camera', borrower: stranger } }).where(eq(moduleRecords.id, third.id));
  assert.doesNotMatch(JSON.stringify((await as('member')('/duplicates?collection_key=loans&match_field=title')).body), /Stranger/);
  assert.equal((await as('guest')('/duplicates?collection_key=loans&match_field=title')).status, 404);
});

test('a turned-off app tells a member only that it is off, and a guest nothing', { skip: !canRun }, async () => {
  const { ids, installation, owner, as, create } = await workspace(['Mia Holt']);
  const record = await create({ title: 'Hidden camera', borrower: ids['Mia Holt']! });
  await updateModuleInstallation(owner, installation.slug, { enabled: false });
  const paths = ['', `/records/${record.id}?collection_key=loans`, '/records?collection_key=loans', `/records/${record.id}/relations`, `/records/${record.id}/merge-history`,
    '/duplicates?collection_key=loans&match_field=title', '/archive?collection_key=loans', '/saved-views'];
  for (const path of paths) {
    const member = await as('member')(path);
    assert.deepEqual(member, { status: 409, body: { error: 'This app is turned off', code: 'MODULE_DISABLED' } }, path);
    const guest = await as('guest')(path);
    assert.ok([403, 404].includes(guest.status), path);
    assert.doesNotMatch(JSON.stringify(guest.body), /MODULE_DISABLED|turned off|Secret|Hidden|Mia/, path);
  }
  assert.deepEqual((await as('guest')('')).body, { error: 'App not found', code: 'MODULE_NOT_FOUND' });
  const forOwner = await as('owner')('');
  assert.equal(forOwner.status, 200);
  assert.equal(forOwner.body.module.enabled, false);
  assert.equal((await as('owner')(`/records/${record.id}?collection_key=loans`)).body.code, 'MODULE_DISABLED');
});
