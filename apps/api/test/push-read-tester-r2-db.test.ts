/** Independent spec tests. Copy into apps/api/test of a disposable checkout to run.
 * Deliberately not executed by the blind tester. No production DB fallback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import webpush from 'web-push';
import { Hono } from 'hono';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
test('independent bounded reads and delayed push integration', { skip: !url && 'No safe disposable DEFT_TEST_DATABASE_URL' }, async (t) => {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  const org = randomUUID(), alice = randomUUID(), bob = randomUUID();
  const q = (text: string, values: unknown[] = []) => client.query(text, values);
  const { env } = await import('../src/lib/env.js');
  const { closeDb } = await import('../src/lib/db.js');
  const originalEnv = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: env.VAPID_SUBJECT, PUSH_MESSAGE_PREVIEWS_ENABLED: env.PUSH_MESSAGE_PREVIEWS_ENABLED };
  const hosted = process.env.DEFT_HOSTED;
  let connected = false;
  let lookupMock: { mock: { restore(): void } } | undefined;
  let sendMock: { mock: { restore(): void } } | undefined;
  try {
    await client.connect(); connected = true;
    await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org,'Independent push reader',`reader-${org}`]);
    for (const [id,name] of [[alice,'Aster Example'],[bob,'Briar Example']]) {
      await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id,`${id}@example.test`,name]);
      await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(),org,id]);
    }
    const app = new Hono();
    app.use('*', async (c,next) => {
      c.set('user' as never, { id:bob,org_id:org,email:`${bob}@example.test`,role:'member',sid:`test-${org}` } as never);
      await next();
    });
    app.route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
    app.route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes);
    const post = (path: string, body: unknown = {}) => app.request(path, {
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
    });
    const readRoom = (room: string, through?: unknown) => post(`/api/spaces/${room}/read`, through === undefined ? {} : {through});
    const readThread = (parent: string, through?: unknown) => post(`/api/messages/${parent}/thread-read`, through === undefined ? {} : {through});
    async function room(type = 'private') {
      const id=randomUUID();
      await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id,org,`room-${id}`,type,alice]);
      for (const user of [alice,bob]) await q('INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES($1,$2,$3,NULL)', [randomUUID(),id,user]);
      return id;
    }
    async function message(space: string, timestamp = '2000-01-01 00:00:00.123456', parent: string | null = null) {
      const id=randomUUID();
      await q('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7::timestamp)',
        [id,org,space,alice,'A message that reached the screen',parent,timestamp]);
      return id;
    }
    const { readInChat,sendAttentionDelivery } = await import('../src/lib/web-push.js');
    const source = (id: string, type = 'message') => ({org_id:org,user_id:bob,source_type:type,source_id:id});
    const read = (id: string) => readInChat(source(id));
    async function markerEquals(space: string, id: string, parent?: string) {
      const result = parent
        ? await q('SELECT r.last_read_at=m.created_at AS exact FROM thread_reads r JOIN messages m ON m.id=$1 WHERE r.user_id=$2 AND r.parent_message_id=$3', [id,bob,parent])
        : await q('SELECT r.last_read_at=m.created_at AS exact,r.last_read_message_id=$1 AS same_id FROM space_members r JOIN messages m ON m.id=$1 WHERE r.user_id=$2 AND r.space_id=$3', [id,bob,space]);
      assert.equal(result.rows[0]?.exact,true,'marker must preserve every microsecond');
      if (!parent) assert.equal(result.rows[0]?.same_id,true);
    }
    for (const type of ['private','dm']) await t.test(`${type}: through preserves exact time, excludes next microsecond, and never moves backwards`, async () => {
      const space=await room(type), old=await message(space,'2000-01-01 00:00:00.123455');
      const shown=await message(space), unseen=await message(space,'2000-01-01 00:00:00.123457');
      assert.equal((await readRoom(space,shown)).status,200);
      await markerEquals(space,shown);
      assert.equal(await read(old),true); assert.equal(await read(shown),true); assert.equal(await read(unseen),false);
      assert.equal((await readRoom(space,old)).status,200); await markerEquals(space,shown);
      await Promise.all([readRoom(space,unseen),readRoom(space,old)]); await markerEquals(space,unseen);
    });
    await t.test('thread through is exact and monotonic; room reads never read replies', async () => {
      const space=await room(), parent=await message(space,'1999-01-01');
      const old=await message(space,'2000-01-01 00:00:00.123455',parent);
      const shown=await message(space,undefined,parent), unseen=await message(space,'2000-01-01 00:00:00.123457',parent);
      assert.equal((await readRoom(space)).status,200); assert.equal(await read(shown),false);
      assert.equal((await readThread(parent,shown)).status,200); await markerEquals(space,shown,parent);
      assert.equal(await read(old),true); assert.equal(await read(shown),true); assert.equal(await read(unseen),false);
      assert.equal((await readThread(parent,old)).status,200); await markerEquals(space,shown,parent);
      await Promise.all([readThread(parent,unseen),readThread(parent,old)]); await markerEquals(space,unseen,parent);
    });
    await t.test('room refuses unknown IDs, foreign-room messages, replies and non-string through without changing marker', async () => {
      const space=await room(), shown=await message(space), reply=await message(space,undefined,shown);
      const other=await message(await room());
      assert.equal((await readRoom(space,shown)).status,200);
      for (const bad of [randomUUID(),'',other,reply]) assert.equal((await readRoom(space,bad)).status,404);
      for (const bad of [null,7,false,[],{}]) assert.equal((await readRoom(space,bad)).status,400);
      await markerEquals(space,shown);
    });
    await t.test('thread refuses parent, unrelated replies, room messages and non-string through without changing marker', async () => {
      const space=await room(), parent=await message(space), shown=await message(space,undefined,parent);
      const otherParent=await message(space), otherReply=await message(space,undefined,otherParent);
      const foreignSpace=await room(), foreignParent=await message(foreignSpace);
      const foreignReply=await message(foreignSpace,undefined,foreignParent);
      assert.equal((await readThread(parent,shown)).status,200);
      for (const bad of [randomUUID(),'',parent,otherParent,otherReply,foreignReply]) assert.equal((await readThread(parent,bad)).status,404);
      for (const bad of [null,7,false,[],{}]) assert.equal((await readThread(parent,bad)).status,400);
      await markerEquals(space,shown,parent);
    });
    await t.test('omitting through keeps up-to-now room and thread reads', async () => {
      const space=await room(), parent=await message(space), reply=await message(space,undefined,parent);
      assert.equal((await readRoom(space)).status,200); assert.equal(await read(parent),true); assert.equal(await read(reply),false);
      assert.equal((await readThread(parent)).status,200); assert.equal(await read(reply),true);
      const result=await q('SELECT last_read_at > timestamp \'2001-01-01\' AS current FROM thread_reads WHERE parent_message_id=$1 AND user_id=$2',[parent,bob]);
      assert.equal(result.rows[0].current,true);
    });
    await t.test('native mentions follow their source message and preserve thread isolation', async () => {
      const space=await room(), parent=await message(space), reply=await message(space,undefined,parent);
      const state=randomUUID(), delivery=randomUUID();
      await q("INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash) VALUES($1,$2,'message',$3,'test-hash')",[state,org,reply]);
      await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',[delivery,org,state,bob,alice]);
      await readRoom(space); assert.equal(await readInChat(source(delivery,'native_mention')),false);
      await readThread(parent,reply); assert.equal(await readInChat(source(delivery,'native_mention')),true);
    });

    process.env.DEFT_HOSTED='true';
    const keys=webpush.generateVAPIDKeys();
    Object.assign(env,{VAPID_PUBLIC_KEY:keys.publicKey,VAPID_PRIVATE_KEY:keys.privateKey,VAPID_SUBJECT:'mailto:reader@example.test',PUSH_MESSAGE_PREVIEWS_ENABLED:false});
    await q('UPDATE users SET notification_preferences=$1 WHERE id=$2',[{push:{enabled:true,chat:true}},bob]);
    const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
    const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
    let onLookup: () => Promise<void> = async () => {};
    let onSend: () => Promise<void> = async () => {};
    let sends=0, lookups=0;
    lookupMock=t.mock.method(publicFetchDeps,'lookup',async () => { lookups++; await onLookup(); return [{address:'142.250.1.1',family:4}]; });
    sendMock=t.mock.method(webpush,'sendNotification',async () => { sends++; await onSend(); return {statusCode:201,body:'',headers:{}}; });
    async function device(suffix: string) {
      const sub=protectPushSubscription({endpoint:`https://fcm.googleapis.com/fcm/send/${org}-${suffix}`,p256dh:keys.publicKey,auth:'abcdefghijklmnop'});
      await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [randomUUID(),org,bob,sub.endpoint,sub.endpoint_hash,sub.p256dh,sub.auth]);
    }
    async function queued(id: string, kind='mention') {
      const attention=randomUUID(), delivery=randomUUID();
      await q("INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link) VALUES($1,$2,$3,$4,'needs_you',$5,'message',$6,'Aster mentioned you',$7)",
        [attention,org,bob,kind,`independent-${attention}`,id,'/chat']);
      await q("INSERT INTO attention_deliveries(id,org_id,attention_item_id,user_id,channel) VALUES($1,$2,$3,$4,'push')",[delivery,org,attention,bob]);
      return delivery;
    }
    await device('first');
    await t.test('already-read queued alert is suppressed before device lookup',async () => {
      const space=await room(), id=await message(space), delivery=await queued(id);
      await readRoom(space,id); sends=0; lookups=0;
      assert.deepEqual(await sendAttentionDelivery(delivery),{skipped:true,reason:'read_in_chat'});
      assert.equal(sends,0); assert.equal(lookups,0);
    });
    for (const mode of ['mention','dm','thread']) await t.test(`${mode}: reading during device address lookup suppresses send`,async () => {
      const space=await room(mode==='dm'?'dm':'private'), parent=mode==='thread'?await message(space):null;
      const id=await message(space,undefined,parent), delivery=await queued(id,mode==='dm'?'message':'mention');
      sends=0; lookups=0;
      onLookup=async () => { assert.equal((parent?await readThread(parent,id):await readRoom(space,id)).status,200); };
      try {
        assert.deepEqual(await sendAttentionDelivery(delivery),{skipped:true,reason:'read_in_chat'});
        assert.equal(lookups,1); assert.equal(sends,0);
        const status=await q('SELECT status FROM attention_deliveries WHERE id=$1',[delivery]);
        assert.equal(status.rows[0].status,'suppressed');
      } finally { onLookup=async () => {}; }
    });
    await t.test('reading during first device send prevents the second device send',async () => {
      await device('second');
      const space=await room(), id=await message(space), delivery=await queued(id); sends=0;
      onSend=async () => { assert.equal((await readRoom(space,id)).status,200); };
      try { await sendAttentionDelivery(delivery); assert.equal(sends,1); }
      finally { onSend=async () => {}; }
    });
    await t.test('room-read thread reply and entirely unread DM still send',async () => {
      const space=await room(), parent=await message(space), reply=await message(space,undefined,parent);
      await readRoom(space); sends=0;
      assert.deepEqual(await sendAttentionDelivery(await queued(reply)),{sent:2,failed:0});
      const dm=await room('dm'), id=await message(dm);
      assert.deepEqual(await sendAttentionDelivery(await queued(id,'message')),{sent:2,failed:0}); assert.equal(sends,4);
    });
  } finally {
    lookupMock?.mock.restore(); sendMock?.mock.restore(); Object.assign(env,originalEnv);
    if (hosted===undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED=hosted;
    if (connected) {
      // Every deletion is restricted to this run's org or its two random users.
      await q("DELETE FROM job_queue WHERE data->>'delivery_id' IN (SELECT id FROM attention_deliveries WHERE org_id=$1)",[org]);
      await q('DELETE FROM thread_reads WHERE parent_message_id IN (SELECT id FROM messages WHERE org_id=$1)',[org]);
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)',[org]);
      for (const table of ['job_queue','notifications','web_push_subscriptions','attention_deliveries','attention_events','attention_items','native_mention_deliveries','native_reference_states','messages','spaces','org_members']) {
        await q(`DELETE FROM ${table} WHERE org_id=$1`,[org]);
      }
      await q('DELETE FROM orgs WHERE id=$1',[org]);
      await q('DELETE FROM users WHERE id=ANY($1::text[])',[[alice,bob]]);
      await client.end();
    }
    await closeDb();
  }
});

