import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {drizzle} from 'drizzle-orm/node-postgres';
import {sql} from 'drizzle-orm';
import pg from 'pg';

import {AppConnectionSessionRegistry,connectionProfileDigest,connectionTransportEntryDigest} from '../src/lib/app-connection-session-registry.js';
import {createAppIntegrationDataGateway,type AppIntegrationDataGatewayPorts} from '../src/lib/app-integration-data-gateway.js';
import {AppError} from '../src/lib/app-errors.js';
import {setTimeout as delay} from 'node:timers/promises';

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

// Real session defaults, row locks and committed revocations. The fixture
// substitutes only the principal and successor sources and never contacts a provider.
test('unchanged locked journal cannot hide a concurrent revocation under a repeatable-read session default',{timeout:60000},async t=>{
 const ns='proof_'+randomUUID().replaceAll('-','');
 const reader=new pg.Client({connectionString:url}),writer=new pg.Client({connectionString:url});
 let created=false;
 t.after(async()=>{
  try{
   if(created){
    await writer.query('ROLLBACK');
    await reader.query('ROLLBACK');
    await writer.query('DROP SCHEMA '+ns+' CASCADE');
   }
  }finally{await Promise.allSettled([reader.end(),writer.end()]);}
 });
 await reader.connect();await writer.connect();
 assert.equal(verifiedDatabase((await reader.query(identityQuery)).rows),verifiedDatabase((await writer.query(identityQuery)).rows));
 await writer.query('CREATE SCHEMA '+ns);created=true;
 for(const client of [reader,writer]){
  await client.query('SET search_path TO '+ns);
  await client.query("SET statement_timeout='12s'");
  await client.query("SET default_transaction_isolation='repeatable read'");
 }
 const pid=(await reader.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
 await writer.query('CREATE TABLE app_integration_data_invocations AS SELECT * FROM public.app_integration_data_invocations WITH NO DATA');
 await writer.query('ALTER TABLE app_integration_data_invocations ADD PRIMARY KEY(request_id)');
 await writer.query('CREATE TABLE revocations(kind text PRIMARY KEY)');
 const db=drizzle(reader);
 const owner=randomUUID(),token='a'.repeat(43),digest='sha256:'+createHash('sha256').update(token).digest('hex');
 const template={profile:{schema_version:'deft.app_connection_profile.v1' as const,key:'server_account',provider_id:'example_provider',
  runtime_requirement_key:'sync_provider',resource_key:'records',action_keys:['publish_record'],authorization_origin:'https://setup.example.test',
  credential_custody:'runtime' as const,executable:false as const},connection_protocol:'credential_form.v1',
  endpoint:'https://setup.example.test/v1/connections',runtime_auth_token:'b'.repeat(43),authority_token_sha256:digest};
 const profile={...template.profile,operator_user_id:owner};
 const registration={org_id:randomUUID(),installation_id:randomUUID(),runtime_registration_id:randomUUID(),runtime_epoch:1};
 const direct={...template,...registration,profile,connection_protocol:'credential_form.v1' as const};
 const root={...direct,runtime_registration_id:randomUUID()};
 const expires=Date.now()+120000;
 const scope={...registration,owner_user_id:owner,app_version_id:randomUUID(),grant_snapshot_id:randomUUID(),
  package_digest:digest,grant_snapshot_digest:digest,lifecycle_epoch:1,grant_epoch:1,target_key:'primary',resource_key:'records',resource_binding_id:randomUUID(),
  operator_user_id:owner,profile_digest:connectionProfileDigest(profile),consent_expires_at:new Date(expires).toISOString()};
 const caller={org_id:scope.org_id,user_id:owner,kind:'human' as const,principal_id:owner,access_expires_at:expires};
 const ref={resource_key:'records',record_id:randomUUID(),content_digest:digest};
 const target={installation_id:scope.installation_id,account_ref:'account',store_key:'records',ref,resource_binding_id:scope.resource_binding_id,projection_id:randomUUID()};
 const connection={session_id:randomUUID(),session_revision:1,runtime_session_ref:'runtime',account_ref:'account'};
 const authority={consent_id:null,consent_digest:null,data_policy_digest:digest};
 let sends=0;
 const isolation:string[]=[];
 const visible=async(tx:typeof db|undefined,kind:string)=>{
  const result=await (tx??db).execute(sql`SELECT current_setting('transaction_isolation') AS isolation,
   EXISTS(SELECT 1 FROM revocations WHERE kind=${kind}) AS revoked`);
  if(tx)isolation.push(String(result.rows[0]!.isolation));
  return result.rows[0]!.revoked===true;
 };
 const registry=async(tx?:typeof db)=>new AppConnectionSessionRegistry({
  schema_version:'deft.app_connection_http_registrations.v1',entries:[root]
 },async()=>{sends++;throw Error('unexpected fetch');},await visible(tx,'successor')?[]:[direct]);
 const bind=(ports:AppIntegrationDataGatewayPorts<typeof db>)=>createAppIntegrationDataGateway({...ports,
  account:async(_caller,_target,_purpose,tx)=>{
   if(await visible(tx,'principal'))throw new AppError('Revoked','APP_ACCESS_DENIED',403);
   return {scope,profile,connection,authority,identity:'principal',expires_at:expires,resource_binding_id:scope.resource_binding_id,
    resource_key:'records',transport_digest:connectionTransportEntryDigest(direct)};
  }});
 Object.assign(globalThis,{proofFixture:{db,registry,bind}});
 const hook=registerHooks({resolve(name,ctx,next){
  if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts'))return next(name,ctx);
  const body=name==='./db.js'?'export const db=globalThis.proofFixture.db;':
   name==='./app-integration-data-gateway.js'?'export const createAppIntegrationDataGateway=globalThis.proofFixture.bind;':
   name==='./app-connection-session-registry.js'?`export const getAppConnectionSessionRegistry=globalThis.proofFixture.registry,
    connectionRegistryFence=()=>{throw Error('unexpected tool')},preauthenticateAppConnectionTransport=async(s,a)=>(await getAppConnectionSessionRegistry()).authenticate(s,a);`:'';
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(body)}:next(name,ctx);
 }});
 t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'proofFixture');});
 const {createPostgresAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-postgres.js');
 const gateway=createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
 for(const phase of ['send','callback'])for(const revoke of ['principal','successor']){
  await t.test(phase+' waits on journal before '+revoke+' revocation',async()=>{
   await writer.query('DELETE FROM revocations');isolation.length=0;
   const request=await gateway.mint(caller,target,'read','resource_read_metadata',{...ref,store_key:'records'},30000);
   await writer.query('BEGIN');
   const held=await writer.query('SELECT context FROM app_integration_data_invocations WHERE request_id=$1 FOR UPDATE',[request.request_id]);
   const operation=phase==='send'?gateway.dispatch(request):gateway.callback(held.rows[0].context.authority,'Bearer '+token);
   const outcome=operation.then(()=>null,error=>error);
   try{
    const end=Date.now()+6000;
    while(!(await writer.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked',[pid])).rows[0].blocked){
     if(Date.now()>=end)throw Error('journal lock wait not observed');
     await delay(10);
    }
    await writer.query('INSERT INTO revocations VALUES ($1)',[revoke]);
    await writer.query('COMMIT');
   }finally{await writer.query('ROLLBACK');}
   const error=await outcome;
   assert.equal(error?.code,revoke==='principal'?'APP_ACCESS_DENIED':'APP_CONNECTION_PROFILE_UNAVAILABLE');
   assert.deepEqual(isolation,revoke==='principal'?['read committed']:['read committed','read committed']);
   assert.equal(sends,0);
   assert.equal((await reader.query('SHOW transaction_isolation')).rows[0].transaction_isolation,'repeatable read');
  });
 }
});
