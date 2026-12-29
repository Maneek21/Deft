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
import bcrypt from 'bcryptjs';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import { notifications } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { carryReminderMarks } from '../src/lib/app-date-reminder-marks.js';
import { createAppDateReminder, deleteAppDateReminder, listAppDateReminders, previewAppDateReminder, sendDueAppReminders, updateAppDateReminder } from '../src/lib/app-date-reminders.js';
import { currentlyVisibleNotificationIds } from '../src/lib/native-mention-visibility.js';
import { syncNotificationsToAttention, visibleAttentionCondition } from '../src/lib/attention.js';
import { attentionItems } from '@deft/db/schema';
import { commitModuleMerge, humanModuleActor, installModuleFromManifest, previewModuleMerge, restoreModuleRecord, updateModuleInstallation, upgradeModuleInstallationToManifest } from '../src/lib/module-service.js';
import { getBundledModule } from '../src/lib/bundled-modules.js';
import { _getScheduledJobHandlerForTest } from '../src/workers/index.js';
import { checkUpkeep } from '../src/workers/upkeep-check.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { agentRoutes } from '../src/routes/agent.js';
import { auditRoutes } from '../src/routes/audit.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { NO_RECORD_CHANGES } from '../src/lib/agent-document-access.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import { pollPendingWork } from '../src/lib/mcp-tools/cooperative.js';
import { shouldAutoExecute } from '../src/lib/agent-approval.js';
import { appReminderPropose, OWNER_CANNOT_APPROVE, saveApprovedAppReminder } from '../src/lib/app-reminder-proposals.js';
import { executeActionDirect, preflightPlanActionInput } from '../src/lib/agent-actions.js';
import { createPlanRow, executePlan } from '../src/lib/agent-plans.js';
import { cancelLostRoomActions } from '../src/lib/lost-room-action-cancellation.js';
import { executeModuleReadOperation } from '../src/lib/module-read-operations.js';
import { deftyModuleActor, employeeModuleActor } from '../src/lib/module-service.js';
import { humanApprovalApprove, humanApprovalGet, humanApprovalList, humanApprovalReject, humanAttentionDigest, humanAttentionGet, humanAttentionList, humanInboxGet, humanInboxList, humanInboxMarkAllRead, humanInboxMarkRead } from '../src/lib/mcp-tools/human/domains/triage.js';
import { deleteOldRecords } from '../src/workers/handlers/old-records-retention.js';
import { summarizeConfirmedAction } from '../src/lib/agent-action-confirmation.js';
import { getActionCompilerToolsForPrompt } from '../src/lib/agent-action-proposals.js';
import { persistAgentReplyWithActions } from '../src/lib/agent-action-proposals.js';
import { raiseApprovalAttention } from '../src/lib/speed-inbox-refresh.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { agentMayChangeRecords } from './fixtures/agent-may-change-records.js';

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
  fx = await setupDrivesFixture('app-date-reminders', { routes: [{ path: '/api/modules', app: moduleRoutes }, { path: '/api/agent', app: agentRoutes }, { path: '/api/audit', app: auditRoutes }, { path: '/api/inbox', app: inboxRoutes }] });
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
    for (const table of ['module_record_merges', 'module_mutation_receipts', 'module_records', 'module_versions', 'module_installations', 'attention_events', 'attention_items', 'notifications', 'job_queue', 'audit_log', 'action_receipts', 'agent_action_approvers', 'agent_actions', 'agent_plans', 'messages']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[fx.orgId, fx.otherOrgId]]);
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
  assert.deepEqual(JSON.parse(link.searchParams.get('filters')!), [{ field: 'renews_on', operator: 'gte', value: march(17) }, { field: 'renews_on', operator: 'lte', value: march(17) }, { field: 'owner', operator: 'eq', value: fx.people.member }]);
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

test('the reminders of an app that is off are listed and can be deleted, without a name of a record', opts, async () => {
  await record('Acme', { renews_on: new Date().toISOString().slice(0, 10), owner: fx.people.member });
  const { id } = await remind();
  const base = '/api/modules/vendors/date-reminders';
  const read = async (person: string) => { const answer = await fx.request(person, 'GET', base); return { status: answer.status, text: await answer.text() }; };
  assert.match((await read(fx.people.admin)).text, /Acme/);
  await updateModuleInstallation(actor(), 'vendors', { enabled: false });
  for (const person of [fx.people.owner, fx.people.admin]) {
    const { status, text } = await read(person);
    assert.deepEqual([status, text.includes(id), text.includes('Acme')], [200, true, false]);
  }
  const preview = await (await fx.request(fx.people.admin, 'POST', `${base}/preview`, input())).json();
  assert.deepEqual(preview, { names_now: { count: 0, told: 0, names: [] } });
  assert.ok((await fx.request(fx.people.member, 'DELETE', `${base}/${id}`)).status >= 400);
  assert.ok((await fx.request(fx.people.admin, 'PATCH', `${base}/${id}`, { is_on: false })).status >= 400, 'nothing else changes while it is off');
  const gone = await fx.request(fx.people.admin, 'DELETE', `${base}/${id}`);
  assert.ok(gone.status < 300, await gone.text());
  assert.equal((await q('SELECT 1 FROM app_date_reminders WHERE id = $1', [id])).length, 0);
});

test('the log of an app tells owners and admins of its reminders and of files made of its lists, and members the rest', opts, async () => {
  await record('Acme', { renews_on: march(17) });
  const { id } = await remind();
  await updateAppDateReminder(actor(), 'vendors', id, { is_on: false });
  await deleteAppDateReminder(actor(), 'vendors', id);
  await updateModuleInstallation(actor(), 'vendors', { agent_access: 'write' });
  const file = await fx.request(fx.people.owner, 'POST', '/api/modules/vendors/records/export', { collection_key: 'vendors' });
  assert.equal(file.status, 200, await file.text());
  const log = async (person: string) => {
    const answer = await fx.request(person, 'GET', `/api/audit?entity_type=module_installation&entity_id=${app.id}`);
    assert.equal(answer.status, 200);
    return (await answer.json() as Array<{ action: string }>).map(({ action }) => action).sort();
  };
  const all = ['module.configure', 'module.records_exported', 'module.reminder_create', 'module.reminder_delete', 'module.reminder_update'];
  for (const person of [fx.people.owner, fx.people.admin]) assert.deepEqual(await log(person), all);
  assert.deepEqual(await log(fx.people.member), ['module.configure']);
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
  let minor = 1, day = 4;
  for (const [change, missing] of changes) {
    await update(`1.${minor += 1}.0`, change);
    await set(id, { renews_on: march(12) });
    await sendDueAppReminders(nine(day += 1));
    assert.equal((await notices()).length, 0, String(missing));
    const [view] = (await listAppDateReminders(actor(), 'gone')).reminders;
    assert.deepEqual([view!.missing, view!.names_now.count], [missing, 0]);
    await q(`UPDATE module_records SET data = data - 'renews_on' WHERE id = $1`, [id]);
  }
  await update(`1.${minor += 1}.0`, same);
  await set(id, { renews_on: march(12) });
  await sendDueAppReminders(nine(11));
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
  await deleteOldRecords(nine(31));
  assert.equal((await marks()).length, 1);
  for (let i = 0; i < 4; i += 1) await q(`INSERT INTO app_date_reminder_marks SELECT org_id, installation_id, reminder_id, record_id, record_date - $2::int, user_id, told_on FROM app_date_reminder_marks WHERE org_id = $1 AND record_date = '2031-03-01'`, [fx.orgId, i + 1]);
  assert.equal((await marks()).length, 5);
  // In batches: a run stops after its budget, the next one goes on.
  assert.equal((await deleteOldRecords(new Date(Date.UTC(2031, 3, 1, 5)), { batchSize: 2, maxBatches: 2 })).app_date_reminder_marks, 4);
  await deleteOldRecords(new Date(Date.UTC(2031, 3, 1, 5)));
  assert.equal((await marks()).length, 0);
});

test('an agent’s proposal waits for an owner or admin at the highest trust, also when a member asked', opts, async () => {
  await q(`UPDATE module_installations SET agent_access = 'write' WHERE id = $1`, [app.id]);
  const employeeId = randomUUID();
  const agent = await fx.addPerson({ kind: 'agent', agentEmployeeId: employeeId });
  await q(`UPDATE agent_employees SET trust_level = 'autonomous' WHERE id = $1`, [employeeId]);
  await agentMayChangeRecords(fx.orgId, employeeId);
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
  await appReminderPropose({ ...params, idempotency_key: 'again' }, ctx);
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
    pendingActions: [{ action: 'app_reminder_propose', params: { ...params, days_before: 6, stand_in: name }, approval_tier: 'quick', source: 'agent_chat' }] });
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
    pendingActions: [{ action: 'app_reminder_propose', params: { ...params, days_before: 5 }, approval_tier: 'quick', source: 'agent_chat' }] });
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

// ─── When a look is made, and what it may tell ───────────────────────────────

