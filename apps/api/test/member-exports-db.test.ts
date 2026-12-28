/**
 * "Download your data": each person makes and downloads a zip of what they
 * themself may see. The scope itself is the exporter's (workspace-export-db).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/member-exports-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, afterEach, before, beforeEach, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { MEMBER_EXPORT_CONNECTIONS } from '../src/lib/app-database-pool-budget.js';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import {
  _setMemberExportsForTest, kickMemberExports, memberExportsFolder, memberExportsSettled, NOT_IN_DOWNLOAD, PLAIN_WORDS, startMemberExports, stopMemberExports,
} from '../src/lib/member-exports.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { uploadsRoot } from '../src/lib/uploads-root.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { EXPORT_TABLES } from '../src/lib/workspace-export/export.js';
import { NOT_INCLUDED } from '../src/lib/workspace-export/format.js';
import { makeDownload } from '../src/lib/workspace-export/member-download.js';
import { Snapshot } from '../src/lib/workspace-export/snapshot.js';
import { _setVolumeStatsForTest, _setWorkspaceLimitsForTest, DEFAULT_WORKSPACE_LIMITS } from '../src/lib/workspace-limits.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), second = randomUUID(), guest = randomUUID(), removed = randomUUID();
const outsider = randomUUID(), agent = randomUUID();
const people = [owner, admin, member, second, guest, removed, outsider, agent];
const agentKey = `deft_agent_${randomUUID()}`;
const tokens = new Map<string, string>();
const hanging = fileURLToPath(new URL('./fixtures/member-export-hanging-child.mjs', import.meta.url));
const reporting = fileURLToPath(new URL('./fixtures/member-export-reporting-child.mjs', import.meta.url));
const MB = 1024 ** 2;

let client: pg.Client;
let app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> };

type Export = { id: string; status: string; failure: string | null; message: string | null; size_bytes: number | null; expires_at: string | null };
type Page = { enabled: boolean; export: Export | null; ask_again_at: string | null; not_included: string[] };

const call = async (method: string, path: string, as: string | null, body?: unknown) => app.request(path, {
  method, headers: { ...(as ? { Authorization: `Bearer ${tokens.get(as) ?? as}` } : {}), 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const page = async (as: string) => await (await call('GET', '/api/member-exports', as)).json() as Page;
const ask = async (as: string) => {
  const response = await call('POST', '/api/member-exports', as);
  return { status: response.status, body: await response.json() as Export & { code?: string; error?: string } };
};
/** Asks, waits until it is made, and answers it. */
const make = async (as: string) => {
  const asked = await ask(as);
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  await memberExportsSettled();
  return (await page(as)).export!;
};
const askPass = (as: string | null, id: string) => call('POST', `/api/member-exports/${id}/pass`, as);
/** The form the page sends: the pass, and no session. */
const usePass = (pass: string) => app.request('/api/member-exports/download', {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ pass }).toString(),
});
/** As the page does it: a pass with the session, then the form. The first refusal is the answer. */
const download = async (as: string | null, id: string): Promise<Response> => {
  const answer = await askPass(as, id);
  return answer.status === 200 ? usePass((await answer.json() as { pass: string }).pass) : answer;
};
const signIn = async (person: string, where = org) => {
  tokens.set(person, (await createWebSession({ id: person, email: `${person}@test.local`, org_id: where })).accessToken);
};
const unzip = async (response: Response) => {
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  return new Map(Object.entries(files).map(([name, bytes]) => [name.slice(name.indexOf('/') + 1), strFromU8(bytes)]));
};
const folder = () => readdir(memberExportsFolder()).catch(() => [] as string[]);
const actions = async (person?: string) => (await client.query(
  `SELECT action, actor_id, entity_id, metadata FROM audit_log WHERE org_id = $1 AND entity_type = 'member_export' ORDER BY created_at, id`, [org])).rows
  .filter((row) => !person || row.actor_id === person || row.metadata?.person_id === person);
const until = async (what: string, check: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`never: ${what}`);
};
const isWorking = async (id: string) => (await client.query(`SELECT 1 FROM member_exports WHERE id = $1 AND status = 'working'`, [id])).rowCount === 1;

async function message(space: string, author: string, content: string) {
  await client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), org, space, author, content]);
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  ({ app } = await import('../src/index.js') as any);
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Acorn', $1), ($2, 'Birch', $2)`, [org, otherOrg]);
  for (const [id, where, role] of [[owner, org, 'owner'], [admin, org, 'admin'], [member, org, 'member'], [second, org, 'member'], [guest, org, 'guest'],
    [removed, org, 'member'], [outsider, otherOrg, 'owner']] as const) {
    await client.query('INSERT INTO users (id, email, name, email_verified) VALUES ($1, $2, $3, true)', [id, `${id}@test.local`, `P-${id}`]);
    await client.query('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)', [randomUUID(), where, id, role]);
    tokens.set(id, (await createWebSession({ id, email: `${id}@test.local`, org_id: where })).accessToken);
  }
  await client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [removed]);
  await client.query(`INSERT INTO users (id, email, name, kind) VALUES ($1, $2, 'Robin', 'agent')`, [agent, `${agent}@test.local`]);
  await client.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), org, agent]);
  await client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by, mcp_token_hash) VALUES ($1, $2, $3, 'Robin', $1, 'custom', 'x', $4, $5)`,
    [randomUUID(), org, agent, owner, createHash('sha256').update(agentKey).digest('hex')]);
  const open = randomUUID(), closed = randomUUID();
  await client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'General', 'public', $4), ($2, $3, 'Two people', 'private', $5)`, [open, closed, org, owner, member]);
  for (const person of [member, second]) await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), closed, person]);
  await message(open, owner, 'hello-everyone');
  await message(closed, member, 'between-us-two');
  await startMemberExports();
});

