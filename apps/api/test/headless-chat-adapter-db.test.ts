import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, mock, test, type TestContext } from 'node:test';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@deft/db/schema';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  agentEmployees, jobQueue, mcpTokens, messages, nativeCreateRequests, orgMembers, orgs, spaceMembers, spaces, users,
  appPrivateDeftySeals, oauthAccessTokens, oauthGrants, userGroupMembers, userGroups,
} from '@deft/db/schema';
import { db, type DbTransaction } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { mcpResourceUrl } from '../src/lib/public-url.js';
import { sha256 } from '../src/lib/oauth-mcp.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
import { planDeftyWake, resolveMentionedUserIds } from '../src/lib/defty-wake.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { issuePersonalMcpToken, resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { wasReplayed, writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';

let orgId:string, userId:string, room:string, employee:string, employeeUser:string;
let secondEmployee:string, secondUser:string, group:string, dm:string;
let ctx: HumanToolContext;
const extraUsers:string[] = [];
beforeEach(async () => {
  [orgId,userId,room,employee,employeeUser,secondEmployee,secondUser,group,dm] =
    [randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID()];
  await db.insert(orgs).values({id:orgId, name:'Chat test', slug:'chat-' + orgId});
  await db.insert(users).values({id:userId, name:'Writer', email:userId + '@example.invalid', kind:'human'});
  await db.insert(orgMembers).values({org_id:orgId, user_id:userId, role:'member'});
  await db.insert(spaces).values({id:room, org_id:orgId, name:'Chat', type:'private', created_by:userId});
  await db.insert(spaceMembers).values({space_id:room, user_id:userId});
  await db.insert(users).values({id:employeeUser, name:'Robin', email:employeeUser+'@example.invalid', kind:'agent', is_agent:true});
  await db.insert(orgMembers).values({org_id:orgId, user_id:employeeUser, role:'member'});
  await db.insert(agentEmployees).values({
    id:employee, org_id:orgId, user_id:employeeUser, name:'Robin', slug:'robin-'+orgId.slice(0,8),
    role:'custom', system_prompt:'Test.', expertise_description:'Test.', created_by:userId,
    is_active:true, is_byoa:true, runtime_kind:'custom_mcp', wake_mode:'manual',
    starter_prompts:[], disabled_tools:[], space_ids:[], project_ids:[], trust_level:'conservative',
  });
  await db.insert(users).values({id:secondUser,name:'Taylor',email:secondUser+'@example.invalid',kind:'agent',is_agent:true});
  await db.insert(orgMembers).values({org_id:orgId,user_id:secondUser,role:'member'});
  await db.insert(agentEmployees).values({
    id:secondEmployee,org_id:orgId,user_id:secondUser,name:'Taylor',slug:'taylor-'+orgId.slice(0,8),
    role:'custom',system_prompt:'Test.',expertise_description:'Test.',created_by:userId,
    is_active:true,is_byoa:true,runtime_kind:'custom_mcp',wake_mode:'manual',
    starter_prompts:[],disabled_tools:[],space_ids:[],project_ids:[],trust_level:'conservative',
  });
  await db.insert(userGroups).values({id:group,org_id:orgId,name:'Crew',handle:'crew',created_by:userId});
  await db.insert(userGroupMembers).values([employeeUser,secondUser].map(user_id => ({group_id:group,user_id})));
  await db.insert(spaces).values({id:dm,org_id:orgId,name:'Direct',type:'dm',created_by:userId});
  await db.insert(spaceMembers).values([userId,employeeUser].map(user_id => ({space_id:dm,user_id})));
  const issued = await issuePersonalMcpToken({orgId,userId,createdBy:userId,name:'Chat',
    scopes:['read:messages','write:messages']});
  const principal = await resolveMcpPrincipal(issued.raw);
  assert.equal(principal.kind, 'human');
  ctx = {...principal,principal_kind:principal.kind};
});