const looked = async () => (await q('SELECT looked_at FROM app_date_reminders WHERE org_id = $1 ORDER BY created_at, id', [fx.orgId])).map((row) => row.looked_at === null ? null : new Date(`${row.looked_at instanceof Date ? row.looked_at.toISOString().slice(0, 19) : row.looked_at}Z`).toISOString());
/** As saved, or switched on, at a moment of the clock of these tests. */
const startsAt = (id: string, moment: Date) => q('UPDATE app_date_reminders SET starts_at = $2, looked_at = NULL WHERE id = $1', [id, moment.toISOString().slice(0, 23)]);
/** The questions the database is asked meanwhile. */
async function questions(run: () => Promise<unknown>): Promise<string[]> {
  const asked: string[] = [], proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }, real = proto.query;
  proto.query = function counted(this: unknown, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    asked.push(typeof first === 'string' ? first : first?.text ?? '');
    return real.apply(this, args);
  };
  try { await run(); } finally { proto.query = real; }
  return asked.filter((text) => !/^\s*(set|begin|commit)\b/i.test(text));
}

test('a look between two mornings reads no list, and what is new after 9:00 waits for the next one', opts, async () => {
  const early = await record('Early', { renews_on: march(12), owner: fx.people.member });
  await remind();
  assert.deepEqual(await looked(), [null]);
  await sendDueAppReminders(nine(10));
  assert.equal((await notices()).length, 1);
  assert.deepEqual(await looked(), [nine(10).toISOString()]);
  // At 14:00: a new record, another date, another person.
  await record('New', { renews_on: march(10), owner: fx.people.member2 });
  await set(early, { renews_on: march(13) });
  await record('Handed over', { renews_on: march(14), owner: fx.people.member2 });
  const asked = await questions(async () => { for (const minutes of [15, 315, 330, 890]) await sendDueAppReminders(nine(10, minutes)); });
  assert.equal(asked.length, 4 * 2, asked.join('\n'));
  assert.equal(asked.some((text) => /module_records/.test(text)), false);
  assert.equal((await notices()).length, 1);
  assert.deepEqual(await looked(), [nine(10).toISOString()], 'nothing was looked at');
  await sendDueAppReminders(nine(11));
  assert.deepEqual((await notices()).slice(1).map((n) => [n.user_id, n.body]).sort(),
    [[fx.people.member, 'Early: Thu, Mar 13'], [fx.people.member2, 'New (was yesterday), Handed over (in 3 days)']].sort());
});

test('a reminder that is new or switched on again tells no date that passed before', opts, async () => {
  for (const day of [8, 9, 10]) await record(`On ${day}`, { renews_on: march(day), owner: fx.people.member });
  const made = await remind({ days_before: 0 });
  await startsAt(made.id, nine(10, -30));
  assert.equal((await listAppDateReminders(actor(), 'vendors', nine(10, -20))).reminders[0]!.names_now.count, 1);
  assert.equal((await previewAppDateReminder(actor(), 'vendors', input({ days_before: 0 }), nine(10))).count, 1);
  await sendDueAppReminders(nine(10));
  assert.deepEqual((await notices()).map((n) => n.body), ['On 10: Mon, Mar 10']);
  // Switched on in the afternoon: that day still counts, on the next morning.
  await q('DELETE FROM app_date_reminder_marks WHERE org_id = $1', [fx.orgId]);
  await startsAt(made.id, nine(10, 300));
  await sendDueAppReminders(nine(10, 315));
  assert.equal((await notices()).length, 1);
  await sendDueAppReminders(nine(11));
  assert.deepEqual((await notices()).slice(1).map((n) => n.title), ['Vendors, Renews on: was yesterday']);
});

test('an app that is switched on again starts its reminders anew', opts, async () => {
  await record('Passed', { renews_on: march(9), owner: fx.people.member });
  const made = await remind({ days_before: 0 });
  await startsAt(made.id, nine(1));
  await updateModuleInstallation(actor(), 'vendors', { enabled: false });
  await updateModuleInstallation(actor(), 'vendors', { enabled: true });
  const [{ starts_at }] = await q('SELECT starts_at FROM app_date_reminders WHERE id = $1', [made.id]) as [{ starts_at: Date }];
  assert.ok(starts_at.getTime() < nine(1).getTime() - 86_400_000, 'the time of the switching on, by the real clock');
});

test('after an outage of one day the notice comes late, once; after three days only what is two days old at most', opts, async () => {
  for (const day of [10, 11, 12, 13, 14]) await record(`On ${day}`, { renews_on: march(day), owner: fx.people.member });
  await remind({ days_before: 0 });
  await sendDueAppReminders(nine(10));
  // No server from the 10th at 9:15 to the 12th in the night.
  await sendDueAppReminders(nine(12, -400));
  assert.equal((await notices()).length, 1, 'nobody is told in the night');
  await sendDueAppReminders(nine(12));
  await sendDueAppReminders(nine(12, 15));
  assert.deepEqual((await notices()).slice(1).map((n) => n.body), ['On 11 (was yesterday), On 12 (today)']);
  // From the 12th at 9:15 to the 16th.
  await sendDueAppReminders(nine(16, 90));
  assert.deepEqual((await notices()).slice(2).map((n) => n.body), ['On 14: Fri, Mar 14']);
});

test('after two mornings without a server, a look for one time zone takes nothing from another', opts, async () => {
  const zones = [['admin', 'Asia/Tokyo'], ['member', 'Asia/Kolkata'], ['member2', 'America/New_York']] as const;
  await q(`UPDATE orgs SET timezone = 'America/New_York' WHERE id = $1`, [fx.orgId]);
  for (const [person, zone] of zones) await q('UPDATE users SET timezone = $2 WHERE id = $1', [fx.people[person], zone]);
  const made = await remind({ days_before: 0 });
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id <> ALL($2::text[])', [fx.orgId, zones.map(([person]) => fx.people[person])]);
  await startsAt(made.id, at('2031-03-08T00:00:00Z'));
  await sendDueAppReminders(at('2031-03-10T03:30:00Z')); // 9:00 in Kolkata, the last look before the outage
  for (const [person] of zones) for (const day of [9, 10, 11, 12]) await record(`${person} ${day}`, { renews_on: march(day), owner: fx.people[person] });
  // The server is back when it is 14:00 in Tokyo, 10:30 in Kolkata and 1:00 in New York.
  const bodies = async () => Object.fromEntries((await notices()).map((n) => [n.user_id, n.body]));
  await sendDueAppReminders(at('2031-03-12T05:00:00Z'));
  assert.deepEqual(await bodies(), {
    [fx.people.admin]: 'admin 10 (was 2 days ago), admin 11 (was yesterday), admin 12 (today)', [fx.people.member]: 'member 10 (was 2 days ago), member 11 (was yesterday), member 12 (today)' });
  await sendDueAppReminders(at('2031-03-12T13:00:00Z'));
  assert.equal((await bodies())[fx.people.member2], 'member2 10 (was 2 days ago), member2 11 (was yesterday), member2 12 (today)');
  for (const moment of ['2031-03-12T13:15:00Z', '2031-03-13T00:00:00Z', '2031-03-13T03:30:00Z', '2031-03-13T13:00:00Z']) await sendDueAppReminders(at(moment));
  assert.equal((await notices()).length, 3, 'nobody is told twice');
});

test('a look that failed is made again and does not count', opts, async () => {
  await record('Acme', { renews_on: march(10), owner: fx.people.member });
  await remind({ days_before: 0 });
  await sendDueAppReminders(nine(9));
  await q(`CREATE FUNCTION app_date_notice_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crash'; END $$`);
  await q(`CREATE TRIGGER app_date_notice_break BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION app_date_notice_break()`);
  try { await sendDueAppReminders(nine(10)); } finally { await q('DROP TRIGGER app_date_notice_break ON notifications'); await q('DROP FUNCTION app_date_notice_break()'); }
  assert.deepEqual([(await notices()).length, (await marks()).length, await looked()], [0, 0, [nine(9).toISOString()]]);
  await sendDueAppReminders(nine(10, 15));
  assert.deepEqual((await notices()).map((n) => n.body), ['Acme: Mon, Mar 10']);
});

test('Auckland, Kolkata, New York and Honolulu in one workspace: each at their own 9:00, for their own day, with one list read for each', opts, async () => {
  const zones = [['owner', 'Pacific/Auckland', '2031-03-09T20:00:00Z'], ['admin', 'Asia/Kolkata', '2031-03-10T03:30:00Z'], ['member', 'America/New_York', '2031-03-10T13:00:00Z'], ['member2', 'Pacific/Honolulu', '2031-03-10T19:00:00Z']] as const;
  for (const [person, zone] of zones) {
    await q('UPDATE users SET timezone = $2 WHERE id = $1', [fx.people[person], zone]);
    await record(person, { renews_on: march(10), owner: fx.people[person] });
  }
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id <> ALL($2::text[])', [fx.orgId, zones.map(([person]) => fx.people[person])]);
  const made = await remind({ days_before: 0 });
  await startsAt(made.id, at('2031-03-09T19:05:00Z'));
  const came: Array<[string, string]> = [];
  let read = 0;
  for (let time = Date.parse('2031-03-09T19:15:00Z'); time < Date.parse('2031-03-10T20:00:00Z'); time += 900_000) {
    const before = (await notices()).length;
    if ((await questions(() => sendDueAppReminders(new Date(time)))).some((text) => /module_records/.test(text))) read += 1;
    for (const notice of (await notices()).slice(before)) came.push([notice.user_id, new Date(time).toISOString().replace('.000', '')]);
    assert.ok((await notices()).slice(before).every(({ title }) => title.endsWith(': today')));
  }
  assert.deepEqual(came, zones.map(([person, , moment]) => [fx.people[person], moment]));
  assert.equal(read, 4);
  // Added in Honolulu's afternoon, when Auckland, Kolkata and New York had their next 9:00 before Honolulu has.
  await record('Later', { renews_on: march(10), owner: fx.people.member2 });
  for (const moment of ['2031-03-10T20:00:00Z', '2031-03-11T03:30:00Z', '2031-03-11T13:00:00Z', '2031-03-11T19:00:00Z']) await sendDueAppReminders(at(moment));
  assert.deepEqual((await notices()).slice(4).map((n) => [n.user_id, n.title]), [[fx.people.member2, 'Vendors, Renews on: was yesterday']]);
});

