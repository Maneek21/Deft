/**
 * Search finds a direct chat by the other people in it, and names it after them.
 *
 * Run: pnpm --filter @deft/api test test/search-direct-chats-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

const { closeDb } = await import('../src/lib/db.js');
const { searchRoutes } = await import('../src/routes/search.js');
const { spaceRoutes } = await import('../src/routes/spaces.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID();
const id = Object.fromEntries(['nora', 'riya', 'tom', 'left', 'paused', 'added', 'guest', 'twin', 'kaitlyn', 'kai', 'renamed'].map((name) => [name, randomUUID()])) as Record<string, string>;
const chat = Object.fromEntries(['channel', 'riya', 'left', 'paused', 'group', 'alone', 'twin', 'old', 'guests', 'kaitlyn', 'renamed', 'titled'].map((name) => [name, randomUUID()])) as Record<string, string>;
const nameOf = new Map(Object.entries(chat).map(([name, key]) => [key, name]));

async function person(key: string, name: string, role = 'member', active = true, agent?: boolean) {
  await c.query(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@direct.test',$2,$3,$4)`, [id[key], name, agent ? 'agent' : 'human', Boolean(agent)]);
  await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)', [randomUUID(), org, id[key], role, active]);
  if (agent) {
    await c.query(`INSERT INTO agent_employees(id,org_id,user_id,slug,name,system_prompt,is_byoa,trust_level,runtime_kind,role,is_active,created_by)
      VALUES($1,$2,$3,$4,$5,'test',true,'standard','custom_mcp','custom',false,$6)`, [randomUUID(), org, id[key], `direct-${id[key]!.slice(0, 8)}`, name, id.nora]);
  }
}
async function room(key: string, name: string, type: string, people: string[], archived = false) {
  await c.query('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)', [chat[key], org, name, type, id.nora, archived]);
  for (const [at, who] of people.entries()) await c.query("INSERT INTO space_members(id,space_id,user_id,joined_at) VALUES($1,$2,$3,now()+$4*interval '1 second')", [randomUUID(), chat[key], id[who], at]);
}
const get = async (who: string, path: string): Promise<any> => {
  const app = new Hono();
  app.use('*', async (context, next) => { context.set('user', { id: id[who], org_id: org, role: 'member' } as never); await next(); });
  app.route('/search', searchRoutes);
  app.route('/spaces', spaceRoutes);
  const response = await app.request(path);
  assert.equal(response.status, 200, path);
  return response.json();
};
const found = async (who: string, q: string) => ((await get(who, `/search?q=${encodeURIComponent(q)}`)).spaces as Array<{ id: string; label: string | null }>)
  .map((space) => [nameOf.get(space.id), space.label]);

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await person('nora', 'Nora Vale');
  await person('riya', 'Riya Sen');
  await person('tom', 'Tom Hale');
  await person('left', 'Lena Gone', 'member', false);
  await person('paused', 'Forge Bot', 'member', true, true);
  await person('added', 'Hidden Bot', 'member', true, true);
  await person('guest', 'Gus Guest', 'guest');
  await person('twin', 'Nora Vale');
  await person('kaitlyn', 'Kaitlyn Park');
  await person('kai', 'Kai', 'member', true, true);
  await person('renamed', 'New Bot', 'member', true, true);
  await room('riya', 'Nora Vale, Riya Sen', 'dm', ['nora', 'riya']);
  await room('left', 'Nora Vale, Lena Gone', 'dm', ['nora', 'left']);
  await room('paused', 'Nora Vale, Forge Bot', 'dm', ['nora', 'paused']);
  await room('group', 'Nora Vale, Riya Sen, Lena Gone', 'group_dm', ['nora', 'riya', 'left']);
  await room('alone', 'Nora Vale', 'dm', ['nora']);
  await room('twin', 'Nora Vale, Nora Vale', 'dm', ['nora', 'twin']);
  await room('old', 'Nora Vale, Tom Hale', 'dm', ['nora', 'tom'], true);
  await room('guests', 'Nora Vale, Gus Guest, Forge Bot', 'group_dm', ['nora', 'guest', 'paused', 'added']);
  await room('kaitlyn', 'Kaitlyn Park, Gus Guest', 'group_dm', ['kaitlyn', 'guest', 'kai']);
  await room('renamed', 'Gus Guest, Old Bot', 'dm', ['guest', 'renamed']);
  await room('titled', 'Garden plans', 'group_dm', ['guest', 'added', 'kai']);
  await room('channel', 'vale-garden', 'public', ['nora']);
  for (const key of ['old', 'channel', 'group']) {
    await c.query('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [randomUUID(), org, chat[key], id.nora, 'Marmalade at nine']);
  }
});

after(async () => {
  await c.query('DELETE FROM messages WHERE org_id=$1', [org]);
  await c.query('DELETE FROM space_members WHERE space_id=ANY($1)', [Object.values(chat)]);
  for (const table of ['spaces', 'agent_employees', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [Object.values(id)]).catch(() => undefined);
  await c.end();
  await closeDb();
});

test('a direct chat is found by the other people in it, also by somebody who left and a paused agent', async () => {
  assert.deepEqual(await found('nora', 'riya'), [['riya', 'Riya Sen'], ['group', 'Riya Sen, Lena Gone']]);
  assert.deepEqual(await found('nora', 'lena'), [['left', 'Lena Gone'], ['group', 'Riya Sen, Lena Gone']]);
  assert.deepEqual(await found('nora', 'forge'), [['paused', 'Forge Bot'], ['guests', 'Gus Guest, Forge Bot, Hidden Bot']]);
  assert.deepEqual(await found('nora', 'tom'), [], 'an archived chat is no result of its own');
});

test('the reader\'s own name finds the channel, the chat with only the reader, and somebody else of that name', async () => {
  assert.deepEqual((await found('nora', 'vale')).sort(), [['alone', 'Nora Vale'], ['channel', null], ['twin', 'Nora Vale']]);
  assert.deepEqual(await found('riya', 'nora'), [['riya', 'Nora Vale'], ['group', 'Nora Vale, Lena Gone']]);
});

test('direct chats do not push out a channel', async () => {
  const extra = Array.from({ length: 6 }, () => randomUUID());
  try {
    for (const key of extra) {
      await c.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'A','dm',$3)", [key, org, id.tom]);
      for (const who of ['tom', 'twin']) await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), key, id[who]]);
    }
    assert.deepEqual((await found('tom', 'vale'))[0], ['channel', null]);
  } finally {
    await c.query('DELETE FROM space_members WHERE space_id=ANY($1)', [extra]);
    await c.query('DELETE FROM spaces WHERE id=ANY($1)', [extra]);
  }
});

test('a found message names its chat, also an archived one', async () => {
  const { messages } = await get('nora', '/search?q=marmalade') as { messages: Array<Record<string, string>> };
  assert.deepEqual(messages.map((row) => [nameOf.get(row.space_id!), row.space_type, row.space_label]).sort(), [
    ['channel', 'public', null], ['group', 'group_dm', 'Riya Sen, Lena Gone'], ['old', 'dm', 'Tom Hale'],
  ]);
});

test('a guest is told no name the chat did not show them', async () => {
  assert.deepEqual(await found('guest', 'nora'), [['guests', 'Nora Vale, Forge Bot']]);
  assert.deepEqual(await found('guest', 'hidden'), []);
  assert.deepEqual(await found('guest', 'kaitlyn'), [['kaitlyn', 'Kaitlyn Park']], 'Kai is no part of the name Kaitlyn');
  const list = await get('guest', '/spaces') as Array<Record<string, any>>;
  const past = (key: string) => list.find((one) => one.id === chat[key])!.past_members;
  assert.deepEqual(past('guests'), [{ id: id.paused, name: 'Forge Bot', left: false }]);
  assert.equal(past('kaitlyn'), undefined);
  for (const hidden of ['added', 'kai', 'renamed']) assert.ok(!JSON.stringify(list).includes(id[hidden]!), `${hidden}: not even an id`);
});

test('a chat of a guest in which they are told of nobody else keeps the names it was made with, or its title', async () => {
  const list = await get('guest', '/spaces') as Array<Record<string, any>>;
  for (const [key, name] of [['renamed', 'Old Bot'], ['titled', 'Garden plans']]) {
    const row = list.find((one) => one.id === chat[key!]);
    assert.deepEqual([row!.member_ids, row!.past_members], [[id.guest], [{ id: `${chat[key!]}:0`, name, left: false }]]);
  }
  assert.deepEqual(await found('guest', 'garden'), [['titled', 'Garden plans']]);
  assert.deepEqual(await found('guest', 'old bot'), [['renamed', 'Old Bot']]);
  assert.deepEqual(await found('guest', 'new bot'), []);
});

test('a guest is not told whether an agent they do not see is paused or gone', async () => {
  const left = async (who: string) => (await get(who, '/spaces') as Array<Record<string, any>>).find((one) => one.id === chat.guests)!
    .past_members.map((one: { name: string; left: boolean }) => [one.name, one.left]).sort();
  await c.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [id.added]);
  try {
    assert.deepEqual(await left('nora'), [['Forge Bot', false], ['Hidden Bot', true]]);
    assert.deepEqual(await left('guest'), [['Forge Bot', false]]);
  } finally {
    await c.query('UPDATE org_members SET is_active = true WHERE user_id = $1', [id.added]);
  }
});

test('the list of chats names the people member_ids leaves out', async () => {
  const rows = new Map((await get('nora', '/spaces') as Array<Record<string, any>>).map((row) => [nameOf.get(row.id), row]));
  assert.deepEqual([rows.get('left')!.member_ids, rows.get('left')!.past_members], [[id.nora], [{ id: id.left, name: 'Lena Gone', left: true }]]);
  assert.deepEqual(rows.get('paused')!.past_members, [{ id: id.paused, name: 'Forge Bot', left: false }]);
  assert.deepEqual([[...rows.get('riya')!.member_ids].sort(), rows.get('riya')!.past_members], [[id.nora, id.riya].sort(), undefined]);
  assert.equal(rows.get('channel')!.member_ids, undefined);
});