beforeEach(async () => {
  if (skip) return;
  _setMemberExportsForTest();
  await client.query('DELETE FROM member_exports');
  await client.query('DELETE FROM member_export_settings WHERE org_id = $1', [org]);
  await client.query('DELETE FROM audit_log WHERE org_id = $1', [org]);
  await client.query('DELETE FROM notifications WHERE org_id = $1', [org]);
  await client.query(`UPDATE org_members SET is_active = true, role = 'member' WHERE org_id = $1 AND user_id = ANY($2)`, [org, [member, second]]);
  // Removing someone also takes them out of the private room.
  for (const person of [member, second]) {
    await client.query(`INSERT INTO space_members (id, space_id, user_id) SELECT $1, id, $3 FROM spaces room
      WHERE org_id = $2 AND name = 'Two people' AND NOT EXISTS (SELECT 1 FROM space_members there WHERE there.space_id = room.id AND there.user_id = $3)`, [randomUUID(), org, person]);
  }
  await kickMemberExports();
});

afterEach(() => {
  mock.restoreAll();
  _setPausedStartForTest(false);
  _setVolumeStatsForTest(null);
  _setWorkspaceLimitsForTest(undefined);
});

after(async () => {
  if (!skip && client) {
    await stopMemberExports();
    await client.query('DELETE FROM member_exports');
    for (const table of ['document_shares', 'documents', 'drive_members', 'drives', 'notes', 'tasks', 'projects', 'oauth_access_tokens', 'oauth_grants', 'api_keys', 'member_export_settings', 'attention_items', 'notifications', 'audit_log', 'agent_employees', 'messages', 'web_sessions', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [[org, otherOrg]]);
    }
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [org]);
    await client.query('DELETE FROM spaces WHERE org_id = $1', [org]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1)', [[org, otherOrg]]);
    await client.query('DELETE FROM users WHERE id = ANY($1)', [people]);
    await client.end();
  }
  await closeDb();
});

test('owners, admins and members each get what they themself see; the owner too', { skip, timeout: 120_000 }, async () => {
  for (const [who, person, seesPrivate] of [['owner', owner, false], ['admin', admin, false], ['member', member, true]] as const) {
    const made = await make(person);
    assert.equal(made.status, 'ready', `${who}: ${JSON.stringify(made)}`);
    const response = await download(person, made.id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="deft-data-[a-z0-9-]+-\d{4}-\d\d-\d\d\.zip"$/);
    assert.equal(Number(response.headers.get('content-length')), made.size_bytes);
    const files = await unzip(response);
    const messages = files.get('data/messages.jsonl')!;
    assert.ok(messages.includes('hello-everyone'), who);
    assert.equal(messages.includes('between-us-two'), seesPrivate, `${who}: a private room only for those in it`);
    const manifest = JSON.parse(files.get('manifest.json')!);
    assert.deepEqual(manifest.scope, { kind: 'member', user_id: person, role: who });
    assert.equal(manifest.attachments.files_copied, 0);
    assert.ok(files.get('SHA256SUMS')!.includes('manifest.json'));
    assert.ok(!files.get('README.txt')!.includes('--single-workspace-database'), 'no command-line wording in a person’s download');
  }
});

test('a guest, a removed person, an agent key, another workspace and nobody: no page, no request, no file', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  for (const [who, as, status] of [['guest', guest, 403], ['removed', removed, 403], ['agent key', agentKey, 401], ['nobody', null, 401]] as const) {
    for (const [what, response] of [
      ['page', await call('GET', '/api/member-exports', as)], ['ask', await call('POST', '/api/member-exports', as)],
      ['download', await download(as, made.id)], ['delete', await call('DELETE', `/api/member-exports/${made.id}`, as)],
      ['read the switch', await call('GET', '/api/member-exports/setting', as)], ['switch', await call('PUT', '/api/member-exports/setting', as, { enabled: false })],
    ] as const) {
      assert.equal(response.status, status, `${what} as ${who}`);
      const body = await response.json() as { error?: string; code?: string };
      assert.ok(body.error && body.code, `${what} as ${who} answers an error and a code`);
    }
  }
  // Nobody else reaches the file: not the owner, not an admin, not another member, not another workspace.
  for (const as of [owner, admin, second, outsider]) {
    assert.equal((await download(as, made.id)).status, 404);
    assert.equal((await call('DELETE', `/api/member-exports/${made.id}`, as)).status, 404);
    assert.equal((await page(as)).export, null);
  }
  assert.equal((await download(member, made.id)).status, 200);
  for (const address of [`/uploads/${made.id}.zip`, `/api/files/${made.id}.zip`, `/api/files/${made.id}`, `/api/uploads/.member-exports%2F${made.id}.zip`]) {
    assert.notEqual((await call('GET', address, null)).status, 200, address);
    assert.notEqual((await call('GET', address, member)).status, 200, address);
  }
});

test('one a person in 24 hours, also when it was deleted; a failed one can be tried again, three times in all', { skip, timeout: 60_000 }, async () => {
  const both = await Promise.all([ask(member), ask(member)]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [202, 409]);
  await memberExportsSettled();
  const again = await ask(member);
  assert.equal(again.status, 429);
  assert.equal(again.body.code, 'ASKED_TODAY');
  const made = (await page(member)).export!;
  assert.equal((await call('DELETE', `/api/member-exports/${made.id}`, member)).status, 200);
  assert.equal((await ask(member)).status, 429);
  const { ask_again_at } = await page(member);
  assert.ok(Date.parse(ask_again_at!) > Date.now() + 23 * 3_600_000);
  await client.query(`UPDATE member_exports SET created_at = created_at - interval '25 hours'`);
  assert.equal((await page(member)).ask_again_at, null);

  _setMemberExportsForTest({ childFile: '/no/such/file.mjs' });
  for (let i = 0; i < 3; i += 1) {
    const failed = await make(member);
    assert.deepEqual([failed.status, failed.failure], ['failed', 'error']);
    assert.ok(failed.message);
  }
  assert.equal((await ask(member)).status, 429, 'three tries in 24 hours');
  assert.deepEqual(await folder(), []);
});