test('9:00 on the days when clocks change', opts, async () => {
  const cases = [
    ['America/New_York', '2031-03-09', '2031-03-09T13:00:00Z'], ['America/New_York', '2031-11-02', '2031-11-02T14:00:00Z'],
    ['Pacific/Auckland', '2031-04-06', '2031-04-05T21:00:00Z'], ['Pacific/Auckland', '2031-09-28', '2031-09-27T20:00:00Z'],
  ] as const;
  await q(`UPDATE orgs SET timezone = 'Asia/Kolkata' WHERE id = $1`, [fx.orgId]);
  const made = await remind({ days_before: 0 });
  for (const [zone, day, moment] of cases) {
    await q('UPDATE users SET timezone = $2 WHERE id = $1', [fx.people.member, zone]);
    const id = await record(day, { renews_on: day, owner: fx.people.member });
    await startsAt(made.id, new Date(Date.parse(moment) - 86_400_000 / 2));
    const before = (await notices()).length;
    await sendDueAppReminders(new Date(Date.parse(moment) - 60_000));
    assert.equal((await notices()).length, before, `${zone} ${day}: not before 9:00`);
    await sendDueAppReminders(at(moment));
    assert.equal((await notices()).length, before + 1, `${zone} ${day}`);
    await sendDueAppReminders(new Date(Date.parse(moment) + 3_600_000));
    assert.equal((await notices()).length, before + 1, `${zone} ${day}: once`);
    await q('DELETE FROM module_records WHERE id = $1', [id]);
  }
});

test('somebody who changes their time zone between two mornings is told once, and misses nothing', opts, async () => {
  const move = (zone: string) => q('UPDATE users SET timezone = $2 WHERE id = $1', [fx.people.member, zone]);
  await record('A', { renews_on: march(10), owner: fx.people.member });
  const made = await remind({ days_before: 0 });
  await startsAt(made.id, nine(9));
  await move('America/New_York');
  await sendDueAppReminders(at('2031-03-10T13:00:00Z'));
  await move('Pacific/Honolulu'); // 9:00 there is still to come on the same day.
  await record('B', { renews_on: march(10), owner: fx.people.member });
  await sendDueAppReminders(at('2031-03-10T19:00:00Z'));
  assert.deepEqual((await notices()).map((n) => n.body), ['A: Mon, Mar 10'], 'one notice a day');
  await sendDueAppReminders(at('2031-03-11T19:00:00Z'));
  assert.deepEqual((await notices()).slice(1).map((n) => n.title), ['Vendors, Renews on: was yesterday']);
  // To where 9:00 had passed already: the next morning.
  await record('C', { renews_on: march(12), owner: fx.people.member });
  await sendDueAppReminders(at('2031-03-12T09:00:00Z')); // for those in UTC
  await move('Asia/Kolkata');
  await sendDueAppReminders(at('2031-03-12T09:15:00Z'));
  assert.equal((await notices()).length, 2);
  await sendDueAppReminders(at('2031-03-13T03:30:00Z'));
  assert.deepEqual((await notices()).slice(2).map((n) => n.title), ['Vendors, Renews on: was yesterday']);
});

test('fewer days before: whoever was told early is told again when the date is near, and only then', opts, async () => {
  await q(`UPDATE users SET timezone = 'Pacific/Auckland' WHERE id = $1`, [fx.people.member2]);
  await record('Soon', { renews_on: march(11), owner: fx.people.member });
  await record('Later', { renews_on: march(20), owner: fx.people.member });
  await record('Edge', { renews_on: march(12), owner: fx.people.member2 });
  const made = await remind({ days_before: 30 });
  await sendDueAppReminders(nine(10, 720)); // 21:00 UTC, the 11th at 10:00 in Auckland
  assert.equal((await marks()).length, 3);
  const change = (over: Record<string, unknown>) => updateAppDateReminder(actor(), 'vendors', made.id, input(over));
  await change({ days_before: 30, recipient_field: null, recipient_user_id: fx.people.member });
  await change({ days_before: 30 });
  assert.equal((await marks()).length, 3, 'only fewer days forget');
  // The real clock stands years before these dates; so the marks are moved to it.
  const shift = Math.round((Date.parse('2031-03-10') - Date.parse(new Date().toISOString().slice(0, 10))) / 86_400_000);
  await q('UPDATE app_date_reminder_marks SET record_date = record_date - $2::int WHERE org_id = $1', [fx.orgId, shift]);
  await q(`UPDATE users SET timezone = 'UTC' WHERE id = $1`, [fx.people.member2]);
  await change({ days_before: 1 });
  assert.deepEqual((await marks()).map(({ user_id, record_date }) => [user_id, Math.round((Date.parse(String(record_date instanceof Date ? record_date.toISOString() : record_date).slice(0, 10)) - Date.parse(new Date().toISOString().slice(0, 10))) / 86_400_000)]),
    [[fx.people.member, 1]], 'dates later than today and the new days are forgotten, the others stay');
});

test('a record without a stored title is called as elsewhere, and the link shows what the notice is about', opts, async () => {
  const untitled = await record('Acme  Ltd', { renews_on: march(12), owner: fx.people.member, status: 'active' });
  const broken = await record('x', { renews_on: march(13), owner: fx.people.member, status: 'active' });
  await q(`UPDATE module_records SET search_title = '' WHERE id = ANY($1::text[])`, [[untitled, broken]]);
  await q(`UPDATE module_records SET data = data - 'name' WHERE id = $1`, [broken]);
  await remind({ skip_field: 'status', skip_value: 'ended' });
  await sendDueAppReminders(nine(10));
  const [notice] = await notices();
  assert.equal(notice!.body, `Acme Ltd (in 2 days), ${broken} (in 3 days)`);
  const filters = JSON.parse(new URL(notice!.link, 'https://x.test').searchParams.get('filters')!) as unknown[];
  assert.deepEqual(filters.slice(2), [{ field: 'owner', operator: 'eq', value: fx.people.member }, { field: 'status', operator: 'neq', value: 'ended' }]);
  const { queryModuleRecords } = await import('../src/lib/module-service.js');
  const page = await queryModuleRecords(actor(), { module_id: app.module_id, collection_key: 'vendors', filters, limit: 50 } as never);
  assert.deepEqual(page.records.map(({ id }) => id).sort(), [untitled, broken].sort());
  // For a stand-in, and with a record that has no status, the list would leave out records: no such filters.
  await record('Nobody', { renews_on: march(18) });
  await sendDueAppReminders(nine(11));
  const other = (await notices()).at(-1)!;
  assert.equal(other.user_id, fx.people.admin);
  assert.equal((JSON.parse(new URL(other.link, 'https://x.test').searchParams.get('filters')!) as unknown[]).length, 2);
});

test('zones and marks are asked for in one question, however many people', opts, async () => {
  const count = async (people: string[], day: number) => {
    for (const person of people) await record(person, { renews_on: march(day), owner: person });
    return (await questions(() => sendDueAppReminders(nine(day)))).length;
  };
  await remind({ days_before: 0 });
  const one = await count([fx.people.member], 10);
  assert.equal(await count([fx.people.member, fx.people.member2, fx.people.admin, fx.people.owner], 11), one);
  const plan = (await q('SELECT indexdef FROM pg_indexes WHERE tablename = $1', ['app_date_reminder_marks'])).map((row) => String(row.indexdef));
  assert.ok(plan.some((text) => text.endsWith('(reminder_id, user_id, record_date)')) && plan.some((text) => text.endsWith('(user_id)')), plan.join('\n'));
});

