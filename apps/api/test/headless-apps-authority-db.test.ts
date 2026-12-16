import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {drizzle} from 'drizzle-orm/node-postgres';
import {sql} from 'drizzle-orm';
import {PgDialect} from 'drizzle-orm/pg-core';
import pg from 'pg';
import {formDigest,validateFormCarrierPair} from '../src/lib/app-connection-form-carrier.js';

// CI must independently mark the disposable database before running this file.
const marker=process.env.DEFT_DISPOSABLE_DATABASE_ID;
if(process.env.CI!=='true'||!marker||!/^[a-f0-9]{64}$/.test(marker))throw Error('Missing CI disposable database attestation');
const url=process.env.DEFT_TEST_DATABASE_URL;
if(!url||!/(?:test|ci|acceptance)/i.test(new URL(url).pathname))throw Error('Requires a disposable test database');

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

// Two clients need the same rows. Use empty copies of the CI tables in a
// throwaway namespace so no production-shaped credential or provider is needed.
// These copies intentionally allow corrupt journals. The separate live-db
// suite uses deployed constraints, triggers and actual deployment admission.
// The deployment reader here is simulated. Locator,
// custody, principal, grant and closing queries use PostgreSQL.
test('personal catalog overlap, lock failures and concurrent publication',{timeout:60000},async t=>{
  const namespace='catalog_'+randomUUID().replaceAll('-','');
  const pool=new pg.Pool({connectionString:url,max:6,options:'-c search_path='+namespace+' -c lock_timeout=1000 -c statement_timeout=5000'});
  const db=drizzle(pool);
  let created=false;
  t.after(async()=>{try{if(created)await pool.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');}finally{await pool.end();}});
  verifiedDatabase((await pool.query(identityQuery)).rows);
  const previous=process.env.DEFT_APPS_ENABLED;
  process.env.DEFT_APPS_ENABLED='true';
  t.after(async()=>{
    if(previous===undefined)delete process.env.DEFT_APPS_ENABLED;else process.env.DEFT_APPS_ENABLED=previous;
  });
  await pool.query('CREATE SCHEMA '+namespace);
  created=true;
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
  let afterScalarGrant:(()=>Promise<void>)|undefined;
  let explainDense=false;
  const observedDb=new Proxy(db,{get(target,key){
    if(key==='execute')return async(query:Parameters<typeof db.execute>[0])=>{
      if(explainDense&&typeof query!=='string'){
        const rendered=new PgDialect().sqlToQuery(query.getSQL());
        if(rendered.sql.startsWith('WITH catalog_bindings')){
          explainDense=false;
          const plan=await pool.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+rendered.sql,rendered.params);
          const stats=plan.rows[0]['QUERY PLAN'][0];
          console.log({fixture:'dense copies',executionMs:stats['Execution Time'],rows:stats.Plan['Actual Rows'],hits:stats.Plan['Shared Hit Blocks']});
        }
      }
      const result=await db.execute(query);
      if(afterScalarGrant&&typeof query!=='string'&&new PgDialect().sqlToQuery(query.getSQL()).sql.includes('FOR SHARE NOWAIT'))await afterScalarGrant();
      return result;
    };
    const value=Reflect.get(target,key);
    return typeof value==='function'?value.bind(target):value;
  }});
  const approvalSource=carrier(first);
  let failProtocol=true;
  const fixture={db:observedDb,org,approvalSource,
    protocol(){if(failProtocol)throw Error('registry offline');return 'v2';},
    async authority(_:unknown,{installation_id:id}:{installation_id:string},guard:Function,_action:{action_key:string;action_binding_id:string}|'none',_tx:unknown,review:Function){
      return db.transaction(async tx=>{
        const binding=await tx.execute(sql`SELECT id FROM app_resource_bindings WHERE org_id=${org} AND owner_user_id=${owner} AND id=${id} AND state='active' FOR SHARE`);
        assert.equal(binding.rows.length,1);
        await onLock(id);
        await guard(tx);
        const stores=[{key:'items',resource_key:'resource',runtime_requirement_key:'runtime'}];
        review({scope:scope(id),grant_record_stores:stores,manifest:{record_stores:stores,
          owner_connections:[{resource_key:'resource',provider_profile_key:'provider',runtime_requirement_key:'runtime'}]}});
        const action_consents=_action==='none'?[]:[{..._action,authority_epoch:1,consent_id:_action.action_binding_id,consent_digest:digest,expires_at:expiry}];
        return {scope:scope(id),profile,action_consents,connection_protocol:id===second?'credential_form.v1':'v2',expires_at:actor.access_expires_at};
      });
    },
  };
  Object.assign(globalThis,{catalogDbFixture:fixture});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(ctx.parentURL?.endsWith('/app-upgrade-trust-continuity.ts')){
      const body=({
       './app-connection-session-registry.js':'export const getAppConnectionSessionRegistry=async()=>({protocol:f.protocol});',
       './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=async()=>f.approvalSource;',
       './app-connection-current-locators.js':'export const currentConsentContinuationSourceLocators=()=>({limit:()=>[{record:f.approvalSource}]});',
       './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=async()=>true;',
      } as Record<string,string>)[specifier];
      if(body)return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.catalogDbFixture;'+body)};
    }
    if(specifier==='./db.js'&&ctx.parentURL?.includes('/src/lib/')){
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export const db=globalThis.catalogDbFixture.db;')};
    }
    if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts')&&!ctx.parentURL?.endsWith('/app-data-authority.ts'))return next(specifier,ctx);
    const body=({
      './app-connection-session-registry.js':'export const connectionRegistryFence=async()=>({orgs:[f.org],generation:"fixture"});export const getAppConnectionSessionRegistry=()=>{throw Error("unexpected deployment read")};',
      './env.js':'export const isAppOwnerConnectionsEnabled=()=>true;',
      './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=f.authority;',
    } as Record<string,string>)[specifier];
    return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.catalogDbFixture;'+body)}:next(specifier,ctx);
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'catalogDbFixture');});
  // Physical rollback of a transaction containing the real nomination loop.
  // Synthetic admission facts isolate the outage from unrelated upgrade setup.
  const {captureUpgradeApprovals}=await import('../src/lib/app-upgrade-trust-continuity.js');
  const auditId=randomUUID();
  const nominations=()=>db.transaction(async transaction=>{
    await transaction.execute(sql`UPDATE app_installations SET state='disabled' WHERE org_id=${org} AND id=${first}`);
    await transaction.execute(sql`INSERT INTO audit_log(id,org_id,action) VALUES (${auditId},${org},'rollback-marker')`);
    const replies=[[{owner_user_id:owner,consent_expires_at:new Date(expiry)}],
      [{owner_connection_admission_id:'a',operator_user_id:owner}],[{snapshot:{connection_transport_digest:digest}}],
      [{id:owner,role:'owner'}],[],[]];
    const query={from:()=>query,where:()=>query,orderBy:()=>query,limit:()=>query,then:(done:Function)=>done(replies.shift())};
    const tx=new Proxy(transaction,{get:(target,key)=>key==='select'?()=>query:Reflect.get(target,key)});
    const approved=await captureUpgradeApprovals(tx as never,org,first,first,[owner],undefined as never);
    assert.equal(approved.length,1);
    return approved[0]!.source.session_id;
  });
  await assert.rejects(nominations(),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503});
  const markerCount=async()=>(await pool.query('SELECT id FROM audit_log WHERE org_id=$1 AND id=$2',[org,auditId])).rowCount;
  assert.equal(await markerCount(),0);
  assert.equal((await pool.query('SELECT state FROM app_installations WHERE org_id=$1 AND id=$2',[org,first])).rows[0].state,'active');
  failProtocol=false;
  assert.equal(await nominations(),approvalSource.session_id);
  assert.equal(await markerCount(),1);
  await pool.query('DELETE FROM audit_log WHERE org_id=$1 AND id=$2',[org,auditId]);
  await pool.query("UPDATE app_installations SET state='active' WHERE org_id=$1 AND id=$2",[org,first]);
  const {createPostgresAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-postgres.js');
  const gateway=createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
  const list=()=>gateway.toolAccounts(actor,targets);
  // Two published repairs nominate only the newest carrier. Its ancestors
  // still have to pass the real strict reader and predecessor share locks.
  const root=(await pool.query("SELECT record FROM app_connection_sessions WHERE org_id=$1 AND owner_user_id=$2 AND record->'scope'->>'installation_id'=$3",[org,owner,first])).rows[0].record as ReturnType<typeof carrier>;
  const repair=async(source:typeof root,n:number)=>{
    const record={...carrier(first),runtime_session_ref:'repair'+n};
    const next={...record,credential_repair:{schema_version:'deft.app_connection_credential_repair.v1',
      source:{session_id:source.session_id,session_revision:source.revision,scope:source.scope,runtime_session_ref:source.runtime_session_ref,account_ref:account},
      transport_digest:digest,review_expires_at:expiry,historical_attempts:[],publication_continuity_digest:null,
      reservation_closed:true,begin_consumed:true,review:{account:record.account,custody_generation:n,custody_digest:digest,digest,
        fence:{reservation_id:randomUUID(),repair_session_id:record.session_id,source_session_id:source.session_id,source_revision:source.revision,
          account_ref:account,resource_binding_id:first,old_custody_generation:n,planned_custody_generation:n+1,
          identity_digest:digest,fence_digest:digest,historical_attempts:[],publication_continuity_digest:digest}},
      receipt:{custody_generation:n+1,receipt_digest:digest}}};
    await save(next);
    return next;
  };
  const middle=await repair(root,1),latest=await repair(middle,2);
  const {operation:repairOp,...repairTarget}=targets[0]!;
  const repaired=await gateway.toolAccount(actor,repairTarget,repairOp);
  assert.equal(repaired.connection.session_id,latest.session_id);
  assert.equal((await list())[0]?.identity,repaired.identity);
  await pool.query("DELETE FROM app_connection_sessions WHERE org_id=$1 AND owner_user_id=$2 AND session_id=$3",[org,owner,middle.session_id]);
  await assert.rejects(gateway.toolAccount(actor,repairTarget,repairOp),{code:'APP_STALE',status:409});
  await assert.rejects(list(),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  await pool.query("DELETE FROM app_connection_sessions WHERE org_id=$1 AND owner_user_id=$2 AND session_id=$3",[org,owner,latest.session_id]);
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
  // The retained action belongs to a prior version. Change it after the
  // scalar grant read, or while the second listing installation is admitted.
  const priorVersion=randomUUID(),pin=randomUUID(),proofId=randomUUID(),registration=randomUUID();
  const alias={schema_version:'deft.app_upgrade_registration.v1',org_id:org,installation_id:first,
    registration_id:registration,binding_id:first,runtime_epoch:2,source_registration_id:randomUUID(),
    source_runtime_epoch:1,profile_digest:digest,transport_digest:digest,proof_id:proofId};
  await pool.query('UPDATE app_resource_bindings SET app_version_id=$1,runtime_registration_id=$2 WHERE org_id=$3 AND id=$1',[first,registration,org]);
  await pool.query(`INSERT INTO audit_log(id,org_id,actor_type,entity_type,entity_id,action,metadata) VALUES
    ($1,$2,'system','app_runtime_registration',$3,'app.upgrade_continuity.registration',$4),
    ($5,$2,'system','app_connection_session',$6,'app.upgrade_continuity.authorized',$7)`,
    [randomUUID(),org,registration,alias,randomUUID(),proofId,{prior_version_id:priorVersion,source_actions:[{id:pin,digest}]}]);
  const addPin=async()=>{await pool.query(`INSERT INTO app_runtime_bindings(id,org_id,app_installation_id,app_version_id,state)
    VALUES ($1,$2,$3,$4,'active')`,[pin,org,first,priorVersion]);};
  const dropPin=async()=>{assert.equal((await pool.query('DELETE FROM app_runtime_bindings WHERE org_id=$1 AND id=$2',[org,pin])).rowCount,1);};
  const {operation:read,...one}=targets[0]!;
  const scalarFirst=()=>gateway.toolAccount(actor,one,read);
  const stale={code:'APP_STALE',status:409};
  async function drift(change:()=>Promise<void>,lookup=scalarFirst,expected:{code:string;status:number}=stale){
    let ran=false;
    afterScalarGrant=async()=>{await change();ran=true;};
    try{await assert.rejects(lookup(),expected);}finally{afterScalarGrant=undefined;}
    assert.ok(ran);
  }
  const action={action_binding_id:randomUUID(),action_key:'send'},v1=randomUUID(),provider=randomUUID();
  await pool.query('INSERT INTO app_runtime_bindings(id,org_id,app_installation_id,app_version_id,runtime_registration_id,provider_snapshot_id) VALUES ($1,$2,$3,$3,$4,$5)',
    [action.action_binding_id,org,first,v1,provider]);
  await pool.query('INSERT INTO app_runtime_registrations(id,org_id) VALUES ($1,$2)',[v1,org]);
  await pool.query('INSERT INTO capability_provider_snapshots(id,org_id) VALUES ($1,$2)',[provider,org]);
  const readAction=()=>gateway.toolAccount(actor,one,read,undefined,action);
  assert.ok((await readAction()).identity);
  await drift(async()=>{await pool.query('UPDATE app_runtime_registrations SET id=id WHERE org_id=$1 AND id=$2',[org,v1]);},readAction);
  await drift(async()=>{await pool.query('UPDATE capability_provider_snapshots SET id=id WHERE org_id=$1 AND id=$2',[org,provider]);},readAction);
  await drift(addPin);
  await drift(dropPin);
  await addPin();
  await drift(async()=>{assert.equal((await pool.query("UPDATE app_runtime_bindings SET state='revoked' WHERE org_id=$1 AND id=$2",[org,pin])).rowCount,1);});
  for(const change of [dropPin,addPin]){
    onLock=async id=>{if(id===second)await change();};
    await assert.rejects(list(),unavailable);
    onLock=async()=>{};
    assert.deepEqual(await list(),forward);
  }
  const otherOwner=randomUUID(),outside=randomUUID(),outsideRegistration=randomUUID();
  await pool.query("INSERT INTO app_installations(org_id,id,state,active_version_id) VALUES ($1,$2,'active',$2)",[org,outside]);
  await pool.query(`INSERT INTO app_resource_bindings(org_id,id,app_installation_id,owner_user_id,app_version_id,runtime_registration_id,state)
    VALUES ($1,$2,$2,$3,$2,$4,'active')`,[org,outside,otherOwner,outsideRegistration]);
  const addAliases=async(items:typeof alias[])=>{await pool.query(`INSERT INTO audit_log(id,org_id,actor_type,entity_type,entity_id,action,metadata)
    SELECT gen_random_uuid()::text,$1,'system','app_runtime_registration',$2,'app.upgrade_continuity.registration',value
    FROM jsonb_array_elements($3::jsonb)`,[org,outsideRegistration,JSON.stringify(items)]);};
  const unrelated=(epoch:number)=>({...alias,registration_id:outsideRegistration,installation_id:outside,runtime_epoch:epoch});
  await addAliases([{...unrelated(1),registration_id:randomUUID()}]);
  await assert.rejects(list(),unavailable);
  await assert.rejects(scalarFirst(),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503});
  await pool.query('DELETE FROM audit_log WHERE org_id=$1 AND entity_id=$2',[org,outsideRegistration]);
  await addAliases(Array.from({length:255},(_,i)=>unrelated(i+1)));
  assert.deepEqual(await list(),forward);
  await drift(()=>addAliases([unrelated(256)]),scalarFirst,{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503});
  await pool.query("DELETE FROM audit_log WHERE org_id=$1 AND entity_id=$2 AND metadata->>'runtime_epoch' IN ('255','256')",[org,outsideRegistration]);
  onLock=async id=>{if(id===second)await addAliases([unrelated(1)]);};
  await assert.rejects(list(),unavailable);
  onLock=async()=>{};
  await pool.query('DELETE FROM audit_log WHERE org_id=$1 AND entity_id=$2',[org,outsideRegistration]);
  assert.deepEqual(await list(),forward);
  await drift(async()=>{await pool.query("UPDATE app_resource_bindings SET state='revoked' WHERE org_id=$1 AND id=$2",[org,first]);});
  await pool.query("UPDATE app_resource_bindings SET state='active' WHERE org_id=$1 AND id=$2",[org,first]);
  await drift(async()=>{await pool.query(`INSERT INTO app_connection_sessions(org_id,owner_user_id,session_id,record)
    SELECT org_id,owner_user_id,'published',jsonb_build_object('restore',jsonb_build_object('schema_version',
    'deft.app_connection_restore.v1','source',jsonb_build_object('session_id',session_id)))
    FROM app_connection_sessions WHERE org_id=$1 AND record->'scope'->>'installation_id'=$2`,[org,first]);});
  await pool.query("DELETE FROM app_connection_sessions WHERE org_id=$1 AND session_id='published'",[org]);
  // Neither an unrelated registration proof nor another installation's
  // carrier can invalidate a fill. A successor of this source always must.
  await pool.query(`INSERT INTO app_connection_sessions (org_id,owner_user_id,session_id,record)
    SELECT $1,$2,'unrelated-'||n,jsonb_build_object('state','connected','scope',jsonb_build_object('installation_id','outside'))
    FROM generate_series(1,4000) n`,[org,owner]);
  await pool.query(`INSERT INTO audit_log(id,org_id,actor_type,entity_type,entity_id,action)
    SELECT 'audit-'||n,$1,'system','app_runtime_registration','other-'||n,'app.upgrade_continuity.registration'
    FROM generate_series(1,4000) n`,[org]);
  explainDense=true;
  onLock=async id=>{
    if(id!==second)return;
    await pool.query("UPDATE audit_log SET metadata='{}' WHERE org_id=$1 AND id='audit-1'",[org]);
    await pool.query("UPDATE app_connection_sessions SET revision=2 WHERE org_id=$1 AND session_id='unrelated-1'",[org]);
  };
  assert.deepEqual(await list(),forward);
  assert.equal(explainDense,false);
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
