import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {directDeployment,directRegistry} from '../src/lib/headless-platform-deployment.js';
import {chmod,mkdtemp,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {AppConnectionSessionRegistry,connectionProfileDigest} from '../src/lib/app-connection-session-registry.js';

test('direct registry file must stay exact, private, bounded and valid UTF-8',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'platform-direct-'));
  const path=join(dir,'registry.json'),other=join(dir,'other.json');
  const previous=process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
  t.after(async()=>{
    if(previous===undefined)delete process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
    else process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=previous;
    await rm(dir,{recursive:true,force:true});
  });
  const config=JSON.stringify({schema_version:'deft.app_connection_http_registrations.v1',entries:[]});
  await writeFile(path,config,{mode:0o600});
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=path;
  const initial=await directDeployment();
  initial.verify();
  const busy=t.mock.method(fs,'lstatSync',()=>{throw Object.assign(Error('sensitive path'),{code:'EBUSY'});});
  try{
    syncBuiltinESMExports();
    await assert.rejects(directDeployment(),error=>error instanceof Error&&error.message==='APP_REGISTRY_UNAVAILABLE'
      &&'kind' in error&&error.kind==='temporary');
  }finally{busy.mock.restore();syncBuiltinESMExports();}
  initial.verify();
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG='registry.json';
  assert.throws(initial.verify);
  await assert.rejects(directDeployment());
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=path;
  await rename(path,other);
  await writeFile(path,config,{mode:0o600});
  assert.throws(initial.verify);
  if(process.platform!=='win32'){
    await chmod(path,0o644);
    await assert.rejects(directDeployment());
    await chmod(path,0o600);
  }
  await writeFile(path,config.padEnd(131073));
  await assert.rejects(directDeployment());
  const link=join(dir,'link');
  const target=process.platform==='win32'?await mkdtemp(join(dir,'target-')):other;
  await symlink(target,link,process.platform==='win32'?'junction':'file');
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=link;
  await assert.rejects(directDeployment());
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=path;
  await writeFile(path,Buffer.from([0xff]));
  await assert.rejects(directDeployment(),error=>error instanceof Error&&/ACCESS_DENIED/.test(error.message)
    &&'kind' in error&&error.kind==='invalid');
});

test('matching hosted fallback cannot replace a direct entry or authorize another epoch',t=>{
  const previous=process.env.DEFT_HOSTED;
  process.env.DEFT_HOSTED='true';
  t.after(()=>{if(previous===undefined)delete process.env.DEFT_HOSTED;else process.env.DEFT_HOSTED=previous;});
  const template={profile:{schema_version:'deft.app_connection_profile.v1' as const,key:'server_account',provider_id:'example_provider',
    runtime_requirement_key:'sync_provider',resource_key:'records',action_keys:['publish_record'],authorization_origin:'https://setup.example.test',
    credential_custody:'runtime' as const,executable:false as const},connection_protocol:'credential_form.v1',
    endpoint:'https://setup.example.test/v1/connections',runtime_auth_token:'b'.repeat(43),authority_token_sha256:'sha256:'+'1'.repeat(64)};
  const profile={...template.profile,operator_user_id:randomUUID()};
  const origin={org_id:randomUUID(),installation_id:randomUUID(),runtime_registration_id:randomUUID(),runtime_epoch:1};
  const scope={...origin,operator_user_id:profile.operator_user_id,profile_digest:connectionProfileDigest(profile)} as Parameters<AppConnectionSessionRegistry['protocol']>[0];
  const removed={schema_version:'deft.app_connection_http_registrations.v1',entries:[],hosted_templates:[template]};
  const active=directRegistry({...removed,entries:[{...origin,...template,profile}]});
  assert.equal(active.protocol(scope,profile),'credential_form.v1');
  const digest=active.transportDigest(scope.org_id,scope.installation_id,profile);
  assert.ok(active.supports(scope,digest));
  assert.equal(active.supports({...scope,runtime_epoch:2},digest),false);
  assert.equal(active.supports({...scope,profile_digest:'wrong'},digest),false);
  assert.equal(active.supports(scope,'wrong'),false);
  assert.equal(directRegistry(removed).supports(scope,digest),false);
  assert.equal(new AppConnectionSessionRegistry(removed).protocol(scope,profile),'credential_form.v1');
  assert.throws(()=>directRegistry(removed).protocol(scope,profile));
  assert.throws(()=>active.protocol({...scope,runtime_epoch:2},profile));
  assert.throws(()=>active.protocol(scope,{...profile,operator_user_id:randomUUID()}));
  const protocol=t.mock.method(active,'protocol',()=> 'v1' as const);
  assert.equal(active.supports(scope,digest),false,'an incompatible protocol cannot supply the tool');
  protocol.mock.restore();
  assert.ok(active.supports(scope,digest));
  const other={...origin,installation_id:randomUUID(),runtime_registration_id:randomUUID()};
  const mixed=directRegistry({...removed,entries:[{...origin,...template,profile},{...other,...template,profile}]});
  const select=mixed.integrationToolRuntime.bind(mixed);
  t.mock.method(mixed,'integrationToolRuntime',(candidate:typeof scope,p:typeof profile)=>{
    if(candidate.installation_id===origin.installation_id)throw Error('unsupported protocol');
    return select(candidate,p);
  });
  assert.equal(mixed.supports(scope,digest),false);
  assert.equal(mixed.supports({...scope,...other},digest),true);
});