test('a stopped reminder cannot be switched on and says why; the way to it stays, and the update names it', opts, async () => {
  const route = await installModuleFromManifest(actor(), manifest('1.0.0', (f) => f, 'way'), { source: 'sideloaded' });
  const listed = async (person: string) => ((await (await fx.request(person, 'GET', '/api/modules')).json()) as { modules: Array<{ slug: string; has_date_reminders?: true }> }).modules.find(({ slug }) => slug === 'way')!;
  assert.equal((await listed(fx.people.admin)).has_date_reminders, undefined);
  const { reminder } = await (await fx.request(fx.people.admin, 'POST', '/api/modules/way/date-reminders', input())).json() as { reminder: { id: string } };
  const without = manifest('1.1.0', (fields) => fields.filter(({ type }) => type !== 'date'), 'way');
  const headers = { 'x-deft-expected-manifest-digest': route.manifest_digest, 'content-type': 'application/vnd.deft.module+json' };
  const look = async (file: unknown) => (await fx.request(fx.people.owner, 'POST', '/api/modules/way/upgrade/check', file, headers)).json();
  assert.deepEqual(await look(without), { ok: true, version: '1.1.0', stopped_reminders: ['Vendors: 7 days before renews_on'] }, 'the look before the update names it too');
  assert.deepEqual(await look(manifest('1.1.0', (fields) => fields, 'way')), { ok: true, version: '1.1.0' });
  const answer = await fx.request(fx.people.owner, 'POST', '/api/modules/way/upgrade', without, headers);
  assert.equal(answer.status, 200, await answer.clone().text());
  assert.deepEqual((await answer.json() as { stopped_reminders: string[] }).stopped_reminders, ['Vendors: 7 days before renews_on']);
  assert.equal((await listed(fx.people.admin)).has_date_reminders, true);
  assert.equal((await listed(fx.people.member)).has_date_reminders, undefined, 'owners and admins only');
  const turn = (is_on: boolean) => fx.request(fx.people.admin, 'PATCH', `/api/modules/way/date-reminders/${reminder.id}`, { is_on });
  assert.equal((await turn(false)).status, 200);
  const refused = await turn(true);
  assert.equal(refused.status, 400);
  assert.match((await refused.json() as { error: string }).error, /cannot be switched on: the app no longer has its date field/);
});

/** An app, and its Check and Save as the web sends them. */
async function updating(slug: string) {
  const file = (version: string, without: string[] = []) => manifest(version, (fields) => fields.filter(({ key }) => !without.includes(String(key))), slug);
  const installed = await installModuleFromManifest(actor(), file('1.0.0'), { source: 'sideloaded' });
  const add = (over: Record<string, unknown> = {}) => createAppDateReminder(actor(), { slug }, input(over));
  const digest = async () => String((await q('SELECT manifest_digest FROM module_versions WHERE installation_id = $1 AND is_active', [installed.id]))[0]!.manifest_digest);
  const send = async (path: 'upgrade' | 'upgrade/check', value: unknown) => {
    const answer = await fx.request(fx.people.owner, 'POST', `/api/modules/${slug}/${path}`, value, { 'x-deft-expected-manifest-digest': await digest(), 'content-type': 'application/vnd.deft.module+json' });
    return { status: answer.status, body: await answer.json() as { ok?: true; error?: string; module?: { version: string }; stopped_reminders?: string[] } };
  };
  /** The stored file no longer fits its digest. */
  const breakFile = async () => {
    await q('BEGIN');
    await q(`SET LOCAL session_replication_role = 'replica'`);
    await q(`UPDATE module_versions SET manifest = jsonb_set(manifest, '{name}', '"Other"') WHERE installation_id = $1 AND is_active`, [installed.id]);
    await q('COMMIT');
  };
  return { file, add, send, breakFile };
}

test('Check accepts the repair of a stored file that cannot be read, as Save does', opts, async () => {
  const { file, add, send, breakFile } = await updating('repair');
  await add();
  await breakFile();
  assert.deepEqual(await send('upgrade/check', file('1.0.1')), { status: 200, body: { ok: true, version: '1.0.1' } });
  const saved = await send('upgrade', file('1.0.1'));
  assert.deepEqual([saved.status, saved.body.stopped_reminders], [200, []]);
});

test('an update names the reminders that it stops, not those that an earlier one stopped', opts, async () => {
  const { file, add, send, breakFile } = await updating('again');
  await add();
  await add({ date_field: 'signed_on', days_before: 3 });
  const first = ['Vendors: 7 days before renews_on'], second = ['Vendors: 3 days before signed_on'];
  const both = async (value: unknown) => [(await send('upgrade/check', value)).body.stopped_reminders, (await send('upgrade', value)).body.stopped_reminders];
  assert.deepEqual(await both(file('1.1.0', ['renews_on'])), [first, first]);
  assert.deepEqual(await both(file('1.2.0', ['renews_on'])), [undefined, []], 'it stopped before');
  assert.deepEqual(await both(file('1.3.0', ['renews_on', 'signed_on'])), [second, second]);
  // Which of them stopped before cannot be known: all are named.
  await breakFile();
  assert.deepEqual(await both(file('1.4.0', ['renews_on', 'signed_on'])), [[...first, ...second], [...first, ...second]]);
});

test('the update of a bundled app names only the reminders that it stops', opts, async () => {
  const bundled = getBundledModule('contacts')!;
  const collection = bundled.collections[0]!;
  // The version before had two date fields more; one reminder missed its field already then.
  const before = { ...bundled, version: '0.0.1', collections: [{ ...collection, fields: [...collection.fields, { key: 'renews_on', label: 'Renews on', type: 'date' }, { key: 'signed_on', label: 'Signed on', type: 'date' }] }, ...bundled.collections.slice(1)] };
  await installModuleFromManifest(actor(), before, { source: 'bundled' });
  for (const date_field of ['renews_on', 'signed_on']) await createAppDateReminder(actor(), { slug: 'contacts' }, input({ collection_key: collection.key, date_field, recipient_field: null, recipient_user_id: fx.people.member }));
  await q(`UPDATE app_date_reminders SET date_field = 'long_gone' WHERE org_id = $1 AND date_field = 'signed_on'`, [fx.orgId]);
  const answer = await fx.request(fx.people.owner, 'POST', '/api/modules/bundled/contacts/update', {});
  assert.equal(answer.status, 200, await answer.clone().text());
  assert.deepEqual((await answer.json() as { stopped_reminders: string[] }).stopped_reminders, [`${collection.name}: 7 days before renews_on`]);
});

test('Settings tell people who share a name apart by their email address', opts, async () => {
  const twins = [await fx.addPerson(), await fx.addPerson()];
  await q(`UPDATE users SET name = 'Priya Shah' WHERE id = ANY($1::text[])`, [twins]);
  try {
    const emails = new Map((await q('SELECT id, email FROM users WHERE id = ANY($1::text[])', [twins])).map(({ id, email }) => [id, email]));
    const { people } = await listAppDateReminders(actor(), 'vendors');
    for (const id of twins) assert.equal(people.find((person) => person.id === id)?.name, `Priya Shah (${emails.get(id)})`);
    const [{ name }] = await q('SELECT name FROM users WHERE id = $1', [fx.people.member]) as [{ name: string }];
    assert.equal(people.find(({ id }) => id === fx.people.member)?.name, name, 'a name that nobody else has stays as it is');
    const order = await q('SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY lower(name), id', [people.map(({ id }) => id)]);
    assert.deepEqual(people.map(({ id }) => id), order.map(({ id }) => id));
  } finally { await q('UPDATE users SET name = id WHERE id = ANY($1::text[])', [twins]); }
});

// ─── Proposals ───────────────────────────────────────────────────────────────

