/**
 * Per-channel notifications (All / Mentions only / Mute) and @all / @here.
 * Made-up people throughout.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/chat-broadcast-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { broadcastMentionRecipients } from '../src/lib/chat-broadcast.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const people = {
  Owen: 'owner', Mia: 'member', Max: 'member', Mo: 'member', Dana: 'member', Gwen: 'guest', Oli: 'member', Ivy: 'member', Bot: 'member',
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

/** Who got a notice for a message. */
async function told(messageId: string): Promise<Name[]> {
  const { rows } = await client!.query(`SELECT user_id FROM notifications WHERE org_id=$1 AND metadata->>'message_id'=$2`, [orgId, messageId]);
  const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name as Name]));
  return rows.map((row) => byId.get(row.user_id)!).sort();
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
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Harbor Lane', `harbor-lane-${orgId}`]);
  for (const [name, role] of Object.entries(people) as Array<[Name, string]>) {
    const agent = name === 'Bot';
    await q('INSERT INTO users(id,email,name,kind,is_agent,status_text) VALUES($1,$2,$3,$4,$5,$6)',
      [ids[name], `${ids[name]}@example.test`, name, agent ? 'agent' : 'human', agent, name === 'Dana' ? 'Do Not Disturb' : null]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, ids[name], role]);
  }
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [space, orgId, 'ops', 'public', ids.Owen]);
  for (const id of Object.values(ids)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, id]);
  app = new Hono()
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes)
    .route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  seeded = true;
  // Everyone but Max and Owen chose "Mentions only"; Mo muted the channel.
  for (const name of ['Mia', 'Mo', 'Dana', 'Gwen', 'Oli', 'Ivy', 'Bot'] as const) await setLevel(name, 'mentions');
  assert.equal((await call('Mo', 'PATCH', `/api/spaces/${space}/mute`, { muted: true })).status, 200);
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

const expectedAll = ['Dana','Gwen','Ivy','Max','Mia','Oli'];
test("HTTP blockquote indented code",async(t)=>{if(unavailable)return t.skip(unavailable); assert.deepEqual(await told(await post('Owen',">     @here")),["Max"]);});
test("HTTP quoted closing code attribute",async(t)=>{if(unavailable)return t.skip(unavailable); assert.deepEqual(await told(await post('Owen',"<code title=\"</code>\">@all</code>")),["Max"]);});
test("HTTP quoted closing pre attribute",async(t)=>{if(unavailable)return t.skip(unavailable); assert.deepEqual(await told(await post('Owen',"<pre title=\"</pre>\">@here</pre>")),["Max"]);});
test("HTTP CRLF tilde fence outside ping",async(t)=>{if(unavailable)return t.skip(unavailable); assert.deepEqual(await told(await post('Owen',"~~~js\r\n@here\r\n~~~\r\n@all")),["Dana","Gwen","Ivy","Max","Mia","Oli"]);});