test('one is made at a time for the whole server, in the order they were asked for', { skip, timeout: 60_000 }, async () => {
  _setMemberExportsForTest({ childFile: hanging });
  const first = await ask(member);
  await until('the first works', () => isWorking(first.body.id));
  const next = await ask(second);
  await ask(outsider);
  await kickMemberExports();
  const states = (await client.query('SELECT status FROM member_exports ORDER BY created_at')).rows.map((row) => row.status);
  assert.deepEqual(states, ['working', 'waiting', 'waiting']);
  assert.equal((await page(second)).export!.status, 'waiting');
  _setMemberExportsForTest();
  await client.query(`UPDATE member_exports SET status = 'failed', failure = 'error' WHERE id = $1`, [first.body.id]);
  await kickMemberExports();
  await memberExportsSettled();
  assert.equal((await page(second)).export!.id, next.body.id);
  assert.equal((await page(second)).export!.status, 'ready');
  assert.equal((await page(outsider)).export!.status, 'ready');
});

test('a restart in the middle ends as failed, with nothing left of the file', { skip, timeout: 60_000 }, async () => {
  _setMemberExportsForTest({ childFile: hanging });
  const { body } = await ask(member);
  await until('part of a file is there', async () => await isWorking(body.id) && (await folder()).length > 0);
  await stopMemberExports();
  // As after a crash: the row still says working and part of a file is there.
  await client.query(`UPDATE member_exports SET status = 'working', failure = NULL WHERE id = $1`, [body.id]);
  await mkdir(join(memberExportsFolder(), `${body.id}.tmp`), { recursive: true });
  await writeFile(join(memberExportsFolder(), `${body.id}.zip.partial`), 'half');
  _setMemberExportsForTest();
  await startMemberExports();
  await memberExportsSettled();
  const ended = (await page(member)).export!;
  assert.deepEqual([ended.status, ended.failure], ['failed', 'interrupted']);
  assert.deepEqual(await folder(), []);
  assert.equal((await download(member, body.id)).status, 404);
  assert.equal((await make(member)).status, 'ready', 'and it can be tried again at once');
});

test('the file is deleted when it is 48 hours old, and works no longer from that moment', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  const left = Date.parse(made.expires_at!) - Date.now();
  assert.ok(left > 47.9 * 3_600_000 && left <= 48 * 3_600_000);
  await client.query(`UPDATE member_exports SET expires_at = now() - interval '1 second'`);
  assert.equal((await download(member, made.id)).status, 404);
  await kickMemberExports();
  assert.deepEqual(await folder(), []);
  assert.equal((await page(member)).export!.status, 'deleted');
  assert.equal((await actions(member)).at(-1)!.metadata.reason, 'expired');
});

test('removed, made a guest, or switched off: the file goes at once, and one being made stops', { skip, timeout: 120_000 }, async () => {
  const ways: Array<[string, string, (id: string) => Promise<Response>, (id: string) => Promise<unknown>]> = [
    ['left', member, (id) => call('DELETE', `/api/members/${id}`, owner), (id) => client.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [org, id])],
    ['became_guest', second, (id) => call('PATCH', `/api/members/${id}`, owner, { role: 'guest' }), (id) => client.query(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, id])],
    ['switched_off', admin, () => call('PUT', '/api/member-exports/setting', owner, { enabled: false }), () => call('PUT', '/api/member-exports/setting', owner, { enabled: true })],
  ];
  for (const [reason, person, end, back] of ways) {
    const made = await make(person);
    assert.equal(made.status, 'ready');
    assert.equal((await folder()).length, 1);
    const response = await end(person);
    assert.equal(response.status, 200, `${reason}: ${await response.text()}`);
    assert.deepEqual(await folder(), [], `${reason}: no file`);
    const deleted = (await actions(person)).at(-1)!;
    assert.deepEqual([deleted.action, deleted.metadata.reason], ['member_export.deleted', reason]);
    await back(person);
    tokens.set(person, (await createWebSession({ id: person, email: `${person}@test.local`, org_id: org })).accessToken);
    assert.equal((await download(person, made.id)).status, 404, `${reason}: it does not come back`);

    await client.query('DELETE FROM member_exports');
    _setMemberExportsForTest({ childFile: hanging });
    const { body } = await ask(person);
    await until('it is being made', () => isWorking(body.id));
    assert.equal((await end(person)).status, 200);
    await memberExportsSettled();
    assert.deepEqual(await folder(), [], `${reason}: nothing of one being made`);
    assert.equal((await client.query('SELECT status FROM member_exports WHERE id = $1', [body.id])).rows[0].status, 'deleted');
    _setMemberExportsForTest();
    await back(person);
    tokens.set(person, (await createWebSession({ id: person, email: `${person}@test.local`, org_id: org })).accessToken);
  }
});

