/**
 * Per-channel notifications (All / Mentions only / Mute) and @all / @here.
 * Made-up people throughout.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/chat-broadcast-hostile-r4-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';

import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const people = {
  Fenn: 'owner', Luma: 'member', Vero: 'member', Marn: 'member', Dova: 'member', Gali: 'guest', Oro: 'member', Iro: 'member', Zint: 'member',
} as const;
type Name = keyof typeof people;
const ids = Object.fromEntries(Object.keys(people).map((name) => [name, randomUUID()])) as Record<Name, string>;
const space = randomUUID();
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let app: Hono | undefined;

async function call(actor: Name, method: string, path: string, body?: unknown) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: ids[actor], org_id: orgId, email: `${ids[actor]}@example.test`, sid: `bc-${actor}`, role: people[actor] } as any);
    await next();
  });
  hono.route('/', app!);
  const response = await hono.request(path, body === undefined ? { method }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await response.text();
  return { status: response.status, text, json: (() => { try { return JSON.parse(text); } catch { return text; } })() };
}

async function post(actor: Name, content: string, parentId?: string): Promise<string> {
  const response = await call(actor, 'POST', `/api/messages/${space}`, parentId ? { content, parent_id: parentId } : { content });
  assert.equal(response.status, 201, response.text);
  await settleMessageAlerts(orgId);
  return response.json.id;
}

/** All notices for this message, including direct/group mentions. */
async function notices(messageId: string) {
  return (await client!.query(
    `SELECT user_id, type FROM notifications WHERE org_id=$1
     AND (metadata->>'message_id'=$2 OR link LIKE $3)`,
    [orgId, messageId, `%${messageId}%`],
  )).rows as Array<{ user_id: string; type: string }>;
}
async function told(messageId: string): Promise<Name[]> {
  const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name as Name]));
  return (await notices(messageId)).map(row => byId.get(row.user_id)!).sort();
}

async function setLevel(actor: Name, level: string) {
  const response = await call(actor, 'PATCH', `/api/spaces/${space}/notification-level`, { level });
  assert.equal(response.status, 200, response.text);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Copper Orchard', `copper-orchard-${orgId}`]);
  for (const [name, role] of Object.entries(people) as Array<[Name, string]>) {
    const agent = name === 'Zint';
    await q('INSERT INTO users(id,email,name,kind,is_agent,status_text) VALUES($1,$2,$3,$4,$5,$6)',
      [ids[name], `${ids[name]}@example.test`, name, agent ? 'agent' : 'human', agent, name === 'Dova' ? 'Do Not Disturb' : null]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, ids[name], role]);
  }
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [space, orgId, 'ops', 'public', ids.Fenn]);
  for (const id of Object.values(ids)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, id]);
  app = new Hono()
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes)
    .route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  seeded = true;
  // Everyone but Vero and Fenn chose "Mentions only"; Marn muted the channel.
  for (const name of ['Luma', 'Marn', 'Dova', 'Gali', 'Oro', 'Iro', 'Zint'] as const) await setLevel(name, 'mentions');
  assert.equal((await call('Marn', 'PATCH', `/api/spaces/${space}/mute`, { muted: true })).status, 200);
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]).catch(() => undefined);
    for (const table of ['attention_events', 'attention_items', 'notifications']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]).catch(() => undefined);
    }
    await client.query('DELETE FROM space_members WHERE space_id=$1', [space]);
    await client.query('UPDATE messages SET parent_id=NULL WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]).catch(() => undefined);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});


// Intentionally not run locally. CI uses the same disposable-database gate as r3.
for (const content of ['@all', '@channel', '<!-- <pre> --> @all']) {
  test(`R4 HTTP broadcast type and dedup: ${JSON.stringify(content)}`, async t => {
    if (unavailable) return t.skip(unavailable);
    const id = await post('Fenn', `<@${ids.Luma}|Luma> ${content}`);
    assert.deepEqual(await told(id), ['Dova', 'Gali', 'Iro', 'Luma', 'Oro', 'Vero']);
    const rows = await notices(id);
    assert.equal(rows.length, 6);
    assert.equal(rows.filter(row => row.user_id === ids.Luma).length, 1);
    assert.ok(rows.every(row => row.type === 'mention'), JSON.stringify(rows));
  });
}
test('R4 HTTP legacy quoted label never promotes others', async t => {
  if (unavailable) return t.skip(unavailable);
  const input = `<@${ids.Luma}|<b title="x>y">@all</b>>`;
  const id = await post('Fenn', input);
  assert.deepEqual(await told(id), ['Luma', 'Vero']);
  assert.equal((await notices(id)).find(row => row.user_id === ids.Luma)?.type, 'mention');
});
for (const input of [
  '<pre>\n```\n</pre>\n@all',
]) {
  test(`R4 HTTP outside broadcast survives hidden delimiters: ${JSON.stringify(input)}`, async t => {
    if (unavailable) return t.skip(unavailable);
    const id = await post('Fenn', input);
    assert.deepEqual(await told(id), ['Dova', 'Gali', 'Iro', 'Luma', 'Oro', 'Vero']);
    assert.ok((await notices(id)).every(row => row.type === 'mention'));
  });
}
// #776 r7: the web renders these two as nothing at all (an HTML block takes the line, or runs to a blank line),
// checked with react-markdown + gfm + sanitize. So neither broadcasts: Vero (All messages) hears of each as a
// message, and in the second Luma is still mentioned by her own person chip (parseMentions, unchanged here).
test('R4 HTTP outside broadcast survives hidden delimiters: "<!-- ` --> @all `tail`"', async t => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Fenn', '<!-- ` --> @all `tail`');
  assert.deepEqual(await told(id), ['Vero']);
  assert.ok((await notices(id)).every(row => row.type === 'message'));
});
test('R4 HTTP outside broadcast survives hidden delimiters: a person chip over a tilde fence', async t => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Fenn', `<span data-mention-uuid="${ids.Luma}">\n~~~\n</span>\n@all`);
  assert.deepEqual(await told(id), ['Luma', 'Vero']);
  const rows = await notices(id);
  assert.equal(rows.find(row => row.user_id === ids.Luma)?.type, 'mention');
  assert.equal(rows.find(row => row.user_id === ids.Vero)?.type, 'message');
});
test('R4 HTTP quoted attribute is not a broadcast chip', async t => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Fenn', '<span title=" data-mention-uuid=\'all\'">Nemi</span>');
  assert.deepEqual(await told(id), ['Vero']);
  assert.ok((await notices(id)).every(row => row.type === 'message'));
});
