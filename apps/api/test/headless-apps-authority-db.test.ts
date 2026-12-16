import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {drizzle} from 'drizzle-orm/node-postgres';
import {sql} from 'drizzle-orm';
import pg from 'pg';
import {formDigest,validateFormCarrierPair} from '../src/lib/app-connection-form-carrier.js';

const url=process.env.DEFT_TEST_DATABASE_URL;
if(!url||!/(?:test|ci|acceptance)/i.test(new URL(url).pathname))throw Error('Requires a disposable test database');

// Two clients need the same rows. Use empty copies of the CI tables in a
// throwaway namespace so no production-shaped credential or provider is needed.
// These copies intentionally allow corrupt journals. The separate live-db
// suite uses deployed constraints, triggers and actual deployment admission.
// The deployment reader here is simulated. Locator,
// custody, principal, grant and closing queries use PostgreSQL.
test('personal catalog overlap, lock failures and concurrent publication',{timeout:30000},async t=>{
  const namespace='catalog_'+randomUUID().replaceAll('-','');
  const pool=new pg.Pool({connectionString:url,max:6,options:'-c search_path='+namespace+' -c lock_timeout=1000 -c statement_timeout=5000'});
  const db=drizzle(pool);
  const previous=process.env.DEFT_APPS_ENABLED;
  process.env.DEFT_APPS_ENABLED='true';
  t.after(async()=>{
    if(previous===undefined)delete process.env.DEFT_APPS_ENABLED;else process.env.DEFT_APPS_ENABLED=previous;
    try{await pool.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');}finally{await pool.end();}
  });
  await pool.query('CREATE SCHEMA '+namespace);
  for(const table of ['app_installations','app_resource_bindings','app_runtime_registrations','app_owner_connection_admissions',
    'capability_provider_snapshots','org_members','users','mcp_tokens','app_connection_sessions','app_connection_forms',
    'app_connection_consent_continuations','app_integration_principal_grants','app_versions','app_grant_snapshots','app_runtime_bindings','audit_log']){
    await pool.query('CREATE TABLE '+table+' AS SELECT * FROM public.'+table+' WITH NO DATA');
  }
  await pool.query(`CREATE TRIGGER app_integration_grant_guard BEFORE INSERT OR UPDATE ON app_integration_principal_grants
    FOR EACH ROW EXECUTE FUNCTION public.app_integration_grant_guard()`);
  const org=randomUUID(),owner=randomUUID(),account=randomUUID();
  const [first,second]=[randomUUID(),randomUUID()].sort() as [string,string];
  const actor={kind:'personal_mcp' as const,org_id:org,user_id:owner,principal_id:'p',authorization_version:1,access_expires_at:Date.now()+90000};
  const expiry=new Date(actor.access_expires_at).toISOString(),at=new Date().toISOString();
  const digest='sha256:'+'a'.repeat(64);
  const profile={schema_version:'deft.app_connection_profile.v1',key:'provider',runtime_requirement_key:'runtime',
    provider_id:'provider',resource_key:'resource',operator_user_id:owner,action_keys:[],authorization_origin:'https://runtime.example.test',
    credential_custody:'runtime',executable:false};
  const scope=(id:string)=>({org_id:org,owner_user_id:owner,installation_id:id,resource_binding_id:id,resource_key:'resource',
    consent_expires_at:expiry,target_key:'key',app_version_id:id,grant_snapshot_id:id,package_digest:digest,
    grant_snapshot_digest:digest,profile_digest:digest,lifecycle_epoch:1,grant_epoch:1,runtime_epoch:1,
    runtime_registration_id:id,operator_user_id:owner});
  const carrier=(id:string)=>({session_id:randomUUID(),revision:1,profile,scope:scope(id),state:'connected',runtime_session_ref:'runtime',
    account:{account_ref:account,label:'Fixture'},callback_state_hash:'b'.repeat(64),callback_consumed:true,
    callback_expires_at:expiry,action_consents:[],created_at:at,updated_at:at});
  const targets=[first,second].map(installation_id=>({installation_id,account_ref:account,store_key:'items',operation:'read' as const}));
  await pool.query("INSERT INTO users(id,kind,is_agent) VALUES ($1,'human',false)",[owner]);
  await pool.query("INSERT INTO org_members(org_id,user_id,is_active,role) VALUES ($1,$2,true,'member')",[org,owner]);
  await pool.query("INSERT INTO mcp_tokens(org_id,id,user_id,principal_kind,app_run_authorization_version) VALUES ($1,'p',$2,'human',1)",[org,owner]);
  const grant=async(tenant:string,id:string,binding:string)=>pool.query(`INSERT INTO app_integration_principal_grants(
    org_id,owner_user_id,id,installation_id,resource_binding_id,account_ref,store_key,principal_kind,principal_id,operations,revision,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,'items','personal_mcp','p',ARRAY['read'],1,$7)`,[tenant,owner,randomUUID(),id,binding,account,expiry]);
  const save=async(record:ReturnType<typeof carrier>)=>pool.query(
    'INSERT INTO app_connection_sessions(org_id,owner_user_id,session_id,revision,record) VALUES ($1,$2,$3,1,$4)',[org,owner,record.session_id,record]);
  for(const {installation_id:id} of targets){
    const record=carrier(id);
    await pool.query("INSERT INTO app_installations(org_id,id,state,active_grant_snapshot_kind,active_version_id,active_grant_snapshot_id) VALUES ($1,$2,'active','effective',$2,$2)",[org,id]);
    await pool.query("INSERT INTO app_resource_bindings(org_id,owner_user_id,id,app_installation_id,state) VALUES ($1,$2,$3,$3,'active')",[org,owner,id]);
    await save(record);
    await grant(org,id,id);
    await pool.query("INSERT INTO app_resource_bindings(org_id,owner_user_id,id,app_installation_id,state) VALUES ('other',$1,$2,$2,'active')",[owner,id]);
    await grant('other',id,id);
    if(id===second){
      const receipt={schema_version:'deft.app_connection_form_receipt.v1',account_ref:account,custody_generation:1,
        principal_digest:digest,custody_digest:digest,scope_digest:formDigest(record.scope),committed_at:at};
      const form={schema_version:'deft.app_connection_form_record.v1',session_id:record.session_id,revision:1,scope:record.scope,
        action_consents:[],source:null,transport_digest:digest,authorization_origin:profile.authorization_origin,state:'connected',
        runtime_session_ref:'runtime',begin_consumed:true,input_consumed:true,input_expires_at:expiry,created_at:at,updated_at:at,
        account:{...record.account,address:'owner@example.test',capabilities:['read'],identity_assurance:'owner_declared_authenticated'},
        receipt:{...receipt,digest:formDigest(receipt)}};
      validateFormCarrierPair(form,record);
      await pool.query('INSERT INTO app_connection_forms(org_id,owner_user_id,session_id,revision,record) VALUES ($1,$2,$3,1,$4)',[org,owner,record.session_id,form]);
    }
  }
  let onLock=async(_id:string)=>{};
  const fixture={db,
    async authority(_:unknown,{installation_id:id}:{installation_id:string},guard:Function,_action:unknown,_tx:unknown,review:Function){
      return db.transaction(async tx=>{
        const binding=await tx.execute(sql`SELECT id FROM app_resource_bindings WHERE org_id=${org} AND owner_user_id=${owner} AND id=${id} AND state='active' FOR SHARE`);
        assert.equal(binding.rows.length,1);
        await onLock(id);
        await guard(tx);
        const stores=[{key:'items',resource_key:'resource',runtime_requirement_key:'runtime'}];
        review({scope:scope(id),grant_record_stores:stores,manifest:{record_stores:stores,
          owner_connections:[{resource_key:'resource',provider_profile_key:'provider',runtime_requirement_key:'runtime'}]}});
        return {scope:scope(id),profile,connection_protocol:id===second?'credential_form.v1':'v2',expires_at:actor.access_expires_at};
      });
    },
  };
  Object.assign(globalThis,{catalogDbFixture:fixture});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(specifier==='./db.js'&&ctx.parentURL?.includes('/src/lib/')){
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export const db=globalThis.catalogDbFixture.db;')};
    }
    if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts')&&!ctx.parentURL?.endsWith('/app-data-authority.ts'))return next(specifier,ctx);
    const body=({
      './env.js':'export const isAppOwnerConnectionsEnabled=()=>true;',
      './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=f.authority;',
    } as Record<string,string>)[specifier];
    return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.catalogDbFixture;'+body)}:next(specifier,ctx);
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'catalogDbFixture');});
  const {createPostgresAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-postgres.js');
  const gateway=createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
  const list=()=>gateway.toolAccounts(actor,targets);
  const expected=await Promise.all(targets.map(async({operation,...target})=>(await gateway.toolAccount(actor,target,operation)).identity));
  let release!:()=>void;
  const both=new Promise<void>(resolve=>{release=resolve;});
  const order:string[]=[];
  onLock=async id=>{
    order.push(id);
    if(order.length===2)release();
    await both;
  };
  const [forward,backward]=await Promise.all([list(),gateway.toolAccounts(actor,[...targets].reverse())]);
  assert.deepEqual(order,[first,first,second,second]);
  assert.deepEqual(forward.map(row=>row?.identity),expected);
  assert.deepEqual(backward.reverse(),forward);
  onLock=async()=>{};
  const unavailable=/APP_INTEGRATION_CATALOG_UNAVAILABLE/;
  const writer=await pool.connect();
  try{
    await writer.query('BEGIN');
    await writer.query("SELECT id FROM app_integration_principal_grants WHERE org_id='other' FOR UPDATE");
    assert.deepEqual(await list(),forward);
    await writer.query('ROLLBACK');
    for(const query of [
      "SELECT id FROM app_integration_principal_grants WHERE org_id=$1 AND installation_id=$2 FOR UPDATE",
      "SELECT id FROM app_resource_bindings WHERE org_id=$1 AND id=$2 FOR UPDATE",
      "SELECT session_id FROM app_connection_sessions WHERE org_id=$1 AND record->'scope'->>'installation_id'=$2 FOR UPDATE",
      "SELECT session_id FROM app_connection_forms WHERE org_id=$1 AND record->'scope'->>'installation_id'=$2 FOR UPDATE",
    ]){
      await writer.query('BEGIN');
      assert.equal((await writer.query(query,[org,second])).rowCount,1);
      await assert.rejects(list(),unavailable);
      await writer.query('ROLLBACK');
      assert.deepEqual(await list(),forward);
    }
  }finally{await writer.query('ROLLBACK');writer.release();}
  for(const [change,restore] of [
    ["UPDATE app_resource_bindings SET state='revoked' WHERE org_id=$1 AND id=$2","UPDATE app_resource_bindings SET state='active' WHERE org_id=$1 AND id=$2"],
    ["UPDATE app_connection_sessions SET record=jsonb_set(record,'{state}',to_jsonb('disconnected'::text)) WHERE org_id=$1 AND record->'scope'->>'installation_id'=$2",
     "UPDATE app_connection_sessions SET record=jsonb_set(record,'{state}',to_jsonb('connected'::text)) WHERE org_id=$1 AND record->'scope'->>'installation_id'=$2"],
  ] as const){
    let changed=false;
    onLock=async id=>{if(id===second)changed=(await pool.query(change,[org,first])).rowCount===1;};
    await assert.rejects(list(),unavailable);
    assert.ok(changed);
    onLock=async()=>{};
    await pool.query(restore,[org,first]);
    assert.deepEqual(await list(),forward);
  }
  // Neither an unrelated registration proof nor another installation's
  // carrier can invalidate a fill. A successor of this source always must.
  await pool.query(`INSERT INTO app_connection_sessions (org_id,owner_user_id,session_id,record)
    SELECT $1,$2,'unrelated-'||n,jsonb_build_object('state','connected','scope',jsonb_build_object('installation_id','outside'))
    FROM generate_series(1,4000) n`,[org,owner]);
  await pool.query(`INSERT INTO audit_log(id,org_id,actor_type,entity_type,entity_id,action)
    SELECT 'audit-'||n,$1,'system','app_runtime_registration','other-'||n,'app.upgrade_continuity.registration'
    FROM generate_series(1,4000) n`,[org]);
  onLock=async id=>{
    if(id!==second)return;
    await pool.query("UPDATE audit_log SET metadata='{}' WHERE org_id=$1 AND id='audit-1'",[org]);
    await pool.query("UPDATE app_connection_sessions SET revision=2 WHERE org_id=$1 AND session_id='unrelated-1'",[org]);
  };
  assert.deepEqual(await list(),forward);
  onLock=async id=>{
    if(id!==second)return;
    const result=await pool.query(`UPDATE app_connection_sessions SET record=record||jsonb_build_object('restore',
      jsonb_build_object('source',jsonb_build_object('session_id',(SELECT session_id FROM app_connection_sessions
      WHERE org_id=$1 AND record->'scope'->>'installation_id'=$2)),'schema_version','deft.app_connection_restore.v1'))
      WHERE org_id=$1 AND session_id='unrelated-1'`,[org,first]);
    assert.equal(result.rowCount,1);
  };
  await assert.rejects(list(),unavailable);
  onLock=async()=>{};
  await pool.query("DELETE FROM app_connection_sessions WHERE org_id=$1 AND session_id LIKE 'unrelated-%'",[org]);
  assert.deepEqual(await list(),forward);
  const extra=randomUUID();
  await pool.query("INSERT INTO app_resource_bindings(org_id,owner_user_id,id,app_installation_id,state,target_key) VALUES ($1,$2,$3,$4,'active','secondary')",[org,owner,extra,first]);
  await grant(org,first,extra);
  assert.deepEqual(await list(),forward,'same account and store with another binding');
  const prior=carrier(first);
  await save(prior);
  await assert.rejects(list(),unavailable,'two live sessions are ambiguous');
  const continuation=randomUUID();
  await pool.query(`INSERT INTO app_connection_consent_continuations(org_id,owner_user_id,session_id,source_session_id,resource_binding_id,record)
    VALUES ($1,$2,$3,$4,$5,$6)`,[org,owner,continuation,prior.session_id,first,{activation_started:true,state:'connected',result:{state:'connected',receipt_digest:digest}}]);
  assert.deepEqual(await list(),forward,'published continuation excludes the retained source');
  const {operation,...target}=targets[0]!;
  assert.equal((await gateway.toolAccount(actor,target,operation)).identity,forward[0]!.identity);
  await pool.query("UPDATE app_connection_forms SET record=jsonb_set(record,'{revision}','2') WHERE org_id=$1",[org]);
  await assert.rejects(list(),unavailable,'invalid credential form must not select a sibling');
  const {operation:op,...formTarget}=targets[1]!;
  const scalar=()=>gateway.toolAccount(actor,formTarget,op);
  await assert.rejects(scalar(),{code:'APP_STALE',status:409});
  const deleted=await pool.query('DELETE FROM app_connection_forms WHERE org_id=$1 RETURNING session_id',[org]);
  await assert.rejects(scalar(),{code:'APP_STALE',status:409});
  await assert.rejects(list(),unavailable,'missing form and continuation');
  await pool.query(`INSERT INTO app_connection_consent_continuations(org_id,owner_user_id,session_id,source_session_id,resource_binding_id,record)
    VALUES ($1,$2,$3,$4,$5,$6)`,[org,owner,deleted.rows[0].session_id,randomUUID(),second,{activation_started:true,state:'connected',result:null}]);
  await assert.rejects(scalar(),{code:'APP_STALE',status:409});
  await assert.rejects(list(),unavailable,'inconsistent required continuation');
});