async function proposals() {
  await q(`UPDATE module_installations SET agent_access = 'write' WHERE id = $1`, [app.id]);
  for (const table of ['action_receipts', 'agent_action_approvers', 'agent_actions']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  const employeeId = randomUUID();
  await fx.addPerson({ kind: 'agent', agentEmployeeId: employeeId });
  await agentMayChangeRecords(fx.orgId, employeeId);
  const params = { module_id: app.module_id, collection_key: 'vendors', date_field: 'renews_on', days_before: 7, person: fx.people.member, stand_in: fx.people.admin };
  const [defty] = await q(`SELECT id FROM users WHERE email = 'deft-agent@system.local'`);
  return {
    params, employeeId,
    ctx: { org_id: fx.orgId, employee_id: employeeId, employee_slug: 'agent', trust_level: 'autonomous' as const },
    rows: async () => (await q(`SELECT * FROM agent_actions WHERE org_id = $1 AND action = 'app_reminder_propose' ORDER BY created_at, id`, [fx.orgId])) as Array<Record<string, any>>,
    saved: async () => q('SELECT * FROM app_date_reminders WHERE org_id = $1', [fx.orgId]),
    approve: async (person: string, id: string) => (await fx.request(person, 'POST', `/api/agent/actions/${id}/approve`, {})),
    ask: (person: string, changes: Record<string, unknown> = {}, spaceId = fx.spaces.team) => persistAgentReplyWithActions({ orgId: fx.orgId, spaceId, userId: person, agentUserId: defty?.id ?? fx.people.agentUser, content: 'I prepared it.', metadata: {},
      pendingActions: [{ action: 'app_reminder_propose', params: { ...params, ...changes }, approval_tier: 'quick', source: 'agent_chat' }] }),
    askAll: (all: Array<Record<string, unknown>>, spaceId = fx.spaces.team) => persistAgentReplyWithActions({ orgId: fx.orgId, spaceId, userId: fx.people.owner, agentUserId: defty?.id ?? fx.people.agentUser, content: 'I prepared it.', metadata: {},
      pendingActions: all.map((one) => ({ action: 'app_reminder_propose', params: one, approval_tier: 'quick' as const, source: 'agent_chat' })) }),
  };
}
const said = (result: { content: Array<{ text?: string }> }) => result.content.map(({ text }) => text).join('\n');

test('only a press on the web approves a proposal; over MCP it can be rejected', opts, async () => {
  const { params, ctx, rows, saved } = await proposals();
  await appReminderPropose(params, ctx);
  const [waiting] = await rows();
  const key = { org_id: fx.orgId, user_id: fx.people.owner, role: 'owner' as const, scopes: ['read:workspace', 'write:workspace', 'approve:actions', 'read:modules', 'write:modules', 'write:tasks'] };
  assert.match(said(await humanApprovalGet({ action_id: waiting!.id }, key)), /7 days before Renews on/);
  assert.equal((await humanApprovalApprove({ action_id: waiting!.id }, key)).isError, true);
  assert.equal((await saved()).length, 0);
  assert.notEqual((await humanApprovalReject({ action_id: waiting!.id }, key)).isError, true);
  assert.equal((await rows())[0]!.approval_status, 'rejected');
});

test('who sees a proposal and a notice: a key without read:modules, a guest, somebody who left, another workspace', opts, async () => {
  const { params, ctx, rows, ask } = await proposals();
  await appReminderPropose(params, ctx);
  const [waiting] = await rows();
  await raiseApprovalAttention(fx.orgId, waiting!.id);
  await record('Secret vendor', { renews_on: march(12), owner: fx.people.owner });
  await remind();
  await sendDueAppReminders(nine(10));
  const [notice] = await notices();
  await syncNotificationsToAttention(await db.select().from(notifications).where(eq(notifications.id, notice!.id)), { deliver: false });
  const items = await q('SELECT id, source_type, title, body FROM attention_items WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.owner]);
  assert.equal(items.length, 2);
  const card = items.find(({ source_type }) => source_type === 'agent_action')!;
  assert.equal(card.title, 'Review a reminder for an app');
  assert.match(String(card.body), /^Vendors: 7 days before Renews on/);
  const key = (scopes: string[], user = fx.people.owner, role: 'owner' | 'guest' = 'owner') => ({ org_id: fx.orgId, user_id: user, role, scopes: ['read:workspace', 'write:workspace', ...scopes] });
  const everything = async (who: ReturnType<typeof key>) => [
    said(await humanApprovalList({ status: 'all' }, who)), said(await humanApprovalGet({ action_id: waiting!.id }, who)), said(await humanAttentionList({ state: 'all' }, who)),
    said(await humanAttentionDigest({}, who)), said(await humanInboxList({ unread_only: false }, who)), said(await humanInboxGet({ notification_id: notice!.id }, who)),
    ...await Promise.all(items.map(async ({ id }) => said(await humanAttentionGet({ attention_id: String(id) }, who)))),
  ].map((text) => /Secret vendor|7 days before Renews on/.test(text));
  assert.deepEqual(await everything(key(['read:modules'])), Array(8).fill(true));
  assert.deepEqual(await everything(key([])), Array(8).fill(false));
  assert.deepEqual(JSON.parse(said(await humanAttentionList({ state: 'all' }, key([])))).counts, {});
  assert.equal((await humanApprovalReject({ action_id: waiting!.id }, key(['read:modules']))).isError, true, 'without write:modules');
  assert.equal((await humanInboxMarkRead({ notification_id: notice!.id }, key([]))).isError, true);
  assert.equal(JSON.parse(said(await humanInboxMarkAllRead({}, key([])))).marked_read, 0);
  assert.match(said(await humanInboxMarkRead({ notification_id: notice!.id }, key(['read:modules']))), /Secret vendor/);
  // Somebody of another workspace, a guest and an AI employee see neither.
  assert.deepEqual(await everything({ ...key(['read:modules'], fx.people.outsider), org_id: fx.otherOrgId }), Array(8).fill(false));
  await q(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.owner]);
  assert.deepEqual(await everything(key(['read:modules'], fx.people.owner, 'guest')), Array(8).fill(false));
  await q(`UPDATE org_members SET role = 'owner', is_active = false WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.owner]);
  assert.deepEqual(await everything(key(['read:modules'])), Array(8).fill(false), 'somebody who left');
  await q(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.owner]);
  // A member who asked and is a guest now: their history has it no more, and it is closed as other changes of an app are.
  const mine = (await ask(fx.people.member2, { days_before: 4 }, fx.spaces.other)).actions[0]!.id;
  const history = async () => (await (await fx.request(fx.people.member2, 'GET', '/api/agent/actions?limit=50')).text()).includes(mine);
  assert.equal(await history(), true);
  assert.match(said(await humanApprovalGet({ action_id: mine }, key(['read:modules']))), /4 days before/, 'an owner reviews it without being in that room');
  await q(`UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member2]);
  assert.equal(await history(), false);
  await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [fx.spaces.other, fx.people.member2]);
  try {
    assert.deepEqual(await cancelLostRoomActions({ orgId: fx.orgId }), [mine]);
    const asked = await questions(() => cancelLostRoomActions({ orgId: fx.orgId }));
    assert.equal(asked.some((text) => /action_receipts/.test(text) && /^insert/i.test(text)), false);
    assert.equal(asked.some((text) => /^select .* from "agent_actions" where .*"agent_actions"."id" in/i.test(text)), false, 'the closed one is not taken up again and again');
  } finally { await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.other, fx.people.member2]); }
});

test('an app that is switched off, or that agents may no longer change, closes its waiting proposals', opts, async () => {
  for (const change of [{ enabled: false }, { agent_access: 'read' as const }]) {
    await wake();
    const { params, ctx, rows } = await proposals();
    await appReminderPropose(params, ctx);
    await raiseApprovalAttention(fx.orgId, (await rows())[0]!.id);
    await updateModuleInstallation(actor(), 'vendors', change);
    const [closed] = await rows();
    assert.equal(closed!.approval_status, 'expired');
    assert.match(String(closed!.error), /turned off before this action was reviewed/);
    assert.equal((await q(`SELECT 1 FROM attention_items WHERE org_id = $1 AND source_id = $2 AND state <> 'resolved'`, [fx.orgId, closed!.id])).length, 0);
    assert.equal((await q('SELECT 1 FROM action_receipts WHERE action_id = $1', [closed!.id])).length, 1);
  }
});

test('approving saves the reminder and the result together, and only what the card said', opts, async () => {
  const { params, ctx, rows, saved, approve } = await proposals();
  const propose = async (changes: Record<string, unknown> = {}) => { const result = await appReminderPropose({ ...params, ...changes }, ctx); assert.notEqual(result.isError, true, said(result)); return (await rows()).at(-1)!.id as string; };
  // The result cannot be written: no reminder either.
  const first = await propose();
  await q(`CREATE FUNCTION app_reminder_result_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.after_state ? 'reminder_id' THEN RAISE EXCEPTION 'crash'; END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER app_reminder_result_break BEFORE UPDATE ON agent_actions FOR EACH ROW EXECUTE FUNCTION app_reminder_result_break()`);
  try { await approve(fx.people.admin, first); } finally { await q('DROP TRIGGER app_reminder_result_break ON agent_actions'); await q('DROP FUNCTION app_reminder_result_break()'); }
  assert.equal((await saved()).length, 0);
  assert.equal((await rows())[0]!.approval_status, 'pending');
  assert.equal((await approve(fx.people.admin, first)).status, 200);
  assert.equal((await rows())[0]!.approval_status, 'approved');
  assert.deepEqual((await rows())[0]!.result, { reminder_id: (await saved())[0]!.id });
  // A plan reads its approved step again: that is no second reminder.
  assert.equal((await preflightPlanActionInput('app_reminder_propose', params, fx.orgId, fx.people.owner, undefined, { replay: true })).summary, (await rows())[0]!.params.summary);
  await assert.rejects(preflightPlanActionInput('app_reminder_propose', params, fx.orgId, fx.people.owner), /already has this reminder/);
  // Equal to a saved one: refused when proposed, and when approved.
  assert.match(said(await appReminderPropose(params, ctx)), /already has this reminder/);
  const second = await propose({ days_before: 3 });
  await remind({ days_before: 3, recipient_field: null, recipient_user_id: fx.people.member });
  const equal = await (await approve(fx.people.owner, second)).json() as { status: string; error: string };
  assert.deepEqual([equal.status, (await saved()).length], ['failed', 2]);
  assert.match(equal.error, /already has this reminder/);
  // A name changed, another person got the same name, the app's words changed, the person left.
  const [{ name }] = await q('SELECT name FROM users WHERE id = $1', [fx.people.member]) as [{ name: string }];
  const breaks: Array<[() => Promise<unknown>, () => Promise<unknown>]> = [
    [() => q(`UPDATE users SET name = 'Somebody Else' WHERE id = $1`, [fx.people.member]), () => q('UPDATE users SET name = $2 WHERE id = $1', [fx.people.member, name])],
    [() => q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.member]), () => q('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.member])],
  ];
  for (const [index, [change, back]] of breaks.entries()) {
    const id = await propose({ days_before: 10 + index });
    await change();
    try {
      const answer = await (await approve(fx.people.owner, id)).json() as { status: string; error: string };
      assert.equal(answer.status, 'failed');
      assert.match(answer.error, /changed since this was proposed, so nothing was saved/);
    } finally { await back(); }
    assert.equal((await saved()).length, 2);
  }
  const relabelled = await propose({ days_before: 20 });
  const next = await upgradeModuleInstallationToManifest(actor(), 'vendors', manifest('1.0.1', (fields) => fields.map((field) => field.key === 'renews_on' ? { ...field, label: 'Ends on' } : field)), { source: 'sideloaded', expected_active_manifest_digest: app.manifest_digest });
  try {
    assert.equal((await (await approve(fx.people.owner, relabelled)).json() as { status: string }).status, 'failed');
    assert.equal((await saved()).length, 2);
  } finally { app = await upgradeModuleInstallationToManifest(actor(), 'vendors', manifest('1.0.2'), { source: 'sideloaded', expected_active_manifest_digest: next.manifest_digest }); }
});

