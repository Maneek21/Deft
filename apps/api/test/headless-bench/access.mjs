import { measure } from './observe.mjs';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { and, eq, count } from 'drizzle-orm';
import { appResourceProjections, projects, tasks } from '@deft/db/schema';
import { db } from '../../src/lib/db.ts';
import { getAppRunRuntime, shutdownAppRunRuntime } from '../../src/lib/app-run-runtime.ts';
import { createWebSession } from '../../src/lib/web-sessions.ts';
import { issuePersonalMcpToken } from '../../src/lib/mcp-token.ts';
import { appPrivateMcpRoutes } from '../../src/routes/app-private-mcp.ts';
import { createReviewedResourceSyncFixture } from '../fixtures/resource-sync-v5.ts';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation,
  createModuleRecord, getModuleRecord } from '../../src/lib/module-service.ts';
import { REMOTE_MCP_DEFAULT_READ_SCOPES } from '../../src/lib/oauth-mcp.ts';
import { catalogPages, checkNames, denial, moduleRead, privateRead } from '../../../../scripts/headless-bench/verify.mjs';

async function post(app, path, token, body) {
  const response = await app.request('http://localhost' + path, { method:'POST',
    headers:{ authorization:'Bearer ' + token, 'content-type':'application/json' }, body:JSON.stringify(body) });
  const wire = await response.text();
  return { status:response.status, wire, body:JSON.parse(wire) };
}
async function call(app, token, name, args) {
  const reply = await measure(app, token, { jsonrpc:'2.0', id:1, method:'tools/call',
    params:{ name, arguments:args } });
  reply.body = JSON.parse(reply.wire);
  assert.equal(reply.body.id, 1);
  return reply;
}

function record(save, name, {body,...page}, kind='denied') {
  save({probe:name,...page,kind});
}

export async function verifyAccess(app, ids, tokens, save, around) {
  const effects = async () => ({
    tasks:await db.select({total:count()}).from(tasks).where(eq(tasks.org_id,ids.org_id)),
    counter:await db.select({number:projects.task_counter}).from(projects)
      .where(and(eq(projects.org_id,ids.org_id),eq(projects.id,ids.project_id))),
    hidden:await db.select().from(tasks).where(and(eq(tasks.org_id,ids.org_id),eq(tasks.id,ids.hidden))),
  });
  const before = await effects();
  const hidden = await around('hidden',()=>call(app, tokens.legacy, 'task_get', { task_id:ids.hidden }));
  denial(hidden.status,hidden.body,'task_get: task not found');
  record(save,'hidden',hidden);
  const denied = await around('write',()=>call(app, tokens.read, 'task_create', { title:'Shipment forbidden', project_id:ids.project_id }));
  denial(denied.status,denied.body,'write:tasks');
  record(save,'write',denied);
  assert.deepEqual(await effects(),before);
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
  const { record:vendor } = await createModuleRecord(owner, { module_id:installation.module_id, collection_key:'vendors',
    data:{ name:'Sample vendor' }, relations:{}, expected_manifest_digest:installation.manifest_digest,
    idempotency_key:'vendor-one' });
  const fetch = await around('module',()=>call(app, tokens.moduleViewer, 'fetch', { id:vendor.resource_id }));
  if (ids.role === 'guest') {
    await assert.rejects(getModuleRecord(viewer, vendor.id), e => e.status === 404 && e.code === 'MODULE_NOT_FOUND');
    denial(fetch.status,fetch.body,JSON.stringify({error:'App not found',code:'MODULE_NOT_FOUND'}));
    assert.ok(!fetch.wire.includes('Sample vendor'));
    record(save,'module',fetch);
  } else {
    const web = JSON.parse(JSON.stringify(await getModuleRecord(viewer, vendor.id)));
    assert.equal(web.resource_id,vendor.resource_id);
    moduleRead(fetch.body,web);
    record(save,'module',{...fetch,web},'point');
  }
  return { hiddenTaskDenied:true, readOnlyWriteDenied:true, moduleParity:true };
}

export async function verifyPrivate(app,save,around) {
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
  const catalog = await around('privateCatalog',()=>catalogPages(cursor=>measure(app,personal.raw,
    {jsonrpc:'2.0',id:1,method:'tools/list',params:{cursor}})));
  checkNames('private','owner',catalog.flatMap(page=>JSON.parse(page.wire).result.tools.map(t=>t.name)),process.env.SOURCE_SHA);
  save({probe:'privateCatalog',pages:catalog});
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
  const allowed = await around('privateRead',()=>read(personal.raw));
  record(save,'privateRead',{...allowed,grantId:grant.body.grant_id},'point');
  privateRead(allowed.body,grant.body.grant_id);
  const unrelated=await issue();
  const other = await around('other',()=>read(unrelated.raw));
  denial(other.status,other.body,'Private App context is unavailable for this credential.');
  record(save,'other',other);
  await shutdownAppRunRuntime();
  return { privateRead:true, unrelatedCredentialDenied:true };
}

async function ownerEmail(id) {
  const { users } = await import('@deft/db/schema');
  const [owner] = await db.select().from(users).where(eq(users.id,id));
  return owner.email;
}