afterEach(async () => {
  await db.delete(oauthAccessTokens).where(eq(oauthAccessTokens.org_id,orgId));
  await db.delete(oauthGrants).where(eq(oauthGrants.org_id,orgId));
  await db.delete(jobQueue).where(eq(jobQueue.org_id, orgId));
  await db.delete(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
  await db.delete(messages).where(eq(messages.org_id, orgId));
  await db.delete(spaceMembers).where(inArray(spaceMembers.space_id,
    db.select({id:spaces.id}).from(spaces).where(eq(spaces.org_id,orgId))));
  await db.delete(userGroupMembers).where(eq(userGroupMembers.group_id,group));
  await db.delete(userGroups).where(eq(userGroups.id,group));
  await db.delete(spaces).where(eq(spaces.org_id, orgId));
  await db.delete(mcpTokens).where(eq(mcpTokens.org_id, orgId));
  await db.delete(agentEmployees).where(eq(agentEmployees.org_id, orgId));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(orgs).where(eq(orgs.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
  await db.delete(users).where(eq(users.id, employeeUser));
  await db.delete(users).where(eq(users.id, secondUser));
  for (const id of extraUsers.splice(0)) await db.delete(users).where(eq(users.id,id));
});

const rows = (content: string) => db.select({id:messages.id}).from(messages)
  .where(and(eq(messages.org_id, orgId), eq(messages.content, content)));

for (const [operation, call] of [['message_post', humanMessagePost], ['send_message', humanSendMessage]] as const) {
  test(operation + ' keeps intentional repeats and refuses uncertain history', async () => {
    const input = {space_id:room,content:'x'.repeat(9999) + (operation === 'message_post' ? 'a' : 'b')};
    const denied = await call({...input,content:input.content+'!'},ctx);
    assert.equal(denied.isError,true);
    const key = randomUUID();
    const held = await call({...input,idempotency_key:key},ctx);
    assert.match(held.content[0]!.text,/UNKNOWN_COMPLETION/);
    assert.equal((await rows(input.content)).length,0);
    const results = await Promise.all([call(input,ctx),call(input,ctx)]);
    for (const result of results) {
      assert.equal(result.isError,false);
      assert.equal(JSON.parse(result.content[0]!.text).content,input.content);
    }
    assert.equal((await rows(input.content)).length,2);
  });

  test(operation + ' reprojects a committed receipt, including after loss of access', async () => {
    const input = {space_id:room,content:randomUUID()};
    const key = randomUUID();
    const args = {...input,idempotency_key:key};
    const intent = mcpIntent(createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest(),
      writeScope(operation,key,ctx),input);
    // Seed a previously committed native receipt, never a legacy absence claim.
    const id = randomUUID();
    await db.transaction(async tx => {
      await tx.insert(messages).values({id,org_id:orgId,user_id:userId,...input});
      await tx.insert(nativeCreateRequests).values({...intent,resource_id:id});
    });
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'native-create:' + intent.id}, 0))`);
      for (const content of [input.content,'different']) {
        assert.match((await call({...args,content},ctx)).content[0]!.text,/INTENT_BUSY/);
      }
    });
    const replay = await call(args,ctx);
    assert.ok(wasReplayed(replay));
    assert.equal(JSON.parse(replay.content[0]!.text).id,id);
    assert.match((await call({...args,content:'different'},ctx)).content[0]!.text,/IDEMPOTENCY_CONFLICT/);
    await db.update(messages).set({content:'Edited'}).where(eq(messages.id,id));
    assert.equal(JSON.parse((await call(args,ctx)).content[0]!.text).content,'Edited');
    assert.deepEqual(JSON.parse((await call(args,{...ctx,scopes:['write:messages']})).content[0]!.text),{id});
    await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id,room),eq(spaceMembers.user_id,userId)));
    try {
      const hidden = await call(args,ctx);
      assert.equal(hidden.isError,true);
      assert.doesNotMatch(hidden.content[0]!.text,/Edited/);
    } finally {
      await db.insert(spaceMembers).values({space_id:room,user_id:userId});
    }
    await db.update(messages).set({is_deleted:true}).where(and(eq(messages.org_id,orgId),eq(messages.id,id)));
    const beforeJobs = await jobs();
    assert.equal((await call(args,ctx)).isError,true);
    assert.equal((await rows(input.content)).length,0);
    const original = await db.select({content:messages.content,deleted:messages.is_deleted}).from(messages)
      .where(and(eq(messages.org_id,orgId),eq(messages.id,id)));
    assert.deepEqual(original,[{content:'Edited',deleted:true}]);
    const receipt = await db.select({resource:nativeCreateRequests.resource_id,hash:nativeCreateRequests.request_hash})
      .from(nativeCreateRequests).where(and(eq(nativeCreateRequests.org_id,orgId),eq(nativeCreateRequests.id,intent.id)));
    assert.deepEqual(receipt,[{resource:id,hash:intent.request_hash}]);
    assert.deepEqual(await jobs(),beforeJobs);
  });
}

const jobs = () => db.select({id:jobQueue.id}).from(jobQueue).where(eq(jobQueue.org_id,orgId)).orderBy(jobQueue.id);
const deliveries = () => db.select({data:jobQueue.data}).from(jobQueue)
  .where(and(eq(jobQueue.org_id,orgId),eq(jobQueue.name,'agent-employee-message'))).orderBy(jobQueue.id);

test('a private mention wakes only a current employee member and a reply uses the root', async () => {
  const content = '@robin please review';
  const first = await humanMessagePost({space_id:room,content},ctx);
  const parent = JSON.parse(first.content[0]!.text);
  assert.ok(parent.content.includes('<@'+employeeUser+'|'));
  assert.equal((await deliveries()).length,0);
  await db.insert(spaceMembers).values({space_id:room,user_id:employeeUser});
  const reply = await humanSendMessage({target:{thread_id:parent.id},content},ctx);
  const posted = JSON.parse(reply.content[0]!.text);
  assert.equal(posted.parent_id,parent.id);
  const jobs = await deliveries();
  assert.equal(jobs.length,1);
  assert.ok(jobs[0]!.data && typeof jobs[0]!.data === 'object');
  assert.deepEqual(jobs[0]!.data,{messageId:posted.id,spaceId:room,orgId,employeeId:employee,isDM:false});
});

test('failure before commit leaves no post or employee delivery', async t => {
  await db.insert(spaceMembers).values({space_id:room,user_id:employeeUser});
  const content = '<@'+employeeUser+'|Robin> '+randomUUID();
  const beforeJobs = await deliveries();
  const transact = db.transaction.bind(db);
  let injected = false;
  t.mock.method(db,'transaction', (fn: (tx:DbTransaction) => Promise<unknown>) => transact(async tx => {
    const result = await fn(tx);
    const [post] = await tx.select({id:messages.id}).from(messages)
      .where(and(eq(messages.org_id,orgId),eq(messages.content,content)));
    if (post) {
      const staged = await tx.select().from(jobQueue).where(and(eq(jobQueue.org_id,orgId),
        eq(jobQueue.name,'agent-employee-message'),sql`${jobQueue.data}->>'messageId' = ${post.id}`));
      assert.equal(staged.length,1);
      injected = true;
      throw new Error('simulated transaction failure');
    }
    return result;
  }));
  const result = await humanMessagePost({space_id:room,content},ctx).catch(() => null);
  assert.ok(injected);
  assert.ok(!result || result.isError);
  assert.equal((await rows(content)).length,0);
  assert.deepEqual(await deliveries(),beforeJobs);
});

// Keep the writer open until PostgreSQL confirms that the other session is
// waiting on its room lock. A delay alone cannot establish this ordering.
async function behindRoomLock<T>(spaceId: string, change: (tx:DbTransaction) => Promise<void>, send: () => Promise<T>,
  lockSource: 'room' | 'participant-trigger' | 'actor' = 'room', tenant = orgId,
  options: {expiry?:number;rollback?:boolean;timeout?:boolean;pair?:boolean;advisory?:boolean;
    whileBlocked?:(phase:string)=>Promise<void>} = {}) {
  let pending: Promise<{value:T} | {error:unknown}> | undefined;
  let blocked = false;
  let settled = false;
  let senderPid:number | undefined, phase = '', crossedExpiry = false;
  const pairPhases = new Map<number,string>();
  const rollback = new Error('competing writer rolled back');
  const original = pg.Client.prototype.query;
  const probe = mock.method(pg.Client.prototype,'query',function(this:pg.Client,...args:unknown[]) {
    const text = (args[0] as {text?:string})?.text;
    const response = Reflect.apply(original,this,args);
    if (!text || !pending || !/for (share|update)|pg_advisory_xact_lock/i.test(text)) return response;
    senderPid = (this as pg.Client & {processID:number}).processID;
    if (options.pair) pairPhases.set(senderPid,text);
    phase = text;
    const expiry = options.expiry;
    if (!expiry || !text.includes(options.advisory ? 'pg_advisory_xact_lock' : 'for update of "spaces"')) return response;
    // Resume the real room statement first. Hold the sender after acquisition,
    // outside the lock timeout, and prove the clock crossed expiry on this PID.
    return Promise.resolve(response).then(async result => {
      const now = async () => Number((await this.query('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms')).rows[0].ms);
      const acquired = await now();
      assert.ok(blocked && acquired < expiry,'observed lock must precede expiry');
      await delay(Math.ceil(expiry-acquired)+20);
      crossedExpiry = await now() >= expiry;
      return result;
    });
  });
  try {
  await db.transaction(async tx => {
    if (lockSource === 'room') {
      await tx.select({id:spaces.id}).from(spaces)
        .where(and(eq(spaces.org_id,tenant),eq(spaces.id,spaceId))).for('update');
    }
    await change(tx);
    pending = send().then(value => ({value}), (error:unknown) => ({error})).finally(() => { settled = true; });
    const deadline = Date.now()+10000;
    while (!settled && Date.now()<deadline) {
      await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
      if (!senderPid) { await delay(10); continue; }
      if (options.pair) {
        const holder = [...pairPhases].find(([,s]) => s.includes('from "users"') && s.includes('for share'));
        const waiter = [...pairPhases].find(([,s]) => s.includes('pg_advisory_xact_lock'));
        if (holder && waiter && holder[0] !== waiter[0]) {
          const edges = await tx.execute(sql`SELECT 1 WHERE
            pg_backend_pid()=ANY(pg_blocking_pids(${holder[0]}))
            AND ${holder[0]}=ANY(pg_blocking_pids(${waiter[0]}))`);
          if (edges.rows.length) { blocked = true; break; }
        }
        await delay(10);
        continue;
      }
      const wait = await tx.execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE pid=${senderPid} AND datname=current_database() AND wait_event_type='Lock'
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
      if (wait.rows.length) {
        blocked = true;
        if (options.expiry && !options.advisory) assert.match(phase,/for update of "spaces"/);
        if (options.advisory) assert.match(phase,/pg_advisory_xact_lock/);
        await options.whileBlocked?.(phase);
        if (options.timeout) await pending;
        if (options.rollback) throw rollback;
        break;
      }
      await delay(20);
    }
  }).catch(error => { if (error !== rollback) throw error; });
  const result = await pending!;
  if ('error' in result) throw result.error;
  if (options.expiry) assert.ok(crossedExpiry,'observed expiry after acquiring room');
  assert.ok(blocked,'delivery must wait for the competing writer');
  return result.value;
  } finally { probe.mock.restore(); }
}

test('production participant and message guards serialize a third member against send and replay', async t => {
  const guards = await db.execute(sql`SELECT tgname FROM pg_trigger WHERE tgenabled IN ('O','A') AND
    ((tgrelid='space_members'::regclass AND tgname='app_private_defty_participant_guard') OR
     (tgrelid='messages'::regclass AND tgname='app_private_defty_message_guard'))`);
  assert.equal(guards.rows.length,2);
  const input = {user_id:' '+employeeUser+' ',content:randomUUID()};
  const key = randomUUID(), id = randomUUID();
  const intent = mcpIntent(createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest(),
    writeScope('send_message',key,ctx),input);
  await db.transaction(async tx => {
    await tx.insert(messages).values({id,org_id:orgId,user_id:userId,space_id:dm,content:input.content});
    await tx.insert(nativeCreateRequests).values({...intent,resource_id:id});
  });
  const replay = () => humanSendMessage({...input,idempotency_key:key},ctx);
  assert.equal(JSON.parse((await replay()).content[0]!.text).target_user_id,employeeUser);
  for (const actor of ['user','employee']) {
    for (const call of [replay,() => humanMessagePost({space_id:dm,content:randomUUID()},ctx)]) {
      const result = await behindRoomLock(dm,async tx => {
        if (actor === 'user') await tx.update(users).set({name:'Robin'}).where(eq(users.id,employeeUser));
        else await tx.update(agentEmployees).set({last_mcp_call_at:new Date()})
          .where(and(eq(agentEmployees.org_id,orgId),eq(agentEmployees.id,employee)));
      },call,'actor');
      assert.equal(result.isError,false,result.content[0]!.text);
      assert.equal(wasReplayed(result),call === replay);
      const reverse = await childFirst(t,async tx => {
        if (actor === 'user') await tx.update(users).set({name:'Robin'}).where(eq(users.id,employeeUser));
        else await tx.update(agentEmployees).set({last_mcp_call_at:new Date()})
          .where(and(eq(agentEmployees.org_id,orgId),eq(agentEmployees.id,employee)));
      },call);
      assert.equal(reverse.isError,false,reverse.content[0]!.text);
      assert.equal(wasReplayed(reverse),call === replay);
    }
  }
  for (const call of [() => humanSendMessage({space_id:dm,content:input.content},ctx),
    () => humanMessagePost({space_id:dm,content:input.content},ctx), () => humanSendMessage(input,ctx),replay]) {
    const beforeJobs = await jobs();
    try {
      const refused = await behindRoomLock(dm,async tx => {
        await tx.insert(spaceMembers).values({space_id:dm,user_id:secondUser});
      },call,'participant-trigger');
      assert.equal(refused.isError,true);
      assert.ok(!refused.content[0]!.text.includes(input.content));
      assert.deepEqual(await rows(input.content),[{id}]);
      assert.deepEqual(await jobs(),beforeJobs);
    } finally {
      await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,secondUser)));
    }
  }
});

test('guest DM creation requires a shared space and never returns the peer email',async () => {
  await db.update(orgMembers).set({role:'guest'}).where(and(eq(orgMembers.org_id,orgId),eq(orgMembers.user_id,userId)));
  const guest:HumanToolContext = {...ctx,role:'guest'};
  const input = {user_id:secondUser,content:randomUUID()};
  const peerRooms = () => db.select({id:spaces.id}).from(spaces).innerJoin(spaceMembers,eq(spaceMembers.space_id,spaces.id))
    .where(and(eq(spaces.org_id,orgId),eq(spaces.type,'dm'),eq(spaceMembers.user_id,secondUser)));
  assert.equal((await humanSendMessage(input,guest)).isError,true);
  assert.deepEqual(await peerRooms(),[]);
  await db.insert(spaceMembers).values({space_id:room,user_id:secondUser});
  const created = await humanSendMessage(input,guest);
  assert.equal(created.isError,false,created.content[0]!.text);
  assert.equal(JSON.parse(created.content[0]!.text).target_user_email,null);
  assert.equal((await peerRooms()).length,1);
  assert.equal((await rows(input.content)).length,1);
});

test('opposite new personal sends share one DM across a profile change',async () => {
  const peer = randomUUID();
  await db.insert(users).values({id:peer,name:'Peer',email:peer+'@example.invalid',kind:'human'});
  try {
    await db.insert(orgMembers).values({org_id:orgId,user_id:peer,role:'member'});
    const issued = await issuePersonalMcpToken({orgId,userId:peer,createdBy:peer,name:'Peer',scopes:['read:messages','write:messages']});
    const principal = await resolveMcpPrincipal(issued.raw);
    assert.equal(principal.kind,'human');
    const other:HumanToolContext = {...principal,principal_kind:principal.kind};
    const content = randomUUID();
    const result = await behindRoomLock(room,async tx => {
      await tx.update(users).set({name:'Updated peer'}).where(eq(users.id,peer));
    },() => Promise.all([humanSendMessage({user_id:peer,content},ctx),
      humanSendMessage({user_id:userId,content},other)]),'actor',orgId,{pair:true});
    for (const response of result) assert.equal(response.isError,false,response.content[0]!.text);
    const posted = await db.select({space:messages.space_id,user:messages.user_id}).from(messages)
      .where(and(eq(messages.org_id,orgId),eq(messages.content,content)));
    assert.deepEqual(posted.map(row => row.user).sort(),[peer,userId].sort());
    assert.equal(posted[0]!.space,posted[1]!.space);
    const rooms = await db.select({id:spaces.id}).from(spaces).innerJoin(spaceMembers,eq(spaceMembers.space_id,spaces.id))
      .where(and(eq(spaces.org_id,orgId),eq(spaces.type,'dm'),eq(spaceMembers.user_id,peer)));
    assert.deepEqual(rooms,[{id:posted[0]!.space}]);
  } finally {
    // The normal afterEach cleanup removes this user's dependent rows first.
    extraUsers.push(peer);
  }
});

test('Web snapshot timing: locked group removal and restoration change MCP wakes, explicit mentions survive',async () => {
  const {userId:system,employeeId} = await ensureDeftyEmployee(orgId);
  assert.deepEqual(await db.select({runtime:agentEmployees.runtime_kind,deleted:agentEmployees.is_deleted,
    byoa:agentEmployees.is_byoa}).from(agentEmployees).where(and(eq(agentEmployees.org_id,orgId),
    eq(agentEmployees.id,employeeId),eq(agentEmployees.user_id,system))),
    [{runtime:'defty_system',deleted:true,byoa:false}]);
  await db.update(orgs).set({ai_config:{ollama_url:'http://localhost:11434'}}).where(eq(orgs.id,orgId));
  const member = {group_id:group,user_id:system};
  await db.insert(userGroupMembers).values(member);
  for (const [restore,explicit] of [[false,false],[true,false],[false,true]] as const) {
    const content = '@crew '+(explicit ? '<@'+system+'|Defty> ' : '')+randomUUID();
    const web = await planDeftyWake({orgId,userId,spaceId:room,content,
      mentionedUserIds:await resolveMentionedUserIds(content,orgId)});
    assert.equal(web.explicit,!restore || explicit);
    const result = await behindRoomLock(room,async tx => {
      if (restore) await tx.insert(userGroupMembers).values(member);
      else await tx.delete(userGroupMembers).where(and(eq(userGroupMembers.group_id,group),eq(userGroupMembers.user_id,system)));
    },() => humanMessagePost({space_id:room,content},ctx),'room',orgId,{
      whileBlocked:async phase => { assert.match(phase,/for update of "spaces"/); },
    });
    assert.equal(result.isError,false,result.content[0]!.text);
    const posted = await rows(content);
    assert.equal(posted.length,1);
    const id = posted[0]!.id;
    const queued = await db.select({key:jobQueue.dedupe_key}).from(jobQueue)
      .where(and(eq(jobQueue.org_id,orgId),eq(jobQueue.dedupe_key,'agent-reply:'+id)));
    assert.equal(queued.length,Number(restore || explicit));
  }
});

test('Web snapshot timing: direct Defty membership must survive the lock and a restored peer wakes once',async t => {
  const {userId:system} = await ensureDeftyEmployee(orgId);
  await db.update(orgs).set({ai_config:{ollama_url:'http://localhost:11434'}}).where(eq(orgs.id,orgId));
  const peer = {space_id:dm,user_id:system};
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,employeeUser)));
  await db.insert(spaceMembers).values(peer);
  const remove = (tx:DbTransaction) => tx.delete(spaceMembers)
    .where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,system)));
  const content = randomUUID();
  const denied = await behindRoomLock(dm,async tx => { await remove(tx); },
    () => humanMessagePost({space_id:dm,content},ctx));
  assert.match(denied.content[0]!.text,/FORBIDDEN/);
  assert.deepEqual(await rows(content),[]);
  assert.deepEqual(await jobs(),[]);
  await db.insert(spaceMembers).values(peer);
  const transaction = db.transaction.bind(db);
  let intercepted = false;
  const gate = t.mock.method(db,'transaction',(fn:(tx:DbTransaction)=>Promise<unknown>) =>
    transaction(async tx => {
      assert.equal(intercepted,false);
      intercepted = true;
      // The checked peer disappears on a second connection between preflight
      // and delivery. Web samples the gap. Restore before MCP locks the room.
      await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,system)));
      const web = await planDeftyWake({orgId,userId,spaceId:dm,content,mentionedUserIds:[]});
      assert.equal(web.explicit,false);
      await db.insert(spaceMembers).values(peer);
      return fn(tx);
    }));
  try {
    const sent = await humanMessagePost({space_id:dm,content},ctx);
    assert.ok(intercepted);
    assert.equal(sent.isError,false,sent.content[0]!.text);
    const id = JSON.parse(sent.content[0]!.text).id;
    assert.deepEqual(await db.select({key:jobQueue.dedupe_key}).from(jobQueue)
      .where(eq(jobQueue.org_id,orgId)),[{key:'agent-reply:'+id}]);
  } finally { gate.mock.restore(); }
});

test('room type drift after preflight cannot publish under a different wake rule',async () => {
  const content = randomUUID();
  const denied = await behindRoomLock(dm,async tx => {
    await tx.update(spaces).set({type:'agent_conversation'}).where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
  },() => humanSendMessage({space_id:dm,content},ctx));
  assert.match(denied.content[0]!.text,/FORBIDDEN/);
  assert.deepEqual(await rows(content),[]);
  assert.deepEqual(await jobs(),[]);
});

test('credential timeout is neutral whether the holder revokes or retains access',async () => {
  for (const revoked of [false,true]) {
    const content = randomUUID();
    const result = await behindRoomLock(room,async tx => {
      await tx.update(mcpTokens).set({revoked_at:revoked ? new Date() : null}).where(eq(mcpTokens.org_id,orgId));
    },() => humanMessagePost({space_id:room,content},ctx),'actor',orgId,{timeout:true,
      whileBlocked:async phase => { assert.match(phase,/join "mcp_tokens"/); }});
    assert.match(result.content[0]!.text,/CANCELLED: .*No message was posted/);
    assert.deepEqual(await rows(content),[]);
  }
});

test('a DM advisory timeout withholds target details before authorization',async () => {
  const pair = JSON.stringify(['human-dm',orgId,...[userId,employeeUser].sort()]);
  const content = randomUUID(), queue = await jobs();
  const result = await behindRoomLock(dm,async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${pair},0))`);
  },() => humanSendMessage({user_id:employeeUser,content},ctx),'actor',orgId,{timeout:true,advisory:true});
  assert.match(result.content[0]!.text,/CANCELLED: .*No message was posted/);
  assert.doesNotMatch(result.content[0]!.text,/busy|contention|setup|retry/i);
  assert.deepEqual(await rows(content),[]);
  assert.deepEqual(await jobs(),queue);
});

