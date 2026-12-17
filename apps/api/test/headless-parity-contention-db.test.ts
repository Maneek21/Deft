import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import pg from 'pg';
import {and, eq, sql} from 'drizzle-orm';
import {agentEmployees,taskAssignees,taskWatchers,projectSpaces,oauthGrants, oauthAccessTokens, spaces, spaceMembers, orgs, users, orgMembers, projects, tasks, taskActivity, notifications, attentionItems, oauthAuditEvents, mcpTokens} from '@deft/db/schema';
import {closeDb, db, type DbTransaction} from '../src/lib/db.js';
import {setupSocket} from '../src/socket.js';
import {bulkUpdateTasks} from '../src/lib/task-bulk-update.js';
import {humanTaskBulkUpdate as invokeBulk,timedBulkTransaction} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {errorResult} from '../src/lib/mcp-tools/types.js';
import {enrichOAuthAuditActions} from '../src/lib/oauth-audit-receipts.js';
import {humanActivityQuery} from '../src/lib/mcp-tools/human/domains/triage.js';
import {withIdempotency} from '../src/lib/mcp-tools/human/idempotency.js';
import {safeTestDatabaseUrl} from './fixtures/safe-test-database.js';

async function humanTaskBulkUpdate(...[args,ctx]: Parameters<typeof invokeBulk>) {
  let finish: (() => Promise<void>) | undefined;
  const answer = await invokeBulk(args,{requestStartedAtMs:performance.now(),
    ...(ctx.principal_kind ? {afterResponse:(callback:()=>Promise<void>)=>{finish=callback;}} : {}),...ctx});
  await finish?.();
  return answer;
}

const url = safeTestDatabaseUrl();
if (process.env.DEFT_API_TEST_SHARD && !url) throw new Error('Parity tests require a disposable database');
after(closeDb);

for (const outcome of ['COMMIT','ROLLBACK'] as const) {
  test('bulk local settings restore on the next command after '+outcome,{skip:!url,timeout:15000},async()=>{
    const client=await db.$client.connect();
    // Hold one real pool checkout across both boundary reads. No intervening
    // query, client replacement or reset can conceal a session-level setting.
    const settings=async()=>{
      const result=await client.query(`SELECT pg_backend_pid() AS pid,
        current_setting('lock_timeout') AS lock_text, current_setting('statement_timeout') AS statement_text,
        l.setting::int AS lock_ms, s.setting::int AS statement_ms
        FROM pg_settings l CROSS JOIN pg_settings s WHERE l.name='lock_timeout' AND s.name='statement_timeout'`);
      return result.rows[0] as {pid:number;lock_text:string;statement_text:string;lock_ms:number;statement_ms:number};
    };
    let clean=false;
    try {
      const baseline=await settings();
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const guard=timedBulkTransaction(client,()=>12000);
      await guard.setup();
      const inside=await settings();
      assert.equal(inside.pid,baseline.pid);
      assert.equal(inside.lock_ms,Math.min(baseline.lock_ms||3000,3000));
      assert.equal(inside.statement_ms,Math.min(baseline.statement_ms||3500,3500));
      assert.equal((await client.query(outcome)).command,outcome);
      assert.deepEqual(await settings(),baseline);
      clean=true;
    } finally {client.release(!clean);}
  });
}

