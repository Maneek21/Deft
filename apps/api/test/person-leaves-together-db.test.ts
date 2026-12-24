/**
 * What a person made is settled together when they are removed or become a guest: the links to files they shared outside
 * (kept on removal, off for a guest), their agent schedules and, on removal, the email about missed messages. And what an import and a template make is
 * found by search, while the secret of a link, a webhook or an email never is; none of it changes the storage in use.
 *
 * Run: pnpm --filter @deft/api test test/person-leaves-together-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { userMail } from '@deft/db/account-mail';
import { agentSchedules } from '@deft/db/agent-schedules';
import { driveFileLinks } from '@deft/db/drive-file-links';
import { agentWebhooks, messages, orgMembers, taskTemplates } from '@deft/db/schema';
import { createSchedule } from '../src/lib/agent-schedules.js';
import { closeDb, db } from '../src/lib/db.js';
import { createFileLink, openFileLink } from '../src/lib/drive-file-links.js';
import { forgetMailPauseForTest, hostedMailDeps } from '../src/lib/hosted-mail.js';
import { sendMissedMail } from '../src/lib/missed-mail.js';
import { _resetStorageSumsForTest, storageSums } from '../src/lib/storage-use.js';
import { agentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { memberRoutes } from '../src/routes/members.js';
import { searchRoutes } from '../src/routes/search.js';
import { taskImportRoutes } from '../src/routes/task-imports.js';
import { taskTemplateRoutes } from '../src/routes/task-templates.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { inviteMailService } from './fixtures/invite-mail-service.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { HOSTED_ENV } from './fixtures/telemetry.js';

const options = { skip: !safeTestDatabaseUrl() };
const savedMail = { ...hostedMailDeps };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;
let service: ReturnType<typeof inviteMailService>;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Leaving together');
  owner = await ws.person('Olive', 'owner');
});
beforeEach(async () => {
  if (options.skip) return;
  service = inviteMailService();
  forgetMailPauseForTest();
  Object.assign(hostedMailDeps, savedMail, { env: HOSTED_ENV, fetch: service.fetch, triesMs: [60, 40] });
  await db.delete(userMail);
});
after(async () => {
  Object.assign(hostedMailDeps, savedMail);
  if (ws) {
    for (const table of ['drive_file_links', 'drive_file_versions', 'drive_files', 'task_imports', 'native_create_requests', 'task_labels', 'agent_webhooks', 'task_templates']) {
      if (table === 'task_labels') await ws.run(sql`DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ${ws.orgId})`);
      else await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
    }
    await ws.drop();
  }
  await closeDb();
});

async function request(actor: string, method: string, path: string, body?: object | FormData, headers: Record<string, string> = {}) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, sid: randomUUID(), org_id: ws.orgId, role: 'owner' });
    await next();
  });
  app.route('/members', memberRoutes).route('/search', searchRoutes).route('/task-imports', taskImportRoutes)
    .route('/projects', taskTemplateRoutes).route('/webhooks', agentWebhookRoutes);
  const sent = body instanceof FormData ? { body } : body ? { body: JSON.stringify(body) } : {};
  const res = await app.request(path, { method, headers: { ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...headers }, ...sent });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

/** An admin with a link to a file, a schedule of a shared agent they made, and a direct message unread for five hours. */
async function busyPerson(name: string) {
  const id = await ws.person(name, 'admin');
  const { driveId } = await ws.commentedDocument(owner, [owner, id]);
  const stored = randomUUID(), fileId = randomUUID();
  await ws.run(sql`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, detected_mime_type, attachment_kind, processing_status)
    VALUES (${stored}, ${ws.orgId}, ${id}, 'plan.pdf', 'application/pdf', 1000, ${stored}, 'application/pdf', 'pdf', 'ready')`);
  await db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO drive_files (id, org_id, drive_id, name, current_file_id, created_by) VALUES (${fileId}, ${ws.orgId}, ${driveId}, 'plan.pdf', ${stored}, ${id})`);
    await tx.execute(sql`INSERT INTO drive_file_versions (id, org_id, drive_file_id, version_number, file_id, created_by) VALUES (${randomUUID()}, ${ws.orgId}, ${fileId}, 1, ${stored}, ${id}) ON CONFLICT DO NOTHING`);
  });
  const made = await createFileLink({ id, org_id: ws.orgId }, fileId, { days: 7, version: 1 });
  const agent = await ws.agent('Helper', id, { preset: 'private' });
  const room = await ws.room('private', [id, owner, agent.userId]);
  const schedule = await createSchedule({ userId: id, orgId: ws.orgId }, agent.id, {
    space_id: room, prompt: 'List what is late', repeats: 'daily', weekdays: null, month_day: null, time_of_day: '09:00', timezone: 'Europe/Berlin',
  });
  await db.insert(userMail).values({ user_id: id, confirmed_email: `${id}@test.invalid`, confirmed_at: new Date(), last_used_at: new Date(Date.now() - 10 * 3_600_000) });
  const dm = await ws.room('dm', [owner, id]);
  await db.insert(messages).values({ org_id: ws.orgId, space_id: dm, user_id: owner, content: 'Are you there?', created_at: new Date(Date.now() - 5 * 3_600_000) });
  return { id, agent, token: made.path.split('#')[1]!, linkId: made.link.id, scheduleId: schedule.id };
}
type Busy = Awaited<ReturnType<typeof busyPerson>>;

const state = async (person: Busy) => {
  const [link] = await db.select().from(driveFileLinks).where(eq(driveFileLinks.id, person.linkId));
  const [schedule] = await db.select().from(agentSchedules).where(eq(agentSchedules.id, person.scheduleId));
  const [seat] = await db.select().from(orgMembers).where(eq(orgMembers.user_id, person.id));
  return { opens: await openFileLink(person.token) !== null, link: link!.turned_off_at === null ? 'on' : 'off', schedule: schedule!.status, reason: schedule!.stop_reason, role: seat!.role, active: seat!.is_active };
};
const BUSY = { opens: true, link: 'on', schedule: 'active', reason: null, role: 'admin', active: true };
const remove = (person: Busy) => request(owner, 'DELETE', `/members/${person.id}`, {});
const mailed = () => service.personMails.map((mail) => mail.person_id);

/** While `work` runs, every write `event` of `table` for which `when` holds fails in the database. */
async function failing(table: string, event: string, when: string, work: () => Promise<void>) {
  await ws.run(sql.raw(`CREATE FUNCTION leaving_test_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'made to fail'; END $$`));
  await ws.run(sql.raw(`CREATE TRIGGER leaving_test_fails BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION leaving_test_fails()`));
  try { await work(); } finally {
    await ws.run(sql.raw(`DROP TRIGGER leaving_test_fails ON ${table}`));
    await ws.run(sql.raw('DROP FUNCTION leaving_test_fails()'));
  }
}

test('removing someone keeps their links, stops their schedules and leaves out their waiting email', options, async () => {
  const gone = await busyPerson('Gil'), stays = await busyPerson('Sia');
  assert.deepEqual(await state(gone), BUSY);
  const removed = await remove(gone);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(await state(gone), { opens: true, link: 'on', schedule: 'stopped', reason: 'owner_left', role: 'admin', active: false });
  assert.deepEqual(await state(stays), BUSY);
  await sendMissedMail();
  assert.deepEqual(mailed(), [stays.id], 'only the person who is still here');
});

test('making someone a guest turns off their links and stops their schedules', options, async () => {
  const person = await busyPerson('Gus');
  const changed = await request(owner, 'PATCH', `/members/${person.id}`, { role: 'guest' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual(await state(person), { opens: false, link: 'off', schedule: 'stopped', reason: 'owner_left', role: 'guest', active: true });
});

test('it is one step: when a link cannot be kept or turned off, the person, the link and the schedule are as before', options, async () => {
  const person = await busyPerson('Ona');
  await failing('drive_file_links', 'UPDATE', `NEW.created_by = '${person.id}'`, async () => {
    assert.equal((await remove(person)).status, 500);
    assert.equal((await request(owner, 'PATCH', `/members/${person.id}`, { role: 'guest' })).status, 500);
  });
  assert.deepEqual(await state(person), BUSY);
});

test('a notice that cannot be written undoes nothing', options, async () => {
  const person = await busyPerson('Nia');
  await failing('notifications', 'INSERT', `NEW.metadata->>'subtype' = 'agent_schedule'`, async () => {
    const changed = await request(owner, 'PATCH', `/members/${person.id}`, { role: 'guest' });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  });
  assert.deepEqual(await state(person), { opens: false, link: 'off', schedule: 'stopped', reason: 'owner_left', role: 'guest', active: true });
});

test('search finds the tasks of an import and of a template, and no secret; storage counts no more', options, async () => {
  const person = await busyPerson('Ira');
  const used = async () => { _resetStorageSumsForTest(); return storageSums(ws.orgId); };
  const before = await used();
  const form = new FormData();
  const csv = 'Title,Status\nPolish the quokka banner,To do\n';
  form.set('file', new File([csv], 'tasks.csv', { type: 'text/csv' }));
  form.set('options', JSON.stringify({ new_project: { name: 'Quokka fair', prefix: 'QUOK' } }));
  const checked = await request(person.id, 'POST', '/task-imports/check', form);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  form.set('digest', checked.body.digest);
  const made = await request(person.id, 'POST', '/task-imports', form, { 'Idempotency-Key': randomUUID() });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  const { rows: [project] } = await ws.run(sql`SELECT id FROM projects WHERE org_id = ${ws.orgId} AND prefix = 'QUOK'`);
  const [template] = await db.insert(taskTemplates).values({ org_id: ws.orgId, name: 'Fair', created_by: person.id, source: 'org', slug: `fair-${randomUUID()}`, tasks: [{ title: 'Book the quokka tent', due_offset_days: 2 }] } as never).returning();
  const applied = await request(person.id, 'POST', `/projects/${project!.id as string}/apply-template`, { template_id: template!.id, start_date: '2027-01-30' });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  assert.deepEqual(await used(), before, 'neither an import, a template nor a link stores a file');

  const found = await request(person.id, 'GET', '/search?q=quokka');
  assert.deepEqual(found.body.tasks.map((task: any) => task.title).sort(), ['Book the quokka tent', 'Polish the quokka banner']);
  const byPrefix = await request(person.id, 'GET', '/search?q=QUOK');
  assert.deepEqual(byPrefix.body.tasks.map((task: any) => task.project_name), ['Quokka fair', 'Quokka fair'], 'its project, by the prefix');

  const hook = await request(owner, 'POST', '/webhooks', { agent_employee_id: (await ws.agent('Shared', owner)).id, name: 'Orders' });
  assert.equal(hook.status, 201, JSON.stringify(hook.body));
  const [storedHook] = await db.select().from(agentWebhooks).where(eq(agentWebhooks.org_id, ws.orgId));
  const [storedLink] = await db.select().from(driveFileLinks).where(eq(driveFileLinks.id, person.linkId));
  await sendMissedMail();
  const mailToken = service.personMails.find((mail) => mail.person_id === person.id)!.token;
  const secrets = [person.token, storedLink!.token_hash, storedLink!.token_encrypted!, mailToken, storedHook!.hmac_key_encrypted!,
    ...['hmac_key', 'secret'].map((name) => hook.body[name] ?? hook.body.webhook?.[name])].filter((value): value is string => typeof value === 'string');
  assert.ok(secrets.length >= 6, 'the secrets of all three are looked for');
  const groups = (body: Record<string, any>) => Object.entries(body).filter(([, value]) => Array.isArray(value) && value.length > 0);
  for (const actor of [owner, person.id]) {
    for (const secret of secrets) {
      // A minus in front would ask for everything without that word.
      const answer = await request(actor, 'GET', `/search?q=${encodeURIComponent(secret.slice(0, 40).replace(/^-+/, ''))}`);
      assert.equal(answer.status, 200);
      assert.deepEqual(groups(answer.body), [], 'nothing holds it');
    }
    const all = JSON.stringify((await request(actor, 'GET', '/search?q=plan')).body);
    for (const secret of secrets) assert.ok(!all.includes(secret));
  }
});