test('HTTP mixed case legacy broadcasts exclude mute and agents, not Do Not Disturb',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 assert.deepEqual(await told(await post('Owen','<@ChAnNeL|Everyone> @ALL')),expectedAll);
});
test('HTTP inactive recipient excluded even when online',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 await client!.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2',[orgId,ids.Mia]);
 try {
 assert.equal((await broadcastMentionRecipients(orgId,space,ids.Owen,'@here',()=> 'online')).has(ids.Mia),false);
 assert.deepEqual(await told(await post('Owen','@all')),['Dana','Gwen','Ivy','Max','Oli']);
 }finally{await client!.query('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2',[orgId,ids.Mia]);}
});
test('HTTP inactive sender cannot promote',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 await client!.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2',[orgId,ids.Owen]);
 try { assert.deepEqual(await told(await post('Owen','@all')),['Max']); }
 finally{await client!.query('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2',[orgId,ids.Owen]);}
});
test('HTTP thread broadcast never reaches uninvolved mentions-only members',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 const parent=await post('Owen','Root');
 assert.deepEqual(await told(await post('Owen','<@ALL|Everyone> @here @channel',parent)),[]);
});
test('HTTP guest and agent senders cannot promote mentions-only humans',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 for(const actor of ['Gwen','Bot'] as const) assert.deepEqual(await told(await post(actor,'<@ALL|Everyone>')),['Max','Owen']);
});
test('HTTP reserved group handles never resolve in a thread',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 const groups=['here','all','channel'].map(handle=>({handle,id:randomUUID()}));
 try {
 for(const g of groups){
 await client!.query('INSERT INTO user_groups(id,org_id,name,handle,created_by) VALUES($1,$2,$3,$4,$5)',[g.id,orgId,'Reserved '+g.handle,g.handle,ids.Owen]);
 await client!.query('INSERT INTO user_group_members(id,group_id,user_id) VALUES($1,$2,$3)',[randomUUID(),g.id,ids.Mia]);
 }
 const parent=await post('Owen','Group root');
 for(const content of ['@here @all @channel','@HERE @ALL @CHANNEL','<@ALL|Everyone>']){
 const id=await post('Owen',content,parent);
 const rows=await client!.query("SELECT id FROM notifications WHERE org_id=$1 AND user_id=$2 AND (metadata->>'message_id'=$3 OR link LIKE $4)",[orgId,ids.Mia,id,'%'+id+'%']);
 assert.equal(rows.rows.length,0,content);
 }
 }finally{
 await client!.query('DELETE FROM user_group_members WHERE group_id=ANY($1::text[])',[groups.map(g=>g.id)]);
 await client!.query('DELETE FROM user_groups WHERE id=ANY($1::text[])',[groups.map(g=>g.id)]);
 }
});
test('HTTP ordinary group mentions still work',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 const group=randomUUID();
 try{
 await client!.query('INSERT INTO user_groups(id,org_id,name,handle,created_by) VALUES($1,$2,$3,$4,$5)',[group,orgId,'Cobalt Crew','cobalt-crew',ids.Owen]);
 await client!.query('INSERT INTO user_group_members(id,group_id,user_id) VALUES($1,$2,$3)',[randomUUID(),group,ids.Mia]);
 const parent=await post('Owen','Ordinary group root');
 const id=await post('Owen','@cobalt-crew please review',parent);
 const rows=await client!.query("SELECT id FROM notifications WHERE org_id=$1 AND user_id=$2 AND (metadata->>'message_id'=$3 OR link LIKE $4)",[orgId,ids.Mia,id,'%'+id+'%']);
 assert.equal(rows.rows.length,1);
 }finally{
 await client!.query('DELETE FROM user_group_members WHERE group_id=$1',[group]);
 await client!.query('DELETE FROM user_groups WHERE id=$1',[group]);
 }
});
test('HTTP preferences are caller-specific and survive unmute',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 const mine=async(actor:Name)=>(await call(actor,'GET','/api/spaces')).json.find((r:any)=>r.id===space);
 assert.equal((await mine('Mia')).notification_level,'mentions');
 assert.equal((await mine('Max')).notification_level,'all');
 await call('Mia','PATCH','/api/spaces/'+space+'/mute',{muted:false});
 assert.equal((await mine('Mia')).notification_level,'mentions');
 await setLevel('Mia','nothing');
 try{
 assert.equal((await mine('Mia')).notification_level,'nothing');
 assert.deepEqual(await told(await post('Owen','@all')),['Dana','Gwen','Ivy','Max','Oli']);
 await call('Mia','PATCH','/api/spaces/'+space+'/mute',{muted:false});
 assert.equal((await mine('Mia')).notification_level,'all');
 }finally{await setLevel('Mia','mentions');}
});
test('HTTP outside-space sender is rejected',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2',[space,ids.Mia]);
 try{const result=await call('Mia','POST','/api/messages/'+space,{content:'@all'});assert.equal(result.status,403,result.text);}
 finally{await client!.query('INSERT INTO space_members(id,space_id,user_id,notification_level) VALUES($1,$2,$3,$4)',[randomUUID(),space,ids.Mia,'mentions']);}
});
test('recipient lookup cannot cross org boundary',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 assert.equal((await broadcastMentionRecipients(randomUUID(),space,ids.Owen,'@all')).size,0);
});
test('here promotes online only, excludes idle and offline',async(t)=>{
 if(unavailable)return t.skip(unavailable);
 const actual=await broadcastMentionRecipients(orgId,space,ids.Owen,'@HeRe',(_o,u)=>u===ids.Mia?'online':u===ids.Ivy?'idle':'offline');
 assert.deepEqual([...actual],[ids.Mia]);
});