test('revocation during a peer account wait prevents delivery without revealing contention',async () => {
  const content = randomUUID(), queue = await jobs();
  const result = await behindRoomLock(dm,async tx => {
    await tx.update(users).set({name:'Robin'}).where(eq(users.id,employeeUser));
  },() => humanMessagePost({space_id:dm,content},ctx),'actor',orgId,{
    whileBlocked:async phase => {
      assert.match(phase,/from "users".*for share/is);
      await db.update(mcpTokens).set({revoked_at:new Date()}).where(eq(mcpTokens.org_id,orgId));
    },
  });
  assert.match(result.content[0]!.text,/FORBIDDEN/);
  assert.doesNotMatch(result.content[0]!.text,/busy|contention|setup|retry/i);
  assert.deepEqual(await rows(content),[]);
  assert.deepEqual(await jobs(),queue);
});

test('a person target cannot follow the same peer into an agent conversation',async t => {
  const transact = db.transaction.bind(db);
  let setups = 0;
  t.mock.method(db,'transaction',async (fn:(tx:DbTransaction)=>Promise<unknown>) => {
    const value = await transact(fn);
    if (++setups === 1) await db.update(spaces).set({type:'agent_conversation'})
      .where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
    return value;
  });
  const content = randomUUID(), queue = await jobs();
  const refused = await humanSendMessage({user_id:employeeUser,content},ctx);
  assert.match(refused.content[0]!.text,/FORBIDDEN/);
  assert.equal(setups,1);
  assert.deepEqual(await rows(content),[]);
  assert.deepEqual(await jobs(),queue);
});

