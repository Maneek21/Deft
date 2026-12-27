/**
 * Reminders for a date field of an app: when, whom, once, and what the
 * settings say. The clock is passed in; everything else is the real rows.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/app-date-reminders-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { notifications } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { carryReminderMarks, deletePastReminderMarks } from '../src/lib/app-date-reminder-marks.js';
import { createAppDateReminder, deleteAppDateReminder, listAppDateReminders, previewAppDateReminder, sendDueAppReminders, updateAppDateReminder } from '../src/lib/app-date-reminders.js';
import { currentlyVisibleNotificationIds } from '../src/lib/native-mention-visibility.js';
import { syncNotificationsToAttention, visibleAttentionCondition } from '../src/lib/attention.js';
import { attentionItems } from '@deft/db/schema';
import { commitModuleMerge, humanModuleActor, installModuleFromManifest, previewModuleMerge, restoreModuleRecord, updateModuleInstallation, upgradeModuleInstallationToManifest } from '../src/lib/module-service.js';
import { _getScheduledJobHandlerForTest } from '../src/workers/index.js';
import { checkUpkeep } from '../src/workers/upkeep-check.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { agentRoutes } from '../src/routes/agent.js';
import { shouldAutoExecute } from '../src/lib/agent-approval.js';
import { appReminderPropose } from '../src/lib/app-reminder-proposals.js';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { raiseApprovalAttention } from '../src/lib/speed-inbox-refresh.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };

type Fixture = Awaited<ReturnType<typeof setupDrivesFixture>>;
let fx: Fixture;
let app: Awaited<ReturnType<typeof installModuleFromManifest>>;
let other: Awaited<ReturnType<typeof installModuleFromManifest>>;
const q = async (text: string, values: unknown[] = []) => (await fx.client.query(text, values)).rows;
const actor = () => humanModuleActor({ orgId: fx.orgId, userId: fx.people.owner, role: 'owner', source: 'rest' });

type Change = (fields: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
const manifest = (version = '1.0.0', change: Change = (f) => f, slug = 'vendors') => ({
  schema_version: '1', id: `test.${slug}`, slug, name: 'Vendors app', version,
  collections: [{
    key: 'vendors', name: 'Vendors', singular_name: 'Vendor',
    fields: change([
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'renews_on', label: 'Renews on', type: 'date' },
      { key: 'signed_on', label: 'Signed on', type: 'date' },
      { key: 'owner', label: 'Owner', type: 'member' },
      { key: 'team', label: 'Team', type: 'member', multiple: true },
      { key: 'status', label: 'Status', type: 'single_select', options: [{ value: 'active', label: 'Active' }, { value: 'ended', label: 'Ended' }] },
    ]),
    search: { title_field: 'name', subtitle_fields: [], fields: ['name'] },
    views: [{ key: 'all', name: 'All', type: 'table', fields: ['name'] }],
  }],
}) as never;

const at = (iso: string) => new Date(iso);
/** 9:00 UTC on a day of March 2031. */
const nine = (day: number, minutes = 0) => new Date(Date.UTC(2031, 2, day, 9, minutes));
const march = (day: number) => `2031-03-${String(day).padStart(2, '0')}`;