test('a proposal of an agent is saved only while the agent is active and may change records; Defty is not asked', opts, async () => {
  const { params, employeeId, ctx, rows, saved, approve, ask } = await proposals();
  const card = async (days_before: number) => { await appReminderPropose({ ...params, days_before }, ctx); return (await rows()).at(-1)!.id as string; };
  const scopes = (now: string[]) => q('UPDATE mcp_tokens SET scopes = $2 WHERE agent_employee_id = $1', [employeeId, now]);
  const taken = await card(1);
  await scopes(['read:modules']);
  const answer = await (await approve(fx.people.owner, taken)).json() as { status: string; error: string };
  assert.equal(answer.status, 'failed');
  assert.match(answer.error, /may no longer change records in apps, so nothing was saved\. .*"Can change records in apps"/);
  assert.deepEqual((await rows())[0]!.result, { terminal_refusal: true }, 'it has ended, and does not wait again');
  assert.equal((await saved()).length, 0);
  await scopes(['read:modules', 'write:modules']);
  // Paused between the reviewer's press and the saving.
  const paused = await card(2);
  await q('UPDATE agent_employees SET is_active = false WHERE id = $1', [employeeId]);
  await q(`UPDATE agent_actions SET approval_status = 'approved' WHERE id = $1`, [paused]);
  const late = await saveApprovedAppReminder(paused, (await rows()).at(-1)!.params, fx.orgId, fx.people.owner);
  assert.deepEqual([late.success, (await saved()).length], [false, 0]);
  await q('UPDATE agent_employees SET is_active = true WHERE id = $1', [employeeId]);
  // Stopped as unhealthy between the two.
  const stopped = await card(5);
  await q(`UPDATE agent_employees SET unhealthy = true, unhealthy_reason = 'It repeated itself' WHERE id = $1`, [employeeId]);
  await q(`UPDATE agent_actions SET approval_status = 'approved' WHERE id = $1`, [stopped]);
  const refused = await saveApprovedAppReminder(stopped, (await rows()).at(-1)!.params, fx.orgId, fx.people.owner);
  assert.deepEqual([refused.success, (await saved()).length], [false, 0]);
  assert.match(refused.success ? '' : refused.error, /was stopped/);
  await q('UPDATE agent_employees SET unhealthy = false, unhealthy_reason = NULL WHERE id = $1', [employeeId]);
  assert.equal((await approve(fx.people.owner, await card(3))).status, 200);
  await ask(fx.people.owner, { days_before: 4 });
  assert.equal((await approve(fx.people.owner, (await rows()).at(-1)!.id)).status, 200);
  assert.equal((await saved()).length, 2);
});

test('people who share a name are shown with their email address, and asked for by it', opts, async () => {
  const { params, ctx, rows, ask } = await proposals();
  const twin = await fx.addPerson(), other = await fx.addPerson();
  await q(`UPDATE users SET name = 'Priya Shah' WHERE id = ANY($1::text[])`, [[twin, other]]);
  const [{ email }] = await q('SELECT email FROM users WHERE id = $1', [twin]) as [{ email: string }];
  try {
    const reply = await ask(fx.people.member2, { person: 'priya shah' }, fx.spaces.other);
    assert.equal(reply.actions.length, 0);
    assert.match(reply.message.content, /Several people are called priya shah\. Give the person’s email address\./);
    assert.doesNotMatch(reply.message.content, /manifest|Verify the exact targets|Not prepared/);
    await appReminderPropose({ ...params, person: email }, ctx);
    assert.match((await rows())[0]!.params.summary, new RegExp(`remind Priya Shah \\(${email.replaceAll('.', '\\.')}\\)\\.`));
    assert.equal((await rows())[0]!.params.person, twin);
  } finally { await q(`UPDATE users SET name = id WHERE id = ANY($1::text[])`, [[twin, other]]); }
});

