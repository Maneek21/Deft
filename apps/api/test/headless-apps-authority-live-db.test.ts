import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {sql} from 'drizzle-orm';
import {PgDialect} from 'drizzle-orm/pg-core';

// CI must independently mark the disposable database before running this file.
const marker=process.env.DEFT_DISPOSABLE_DATABASE_ID;
if(process.env.CI!=='true'||!marker||!/^[a-f0-9]{64}$/.test(marker))throw Error('Missing CI disposable database attestation');
const url=process.env.DEFT_TEST_DATABASE_URL;
if(!url||url!==process.env.DATABASE_URL||!/(?:test|ci|acceptance)/i.test(new URL(url).pathname)){
  throw Error('Requires a dedicated migrated test database');
}

// A session GUC can be forged by connection options. Require the independent
// CI marker on this database's catalog row and verify the actual database name.
const expectedDatabase=decodeURIComponent(new URL(url).pathname.slice(1));
if(process.env.PGOPTIONS||[...new URL(url).searchParams.keys()].some(key=>key.toLowerCase()==='options'))
 throw Error('Session options are not disposable database evidence');
const identityQuery=`SELECT d.oid::text AS oid,d.datname AS name,entry AS marker
 FROM pg_catalog.pg_database d JOIN pg_catalog.pg_db_role_setting s ON s.setdatabase=d.oid AND s.setrole=0
 CROSS JOIN LATERAL unnest(s.setconfig) AS settings(entry)
 WHERE d.datname=current_database() AND split_part(entry,'=',1)='deft.disposable_id'`;
function verifiedDatabase(rows:Record<string,unknown>[]){
 const row=rows[0];
 if(rows.length!==1||!row||row.name!==expectedDatabase||row.marker!=='deft.disposable_id='+marker
  ||typeof row.oid!=='string'||!/^[1-9][0-9]*$/.test(row.oid))throw Error('Unverified disposable database');
 return row.oid;
}

