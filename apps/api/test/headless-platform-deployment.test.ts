import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {directRegistry} from '../src/lib/headless-platform-deployment.js';
import {AppConnectionSessionRegistry,connectionProfileDigest} from '../src/lib/app-connection-session-registry.js';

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
  assert.equal(new AppConnectionSessionRegistry(removed).protocol(scope,profile),'credential_form.v1');
  assert.throws(()=>directRegistry(removed).protocol(scope,profile));
  assert.throws(()=>active.protocol({...scope,runtime_epoch:2},profile));
  assert.throws(()=>active.protocol(scope,{...profile,operator_user_id:randomUUID()}));
});