test('the switch is for owners and admins, on until one turns it off', { skip }, async () => {
  assert.equal((await call('GET', '/api/member-exports/setting', member)).status, 403);
  assert.equal((await call('PUT', '/api/member-exports/setting', member, { enabled: false })).status, 403);
  assert.deepEqual(await (await call('GET', '/api/member-exports/setting', admin)).json(), { enabled: true });
  assert.equal((await call('PUT', '/api/member-exports/setting', admin, { enabled: 'no' })).status, 400);
  assert.equal((await call('PUT', '/api/member-exports/setting', admin, { enabled: false })).status, 200);
  assert.equal((await page(member)).enabled, false);
  const refused = await ask(owner);
  assert.deepEqual([refused.status, refused.body.code], [403, 'DOWNLOADS_OFF']);
  assert.equal((await page(outsider)).enabled, true, 'another workspace keeps its own setting');
  await call('PUT', '/api/member-exports/setting', admin, { enabled: false });
  const switched = (await client.query(`SELECT action FROM audit_log WHERE org_id = $1 AND entity_type = 'org'`, [org])).rows;
  assert.deepEqual(switched, [{ action: 'org.member_exports_off' }], 'one entry for one change');
});

test('asked for, ready, downloaded and deleted are recorded, and an owner reads them; the notice says it is ready', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  await (await download(member, made.id)).arrayBuffer();
  assert.equal((await call('DELETE', `/api/member-exports/${made.id}`, member)).status, 200);
  assert.equal((await call('DELETE', `/api/member-exports/${made.id}`, member)).status, 404);
  assert.deepEqual((await actions()).map((row) => [row.action, row.entity_id]),
    ['requested', 'ready', 'downloaded', 'deleted'].map((what) => [`member_export.${what}`, made.id]));
  assert.deepEqual(await folder(), []);
  const seen = await (await call('GET', '/api/audit?entity_type=member_export', owner)).json() as Array<{ metadata: unknown; content_omitted?: boolean }>;
  assert.equal(seen.length, 4);
  assert.ok(seen.every((entry) => !entry.content_omitted));
  const notices = (await client.query('SELECT user_id, type, title, link FROM notifications WHERE org_id = $1', [org])).rows;
  assert.deepEqual(notices, [{ user_id: member, type: 'system', title: 'Your data is ready to download', link: '/settings/your-data' }]);
});

test('too large, and too little room on the disk, end with a clear message and no file', { skip, timeout: 60_000 }, async () => {
  _setMemberExportsForTest({ limits: { maxBytes: 2_000 } });
  const large = await make(member);
  assert.deepEqual([large.status, large.failure], ['failed', 'too_large']);
  assert.match(large.message!, /too large/i);
  assert.equal((await ask(member)).status, 429, 'the same content is as large an hour later');
  _setMemberExportsForTest({ limits: { keepFreeBytes: Number.MAX_SAFE_INTEGER, roomShare: 0 } });
  const full = await make(second);
  assert.deepEqual([full.status, full.failure], ['failed', 'no_space']);
  assert.match(full.message!, /room/i);
  _setMemberExportsForTest({ childFile: hanging, limits: { maxMs: 300 } });
  assert.equal((await make(admin)).failure, 'too_long');
  assert.deepEqual(await folder(), []);
});

test('a file that is gone from the disk says so and can be made again', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  const { unlink } = await import('node:fs/promises');
  await unlink(join(memberExportsFolder(), `${made.id}.zip`));
  assert.equal((await download(member, made.id)).status, 404);
  const now = await page(member);
  assert.deepEqual([now.export!.status, now.export!.failure, now.ask_again_at], ['failed', 'lost', null]);
});

test('the file is readable by the server alone', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  assert.equal((await stat(join(memberExportsFolder(), `${made.id}.zip`))).mode & 0o077, 0);
});

test('each plain sentence belongs to one entry of what the export leaves out, by the entry’s own text', () => {
  assert.deepEqual(Object.keys(PLAIN_WORDS).sort(), [...NOT_INCLUDED].sort());
  for (const item of NOT_INCLUDED) assert.equal(NOT_IN_DOWNLOAD.find((line) => line.of === item)?.text, PLAIN_WORDS[item]);
  assert.equal(new Set(NOT_IN_DOWNLOAD.map((line) => line.text)).size, NOT_INCLUDED.length + 2);
  assert.ok(NOT_IN_DOWNLOAD.some((line) => /encrypted/.test(line.text)));
  assert.ok(NOT_IN_DOWNLOAD.every((line) => !/command|--/.test(line.text)));
});

test('every table added since 0.3.0-preview.171 is read by the export or named in what it leaves out', { skip }, async () => {
  const LEFT_OUT: Record<string, RegExp> = {
    user_mail: /email it sent/, user_mail_links: /email it sent/, workspace_storage_warnings: /notices about storage/, agent_schedules: /schedules of agents/,
    task_imports: /imports of tasks/, drive_file_links: /Links for people outside/, drive_file_link_settings: /Links for people outside/,
    document_outside_links: /Links for people outside/, document_outside_link_images: /Links for people outside/,
    event_reminders: /, and reminders/, app_date_reminders: /, and reminders/, app_date_reminder_marks: /, and reminders/, space_sections: /sections of channels/, space_section_channels: /sections of channels/, task_sign_offs: /sign-offs of tasks/, project_updates: /updates on how a project/,
    task_time_entries: /Hours written down/, member_exports: /downloads of a person's data/, member_export_settings: /downloads of a person's data/,
    workflow_rule_settings: /task rules/, workflow_web_sends: /task rules/, workspace_web_search: /Integration settings.*every credential/, address_apps: /Integration settings/,
    workspace_connected_writing: /Integration settings/, connected_writing_questions: /questions connected apps asked/,
  };
  const folder = new URL('../../../packages/db/upgrades/', import.meta.url);
  const added = (await Promise.all((await readdir(folder)).filter((file) => /^0\.3\.0-preview\.17[2-9]/.test(file)).map((file) => readFile(new URL(file, folder), 'utf8'))))
    .flatMap((text) => [...text.matchAll(/^CREATE TABLE (?:public\.)?(\w+)/gmu)].map((found) => found[1]!));
  const { rows } = await client.query('SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2)', ['public', added]);
  assert.equal(rows.length, added.length);
  assert.deepEqual(added.filter((table) => !(EXPORT_TABLES as readonly string[]).includes(table)).sort(), Object.keys(LEFT_OUT).sort());
  for (const [table, words] of Object.entries(LEFT_OUT)) assert.equal(NOT_INCLUDED.filter((entry) => words.test(entry)).length, 1, table);
});