for (const [lock,statement] of [[0,0],[250,8000],[5000,30000]] as const) {
  test('local limits restore the same backend after commit and rollback '+lock+'/'+statement,async t => {
    const client = new pg.Client({connectionString:env.DATABASE_URL,
      options:'-c lock_timeout='+lock+' -c statement_timeout='+statement});
    await client.connect();
    try {
      const dedicated = drizzle(client,{schema});
      const snapshot = async () => (await client.query(`SELECT pg_backend_pid() AS pid,
        current_setting('lock_timeout') AS lock_value,current_setting('statement_timeout') AS statement_value,
        (SELECT setting::int FROM pg_settings WHERE name='lock_timeout') AS lock_ms,
        (SELECT setting::int FROM pg_settings WHERE name='statement_timeout') AS statement_ms`)).rows[0];
      for (const rollback of [false,true]) {
        const before = await snapshot();
        assert.equal(before.lock_ms,lock);
        assert.equal(before.statement_ms,statement);
        const observed:Awaited<ReturnType<typeof snapshot>>[] = [];
        const wrap = t.mock.method(db,'transaction',(fn:(tx:DbTransaction)=>Promise<unknown>) =>
          dedicated.transaction(async tx => {
            const value = await fn(tx);
            observed.push(await snapshot());
            if (rollback) await tx.execute(sql`SELECT 1 / 0`);
            return value;
          }));
        const content = randomUUID();
        try {
          const result = await humanMessagePost({space_id:room,content},ctx);
          assert.deepEqual(await snapshot(),before);
          assert.equal(observed.length,1);
          const inside = observed[0]!;
          assert.equal(inside.pid,before.pid);
          assert.equal(inside.lock_ms,Math.min(lock || 1500,1500));
          assert.equal(inside.statement_ms,Math.min(statement || 10000,10000));
          assert.equal(result.isError,rollback);
          assert.equal((await rows(content)).length,rollback ? 0 : 1);
        } finally { wrap.mock.restore(); }
      }
    } finally { await client.end(); }
  });
}

test('a room lock timeout rolls back fresh sends and withholds retry advice on replay',async () => {
  const {replay} = await seededReply();
  const content = randomUUID(), queue = await jobs();
  for (const call of [replay,() => humanMessagePost({space_id:room,content},ctx)]) {
    const result = await behindRoomLock(room,async () => {},call,'room',orgId,{timeout:true});
    assert.match(result.content[0]!.text,call === replay ? /UNKNOWN_COMPLETION/ : /CONFLICT/);
    assert.deepEqual(await rows(content),[]);
    assert.deepEqual(await jobs(),queue);
  }
});

test('the sender must still belong to the room after the lock wait', async () => {
  const content = randomUUID();
  try {
    const refused = await behindRoomLock(room,async tx => {
      await tx.delete(spaceMembers).where(and(eq(spaceMembers.space_id,room),eq(spaceMembers.user_id,userId)));
    },() => humanMessagePost({space_id:room,content},ctx),'participant-trigger');
    assert.equal(refused.isError,true);
    assert.equal((await rows(content)).length,0);
  } finally {
    await db.insert(spaceMembers).values({space_id:room,user_id:userId}).onConflictDoNothing();
  }
});

test('explicit delivery waits for account management before reading employee eligibility',async () => {
  await db.insert(spaceMembers).values({space_id:room,user_id:employeeUser});
  const content = '<@'+employeeUser+'|Robin> '+randomUUID();
  const result = await behindRoomLock(room,async tx => {
    await tx.select({id:users.id}).from(users).where(eq(users.id,employeeUser)).for('no key update');
  },() => humanMessagePost({space_id:room,content},ctx),'actor',orgId,{
    whileBlocked:async phase => {
      assert.match(phase,/from "users".*order by "users"."id" for share/is);
    },
  });
  assert.equal(result.isError,false,result.content[0]!.text);
  const id = JSON.parse(result.content[0]!.text).id;
  assert.ok((await deliveries()).some(row => (row.data as {messageId:string}).messageId === id));
});

