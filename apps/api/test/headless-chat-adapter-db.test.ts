import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import {
  agentEmployees, jobQueue, mcpTokens, messages, nativeCreateRequests, orgMembers, orgs, spaceMembers, spaces, users,
} from '@deft/db/schema';
import { db, type DbTransaction } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { issuePersonalMcpToken, resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { wasReplayed, writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';

const orgId = randomUUID(), userId = randomUUID(), room = randomUUID();
const employee = randomUUID(), employeeUser = randomUUID();
let ctx: HumanToolContext;
before(async () => {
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
  const issued = await issuePersonalMcpToken({orgId,userId,createdBy:userId,name:'Chat',
    scopes:['read:messages','write:messages']});
  const principal = await resolveMcpPrincipal(issued.raw);
  assert.equal(principal.kind, 'human');
  ctx = {...principal,principal_kind:principal.kind};
});

after(async () => {
  await db.delete(jobQueue).where(eq(jobQueue.org_id, orgId));
  await db.delete(nativeCreateRequests).where(eq(nativeCreateRequests.org_id, orgId));
  await db.delete(messages).where(eq(messages.org_id, orgId));
  await db.delete(spaceMembers).where(eq(spaceMembers.space_id, room));
  await db.delete(spaces).where(eq(spaces.org_id, orgId));
  await db.delete(mcpTokens).where(eq(mcpTokens.org_id, orgId));
  await db.delete(agentEmployees).where(eq(agentEmployees.org_id, orgId));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(orgs).where(eq(orgs.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
  await db.delete(users).where(eq(users.id, employeeUser));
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
    await db.update(messages).set({is_deleted:true}).where(eq(messages.id,id));
    assert.equal((await call(args,ctx)).isError,true);
    assert.equal((await rows(input.content)).length,0);
  });
}

const deliveries = () => db.select({data:jobQueue.data}).from(jobQueue)
  .where(and(eq(jobQueue.org_id,orgId),eq(jobQueue.name,'agent-employee-message')));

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

test('a revoked connection cannot create a message even without a retry key', async () => {
  await db.update(mcpTokens).set({revoked_at:new Date()}).where(eq(mcpTokens.org_id,orgId));
  const input = {space_id:room,content:randomUUID()};
  assert.equal((await humanSendMessage(input,ctx)).isError,true);
  assert.equal((await rows(input.content)).length,0);
});