test('an agent reads its waiting proposal without the sentence that holds an email address; the card keeps it', opts, async () => {
  const { params, employeeId, ctx, rows, approve } = await proposals();
  const [{ user_id: agentUser }] = await q('SELECT user_id FROM agent_employees WHERE id = $1', [employeeId]) as [{ user_id: string }];
  const twins = [await fx.addPerson(), await fx.addPerson()];
  await q(`UPDATE users SET name = 'Priya Shah' WHERE id = ANY($1::text[])`, [twins]);
  const key = `${randomUUID()}${randomUUID()}`;
  await q(`INSERT INTO api_keys (id, org_id, created_by, name, key_hash, key_prefix, permissions, agent_employee_id) VALUES ($1, $2, $3, 'Old key', $4, $5, '{read}', $6)`,
    [randomUUID(), fx.orgId, agentUser, await bcrypt.hash(key, 4), key.slice(0, 12), employeeId]);
  const old = (path: string, init: RequestInit = {}) => new Hono().route('/api/mcp', mcpServerRoutes).request(`/api/mcp${path}`, { ...init, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
  try {
    assert.notEqual((await appReminderPropose({ ...params, person: twins[0] }, ctx)).isError, true);
    const [card] = await rows();
    const stored = card!.params;
    assert.match(stored.summary, /remind Priya Shah \(.+@.+\)\./);
    const status = await old(`/actions/${card!.id}/status`);
    assert.equal(status.status, 200);
    assert.doesNotMatch(await status.text(), /@/);
    const activity = async (employee?: string) => JSON.stringify((await executeToolCall('get_agent_activity', {}, fx.orgId, employee ? agentUser : fx.people.owner, undefined, employee)).result);
    const reads: Array<[string, string]> = [
      ['get_agent_activity', await activity(employeeId)], ['get_agent_activity of Defty', await activity()],
      ['fetch_unread', said(await fetchUnread({}, ctx))],
    ];
    reads.push(['poll_pending_work', said(await pollPendingWork({}, ctx))]);
    for (const [way, text] of reads) {
      assert.ok(text.includes(card!.id), `${way}: the proposal is there`);
      for (const word of ['Vendors app', twins[0]!, 'renews_on']) assert.ok(text.includes(word), `${way}: ${word}`);
      assert.doesNotMatch(text, /@|"summary"/, way);
    }
    // People who review it, and what is stored, keep the sentence, so it can still be approved.
    const inbox = await fx.request(fx.people.owner, 'GET', '/api/inbox?kind=pending_approval&limit=100');
    assert.equal(inbox.status, 200);
    const { items } = await inbox.json() as { items: Array<{ approval?: { action_id: string; params: Record<string, unknown> } }> };
    assert.equal(items.find(({ approval }) => approval?.action_id === card!.id)?.approval?.params.summary, stored.summary);
    assert.deepEqual((await rows())[0]!.params, stored);
    assert.equal((await approve(fx.people.owner, card!.id)).status, 200);
  } finally {
    await q('DELETE FROM api_keys WHERE org_id = $1', [fx.orgId]);
    await q('UPDATE users SET name = id WHERE id = ANY($1::text[])', [twins]);
  }
});

test('an agent that may not change records puts up no card, by its tool, a step of a plan or a chat, and is told why', opts, async () => {
  const { params, employeeId, ctx, rows } = await proposals();
  const [{ user_id: agentUser }] = await q('SELECT user_id FROM agent_employees WHERE id = $1', [employeeId]) as [{ user_id: string }];
  const step = () => executeActionDirect('app_reminder_propose', params, fx.orgId, fx.people.owner, null, 'full', { source: 'plan', agentEmployeeId: employeeId });
  const chat = () => persistAgentReplyWithActions({ orgId: fx.orgId, spaceId: fx.spaces.other, userId: fx.people.owner, agentUserId: agentUser, content: 'I prepared it.', metadata: {},
    pendingActions: [{ action: 'app_reminder_propose', params, approval_tier: 'full', source: 'agent_chat', agent_employee_id: employeeId }] });
  await q(`UPDATE mcp_tokens SET scopes = '{read:modules}' WHERE agent_employee_id = $1`, [employeeId]);
  await assert.rejects(step(), { message: NO_RECORD_CHANGES });
  const reply = await chat();
  assert.equal(reply.actions.length, 0);
  assert.ok(reply.message.content.includes(NO_RECORD_CHANGES), reply.message.content);
  for (const key of [ctx, { ...ctx, token_id: 't', scopes: ['read:modules'] }]) assert.equal(said(await appReminderPropose(params, key)), NO_RECORD_CHANGES);
  assert.equal((await rows()).length, 0);
  // Read again after its card was decided, a step puts up nothing and is not asked.
  await preflightPlanActionInput('app_reminder_propose', params, fx.orgId, fx.people.owner, employeeId, { replay: true });
  await q(`UPDATE mcp_tokens SET scopes = '{read:modules,write:modules}' WHERE agent_employee_id = $1`, [employeeId]);
  assert.equal((await step()).requiresApproval, true);
  assert.equal((await rows()).length, 1);
});

test('a proposal keeps what names its request, and asking twice makes one card', opts, async () => {
  const { rows, ask } = await proposals();
  const request = { idempotency_key: 'defty_1', proposal_node_id: 'n1', proposal_depends_on: [] };
  assert.equal((await ask(fx.people.owner, request)).actions.length, 1);
  const [{ params }] = await rows() as [{ params: Record<string, unknown> }];
  assert.deepEqual([params.idempotency_key, params.proposal_node_id, params.proposal_depends_on], ['defty_1', 'n1', []]);
  for (const again of [request, { ...request, idempotency_key: 'defty_2' }, {}]) {
    const reply = await ask(fx.people.owner, again);
    assert.deepEqual([reply.actions.length, reply.duplicates.length], [0, 1]);
    assert.match(reply.message.content, /already drafted this request/);
  }
  assert.equal((await rows()).length, 1);
});

test('no direct call writes an approved row, also without an agent', opts, async () => {
  const { params, rows, saved, approve } = await proposals();
  const direct = await executeActionDirect('app_reminder_propose', params, fx.orgId, fx.people.owner, null, 'auto');
  assert.deepEqual([direct.success, direct.requiresApproval, direct.approvalTier], [false, true, 'full']);
  assert.deepEqual((await rows()).map((row) => [row.approval_status, row.approval_tier]), [['pending', 'full']]);
  assert.equal((await saved()).length, 0);
  // Given in the caller's own words, it is stored as every proposal is, so it can be approved.
  assert.match(String((await rows())[0]!.params.summary), /^Vendors: 7 days before Renews on, remind /);
  assert.equal((await approve(fx.people.owner, direct.actionId)).status, 200);
  assert.equal((await saved()).length, 1);
});

/** A plan of an owner, approved, with a reminder as its last step or with a step after it. */
async function plan(params: Record<string, unknown>, last: boolean, agentEmployeeId?: string) {
  const { plan_id } = await createPlanRow({ org_id: fx.orgId, user_id: fx.people.owner, agent_employee_id: agentEmployeeId, title: 'Reminders', fail_fast: true, steps: [
    { id: 'remind', description: 'Set the reminder', tool: 'app_reminder_propose', params },
    ...(last ? [] : [{ id: 'look', description: 'List the projects', tool: 'list_projects', params: {}, depends_on: ['remind'] }])] });
  await q(`UPDATE agent_plans SET status = 'approved',
    steps = (SELECT jsonb_agg(step || jsonb_build_object('approved_by_user_id', $2::text)) FROM jsonb_array_elements(steps) step) WHERE id = $1`, [plan_id, fx.people.owner]);
  return { run: () => executePlan(plan_id, fx.orgId, fx.people.owner), state: async () => (await q('SELECT status, error FROM agent_plans WHERE id = $1', [plan_id]))[0]!,
    resume: () => q(`UPDATE agent_plans SET status = 'approved' WHERE id = $1 AND status = 'paused'`, [plan_id]) };
}

test('every way to propose a reminder leads to a card that can be approved: Defty, an agent’s tool, a step of a plan', opts, async () => {
  const { params, ctx, rows, saved, approve, ask } = await proposals();
  const plans = [await plan({ ...params, days_before: 3 }, true), await plan({ ...params, days_before: 4 }, false)];
  const ways: Array<[string, () => Promise<unknown>]> = [
    ['Defty', () => ask(fx.people.owner, { days_before: 1 })],
    ['an agent’s tool', () => appReminderPropose({ ...params, days_before: 2 }, ctx)],
    ['the last step of a plan', plans[0]!.run],
    ['a step of a plan that others wait for', plans[1]!.run],
  ];
  for (const [index, [way, propose]] of ways.entries()) {
    await propose();
    const card = (await rows()).find(({ params: stored }) => stored.days_before === index + 1);
    assert.equal(card?.approval_status, 'pending', way);
    assert.match(String(card!.params.summary), new RegExp(`^Vendors: ${index + 1} days? before Renews on, remind `), way);
    assert.equal(card!.params.module_name, 'Vendors app', way);
    const answer = await approve(fx.people.owner, card!.id);
    assert.equal(answer.status, 200, `${way}: ${await answer.clone().text()}`);
    assert.deepEqual((await saved()).map(({ days_before }) => days_before).sort(), Array.from({ length: index + 1 }, (_, n) => n + 1), way);
  }
  for (const one of plans) {
    await one.resume();
    await one.run();
    assert.deepEqual(await one.state(), { status: 'completed', error: null });
  }
  assert.equal((await saved()).length, ways.length, 'a plan that goes on sets no second one');
});

test('two apps with the same words are two proposals in one reply; the same one twice is one', opts, async () => {
  const twin = await installModuleFromManifest(actor(), { ...manifest('1.0.0', (f) => f, 'twin') as object, name: 'Twin app' }, { source: 'sideloaded' });
  const { params, rows, askAll } = await proposals();
  await q(`UPDATE module_installations SET agent_access = 'write' WHERE id = $1`, [twin.id]);
  const reply = await askAll([params, { ...params, module_id: twin.module_id }, { ...params, idempotency_key: 'again' }]);
  assert.equal(reply.actions.length, 2);
  assert.deepEqual((await rows()).map((row) => row.params.module_name).sort(), ['Twin app', 'Vendors app']);
  assert.equal(new Set((await rows()).map((row) => row.params.summary)).size, 1);
});

test('a reply with a reminder that waits already still says why another one was refused', opts, async () => {
  const { params, ask, askAll } = await proposals();
  await ask(fx.people.owner, {}, fx.spaces.other);
  const reply = await askAll([params, { ...params, person: 'Nobody Here' }], fx.spaces.other);
  assert.deepEqual([reply.actions.length, reply.duplicates.length], [0, 1]);
  assert.match(reply.message.content, /already drafted this request/);
  assert.match(reply.message.content, /Nobody Here is not somebody in this workspace who can be reminded\./);
});

test('why a reminder was refused is said in a room without guests; where a guest reads, one sentence that tells nothing', opts, async () => {
  const { params, rows, askAll } = await proposals();
  await remind({ recipient_field: null, recipient_user_id: fx.people.member });
  const twins = [await fx.addPerson(), await fx.addPerson()];
  await q(`UPDATE users SET name = 'Priya Shah' WHERE id = ANY($1::text[])`, [twins]);
  const refused = [params, { ...params, person: 'Priya Shah' }];
  try {
    const members = await askAll(refused, fx.spaces.other);
    assert.match(members.message.content, /This app already has this reminder\./);
    assert.match(members.message.content, /Several people are called Priya Shah\./);
    const withGuest = await askAll(refused, fx.spaces.team);
    assert.equal(withGuest.message.content, 'I could not prepare any approval proposals.\n\nThe reminder could not be prepared.');
    const stored = await q('SELECT content, metadata FROM messages WHERE id = $1', [withGuest.message.id]);
    assert.equal(stored[0]!.content, withGuest.message.content);
    assert.deepEqual(stored[0]!.metadata.proposal_preparation_warnings, ['The reminder could not be prepared.']);
    assert.doesNotMatch(JSON.stringify([withGuest.message, stored]), /already has|Several people|Priya|Vendors/);
    assert.equal((await rows()).length, 0);
    const beside = await askAll([{ ...params, days_before: 3 }, params], fx.spaces.team);
    assert.equal(beside.message.content, 'I prepared 1 proposal for review.\n\nThe reminder could not be prepared.');
    const again = await askAll([{ ...params, days_before: 3 }, params], fx.spaces.team);
    assert.equal(again.message.content, 'I already drafted this request. Use the existing approval card to review it.\n\nThe reminder could not be prepared.');
  } finally { await q(`UPDATE users SET name = id WHERE id = ANY($1::text[])`, [twins]); }
});

test('an app that is switched off between the check and the saving of a proposal leaves no card', opts, async () => {
  const { params, ctx, rows, ask } = await proposals();
  /** Switches the app off after its right was looked at: when the first person is looked up. */
  const offMeanwhile = async <T>(run: () => Promise<T>): Promise<T> => {
    const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }, real = proto.query;
    let done = false;
    proto.query = function waits(this: unknown, ...args: unknown[]) {
      const first = args[0] as string | { text?: string };
      if (done || !/lower\("users"\."name"\)/.test(typeof first === 'string' ? first : first?.text ?? '')) return real.apply(this, args);
      done = true;
      return updateModuleInstallation(actor(), 'vendors', { enabled: false }).then(() => real.apply(this, args));
    };
    try { return await run(); } finally { proto.query = real; assert.equal(done, true); }
  };
  const ways: Array<[string, () => Promise<void>]> = [
    ['Defty', async () => {
      const reply = await ask(fx.people.owner, {}, fx.spaces.other);
      assert.equal(reply.actions.length, 0);
      assert.match(reply.message.content, /^I could not prepare any approval proposals\.\n\n.*app/i);
      assert.doesNotMatch(reply.message.content, /manifest/);
    }],
    ['Defty where a guest reads', async () => {
      assert.equal((await ask(fx.people.owner, {}, fx.spaces.team)).message.content, 'I could not prepare any approval proposals.\n\nThe reminder could not be prepared.');
    }],
    ['an agent’s tool', async () => { assert.equal((await appReminderPropose(params, ctx)).isError, true); }],
    ['a step of a plan', async () => { await assert.rejects(executeActionDirect('app_reminder_propose', params, fx.orgId, fx.people.owner, null, 'full', { source: 'plan' })); }],
  ];
  for (const [way, propose] of ways) {
    await wake();
    await offMeanwhile(propose);
    assert.equal((await rows()).length, 0, way);
  }
});

test('an agent that may read the app sees its saved reminders, without the records', opts, async () => {
  const { employeeId } = await proposals();
  await record('Secret vendor', { renews_on: new Date().toISOString().slice(0, 10) });
  await remind({ skip_field: 'status', skip_value: 'ended' });
  const agent = employeeModuleActor({ orgId: fx.orgId, employeeId, trustLevel: 'conservative', source: 'mcp' });
  const read = async (who: Parameters<typeof executeModuleReadOperation>[0]) => (await executeModuleReadOperation(who, 'module_schema_get', { module_id: app.module_id })).result as { date_reminders?: Array<Record<string, unknown>> };
  const { date_reminders } = await read(agent);
  assert.equal(date_reminders!.length, 1);
  const { summary, ...words } = date_reminders![0]!;
  assert.match(String(summary), /^Vendors: 7 days before Renews on, remind whoever is in Owner\. .* Not when Status is Ended\.$/);
  assert.deepEqual(words, { collection_key: 'vendors', date_field: 'renews_on', days_before: 7, person_field: 'owner', person: null, stand_in: fx.people.admin, skip_field: 'status', skip_value: 'ended', is_on: true, stopped: false });
  assert.doesNotMatch(JSON.stringify(date_reminders), /Secret/);
  assert.equal((await read(humanModuleActor({ orgId: fx.orgId, userId: fx.people.member, role: 'member', source: 'mcp', scopes: ['read:modules'] }))).date_reminders, undefined);
  await q(`UPDATE module_installations SET agent_access = 'none' WHERE id = $1`, [app.id]);
  await assert.rejects(read(agent));
});

test('set reminders are told without email addresses, and only to a caller that may propose one', opts, async () => {
  const { employeeId, params, ctx, rows, saved, approve } = await proposals();
  const twins = [await fx.addPerson(), await fx.addPerson()];
  await q(`UPDATE users SET name = 'Priya Shah' WHERE id = ANY($1::text[])`, [twins]);
  const agent = employeeModuleActor({ orgId: fx.orgId, employeeId, trustLevel: 'conservative', source: 'mcp' });
  const defty = deftyModuleActor({ orgId: fx.orgId, userId: fx.people.member, role: 'member' });
  const told = async (who: Parameters<typeof executeModuleReadOperation>[0]) => ((await executeModuleReadOperation(who, 'module_schema_get', { module_id: app.module_id })).result as { date_reminders?: Array<{ summary: string }> }).date_reminders;
  try {
    // The card keeps the address, and its sentence is still the one that is made at approval.
    await appReminderPropose({ ...params, person: twins[0] }, ctx);
    const [card] = await rows();
    assert.match(card!.params.summary, /remind Priya Shah \(.+@.+\)\./);
    assert.equal((await approve(fx.people.owner, card!.id)).status, 200);
    assert.equal((await saved()).length, 1);
    for (const who of [agent, defty]) {
      const [reminder] = (await told(who))!;
      assert.match(reminder!.summary, /remind Priya Shah\./);
      assert.doesNotMatch(JSON.stringify(reminder), /@/);
    }
    await q(`UPDATE module_installations SET agent_access = 'read' WHERE id = $1`, [app.id]);
    for (const who of [agent, defty]) assert.equal(await told(who), undefined, 'an app that agents only read');
    await q(`UPDATE module_installations SET agent_access = 'write' WHERE id = $1`, [app.id]);
    await q(`UPDATE mcp_tokens SET scopes = '{read:modules}' WHERE agent_employee_id = $1`, [employeeId]);
    assert.equal(await told(agent), undefined, 'an agent that may not change records');
    assert.equal((await told(defty))!.length, 1, 'Defty has no key and is not asked');
  } finally { await q('UPDATE users SET name = id WHERE id = ANY($1::text[])', [twins]); }
});

test('the confirmation in the room names nothing of the app', () => {
  assert.equal(summarizeConfirmedAction({ action: 'app_reminder_propose', params: { summary: 'Vendors: 7 days before Renews on, remind Priya.', module_name: 'Vendors app' }, result: { reminder_id: 'r' } } as never, { timezone: 'UTC' } as never), 'Set the reminder.');
  assert.deepEqual(getActionCompilerToolsForPrompt('Set a reminder 7 days before Renews on').map(({ name }) => name).sort(), ['app_reminder_propose', 'create_reminder']);
});

test('the database keeps whoever saved a reminder, and whoever was told, in its workspace', opts, async () => {
  await record('Acme', { renews_on: march(12), owner: fx.people.member });
  await remind();
  await sendDueAppReminders(nine(10));
  await assert.rejects(q('UPDATE app_date_reminders SET created_by = $2 WHERE org_id = $1', [fx.orgId, fx.people.outsider]), /outside workspace/);
  await assert.rejects(q('UPDATE app_date_reminder_marks SET user_id = $2 WHERE org_id = $1', [fx.orgId, fx.people.outsider]), /outside its workspace/);
  await assert.rejects(q(`INSERT INTO app_date_reminder_marks SELECT org_id, installation_id, reminder_id, record_id, record_date + 1, $2, told_on FROM app_date_reminder_marks WHERE org_id = $1`, [fx.orgId, fx.people.outsider]), /outside its workspace/);
  await q('UPDATE app_date_reminders SET created_by = NULL WHERE org_id = $1', [fx.orgId]);
});

test('two different reminders with one idempotency key in one answer both get a card', opts, async () => {
  const { params, rows, askAll } = await proposals();
  const one = { ...params, idempotency_key: 'defty_same' }, two = { ...one, days_before: 3 };
  assert.equal((await askAll([one, two, one])).actions.length, 2);
  assert.deepEqual((await rows()).map((row) => row.params.days_before).sort(), [3, 7]);
  const again = await askAll([two, { ...one, days_before: 5 }]);
  assert.deepEqual([again.actions.length, again.duplicates.length], [1, 1], 'the key of a waiting card does not hide another reminder');
});

/** Makes the agent of a test one that works for its owner alone, as Claude Code and Codex do. */
const worksOnlyFor = (employeeId: string, ownerId: string, runtime: string) =>
  q('UPDATE agent_employees SET runtime_kind = $2, created_by = $3 WHERE id = $1', [employeeId, runtime, ownerId]);

test('the owner of a Claude Code or Codex agent approves its reminder; another admin does not decide it', opts, async () => {
  for (const runtime of ['claude_code', 'codex']) {
    for (const [owner, another] of [[fx.people.owner, fx.people.admin], [fx.people.admin, fx.people.owner]] as const) {
      const { params, employeeId, ctx, rows, saved, approve } = await proposals();
      await q('DELETE FROM app_date_reminders WHERE org_id = $1', [fx.orgId]);
      await worksOnlyFor(employeeId, owner, runtime);
      const answer = await appReminderPropose(params, ctx);
      assert.notEqual(answer.isError, true, said(answer));
      const [card] = await rows();
      assert.equal((await approve(another, card!.id)).status, 404, `${runtime}: another admin`);
      assert.equal((await fx.request(another, 'POST', `/api/agent/actions/${card!.id}/reject`, {})).status, 404, `${runtime}: another admin`);
      assert.deepEqual([(await rows())[0]!.approval_status, (await saved()).length], ['pending', 0]);
      const approved = await approve(owner, card!.id);
      assert.equal(approved.status, 200, `${runtime}: ${await approved.clone().text()}`);
      assert.equal((await rows())[0]!.approval_status, 'approved');
      assert.deepEqual((await saved()).map(({ days_before }) => days_before), [7]);
    }
  }
});

test('a step of a plan that a Claude Code agent carries out is a card its owner approves', opts, async () => {
  const { params, employeeId, rows, saved, approve } = await proposals();
  await worksOnlyFor(employeeId, fx.people.owner, 'claude_code');
  const { run } = await plan(params, true, employeeId);
  await run();
  const [card] = await rows();
  assert.deepEqual([card?.approval_status, card?.source], ['pending', 'plan']);
  assert.equal((await approve(fx.people.admin, card!.id)).status, 404);
  const approved = await approve(fx.people.owner, card!.id);
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal((await saved()).length, 1);
});

test('an agent whose owner alone decides, and could not approve a reminder, puts up no card and says who has to ask', opts, async () => {
  const { params, employeeId, ctx, rows } = await proposals();
  const step = () => executeActionDirect('app_reminder_propose', params, fx.orgId, fx.people.member, null, 'full', { source: 'plan', agentEmployeeId: employeeId });
  await worksOnlyFor(employeeId, fx.people.member, 'codex');
  const refused = await appReminderPropose(params, ctx);
  assert.equal(refused.isError, true, said(refused));
  assert.equal(said(refused), OWNER_CANNOT_APPROVE);
  await assert.rejects(step(), { message: OWNER_CANNOT_APPROVE });
  // Its owner left: nobody decides for it any more.
  await worksOnlyFor(employeeId, fx.people.admin, 'claude_code');
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.admin]);
  assert.equal(said(await appReminderPropose({ ...params, stand_in: fx.people.owner }, ctx)), OWNER_CANNOT_APPROVE);
  assert.equal((await rows()).length, 0);
  // Any owner or admin decides for another agent, whoever made it.
  await q('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [fx.orgId, fx.people.admin]);
  await worksOnlyFor(employeeId, fx.people.member, 'custom_mcp');
  assert.notEqual((await appReminderPropose(params, ctx)).isError, true);
  assert.equal((await rows()).length, 1);
});