test('every table is read by the export or named in what it leaves out', { skip }, async () => {
  // Tables of the same kind by their first word; everything else by its name, so a new table has to be placed here.
  const LEFT_OUT: Array<[tables: RegExp, words: RegExp]> = [
    [/^(email|native_email)_/, /^Mail and mail attachments/],
    [/^(scheduled_messages|reminders|event_reminders|app_date_reminders|app_date_reminder_marks)$/, /^Scheduled messages/],
    [/^(task_time_entries|task_sign_offs|project_updates)$/, /^Hours written down/],
    [/^document_event_links$/, /meeting links/],
    [/^(drive_file_links|drive_file_link_settings|document_outside_links|document_outside_link_images)$/, /^Links for people outside/],
    [/^(notifications|native_mention_deliveries|attention_(deliveries|events|items)|web_push_subscriptions|action_receipts|native_create_requests|agent_(action_approvers|actions|certification_challenges|cooperative_log|heartbeat_turns|mcp_call_audit|memory|nudges|plans|session_turns)|agent_channel_\w+|automation_runs|workflow_runs|work_intents|space_memory|wiki_memory_syncs|standups|meeting_briefs|oneone_preps|burnout_alerts|duplicate_flags|message_(classifications|observations)|people_\w+|team_(dashboard|health)_snapshots|manager_settings)$/, /^Notifications, agent actions/],
    [/^(api_keys|connected_accounts|integrations|mcp_\w+|tools|oauth_\w+|ics_\w+|channel_hooks|triggers|agent_(schedules|webhooks|employee_templates|employee_skills)|workflow_(rules|rule_settings|web_sends)|workspace_web_search|workspace_connected_writing|address_apps|capability_provider_snapshots|invites|web_sessions|revoked_tokens|two_step_challenges|user_two_step|user_two_step_recovery_codes)$/, /^Integration settings/],
    [/^(message_bookmarks|saved_views|module_saved_views|favorites|doc_favorites|drive_file_favorites|space_sections|space_section_channels|user_appearance|document_user_settings|onboarding_state|(message|note|wiki_page)_versions)$/, /^Personal preferences/],
    [/^document_block_authors$/, /^The live-editing state/],
    [/^(audit_log|org_member_privilege_history|thread_reads|document_access_requests|task_imports|connected_writing_questions|user_mail|user_mail_links|workspace_storage_warnings|seat_statements|member_exports|member_export_settings|job_queue|attachment_derivatives|drives_move_runs|module_mutation_receipts|module_record_merges|resource_relation_receipts|native_reference_states|deft_\w+)$/, /^Records Deft keeps/],
    [/^(teams|team_members|team_resources|user_groups|user_group_members|tags|entity_tags|task_templates|task_activity|pinned_messages|document_suggestions|cross_references|(project_document|project_drive|task_document)_links|wiki_citations|skills|custom_emoji|app_(?!date_reminders$|date_reminder_marks$)\w+)$/, /^Teams and groups/],
  ];
  const { rows } = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
  const tables = rows.map((row) => row.table_name as string);
  assert.ok(tables.length > 250);
  const placed = (table: string) => Number((EXPORT_TABLES as readonly string[]).includes(table)) + LEFT_OUT.filter(([named]) => named.test(table)).length;
  assert.deepEqual(tables.filter((table) => placed(table) === 0), [], 'neither read by the export nor named in what it leaves out');
  assert.deepEqual(tables.filter((table) => placed(table) > 1), [], 'both, or named twice');
  for (const [, sentence] of LEFT_OUT) assert.equal(NOT_INCLUDED.filter((entry) => sentence.test(entry)).length, 1, String(sentence));
});