async function record(name: string, data: Record<string, unknown>, inApp = app, orgId = fx.orgId): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO module_records (id, org_id, installation_id, collection_key, validated_version_id, data, search_title, created_by_actor_type, created_by_actor_id, updated_by_actor_type, updated_by_actor_id)
    VALUES ($1, $2, $3, 'vendors', $4, $5, $6, 'human', 'x', 'human', 'x')`, [id, orgId, inApp.id, inApp.active_version_id, JSON.stringify({ name, ...data }), name]);
  return id;
}
const set = (id: string, data: Record<string, unknown>) => q('UPDATE module_records SET data = data || $2::jsonb WHERE id = $1', [id, JSON.stringify(data)]);
const input = (over: Record<string, unknown> = {}) => ({ collection_key: 'vendors', date_field: 'renews_on', days_before: 7, recipient_field: 'owner', recipient_user_id: null,
  stand_in_user_id: fx.people.admin, skip_field: null, skip_value: null, ...over });
const remind = (over: Record<string, unknown> = {}) => createAppDateReminder(actor(), { slug: 'vendors' }, input(over));
const notices = async (orgId = fx.orgId) => (await q(`SELECT id, user_id, type, title, body, link, metadata FROM notifications WHERE org_id = $1 ORDER BY created_at, id`, [orgId])) as Array<{
  id: string; user_id: string; type: string; title: string; body: string; link: string; metadata: Record<string, unknown> }>;
const marks = async () => q('SELECT * FROM app_date_reminder_marks WHERE org_id = $1', [fx.orgId]);
const wake = () => q(`UPDATE module_installations SET is_enabled = true, disabled_at = NULL WHERE id = $1`, [app.id]);

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('app-date-reminders', { routes: [{ path: '/api/modules', app: moduleRoutes }, { path: '/api/agent', app: agentRoutes }] });
  app = await installModuleFromManifest(actor(), manifest(), { source: 'sideloaded' });
  await q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'owner') ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'owner'`, [randomUUID(), fx.otherOrgId, fx.people.outsider]);
  other = await installModuleFromManifest(humanModuleActor({ orgId: fx.otherOrgId, userId: fx.people.outsider, role: 'owner', source: 'rest' }), manifest(), { source: 'sideloaded' });
});
beforeEach(async () => {
  if (!fx) return;
  await wake();
  await q('DELETE FROM app_date_reminders WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
  for (const table of ['module_record_merges', 'module_mutation_receipts', 'module_records', 'attention_events', 'attention_items', 'notifications', 'job_queue', 'audit_log']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]);
  await q(`UPDATE users SET timezone = 'UTC' WHERE id = ANY($1::text[])`, [Object.values(fx.people)]);
  await q(`UPDATE orgs SET timezone = 'UTC' WHERE id = $1`, [fx.orgId]);
  await q(`UPDATE org_members SET is_active = true, role = CASE user_id WHEN $2 THEN 'owner' WHEN $3 THEN 'admin' WHEN $4 THEN 'guest' ELSE 'member' END::org_role WHERE org_id = $1`,
    [fx.orgId, fx.people.owner, fx.people.admin, fx.people.guest]);
});
after(async () => {
  if (fx) {
    await q('DELETE FROM app_date_reminders WHERE org_id = ANY($1::text[])', [[fx.orgId, fx.otherOrgId]]);
    for (const table of ['module_record_merges', 'module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'attention_events', 'attention_items', 'notifications', 'job_queue', 'audit_log', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'messages']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]);
    await fx.teardown();
  }
  await closeDb();
});

test('at 9:00 one notice names three records and counts the rest, and links to the list', opts, async () => {
  for (const name of ['Acme', 'Figma', 'Zoom', 'Slack', 'Linear', 'Notion', 'Vercel']) await record(name, { renews_on: march(17), owner: fx.people.member });
  await remind();
  await sendDueAppReminders(new Date(nine(10).getTime() - 60_000));
  assert.equal((await notices()).length, 0, 'not before 9:00');
  await sendDueAppReminders(nine(10));
  const [notice, ...more] = await notices();
  assert.equal(more.length, 0);
  assert.equal(notice!.user_id, fx.people.member);
  assert.equal(notice!.type, 'reminder');
  assert.equal(notice!.title, 'Vendors, Renews on: in 7 days');
  assert.equal(notice!.body, 'Acme, Figma, Linear and 4 more: Mon, Mar 17');
  const link = new URL(notice!.link, 'https://x.test');
  assert.equal(link.pathname, '/modules/vendors/vendors');
  assert.deepEqual(JSON.parse(link.searchParams.get('filters')!), [{ field: 'renews_on', operator: 'gte', value: march(17) }, { field: 'renews_on', operator: 'lte', value: march(17) }]);
  for (const minutes of [15, 30, 600]) await sendDueAppReminders(nine(10, minutes));
  await sendDueAppReminders(nine(11));
  assert.equal((await notices()).length, 1, 'nobody is told twice');
});

test('two people in two time zones are each told at their own 9:00, about their own day', opts, async () => {
  await q(`UPDATE users SET timezone = 'Asia/Kolkata' WHERE id = $1`, [fx.people.member]);
  await q(`UPDATE orgs SET timezone = 'America/New_York' WHERE id = $1`, [fx.orgId]); // member2 chose none
  await record('East', { renews_on: march(10), owner: fx.people.member });
  await record('West', { renews_on: march(10), owner: fx.people.member2 });
  await remind({ days_before: 0 });
  await sendDueAppReminders(at('2031-03-10T03:29:00Z'));
  assert.equal((await notices()).length, 0);
  await sendDueAppReminders(at('2031-03-10T03:30:00Z')); // 9:00 in Kolkata, still the 9th in New York
  assert.deepEqual((await notices()).map((n) => [n.user_id, n.title]), [[fx.people.member, 'Vendors, Renews on: today']]);
  await sendDueAppReminders(at('2031-03-10T12:59:00Z'));
  assert.equal((await notices()).length, 1);
  await sendDueAppReminders(at('2031-03-10T13:00:00Z')); // 9:00 in New York, summer time since the 9th
  assert.deepEqual((await notices()).map((n) => n.user_id), [fx.people.member, fx.people.member2]);
  // The zone is looked up each time: someone who moved is told by the new one.
  const moved = await record('Moved', { renews_on: march(12), owner: fx.people.member });
  await q(`UPDATE users SET timezone = 'America/New_York' WHERE id = $1`, [fx.people.member]);
  await sendDueAppReminders(at('2031-03-12T03:30:00Z'));
  assert.equal((await notices()).length, 2);
  await sendDueAppReminders(at('2031-03-12T13:00:00Z'));
  assert.equal((await notices()).length, 3);
  assert.ok(moved);
});

test('one person gets one notice a day for each reminder; what is new waits for the next day', opts, async () => {
  await record('Acme', { renews_on: march(12), owner: fx.people.member });
  await remind();
  await remind({ date_field: 'signed_on', recipient_field: null, recipient_user_id: fx.people.member });
  await record('Later', { signed_on: march(12) });
  await sendDueAppReminders(nine(10));
  assert.equal((await notices()).length, 2, 'one for each of the two reminders');
  await record('Figma', { renews_on: march(13), owner: fx.people.member });
  await sendDueAppReminders(nine(10, 30));
  assert.equal((await notices()).length, 2);
  await sendDueAppReminders(nine(11));
  assert.equal((await notices()).at(-1)!.body, 'Figma: Thu, Mar 13');
});

test('a changed date counts; a cleared date, an archived record and a finished one say nothing', opts, async () => {
  const cleared = await record('Cleared', { renews_on: march(17), owner: fx.people.member });
  const archived = await record('Archived', { renews_on: march(17), owner: fx.people.member });
  const moved = await record('Moved', { renews_on: march(17), owner: fx.people.member });
  const ended = await record('Ended', { renews_on: march(17), owner: fx.people.member, status: 'ended' });
  await remind({ skip_field: 'status', skip_value: 'ended' });
  await q(`UPDATE module_records SET data = data - 'renews_on' WHERE id = $1`, [cleared]);
  await q(`UPDATE module_records SET is_deleted = true, deleted_at = now(), deleted_by_actor_type = 'human', deleted_by_actor_id = 'x' WHERE id = $1`, [archived]);
  await set(moved, { renews_on: march(25) });
  await sendDueAppReminders(nine(10));
  assert.equal((await notices()).length, 0);
  await sendDueAppReminders(nine(18));
  assert.deepEqual((await notices()).map((n) => n.body), ['Moved: Tue, Mar 25']);
  // Told about the 25th; the new date is told too.
  await set(moved, { renews_on: march(26) });
  await sendDueAppReminders(nine(19));
  assert.deepEqual((await notices()).map((n) => n.body), ['Moved: Tue, Mar 25', 'Moved: Wed, Mar 26']);
  await set(ended, { status: null, renews_on: march(27) });
  await sendDueAppReminders(nine(20));
  assert.equal((await notices()).at(-1)!.body, 'Ended: Thu, Mar 27');
});

test('after a day without a server the notice is late and says so; three days late is too late', opts, async () => {
  await record('Yesterday', { renews_on: march(9), owner: fx.people.member });
  await record('Before', { renews_on: march(8), owner: fx.people.member2 });
  await record('Old', { renews_on: march(7), owner: fx.people.owner });
  await remind({ days_before: 0 });
  await sendDueAppReminders(nine(10, 200));
  assert.deepEqual((await notices()).map((n) => [n.user_id, n.title]).sort(), [
    [fx.people.member, 'Vendors, Renews on: was yesterday'], [fx.people.member2, 'Vendors, Renews on: was 2 days ago']].sort());
});

test('dates that differ are said with each name', opts, async () => {
  await record('A <b>', { renews_on: march(9), owner: fx.people.member });
  await record('B', { renews_on: march(10), owner: fx.people.member });
  await record('C', { renews_on: march(11), owner: fx.people.member });
  await record('D', { renews_on: march(14), owner: fx.people.member });
  await remind();
  await sendDueAppReminders(nine(10));
  const [notice] = await notices();
  assert.equal(notice!.title, 'Vendors, Renews on: 4 dates');
  assert.equal(notice!.body, 'A &lt;b&gt; (was yesterday), B (today), C (tomorrow) and 1 more');
});

test('nobody in the field, somebody who left, a guest and an AI: the stand-in, then the owner who is there the longest', opts, async () => {
  const left = await fx.addPerson({ active: false });
  const secondOwner = await fx.addPerson({ role: 'owner' });
  await q(`UPDATE org_members SET joined_at = now() - interval '1 year' WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.owner]);
  for (const [name, owner] of [['None', undefined], ['Left', left], ['Guest', fx.people.guest], ['Agent', fx.people.agentUser], ['Unknown', 'nobody']] as const) await record(name, { renews_on: march(12), ...(owner ? { owner } : {}) });
  await remind();
  await sendDueAppReminders(nine(10));
  assert.deepEqual((await notices()).map((n) => [n.user_id, n.body]), [[fx.people.admin, 'Agent, Guest, Left and 2 more: Wed, Mar 12']]);
  let [view] = (await listAppDateReminders(actor(), 'vendors')).reminders;
  assert.equal(view!.stand_in_gone, false);
  // The stand-in becomes a guest: the longest-standing owner is told, and the settings ask for somebody else.
  await q(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.admin]);
  await sendDueAppReminders(nine(11));
  assert.deepEqual((await notices()).slice(1).map((n) => n.user_id), [fx.people.owner]);
  [view] = (await listAppDateReminders(actor(), 'vendors')).reminders;
  assert.equal(view!.stand_in_gone, true);
  assert.ok(secondOwner);
});

test('a chosen person is told, and the stand-in once they are gone', opts, async () => {
  await record('Acme', { renews_on: march(12) });
  await remind({ recipient_field: null, recipient_user_id: fx.people.member2 });
  await sendDueAppReminders(nine(10));
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.member2]);
  await record('Figma', { renews_on: march(13) });
  await sendDueAppReminders(nine(11));
  assert.deepEqual((await notices()).map((n) => [n.user_id, n.body]), [[fx.people.member2, 'Acme: Wed, Mar 12'], [fx.people.admin, 'Acme (tomorrow), Figma (in 2 days)']]);
  assert.equal((await listAppDateReminders(actor(), 'vendors')).reminders[0]!.recipient_gone, true);
});

test('an app that is off says nothing, and what it said before is no longer shown until it is on again', opts, async () => {
  await record('Acme', { renews_on: march(12), owner: fx.people.member });
  await remind();
  await sendDueAppReminders(nine(10));
  const [notice] = await notices();
  const reader = { id: fx.people.member, org_id: fx.orgId };
  await syncNotificationsToAttention(await db.select().from(notifications).where(eq(notifications.id, notice!.id)), { deliver: false });
  const seen = async () => [
    (await currentlyVisibleNotificationIds(reader, [notice!.id])).size,
    (await db.select({ id: attentionItems.id }).from(attentionItems).where(and(eq(attentionItems.user_id, fx.people.member), visibleAttentionCondition(fx.people.member, 'all'))).then((rows) => rows.length)),
  ];
  assert.deepEqual(await seen(), [1, 1]);
  await updateModuleInstallation(actor(), 'vendors', { enabled: false });
  assert.deepEqual(await seen(), [0, 0]);
  await record('Figma', { renews_on: march(13), owner: fx.people.member });
  await sendDueAppReminders(nine(11));
  assert.equal((await notices()).length, 1);
  await updateModuleInstallation(actor(), 'vendors', { enabled: true });
  assert.deepEqual(await seen(), [1, 1]);
  await q(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member]);
  assert.deepEqual(await seen(), [0, 0], 'somebody who became a guest');
  await q(`UPDATE org_members SET role = 'member', is_active = false WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member]);
  assert.deepEqual(await seen(), [0, 0], 'somebody who left');
  await q(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member]);
  // An app of another workspace, or none, opens nothing.
  for (const id of [other.id, 'gone']) {
    await q(`UPDATE notifications SET metadata = metadata || jsonb_build_object('named_app_id', $2::text) WHERE id = $1`, [notice!.id, id]);
    assert.equal((await seen())[0], 0);
  }
});

