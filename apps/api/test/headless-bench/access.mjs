import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { appResourceProjections } from '@deft/db/schema';
import { db } from '../../src/lib/db.ts';
import { getAppRunRuntime, shutdownAppRunRuntime } from '../../src/lib/app-run-runtime.ts';
import { createWebSession } from '../../src/lib/web-sessions.ts';
import { issuePersonalMcpToken } from '../../src/lib/mcp-token.ts';
import { appPrivateMcpRoutes } from '../../src/routes/app-private-mcp.ts';
import { createReviewedResourceSyncFixture } from '../fixtures/resource-sync-v5.ts';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation,
  createModuleRecord, getModuleRecord } from '../../src/lib/module-service.ts';
import { REMOTE_MCP_DEFAULT_READ_SCOPES } from '../../src/lib/oauth-mcp.ts';
import { checkNames } from '../../../../scripts/headless-bench/verify.mjs';

async function post(app, path, token, body) {
  const response = await app.request('http://localhost' + path, { method:'POST',
    headers:{ authorization:'Bearer ' + token, 'content-type':'application/json' }, body:JSON.stringify(body) });
  return { status:response.status, body:await response.json() };
}
async function call(app, token, name, args) {
  const reply = await post(app, '/api/mcp/v1', token, { jsonrpc:'2.0', id:1, method:'tools/call',
    params:{ name, arguments:args } });
  assert.equal(reply.body.id, 1);
  return reply;
}

export async function verifyAccess(app, ids, tokens) {
  const hidden = await call(app, tokens.legacy, 'task_get', { task_id:ids.hidden });
  assert.ok(hidden.body.result?.isError && !JSON.stringify(hidden.body).includes('Restricted shipment'));
  const denied = await call(app, tokens.read, 'task_create', { title:'Shipment forbidden', project_id:ids.project_id });
  assert.equal(denied.status, 403);
  const owner = humanModuleActor({ orgId:ids.org_id, userId:ids.owner, role:'owner', source:'rest' });
  const viewer = humanModuleActor({ orgId:ids.org_id, userId:ids.user_id, role:ids.role, source:'rest' });
  const installation = await installModuleFromManifest(owner, {
    schema_version:'1', id:'test.deft.vendor-tracker', slug:'vendor-tracker', version:'1.0.0', name:'Vendor tracker',
    collections:[{ key:'vendors', name:'Vendors', singular_name:'Vendor',
      fields:[{ key:'name', label:'Name', type:'text', required:true }],
      search:{ title_field:'name', fields:['name'] },
      views:[{ key:'all', name:'All vendors', type:'table', fields:['name'] }] }],
  }, { source:'sideloaded' });
  await updateModuleInstallation(owner, 'vendor-tracker', { agent_access:'write' });
  const { record } = await createModuleRecord(owner, { module_id:installation.module_id, collection_key:'vendors',
    data:{ name:'Sample vendor' }, relations:{}, expected_manifest_digest:installation.manifest_digest,
    idempotency_key:'vendor-one' });
  const fetch = await call(app, tokens.legacy, 'fetch', { id:record.resource_id });
  if (ids.role === 'guest') {
    await assert.rejects(getModuleRecord(viewer, record.id), e => e.status === 404 || e.code === 'MODULE_NOT_FOUND');
    assert.ok(fetch.body.result?.isError || fetch.status === 403);
  } else {
    const web = await getModuleRecord(viewer, record.id);
    const result = JSON.parse(fetch.body.result.content[0].text);
    assert.equal(result.resource_id, record.resource_id);
    assert.deepEqual(result.data, web.data);
  }
  return { hiddenTaskDenied:true, readOnlyWriteDenied:true, moduleParity:true };
}