// This file runs alone on a disposable migrated database. Use the ordinary
// application pool, deployment registry and admission routes. The fixture
// supplies only the external Runtime replies and test credentials.
test('live personal catalog with constrained installations and concurrent writers',{timeout:180000},async t=>{
  const key=(current:string)=>({current,keys:{[current]:randomBytes(32).toString('base64')}});
  const directory=await mkdtemp(join(tmpdir(),'app-catalog-'));
  const previous={...process.env};
  t.after(async()=>{
    for(const name of Object.keys(process.env))if(!(name in previous))delete process.env[name];
    Object.assign(process.env,previous);
    await rm(directory,{recursive:true,force:true});
  });
  Object.assign(process.env,{
    DEFT_APPS_ENABLED:'true',DEFT_APP_PRIVATE_STATE_ENABLED:'true',DEFT_APP_ATTACHMENT_BROKER_ENABLED:'true',
    DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED:'true',DEFT_APP_OWNER_CONNECTIONS_ENABLED:'true',
    DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED:'true',DEFT_PUBLIC_URL:'https://host.example',
    DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED:'true',DEFT_APP_RUNS_ENABLED:'true',DEFT_APP_RUN_APP_ORIGIN_ENABLED:'true',
    DEFT_APP_RUNTIME_CHANNEL_ENABLED:'true',DEFT_APP_RUN_KEYRINGS:JSON.stringify({schema_version:'deft.app_run_keyring.v1',
      run_encryption:key('enc-v1'),receipt_signing:key('sig-v1'),fingerprint:key('fp-v1')}),
  });
  const {db,closeDb}=await import('../src/lib/db.js');
  t.after(closeDb);
  const writer=new pg.Client({connectionString:url,statement_timeout:10000});
  await writer.connect();
  t.after(()=>writer.end());
  const databaseOid=verifiedDatabase((await db.execute(sql.raw(identityQuery))).rows);
  const writerOid=verifiedDatabase((await writer.query(identityQuery)).rows);
  if(databaseOid!==writerOid)throw Error('Writer database differs from application database');
  const {orgs,users,orgMembers}=await import('@deft/db/schema');
  const org=randomUUID(),owner=randomUUID();
  await db.insert(orgs).values({id:org,name:'Catalog',slug:org});
  await db.insert(users).values({id:owner,name:'Owner',email:owner+'@example.test'});
  await db.insert(orgMembers).values({org_id:org,user_id:owner,is_active:true,role:'owner'});
  const fixturePath='./headless-bench/contributions.mjs';
  const {contributions}=await import(fixturePath);
  const {fixtureIds}=await contributions({org_id:org,owner},20,join(directory,'registry.json'));
  const principal=String(fixtureIds.contributed);
  const {rows:[token]}=await writer.query('SELECT app_run_authorization_version FROM mcp_tokens WHERE org_id=$1 AND user_id=$2 AND id=$3',[org,owner,principal]);
  const actor={org_id:org,user_id:owner,kind:'personal_mcp' as const,principal_id:principal,
    authorization_version:Number(token.app_run_authorization_version),access_expires_at:Date.now()+90000};
  const {getAppIntegrationDataGateway}=await import('../src/lib/app-integration-runtime-gateway.js');
  const gateway=getAppIntegrationDataGateway();
  const {rows}=await writer.query<{installation_id:string;resource_binding_id:string;account_ref:string;store_key:string;id:string}>(
    'SELECT id,installation_id,resource_binding_id,account_ref,store_key FROM app_integration_principal_grants WHERE org_id=$1 AND owner_user_id=$2 AND principal_id=$3 ORDER BY installation_id COLLATE "C",store_key',
    [org,owner,principal]);
  assert.equal(rows.length,20);
  const first=rows[0]!,second=rows[10]!;
  assert.notEqual(first.installation_id,second.installation_id);
  const pair=[first,second].map(({installation_id,account_ref,store_key})=>({installation_id,account_ref,store_key,operation:'read' as const}));
  const list=()=>gateway.toolAccounts(actor,pair);
  const expected=await Promise.all(pair.map(async({operation,...target})=>(await gateway.toolAccount(actor,target,operation)).identity));
  // Capture the exact production opening statement. Keep SQL, bound values
  // and plan predicates out of test output.
  const capture=t.mock.method(db,'execute');
  const forward=await list().finally(()=>capture.mock.restore());
  const opening=capture.mock.calls[0]?.arguments[0];
  assert.ok(opening&&typeof opening!=='string');
  const rendered=new PgDialect().sqlToQuery(opening.getSQL());
  assert.match(rendered.sql,/^WITH catalog_bindings/);
  const plan=await writer.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+rendered.sql,rendered.params);
  const stats=plan.rows[0]['QUERY PLAN'][0];
  console.log({fixture:'migrated bindings',executionMs:stats['Execution Time'],rows:stats.Plan['Actual Rows'],hits:stats.Plan['Shared Hit Blocks']});
  assert.ok(forward.every((entry,i)=>entry?.identity===expected[i]));
  const {loadLiveAttachmentSyncBindingAuthority,verifyAttachmentBindingContent}=await import('../src/lib/app-attachment-sync-authority.js');
  await db.transaction(async tx=>{
    const live=await loadLiveAttachmentSyncBindingAuthority(tx,{org_id:org,resource_binding_id:first.resource_binding_id,
      clock:()=>new Date(),strict_tool_read:true,batch_owner_connection_facts:true});
    assert.ok(live);
    // Inject only the pending flag after the real locked deployment reads.
    // The constrained journal cannot otherwise be put into synthetic states.
    for(const batch of [false,true]){
      let observed=false;
      const pending=new Proxy(tx,{get(target,key){
        if(key==='execute'&&!batch)return async(query:Parameters<typeof tx.execute>[0])=>{
          if(String((query as any).queryChunks?.[0]?.value?.[0]).includes('SELECT session_id FROM app_connection_consent_continuations')){
            observed=true;
            return {rows:[{session_id:randomUUID()}]};
          }
          return tx.execute(query);
        };
        if(key==='select'&&batch)return (fields:any)=>{
          if(!fields?.pending||!fields.provider_snapshot)return fields?tx.select(fields):tx.select();
          return {from:(table:any)=>{
            const builder=tx.select(fields).from(table);
            const limit=builder.limit.bind(builder);
            Object.assign(builder,{limit:async(n:number)=>{
              const facts=await limit(n);
              observed=true;
              return facts.map(fact=>({...fact,pending:true}));
            }});
            return builder;
          }};
        };
        const value=Reflect.get(target,key);
        return typeof value==='function'?value.bind(target):value;
      }});
      await assert.rejects(loadLiveAttachmentSyncBindingAuthority(pending,{org_id:org,resource_binding_id:first.resource_binding_id,
        clock:()=>new Date(),strict_tool_read:true,batch_owner_connection_facts:batch?true:undefined}),{code:'APP_STALE',status:409});
      assert.ok(observed);
    }
    const proof={org_id:org,operator_user_id:owner,binding:live.binding,reviewed:live,
      owner_connection_admission:live.owner_connection_admission!.reference};
    assert.equal(await verifyAttachmentBindingContent(proof,true),true);
    await assert.rejects(verifyAttachmentBindingContent({...proof,binding:{...proof.binding,attachment_consent_digest:'sha256:'+'0'.repeat(64)}},true),
      {code:'APP_STALE',status:409});
  });

  const waitForReaders=async(count:number)=>{
    for(let i=0;i<100;i++){
      const result=await writer.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))');
      if(result.rows[0].n>=count)return;
      await delay(20);
    }
    assert.fail('Expected blocked catalog readers');
  };
  const blockSecond=async()=>{
    await writer.query('BEGIN');
    const lock=await writer.query('SELECT id FROM app_resource_bindings WHERE org_id=$1 AND id=$2 FOR UPDATE',[org,second.resource_binding_id]);
    assert.equal(lock.rowCount,1);
  };
  await blockSecond();
  const race=Promise.allSettled([list(),gateway.toolAccounts(actor,[...pair].reverse())]);
  try{await waitForReaders(2);}finally{await writer.query('ROLLBACK');}
  const [a,b]=await race;
  assert.ok(a.status==='fulfilled'&&b.status==='fulfilled');
  assert.ok(a.value.every((entry,i)=>entry?.identity===expected[i]));
  assert.ok(b.value.reverse().every((entry,i)=>entry?.identity===expected[i]));

  // No test lock_timeout is set on the application pool. The production
  // transaction itself must stop waiting and return no partial catalog.
  await writer.query('BEGIN');
  try{
    assert.equal((await writer.query('SELECT id FROM app_integration_principal_grants WHERE org_id=$1 AND id=$2 FOR UPDATE',[org,second.id])).rowCount,1);
    const {operation,...target}=pair[1]!;
    await assert.rejects(gateway.toolAccount(actor,target,operation),error=>{
      let cause:unknown=error;
      while(cause instanceof Error){
        if('code' in cause&&cause.code==='55P03')return true;
        cause=cause.cause;
      }
      return false;
    });
    const started=Date.now();
    await assert.rejects(list(),error=>error instanceof Error&&error.message==='APP_INTEGRATION_CATALOG_UNAVAILABLE'
      &&error.cause instanceof Error&&error.cause.message==='lock_timeout');
    assert.ok(Date.now()-started<10000);
  }finally{await writer.query('ROLLBACK');}

  for(const query of [
    'SELECT id FROM app_resource_bindings WHERE org_id=$1 AND id=$2 FOR UPDATE',
    "SELECT session_id FROM app_connection_sessions WHERE org_id=$1 AND record->'scope'->>'resource_binding_id'=$2 FOR UPDATE",
  ]){
    await writer.query('BEGIN');
    try{
      assert.equal((await writer.query(query,[org,second.resource_binding_id])).rowCount,1);
      await assert.rejects(list(),error=>error instanceof Error&&error.cause instanceof Error&&error.cause.message==='lock_timeout');
    }finally{await writer.query('ROLLBACK');}
  }

  // The actual database rejects a grant naming another installation's binding.
  await assert.rejects(writer.query(`INSERT INTO app_integration_principal_grants
    (id,org_id,owner_user_id,installation_id,resource_binding_id,account_ref,store_key,principal_kind,principal_id,operations,revision,expires_at)
    SELECT $1,org_id,owner_user_id,installation_id,$2,account_ref,store_key,principal_kind,principal_id,operations,1,expires_at
    FROM app_integration_principal_grants WHERE org_id=$3 AND id=$4`,[randomUUID(),second.resource_binding_id,org,first.id]),{code:'P0001'});
  const {Hono}=await import('hono');
  const {appOwnerConnectionRoutes}=await import('../src/routes/app-owner-connections.js');
  const {createWebSession}=await import('../src/lib/web-sessions.js');
  const web=await createWebSession({id:owner,org_id:org,email:owner+'@example.test'});
  const app=new Hono().route('/account',appOwnerConnectionRoutes);
  async function call(path:string,body?:object){
    const response=await app.request('/account/'+path,{method:body?'POST':'GET',headers:{
      authorization:'Bearer '+web.accessToken,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    assert.ok(response.ok);
    return await response.json() as any;
  }
  const context=await call(first.installation_id+'/context');
  const request={...context.policies[0].admission.resource_request,target_key:'second',consent_expires_at:new Date(Date.now()+3600000).toISOString()};
  const {review}=await call('resources/review',request);
  const {binding}=await call('resources/activate',{...request,expected_review_digest:review.review_digest,accept_host_policy:true});
  assert.notEqual(binding.binding_id,first.resource_binding_id);
  assert.equal((await writer.query(`INSERT INTO app_integration_principal_grants
    (id,org_id,owner_user_id,installation_id,resource_binding_id,account_ref,store_key,principal_kind,principal_id,operations,revision,expires_at)
    SELECT $1,org_id,owner_user_id,installation_id,$2,account_ref,store_key,principal_kind,principal_id,operations,1,now()+interval '30 minutes'
    FROM app_integration_principal_grants WHERE org_id=$3 AND id=$4`,[randomUUID(),binding.binding_id,org,first.id])).rowCount,1);
  assert.ok((await list()).every((entry,i)=>entry?.identity===expected[i]));

  // Advance only the application clock, keeping both signed binding records
  // intact. The fixture normally sets each grant one hour shorter than consent.
  const deadlines=await writer.query<{id:string;consent_expires_at:Date}>(
    'SELECT id,consent_expires_at FROM app_resource_bindings WHERE org_id=$1 AND id=ANY($2::text[]) ORDER BY consent_expires_at',
    [org,[first.resource_binding_id,second.resource_binding_id]]);
  const [early,late]=deadlines.rows;
  assert.ok(early&&late&&early.consent_expires_at<late.consent_expires_at);
  const ordered=early.id===first.resource_binding_id?pair:[...pair].reverse();
  const {operation,...expiring}=ordered[0]!;
  const expires=early.consent_expires_at.getTime();
  await writer.query('UPDATE app_integration_principal_grants SET expires_at=$1,revision=revision+1 WHERE org_id=$2 AND id=ANY($3::uuid[])',
    [late.consent_expires_at,org,[first.id,second.id]]);
  const laterActor={...actor,access_expires_at:expires+60000};
  // Observe each lock separately. The second installation may need many
  // live reads before it reaches this lock, especially on a busy runner.
  for(const scalar of [true,false]){
    t.mock.timers.enable({apis:['Date'],now:expires-5000});
    try{
      await writer.query('BEGIN');
      const lock=await writer.query('SELECT id FROM app_resource_bindings WHERE org_id=$1 AND id=$2 FOR UPDATE',[org,early.id]);
      assert.equal(lock.rowCount,1);
      const blocked=scalar?assert.rejects(gateway.toolAccount(laterActor,expiring,operation),{code:'APP_STALE',status:409}):
        assert.rejects(gateway.toolAccounts(laterActor,ordered),error=>error instanceof Error&&error.cause instanceof Error&&error.cause.message==='stale');
      try{await waitForReaders(1);t.mock.timers.setTime(expires);}finally{await writer.query('ROLLBACK');}
      await blocked;
    }finally{t.mock.timers.reset();}
  }
  t.mock.timers.enable({apis:['Date'],now:expires});
  try{
    await assert.rejects(gateway.toolAccount(laterActor,expiring,operation),{code:'APP_ACCESS_DENIED',status:403});
    const [denied,healthy]=await gateway.toolAccounts(laterActor,ordered);
    assert.equal(denied,undefined);
    assert.ok(healthy?.identity);
  }finally{t.mock.timers.reset();}
  const refreshed=await list();
  await blockSecond();
  const revoked=assert.rejects(list(),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  try{
    await waitForReaders(1);
    assert.equal((await writer.query('UPDATE app_integration_principal_grants SET revoked_at=now(),revision=revision+1 WHERE org_id=$1 AND id=$2',[org,first.id])).rowCount,1);
    await writer.query('COMMIT');
  }finally{await writer.query('ROLLBACK');}
  await revoked;
  const after=await list();
  assert.equal(after[0],undefined);
  assert.ok(after[1]&&after[1].identity===refreshed[1]?.identity);
});
