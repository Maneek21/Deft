/**
 * Settings, Workspace: the name, the logo and the time zone. Owners and
 * admins read and change them; everybody in the workspace sees the name and
 * the logo; an open invitation shows the logo of its own workspace only.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/workspace-settings-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { getOrgTimezone, resolveViewerTimezone } from '../src/lib/task-dates.js';
import { workspaceLogoFiles } from '../src/lib/uploaded-media.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID(), removed = randomUUID();
const outsider = randomUUID(), invited = randomUUID(), agent = randomUUID();
const people = [owner, admin, member, guest, removed, outsider, invited, agent];
const agentKey = `deft_agent_${randomUUID()}`;
const tokens = new Map<string, string>();

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(40, 1)]);
const WEBP = Buffer.concat([Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 ', 'latin1'), Buffer.alloc(40, 2)]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(40, 3)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');

let client: pg.Client;
let app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
let filesBefore: string[] = [];

const auth = (as: string | null) => (as ? { Authorization: `Bearer ${tokens.get(as) ?? as}` } : {});
const call = async (method: string, path: string, as: string | null, body?: unknown) => app.request(path, {
  method, headers: { ...auth(as), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const upload = async (as: string | null, bytes: Buffer, name = 'logo.png', type = 'image/png') => {
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(bytes)], { type }), name);
  return app.request('/api/workspace/logo', { method: 'POST', headers: { ...auth(as) }, body: form });
};
const stored = async () => (await client.query('SELECT name, slug, logo_url, timezone FROM orgs WHERE id = $1', [org])).rows[0] as
  { name: string; slug: string; logo_url: string | null; timezone: string };
const audit = async () => (await client.query(
  `SELECT actor_id, action, entity_type, entity_id, before_state, after_state FROM audit_log WHERE org_id = $1 ORDER BY created_at, id`, [org])).rows;
const logoFiles = () => readdir(workspaceLogoFiles.rootDir).catch(() => [] as string[]);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  ({ app } = await import('../src/index.js') as any);
  filesBefore = await logoFiles();
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Acorn', $1), ($2, 'Birch', $2)`, [org, otherOrg]);
  for (const [id, where, role, active] of [
    [owner, org, 'owner', true], [admin, org, 'admin', true], [member, org, 'member', true], [guest, org, 'guest', true],
    [removed, org, 'admin', true], [outsider, otherOrg, 'owner', true], [invited, org, 'member', true],
  ] as const) {
    await client.query('INSERT INTO users (id, email, name, email_verified) VALUES ($1, $2, $3, true)', [id, `${id}@test.local`, `P-${id}`]);
    await client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), where, id, role, active]);
    if (id !== invited) tokens.set(id, (await createWebSession({ id, email: `${id}@test.local`, org_id: where })).accessToken);
  }
  await client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [removed]);
  await client.query(`INSERT INTO users (id, email, name, kind) VALUES ($1, $2, 'Robin', 'agent')`, [agent, `${agent}@test.local`]);
  await client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by, mcp_token_hash) VALUES ($1, $2, $3, 'Robin', $1, 'custom', 'x', $4, $5)`,
    [randomUUID(), org, agent, owner, createHash('sha256').update(agentKey).digest('hex')]);
});

beforeEach(async () => {
  if (skip) return;
  await call('DELETE', '/api/workspace/logo', owner);
  await client.query(`UPDATE orgs SET name = 'Acorn', timezone = 'UTC' WHERE id = $1`, [org]);
  await client.query('DELETE FROM audit_log WHERE org_id = $1', [org]);
});

after(async () => {
  if (!skip && client) {
    await call('DELETE', '/api/workspace/logo', owner);
    await call('DELETE', '/api/workspace/logo', outsider);
    for (const table of ['audit_log', 'invites', 'agent_employees', 'web_sessions', 'org_members']) await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [[org, otherOrg]]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1)', [[org, otherOrg]]);
    await client.query('DELETE FROM users WHERE id = ANY($1)', [people]);
    await client.end();
  }
  await closeDb();
});

const CHANGES: Array<[string, (as: string | null) => Promise<Response>]> = [
  ['read', (as) => call('GET', '/api/workspace', as)],
  ['rename', (as) => call('PATCH', '/api/workspace', as, { name: 'Taken' })],
  ['change the time zone', (as) => call('PATCH', '/api/workspace', as, { timezone: 'Asia/Tokyo' })],
  ['add a logo', (as) => upload(as, PNG)],
  ['remove the logo', (as) => call('DELETE', '/api/workspace/logo', as)],
];

test('owners and admins use the page; nobody else does', { skip }, async () => {
  for (const as of [owner, admin]) {
    for (const [what, act] of CHANGES) assert.equal((await act(as)).status, 200, `${what} as ${as === owner ? 'owner' : 'admin'}`);
  }
  assert.equal((await stored()).name, 'Taken');
  await call('PATCH', '/api/workspace', owner, { name: 'Acorn', timezone: 'Europe/Paris' });
  await upload(owner, PNG);
  const kept = await stored();
  for (const [who, as, status] of [['member', member, 403], ['guest', guest, 403], ['removed admin', removed, 403], ['agent key', agentKey, 401], ['nobody', null, 401]] as const) {
    for (const [what, act] of CHANGES) {
      const response = await act(as);
      assert.equal(response.status, status, `${what} as ${who}`);
      const body = await response.json() as { error?: string; code?: string };
      assert.ok(body.error && body.code, `${what} as ${who} answers an error and a code`);
    }
  }
  assert.deepEqual(await stored(), kept);
  // The owner of another workspace reaches their own only.
  assert.equal((await call('PATCH', '/api/workspace', outsider, { name: 'Birch two' })).status, 200);
  assert.deepEqual(await stored(), kept);
});

test('a role taken away meanwhile ends the access at once', { skip }, async () => {
  await client.query(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [admin]);
  try {
    assert.equal((await call('PATCH', '/api/workspace', admin, { name: 'Taken' })).status, 403);
  } finally {
    await client.query(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [admin]);
  }
});

test('a role taken away while a change waits stops the change, and its new logo file is gone', { skip }, async (t) => {
  const [kept, files] = [await stored(), await logoFiles()];
  const changes: Array<[string, () => Promise<Response>]> = [
    ['rename', () => call('PATCH', '/api/workspace', admin, { name: 'Taken' })],
    ['add a logo', () => upload(admin, PNG)],
    ['remove the logo', () => call('DELETE', '/api/workspace/logo', admin)],
  ];
  // A connection of its own: a transaction sees who waits as it was at its first look.
  const watcher = new pg.Client({ connectionString: url! });
  await watcher.connect();
  t.after(() => watcher.end());
  for (const [what, act] of changes) {
    // The change has passed its first look at the role and waits for the membership, which it holds before the workspace row.
    await client.query('BEGIN');
    let answer: Promise<Response>;
    try {
      await client.query('SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE', [org, admin]);
      answer = act();
      const waiting = async () => (await watcher.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%org_members%'`)).rows[0].n;
      for (let tries = 0; tries < 100 && await waiting() === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(await waiting(), 1, what);
      await client.query(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [admin]);
    } finally {
      await client.query('COMMIT');
    }
    const response = await answer!;
    await client.query(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [admin]);
    assert.equal(response.status, 403, what);
    assert.equal((await response.json() as any).code, 'FORBIDDEN', what);
    assert.deepEqual(await stored(), kept, what);
    assert.deepEqual(await logoFiles(), files, what);
  }
  assert.deepEqual(await audit(), []);
});

test('the name is trimmed, 1 to 80 characters, and leaves the slug alone', { skip }, async () => {
  const response = await call('PATCH', '/api/workspace', owner, { name: '  Oak & Sons  ' });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).name, 'Oak & Sons');
  assert.deepEqual(await stored(), { name: 'Oak & Sons', slug: org, logo_url: null, timezone: 'UTC' });
  assert.equal((await call('PATCH', '/api/workspace', owner, { name: 'x'.repeat(80) })).status, 200);
  await call('PATCH', '/api/workspace', owner, { name: 'Oak & Sons' });
  for (const body of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(81) }, { name: 'a\nb' }, { name: '\u200b\u200b' }, { name: 5 }, { name: null },
    {}, { slug: 'new' }, { name: 'Fine', slug: 'new' }, { name: 'Fine', logo_url: 'https://x.test/a.png' }, [], 'text']) {
    const refused = await call('PATCH', '/api/workspace', owner, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal((await refused.json() as any).code, 'VALIDATION_ERROR');
  }
  assert.equal((await stored()).name, 'Oak & Sons');
  assert.equal((await stored()).slug, org);
});

test('the current name and logo come with every sign-in check', { skip }, async () => {
  await call('PATCH', '/api/workspace', owner, { name: 'Oak' });
  const { logo_url } = await (await upload(owner, PNG)).json() as any;
  for (const as of [owner, member, guest]) {
    const me = await (await call('GET', '/api/auth/me', as)).json() as any;
    assert.equal(me.org.name, 'Oak');
    assert.equal(me.org.logo_url, logo_url);
    assert.equal('timezone' in me.org, false);
  }
  assert.equal((await (await call('GET', '/api/auth/me', outsider)).json() as any).org.logo_url, null);
});

test('everybody online hears of a new name and a new logo, and no other workspace does', { skip, timeout: 60_000 }, async () => {
  const server = createServer();
  const io = setupSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sockets: any[] = [];
  const heard = new Map<string, any[]>();
  try {
    for (const as of [owner, member, guest, outsider]) {
      const socket = connect(`http://127.0.0.1:${(server.address() as any).port}`, { auth: { token: tokens.get(as) }, transports: ['websocket'], reconnection: false });
      sockets.push(socket);
      heard.set(as, []);
      socket.on('workspace:updated', (event: any) => heard.get(as)!.push(event));
      await new Promise((resolve, reject) => { socket.once('presence:init', resolve); socket.once('connect_error', reject); });
    }
    await call('PATCH', '/api/workspace', admin, { name: 'Oak' });
    // Only what everybody sees: a change of the time zone says nothing.
    await call('PATCH', '/api/workspace', admin, { timezone: 'Asia/Tokyo' });
    const { logo_url } = await (await upload(admin, PNG)).json() as any;
    await call('DELETE', '/api/workspace/logo', admin);
    const expected = [{ id: org, name: 'Oak', logo_url: null }, { id: org, name: 'Oak', logo_url }, { id: org, name: 'Oak', logo_url: null }];
    for (let tries = 0; tries < 50 && [owner, member, guest].some((as) => heard.get(as)!.length < 3); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    for (const as of [owner, member, guest]) assert.deepEqual(heard.get(as), expected);
    assert.deepEqual(heard.get(outsider), []);
  } finally {
    for (const socket of sockets) socket.disconnect();
    await io.close();
  }
});

test('of two changes at once, the last one saved is the last one heard', { skip, timeout: 60_000 }, async (t) => {
  const server = createServer();
  const io = setupSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const socket = connect(`http://127.0.0.1:${(server.address() as any).port}`, { auth: { token: tokens.get(member) }, transports: ['websocket'], reconnection: false });
  try {
    const heard: string[] = [];
    socket.on('workspace:updated', (event: any) => heard.push(event.name));
    await new Promise((resolve, reject) => { socket.once('presence:init', resolve); socket.once('connect_error', reject); });
    // The first change is saved, and goes on only once the second is done.
    let saved!: () => void, goOn!: () => void;
    const firstSaved = new Promise<void>((resolve) => { saved = resolve; });
    const secondDone = new Promise<void>((resolve) => { goOn = resolve; });
    const transaction = db.transaction.bind(db);
    t.mock.method(db, 'transaction', async (...args: Parameters<typeof transaction>) => {
      const done = await transaction(...args);
      saved();
      await secondDone;
      return done;
    }, { times: 1 });
    const first = call('PATCH', '/api/workspace', owner, { name: 'Oak' });
    await firstSaved;
    await call('PATCH', '/api/workspace', admin, { name: 'Elm' });
    for (let tries = 0; tries < 50 && heard.length < 1; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    goOn();
    await first;
    for (let tries = 0; tries < 50 && heard.length < 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(heard.length, 2);
    assert.equal(heard.at(-1), (await stored()).name);
  } finally {
    socket.disconnect();
    await io.close();
  }
});

test('a logo is a PNG, JPEG or WebP by its bytes, at most 2 MB', { skip }, async () => {
  for (const [bytes, type] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [WEBP, 'image/webp']] as const) {
    const response = await upload(owner, bytes, 'anything.svg', 'image/svg+xml');
    assert.equal(response.status, 200);
    const { logo_url } = await response.json() as any;
    const picture = await call('GET', logo_url, guest);
    assert.equal(picture.status, 200);
    assert.equal(picture.headers.get('content-type'), type);
    assert.equal(picture.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(picture.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), bytes);
  }
  const kept = await stored();
  for (const [bytes, name] of [[SVG, 'logo.png'], [GIF, 'logo.png'], [Buffer.from('<html></html>'), 'logo.png'], [Buffer.alloc(0), 'logo.png']] as const) {
    const response = await upload(owner, bytes, name);
    assert.equal(response.status, 400);
    assert.equal((await response.json() as any).code, 'VALIDATION_ERROR');
  }
  assert.equal((await upload(owner, Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024 - PNG.length)]))).status, 200);
  const largest = await stored();
  assert.notEqual(largest.logo_url, kept.logo_url);
  for (const size of [2 * 1024 * 1024 + 1, 4 * 1024 * 1024]) {
    const response = await upload(owner, Buffer.concat([PNG, Buffer.alloc(size - PNG.length)]));
    assert.equal(response.status, 413);
    assert.equal((await response.json() as any).code, 'FILE_TOO_LARGE');
  }
  const noFile = await app.request('/api/workspace/logo', { method: 'POST', headers: { ...auth(owner), 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noFile.status, 400);
  assert.deepEqual(await stored(), largest);
});

test('a new logo has a new address, and the old file is gone', { skip }, async () => {
  const first = await (await upload(owner, PNG)).json() as any;
  const second = await (await upload(owner, PNG)).json() as any;
  assert.notEqual(first.logo_url, second.logo_url);
  assert.equal((await call('GET', first.logo_url, owner)).status, 404);
  const mine = async () => (await logoFiles()).filter((name) => !filesBefore.includes(name));
  assert.deepEqual(await mine(), [second.logo_url.split('/').at(-1)]);
  const removedLogo = await (await call('DELETE', '/api/workspace/logo', owner)).json() as any;
  assert.equal(removedLogo.logo_url, null);
  assert.equal((await call('GET', second.logo_url, owner)).status, 404);
  assert.deepEqual(await mine(), []);
  assert.equal((await call('DELETE', '/api/workspace/logo', owner)).status, 200);

  // At the same moment: one stays, and only its file.
  await Promise.all([upload(owner, PNG), upload(admin, JPEG), upload(owner, WEBP)]);
  assert.deepEqual(await mine(), [(await stored()).logo_url!.split('/').at(-1)]);
});

test('a logo is read by its own workspace only, and names no other file', { skip }, async () => {
  const { logo_url } = await (await upload(owner, PNG)).json() as any;
  for (const as of [owner, member, guest]) assert.equal((await call('GET', logo_url, as)).status, 200);
  assert.equal((await call('GET', logo_url, outsider)).status, 404);
  assert.equal((await call('GET', logo_url, removed)).status, 403);
  assert.equal((await call('GET', logo_url, null)).status, 401);
  assert.equal((await call('GET', logo_url, agentKey)).status, 401);
  const secret = `secret-${randomUUID()}.txt`;
  await writeFile(join(workspaceLogoFiles.rootDir, secret), 'secret');
  try {
    const folder = logo_url.slice(0, logo_url.lastIndexOf('/'));
    for (const name of [secret, '..%2Fpackage.json', `${randomUUID()}.png`]) assert.equal((await call('GET', `${folder}/${name}`, owner)).status, 404, name);
    // A value nothing here wrote names no file either, and removing it deletes none.
    await client.query('UPDATE orgs SET logo_url = $2 WHERE id = $1', [org, `${folder}/${secret}`]);
    assert.equal((await call('GET', `${folder}/${secret}`, owner)).status, 404);
    await call('DELETE', '/api/workspace/logo', owner);
    assert.ok((await logoFiles()).includes(secret));
  } finally {
    await workspaceLogoFiles.delete(secret);
    await workspaceLogoFiles.delete(logo_url.split('/').at(-1));
  }
});

test('an open invitation shows its own workspace’s name and logo, and nothing else does', { skip }, async () => {
  const invitation = async (orgId: string, fields: { expires?: Date; accepted?: boolean } = {}) => {
    const token = jwt.sign({ user_id: invited, org_id: orgId, email: `${invited}@test.local`, inviter_id: owner, role: 'member', purpose: 'invite-accept', n: randomUUID() },
      env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    await client.query('INSERT INTO invites (id, org_id, email, token, invited_by, expires_at, accepted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [randomUUID(), orgId, `${invited}@test.local`, token, owner, fields.expires ?? new Date(Date.now() + 3_600_000), fields.accepted ? new Date() : null]);
    return token;
  };
  const open = await invitation(org);
  const preview = async (token: string) => await (await call('POST', '/api/invites/preview', null, { token })).json() as any;
  const logo = (body: unknown) => call('POST', '/api/invites/logo', null, body);
  assert.equal((await preview(open)).has_logo, false);
  assert.equal((await logo({ token: open })).status, 404);

  await call('PATCH', '/api/workspace', owner, { name: 'Oak' });
  await upload(owner, PNG);
  const shown = await preview(open);
  assert.equal(shown.org_name, 'Oak');
  assert.equal(shown.has_logo, true);
  assert.equal(JSON.stringify(shown).includes('/api/'), false, 'no address to try');
  const picture = await logo({ token: open });
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG);

  const [head, , signature] = open.split('.');
  const forged = `${head}.${Buffer.from(JSON.stringify({ ...jwt.decode(open) as object, org_id: otherOrg })).toString('base64url')}.${signature}`;
  for (const [what, token] of [
    ['expired', await invitation(org, { expires: new Date(Date.now() - 1000) })],
    ['accepted', await invitation(org, { accepted: true })],
    ['never sent', jwt.sign({ user_id: invited, org_id: org, purpose: 'invite-accept' }, env.JWT_SECRET, { expiresIn: '1h' })],
    ['another purpose', tokens.get(owner)!],
    ['another workspace', forged],
    ['made up', 'x'],
  ] as const) {
    const refused = await logo({ token });
    assert.ok([400, 404].includes(refused.status), what);
    assert.match(refused.headers.get('content-type') ?? '', /json/, what);
  }
  for (const body of [{}, { token: '' }, { org_id: org }, []]) assert.equal((await logo(body)).status, 400);
  assert.equal((await call('GET', '/api/auth/has-workspace', null)).status, 200);
  assert.equal((await (await call('GET', '/api/auth/has-workspace', null)).text()).includes('Oak'), false);
});

test('an invitation that no longer counts shows nothing', { skip }, async () => {
  await call('PATCH', '/api/workspace', owner, { name: 'Oak' });
  await upload(owner, PNG);
  const invitation = async (fields: object = {}) => {
    const token = jwt.sign({ user_id: invited, org_id: org, email: `${invited}@test.local`, inviter_id: admin, role: 'member', password_version: 0, purpose: 'invite-accept', n: randomUUID(), ...fields },
      env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    await client.query('INSERT INTO invites (id, org_id, email, token, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [randomUUID(), org, `${invited}@test.local`, token, admin, new Date(Date.now() + 3_600_000)]);
    return token;
  };
  const answers = async (token: string) => {
    const seen = [];
    for (const path of ['preview', 'logo']) seen.push(await call('POST', `/api/invites/${path}`, null, { token }));
    seen.push(await call('GET', `/api/invites/preview/${token}`, null));
    return seen;
  };
  const token = await invitation();
  const shown = async (what: string) => { for (const response of await answers(token)) assert.equal(response.status, 200, what); };
  const refused = async (what: string, link = token) => {
    for (const response of await answers(link)) {
      assert.equal(response.status, 400, what);
      assert.deepEqual(await response.json(), { error: 'invalid', code: 'INVITE_INVALID' }, what);
    }
    assert.equal((await call('POST', '/api/invites/accept', null, { token: link, password: 'long-enough-1' })).status, 400, what);
  };
  await shown('while it counts');
  for (const [what, undo, redo] of [
    ['the person was removed', 'UPDATE org_members SET is_active = false WHERE user_id = $1', 'UPDATE org_members SET is_active = true WHERE user_id = $1'],
    ['the account changed since', 'UPDATE users SET password_version = 1 WHERE id = $1', 'UPDATE users SET password_version = 0 WHERE id = $1'],
  ] as const) {
    await client.query(undo, [invited]);
    try { await refused(what); } finally { await client.query(redo, [invited]); }
    await shown(`${what}, and back`);
  }
  for (const [what, undo, redo] of [
    ['its maker is a member now', `UPDATE org_members SET role = 'member' WHERE user_id = $1`, `UPDATE org_members SET role = 'admin' WHERE user_id = $1`],
    ['its maker was removed', 'UPDATE org_members SET is_active = false WHERE user_id = $1', 'UPDATE org_members SET is_active = true WHERE user_id = $1'],
  ] as const) {
    await client.query(undo, [admin]);
    try { await refused(what); } finally { await client.query(redo, [admin]); }
    await shown(`${what}, and back`);
  }
  await refused('made by nobody', await invitation({ inviter_id: undefined }));
});

test('the time zone is one the clock knows', { skip }, async () => {
  for (const zone of ['Asia/Kolkata', 'America/New_York', 'UTC', 'Europe/Kyiv']) {
    const response = await call('PATCH', '/api/workspace', owner, { timezone: zone });
    assert.equal(response.status, 200, zone);
    assert.equal((await stored()).timezone, zone);
  }
  for (const zone of ['Mars/Olympus', '+05:30', '', 'asia', 5, null, 'Asia/Kolkata; drop', 'Asia/Kolkata ']) {
    const response = await call('PATCH', '/api/workspace', owner, { timezone: zone });
    assert.equal(response.status, 400, String(zone));
    assert.equal((await response.json() as any).code, 'VALIDATION_ERROR');
  }
  assert.equal((await stored()).timezone, 'Europe/Kyiv');
  // Queries use the zone too, so the database has to know it.
  await client.query(`SELECT now() AT TIME ZONE timezone FROM orgs WHERE id = $1`, [org]);
});

test('meeting notes and agents use the new zone and name from the next read', { skip }, async () => {
  await call('PATCH', '/api/workspace', owner, { name: 'Oak', timezone: 'Asia/Tokyo' });
  assert.equal(await getOrgTimezone(org), 'Asia/Tokyo');
  assert.equal(await resolveViewerTimezone({ userId: member, orgId: org }), 'Asia/Tokyo', 'a person who never chose their own');
  await client.query(`UPDATE users SET timezone = 'Europe/Paris' WHERE id = $1`, [member]);
  assert.equal(await resolveViewerTimezone({ userId: member, orgId: org }), 'Europe/Paris');
  await call('PATCH', '/api/workspace', owner, { timezone: 'America/New_York' });
  assert.equal(await getOrgTimezone(org), 'America/New_York');
});

test('a workspace that never chose a zone says so, and one that chose UTC does not', { skip }, async () => {
  const read = async () => (await (await call('GET', '/api/workspace', owner)).json() as any);
  assert.deepEqual(await read(), { id: org, name: 'Acorn', logo_url: null, timezone: 'UTC', timezone_chosen: false });
  assert.equal((await stored()).timezone, 'UTC', 'reading changes nothing');
  await call('PATCH', '/api/workspace', owner, { timezone: 'Asia/Kolkata' });
  assert.equal((await read()).timezone_chosen, true);
  await call('PATCH', '/api/workspace', owner, { timezone: 'UTC' });
  assert.equal((await read()).timezone_chosen, true);
});

test('a workspace keeps UTC by saying so, once', { skip }, async () => {
  for (const as of [member, guest]) assert.equal((await call('PATCH', '/api/workspace', as, { timezone: 'UTC' })).status, 403);
  // Saving the name chooses no zone.
  await call('PATCH', '/api/workspace', owner, { name: 'Oak' });
  assert.equal((await (await call('GET', '/api/workspace', owner)).json() as any).timezone_chosen, false);
  await client.query('DELETE FROM audit_log WHERE org_id = $1', [org]);
  for (const as of [admin, owner]) {
    const kept = await call('PATCH', '/api/workspace', as, { timezone: 'UTC' });
    assert.equal(kept.status, 200);
    assert.equal((await kept.json() as any).timezone_chosen, true);
  }
  assert.equal((await (await call('GET', '/api/workspace', owner)).json() as any).timezone_chosen, true);
  assert.equal((await stored()).timezone, 'UTC');
  assert.deepEqual(await audit(), [{
    actor_id: admin, action: 'workspace.timezone_changed', entity_type: 'org', entity_id: org, before_state: { timezone: 'UTC' }, after_state: { timezone: 'UTC' },
  }]);
});

test('each change is in the audit log once, with what was and what is', { skip }, async () => {
  await call('PATCH', '/api/workspace', owner, { name: 'Oak' });
  await call('PATCH', '/api/workspace', admin, { timezone: 'Asia/Kolkata' });
  await call('PATCH', '/api/workspace', admin, { name: 'Oak', timezone: 'Asia/Kolkata' });
  await upload(owner, PNG);
  await call('DELETE', '/api/workspace/logo', admin);
  await call('DELETE', '/api/workspace/logo', admin);
  await call('PATCH', '/api/workspace', owner, { name: '' });
  await upload(owner, SVG);
  const entry = (actor_id: string, action: string, before_state: unknown, after_state: unknown) =>
    ({ actor_id, action, entity_type: 'org', entity_id: org, before_state, after_state });
  assert.deepEqual(await audit(), [
    entry(owner, 'workspace.renamed', { name: 'Acorn' }, { name: 'Oak' }),
    entry(admin, 'workspace.timezone_changed', { timezone: 'UTC' }, { timezone: 'Asia/Kolkata' }),
    entry(owner, 'workspace.logo_changed', null, null),
    entry(admin, 'workspace.logo_removed', null, null),
  ]);
});