export async function verifyPrivate(app) {
  const runtime = await getAppRunRuntime();
  const owned = await createReviewedResourceSyncFixture({ keys:runtime.keys, clock:() => new Date(), descriptor:{
    schema_version:'deft.app_sync_descriptor.v1', key:'inbox', runtime_requirement_key:'provider',
    resource_type:'email_message', requested_visibility:'user_private', label_field:'subject',
    record_schema:{ type:'object', properties:{ subject:{ type:'string', maxLength:200 }, body:{ type:'string', maxLength:10000 } },
      required:['subject','body'], additionalProperties:false },
  } });
  const { org_id, binding_id, owner_user_id } = owned;
  const session = await createWebSession({ id:owner_user_id, org_id, email:
    await ownerEmail(owner_user_id) });
  const routes = new Hono().route('/api/app-private-mcp', appPrivateMcpRoutes);
  assert.equal((await runtime.resourceSyncAdmission.admitDue({ org_id, resource_binding_id:binding_id })).state, 'created');
  const sessionInfo = await owned.management.issueOperatorSession(owned.operator_actor, binding_id);
  const identity = { schema_version:'deft.app_runtime_channel.v2', audience:'app_resource_sync',
    session_id:sessionInfo.session_id, session_token:sessionInfo.session_token };
  const claim = await runtime.resourceSyncChannel.claim({ ...identity, max_claims:1 });
  const attempt = { ...identity, run_id:claim.run_id, attempt_id:claim.attempt_id, claim_token:claim.claim_token, sequence:claim.sequence };
  assert.ok(await runtime.resourceSyncChannel.start(attempt));
  assert.ok(await runtime.resourceSyncChannel.complete({ ...attempt, status:'returned', provider_succeeded:true,
    page:{ schema_version:'deft.app_sync_page.v1', upserts:[{ id:'parcel', revision:'r1',
      data:{ subject:'Excluded label', body:'Parcel 42' } }], tombstones:[], next_cursor:null, has_more:false } }));
  const [projection] = await db.select().from(appResourceProjections).where(and(eq(appResourceProjections.org_id,org_id),
    eq(appResourceProjections.resource_binding_id,binding_id)));
  const issue = () => issuePersonalMcpToken({ orgId:org_id, userId:owner_user_id, createdBy:owner_user_id, name:'Shipping',
    scopes:[...REMOTE_MCP_DEFAULT_READ_SCOPES,'read:app-private-resources'] });
  const personal = await issue();
  const catalog = await post(app, '/api/mcp/v1', personal.raw, { jsonrpc:'2.0', id:1, method:'tools/list', params:{} });
  checkNames('private','owner',catalog.body.result.tools.map(t => t.name));
  const review = await post(routes, '/api/app-private-mcp/reviews', session.accessToken, {
    schema_version:'deft.app_private_mcp_review.v1',
    ref:{ schema_version:'deft.resource_ref.v2', provider:{ kind:'app_runtime', provider_instance_id:owned.registration_id },
      resource_type:'email_message', resource_id:projection.id },
    destination:{ kind:'personal_mcp', token_id:personal.tokenId }, operations:['cite','read','search'],
    field_keys:['body'], expires_at:new Date(Date.now()+3600000).toISOString() });
  assert.equal(review.status,200);
  const grant = await post(routes, '/api/app-private-mcp/grants', session.accessToken, {
    review_token:review.body.review_token, review_digest:review.body.review_digest, accept_access:true });
  assert.equal(grant.status,201);
  const read = token => call(app, token, 'app_private_resource_read', {
    schema_version:'deft.app_private_mcp_read.v1', grant_id:grant.body.grant_id });
  const value = JSON.parse((await read(personal.raw)).body.result.content[0].text);
  assert.deepEqual(value.data, { body:'Parcel 42' });
  assert.ok(!JSON.stringify(value).includes('Excluded label'));
  assert.ok((await read((await issue()).raw)).body.result.isError);
  await shutdownAppRunRuntime();
  return { privateRead:true, unrelatedCredentialDenied:true };
}

async function ownerEmail(id) {
  const { users } = await import('@deft/db/schema');
  const [owner] = await db.select().from(users).where(eq(users.id,id));
  return owner.email;
}