test('the file is made with the server’s own database address, also when the setting is missing or the example', { skip, timeout: 60_000 }, async () => {
  const before = process.env.DATABASE_URL;
  try {
    for (const setting of [undefined, 'postgres://postgres:CHANGE_ME@localhost:5432/deft']) {
      if (setting === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = setting;
      await client.query('DELETE FROM member_exports');
      assert.equal((await make(member)).status, 'ready', String(setting));
    }
  } finally { process.env.DATABASE_URL = before; }
});

test('the process gets a few named settings and none of the server’s keys; when it dies, one line says so without its words', { skip, timeout: 60_000 }, async () => {
  const secrets = { JWT_SECRET: 'jwt-of-the-server', ENCRYPTION_KEY: 'key-of-the-server', ANTHROPIC_API_KEY: 'ai-of-the-server', POSTGRES_PASSWORD: 'pw-of-the-server', SOME_NEW_SETTING: 'x' };
  const kept = Object.fromEntries(Object.keys(secrets).map((name) => [name, process.env[name]]));
  const lines: string[] = [];
  mock.method(console, 'error', (...said: unknown[]) => { lines.push(said.join(' ')); });
  const file = join(uploadsRoot(), 'member-export-settings.json');
  try {
    Object.assign(process.env, secrets);
    _setMemberExportsForTest({ childFile: reporting });
    assert.equal((await make(member)).failure, 'error');
    const given = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    const named = ['DATABASE_URL', 'NODE_ENV', 'TZ', 'TMPDIR', 'NODE_EXTRA_CA_CERTS', 'PGSSLMODE', 'PGOPTIONS', 'DEFT_HOSTED', 'DEFT_HOSTED_LIMIT_STORAGE_PERCENT',
      'DEFT_HOSTED_LIMIT_STORAGE_FREE_MB', 'MALLOC_ARENA_MAX', 'UV_THREADPOOL_SIZE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE'];
    assert.deepEqual(Object.keys(given).filter((name) => !named.includes(name)), []);
    assert.equal(given.DATABASE_URL, env.DATABASE_URL);
    assert.deepEqual(lines, ['[member-exports] the process that makes a file died: exit code 7']);
  } finally {
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(file, { force: true });
  }
});

test('one that fails before its process runs is failed, and the next one, of another workspace, is made', { skip, timeout: 60_000 }, async () => {
  mock.method(console, 'error', () => undefined);
  const select = db.select.bind(db) as (...args: unknown[]) => unknown;
  let broken = 0;
  // The first read after a row is set to working fails.
  mock.method(db, 'select', ((fields?: Record<string, unknown>) => {
    if (fields && broken === 0 && ('kept_bytes' in fields || Object.keys(fields).join() === 'slug')) {
      broken += 1;
      throw new Error('The database went away');
    }
    return select(fields);
  }) as typeof db.select);
  await client.query(`INSERT INTO member_exports (id, org_id, user_id, created_at) VALUES ($1, $2, $3, now() - interval '1 minute'), ($4, $5, $6, now())`,
    [randomUUID(), org, member, randomUUID(), otherOrg, outsider]);
  await kickMemberExports();
  await memberExportsSettled();
  assert.equal(broken, 1);
  assert.deepEqual([(await page(member)).export!.status, (await page(member)).export!.failure], ['failed', 'error']);
  assert.equal((await page(outsider)).export!.status, 'ready');
});

test('a row left working with no process behind it does not stop the others', { skip, timeout: 60_000 }, async () => {
  await client.query(`INSERT INTO member_exports (id, org_id, user_id, status) VALUES ($1, $2, $3, 'working')`, [randomUUID(), org, member]);
  assert.equal((await make(second)).status, 'ready');
  assert.equal((await page(member)).export!.status, 'failed');
});

test('only the form downloads: another method is refused, writes no entry and blocks nothing', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  for (const path of ['/api/member-exports/download', `/api/member-exports/${made.id}/download`]) {
    for (const method of ['HEAD', 'GET']) assert.ok([404, 405].includes((await call(method, path, member)).status), `${method} ${path}`);
  }
  assert.equal((await call('HEAD', '/api/member-exports/download', member)).status, 405);
  assert.equal((await actions(member)).some((row) => row.action === 'member_export.downloaded'), false);
  const response = await download(member, made.id);
  assert.equal(response.status, 200);
  assert.equal((await response.arrayBuffer()).byteLength, made.size_bytes);
});