test('two jobs at once give exactly one notice, and a crash halfway gives it at the next look', opts, async () => {
  for (let i = 0; i < 5; i += 1) await record(`V${i}`, { renews_on: march(12), owner: fx.people.member });
  await remind();
  await q(`CREATE FUNCTION app_date_marks_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crash'; END $$`);
  await q(`CREATE TRIGGER app_date_marks_break BEFORE INSERT ON app_date_reminder_marks FOR EACH ROW EXECUTE FUNCTION app_date_marks_break()`);
  try {
    await sendDueAppReminders(nine(10));
    assert.equal((await notices()).length, 0, 'the notice goes with the marks');
    assert.equal((await q('SELECT 1 FROM job_queue WHERE org_id = $1', [fx.orgId])).length, 0);
  } finally {
    await q('DROP TRIGGER app_date_marks_break ON app_date_reminder_marks'); await q('DROP FUNCTION app_date_marks_break()');
  }
  await Promise.all(Array.from({ length: 6 }, () => sendDueAppReminders(nine(10, 15))));
  assert.equal((await notices()).length, 1);
  assert.equal((await marks()).length, 5);
});

test('100 records on a day are one notice', opts, async () => {
  for (let i = 0; i < 100; i += 1) await record(`Vendor ${String(i).padStart(3, '0')}`, { renews_on: march(17), owner: fx.people.member });
  await remind();
  await sendDueAppReminders(nine(10));
  assert.deepEqual((await notices()).map((n) => n.body), ['Vendor 000, Vendor 001, Vendor 002 and 97 more: Mon, Mar 17']);
  assert.equal((await marks()).length, 100);
});

