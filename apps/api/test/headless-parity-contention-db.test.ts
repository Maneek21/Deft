import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import pg from 'pg';
import {and, eq, sql} from 'drizzle-orm';
import {agentEmployees,taskAssignees,taskWatchers,projectSpaces,oauthGrants, oauthAccessTokens, spaces, spaceMembers, orgs, users, orgMembers, projects, tasks, taskActivity, notifications, attentionItems, oauthAuditEvents, mcpTokens} from '@deft/db/schema';
import {closeDb, db, type DbTransaction} from '../src/lib/db.js';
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

async function bounded<T>(work:PromiseLike<T>, label:string, ms=2200) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve(work),new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(new Error('Timed out at ' + label)), ms);
    })]);
  } finally { clearTimeout(timer); }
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
  const inFlight = new Set<ReturnType<typeof humanTaskBulkUpdate>>();
  const submit = (...args:Parameters<typeof humanTaskBulkUpdate>) => {
    const call = humanTaskBulkUpdate(...args);
    inFlight.add(call);
    call.then(() => inFlight.delete(call), () => inFlight.delete(call));
    return call;
  };
  const run = (idempotency_key:string, task_ids = ids.slice(0,3), updates:Record<string,unknown> = {assignee_id:recipient}) =>
    submit({idempotency_key,task_ids,updates},ctx);
  const facts = async () => ({
    tasks: await db.select({id:tasks.id,assignee:tasks.assignee_id,priority:tasks.priority}).from(tasks)
      .where(eq(tasks.org_id,org_id)).orderBy(tasks.id),
    changes: (await db.select().from(taskActivity).where(eq(taskActivity.org_id,org_id))).length,
    attention: (await db.select().from(attentionItems).where(eq(attentionItems.org_id,org_id))).length,
    notices: (await db.select().from(notifications).where(eq(notifications.org_id,org_id))).length,
    receipts: (await db.select().from(oauthAuditEvents).where(eq(oauthAuditEvents.org_id,org_id))).length,
    delivered:delivered(),
  });
  let release = signal();
  const space_id = randomUUID();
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
    let held = signal(), holdNext = false;
    const secondHeld = signal();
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
      return Promise.resolve(reply).then(async result => {
        if (holdNext) {
          holdNext = false;
          secondHeld.open();
          await bounded(release.wait,'second hot key',9000);
        } else if (!owner) {
          owner = this;
          held.open();
          await bounded(release.wait, 'release winner', 9000);
        }
        return result;
      });
    });
    const atBarrier = async (gate: Promise<void>, request: ReturnType<typeof run>) =>
      bounded(Promise.race([gate,request.then(() => assert.fail('Request completed before reaching the lock barrier'))]),'winner');
    async function waitForBlock(request: ReturnType<typeof run>) {
      await atBarrier(held.wait,request);
      const pid = (owner as unknown as {processID:number}).processID;
      const end = Date.now() + 1800;
      do {
        const locks = await bounded(db.execute<{pid:number}>(sql`SELECT pid FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND ${pid}::int = ANY(pg_blocking_pids(pid))`),'pg_locks');
        if (locks.rows.length) {
          assert.equal(locks.rows.length,1);
          assert.notEqual(locks.rows[0]!.pid,pid);
          return;
        }
        await new Promise(resolve => setTimeout(resolve,10));
      } while (Date.now()<end);
      assert.fail('Missing server-side advisory lock waiter');
    }
    const key = 'x'.repeat(160) + 'tail';
    const calls = Array.from({length:20},() => run(key));
    await waitForBlock(Promise.race(calls));
    const different = await bounded(run('different',[ids[3]!],{priority:'p2'}),'different key');
    assert.equal(different.isError,false);
    release.open();
    const results = await Promise.all(calls);
    assert.ok(clients.size >= 3);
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
    assert.deepEqual(await run('fault',ids.slice(0,3),{assignee_id:members[2]!,priority:'p3'}),
      errorResult('The change could not be saved. No change was committed.'));
    assert.equal(failReceipt,false);
    assert.equal(receiptAttempts,4);
    assert.deepEqual(await facts(),baseline);

    held = signal(); release = signal(); owner = undefined;
    const paused = run('revoked');
    await atBarrier(held.wait,paused);
    const contender = run('revoked');
    await waitForBlock(contender);
    await db.update(orgMembers).set({is_active:false}).where(membership);
    release.open();
    for (const result of await Promise.all([paused,contender])) assert.deepEqual(result,errorResult('Workspace membership required'));
    await db.update(orgMembers).set({is_active:true}).where(membership);
    // Both calls start before the token is revoked. Neither may use the
    // earlier credential check to authorize the lookup after the wait.
    held = signal(); release = signal(); owner = undefined;
    const expired = [run('token-lost'),run('token-lost')];
    await waitForBlock(Promise.race(expired));
    await db.update(mcpTokens).set({revoked_at:new Date()}).where(eq(mcpTokens.id,token_id));
    release.open();
    const forbidden = errorResult('This connection cannot perform the requested action.');
    for (const result of await Promise.all(expired)) assert.deepEqual(result,forbidden);
    await db.update(mcpTokens).set({revoked_at:null}).where(eq(mcpTokens.id,token_id));
    assert.deepEqual(await facts(),baseline);

    const client_id = randomUUID(), grant_id = randomUUID();
    await db.insert(oauthGrants).values({id:grant_id,org_id,user_id,client_id,app_name:'Fixture',scopes:ctx.scopes});
    const tokens = [randomUUID(),randomUUID()];
    await db.insert(oauthAccessTokens).values(tokens.map(id => ({id,org_id,user_id,client_id,grant_id,
      token_hash:randomUUID(),resource:'https://example.invalid/mcp',scopes:ctx.scopes,expires_at:new Date(Date.now()+600000)})));
    const oauth = (id:string,key:string) => submit({idempotency_key:key,task_ids:[ids[3]!],updates:{priority:'p3'}},
      {...ctx,principal_kind:'oauth',client_id,grant_id,token_id:id});
    const granted = await oauth(tokens[0]!,'oauth');
    assert.equal(granted.isError,false);
    assert.deepEqual(await oauth(tokens[1]!,'oauth'),granted);
    for (const change of ['scope','expiry','access token','grant']) {
      await db.update(oauthAccessTokens).set({scopes:ctx.scopes,expires_at:new Date(Date.now()+600000),revoked_at:null})
        .where(eq(oauthAccessTokens.grant_id,grant_id));
      held = signal(); release = signal(); owner = undefined;
      const submitted = tokens.map(id => oauth(id,'first-' + change));
      await waitForBlock(Promise.race(submitted));
      if (change === 'grant') await db.update(oauthGrants).set({revoked_at:new Date()}).where(eq(oauthGrants.id,grant_id));
      else await db.update(oauthAccessTokens).set(change === 'scope' ? {scopes:[]} : change === 'expiry'
        ? {expires_at:new Date(0)} : {revoked_at:new Date()}).where(eq(oauthAccessTokens.grant_id,grant_id));
      release.open();
      for (const result of await Promise.all(submitted)) assert.deepEqual(result,forbidden);
    }
    await db.update(oauthGrants).set({revoked_at:null}).where(eq(oauthGrants.id,grant_id));
    held = signal(); release = signal(); owner = undefined;
    const revoked = tokens.map(id => oauth(id,'oauth'));
    await waitForBlock(Promise.race(revoked));
    await db.update(oauthGrants).set({revoked_at:new Date()}).where(eq(oauthGrants.id,grant_id));
    release.open();
    for (const result of await Promise.all(revoked)) assert.deepEqual(result,forbidden);

    // The server timestamp taken while both transactions wait must precede
    // the stored fallback timestamp. No wall-clock sleep or fake clock.
    held = signal(); release = signal(); owner = undefined;
    const implicit = () => submit({task_ids:[ids[3]!],updates:{priority:'p0'}},ctx);
    const fallback = [implicit(),implicit()];
    await waitForBlock(Promise.race(fallback));
    const barrier = await db.execute<{stamp:string}>(sql`select clock_timestamp()::timestamp::text as stamp`);
    release.open();
    const replies = await Promise.all(fallback);
    assert.equal(replies[0]!.isError,false);
    assert.deepEqual(replies[1],replies[0]);
    const stamped = await db.select({fresh:sql<boolean>`${oauthAuditEvents.created_at} >= ${barrier.rows[0]!.stamp}::timestamp`})
      .from(oauthAuditEvents).where(and(eq(oauthAuditEvents.org_id,org_id),
        sql`${oauthAuditEvents.metadata}->>'fallback_signature' IS NOT NULL`));
    assert.deepEqual(stamped,[{fresh:true}]);

    // Force a real timeout waiting on a different transaction. Verify that
    // the loser is safe to retry, then read the committed winner.
    held = signal(); release = signal(); owner = undefined;
    const winner = run('timeout');
    await atBarrier(held.wait,winner);
    const losing = run('timeout');
    await waitForBlock(losing);
    const loser = await bounded(losing,'lock timeout',5000);
    release.open();
    assert.deepEqual(loser,errorResult('Another request is in progress. Retry shortly with the same key and input.'));
    assert.deepEqual(await run('timeout'),await winner);
    // Occupy two slots with a winner and a confirmed waiter, then hold
    // the other hot key on the third connection until independent progress.
    held = signal(); release = signal(); owner = undefined;
    const hot = [run('hot-a'),run('hot-a')];
    await waitForBlock(Promise.race(hot));
    holdNext = true;
    const hotB = [run('hot-b'),run('hot-b')];
    await atBarrier(secondHeld.wait,Promise.race(hotB));
    const other = await bounded(run('independent',[ids[3]!],{priority:'p2'}),'independent call');
    assert.equal(other.isError,false);
    release.open();
    for (const answer of await Promise.all([...hot,...hotB])) assert.equal(answer.isError,false);
    spy.mock.restore();

    await db.insert(spaces).values({id:space_id,org_id,name:'Shared'});
    await db.insert(spaceMembers).values([user_id,recipient].map(id => ({user_id:id,space_id})));
    await db.update(projects).set({lead_id:user_id}).where(eq(projects.id,project_id));
    await db.update(orgMembers).set({role:'guest'}).where(membership);
    // Pause only after receipt insertion. Both rows proving the last common
    // space must still be protected in this transaction.
    held = signal(); release = signal();
    const holdReceipt = t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...params:unknown[]) {
      const reply = Reflect.apply(original,this,params);
      if (!(params[0] as {text?:string})?.text?.startsWith('insert into "oauth_audit_events"')) return reply;
      return Promise.resolve(reply).then(async result => { held.open(); await bounded(release.wait,'guest insert',9000); return result; });
    });
    const guest = run('guest',[ids[3]!]);
    await atBarrier(held.wait,guest);
    for (const id of [user_id,recipient]) {
      await assert.rejects(db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
        await tx.delete(spaceMembers).where(and(eq(spaceMembers.space_id,space_id),eq(spaceMembers.user_id,id)));
      }), (err:any) => (err.cause?.code ?? err.code) === '55P03');
    }
    for (const action of [
      async (tx:DbTransaction) => tx.update(spaces).set({name:'Other'}).where(eq(spaces.id,space_id)),
      async (tx:DbTransaction) => tx.update(orgMembers).set({is_active:false}).where(and(
        eq(orgMembers.org_id,org_id),eq(orgMembers.user_id,recipient))),
    ]) {
      await assert.rejects(db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
        await action(tx);
      }), (err:any) => (err.cause?.code ?? err.code) === '55P03');
    }
    release.open();
    assert.equal((await guest).isError,false);
    holdReceipt.mock.restore();
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id,space_id));
    const beforeDenied = await facts();
    const denied = await run('guest-lost',[ids[3]!],{assignee_id:recipient,priority:'p2'});
    assert.equal(denied.isError,true);
    assert.deepEqual(await facts(),beforeDenied);
    assert.equal(JSON.parse((await run('guest',[ids[3]!])).content[0]!.text).status,'already_completed');
    await db.update(orgMembers).set({role:'member'}).where(membership);

    const employee = randomUUID();
    await db.insert(users).values({id:employee,name:'Fixture worker',kind:'agent'});
    try {
      await db.insert(agentEmployees).values({org_id,user_id:employee,created_by:user_id,name:'Worker',
        slug:'worker',role:'custom',system_prompt:'Fixture'});
      held = signal(); release = signal();
      const holdAgent = t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...params:unknown[]) {
        const reply = Reflect.apply(original,this,params);
        if (!(params[0] as {text?:string})?.text?.startsWith('insert into "oauth_audit_events"')) return reply;
        return Promise.resolve(reply).then(async result => {
          held.open(); await bounded(release.wait,'employee insert',9000); return result;
        });
      });
      const assign = (key:string) => run(key,[ids[3]!],{assignee_id:employee});
      const pending = assign('employee');
      try {
        await atBarrier(held.wait,pending);
        const target = and(eq(agentEmployees.org_id,org_id),eq(agentEmployees.user_id,employee));
        for (const patch of [{is_active:false},{unhealthy:true},{is_deleted:true}]) {
          await assert.rejects(db.transaction(async tx => {
            await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
            await tx.update(agentEmployees).set(patch).where(target);
          }), (err:any) => (err.cause?.code ?? err.code) === '55P03');
        }
        release.open();
        assert.equal((await pending).isError,false);
        holdAgent.mock.restore();
        await db.update(agentEmployees).set({unhealthy:true}).where(target);
        assert.equal((await assign('unhealthy')).isError,true);
      } finally { release.open(); await Promise.allSettled([pending]); }
    } finally {
      await db.update(tasks).set({assignee_id:recipient}).where(eq(tasks.id,ids[3]!));
      await db.delete(agentEmployees).where(eq(agentEmployees.org_id,org_id));
      await db.delete(users).where(eq(users.id,employee));
    }

    // A failed attention projection cannot turn a durable result into a
    // failed write. Log only the operation, never the exception contents.
    const poolQuery = pg.Pool.prototype.query;
    const failSync = t.mock.method(pg.Pool.prototype,'query',function(this:pg.Pool,...params:unknown[]) {
      if ((params[0] as {text?:string})?.text?.includes('from "attention_events"')) throw new Error('Sensitive detail');
      return Reflect.apply(poolQuery,this,params);
    });
    const warnings = t.mock.method(console,'warn',() => {});
    const grouped = () => run('sync-fault',ids.slice(0,3),{assignee_id:members[2]!});
    const saved = await grouped();
    failSync.mock.restore();
    assert.equal(saved.isError,false);
    assert.deepEqual(await grouped(),saved);
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments),[['Bulk task attention sync failed']]);
    warnings.mock.restore();
    const beforeCorrupt = await facts();
    await db.update(oauthAuditEvents).set({metadata:{tool_name:'task_bulk_update',idempotency_key:'corrupt',result:null}})
      .where(eq(oauthAuditEvents.org_id,org_id));
    assert.deepEqual(await run('corrupt'),errorResult('Check the original receipt before trying again.'));
    assert.deepEqual(await facts(),beforeCorrupt);
  } finally {
    release.open();
    await bounded(Promise.allSettled([...inFlight]),'drain outstanding writes',15000);
    await socket.close();
    await db.delete(spaceMembers).where(eq(spaceMembers.space_id,space_id));
    for (const table of [spaces,oauthAccessTokens,oauthGrants,oauthAuditEvents,attentionItems,notifications,taskActivity,tasks,projects,mcpTokens,orgMembers]) {
      await db.delete(table).where(eq(table.org_id,org_id));
    }
    await db.delete(orgs).where(eq(orgs.id,org_id));
    for (const id of members) await db.delete(users).where(eq(users.id,id));
  }
});

