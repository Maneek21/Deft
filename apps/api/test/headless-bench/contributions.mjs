import { grantGroups } from './quota.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { appInstallations, appVersions, appGrantSnapshots } from '@deft/db/schema';
import { prepareDeftExperienceArtifact, buildDeftAppPackage } from '@deft/app-kit';
import { runtimeSecurityPackage } from '../fixtures/runtime-security-package.ts';
import { db } from '../../src/lib/db.ts';
import { createWebSession } from '../../src/lib/web-sessions.ts';
import { resourceSyncWebAuthority } from '../../src/lib/app-resource-sync-web-authority.ts';
import { authMiddleware } from '../../src/middleware/auth.ts';
import { appRoutes } from '../../src/routes/apps.ts';
import { appOwnerConnectionRoutes } from '../../src/routes/app-owner-connections.ts';
import { appConnectionSessionRoutes } from '../../src/routes/app-connection-sessions.ts';
import { writeIntegrationToolGrant } from '../../src/lib/app-integration-tool-grants.ts';
import { issuePersonalMcpToken } from '../../src/lib/mcp-token.ts';
import { REMOTE_MCP_DEFAULT_READ_SCOPES } from '../../src/lib/oauth-mcp.ts';

// Real installation, consent and grant routes. Only the remote account is synthetic.
export async function contributions(ids, count, path) {
  const org_id = ids.org_id, user_id = ids.owner;
  const account = { account_ref:'account_' + user_id.replaceAll('-',''), label:'Shipping' };
  const app = new Hono();
  app.use('/api/apps/*',authMiddleware);
  app.route('/api/apps',appRoutes);
  app.route('/api/app-owner-connections',appOwnerConnectionRoutes);
  app.route('/api/app-connection-sessions',appConnectionSessionRoutes);
  const session = await createWebSession({ id:user_id, org_id, email:user_id + '@example.test' });
  const authorization = 'Bearer ' + session.accessToken;
  const { web_session } = await resourceSyncWebAuthority(authorization);
  const caller = { org_id, user_id, sid:web_session.sid, access_expires_at:web_session.expires_at };
  const issue = () => issuePersonalMcpToken({ orgId:org_id, userId:user_id, createdBy:user_id,
    scopes:[...REMOTE_MCP_DEFAULT_READ_SCOPES], name:'Parcel catalog' });
  const recipient = await issue(), other = await issue();
  async function call(route, value) {
    const response = await app.request('/api/' + route, { method:value ? 'POST' : 'GET',
      headers:{ authorization, 'content-type':'application/json' }, body:JSON.stringify(value) });
    assert.ok(response.ok);
    return response.json();
  }
  const entries = [];
  const publish = () => writeFile(path, JSON.stringify({
    schema_version:'deft.app_connection_http_registrations.v1', entries }), { mode:0o600 });
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG = path;
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    assert.equal(url.hostname,'runtime.example.test');
    const body = JSON.parse(init.body);
    if (body.schema_version === 'deft.app_runtime_channel_install.v1') {
      return Response.json({ schema_version:'deft.app_runtime_channel_install_result.v1',
        installed:body.channels.map(({kind,channel}) => ({ kind,
          runtime_registration_id:channel.registration.runtime_registration_id,
          session_id:channel.credential.session_id, expires_at:channel.technical_renewal.expires_at })) });
    }
    assert.equal(body.schema_version,'deft.app_connection_runtime.v2');
    return Response.json(body.operation === 'begin' ? { state:'awaiting_callback', runtime_session_ref:randomUUID(),
      authorization_url:'https://provider.example/authorize' } : { state:'connected', account });
  };
  try {
    const grants = new Set();
    for (const [offset,group] of grantGroups(count).entries()) {
      const { manifest } = JSON.parse((await runtimeSecurityPackage()).json);
      manifest.id = 'community.example.parcels.a' + offset;
      manifest.record_stores = group.map(({store}) => ({ schema_version:'deft.app_record_store.v1', key:store, resource_key:'inbox',
        runtime_requirement_key:'sync_provider', max_record_bytes:1024, max_files:0, max_file_bytes:1024, max_total_file_bytes:1024 }));
      manifest.owner_connections = [{ key:'account', resource_key:'inbox', action_keys:['send_message'],
        max_consent_seconds:86400*90, allow_until_revoked:true, provider_profile_key:'test_provider',
        runtime_requirement_key:'sync_provider' }];
      manifest.integration_tools = group.map(({name,store}) => ({
        key:name, description:'List available parcel accounts.', operation:'read',
        mode:'catalog', store_key:store, resource_key:'inbox', runtime_requirement_key:'sync_provider',
        input_schema:{type:'object', properties:{}, additionalProperties:false},
        data_operations:[], input_pins:[], visibility:'delegated_tools',
      }));
      const artifact = await prepareDeftExperienceArtifact('experiences/main.json', {
        schema_version:'deft.experience_bundle.v3', worker_source:'self.onmessage=()=>{};', entry_view:'main',
        resource_keys:['inbox'], action_keys:['archive_message','reply_message','send_message'],
        state_keys:['drafts','requests'], record_store_keys:group.map(g=>g.store) });
      manifest.experiences = [{ key:'main', label:'Shipping', artifact_path:artifact.path, artifact_digest:artifact.digest,
        bridge_version:'deft.experience_bridge.v1', renderer_version:'deft.trusted_renderer.v1' }];
      const pkg = await buildDeftAppPackage({ manifest, artifacts:[artifact] });
      const { app:staged } = await call('apps/blob/composition/stage',JSON.parse(pkg.json));
      const installation_id = staged.id;
      const prefix = 'apps/blob/composition/' + installation_id;
      const { review_request } = await call(prefix + '/context?app_version_id=' + staged.version_id);
      const { review } = await call(prefix + '/review', review_request);
      await call(prefix + '/activate', { ...review_request, expected_review_digest:review.review_digest, accept_host_policy:true });
      const load = async (table,id) => (await db.select().from(table).where(and(eq(table.org_id,org_id),eq(table.id,id))))[0];
      const state = await load(appInstallations,installation_id);
      const version = await load(appVersions,state.active_version_id);
      const grant = await load(appGrantSnapshots,state.active_grant_snapshot_id);
      const entry = { org_id, installation_id, runtime_registration_id:randomUUID(), runtime_epoch:1,
        connection_protocol:'v2', profile:{schema_version:'deft.app_connection_profile.v1', key:'test_provider',
          provider_id:'test_provider', operator_user_id:user_id, runtime_requirement_key:'sync_provider',
          resource_key:'inbox', action_keys:['send_message'], authorization_origin:'https://provider.example',
          credential_custody:'runtime', executable:false }, endpoint:'https://runtime.example.test/v1/connections',
        runtime_auth_token:randomBytes(32).toString('base64url'),
        authority_token_sha256:'sha256:' + createHash('sha256').update(randomBytes(32)).digest('hex') };
      entries.push(entry);
      await publish();
      async function accept(kind,input) {
        const route = 'app-owner-connections/' + kind;
        const { review } = await call(route + '/review',input);
        return call(route + '/activate',{ ...input, expected_review_digest:review.review_digest, accept_host_policy:true });
      }
      const { admission } = await accept('admissions',{ installation_id, policy_key:'account', operator_user_id:user_id,
        limits:{max_records_per_page:1,max_page_bytes:65536,max_retained_records:100,max_retained_bytes:1048576,min_interval_seconds:60},
        expected_app_version_id:version.id, expected_package_digest:version.package_digest,
        expected_grant_snapshot_digest:grant.snapshot_digest, expected_lifecycle_epoch:state.lifecycle_epoch,
        expected_grant_epoch:state.grant_epoch });
      const context = await call('app-owner-connections/' + installation_id + '/context');
      const resource = context.policies[0].admission.resource_request;
      const { binding } = await accept('resources',{ ...resource, consent_expires_at:new Date(Date.now()+8*3600000).toISOString() });
      entry.runtime_registration_id = binding.registration_id;
      await publish();
      await accept('actions',{ ...admission,owner_resource_binding_id:binding.binding_id,action_key:'send_message' });
      const begin = await call('app-connection-sessions/v2/begin',{ installation_id,target_key:resource.target_key });
      await call('app-connection-sessions/v2/callback',{ session_id:begin.session_id,state:begin.callback_state,
        outcome:'authorized',code:'synthetic-code' });
      for (const {store} of group) {
        const grant = await writeIntegrationToolGrant(caller,{ installation_id,resource_binding_id:binding.binding_id,
        account_ref:account.account_ref,store_key:store,principal_kind:'personal_mcp',principal_id:recipient.tokenId,
        operations:['read'],expected_revision:0,expires_at:new Date(Date.now()+7*3600000).toISOString() });
        assert.ok(grant.id);
        grants.add(grant.id);
      }
    }
    assert.equal(grants.size,count);
    return { contributed:recipient.raw, unrelated:other.raw,
      fixtureIds:{contributed:recipient.tokenId,unrelated:other.tokenId} };
  } finally {
    globalThis.fetch = original;
  }
}