test('another workspace with the same app is untouched', opts, async () => {
  await record('Ours', { renews_on: march(12), owner: fx.people.member });
  await record('Theirs', { renews_on: march(12), owner: fx.people.member }, other, fx.otherOrgId);
  await remind();
  await sendDueAppReminders(nine(10));
  assert.deepEqual((await notices()).map((n) => n.body), ['Ours: Wed, Mar 12']);
  assert.equal((await notices(fx.otherOrgId)).length, 0);
  // The database refuses a person or a record of another workspace.
  await assert.rejects(q(`UPDATE app_date_reminders SET stand_in_user_id = $2 WHERE org_id = $1`, [fx.orgId, fx.people.outsider]), /outside workspace/);
  await assert.rejects(remind({ stand_in_user_id: fx.people.outsider }), /in this workspace/);
});

test('a merge carries what was told, also to a record that is restored', opts, async () => {
  const source = await record('Acme', { renews_on: march(12), owner: fx.people.member });
  await remind();
  await sendDueAppReminders(nine(10));
  const target = await record('Acme', { owner: fx.people.member });
  const body = { source_record_id: source, target_record_id: target, expected_manifest_digest: app.manifest_digest, field_choices: {}, relation_choices: {} };
  const preview = await previewModuleMerge(actor(), app.id, body);
  assert.equal(preview.ready, true);
  await commitModuleMerge(actor(), app.id, { ...body, expected_preview_digest: preview.preview_digest, idempotency_key: randomUUID() });
  assert.deepEqual((await marks()).map((mark) => mark.record_id).sort(), [source, target].sort());
  await restoreModuleRecord(actor(), app.id, { record_id: source, expected_revision: 2, expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() });
  await sendDueAppReminders(nine(11));
  assert.equal((await notices()).length, 1);
  await db.transaction((tx) => carryReminderMarks(tx, { orgId: fx.orgId, installationId: app.id, from: source, to: target }));
  assert.equal((await marks()).length, 2, 'the same twice changes nothing');
});

