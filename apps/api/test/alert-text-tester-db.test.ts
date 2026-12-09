import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test, {before, after} from 'node:test';
import pg from 'pg';
import webpush from 'web-push';
import {Hono} from 'hono';
import {safeTestDatabaseUrl} from './fixtures/safe-test-database.js';
import {env} from '../src/lib/env.js';
import {closeDb} from '../src/lib/db.js';
import {authRoutes} from '../src/routes/auth.js';
import {pushRoutes} from '../src/routes/push.js';
import {authMiddleware} from '../src/middleware/auth.js';
import {createWebSession} from '../src/lib/web-sessions.js';

const url = safeTestDatabaseUrl();
const org = randomUUID(), room = randomUUID(), dm = randomUUID(), secret = randomUUID();
const ana = randomUUID(), ben = randomUUID(), cy = randomUUID(), system = randomUUID();
const people = [ana,ben,cy,system];
let client: pg.Client;
let seeded = false;
const skip = !url;
const q = (sql: string, values: unknown[] = []) => client.query(sql, values);
const original = {VAPID_PUBLIC_KEY:env.VAPID_PUBLIC_KEY,VAPID_PRIVATE_KEY:env.VAPID_PRIVATE_KEY,VAPID_SUBJECT:env.VAPID_SUBJECT,PUSH_MESSAGE_PREVIEWS_ENABLED:env.PUSH_MESSAGE_PREVIEWS_ENABLED};
const app = new Hono();
app.route('/api/auth', authRoutes);
app.use('/api/push/*', authMiddleware);
app.route('/api/push',pushRoutes);
let token = '';
async function request(path: string, body?: unknown) {
  return app.fetch(new Request('http://localhost'+path, {method:body===undefined?'GET':'PATCH',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}));
}
async function patch(body: unknown) {
  const res = await request('/api/auth/me',body), json = await res.json() as any;
  assert.equal(res.status,200,JSON.stringify(json));
  return json.user;
}
async function prefs(user: string, choice: boolean|undefined) {
  await q('UPDATE users SET notification_preferences=$1 WHERE id=$2',[{push:{enabled:true,chat:true,...(choice===undefined?{}:{message_previews:choice})}},user]);
}
async function message(text: string, space=room, author=cy, metadata={}, deleted=false) {
  const id=randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,is_deleted) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,org,space,author,text,metadata,deleted]);
  return id;
}
async function item(user: string, source: string, type='message', kind='mention') {
  const id=randomUUID();
  await q("INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link,priority) VALUES($1,$2,$3,$4,'needs_you',$5,$6,$7,'New alert',$8,'critical')",[id,org,user,kind,'tester:'+id,type,source,'/chat?message='+source]);
  const {db}=await import('../src/lib/db.js');
  const {attentionItems}=await import('@deft/db/schema');
  const {eq}=await import('drizzle-orm');
  const [row]=await db.select().from(attentionItems).where(eq(attentionItems.id,id));
  assert.ok(row);
  return row;
}
function noText(raw: string, canary: string) {
  assert.equal(raw.includes(canary),false,raw);
  assert.equal(decodeURIComponent(raw).includes(canary),false,raw);
  const p=JSON.parse(raw);
  assert.deepEqual(Object.keys(p).sort(),['attention_id','body','tag','title','url']);
  assert.ok(p.body.length>0);
  return p;
}
before(async()=>{
  if(skip)return;
  client=new pg.Client({connectionString:url,connectionTimeoutMillis:3000});
  await client.connect();
  seeded=true;
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)',[org,'Independent alerts','tester-'+org]);
  for(const id of people) {
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,false)',[id,id+'@example.test',id===cy?'Cy Example':'Test colleague',id===system?'system':'human']);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)",[randomUUID(),org,id]);
  }
  token=(await createWebSession({id:ana,org_id:org,email:ana+'@example.test'})).accessToken;
  for(const [id,name,type] of [[room,'planning','private'],[dm,'internal-dm-name','dm'],[secret,'secret','private']]) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)',[id,org,name,type,cy]);
    for(const user of people.filter(u=>id!==secret||u===cy))await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)',[randomUUID(),id,user]);
  }
  const keys=webpush.generateVAPIDKeys();
  Object.assign(env,{VAPID_PUBLIC_KEY:keys.publicKey,VAPID_PRIVATE_KEY:keys.privateKey,VAPID_SUBJECT:'mailto:tester@example.test',PUSH_MESSAGE_PREVIEWS_ENABLED:true});
  const {protectPushSubscription}=await import('../src/lib/push-subscription.js');
  for(const user of [ana,ben]) {
    const sub=protectPushSubscription({endpoint:'https://fcm.googleapis.com/fcm/send/tester-'+user,p256dh:keys.publicKey,auth:'abcdefghijklmnop'});
    await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),org,user,sub.endpoint,sub.endpoint_hash,sub.p256dh,sub.auth]);
  }
});
after(async()=>{
  Object.assign(env,original);
  if(seeded) {
    await q("DELETE FROM job_queue WHERE name='attention-delivery' AND data->>'delivery_id' IN (SELECT id FROM attention_deliveries WHERE org_id=$1)",[org]);
    await q('DELETE FROM web_sessions WHERE org_id=$1',[org]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)',[org]);
    for(const table of ['job_queue','notifications','web_push_subscriptions','attention_deliveries','attention_events','attention_items','messages','spaces','org_members']) await q('DELETE FROM '+table+' WHERE org_id=$1',[org]);
    await q('DELETE FROM orgs WHERE id=$1',[org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])',[people]);
  }
  await client?.end();
  await closeDb();
});
test('absent key stays absent; both boolean choices survive every profile preference writer',async t=>{
  if(skip)return t.skip('Requires disposable DEFT_TEST_DATABASE_URL matching DATABASE_URL');
  const initial=(await q('SELECT notification_preferences FROM users WHERE id=$1',[ana])).rows[0].notification_preferences;
  assert.equal(Object.hasOwn(initial.push??{},'message_previews'),false);
  for(const choice of [false,true]) {
    const baseline=(await patch({notification_preferences:{push:{enabled:true,email:true,tasks:false,quiet_hours:{enabled:true,start:'23:15',end:'06:45'}}}})).notification_preferences;
    const saved=(await patch({notification_preferences:{push:{message_previews:choice}}})).notification_preferences;
    assert.deepEqual(saved,{...baseline,push:{...baseline.push,message_previews:choice}});
    for(const change of [{notification_keywords:['orbit']},{notification_preferences:{keywords:['comet']}},{notification_preferences:{channels:{chat:false}}},{notification_preferences:{push:{quiet_hours:{end:'07:15'}}}},{title:'Test colleague'}]) {
      assert.equal((await patch(change)).notification_preferences.push.message_previews,choice);
      assert.equal((await q('SELECT notification_preferences FROM users WHERE id=$1',[ana])).rows[0].notification_preferences.push.message_previews,choice);
    }
  }
});
test('all JSON non-booleans are rejected atomically without resetting an opt-out',async t=>{
  if(skip)return t.skip('Requires disposable DB');
  await prefs(ana,false);
  const previous=(await q('SELECT notification_preferences,name FROM users WHERE id=$1',[ana])).rows[0];
  for(const invalid of [null,0,1,'false','true',[],{},[false]]) {
    assert.equal((await request('/api/auth/me',{name:'Must never save',notification_preferences:{push:{message_previews:invalid}}})).status,400,JSON.stringify(invalid));
    assert.deepEqual((await q('SELECT notification_preferences,name FROM users WHERE id=$1',[ana])).rows[0],previous);
  }
});
test('status reports workspace capability even when the person opted out',async t=>{
  if(skip)return t.skip('Requires disposable DB');
  await prefs(ana,false);
  try {
    for(const enabled of [false,true]) {
      env.PUSH_MESSAGE_PREVIEWS_ENABLED=enabled;
      const res=await request('/api/push/status');
      assert.equal(res.status,200);
      assert.equal((await res.json() as any).message_previews,enabled);
    }
  } finally {env.PUSH_MESSAGE_PREVIEWS_ENABLED=true;}
});
test('real scheduling preserves per-recipient isolation and honors both post-queue changes and absent defaults',async t=>{
  if(skip)return t.skip('Requires disposable DB');
  const {scheduleAttentionDeliveries,sendAttentionDelivery}=await import('../src/lib/web-push.js');
  const {publicFetchDeps}=await import('../src/lib/public-http-fetch.js');
  t.mock.method(publicFetchDeps,'lookup',async()=>[{address:'142.250.1.1',family:4}]);
  const sent:Array<{endpoint:string;raw:string}>=[];
  t.mock.method(webpush,'sendNotification',async(sub,payload)=>{sent.push({endpoint:sub.endpoint,raw:String(payload)});return {statusCode:201,body:'',headers:{}};});
  for(const [queued,sending] of [[true,false],[false,true],[undefined,undefined]] as const) {
    await prefs(ana,queued);await prefs(ben,undefined);
    const canary='SECRET_'+randomUUID(), source=await message('<p>'+canary+'</p>');
    const deliveries=await scheduleAttentionDeliveries([await item(ana,source),await item(ben,source)]);
    assert.equal(deliveries.length,2,'opting out of text must not disable delivery');
    await prefs(ana,sending);
    for(const delivery of deliveries) {
      assert.deepEqual(await sendAttentionDelivery(delivery.id),{sent:1,failed:0});
      const last=sent.at(-1)!;
      assert.ok(last.endpoint.endsWith(delivery.user_id));
      assert.equal(JSON.parse(last.raw).title,'Cy Example in #planning');
      if(delivery.user_id===ana&&sending===false)noText(last.raw,canary);
      else assert.equal(JSON.parse(last.raw).body,canary);
    }
  }
});
test('hidden DM text retains sender only and every existing unsafe case remains generic',async t=>{
  if(skip)return t.skip('Requires disposable DB');
  const {attentionPushPayload}=await import('../src/lib/web-push.js');
  const canary='PRIVATE_'+randomUUID(), direct=await item(ana,await message(canary,dm));
  assert.equal(noText(await attentionPushPayload(direct,{messageText:false}),canary).title,'Cy Example');
  for(const source of [await message(canary,secret),await message(canary,room,ana),await message(canary,room,system),await message(canary,room,cy,{},true),await message(canary,room,cy,{schema_version:'deft.private_defty_message.v1'}),randomUUID()]) {
    const alert=await item(ana,source);
    for(const messageText of [false,true])assert.equal(noText(await attentionPushPayload(alert,{messageText}),canary).body,'Open Deft to review.');
  }
  const task=await item(ana,randomUUID(),'task','task_assigned');
  assert.equal(JSON.parse(await attentionPushPayload(task,{messageText:false})).body,'Open Deft to review.');
  env.PUSH_MESSAGE_PREVIEWS_ENABLED=false;
  try {
    for(const messageText of [false,true])assert.equal(noText(await attentionPushPayload(direct,{messageText}),canary).body,'Open Deft to review.');
  } finally {env.PUSH_MESSAGE_PREVIEWS_ENABLED=true;}
});
test('opt-out committed during endpoint DNS resolution is honored before transmission',async t=>{
  if(skip)return t.skip('Requires disposable DB');
  const {scheduleAttentionDelivery,sendAttentionDelivery}=await import('../src/lib/web-push.js');
  const {publicFetchDeps}=await import('../src/lib/public-http-fetch.js');
  await prefs(ana,true);
  const canary='LATE_OPT_OUT_'+randomUUID();
  const delivery=await scheduleAttentionDelivery(await item(ana,await message(canary)));
  assert.ok(delivery);
  let changed=false, captured='';
  t.mock.method(publicFetchDeps,'lookup',async()=>{
    await prefs(ana,false);changed=true;
    return [{address:'142.250.1.1',family:4}];
  });
  t.mock.method(webpush,'sendNotification',async(_sub,payload)=>{assert.equal(changed,true);captured=String(payload);return {statusCode:201,body:'',headers:{}};});
  assert.deepEqual(await sendAttentionDelivery(delivery.id),{sent:1,failed:0});
  assert.ok(captured);
  assert.equal(noText(captured,canary).title,'Cy Example in #planning');
});

