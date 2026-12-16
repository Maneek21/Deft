import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import pg from 'pg';
import {and, eq} from 'drizzle-orm';
import {orgs, users, orgMembers, projects, tasks, taskActivity, notifications, attentionItems, oauthAuditEvents, mcpTokens} from '@deft/db/schema';
import {closeDb, db} from '../src/lib/db.js';
import {setupSocket} from '../src/socket.js';
import {humanTaskBulkUpdate} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {errorResult} from '../src/lib/mcp-tools/types.js';
import {safeTestDatabaseUrl} from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
if (process.env.DEFT_API_TEST_SHARD && !url) throw new Error('Parity tests require a disposable database');
after(closeDb);

function signal() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return {wait, open};
}

test('bulk first submissions serialize across PostgreSQL connections and roll back with their receipt', {
  skip: !url, timeout: 60000,
}, async t => {
  const org_id = randomUUID(), user_id = randomUUID(), recipient = randomUUID(), project_id = randomUUID();
  const members = [user_id,recipient,randomUUID()];
  const ids = Array.from({length:4}, () => randomUUID());
  const token_id = randomUUID();
  const ctx = {org_id,user_id,role:'member' as const,scopes:['write:tasks'],principal_kind:'human' as const,token_id};
  const membership = and(eq(orgMembers.org_id,org_id),eq(orgMembers.user_id,user_id));
  const socket = setupSocket(createServer());
  const broadcast = t.mock.method(socket.of('/').adapter, 'broadcast');
  const delivered = () => broadcast.mock.calls.filter(call => call.arguments[0]?.data?.[0] === 'task:bulk_updated').length;
  const run = (idempotency_key:string, task_ids = ids.slice(0,3), updates:Record<string,unknown> = {assignee_id:recipient}) =>
    humanTaskBulkUpdate({idempotency_key,task_ids,updates},ctx);
  const facts = async () => ({
    tasks: await db.select({id:tasks.id,assignee:tasks.assignee_id,priority:tasks.priority}).from(tasks)
      .where(eq(tasks.org_id,org_id)).orderBy(tasks.id),
    changes: (await db.select().from(taskActivity).where(eq(taskActivity.org_id,org_id))).length,
    notices: (await db.select().from(notifications).where(eq(notifications.org_id,org_id))).length,
    receipts: (await db.select().from(oauthAuditEvents).where(eq(oauthAuditEvents.org_id,org_id))).length,
    delivered:delivered(),
  });
  let release = signal();
  await db.insert(orgs).values({id:org_id,name:'Bulk',slug:org_id});
  try {
    await db.insert(users).values(members.map(id => ({id,name:id})));
    await db.insert(orgMembers).values(members.map(id => ({org_id,user_id:id,role:'member' as const})));
    await db.insert(mcpTokens).values({org_id,user_id,id:token_id,principal_kind:'human',name:'Test',
      token_hash:randomUUID(),token_prefix:randomUUID().slice(0,18),scopes:ctx.scopes});
    await db.insert(projects).values({org_id,id:project_id,name:'Bulk',prefix:'B'});
    await db.insert(tasks).values(ids.map((id,i) => ({org_id,id,project_id,created_by:user_id,number:i+1,
      title:'Task',priority:'p1' as const})));

    // All lock statements go to PostgreSQL. Delay only the first lock reply,
    // after the server has acquired it, so a second connection must wait.
    const original = pg.Client.prototype.query;
    let held = signal(), waiting = signal();
    let owner: pg.Client | undefined, failReceipt = false;
    const clients = new Set<pg.Client>();
    let receiptAttempts = 0;
    const spy = t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...params:unknown[]) {
      const sql = (params[0] as {text?:string})?.text ?? '';
      if (sql.startsWith('insert into "oauth_audit_events"')) receiptAttempts++;
      if (failReceipt && sql.startsWith('insert into "oauth_audit_events"')) {
        failReceipt = false;
        throw new Error('Injected receipt failure');
      }
      const reply = Reflect.apply(original,this,params);
      if (!sql.includes('pg_advisory_xact_lock')) return reply;
      clients.add(this);
      if (owner) { if (owner !== this) waiting.open(); return reply; }
      owner = this;
      return Promise.resolve(reply).then(async result => { held.open(); await release.wait; return result; });
    });
    const atBarrier = async (gate: Promise<void>, request: ReturnType<typeof run>) =>
      Promise.race([gate,request.then(() => assert.fail('Request completed before reaching the lock barrier'))]);
    const key = 'x'.repeat(160) + 'tail';
    const first = run(key);
    await atBarrier(held.wait,first);
    const second = run(key);
    await atBarrier(waiting.wait,second);
    const different = await run('different',[ids[3]!],{priority:'p2'});
    assert.equal(different.isError,false);
    const rest = Array.from({length:18}, () => run(key));
    release.open();
    const results = await Promise.all([first,second,...rest]);
    assert.ok(clients.size >= 2);
    assert.equal(JSON.parse(results[0]!.content[0]!.text).updated,3);
    for (const result of results) assert.deepEqual(result,results[0]);
    const committed = await facts();
    assert.deepEqual([committed.changes,committed.notices,committed.receipts,committed.delivered],[4,1,2,2]);
    assert.equal(committed.tasks.filter(row => row.assignee === recipient).length,3);
    assert.deepEqual(await run(' '+key+' '),results[0]);
    assert.deepEqual(await run(key+'other'),errorResult('Check the original receipt before trying again.'));
    assert.deepEqual(await facts(),committed);
    const noop = await run('noop');
    assert.equal(JSON.parse(noop.content[0]!.text).updated,0);
    assert.deepEqual(await run('noop'),noop);
    const baseline = {...committed,receipts:3};
    assert.deepEqual(await facts(),baseline);
    failReceipt = true;
    assert.equal((await run('fault',ids.slice(0,3),{assignee_id:members[2]!,priority:'p3'})).isError,true);
    assert.equal(failReceipt,false);
    assert.equal(receiptAttempts,4);
    assert.deepEqual(await facts(),baseline);

    held = signal(); release = signal(); waiting = signal(); owner = undefined;
    const paused = run('revoked');
    await atBarrier(held.wait,paused);
    const contender = run('revoked');
    await atBarrier(waiting.wait,contender);
    await db.update(orgMembers).set({is_active:false}).where(membership);
    release.open();
    for (const result of await Promise.all([paused,contender])) assert.deepEqual(result,errorResult('Workspace membership required'));
    spy.mock.restore();
    await db.update(orgMembers).set({is_active:true}).where(membership);
    await db.update(oauthAuditEvents).set({metadata:{tool_name:'task_bulk_update',idempotency_key:'corrupt',result:null}})
      .where(eq(oauthAuditEvents.org_id,org_id));
    assert.deepEqual(await run('corrupt'),errorResult('Check the original receipt before trying again.'));
    assert.deepEqual(await facts(),baseline);
  } finally {
    release.open();
    await socket.close();
    for (const table of [oauthAuditEvents,attentionItems,notifications,taskActivity,tasks,projects,mcpTokens,orgMembers]) {
      await db.delete(table).where(eq(table.org_id,org_id));
    }
    await db.delete(orgs).where(eq(orgs.id,org_id));
    for (const id of members) await db.delete(users).where(eq(users.id,id));
  }
});