test('a field that is gone after an update stops the reminder, and the settings say so', opts, async () => {
  const update = (version: string, change: Change) => upgradeModuleInstallationToManifest(actor(), 'gone', manifest(version, change, 'gone'), { source: 'sideloaded', expected_active_manifest_digest: digest })
    .then((next) => { digest = next.manifest_digest; });
  const without = (key: string): Change => (fields) => fields.filter((field) => field.key !== key);
  const as = (key: string, more: Record<string, unknown>): Change => (fields) => fields.map((field) => field.key === key ? { ...field, ...more } : field);
  const same: Change = (fields) => fields;
  const gone = await installModuleFromManifest(actor(), manifest('1.0.0', same, 'gone'), { source: 'sideloaded' });
  let digest = gone.manifest_digest;
  const id = await record('Acme', {}, gone);
  await createAppDateReminder(actor(), { slug: 'gone' }, input({ skip_field: 'status', skip_value: 'ended' }));
  const changes: Array<[Change, string[]]> = [
    [without('renews_on'), ['date']], [as('renews_on', { type: 'datetime' }), ['date']], [without('owner'), ['person']],
    [as('owner', { multiple: true }), ['person']], [without('status'), ['choice']], [as('status', { options: [{ value: 'active', label: 'Active' }] }), ['choice']],
  ];
  let minor = 1;
  for (const [change, missing] of changes) {
    await update(`1.${minor += 1}.0`, change);
    await set(id, { renews_on: march(12) });
    await sendDueAppReminders(nine(10));
    assert.equal((await notices()).length, 0, String(missing));
    const [view] = (await listAppDateReminders(actor(), 'gone')).reminders;
    assert.deepEqual([view!.missing, view!.names_now.count], [missing, 0]);
    await q(`UPDATE module_records SET data = data - 'renews_on' WHERE id = $1`, [id]);
  }
  await update(`1.${minor += 1}.0`, same);
  await set(id, { renews_on: march(12) });
  await sendDueAppReminders(nine(10));
  assert.equal((await notices()).length, 1, 'it goes on once the field is back');
});

