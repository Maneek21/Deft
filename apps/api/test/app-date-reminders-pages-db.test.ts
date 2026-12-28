/**
 * What open pages are told of a reminder's notice: after the commit, by the
 * rule of every notice, so nothing goes to somebody who may not read it any more.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/app-date-reminders-pages-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { mock } from 'node:test';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const real = await import('../src/socket.js');
const emitted: Array<{ user: string; event: string; id: unknown }> = [];
mock.module('../src/socket.js', { namedExports: { ...real, emitToUser: (_org: string, user: string, event: string, payload: { id?: unknown }) => { emitted.push({ user, event, id: payload.id }); } } });

const url = safeTestDatabaseUrl();

test('open pages hear of a notice after the commit, and not when the app was switched off a moment ago', { skip: url ? false : 'DEFT_TEST_DATABASE_URL is not a safe test database' }, async () => {
  const { setupDrivesFixture } = await import('./fixtures/drives-fixture.js');
  const { humanModuleActor, installModuleFromManifest } = await import('../src/lib/module-service.js');
  const { createAppDateReminder, sendDueAppReminders } = await import('../src/lib/app-date-reminders.js');
  const { closeDb } = await import('../src/lib/db.js');
  const fx = await setupDrivesFixture('app-date-pages');
  const q = async (text: string, values: unknown[] = []) => (await fx.client.query(text, values)).rows;
  const actor = humanModuleActor({ orgId: fx.orgId, userId: fx.people.owner, role: 'owner', source: 'rest' });
  try {
    await q(`UPDATE users SET timezone = 'UTC' WHERE id = ANY($1::text[])`, [Object.values(fx.people)]);
    const app = await installModuleFromManifest(actor, { schema_version: '1', id: 'test.pages', slug: 'pages', name: 'Pages', version: '1.0.0', collections: [{ key: 'items', name: 'Items', singular_name: 'Item',
      fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'due', label: 'Due', type: 'date' }],
      search: { title_field: 'name', subtitle_fields: [], fields: ['name'] }, views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }] }] } as never, { source: 'sideloaded' });
    await createAppDateReminder(actor, { slug: 'pages' }, { collection_key: 'items', date_field: 'due', days_before: 0, recipient_field: null, recipient_user_id: fx.people.member, stand_in_user_id: fx.people.admin, skip_field: null, skip_value: null });
    const add = (due: string) => q(`INSERT INTO module_records (id, org_id, installation_id, collection_key, validated_version_id, data, search_title, created_by_actor_type, created_by_actor_id, updated_by_actor_type, updated_by_actor_id)
      VALUES ($1, $2, $3, 'items', $4, $5, 'One', 'human', 'x', 'human', 'x')`, [randomUUID(), fx.orgId, app.id, app.active_version_id, JSON.stringify({ name: 'One', due })]);
    const mine = () => emitted.filter(({ user, event }) => user === fx.people.member && event === 'notification:new').map(({ id }) => id);
    await add('2031-03-10');
    await sendDueAppReminders(new Date('2031-03-10T09:00:00Z'));
    const stored = async () => (await q('SELECT id FROM notifications WHERE org_id = $1 ORDER BY created_at', [fx.orgId])).map(({ id }) => id);
    assert.deepEqual(mine(), await stored());
    assert.equal(mine().length, 1);
    // The app goes off in the moment the notice is saved.
    await q(`CREATE FUNCTION app_off_now() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE module_installations SET is_enabled = false, disabled_at = now() WHERE org_id = NEW.org_id; RETURN NULL; END $$`);
    await q('CREATE TRIGGER app_off_now AFTER INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION app_off_now()');
    try {
      await add('2031-03-11');
      await sendDueAppReminders(new Date('2031-03-11T09:00:00Z'));
    } finally { await q('DROP TRIGGER app_off_now ON notifications'); await q('DROP FUNCTION app_off_now()'); }
    assert.equal((await stored()).length, 2);
    assert.equal(mine().length, 1);
  } finally {
    await q('DELETE FROM app_date_reminders WHERE org_id = $1', [fx.orgId]);
    for (const table of ['module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'attention_events', 'attention_items', 'notifications', 'job_queue', 'audit_log']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await fx.teardown();
    await closeDb();
  }
});