for (const access of ['watcher','co-assignee','project link','space member']) {
  test('sole ' + access + ' access is protected through commit and rechecked after revocation', {
    skip: !url, timeout: 20000,
  }, async t => {
    const org_id = randomUUID(), user_id = randomUUID(), other = randomUUID();
    const project_id = randomUUID(), task_id = randomUUID(), space_id = randomUUID();
    const ctx = {org_id,user_id,role:access === 'watcher' ? 'member' as const : 'guest' as const,scopes:['write:tasks']};
    const run = (key:string) => humanTaskBulkUpdate({task_ids:[task_id],updates:{priority:'p2'},idempotency_key:key},ctx);
    const held = signal(), release = signal();
    let pending:ReturnType<typeof run> | undefined;
    await db.insert(orgs).values({id:org_id,name:'Access',slug:org_id});
    try {
      await db.insert(users).values([user_id,other].map(id => ({id,name:id})));
      await db.insert(orgMembers).values([{org_id,user_id,role:ctx.role},{org_id,user_id:other,role:'member'}]);
      await db.insert(projects).values({id:project_id,org_id,name:'Access',prefix:'W',lead_id:other});
      const room = access === 'project link' || access === 'space member';
      await db.insert(tasks).values({id:task_id,org_id,project_id,created_by:other,assignee_id:other,
        title:'Witness',number:1,priority:'p1',metadata:room ? {} : {visibility:'restricted'}});
      if (room) {
        await db.insert(spaces).values({id:space_id,org_id,name:'Access'});
        await db.insert(spaceMembers).values({space_id,user_id});
        await db.insert(projectSpaces).values({space_id,project_id});
      } else if (access === 'watcher') await db.insert(taskWatchers).values({task_id,user_id});
      else await db.insert(taskAssignees).values({task_id,user_id});

      const revoke = async (tx:DbTransaction) => {
        if (access === 'watcher') await tx.delete(taskWatchers).where(eq(taskWatchers.task_id,task_id));
        if (access === 'co-assignee') await tx.delete(taskAssignees).where(eq(taskAssignees.task_id,task_id));
        if (access === 'project link') await tx.delete(projectSpaces).where(eq(projectSpaces.project_id,project_id));
        if (access === 'space member') await tx.delete(spaceMembers).where(eq(spaceMembers.space_id,space_id));
      };
      const original = pg.Client.prototype.query;
      const pause = t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...params:unknown[]) {
        const reply = Reflect.apply(original,this,params);
        if (!(params[0] as {text?:string})?.text?.startsWith('insert into "oauth_audit_events"')) return reply;
        return Promise.resolve(reply).then(async result => {
          held.open(); await bounded(release.wait,'release sole witness',7000); return result;
        });
      });
      pending = run('initial');
      await bounded(Promise.race([held.wait,pending.then(() => assert.fail('Did not reach insert'))]),'receipt insert');
      const blocked = async (action:(tx:DbTransaction) => Promise<unknown>) => {
        await assert.rejects(db.transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
          await action(tx);
        }), (err:any) => (err.cause?.code ?? err.code) === '55P03');
      };
      await blocked(revoke);
      if (room) await blocked(async tx => tx.update(spaces).set({name:'Changed'}).where(eq(spaces.id,space_id)));
      release.open();
      assert.equal((await pending).isError,false);
      pause.mock.restore();
      await db.transaction(revoke);
      assert.equal((await run('revoked')).isError,true);
      const retry = await run('initial');
      if (ctx.role === 'member') assert.equal(retry.isError,true);
      else assert.equal(JSON.parse(retry.content[0]!.text).status,'already_completed');
      assert.ok(!JSON.stringify(retry).includes(task_id));
      assert.equal((await db.select().from(taskActivity).where(eq(taskActivity.org_id,org_id))).length,1);
      assert.equal((await db.select().from(oauthAuditEvents).where(eq(oauthAuditEvents.org_id,org_id))).length,1);
    } finally {
      release.open();
      if (pending) await Promise.allSettled([pending]);
      await db.delete(projectSpaces).where(eq(projectSpaces.project_id,project_id));
      await db.delete(spaceMembers).where(eq(spaceMembers.space_id,space_id));
      for (const table of [oauthAuditEvents,taskActivity,tasks,projects,spaces,orgMembers]) {
        await db.delete(table).where(eq(table.org_id,org_id));
      }
      await db.delete(orgs).where(eq(orgs.id,org_id));
      for (const id of [user_id,other]) await db.delete(users).where(eq(users.id,id));
    }
  });
}