test('a pass works once, for a minute, for its own file, while the person is signed in', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  const pass = async () => (await (await askPass(member, made.id)).json() as { pass: string }).pass;
  const refused = async (used: Response) => {
    assert.equal(used.status, 403);
    assert.equal((await used.json() as { code: string }).code, 'PASS_NOT_VALID');
    assert.equal(used.headers.get('x-frame-options'), 'DENY');
  };
  const once = await pass();
  const response = await usePass(once);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy') ?? '', /^default-src 'none'; frame-ancestors http/, 'only the app’s own pages can start it in a frame');
  await response.arrayBuffer();
  await refused(await usePass(once));
  const replaced = await pass();
  await pass();
  await refused(await usePass(replaced));
  await refused(await usePass('x'.repeat(43)));
  assert.equal((await usePass('')).status, 400);
  assert.equal((await app.request('/api/member-exports/download', { method: 'POST', body: 'x'.repeat(9000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 413);
  _setMemberExportsForTest({ passMs: 0 });
  await refused(await usePass(await pass()));
  _setMemberExportsForTest();
  const late = await pass();
  await client.query('UPDATE web_sessions SET revoked_at = now() WHERE user_id = $1', [member]);
  await refused(await usePass(late));
  await signIn(member);
});

const ways: Array<[string, (made: Export) => Promise<unknown>]> = [
  ['the person is removed', () => call('DELETE', `/api/members/${member}`, owner)],
  ['the person becomes a guest', () => call('PATCH', `/api/members/${member}`, owner, { role: 'guest' })],
  ['the file is deleted', (made) => call('DELETE', `/api/member-exports/${made.id}`, member)],
  ['the switch goes off', () => call('PUT', '/api/member-exports/setting', owner, { enabled: false })],
];
const comeBack = async () => {
  await client.query(`UPDATE org_members SET is_active = true, role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, member]);
  await client.query('DELETE FROM member_export_settings WHERE org_id = $1', [org]);
  await client.query('DELETE FROM member_exports');
  await signIn(member);
};

test('a running download ends, and a pass that was given stops working, when the file goes', { skip, timeout: 120_000 }, async () => {
  for (const [what, end] of ways) {
    const made = await make(member);
    const running = await download(member, made.id);
    assert.equal(running.status, 200);
    assert.equal((await askPass(member, made.id)).status, 409, 'one download at a time');
    await end(made);
    await assert.rejects(running.arrayBuffer(), `${what}: the download is cut off`);
    await comeBack();

    const again = await make(member);
    const { pass } = await (await askPass(member, again.id)).json() as { pass: string };
    await end(again);
    assert.notEqual((await usePass(pass)).status, 200, `${what}: the pass`);
    await comeBack();
  }
});

test('before the start of the workers, and after they stop, deleting works; only making waits', { skip, timeout: 120_000 }, async () => {
  for (const [what, end] of ways) {
    await startMemberExports();
    const made = await make(member);
    await stopMemberExports();
    const running = await download(member, made.id);
    await end(made);
    assert.deepEqual(await folder(), [], `${what}: no file`);
    await assert.rejects(running.arrayBuffer(), what);
    await comeBack();
  }
  const waits = await ask(second);
  assert.equal(waits.status, 202);
  await memberExportsSettled();
  assert.equal((await page(second)).export!.status, 'waiting');
  await startMemberExports();
  await memberExportsSettled();
  assert.equal((await page(second)).export!.status, 'ready');
});

test('a paused server gives no pass, no file and changes nothing', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  const { pass } = await (await askPass(member, made.id)).json() as { pass: string };
  const before = (await actions()).length;
  _setPausedStartForTest(true);
  for (const response of [
    await askPass(member, made.id), await usePass(pass), await call('POST', '/api/member-exports', second),
    await call('DELETE', `/api/member-exports/${made.id}`, member), await call('PUT', '/api/member-exports/setting', owner, { enabled: false }),
  ]) {
    assert.equal(response.status, 503);
    assert.equal((await response.json() as { code: string }).code, 'PAUSED');
  }
  assert.equal((await page(member)).export!.status, 'ready');
  _setPausedStartForTest(false);
  assert.equal((await folder()).length, 1);
  assert.equal((await actions()).length, before);
});

test('one download at a time for a person in a workspace; their other workspace is apart', { skip, timeout: 60_000 }, async () => {
  await client.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), otherOrg, member]);
  try {
    const here = await make(member);
    const running = await download(member, here.id);
    const mine = tokens.get(member)!;
    await signIn(member, otherOrg);
    const there = await make(member);
    const other = await download(member, there.id);
    assert.equal(other.status, 200);
    await other.arrayBuffer();
    tokens.set(member, mine);
    assert.equal((await askPass(member, here.id)).status, 409);
    await running.arrayBuffer();
    assert.equal((await download(member, here.id)).status, 200);
  } finally {
    await client.query('DELETE FROM member_exports');
    await client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [otherOrg, member]);
  }
});

test('a file past its time is shown as expired at once', { skip, timeout: 60_000 }, async () => {
  await make(member);
  await client.query(`UPDATE member_exports SET expires_at = now() - interval '1 second'`);
  const { export: shown } = await page(member) as unknown as { export: { status: string; deleted_reason: string } };
  assert.deepEqual([shown.status, shown.deleted_reason], ['deleted', 'expired']);
});

test('a service key and the token of a personal AI connection are refused', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const key = `deft_${randomUUID().replace(/-/g, '')}`, token = `deft_oat_${randomUUID()}`;
  await client.query(`INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, permissions, created_by) VALUES ($1, $2, 'key', $3, 'deft_', '{read,write}', $4)`, [randomUUID(), org, hash(key), owner]);
  const grant = randomUUID();
  await client.query(`INSERT INTO oauth_grants (id, org_id, user_id, client_id, app_name, connector_profile, scopes) VALUES ($1, $2, $3, 'c', 'AI', 'developer', '{mcp:read,mcp:write}')`, [grant, org, member]);
  await client.query(`INSERT INTO oauth_access_tokens (id, token_hash, grant_id, org_id, user_id, client_id, resource, scopes, expires_at)
    VALUES ($1, $2, $3, $4, $5, 'c', 'r', '{mcp:read,mcp:write}', now() + interval '1 hour')`, [randomUUID(), hash(token), grant, org, member]);
  for (const as of [key, token]) {
    for (const [method, path] of [['GET', ''], ['POST', ''], ['POST', `/${made.id}/pass`], ['DELETE', `/${made.id}`], ['GET', '/setting'], ['PUT', '/setting']] as const) {
      assert.equal((await call(method, `/api/member-exports${path}`, as, method === 'PUT' ? { enabled: false } : undefined)).status, 401, `${method} ${path}`);
    }
    assert.equal((await usePass(as)).status, 400);
  }
});

test('an owner’s file holds no private drive, limited task, private note or direct message of others', { skip, timeout: 60_000 }, async () => {
  const insert = (table: string, row: Record<string, unknown>) => client.query(
    `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  const [direct, drive, openDrive, project] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await insert('spaces', { id: direct, org_id: org, name: 'dm', type: 'dm', created_by: member });
  for (const person of [member, second]) await insert('space_members', { id: randomUUID(), space_id: direct, user_id: person });
  await message(direct, member, 'secret-direct-message');
  await insert('drives', { id: drive, org_id: org, name: 'secret-drive', kind: 'private', created_by: member });
  await insert('drives', { id: openDrive, org_id: org, name: 'open-drive', kind: 'open', default_role: 'edit', created_by: member });
  await insert('drive_members', { id: randomUUID(), org_id: org, drive_id: drive, principal_type: 'user', principal_id: member, role: 'full' });
  for (const [where, title] of [[drive, 'secret-doc'], [openDrive, 'open-doc']]) {
    await insert('documents', { id: randomUUID(), org_id: org, drive_id: where, title, content_json: '{"type":"doc","content":[]}', content_text: title, created_by: member });
  }
  await insert('projects', { id: project, org_id: org, name: 'Fair', prefix: 'FAIR' });
  await insert('tasks', { id: randomUUID(), org_id: org, project_id: project, number: 1, title: 'open-task', created_by: member });
  await insert('tasks', { id: randomUUID(), org_id: org, project_id: project, number: 2, title: 'secret-task', created_by: member, metadata: '{"visibility":"restricted"}' });
  await insert('notes', { id: randomUUID(), org_id: org, user_id: member, title: 'secret-note', content: 'secret-note' });
  await insert('notes', { id: randomUUID(), org_id: org, user_id: member, title: 'open-note', content: 'open-note', visibility: 'org' });
  const everything = async (as: string) => [...await unzip(await download(as, (await make(as)).id))].map(([name, text]) => `${name}\n${text}`).join('\n');
  const [owners, members] = [await everything(owner), await everything(member)];
  for (const word of ['secret-direct-message', 'secret-drive', 'secret-doc', 'secret-task', 'secret-note', 'between-us-two']) {
    assert.ok(members.includes(word), `the member’s own file has ${word}`);
    assert.ok(!owners.includes(word), `the owner’s file has no ${word}`);
  }
  for (const word of ['open-drive', 'open-doc', 'open-task', 'open-note', 'hello-everyone']) assert.ok(owners.includes(word), word);
});

test('all kept files together have a limit: the oldest one its owner has downloaded makes room, otherwise there is none now', { skip, timeout: 120_000 }, async () => {
  const first = await make(member);
  await client.query(`UPDATE member_exports SET ready_at = now() - interval '2 hours', created_at = now() - interval '2 hours' WHERE id = $1`, [first.id]);
  const other = await make(outsider);
  const size = first.size_bytes!;
  _setMemberExportsForTest({ kept: { bytes: Math.floor(size * 2.2) } });
  // Nobody has downloaded theirs: nothing goes. The last file of this person was small, so the request itself is taken.
  await client.query(`INSERT INTO member_exports (id, org_id, user_id, status, deleted_reason, size_bytes, created_at) VALUES ($1, $2, $3, 'deleted', 'expired', 10, now() - interval '3 days')`, [randomUUID(), org, second]);
  const refused = await make(second);
  assert.deepEqual([refused.status, refused.failure], ['failed', 'no_space']);
  assert.equal((await folder()).length, 2);
  _setMemberExportsForTest({ kept: { bytes: size } });
  await client.query('DELETE FROM member_exports WHERE user_id = $1', [second]);
  const now = await ask(second);
  assert.deepEqual([now.status, now.body.code], [409, 'NO_ROOM']);
  assert.match(now.body.error!, /no room/i);
  assert.equal((await client.query('SELECT 1 FROM member_exports WHERE user_id = $1', [second])).rowCount, 0, 'a refused request does not count');

  await client.query(`INSERT INTO member_exports (id, org_id, user_id, status, deleted_reason, size_bytes, created_at) VALUES ($1, $2, $3, 'deleted', 'expired', 10, now() - interval '3 days')`, [randomUUID(), org, second]);
  _setMemberExportsForTest({ kept: { bytes: Math.floor(size * 2.2) } });
  await (await download(outsider, other.id)).arrayBuffer();
  await (await download(member, first.id)).arrayBuffer();
  await until('the download is noted', async () => (await client.query('SELECT 1 FROM member_exports WHERE downloaded_at IS NOT NULL')).rowCount === 2);
  assert.equal((await make(second)).status, 'ready');
  const gone = await page(member) as unknown as { export: { status: string; deleted_reason: string } };
  assert.deepEqual([gone.export.status, gone.export.deleted_reason], ['deleted', 'room']);
  assert.equal((await page(outsider)).export!.status, 'ready', 'the newer one stays');
  assert.equal((await folder()).length, 2);
});

test('a download that was cut off does not count as downloaded', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  await (await download(member, made.id)).body!.cancel();
  assert.equal((await download(member, made.id)).status, 200, 'and frees its place');
  assert.equal((await client.query('SELECT 1 FROM member_exports WHERE downloaded_at IS NOT NULL')).rowCount, 0);
});

test('a hosted workspace keeps at most a tenth of the space it may use', { skip, timeout: 60_000 }, async () => {
  const made = await make(member);
  // The disk may be used up to 90%: 90 file sizes, so 9 for downloads.
  const volume = (files: number) => _setVolumeStatsForTest(async () => ({ bsize: 1, blocks: made.size_bytes! * files, bfree: made.size_bytes! * files, bavail: made.size_bytes! * files }));
  _setWorkspaceLimitsForTest({ ...DEFAULT_WORKSPACE_LIMITS, storageFreeMb: 0 });
  volume(5);
  assert.equal((await ask(second)).body.code, 'NO_ROOM');
  volume(1000);
  assert.equal((await make(second)).status, 'ready');
});

test('a small file is made on a small disk, and it stops cleanly when room runs low', { skip, timeout: 60_000 }, async () => {
  const at = join(uploadsRoot(), `small-disk-${randomUUID()}`);
  await mkdir(at, { recursive: true });
  const disk = (free: () => number) => _setVolumeStatsForTest(async () => ({ bsize: 1, blocks: 1000 * MB, bfree: free(), bavail: free() }));
  const run = (id: string) => makeDownload({
    folder: at, id, orgId: org, userId: member, topName: 'x', uploads: uploadsRoot(), deftVersion: null,
    limits: { maxBytes: 100 * MB, keepFreeBytes: 256 * MB, roomShare: 0.1, maxMs: 60_000 }, zip: { mostBytes: 100 * MB, roomBytes: 100 * MB },
  }, url!);
  try {
    disk(() => 20 * MB);
    assert.equal((await run('small')).ok, true, '20 MB free is enough for a few KB');
    disk(() => 20_000);
    assert.deepEqual(await run('full'), { ok: false, failure: 'no_space' }, 'it takes a tenth of what is free at most');
    disk(() => 0);
    assert.deepEqual(await run('none'), { ok: false, failure: 'no_space' });
  } finally {
    await rm(at, { recursive: true, force: true });
  }
});

test('the process’s connection has jit off and is counted', { skip }, async () => {
  const snapshot = await Snapshot.open({ databaseUrl: url! });
  try { assert.deepEqual(await snapshot.all(sql`SELECT current_setting('jit') AS jit`), [{ jit: 'off' }]); } finally { await snapshot.close(); }
  assert.equal(MEMBER_EXPORT_CONNECTIONS.connections, 1);
});