test('the job is wanted only while a reminder of an app that is on is on', opts, async () => {
  const wanted = async () => (await checkUpkeep({ cron: [], dedupe: [] })).appDateReminders;
  assert.equal(await wanted(), false);
  const made = await remind();
  assert.equal(await wanted(), true);
  await updateAppDateReminder(actor(), 'vendors', made.id, { is_on: false });
  assert.equal(await wanted(), false);
  await updateAppDateReminder(actor(), 'vendors', made.id, { is_on: true });
  await updateModuleInstallation(actor(), 'vendors', { enabled: false });
  assert.equal(await wanted(), false);
  await updateModuleInstallation(actor(), 'vendors', { enabled: true });
  await q(`INSERT INTO job_queue (id, queue, name, data, status, cron_key) VALUES ($1, 'scheduled-jobs', 'app-date-reminders', '{}', 'pending', 'cron:app-date-reminders')`, [`app-reminders-${fx.orgId}`]);
  assert.equal(await wanted(), false, 'one waits already');
  await q('DELETE FROM job_queue WHERE id = $1', [`app-reminders-${fx.orgId}`]);
  assert.equal(typeof await _getScheduledJobHandlerForTest('app-date-reminders'), 'function');
});

test('a reminder starts with the next 9:00 after it was saved or turned on', opts, async () => {
  await record('Acme', { renews_on: march(12), owner: fx.people.member });
  const made = await remind();
  await q('UPDATE app_date_reminders SET starts_at = $2 WHERE id = $1', [made.id, nine(10, 1).toISOString().slice(0, 19)]);
  await sendDueAppReminders(nine(10, 15));
  assert.equal((await notices()).length, 0);
  await updateAppDateReminder(actor(), 'vendors', made.id, { is_on: false });
  await sendDueAppReminders(nine(11));
  assert.equal((await notices()).length, 0, 'off');
  await updateAppDateReminder(actor(), 'vendors', made.id, { is_on: true });
  await sendDueAppReminders(nine(11));
  assert.equal((await notices()).length, 1);
});

test('marks go 30 days after their date', opts, async () => {
  await record('Acme', { renews_on: march(1), owner: fx.people.member });
  await remind({ days_before: 0 });
  await sendDueAppReminders(nine(1));
  await deletePastReminderMarks(nine(31));
  assert.equal((await marks()).length, 1);
  await deletePastReminderMarks(new Date(Date.UTC(2031, 3, 1, 5)));
  assert.equal((await marks()).length, 0);
});