test('restored explicit recipients are eligible without adding incidental group recipients',async t => {
  const transact = db.transaction.bind(db);
  for (const change of ['left','inactive','posting-only','new-group-member']) {
    const ids = [employeeUser,secondUser];
    const employees = and(eq(agentEmployees.org_id,orgId),inArray(agentEmployees.id,[employee,secondEmployee]));
    const join = () => db.insert(spaceMembers).values(ids.map(user_id => ({space_id:room,user_id}))).onConflictDoNothing();
    await join();
    if (change === 'left') await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id,room),inArray(spaceMembers.user_id,ids)));
    else if (change === 'new-group-member') await db.delete(userGroupMembers)
      .where(and(eq(userGroupMembers.group_id,group),eq(userGroupMembers.user_id,secondUser)));
    else await db.update(agentEmployees).set(change === 'inactive' ? {is_active:false}
      : {disabled_tools:['deft:post-messages-only']}).where(employees);
    let restored = false;
    const barrier = t.mock.method(db,'transaction',async (fn:(tx:DbTransaction)=>Promise<unknown>) => {
      if (change === 'left') await join();
      else if (change === 'new-group-member') await db.insert(userGroupMembers).values({group_id:group,user_id:secondUser});
      else await db.update(agentEmployees).set({is_active:true,disabled_tools:[]}).where(employees);
      restored = true;
      return transact(fn);
    });
    try {
      const result = await humanMessagePost({space_id:room,content:'@crew <@'+employeeUser+'|Robin> '+randomUUID()},ctx);
      assert.ok(restored);
      assert.equal(result.isError,false,result.content[0]!.text);
      const id = JSON.parse(result.content[0]!.text).id;
      const queued = (await deliveries()).filter(row => (row.data as {messageId:string}).messageId === id);
      assert.deepEqual(queued.map(row => (row.data as {employeeId:string}).employeeId),[employee]);
    } finally { barrier.mock.restore(); }
  }
});

test('group mentions and direct overlap publish only to still-eligible employees', async () => {
  await db.insert(spaceMembers).values({space_id:room,user_id:employeeUser});
  const send = (content:string) => humanSendMessage({space_id:room,content},ctx);
  const recipients = async (result:Awaited<ReturnType<typeof send>>) => {
    assert.equal(result.isError,false,result.content[0]!.text);
    const id = JSON.parse(result.content[0]!.text).id;
    const queued = await db.select({employee:sql<string>`${jobQueue.data}->>'employeeId'`}).from(jobQueue)
      .where(and(eq(jobQueue.org_id,orgId),eq(jobQueue.name,'agent-employee-message'),sql`${jobQueue.data}->>'messageId' = ${id}`));
    return queued.map(row => row.employee).sort();
  };
  assert.deepEqual(await recipients(await send('@crew hello')),[employee]);
  await db.insert(spaceMembers).values({space_id:room,user_id:secondUser});
  const content = '@crew <@'+employeeUser+'|Robin> hello';
  assert.deepEqual(await recipients(await send(content)),[employee,secondEmployee].sort());
  const ordinary = await behindRoomLock(room,async tx => {
    await tx.update(agentEmployees).set({last_mcp_call_at:new Date()})
      .where(and(eq(agentEmployees.org_id,orgId),eq(agentEmployees.id,secondEmployee)));
  },() => send(content),'actor');
  assert.deepEqual(await recipients(ordinary),[employee,secondEmployee].sort());
  for (const remove of ['group','employee']) {
    const result = await behindRoomLock(room,async tx => {
      if (remove === 'group') await tx.delete(userGroupMembers)
        .where(and(eq(userGroupMembers.group_id,group),eq(userGroupMembers.user_id,secondUser)));
      else await tx.update(agentEmployees).set({is_active:false})
        .where(and(eq(agentEmployees.org_id,orgId),eq(agentEmployees.id,secondEmployee)));
    },() => send(content),'actor',orgId,{rollback:true});
    assert.deepEqual(await recipients(result),[employee,secondEmployee].sort());
  }
  for (const change of ['inactive','posting-only','group-exit','org-inactive','left']) {
    const identity = and(eq(agentEmployees.org_id,orgId),eq(agentEmployees.id,secondEmployee));
    try {
      const result = await behindRoomLock(room,async tx => {
        if (change === 'left') {
          await tx.delete(spaceMembers).where(and(eq(spaceMembers.space_id,room),eq(spaceMembers.user_id,secondUser)));
        } else if (change === 'group-exit') {
          await tx.delete(userGroupMembers).where(and(eq(userGroupMembers.group_id,group),eq(userGroupMembers.user_id,secondUser)));
        } else if (change === 'org-inactive') {
          await tx.update(orgMembers).set({is_active:false}).where(and(eq(orgMembers.org_id,orgId),eq(orgMembers.user_id,secondUser)));
        } else {
          await tx.update(agentEmployees).set(change === 'inactive' ? {is_active:false}
            : {disabled_tools:['deft:post-messages-only']}).where(identity);
        }
      },() => send(content),change === 'left' ? 'participant-trigger' : 'actor');
      assert.deepEqual(await recipients(result),[employee]);
    } finally {
      if (change === 'group-exit') await db.insert(userGroupMembers).values({group_id:group,user_id:secondUser}).onConflictDoNothing();
      if (change === 'org-inactive') await db.update(orgMembers).set({is_active:true})
        .where(and(eq(orgMembers.org_id,orgId),eq(orgMembers.user_id,secondUser)));
      await db.update(agentEmployees).set({is_active:true,disabled_tools:[]}).where(identity);
    }
  }
});

// Reverse order: pause the real sender immediately after its room lock.
// A second session waits on an actor lock or enters the production trigger.
// Resume only when PostgreSQL identifies the sender as the blocker. No
// query or result is substituted, including commit and rollback.
async function childFirst<T>(t:TestContext, change:(tx:DbTransaction)=>Promise<void>, send:()=>Promise<T>, expected?:Error,
  expiry?:number) {
  const original = pg.Client.prototype.query;
  let writer: Promise<{error?:unknown}> | undefined;
  let observed = false;
  const barrier = t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...args:unknown[]) {
    const response = Reflect.apply(original,this,args);
    const statement = (args[0] as {text?:string})?.text;
    if (writer || !statement?.includes('for update of "spaces"')) return response;
    return Promise.resolve(response).then(async result => {
      let writerPid:number | undefined;
      writer = db.transaction(async tx => {
        writerPid = (await tx.execute<{pid:number}>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
        await change(tx);
      }).then(() => ({}),(error:unknown) => ({error}));
      const deadline = Date.now()+8000;
      while (Date.now()<deadline) {
        await this.query('SELECT pg_stat_clear_snapshot()');
        if (!writerPid) { await delay(10); continue; }
        const wait = await this.query(`SELECT 1 FROM pg_stat_activity
          WHERE pid=$1 AND datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
            AND (query ILIKE '%space_members%' OR query ILIKE '%messages%'
              OR query ILIKE '%users%' OR query ILIKE '%agent_employees%')`,[writerPid]);
        if (wait.rows.length) {
          if (expiry) {
            const now = async () => Number((await this.query('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms')).rows[0].ms);
            const locked = await now();
            assert.ok(locked < expiry);
            await delay(Math.ceil(expiry-locked)+20);
            assert.ok(await now() >= expiry);
          }
          observed = true;
          break;
        }
        await delay(15);
      }
      return result;
    });
  });
  try {
    return await send();
  } finally {
    barrier.mock.restore();
    const outcome = await writer;
    if (outcome?.error !== expected) throw outcome?.error ?? new Error('Expected writer rollback');
    assert.ok(observed,'the child writer must be waiting for the delivery room lock');
  }
}

async function seededReply(viewer = ctx) {
  const root = randomUUID(), anchor = randomUUID(), reply = randomUUID(), key = randomUUID();
  const input = {space_id:room,parent_id:anchor,content:randomUUID()};
  const intent = mcpIntent(createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest(),
    writeScope('message_post',key,viewer),input);
  await db.transaction(async tx => {
    await tx.insert(messages).values([{id:root,parent_id:null},{id:anchor,parent_id:root},{id:reply,parent_id:root}]
      .map(row => ({...row,space_id:room,org_id:orgId,user_id:userId,content:row.id === reply ? input.content : row.id})));
    await tx.insert(nativeCreateRequests).values({...intent,resource_id:reply});
  });
  return {root,anchor,reply,input,replay:() => humanMessagePost({...input,idempotency_key:key},viewer)};
}

