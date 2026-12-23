/**
 * "Download your data": each person makes and downloads a zip of what they
 * themself may see. The scope itself is the exporter's (workspace-export-db).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/member-exports-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import {
  _setMemberExportsForTest, kickMemberExports, memberExportsFolder, memberExportsSettled, NOT_IN_DOWNLOAD, startMemberExports, stopMemberExports,
} from '../src/lib/member-exports.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { NOT_INCLUDED } from '../src/lib/workspace-export/format.js';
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
const download = (as: string | null, id: string) => call('GET', `/api/member-exports/${id}/download`, as);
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
  await kickMemberExports();
});

after(async () => {
  if (!skip && client) {
    await stopMemberExports();
    await client.query('DELETE FROM member_exports');
    for (const table of ['member_export_settings', 'attention_items', 'notifications', 'audit_log', 'agent_employees', 'messages', 'web_sessions', 'org_members']) {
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
  _setMemberExportsForTest({ limits: { startBytes: Number.MAX_SAFE_INTEGER } });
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

test('the page names everything the export leaves out', () => {
  for (const item of NOT_INCLUDED) assert.ok(NOT_IN_DOWNLOAD.some((line) => line.of === item), `add a plain sentence for: ${item}`);
  assert.ok(NOT_IN_DOWNLOAD.some((line) => /encrypted/.test(line.text)));
  assert.ok(NOT_IN_DOWNLOAD.every((line) => !/command|--/.test(line.text)));
});