test('an agent’s proposal waits for an owner or admin at the highest trust, also when a member asked', opts, async () => {
  await q(`UPDATE module_installations SET agent_access = 'write' WHERE id = $1`, [app.id]);
  const employeeId = randomUUID();
  const agent = await fx.addPerson({ kind: 'agent', agentEmployeeId: employeeId });
  await q(`UPDATE agent_employees SET trust_level = 'autonomous' WHERE id = $1`, [employeeId]);
  const [{ name }] = await q('SELECT name FROM users WHERE id = $1', [fx.people.admin]) as [{ name: string }];
  const params = { module_id: app.module_id, collection_key: 'vendors', date_field: 'renews_on', days_before: 7, person_field: 'owner', stand_in: fx.people.admin, skip_field: 'status', skip_value: 'ended' };
  for (const trust of ['conservative', 'standard', 'autonomous'] as const) {
    assert.equal(shouldAutoExecute('app_reminder_propose', trust, params, 'auto'), false, trust);
    assert.equal(shouldAutoExecute('mcp__x__app_reminder_propose', trust, params, 'auto'), false, trust);
  }
  const reminders = async () => q('SELECT * FROM app_date_reminders WHERE org_id = $1', [fx.orgId]);
  const waiting = async () => q(`SELECT id, params, approval_status, error FROM agent_actions WHERE org_id = $1 AND action = 'app_reminder_propose' ORDER BY created_at DESC`, [fx.orgId]);
  const askedToReview = async (id: string) => (await q(`SELECT user_id FROM attention_items WHERE org_id = $1 AND source_type = 'agent_action' AND source_id = $2`, [fx.orgId, id])).map((row) => row.user_id).sort();
  const approve = (person: string, id: string) => fx.request(person, 'POST', `/api/agent/actions/${id}/approve`, {});

  const ctx = { org_id: fx.orgId, employee_id: employeeId, employee_slug: 'agent', trust_level: 'autonomous' as const };
  const refused = await appReminderPropose({ ...params, days_before: 99 }, ctx);
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(await appReminderPropose({ ...params, stand_in: 'Nobody Here' }, ctx)), /not somebody in this workspace/);
  assert.equal((await appReminderPropose(params, { ...ctx, token_id: 't', scopes: ['read:modules'] })).isError, true, 'a key without the right to change apps');
  await appReminderPropose(params, ctx);
  await appReminderPropose(params, ctx);
  const [first, ...rest] = await waiting();
  assert.equal(rest.length, 0, 'the same proposal once');
  assert.equal(first!.approval_status, 'pending');
  assert.equal(first!.params.summary, `Vendors: 7 days before Renews on, remind whoever is in Owner. If there is nobody, remind ${name}. Not when Status is Ended.`);
  assert.equal((await reminders()).length, 0);
  assert.deepEqual(await askedToReview(first!.id), [fx.people.owner, fx.people.admin].sort());
  for (const person of [fx.people.member, fx.people.guest]) assert.ok((await approve(person, first!.id)).status >= 400);
  assert.equal((await reminders()).length, 0);
  const approved = await approve(fx.people.admin, first!.id);
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.deepEqual((await reminders()).map((row) => [row.created_by, row.days_before, row.stand_in_user_id, row.skip_value]), [[fx.people.admin, 7, fx.people.admin, 'ended']]);

  // A member asks Defty in a room no owner or admin is in: theirs to ask, not to approve.
  const [defty] = await q(`SELECT id FROM users WHERE email = 'deft-agent@system.local'`);
  const reply = await persistAgentReplyWithActions({ orgId: fx.orgId, spaceId: fx.spaces.other, userId: fx.people.member2, agentUserId: defty?.id ?? agent, content: 'I prepared it.', metadata: {},
    pendingActions: [{ action: 'app_reminder_propose', params: { ...params, stand_in: name }, approval_tier: 'quick', source: 'agent_chat' }] });
  assert.equal(reply.actions.length, 1);
  const id = reply.actions[0]!.id;
  assert.equal((await waiting()).find((row) => row.id === id)!.params.stand_in, fx.people.admin, 'the name is settled before it waits');
  await raiseApprovalAttention(fx.orgId, id);
  assert.deepEqual(await askedToReview(id), [fx.people.owner, fx.people.admin].sort());
  assert.ok((await approve(fx.people.member2, id)).status >= 400);
  assert.equal((await reminders()).length, 1);
  assert.equal((await approve(fx.people.owner, id)).status, 200);
  assert.deepEqual((await reminders()).map((row) => row.created_by).sort(), [fx.people.admin, fx.people.owner].sort());
  // An owner who asked reviews their own.
  const own = await persistAgentReplyWithActions({ orgId: fx.orgId, spaceId: fx.spaces.team, userId: fx.people.owner, agentUserId: defty?.id ?? agent, content: 'I prepared it.', metadata: {},
    pendingActions: [{ action: 'app_reminder_propose', params, approval_tier: 'quick', source: 'agent_chat' }] });
  await raiseApprovalAttention(fx.orgId, own.actions[0]!.id);
  assert.deepEqual(await askedToReview(own.actions[0]!.id), [fx.people.owner]);
  // An app agents may not change takes no proposal.
  await q(`UPDATE module_installations SET agent_access = 'read' WHERE id = $1`, [app.id]);
  assert.equal((await appReminderPropose({ ...params, days_before: 3 }, ctx)).isError, true);
});

