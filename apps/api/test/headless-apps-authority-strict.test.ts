import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createAppIntegrationToolAuthority} from '../src/lib/app-integration-tool-authority.js';
import type {AppRunTransaction} from '../src/lib/app-run-repository.js';

const stale={code:'APP_STALE',status:409};
const actor={kind:'personal_mcp' as const,org_id:'org',user_id:'owner',principal_id:'principal',authorization_version:1,access_expires_at:100};
const target={installation_id:'app',resource_binding_id:'binding',account_ref:'account',store_key:'items'};
test('a delayed membership command cannot start the next principal query after expiry',async t=>{
 const {withToolDeadline,currentAppIntegrationToolPrincipal}=await import('../src/lib/app-integration-tool-authority.js');
 let now=1,queries=0;
 t.mock.method(Date,'now',()=>now);
 const query={from:()=>query,where:()=>query,for:async()=>{now=100;return [{role:'member',is_active:true}];}};
 const tx={select(){queries++;return query;}} as unknown as AppRunTransaction;
 await assert.rejects(withToolDeadline(100,()=>currentAppIntegrationToolPrincipal(tx,actor,1)),stale);
 assert.equal(queries,1);
});

test('duplicate or changed grants cannot make another candidate unique',async()=>{
  let revision=1,now=1,duplicates=false;
  const authority=createAppIntegrationToolAuthority({
    clock:()=>now,
    principal:async()=>({identity:'p',expires_at:100}),
    account:async()=>({identity:'a',expires_at:100}),
    grants:async()=>Array.from({length:duplicates?2:1},()=>({id:'g',revision,org_id:'org',owner_user_id:'owner',
      principal_kind:'personal_mcp' as const,principal_id:'principal',target,operations:['read' as const],expires_at:90,revoked_at:null})),
  });
  const captured=await authority.capture(actor,target,'read');
  duplicates=true;
  await assert.rejects(authority.current(actor,target,'read'),stale);
  duplicates=false;
  revision++;
  await assert.rejects(captured.recheck(),stale);
  now=91;
  await assert.rejects(captured.recheck(),stale);
});