test('OAuth send_message replay uses nine application statements and restores T1 on the same backend',async t => {
  const grant_id = randomUUID(), token_id = randomUUID(), client_id = randomUUID();
  const identity = {org_id:orgId,user_id:userId,client_id,scopes:['write:messages']};
  const viewer:HumanToolContext = {...ctx,...identity,principal_kind:'oauth',grant_id,token_id};
  await db.insert(oauthGrants).values({...identity,id:grant_id,app_name:'Chat'});
  await db.insert(oauthAccessTokens).values({...identity,id:token_id,grant_id,token_hash:sha256(randomUUID()),
    expires_at:new Date(Date.now()+60000),resource:mcpResourceUrl()});
  const input = {space_id:room,content:randomUUID()}, key = randomUUID(), id = randomUUID();
  const intent = mcpIntent(createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest(),
    writeScope('send_message',key,viewer),input);
  await db.transaction(async tx => {
    await tx.insert(messages).values({...input,id,org_id:orgId,user_id:userId});
    await tx.insert(nativeCreateRequests).values({...intent,resource_id:id});
  });
  const queue = await jobs();
  for (const [lock,statement] of [[0,0],[250,8000],[5000,30000]] as const) {
    const client = new pg.Client({connectionString:env.DATABASE_URL,
      options:'-c lock_timeout='+lock+' -c statement_timeout='+statement});
    await client.connect();
    try {
      const dedicated = drizzle(client,{schema});
      const snapshot = async () => (await client.query(`SELECT pg_backend_pid() AS pid,
        current_setting('lock_timeout') AS lock_value,current_setting('statement_timeout') AS statement_value,
        (SELECT setting::int FROM pg_settings WHERE name='lock_timeout') AS lock_ms,
        (SELECT setting::int FROM pg_settings WHERE name='statement_timeout') AS statement_ms`)).rows[0];
      const expected = [/set_config\('lock_timeout'/,/pg_try_advisory_xact_lock/,/from "org_members"/,/from "oauth_access_tokens"/,
        /clock_timestamp\(\) AT TIME ZONE 'UTC'/,/from "native_create_requests"/,
        /for update of "spaces"/,/for share of "messages" nowait/,/clock_timestamp\(\) AT TIME ZONE 'UTC'/];
      for (const rollback of [false,true]) {
        const before = await snapshot();
        assert.equal(before.lock_ms,lock);
        assert.equal(before.statement_ms,statement);
        const trace:string[] = [], observed:Awaited<ReturnType<typeof snapshot>>[] = [];
        const wrap = t.mock.method(db,'transaction',(fn:(tx:DbTransaction)=>Promise<unknown>) =>
          dedicated.transaction(async tx => {
            // Count all client calls made by the actual receipt callback.
            // Transaction boundaries and fixture measurements are outside it.
            const original = client.query;
            const capture = t.mock.method(client,'query',function(this:pg.Client,...args:unknown[]) {
              const query = args[0] as string | {text:string};
              trace.push(typeof query === 'string' ? query : query.text);
              return Reflect.apply(original,this,args);
            });
            let result:unknown;
            try { result = await fn(tx); } finally { capture.mock.restore(); }
            observed.push(await snapshot());
            if (rollback) await tx.execute(sql`SELECT 1 / 0`);
            return result;
          }));
        try {
          const result = await humanSendMessage({...input,idempotency_key:key},viewer);
          assert.deepEqual(await snapshot(),before);
          assert.equal(observed.length,1);
          assert.equal(observed[0]!.pid,before.pid);
          assert.equal(observed[0]!.lock_ms,Math.min(lock || 1500,1500));
          assert.equal(observed[0]!.statement_ms,Math.min(statement || 10000,10000));
          assert.equal(trace.length,9);
          expected.forEach((pattern,i) => assert.match(trace[i]!,pattern));
          assert.equal(trace.filter(s => s.includes('set_config')).length,1);
          assert.match(trace[0]!,/set_config\('statement_timeout'/);
          assert.doesNotMatch(trace[0]!,/oauth|clock_timestamp/);
          if (rollback) assert.match(result.content[0]!.text,/UNKNOWN_COMPLETION/);
          else {
            assert.ok(wasReplayed(result));
            assert.deepEqual(JSON.parse(result.content[0]!.text),{id});
          }
        } finally { wrap.mock.restore(); }
      }
    } finally { await client.end(); }
  }
  assert.deepEqual(await jobs(),queue);
  assert.deepEqual(await rows(input.content),[{id}]);
});

for (const zone of ['Asia/Kolkata','America/Los_Angeles']) {
  test('OAuth UTC expiry is independent of session timezone '+zone,async t => {
    const client = new pg.Client({connectionString:env.DATABASE_URL,options:'-c TimeZone='+zone});
    await client.connect();
    try {
      const dedicated = drizzle(client,{schema});
      assert.equal((await client.query("SELECT current_setting('TimeZone') AS zone")).rows[0].zone,zone);
      const grant_id = randomUUID(), token_id = randomUUID(), client_id = randomUUID();
      const identity = {org_id:orgId,user_id:userId,client_id,scopes:['read:messages','write:messages']};
      const viewer:HumanToolContext = {...ctx,principal_kind:'oauth',client_id,grant_id,token_id};
      await dedicated.insert(oauthGrants).values({...identity,id:grant_id,app_name:'Chat'});
      await dedicated.insert(oauthAccessTokens).values({...identity,id:token_id,grant_id,token_hash:sha256(randomUUID()),
        expires_at:new Date(Date.now()+60000),resource:mcpResourceUrl()});
      const {replay} = await seededReply(viewer);
      const select = t.mock.method(db,'select',dedicated.select.bind(dedicated));
      const transact = t.mock.method(db,'transaction',dedicated.transaction.bind(dedicated));
      try {
        for (const seconds of [60,0,-1]) {
          const [token] = await dedicated.update(oauthAccessTokens).set({
            expires_at:sql`(clock_timestamp() AT TIME ZONE 'UTC') + ${seconds} * interval '1 second'`,
          }).where(and(eq(oauthAccessTokens.org_id,orgId),eq(oauthAccessTokens.id,token_id)))
            .returning({live:sql<boolean>`(${oauthAccessTokens.expires_at} AT TIME ZONE 'UTC') > clock_timestamp()`});
          assert.equal(token!.live,seconds>0);
          const content = randomUUID();
          const fresh = await humanMessagePost({space_id:room,content},viewer);
          assert.equal(fresh.isError,seconds<=0);
          assert.equal((await rows(content)).length,seconds>0 ? 1 : 0);
          // Already expired receipts can stop in shared liveCredential.
          // The wait fixture below crosses expiry after that check.
          const result = await replay();
          if (seconds>0) assert.ok(wasReplayed(result));
          else assert.match(result.content[0]!.text,/FORBIDDEN/);
        }
      } finally { transact.mock.restore(); select.mock.restore(); }
    } finally { await client.end(); }
  });
}

for (const mode of ['expiry','grant','token']) {
  test('OAuth '+mode+' during a wait prevents fresh delivery and replay',async t => {
    const grant_id = randomUUID(), token_id = randomUUID(), client_id = randomUUID();
    const identity = {org_id:orgId,user_id:userId,client_id,scopes:['read:messages','write:messages']};
    const viewer:HumanToolContext = {...ctx,principal_kind:'oauth',client_id,grant_id,token_id};
    await db.insert(oauthGrants).values({...identity,id:grant_id,app_name:'Chat'});
    await db.insert(oauthAccessTokens).values({...identity,id:token_id,grant_id,token_hash:sha256(randomUUID()),
      expires_at:new Date(Date.now()+60000),resource:mcpResourceUrl()});
    const {replay,reply} = await seededReply(viewer);
    const content = randomUUID(), queue = await jobs();
    if (mode === 'expiry') {
      // A negative session offset would otherwise extend terminal validity.
      const original = db.transaction.bind(db);
      t.mock.method(db,'transaction',(fn:(tx:DbTransaction)=>Promise<unknown>) => original(async tx => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
        return fn(tx);
      }));
      const pair = JSON.stringify(['human-dm',orgId,...[userId,employeeUser].sort()]);
      const [setupToken] = await db.update(oauthAccessTokens)
        .set({expires_at:sql`(clock_timestamp() AT TIME ZONE 'UTC') + interval '6 seconds'`})
        .where(eq(oauthAccessTokens.org_id,orgId)).returning({expires:oauthAccessTokens.expires_at});
      const denied = await behindRoomLock(dm,async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${pair},0))`);
      },() => humanSendMessage({user_id:employeeUser,content},viewer),'actor',orgId,
        {advisory:true,expiry:setupToken!.expires.getTime()});
      assert.match(denied.content[0]!.text,/FORBIDDEN/);
      assert.doesNotMatch(denied.content[0]!.text,/busy|contention|setup|retry/i);
      assert.deepEqual(await rows(content),[]);
      assert.deepEqual(await jobs(),queue);
      const [token] = await db.update(oauthAccessTokens)
        .set({expires_at:sql`(clock_timestamp() AT TIME ZONE 'UTC') + interval '6 seconds'`})
        .where(eq(oauthAccessTokens.org_id,orgId)).returning({expires:oauthAccessTokens.expires_at});
      const uncertain = await childFirst(t,async tx => {
        await tx.update(messages).set({content:randomUUID()}).where(and(eq(messages.org_id,orgId),eq(messages.id,reply)));
      },replay,undefined,token!.expires.getTime());
      assert.match(uncertain.content[0]!.text,/UNKNOWN_COMPLETION/);
      assert.doesNotMatch(uncertain.content[0]!.text,/INTENT_BUSY/);
      assert.ok(!uncertain.content[0]!.text.includes(reply));
    }
    for (const call of [replay,() => humanMessagePost({space_id:room,content},viewer)]) {
      const clock = await db.execute<{ms:string}>(sql`SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms`);
      const expires = Math.ceil(Number(clock.rows[0]!.ms))+(mode === 'expiry' ? 6000 : 60000);
      await db.update(oauthAccessTokens).set({revoked_at:null,expires_at:new Date(expires)})
        .where(eq(oauthAccessTokens.org_id,orgId));
      await db.update(oauthGrants).set({revoked_at:null}).where(eq(oauthGrants.org_id,orgId));
      const denied = await behindRoomLock(room,async tx => {
        if (mode === 'grant') await tx.update(oauthGrants).set({revoked_at:new Date()}).where(eq(oauthGrants.org_id,orgId));
        if (mode === 'token') await tx.update(oauthAccessTokens).set({revoked_at:new Date()}).where(eq(oauthAccessTokens.org_id,orgId));
      },call,mode === 'expiry' ? 'room' : 'actor',orgId,mode === 'expiry' ? {expiry:expires} : {});
      assert.match(denied.content[0]!.text,/FORBIDDEN/);
      assert.ok(!denied.content[0]!.text.includes(reply));
      assert.deepEqual(await rows(content),[]);
      assert.deepEqual(await jobs(),queue);
    }
  });
}

test('real marker and mute updates coexist with membership checks for send and replay',async t => {
  const {replay,root} = await seededReply();
  for (const update of [{is_muted:true},{last_read_at:new Date(),last_read_message_id:root}]) {
    for (const send of [replay,() => humanMessagePost({space_id:room,content:randomUUID()},ctx)]) {
      const result = await childFirst(t,async tx => {
        await tx.update(spaceMembers).set(update).where(and(eq(spaceMembers.space_id,room),eq(spaceMembers.user_id,userId)));
      },send);
      assert.equal(result.isError,false,result.content[0]!.text);
    }
  }
});

test('a competing edit leaves replay uncertain and rolls back a fresh reply',async t => {
  const {anchor,reply,input,replay} = await seededReply();
  const all = () => db.select({id:messages.id}).from(messages).where(eq(messages.org_id,orgId)).orderBy(messages.id);
  const before = await all(), queue = await jobs();
  for (const [id,call] of [[reply,replay],[anchor,replay],[anchor,() => humanMessagePost(input,ctx)]] as const) {
    const edited = randomUUID();
    const result = await childFirst(t,async tx => {
      await tx.update(messages).set({content:edited}).where(and(eq(messages.org_id,orgId),eq(messages.id,id)));
    },call);
    assert.match(result.content[0]!.text,call === replay ? /UNKNOWN_COMPLETION/ : /CONFLICT/);
    assert.deepEqual(await rows(edited),[{id}]);
    assert.deepEqual(await all(),before);
    assert.deepEqual(await jobs(),queue);
  }
  assert.equal((await rows(input.content)).length,0);
  assert.ok(wasReplayed(await replay()));
});

test('unresolved employee deletion refuses publication whether committed or rolled back',async t => {
  const member = {space_id:room,user_id:employeeUser};
  await db.insert(spaceMembers).values(member).onConflictDoNothing();
  const rollback = new Error('rollback fixture');
  for (const abort of [true,false]) {
    const content = '@crew '+randomUUID(), queue = await jobs();
    const result = await childFirst(t,async tx => {
      await tx.delete(spaceMembers).where(and(eq(spaceMembers.space_id,room),eq(spaceMembers.user_id,employeeUser)));
      if (abort) throw rollback;
    },() => humanSendMessage({space_id:room,content},ctx),abort ? rollback : undefined);
    assert.match(result.content[0]!.text,/CONFLICT/);
    assert.deepEqual(await rows(content),[]);
    assert.deepEqual(await jobs(),queue);
    assert.equal((await humanSendMessage({space_id:room,content},ctx)).isError,false);
    const [posted] = await rows(content);
    assert.equal((await deliveries()).some(row => (row.data as {messageId:string}).messageId === posted!.id),abort);
  }
});

test('named group DMs stay withheld after replacement and widening while the explicit ID stays usable',async () => {
  await db.update(spaces).set({type:'group_dm',name:'Writer, Robin, Taylor'}).where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
  for (const change of ['original','replacement','widened']) {
    if (change === 'replacement') await db.update(spaceMembers).set({user_id:secondUser})
      .where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,employeeUser)));
    if (change === 'widened') await db.insert(spaceMembers).values({space_id:dm,user_id:employeeUser});
    const content = randomUUID();
    const space_name = change === 'original' ? 'Writer, Robin' : change === 'replacement' ? 'Writer, Taylor' : 'Writer, Robin, Taylor';
    const result = await humanSendMessage({space_name,content},ctx);
    assert.match(result.content[0]!.text,/space_id/);
    assert.doesNotMatch(result.content[0]!.text,/Robin|Taylor/);
    assert.deepEqual(await rows(content),[]);
  }
  const explicit = await humanSendMessage({space_id:dm,content:randomUUID()},ctx);
  assert.equal(explicit.isError,false,explicit.content[0]!.text);
});

test('a joined wider agent conversation is withheld without exposing participants',async () => {
  await db.update(spaces).set({type:'agent_conversation'}).where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
  await db.insert(spaceMembers).values({space_id:dm,user_id:secondUser});
  const queue = await jobs();
  for (const call of [humanSendMessage,humanMessagePost]) {
    const content = '@defty '+randomUUID();
    const result = await call({space_id:dm,content},ctx);
    assert.match(result.content[0]!.text,/Web/);
    assert.ok(!result.content[0]!.text.includes(secondUser));
    assert.deepEqual(await rows(content),[]);
    assert.deepEqual(await jobs(),queue);
  }
});

for (const type of ['dm','agent_conversation'] as const) {
test('a direct membership deletion rollback cannot silently lose a wake in '+type,async t => {
  await db.update(spaces).set({type}).where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
  const content = randomUUID(), queue = await jobs(), abort = new Error('rollback');
  const result = await childFirst(t,async tx => {
    await tx.delete(spaceMembers).where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,employeeUser)));
    throw abort;
  },() => humanMessagePost({space_id:dm,content},ctx),abort);
  assert.match(result.content[0]!.text,/CONFLICT/);
  assert.deepEqual(await rows(content),[]);
  assert.deepEqual(await jobs(),queue);
});

test('direct wake follows restored live eligibility in '+type,async t => {
  await db.update(spaces).set({type}).where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
  const identity = and(eq(agentEmployees.org_id,orgId),eq(agentEmployees.id,employee));
  for (const change of ['left','inactive','posting-only']) {
    const original = pg.Client.prototype.query;
    const pooled = pg.Pool.prototype.query;
    let changed = false, restored = false;
    const preflight = t.mock.method(pg.Pool.prototype,'query',function(this:pg.Pool,...args:unknown[]) {
      const text = (args[0] as {text?:string})?.text;
      const response = Reflect.apply(pooled,this,args);
      if (!changed && text?.includes('app_private_defty_seals') && text.includes('from "spaces"')) {
        changed = true;
        return Promise.resolve(response).then(async result => {
          if (change === 'left') await db.delete(spaceMembers)
            .where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,employeeUser)));
          else await db.update(agentEmployees).set(change === 'inactive' ? {is_active:false}
            : {disabled_tools:['deft:post-messages-only']}).where(identity);
          return result;
        });
      }
      return response;
    });
    const barrier = t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...args:unknown[]) {
      const text = (args[0] as {text?:string})?.text;
      const response = Reflect.apply(original,this,args);
      if (changed && !restored && text?.includes("set_config('lock_timeout'")) {
        restored = true;
        return Promise.resolve(response).then(async result => {
          if (change === 'left') await db.insert(spaceMembers).values({space_id:dm,user_id:employeeUser});
          else await db.update(agentEmployees).set({is_active:true,disabled_tools:[]}).where(identity);
          return result;
        });
      }
      return response;
    });
    try {
      const result = await humanMessagePost({space_id:dm,content:randomUUID()},ctx);
      assert.ok(changed && restored);
      assert.equal(result.isError,false,result.content[0]!.text);
      const id = JSON.parse(result.content[0]!.text).id;
      const queued = (await deliveries()).filter(row => (row.data as {messageId:string}).messageId === id);
      assert.deepEqual(queued.map(row => (row.data as {employeeId:string}).employeeId),[employee]);
    } finally { barrier.mock.restore(); preflight.mock.restore(); }
  }
});

test('direct receipts without peer evidence remain uncertain in '+type,async () => {
  await db.update(spaces).set({type}).where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
  const root = randomUUID();
  await db.insert(messages).values({id:root,org_id:orgId,user_id:userId,space_id:dm,content:root});
  for (const target of [{space_id:dm},{thread_id:root}]) {
    const id = randomUUID(), key = randomUUID(), input = {...target,content:randomUUID()};
    const intent = mcpIntent(createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest(),
      writeScope('send_message',key,ctx),input);
    await db.insert(messages).values({id,org_id:orgId,user_id:userId,space_id:dm,content:input.content,
      parent_id:target.thread_id ?? null});
    await db.insert(nativeCreateRequests).values({...intent,resource_id:id});
    const result = await humanSendMessage({...input,idempotency_key:key},ctx);
    assert.match(result.content[0]!.text,/UNKNOWN_COMPLETION/);
    assert.ok(!result.content[0]!.text.includes(id) && !result.content[0]!.text.includes(input.content));
    assert.deepEqual(await rows(input.content),[{id}]);
  }
});

test('room and thread sends cannot follow a swapped peer in '+type,async () => {
  await db.update(spaces).set({type}).where(and(eq(spaces.org_id,orgId),eq(spaces.id,dm)));
  const anchor = randomUUID();
  await db.insert(messages).values({id:anchor,space_id:dm,org_id:orgId,user_id:userId,content:anchor});
  for (const call of [humanMessagePost,humanSendMessage]) {
    for (const parent_id of [undefined,anchor]) {
      const content = randomUUID();
      try {
        const result = await behindRoomLock(dm,async tx => {
          await tx.update(spaceMembers).set({user_id:secondUser})
            .where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,employeeUser)));
        },() => call({space_id:dm,parent_id,content},ctx),'participant-trigger');
        assert.equal(result.isError,true);
        assert.equal((await rows(content)).length,0);
      } finally {
        await db.update(spaceMembers).set({user_id:employeeUser})
          .where(and(eq(spaceMembers.space_id,dm),eq(spaceMembers.user_id,secondUser)));
      }
    }
  }
});

}

test('ancestry accepts fifty hops and refuses excess, deleted and cyclic links',async () => {
  const {root,anchor,replay,input} = await seededReply();
  const ids = Array.from({length:50},() => randomUUID());
  await db.insert(messages).values(ids.map((id,i) => ({id,org_id:orgId,user_id:userId,space_id:room,
    content:id,parent_id:ids[i-1] ?? root})));
  const point = (id:string,parent_id:string) => db.update(messages).set({parent_id})
    .where(and(eq(messages.org_id,orgId),eq(messages.id,id)));
  await point(anchor,ids[48]!);
  assert.ok(wasReplayed(await replay()));
  await point(anchor,ids[49]!);
  assert.equal((await replay()).isError,true);
  await point(anchor,ids[1]!);
  await point(ids[0]!,anchor);
  assert.equal((await replay()).isError,true);
  await point(ids[0]!,root);
  await db.update(messages).set({is_deleted:true}).where(and(eq(messages.org_id,orgId),eq(messages.id,ids[0]!)));
  assert.equal((await replay()).isError,true);
  assert.equal((await humanMessagePost(input,ctx)).isError,true);
  assert.equal((await rows(input.content)).length,1);
});

test('a moved anchor never authorizes a reply under its previous root',async () => {
  const {anchor,input,replay} = await seededReply();
  const other = randomUUID();
  await db.insert(messages).values({id:other,space_id:room,org_id:orgId,user_id:userId,content:other});
  assert.ok(wasReplayed(await replay()));
  const result = await behindRoomLock(room,async tx => {
    await tx.update(messages).set({parent_id:other}).where(and(eq(messages.org_id,orgId),eq(messages.id,anchor)));
  },() => humanMessagePost(input,ctx),'participant-trigger');
  assert.equal(result.isError,true);
  assert.equal((await replay()).isError,true);
  await db.update(messages).set({is_deleted:true}).where(and(eq(messages.org_id,orgId),eq(messages.id,other)));
  const refused = await humanSendMessage({thread_id:anchor,content:'@defty hello'},ctx);
  assert.equal(refused.isError,true);
  assert.equal((await rows(input.content)).length,1);
});

test('a role change while the writer waits invalidates send and replay',async () => {
  const {replay} = await seededReply();
  const actor = and(eq(orgMembers.org_id,orgId),eq(orgMembers.user_id,userId));
  const content = randomUUID();
  for (const call of [replay,() => humanMessagePost({space_id:room,content},ctx)]) {
    try {
      const result = await behindRoomLock(room,async tx => {
        await tx.update(orgMembers).set({role:'guest'}).where(actor);
      },call,'actor');
      assert.equal(result.isError,true);
    } finally { await db.update(orgMembers).set({role:'member'}).where(actor); }
  }
  assert.equal((await rows(content)).length,0);
});

// The production seal is permanent. Give it an isolated tenant for the
// lifetime of the disposable CI database and revoke its test credential.
test('a seal committed during preparation prevents ordinary delivery',async () => {
  const tenant = randomUUID(), owner = randomUUID(), space = randomUUID();
  await db.insert(orgs).values({id:tenant,name:'Private chat',slug:'chat-'+tenant});
  await db.insert(users).values({id:owner,name:'Writer',email:owner+'@example.invalid',kind:'human'});
  await db.insert(orgMembers).values({org_id:tenant,user_id:owner,role:'member'});
  const {userId:defty} = await ensureDeftyEmployee(tenant);
  await db.insert(spaces).values({id:space,org_id:tenant,name:'Private',type:'agent_conversation',created_by:owner});
  await db.insert(spaceMembers).values([owner,defty].map(user_id => ({space_id:space,user_id})));
  const issued = await issuePersonalMcpToken({orgId:tenant,userId:owner,createdBy:owner,name:'Chat',
    scopes:['read:messages','write:messages']});
  try {
    const principal = await resolveMcpPrincipal(issued.raw);
    assert.equal(principal.kind,'human');
    const result = await behindRoomLock(space,async tx => {
      await tx.insert(appPrivateDeftySeals).values({org_id:tenant,space_id:space,owner_user_id:owner,defty_user_id:defty});
    },() => humanMessagePost({space_id:space,content:randomUUID()},{...principal,principal_kind:principal.kind}),'room',tenant);
    assert.equal(result.isError,true);
    assert.deepEqual(await db.select({id:messages.id}).from(messages)
      .where(and(eq(messages.org_id,tenant),eq(messages.space_id,space))),[]);
  } finally { await db.delete(mcpTokens).where(eq(mcpTokens.org_id,tenant)); }
});

test('a revoked connection cannot create a message even without a retry key', async () => {
  await db.update(mcpTokens).set({revoked_at:new Date()}).where(eq(mcpTokens.org_id,orgId));
  const input = {space_id:room,content:randomUUID()};
  assert.equal((await humanSendMessage(input,ctx)).isError,true);
  assert.equal((await rows(input.content)).length,0);
});