test('the settings: owners and admins only, at most 10, checked against the app, with what they would name now', opts, async () => {
  const base = '/api/modules/vendors/date-reminders';
  const today = new Date().toISOString().slice(0, 10);
  await record('Now', { renews_on: today, owner: fx.people.member });
  await record('Not now', { renews_on: '2031-01-01', owner: fx.people.member });
  for (const person of [fx.people.member, fx.people.guest]) {
    for (const [method, path, body] of [['GET', base], ['POST', base, input()], ['POST', `${base}/preview`, input()], ['PATCH', `${base}/x`, { is_on: false }], ['DELETE', `${base}/x`]] as const) {
      assert.equal((await fx.request(person, method, path, body)).status, 403, `${method} ${path}`);
    }
  }
  const preview = await (await fx.request(fx.people.admin, 'POST', `${base}/preview`, input())).json() as { names_now: unknown };
  assert.deepEqual(preview.names_now, { count: 1, told: 0, names: ['Now'] });
  assert.deepEqual(await previewAppDateReminder(actor(), 'vendors', input({ days_before: 0 })), { count: 1, told: 0, names: ['Now'] });
  const bad: Array<Record<string, unknown>> = [{ days_before: 31 }, { days_before: -1 }, { days_before: 1.5 }, { date_field: 'name' }, { date_field: 'gone' }, { collection_key: 'gone' },
    { recipient_field: 'team' }, { recipient_field: 'name' }, { recipient_field: null }, { recipient_user_id: fx.people.member }, { stand_in_user_id: null }, { stand_in_user_id: fx.people.guest },
    { stand_in_user_id: fx.people.agentUser }, { skip_field: 'status' }, { skip_field: 'status', skip_value: 'gone' }, { skip_field: 'name', skip_value: 'x' }, { org_id: 'x' }];
  for (const over of bad) assert.equal((await fx.request(fx.people.admin, 'POST', base, input(over))).status, 400, JSON.stringify(over));
  const made = await Promise.all(Array.from({ length: 12 }, () => fx.request(fx.people.admin, 'POST', base, input())));
  assert.deepEqual(made.map(({ status }) => status).sort(), [...Array(10).fill(201), 400, 400]);
  const { reminders, max } = await (await fx.request(fx.people.owner, 'GET', base)).json() as { reminders: Array<{ id: string; names_now: { count: number } }>; max: number };
  assert.equal(max, 10); assert.equal(reminders.length, 10); assert.equal(reminders[0]!.names_now.count, 1);
  assert.equal((await fx.request(fx.people.admin, 'DELETE', `${base}/${reminders[0]!.id}`)).status, 204);
  assert.equal((await fx.request(fx.people.admin, 'DELETE', `${base}/${reminders[0]!.id}`)).status, 404);
  await deleteAppDateReminder(actor(), 'vendors', reminders[1]!.id);
  const changed = await (await fx.request(fx.people.admin, 'PATCH', `${base}/${reminders[2]!.id}`, input({ days_before: 3 }))).json() as { reminder: { days_before: number } };
  assert.equal(changed.reminder.days_before, 3);
  assert.equal((await q(`SELECT 1 FROM audit_log WHERE org_id = $1 AND action LIKE 'module.reminder_%'`, [fx.orgId])).length, 13);
});
