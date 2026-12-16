import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

// Only CI's disposable migrated database. Both clients need committed visibility.
// Copies preserve deployed column types, without triggers or external connections.
test('discovery discards authority changed by another connection during account checks',{timeout:30000},async t=>{
  const url=process.env.DEFT_TEST_DATABASE_URL;
  if(!url||!/(?:test|ci|acceptance)/i.test(new URL(url).pathname))throw Error('Requires a disposable test database');
  const namespace='discovery_'+randomUUID().replaceAll('-','');
  const options={connectionString:url,options:'-c search_path='+namespace+' -c lock_timeout=1000 -c statement_timeout=5000'};
  const reader=new pg.Client(options), writer=new pg.Client(options);
  await reader.connect();
  t.after(async()=>{
    try{await reader.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');}
    finally{await Promise.all([reader.end(),writer.end()]);}
  });
  await writer.connect();
  await reader.query('CREATE SCHEMA '+namespace);
  for(const table of ['app_installations','app_resource_bindings','app_runtime_registrations','app_owner_connection_admissions',
    'capability_provider_snapshots','org_members','users','mcp_tokens','app_connection_sessions','app_connection_forms',
    'app_connection_consent_continuations','app_integration_principal_grants','app_versions','app_grant_snapshots',
    'app_runtime_bindings','audit_log','spaces','space_members','agent_employees']){
    await reader.query('CREATE TABLE '+table+' AS SELECT * FROM public.'+table+' WITH NO DATA');
  }
  const org=randomUUID(),owner=randomUUID(),id=randomUUID(),account=randomUUID(),session=randomUUID(),grant=randomUUID();
  const manifest={integration_tools:[{key:'parcel_catalog_read',description:'Read a granted record',operation:'read',mode:'data',
    store_key:'records',resource_key:'customers',runtime_requirement_key:'provider',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'}}},
    account_input_key:'account',data_operations:['record_read'],input_pins:[],visibility:'delegated_tools'}]};
  // All identifiers interpolated below are generated UUIDs.
  await reader.query(`
    INSERT INTO users(id,kind,is_agent) VALUES ('${owner}','human',false),('${id}','agent',true);
    INSERT INTO org_members(org_id,user_id,is_active,role) VALUES ('${org}','${owner}',true,'member');
    INSERT INTO mcp_tokens(org_id,id,user_id,principal_kind,app_run_authorization_version) VALUES ('${org}','${id}','${owner}','human',1);
    INSERT INTO app_installations(org_id,id,state,active_grant_snapshot_kind,active_version_id,active_grant_snapshot_id,lifecycle_epoch,grant_epoch)
      VALUES ('${org}','${id}','active','effective','${id}','${id}',1,1);
    INSERT INTO app_resource_bindings(org_id,owner_user_id,id,app_installation_id,state,app_version_id,grant_snapshot_id,consent_lifetime,runtime_registration_id,provider_snapshot_id)
      VALUES ('${org}','${owner}','${id}','${id}','active','${id}','${id}','until_revoked','${id}','${id}');
    INSERT INTO app_runtime_registrations(org_id,id,operator_user_id,owner_connection_admission_id) VALUES ('${org}','${id}','${owner}','${id}');
    INSERT INTO app_owner_connection_admissions(org_id,id) VALUES ('${org}','${id}');
    INSERT INTO capability_provider_snapshots(org_id,id) VALUES ('${org}','${id}');
    INSERT INTO app_integration_principal_grants(org_id,owner_user_id,id,installation_id,resource_binding_id,account_ref,store_key,principal_kind,principal_id,operations,revision,expires_at)
      VALUES ('${org}','${owner}','${grant}','${id}','${id}','${account}','records','personal_mcp','${id}',ARRAY['read'],1,now()+interval '2 minutes');
    INSERT INTO agent_employees(org_id,id,user_id,slug,runtime_kind,is_byoa,is_active)
      VALUES ('${org}','${id}','${id}','defty-system','defty_system',false,true);
    INSERT INTO spaces(org_id,id,type,is_archived) VALUES ('${org}','${id}','dm',false);
    INSERT INTO space_members(space_id,user_id) VALUES ('${id}','${owner}'),('${id}','${id}');
  `);
  await reader.query('INSERT INTO app_versions(org_id,id,installation_id,manifest) VALUES ($1,$2,$2,$3)',[org,id,manifest]);
  await reader.query("INSERT INTO app_grant_snapshots(org_id,id,app_installation_id,app_version_id,snapshot_kind,canonical_snapshot) VALUES ($1,$2,$2,$2,'effective',$3)",[org,id,manifest]);
  await reader.query('INSERT INTO app_connection_sessions(org_id,owner_user_id,session_id,revision,record) VALUES ($1,$2,$3,1,$4)',
    [org,owner,session,{scope:{installation_id:id,resource_binding_id:id},account:{account_ref:account},state:'connected'}]);
  let mutation='',checks=0;
  async function review(){
    checks++;
    if(mutation)await writer.query(mutation);
    return {identity:'fixture',expires_at:Date.now()+60000,delegated_grant:{id:grant,revision:1},
      connection:{session_id:session,session_revision:1,account_ref:account},
      scope:{org_id:org,installation_id:id,resource_binding_id:id,app_version_id:id,grant_snapshot_id:id,lifecycle_epoch:1,grant_epoch:1}};
  }
  Object.assign(globalThis,{discoveryRace:{db:drizzle(reader),gateway:{toolAccounts:async()=>[await review()],toolAccount:review}}});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(!ctx.parentURL?.endsWith('/app-installed-tool-discovery.ts'))return next(specifier,ctx);
    const stub=specifier==='./db.js'?'export const db=globalThis.discoveryRace.db;':
      specifier==='./app-integration-runtime-gateway.js'?'export const getAppIntegrationDataGateway=()=>globalThis.discoveryRace.gateway;':'';
    return stub?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stub)}:next(specifier,ctx);
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'discoveryRace');});
  const {installedToolSchemas,resolveInstalledTool}=await import('../src/lib/app-installed-tool-discovery.js');
  const personal={kind:'personal_mcp' as const,org_id:org,user_id:owner,token_id:id};
  const defty={kind:'defty' as const,org_id:org,user_id:owner,employee_id:id,conversation_id:id};
  assert.equal((await installedToolSchemas(personal)).length,1);
  async function race(change:string,actor:typeof personal|typeof defty,scalar=false){
    const before=checks;
    mutation=change;
    await assert.rejects(scalar?resolveInstalledTool('parcel_catalog_read',actor,[]):installedToolSchemas(actor),/APP_INSTALLED_TOOL_UNAVAILABLE/);
    assert.equal(checks,before+1);
    mutation='';
  }
  await reader.query("UPDATE app_resource_bindings SET consent_lifetime=NULL, consent_expires_at=now()-interval '1 minute'");
  const beforeExpiry=checks;
  assert.deepEqual(await installedToolSchemas(personal),[]);
  assert.equal(checks,beforeExpiry);
  await reader.query("UPDATE app_resource_bindings SET consent_expires_at=now()+interval '1 minute'");
  await race("UPDATE app_resource_bindings SET consent_expires_at=now()-interval '1 minute'",personal);
  await reader.query("UPDATE app_resource_bindings SET consent_lifetime='until_revoked',consent_expires_at=NULL");
  await race(`INSERT INTO app_resource_bindings(org_id,owner_user_id,id,app_installation_id,state)
    VALUES ('${org}','${owner}','${randomUUID()}','${id}','active')`,personal);
  await race("INSERT INTO audit_log(org_id,id,action) VALUES ('"+org+"','"+randomUUID()+"','app.upgrade_continuity_trust_changed')",personal,true);
  await race("UPDATE mcp_tokens SET revoked_at=now()",personal);
  await reader.query("UPDATE app_integration_principal_grants SET principal_kind='defty',principal_id=$1",[owner]);
  assert.equal((await installedToolSchemas(defty)).length,1);
  await reader.query("UPDATE spaces SET type='agent_conversation'");
  assert.deepEqual(await installedToolSchemas(defty),[]);
  await reader.query("UPDATE spaces SET type='dm'");
  for(const change of ["UPDATE agent_employees SET is_active=false","UPDATE spaces SET is_archived=true","DELETE FROM space_members"]){
    await race(change,defty,true);
    if(change.startsWith('UPDATE'))await reader.query('UPDATE agent_employees SET is_active=true; UPDATE spaces SET is_archived=false');
  }
});
