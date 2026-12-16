import {channel} from 'node:diagnostics_channel';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {drizzle} from 'drizzle-orm/node-postgres';
import {Hono} from 'hono';
import {appHttpFailure} from '../src/routes/app-http-errors.js';
import {getAppConnectionSessionRegistry,loadAppConnectionSessionRegistry,preauthenticateAppConnectionTransport,
  connectionRegistryFence,registrySkippedAliases,connectionProfileDigest} from '../src/lib/app-connection-session-registry.js';
import {withRegistryGeneration} from '../src/lib/app-integration-tool-authority.js';
import {withAuthorityRegistryScope} from '../src/lib/app-authority-registry-scope.js';
import type {AppRunTransaction} from '../src/lib/app-run-repository.js';

test('registry distinguishes absent, skipped, overflow and failed reads across scopes',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'registry-unit-')),path=join(dir,'fixture.json');
 const previous=process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
 t.after(async()=>{if(previous===undefined)delete process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;else process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=previous;await rm(dir,{recursive:true,force:true});});
 process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=path;
 const profile={schema_version:'deft.app_connection_profile.v1' as const,key:'mail',provider_id:'mail',operator_user_id:randomUUID(),
   runtime_requirement_key:'mail',resource_key:'messages',action_keys:['send'],authorization_origin:'https://auth.example.test',
   credential_custody:'runtime' as const,executable:false as const};
 const bearer='a'.repeat(43),digest='sha256:'+createHash('sha256').update(bearer).digest('hex');
 const root={org_id:randomUUID(),installation_id:randomUUID(),runtime_registration_id:randomUUID(),runtime_epoch:1,profile,
   endpoint:'https://runtime.example.test/v1/connections',runtime_auth_token:'b'.repeat(43),authority_token_sha256:digest};
 const write=(entries:typeof root[])=>writeFile(path,JSON.stringify({schema_version:'deft.app_connection_http_registrations.v1',entries}),{mode:0o600});
 const scope={org_id:root.org_id,installation_id:root.installation_id,operator_user_id:profile.operator_user_id,profile_digest:connectionProfileDigest(profile)};
 await write([root]);
 const alias={schema_version:'deft.app_upgrade_registration.v1',proof_id:randomUUID(),org_id:root.org_id,
  installation_id:randomUUID(),registration_id:randomUUID(),binding_id:randomUUID(),runtime_epoch:2,source_registration_id:randomUUID(),
  source_runtime_epoch:1,profile_digest:digest,transport_digest:digest};
 let mode='failure',calls=0;
 const tx=drizzle({query:async(query:{text:string;name:string})=>{
  calls++;
  if(mode==='replace'){mode='absent';await write([{...root,runtime_auth_token:'c'.repeat(43)}]);return {rows:[]};}
  if(mode==='failure')throw Object.assign(Error('private database fault'),{code:'55P03'});
  if(mode==='absent')return {rows:[]};
  assert.match(query.text,/alias_total/);
  const total=mode==='overflow'?257:mode==='duplicate'?2:1;
  const rows=Array.from({length:mode==='duplicate'?2:1},(_,i)=>[i+1,total,root.org_id,alias.registration_id,null,digest,digest,alias,null,null]);
  return {rows:query.name.includes('probe')?rows.map(r=>r.slice(0,7)):rows};
 }} as never) as unknown as AppRunTransaction;
 const {resolveOwnerConnectionProfile,ownerConnectionTransportDigest}=await import('../src/lib/app-owner-connection-contract.js');
 const policy={provider_profile_key:profile.key,resource_key:profile.resource_key,runtime_requirement_key:profile.runtime_requirement_key,action_keys:profile.action_keys} as never;
 const lookup=()=>resolveOwnerConnectionProfile(root.org_id,root.installation_id,policy,profile.operator_user_id,tx);
 const transport=()=>ownerConnectionTransportDigest(root.org_id,root.installation_id,profile,tx);
 const unavailable={code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503};
 await assert.rejects(loadAppConnectionSessionRegistry(path,tx),error=>error instanceof Error&&'code' in error
  &&error.code===unavailable.code&&error.cause instanceof Error&&error.cause.cause instanceof Error
  &&'code' in error.cause.cause&&error.cause.cause.code==='55P03');
 await assert.rejects(lookup(),unavailable);
 await assert.rejects(transport(),unavailable);
 await assert.rejects(withAuthorityRegistryScope(()=>getAppConnectionSessionRegistry(tx)),unavailable);
 const app=new Hono().get('/',async c=>{try{await getAppConnectionSessionRegistry(tx);return c.json({ok:true});}
  catch(error){return appHttpFailure(c,error,'App action','app-actions');}});
 const response=await app.request('/');
 assert.equal(response.status,503);
 assert.doesNotMatch(await response.text(),/private database fault|55P03/);
 const before=calls;
 await preauthenticateAppConnectionTransport(scope,'Bearer '+bearer);
 assert.equal(calls,before);
 const initial=await connectionRegistryFence();
 mode='replace';
 await assert.rejects(getAppConnectionSessionRegistry(tx),{code:'APP_STALE',status:409});
 assert.notEqual((await connectionRegistryFence()).generation,initial.generation);
 await write([root]);
 mode='absent';
 await assert.rejects(withRegistryGeneration(async()=>{
  await connectionRegistryFence();
  await write([{...root,runtime_auth_token:'c'.repeat(43)}]);
  try{await lookup();}finally{await write([root]);}
 }),{code:'APP_STALE',status:409});
 assert.deepEqual(await lookup(),profile);
 assert.match(await transport(),/^sha256:/);
 (await getAppConnectionSessionRegistry(tx)).authenticate({...scope,...root} as never,'Bearer '+bearer);
 mode='overflow';
 await assert.rejects(lookup(),unavailable);
 await assert.rejects(transport(),unavailable);
 await assert.rejects(getAppConnectionSessionRegistry(tx),unavailable);
 await write([root,{...root,org_id:randomUUID()}]);
 await assert.rejects(getAppConnectionSessionRegistry(tx),unavailable);
 mode='duplicate';
 await assert.rejects(getAppConnectionSessionRegistry(tx),unavailable);
 const diagnostics=channel('deft.apps.registry.skipped'),observed:unknown[]=[];
 const record=(message:unknown)=>{observed.push(message);};
 diagnostics.subscribe(record);
 t.after(()=>{diagnostics.unsubscribe(record);});
 mode='missing proof';
 const reviewed=await getAppConnectionSessionRegistry(tx);
 assert.deepEqual(registrySkippedAliases(reviewed),[{ordinal:1,status:'not_evaluated',reason:'proof_missing'}]);
 assert.deepEqual(observed,[{ordinal:1,status:'not_evaluated',reason:'proof_missing'}]);
 reviewed.authenticate({...scope,...root} as never,'Bearer '+bearer);
 assert.throws(()=>reviewed.authenticate({...scope,...root,runtime_registration_id:alias.registration_id,runtime_epoch:2} as never,'Bearer '+bearer),unavailable);
 await writeFile(path,Buffer.concat([Buffer.from(' '),Buffer.from([0xff])]));
 await assert.rejects(preauthenticateAppConnectionTransport(scope,'Bearer '+bearer),unavailable);
 await assert.rejects(connectionRegistryFence(),unavailable);
 await assert.rejects(withAuthorityRegistryScope(()=>getAppConnectionSessionRegistry()),unavailable);
});