test('strict binding reads reject ambiguous locators and propagate descriptor lock failures',async t=>{
  const key=(current:string)=>({current,keys:{[current]:randomBytes(32).toString('base64')}});
  const old=process.env.DEFT_APP_RUN_KEYRINGS;
  process.env.DEFT_APP_RUN_KEYRINGS=JSON.stringify({schema_version:'deft.app_run_keyring.v1',run_encryption:key('enc-v1'),receipt_signing:key('sig-v1'),fingerprint:key('fp-v1')});
  t.after(()=>{if(old===undefined)delete process.env.DEFT_APP_RUN_KEYRINGS;else process.env.DEFT_APP_RUN_KEYRINGS=old;});
  const enabled=['DEFT_APPS_ENABLED','DEFT_APP_RUNS_ENABLED','DEFT_APP_RUN_APP_ORIGIN_ENABLED','DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED','DEFT_APP_ATTACHMENT_BROKER_ENABLED'];
  for(const key of enabled){
    const prior=process.env[key];
    process.env[key]='true';
    t.after(()=>{if(prior===undefined)delete process.env[key];else process.env[key]=prior;});
  }
  const {db}=await import('../src/lib/db.js');
  const unexpected=()=>{throw Error('Unexpected database access in strict authority unit test');};
  t.mock.method(db,'select',unexpected);
  t.mock.method(db,'transaction',unexpected);
  t.mock.method(db,'execute',unexpected);
  t.mock.method(db.$client,'query',unexpected);
  t.mock.method(db.$client,'connect',unexpected);
  const {AppError}=await import('../src/lib/app-errors.js');
  const {appHttpFailure}=await import('../src/routes/app-http-errors.js');
  const {Hono}=await import('hono');
  for(const [code,status] of [['APP_STALE',409],['APP_ACCESS_DENIED',403]] as const){
    const app=new Hono();
    app.get('/'+code,c=>appHttpFailure(c,new AppError('Unavailable',code,status),'App action','app-actions'));
    const response=await app.request('/'+code);
    assert.equal(response.status,status);
    assert.deepEqual(await response.json(),{error:'Unavailable',code});
    assert.equal(response.headers.get('Retry-After'),null);
  }
  const {toolEvidenceError}=await import('../src/lib/app-integration-tool-authority.js');
  for(const code of ['55P03','57014','ECONNRESET']){
    const operational=Object.assign(new Error('unavailable'),{code});
    assert.throws(()=>toolEvidenceError(operational),error=>error===operational);
  }
  const {attachmentFinalAuthorityIsCurrent}=await import('../src/lib/app-attachment-authority.js');
  const {currentAppConnectionReadAuthority}=await import('../src/lib/app-connection-session-authority.js');
  const {loadLiveAttachmentSyncBindingAuthority,verifyAttachmentProviderSnapshot}=await import('../src/lib/app-attachment-sync-authority.js');
  const invalid=[{id:'p',org_id:'org',provider_kind:'app_runtime',provider_instance_id:'r',
    adapter_contract_version:'deft.app_runtime_channel.v3',safe_snapshot:{},snapshot_digest:'invalid',captured_at:new Date()},
    {id:'r',owner_connection_admission_id:'a',runtime_epoch:1},{org_id:'org',provider_snapshot_id:'p'},{},false,
    {installation:{id:'i',lifecycle_epoch:1,grant_epoch:1},version:{id:'v'},grant:{id:'g',snapshot_digest:'d'}}] as unknown as Parameters<typeof verifyAttachmentProviderSnapshot>[0];
  assert.equal(await verifyAttachmentProviderSnapshot(invalid,false),false);
  await assert.rejects(verifyAttachmentProviderSnapshot(invalid,true),stale);
  const guard=Object.assign(async()=>{},{current_web_session_expires_at:()=>new Date(Date.now()+60000)});
  const rows:unknown[][]=[[{id:'a'},{id:'b'}],[{owner_user_id:'owner',operator_user_id:'owner',registration_id:'r',
    installation_id:'i',registration_installation_id:'i',resource_key:'items'}],[],[{user_id:'owner',role:'admin',is_active:true,kind:'human',is_agent:false}]];
  const failure=Object.assign(Error('statement timed out'),{code:'57014'});
  const chain={from:()=>chain,innerJoin:()=>chain,where:()=>chain,orderBy:()=>chain,limit:()=>chain,for:()=>chain,
    then(resolve:Function,reject:Function){if(rows.length)resolve(rows.shift());else reject(failure);}};
  const tx={select:()=>chain} as unknown as AppRunTransaction;
  const {boundToolRead}=await import('../src/lib/app-integration-tool-authority.js');
  const denied={code:'APP_ACCESS_DENIED',status:403};
  const {readSavedAppDataConnection}=await import('../src/lib/app-data-connection-read.js');
  const locator={org_id:'org',owner_user_id:'owner',session_id:'session'};
  await assert.rejects(readSavedAppDataConnection(locator,true,100,100),denied);
  await assert.rejects(readSavedAppDataConnection(locator,true,undefined,100),stale);
  await assert.rejects(boundToolRead(tx,100,100),denied);
  await assert.rejects(boundToolRead(tx,100,99),stale);
  await assert.rejects(currentAppConnectionReadAuthority(actor,{installation_id:'i',target_key:'items'},guard,'none',tx,undefined,undefined,true,100),denied);
  await assert.rejects(currentAppConnectionReadAuthority({...actor,access_expires_at:Date.now()+60000},{installation_id:'i',target_key:'items'},guard,'none',tx,undefined,undefined,true),stale);
  await assert.rejects(loadLiveAttachmentSyncBindingAuthority(tx,{org_id:'org',resource_binding_id:'binding',clock:()=>new Date(),strict_tool_read:true}),
    error=>error===failure);
  rows.push([{id:'owner',kind:'human',is_agent:false}]);
  const check=(start:number,end:number)=>attachmentFinalAuthorityIsCurrent(tx,['owner'],{
    strict_tool_read:true,strict_tool_read_started_at:start,clock:()=>new Date(200),expires_at:[new Date(end)],
  });
  assert.equal(await check(100,100),false);
  for(const end of [101,200,NaN]){
    rows.push([{id:'owner',kind:'human',is_agent:false}]);
    await assert.rejects(check(100,end),stale);
  }
});