test('tighter startup limits survive bulk setup and both boundaries on the same backend',{skip:!url,timeout:15000},async()=>{
  const pool=new pg.Pool({connectionString:url,max:1,options:'-c lock_timeout=500 -c statement_timeout=600'});
  try {
    const client=await pool.connect();
    try {
      const settings=async()=>(await client.query(`SELECT pg_backend_pid() AS pid,
        current_setting('lock_timeout') AS lock_text, current_setting('statement_timeout') AS statement_text`)).rows[0];
      const baseline=await settings();
      assert.equal(baseline.lock_text,'500ms');
      assert.equal(baseline.statement_text,'600ms');
      for(const boundary of ['COMMIT','ROLLBACK']){
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await timedBulkTransaction(client,()=>12000).setup();
        assert.deepEqual(await settings(),baseline);
        assert.equal((await client.query(boundary)).command,boundary);
        assert.deepEqual(await settings(),baseline);
      }
    } finally {client.release(true);}
  } finally {await pool.end();}
});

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
    receipts: (await db.select().from(oauthAuditEvents).where(and(eq(oauthAuditEvents.org_id,org_id),
      sql`${oauthAuditEvents.metadata}->>'idempotency_key' IS NOT NULL`))).length,
    history: (await db.select().from(oauthAuditEvents).where(and(eq(oauthAuditEvents.org_id,org_id),
      sql`${oauthAuditEvents.metadata}->'idempotency_key' = 'null'::jsonb`))).length,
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
    const unchanged={task_ids:ids.slice(0,3),updates:{assignee_id:recipient},idempotency_key:'noop'};
    const transport={...ctx,requestStartedAtMs:performance.now()};
    const refused=await invokeBulk(unchanged,transport);
    assert.deepEqual(refused.structuredContent,{code:'ATTEMPT_NOT_APPLIED',retryable:true});
    assert.deepEqual(await facts(),committed);
    const noop = await run('noop');
    assert.deepEqual(await invokeBulk(unchanged,{...transport,requestStartedAtMs:performance.now()}),noop);
    assert.equal(JSON.parse(noop.content[0]!.text).updated,0);
    assert.deepEqual(await run('noop'),noop);
    const baseline = {...committed,receipts:3};
    assert.deepEqual(await facts(),baseline);
    failReceipt = true;
    assert.deepEqual(await run('fault',ids.slice(0,3),{assignee_id:members[2]!,priority:'p3'}),
      errorResult('Check the original receipt before trying again.'));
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
    // Only the handler uses the offset connection. The independent observer
    // creates a UTC wall time and measures the remaining interval as instants.
    for (const [zone,offset] of [['Asia/Kolkata',19800],['America/Phoenix',-25200]] as const) {
      const pool=new pg.Pool({connectionString:url,max:1,options:'-c timezone='+zone});
      try {
        const session=await pool.query('SELECT pg_backend_pid() AS pid, extract(timezone from now())::int AS seconds');
        assert.equal(session.rows[0].seconds,offset);
        const pid=session.rows[0].pid;
        for (const pad of [0,0.05]) for (const replay of [false,true]) {
          const input = {idempotency_key:zone+(replay ? 'natural-replay':'natural-write')+pad,
            task_ids:ids.slice(0,3),updates:replay ? {priority:pad ? 'p1':'p0'} : {assignee_id:members[2]!}};
          const natural = async () => {
            const checkout=t.mock.method(db.$client,'connect',pool.connect.bind(pool));
            try {
              return await submit(input,{...ctx,principal_kind:'oauth',client_id,grant_id,token_id:tokens[0]!});
            } finally {checkout.mock.restore();}
          };
          if (replay) {
            const saved=await natural();
            assert.equal(saved.isError,false);
            assert.deepEqual(await natural(),saved);
          }
          const prior=await facts();
          let waiting:ReturnType<typeof natural> | undefined;
          // No credential changes after dispatch. Hold the task until the
          // database clock reaches expiry or 50 ms past it.
          await db.transaction(async tx => {
            await tx.select({id:tasks.id}).from(tasks).where(eq(tasks.id,ids[0]!)).for('update');
            await db.update(oauthAccessTokens).set({expires_at:sql`timezone('UTC',clock_timestamp()) + interval '1500 milliseconds'`})
              .where(eq(oauthAccessTokens.id,tokens[0]!));
            waiting=natural();
            const end=performance.now()+1200;
            let blocked=false;
            while (performance.now()<end) {
              const result=await tx.execute(sql`SELECT 1 FROM pg_locks
                WHERE pid=${pid} AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
              if (result.rows.length) {blocked=true; break;}
              await new Promise(resolve=>setTimeout(resolve,10));
            }
            assert.ok(blocked,zone+' target lock must block before expiry');
            await tx.execute(sql`SELECT pg_sleep(greatest(0,extract(epoch from
              ((expires_at AT TIME ZONE 'UTC') - clock_timestamp()))) + ${pad}::double precision)
              FROM oauth_access_tokens WHERE id=${tokens[0]!}`);
          });
          assert.deepEqual(await bounded(waiting!,'natural expiry '+zone),forbidden);
          assert.deepEqual(await facts(),prior);
          await db.update(oauthAccessTokens).set({expires_at:sql`timezone('UTC',clock_timestamp()) + interval '10 minutes'`})
            .where(eq(oauthAccessTokens.id,tokens[0]!));
        }
      } finally {await pool.end();}
    }
    for (const change of ['scope','grant scope','expiry','access token','grant']) {
      await db.update(oauthGrants).set({scopes:ctx.scopes}).where(eq(oauthGrants.id,grant_id));
      await db.update(oauthAccessTokens).set({scopes:ctx.scopes,expires_at:new Date(Date.now()+600000),revoked_at:null})
        .where(eq(oauthAccessTokens.grant_id,grant_id));
      held = signal(); release = signal(); owner = undefined;
      const submitted = tokens.map(id => oauth(id,'first-' + change));
      await waitForBlock(Promise.race(submitted));
      if (change === 'grant scope') await db.update(oauthGrants).set({scopes:[]}).where(eq(oauthGrants.id,grant_id));
      else if (change === 'grant') await db.update(oauthGrants).set({revoked_at:new Date()}).where(eq(oauthGrants.id,grant_id));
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
    // the explicit receipt timestamp. No wall-clock sleep or fake clock.
    held = signal(); release = signal(); owner = undefined;
    const target=ids[3]!;
    const keyed = () => run('stamp',[target],{priority:'p0'});
    const concurrent = [keyed(),keyed()];
    await waitForBlock(Promise.race(concurrent));
    const barrier = await db.execute<{stamp:string}>(sql`select timezone('UTC',clock_timestamp())::text as stamp`);
    release.open();
    const replies = await Promise.all(concurrent);
    assert.equal(replies[0]!.isError,false);
    assert.deepEqual(replies[1],replies[0]);
    const stamped = await db.select({fresh:sql<boolean>`${oauthAuditEvents.created_at} >= ${barrier.rows[0]!.stamp}::timestamp`})
      .from(oauthAuditEvents).where(and(eq(oauthAuditEvents.org_id,org_id),
        sql`${oauthAuditEvents.metadata}->>'idempotency_key' = 'stamp'`));
    assert.deepEqual(stamped,[{fresh:true}]);

    const east=new pg.Pool({connectionString:url,max:1,options:'-c timezone=Asia/Kolkata'});
    const west=new pg.Pool({connectionString:url,max:1,options:'-c timezone=America/Phoenix'});
    try {
      for(const [from,to,seconds] of [[east,west,19800],[west,east,-25200]] as const){
        const label='unkeyed bulk '+(from===east?'Kolkata to Phoenix':'Phoenix to Kolkata');
        const offset=async(pool:pg.Pool)=>(await pool.query('select extract(timezone from now())::int as seconds')).rows[0].seconds;
        assert.equal(await offset(from),seconds);
        assert.equal(await offset(to),from===east?-25200:19800);
        const inZone=async(pool:pg.Pool,priority:string,idempotency_key?:string)=>{
          const checkout=t.mock.method(db.$client,'connect',pool.connect.bind(pool));
          try {return await submit({task_ids:[target],updates:{priority},idempotency_key},ctx);}
          finally {checkout.mock.restore();}
        };
        const change=async(pool:pg.Pool,priority:string)=>{
          const result=await inZone(pool,priority);
          assert.equal(result.isError,false,label);
          assert.deepEqual(JSON.parse(result.content[0]!.text).updated_ids,[target],label);
          const snapshot=await facts();
          assert.equal(snapshot.tasks.find(row=>row.id===target)?.priority,priority,label);
          return snapshot;
        };
        const reset=()=>db.update(tasks).set({priority:'p0'}).where(and(eq(tasks.org_id,org_id),eq(tasks.id,target)));
        await reset();
        const stampKey='stamp-'+seconds;
        const utc=async()=>(await db.execute<{stamp:string}>(sql`SELECT timezone('UTC',clock_timestamp())::text AS stamp`)).rows[0]!.stamp;
        const lower=await utc();
        const keyedChange=await inZone(from,'p2',stampKey);
        const upper=await utc();
        assert.equal(JSON.parse(keyedChange.content[0]!.text).updated,1,label);
        const bracket=await db.select({inRange:sql<boolean>`${oauthAuditEvents.created_at}
          BETWEEN ${lower}::timestamp AND ${upper}::timestamp`}).from(oauthAuditEvents)
          .where(and(eq(oauthAuditEvents.org_id,org_id),sql`${oauthAuditEvents.metadata}->>'idempotency_key' = ${stampKey}`));
        assert.deepEqual(bracket,[{inRange:true}],label);
        const keyedFacts=await facts();
        assert.deepEqual(await inZone(to,'p2',stampKey),keyedChange,label);
        assert.deepEqual(await facts(),keyedFacts,label);
        t.diagnostic(label+' keyed UTC insert bracket and opposite-zone replay passed');
        await reset();
        const before=await facts();
        await change(from,'p3');
        await reset();
        const repeated=await change(to,'p3');
        assert.equal(repeated.changes,before.changes+2,label);
        assert.equal(repeated.delivered,before.delivered+2,label);
        assert.equal(repeated.history,before.history+2,label);
        const unchanged=await inZone(to,'p3','  ');
        assert.equal(JSON.parse(unchanged.content[0]!.text).updated,0,label);
        assert.deepEqual(await facts(),{...repeated,history:repeated.history+1},label);
        await change(to,'p2');
        const final=await change(from,'p3');
        assert.equal(final.changes,before.changes+4,label);
        assert.equal(final.delivered,before.delivered+4,label);
        assert.equal(final.receipts,before.receipts,label);
        assert.equal(final.history,before.history+5,label);
        assert.equal(final.notices,before.notices,label);
        assert.deepEqual(await inZone(to,'p0','stamp'),replies[0],label);
        assert.deepEqual(await facts(),final,label);
        t.diagnostic(label+' intentional repeat, unchanged, A to B to A and explicit replay passed');
      }
    } finally {await Promise.all([east.end(),west.end()]);}
    const beforePair=await facts();
    const implicit=()=>submit({task_ids:[target],updates:{priority:'p0'}},ctx);
    const pair=await Promise.all([implicit(),implicit()]);
    assert.deepEqual(pair.map(r=>JSON.parse(r.content[0]!.text).updated).sort(),[0,1]);
    const afterPair=await facts();
    assert.equal(afterPair.changes,beforePair.changes+1);
    assert.equal(afterPair.delivered,beforePair.delivered+1);
    assert.equal(afterPair.receipts,beforePair.receipts);
    assert.equal(afterPair.history,beforePair.history+2);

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
    // the other hot key on the third connection during the nonbulk probe.
    held = signal(); release = signal(); owner = undefined;
    const hot = [run('hot-a'),run('hot-a')];
    await waitForBlock(Promise.race(hot));
    holdNext = true;
    const hotB = [run('hot-b'),run('hot-b')];
    await atBarrier(secondHeld.wait,Promise.race(hotB));
    const overflow=Array.from({length:60},(_,i)=>run('overflow-'+i));
    const probe=await bounded(db.execute(sql`SELECT 1 AS ok`),'nonbulk checkout');
    assert.equal(probe.rows[0]?.ok,1);
    for (const answer of await Promise.all(overflow)) assert.deepEqual(answer.structuredContent,
      {code:'ATTEMPT_NOT_APPLIED',retryable:true});
    release.open();
    for (const answer of await Promise.all([...hot,...hotB])) assert.equal(answer.isError,false);
    assert.equal((await run('independent',[ids[3]!],{priority:'p2'})).isError,false);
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
      // Both surfaces see independently owned live tasks. Only the MCP
      // transaction requires an eligible employee even with active membership.
      const twin = [randomUUID(),randomUUID()];
      const owner = members[2]!;
      await db.update(projects).set({lead_id:owner}).where(eq(projects.id,project_id));
      await db.insert(tasks).values(twin.map((id,i)=>({id,org_id,project_id,created_by:owner,
        number:10+i,title:'Assignee comparison',priority:'p1' as const})));
      const web = (task_ids:string[],updates:Parameters<typeof bulkUpdateTasks>[0]['updates']) =>
        bulkUpdateTasks({task_ids,updates},{orgId:org_id,userId:user_id});
      const assigned = async (id:string) => (await db.select({id:tasks.assignee_id}).from(tasks)
        .where(eq(tasks.id,id)))[0]!.id;
      await db.insert(orgMembers).values({org_id,user_id:employee,role:'member'});
      try {
        const healthy={is_active:true,is_deleted:false,unhealthy:false};
        for (const [label,patch] of Object.entries({paused:{is_active:false},deleted:{is_deleted:true},unhealthy:{unhealthy:true}})) {
          await db.update(agentEmployees).set({...healthy,...patch}).where(eq(agentEmployees.user_id,employee));
          await db.update(tasks).set({assignee_id:null}).where(eq(tasks.id,twin[0]!));
          assert.equal((await web([twin[0]!],{assignee_id:employee})).updated,1);
          assert.equal(await assigned(twin[0]!),employee);
          const prior=await facts();
          assert.deepEqual(await run('ineligible-'+label,[twin[1]!],{assignee_id:employee}),
            errorResult('INVALID_ASSIGNEE: Choose an active workspace member or an active, healthy, nondeleted agent.'));
          assert.deepEqual(await facts(),prior);
        }
        await db.update(agentEmployees).set(healthy).where(eq(agentEmployees.user_id,employee));
        for (const id of [employee,recipient]) {
          assert.equal((await run('assign-'+id,[twin[1]!],{assignee_id:id})).isError,false);
          assert.equal(await assigned(twin[1]!),id);
        }
      } finally {
        await db.update(tasks).set({assignee_id:null}).where(eq(tasks.assignee_id,employee));
        await db.delete(orgMembers).where(and(eq(orgMembers.org_id,org_id),eq(orgMembers.user_id,employee)));
      }

      const deletedProject=randomUUID();
      const archived=[randomUUID(),randomUUID()];
      await db.insert(projects).values({org_id,id:deletedProject,name:'Lifecycle',prefix:'LC',lead_id:owner});
      await db.insert(tasks).values(archived.map((id,i)=>({id,org_id,project_id:deletedProject,
        created_by:owner,number:i+1,title:'Live task',priority:'p1' as const})));
      await db.update(projects).set({is_deleted:true}).where(eq(projects.id,deletedProject));
      for (const mixed of [false,true]) {
        const priority=mixed?'p3':'p2';
        const webIds=mixed ? [archived[0]!,twin[0]!] : [archived[0]!];
        assert.equal((await web(webIds,{priority})).updated,webIds.length);
        const snapshot=await facts();
        for (const id of webIds) assert.equal(snapshot.tasks.find(row=>row.id===id)?.priority,priority);
        const mcpIds=mixed ? [archived[1]!,twin[1]!] : [archived[1]!];
        assert.deepEqual(await run('lifecycle-'+mixed,mcpIds,{priority}),
          errorResult('TASK_NOT_FOUND: Choose accessible tasks in a live project.'));
        assert.deepEqual(await facts(),snapshot);
      }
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
    let finish:(()=>Promise<void>)|undefined;
    const grouped = () => submit({task_ids:ids.slice(0,3),updates:{assignee_id:members[2]!},idempotency_key:'sync-fault'},
      {...ctx,afterResponse:callback=>{finish=callback;}});

    const saved = await grouped();
    assert.ok(finish);
    assert.equal(warnings.mock.calls.length,0);
    await Promise.all([finish(),finish()]);
    failSync.mock.restore();
    assert.equal(saved.isError,false);
    assert.deepEqual(await grouped(),saved);
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments),[['Bulk task attention sync failed']]);
    warnings.mock.restore();
    const beforeCorrupt = await facts();
    await db.update(oauthAuditEvents).set({metadata:{tool_name:'task_bulk_update',idempotency_key:'corrupt',result:null}})
      .where(and(eq(oauthAuditEvents.org_id,org_id),sql`${oauthAuditEvents.metadata}->>'idempotency_key' IS NOT NULL`));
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

for(const principal_kind of ['human','oauth'] as const){
  test('unkeyed '+principal_kind+' bulk history is atomic and visibility filtered in Settings and activity',
    {skip:!url,timeout:20000},async t=>{
    const org_id=randomUUID(),user_id=randomUUID(),other=randomUUID(),project_id=randomUUID();
    const token_id=randomUUID(),client=randomUUID(),grant=randomUUID();
    const oauth=principal_kind==='oauth';
    const clientId=oauth?client:'personal-token:'+token_id;
    const ctx={org_id,user_id,role:'member' as const,principal_kind,token_id,scopes:['write:tasks','read:workspace'],
      ...(oauth?{client_id:client,grant_id:grant}:{})};
    const ids=[randomUUID(),randomUUID()];
    const input={task_ids:ids,updates:{priority:'p3'}};
    const run=()=>humanTaskBulkUpdate(input,ctx);
    const member=and(eq(orgMembers.org_id,org_id),eq(orgMembers.user_id,user_id));
    const rows=(org=org_id,reader=user_id,connection=clientId,grantId=grant)=>db.select({
      id:oauthAuditEvents.id,event:oauthAuditEvents.event,metadata:oauthAuditEvents.metadata,created_at:oauthAuditEvents.created_at,
    }).from(oauthAuditEvents).where(and(eq(oauthAuditEvents.org_id,org),eq(oauthAuditEvents.user_id,reader),
      eq(oauthAuditEvents.client_id,connection),oauth?sql`${oauthAuditEvents.metadata}->>'grant_id' = ${grantId}`:undefined));
    const activity=async()=>JSON.parse((await humanActivityQuery({tool_name:'task_bulk_update'},ctx)).content[0]!.text);
    const verify=async(detail:string)=>{
      const settings=await enrichOAuthAuditActions(org_id,user_id,await rows());
      const feed=await activity();
      for(const actions of [settings,feed]){
        assert.deepEqual(actions.map((a:{receipt:{title:string;detail:string}})=>[a.receipt.title,a.receipt.detail]).sort(),
          [['Updated tasks','0 tasks'],['Updated tasks',detail]].sort());
        const serialized=JSON.stringify(actions);
        for(const value of [...ids,'Private task','"result"','updated_ids','_meta','fallback_signature'])assert.ok(!serialized.includes(value));
      }
    };
    await db.insert(orgs).values({id:org_id,name:'History',slug:org_id});
    try {
      await db.insert(users).values([user_id,other].map(id=>({id,name:id})));
      await db.insert(orgMembers).values([user_id,other].map(id=>({org_id,user_id:id,role:'member' as const})));
      if(oauth){
        await db.insert(oauthGrants).values({id:grant,org_id,user_id,client_id:client,app_name:'History',scopes:ctx.scopes});
        await db.insert(oauthAccessTokens).values({id:token_id,org_id,user_id,client_id:client,grant_id:grant,scopes:ctx.scopes,
          token_hash:randomUUID(),resource:'https://example.invalid/mcp',expires_at:sql`timezone('UTC',clock_timestamp()) + interval '10 minutes'`});
      }else await db.insert(mcpTokens).values({org_id,user_id,id:token_id,principal_kind:'human',name:'History',
        token_hash:randomUUID(),token_prefix:randomUUID().slice(0,18),scopes:ctx.scopes});
      await db.insert(projects).values({id:project_id,org_id,name:'History',prefix:'HIS'});
      await db.insert(tasks).values(ids.map((id,i)=>({id,org_id,project_id,number:i+1,priority:'p1' as const,
        created_by:i?other:user_id,title:'Private task'})));
      // Let PostgreSQL insert the row, then exhaust the commit budget with
      // enough time left for a real acknowledged rollback.
      let now=20000,inserted=false,rolledBack=false;
      const clock=t.mock.method(performance,'now',()=>now);
      const original=pg.Client.prototype.query;
      const spy=t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...params:unknown[]){
        const reply=Reflect.apply(original,this,params);
        if(params[0]==='ROLLBACK')rolledBack=true;
        if(!(params[0] as {text?:string})?.text?.startsWith('insert into "oauth_audit_events"'))return reply;
        return Promise.resolve(reply).then(value=>{inserted=true;now=30600;return value;});
      });
      try {assert.deepEqual((await run()).structuredContent,{code:'ATTEMPT_NOT_APPLIED',retryable:true});}
      finally {spy.mock.restore();clock.mock.restore();}
      assert.ok(inserted && rolledBack);
      assert.deepEqual(await rows(),[]);
      assert.deepEqual(await db.select().from(taskActivity).where(eq(taskActivity.org_id,org_id)),[]);
      assert.deepEqual((await db.select().from(tasks).where(eq(tasks.org_id,org_id))).map(r=>r.priority),['p1','p1']);
      for(const count of [2,0])assert.equal(JSON.parse((await run()).content[0]!.text).updated,count);
      const saved=await rows();
      assert.equal(saved.length,2);
      assert.deepEqual(await rows(randomUUID()),[]);
      assert.deepEqual(await rows(org_id,other),[]);
      assert.deepEqual(await rows(org_id,user_id,randomUUID()),[]);
      if(oauth)assert.deepEqual(await rows(org_id,user_id,clientId,randomUUID()),[]);
      for(const row of saved){
        assert.equal(row.metadata.idempotency_key,null);
        assert.equal(row.metadata.grant_id,oauth?grant:null);
        assert.doesNotMatch(JSON.stringify(row.metadata),/fallback|_meta|receiptMac|signature|digest/);
      }
      const match=await db.select().from(oauthAuditEvents).where(and(eq(oauthAuditEvents.org_id,org_id),
        sql`(${oauthAuditEvents.metadata}->>'idempotency_key' IS NOT NULL OR
          ${oauthAuditEvents.metadata}->>'fallback_signature' IS NOT NULL OR
          ${oauthAuditEvents.metadata}->>'idempotency_digest' IS NOT NULL)`));
      assert.deepEqual(match,[]);
      // A literal key called "null" and the former implicit signature must
      // both miss. The probe returns an error to avoid storing its own result.
      for(const idempotency_key of ['null',undefined]){
        const miss=errorResult('lookup missed');
        assert.deepEqual(await withIdempotency('task_bulk_update',{...input,idempotency_key},ctx,async()=>miss),miss);
      }
      await verify('2 tasks: priority');
      await db.update(orgMembers).set({role:'guest'}).where(member);
      await verify('1 task: priority');
      await db.update(tasks).set({is_deleted:true}).where(and(eq(tasks.org_id,org_id),eq(tasks.id,ids[1]!)));
      await verify('1 task: priority');
      // History still counts a formerly updated task the reader created,
      // while excluding the other task and exposing neither title nor ID.
      await db.update(tasks).set({is_deleted:true}).where(and(eq(tasks.org_id,org_id),eq(tasks.id,ids[0]!)));
      await verify('1 task: priority');
      await db.update(orgMembers).set({is_active:false}).where(member);
      assert.deepEqual(await activity(),[]);
    } finally {
      for(const table of [oauthAccessTokens,oauthGrants,oauthAuditEvents,taskActivity,tasks,projects,mcpTokens,orgMembers]){
        await db.delete(table).where(eq(table.org_id,org_id));
      }
      await db.delete(orgs).where(eq(orgs.id,org_id));
      for(const id of [user_id,other])await db.delete(users).where(eq(users.id,id));
    }
  });
}

for (const access of ['watcher','co-assignee','project link','space member','lead']) {
  test('sole ' + access + ' access is protected through commit and rechecked after revocation', {
    skip: !url, timeout: 20000,
  }, async t => {
    const org_id = randomUUID(), user_id = randomUUID(), other = randomUUID();
    const project_id = randomUUID(), task_id = randomUUID(), space_id = randomUUID();
    const token_id=randomUUID(),client_id=randomUUID(),grant_id=randomUUID();
    const ctx = {org_id,user_id,token_id,...(access==='lead' ? {principal_kind:'oauth' as const,client_id,grant_id} : {principal_kind:'human' as const}),
      role:access === 'watcher' ? 'member' as const : 'guest' as const,scopes:['write:tasks']};
    const run = (key:string) => humanTaskBulkUpdate({task_ids:[task_id],updates:{priority:'p2'},idempotency_key:key},ctx);
    const held = signal(), release = signal();
    let pending:ReturnType<typeof run> | undefined;
    let reassignment:ReturnType<typeof bulkUpdateTasks> | undefined;
    let holder=0;
    await db.insert(orgs).values({id:org_id,name:'Access',slug:org_id});
    try {
      await db.insert(users).values([user_id,other].map(id => ({id,name:id})));
      await db.insert(orgMembers).values([{org_id,user_id,role:ctx.role},{org_id,user_id:other,role:'member'}]);
      if(access==='lead') {
        await db.insert(oauthGrants).values({id:grant_id,org_id,user_id,client_id,app_name:'Fixture',scopes:ctx.scopes});
        await db.insert(oauthAccessTokens).values({id:token_id,org_id,user_id,client_id,grant_id,
          token_hash:randomUUID(),resource:'https://example.invalid/mcp',scopes:ctx.scopes,expires_at:new Date(Date.now()+600000)});
      } else await db.insert(mcpTokens).values({org_id,user_id,id:token_id,principal_kind:'human',name:'Test',
        token_hash:randomUUID(),token_prefix:randomUUID().slice(0,18),scopes:ctx.scopes});
      await db.insert(projects).values({id:project_id,org_id,name:'Access',prefix:'W',lead_id:access==='lead'?user_id:other});
      const room = access === 'project link' || access === 'space member';
      await db.insert(tasks).values({id:task_id,org_id,project_id,created_by:other,assignee_id:other,
        title:'Witness',number:1,priority:'p1',metadata:room ? {} : {visibility:'restricted'}});
      if (room) {
        await db.insert(spaces).values({id:space_id,org_id,name:'Access'});
        await db.insert(spaceMembers).values({space_id,user_id});
        await db.insert(projectSpaces).values({space_id,project_id});
      } else if (access === 'watcher') await db.insert(taskWatchers).values({task_id,user_id});
      else if (access==='co-assignee') await db.insert(taskAssignees).values({task_id,user_id});
      const web=()=>bulkUpdateTasks({task_ids:[task_id],updates:{priority:'p0'}},{orgId:org_id,userId:user_id});
      assert.equal((await web()).updated,1);

      const revoke = async (tx:DbTransaction) => {
        if (access === 'lead') await tx.update(projects).set({lead_id:other}).where(eq(projects.id,project_id));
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
          holder=(this as unknown as {processID:number}).processID;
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
      if(access==='lead') {
        await blocked(async tx=>tx.update(oauthAccessTokens).set({revoked_at:new Date()}).where(eq(oauthAccessTokens.id,token_id)));
        await blocked(async tx=>tx.update(oauthGrants).set({scopes:[]}).where(eq(oauthGrants.id,grant_id)));
      } else await blocked(async tx=>tx.update(mcpTokens).set({revoked_at:new Date()}).where(eq(mcpTokens.id,token_id)));
      if (room) await blocked(async tx => tx.update(spaces).set({name:'Changed'}).where(eq(spaces.id,space_id)));
      if (access==='watcher') {
        // A competing Web reassignment must wait for the MCP transaction.
        reassignment=bulkUpdateTasks({task_ids:[task_id],updates:{assignee_id:null}},{orgId:org_id,userId:other});
        const end=performance.now()+1800;
        let waiting=false;
        do {
          const locks=await bounded(db.execute(sql`SELECT 1 FROM pg_locks
            WHERE NOT granted AND ${holder}::int=ANY(pg_blocking_pids(pid))`),'Web assignment wait');
          if(locks.rows.length) { waiting=true; break; }
          await new Promise(resolve=>setTimeout(resolve,10));
        } while(performance.now()<end);
        assert.ok(waiting);
      }
      release.open();
      assert.equal((await pending).isError,false);
      if(reassignment) {
        assert.equal((await bounded(reassignment,'Web assignment')).updated,1);
        const [saved]=await db.select({assignee:tasks.assignee_id,priority:tasks.priority}).from(tasks).where(eq(tasks.id,task_id));
        assert.deepEqual(saved,{assignee:null,priority:'p2'});
      }
      pause.mock.restore();
      const guestRetry = async () => {
        let receiptRead = false, writes = 0;
        const trace = t.mock.method(pg.Client.prototype,'query',function(this:pg.Client,...params:unknown[]) {
          const statement = typeof params[0] === 'string' ? params[0] : (params[0] as {text:string}).text;
          if (/from\s+"oauth_audit_events"/i.test(statement)) receiptRead = true;
          if (/\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from|merge\s+into|truncate)\b/i.test(statement)) writes++;
          return Reflect.apply(original,this,params);
        });
        try {
          const result = await run('initial');
          assert.ok(receiptRead);
          assert.equal(writes,0);
          return result;
        } finally { trace.mock.restore(); }
      };
      if (ctx.role === 'guest') {
        const live = await guestRetry();
        assert.equal(live.isError,false);
        assert.equal(JSON.parse(live.content[0]!.text).status,'already_completed');
        assert.ok(!JSON.stringify(live).includes(task_id));
      }
      await db.transaction(revoke);
      await assert.rejects(web(),(error:any)=>error.code==='TASK_NOT_FOUND');
      assert.equal((await run('revoked')).isError,true);
      const retry = ctx.role === 'guest' ? await guestRetry() : await run('initial');
      if (ctx.role === 'member') assert.equal(retry.isError,true);
      else assert.deepEqual(retry,errorResult('Tasks not found'));
      assert.ok(!JSON.stringify(retry).includes(task_id));
      assert.equal((await db.select().from(taskActivity).where(eq(taskActivity.org_id,org_id))).length,reassignment ? 3 : 2);
      assert.equal((await db.select().from(oauthAuditEvents).where(eq(oauthAuditEvents.org_id,org_id))).length,1);
    } finally {
      release.open();
      await bounded(Promise.allSettled([pending,reassignment]),'drain visibility fixture',9000);
      await db.delete(projectSpaces).where(eq(projectSpaces.project_id,project_id));
      await db.delete(spaceMembers).where(eq(spaceMembers.space_id,space_id));
      for (const table of [oauthAccessTokens,oauthGrants,oauthAuditEvents,taskActivity,tasks,projects,spaces,mcpTokens,orgMembers]) {
        await db.delete(table).where(eq(table.org_id,org_id));
      }
      await db.delete(orgs).where(eq(orgs.id,org_id));
      for (const id of [user_id,other]) await db.delete(users).where(eq(users.id,id));
    }
  });
}
