import bcrypt from 'bcryptjs';
import { grantGroups } from './quota.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as schema from '@deft/db/schema';
import { documents, drives, driveMembers } from '@deft/db/documents';
import { db } from '../../src/lib/db.ts';
import * as oauth from '../../src/lib/oauth-mcp.ts';
import { issueEmployeeToken, issuePersonalMcpToken } from '../../src/lib/mcp-token.ts';
import { visibleTaskCondition } from '../../src/lib/task-visibility.ts';

// Only synthetic record identities are deterministic. Credential generation is unchanged.
let sequence = 0;
function randomUUID() {
  const hex = createHash('sha256').update('shipping-' + ++sequence).digest('hex');
  return [hex.slice(0,8),hex.slice(8,12),'4'+hex.slice(13,16),'8'+hex.slice(17,20),hex.slice(20,32)].join('-');
}

export const profiles = {
  member: { apps: 0, gateways: 2, tasks: 50, messages: 50, history: 0 },
  guest: { apps: 10, gateways: 10, tasks: 2000, messages: 10000, history: 100000 },
  admin: { apps: 50, gateways: 50, tasks: 2000, messages: 10000, history: 100000 },
};

// Local packages with real version and grant snapshots. No external runtime connects.
async function installApps(orgId, userId, count) {
  if (!count) return;
  const kit = await import('@deft/app-kit');
  const { stageAppPackage } = await import('../../src/lib/app-service.ts');
  const { prepareRuntimeAppReview, activateRuntimeApp } = await import('../../src/lib/app-runtime-review.ts');
  const { humanModuleActor } = await import('../../src/lib/module-service.ts');
  const owner = humanModuleActor({ orgId, userId, role: 'owner', source: 'rest' });
  const artifact = await kit.prepareDeftExperienceArtifact('experiences/main.json', {
    schema_version: 'deft.experience_bundle.v1', worker_source: 'self.onmessage = () => {};',
    entry_view: 'main', resource_keys: [], action_keys: ['create_shipping_label'],
  });
  const object = { type: 'object', properties: { shipment_id: { type: 'string', maxLength: 120 } },
    required: ['shipment_id'], additionalProperties: false };
  for (let i = 0; i < count; i++) {
    const pkg = await kit.buildDeftAppPackage({ manifest: {
      schema_version: '4', id: 'community.example.experience.a' + i,
      version: '1.0.0', name: 'Shipping ' + i, license: 'AGPL-3.0-only',
      compatibility: { app_protocol: '4' }, modules: [], navigation: [],
      runtime_requirements: [{ key: 'carrier', protocol_version: 'deft.app_runtime_channel.v1' }],
      private_capabilities: [{ key: 'label', version: '1', input_schema: object, output_schema: object }],
      runtime_actions: [{ key: 'create_shipping_label', label: 'Create shipping label',
        capability_key: 'label', runtime_requirement_key: 'carrier' }],
      experiences: [{ key: 'main', label: 'Shipping Label', artifact_path: artifact.path,
        artifact_digest: artifact.digest, bridge_version: 'deft.experience_bridge.v1',
        renderer_version: 'deft.trusted_renderer.v1' }], public_actions: [],
    }, artifacts: [artifact] });
    const staged = await stageAppPackage(owner, pkg.json);
    const { appVersions: v, appGrantSnapshots: g } = schema;
    const [row] = await db.select({ digest: g.snapshot_digest }).from(v)
      .innerJoin(g, and(eq(g.org_id, v.org_id), eq(g.id, v.requested_grant_snapshot_id)))
      .where(and(eq(v.org_id, orgId), eq(v.id, staged.version_id)));
    const request = { app_version_id: staged.version_id, expected_package_digest: staged.package_digest,
      expected_requested_snapshot_digest: row.digest, expected_lifecycle_epoch: staged.lifecycle_epoch,
      expected_grant_epoch: staged.grant_epoch };
    const review = await prepareRuntimeAppReview(owner, staged.id, request);
    const active = await activateRuntimeApp(owner, staged.id, {
      ...request, expected_review_digest: review.review_digest, accept_host_policy: true,
    });
    if (active.installation.state !== 'active') throw Error('App fixture');
  }
}

async function insertRows(table, count, make) {
  for (let i = 0; i < count; i += 500) {
    await db.insert(table).values(Array.from({ length: Math.min(500, count - i) }, (_, j) => make(i + j)));
  }
}

export async function seed(role) {
  sequence = 0;
  const size = profiles[role];
  const org_id = randomUUID(), user_id = randomUUID(), owner = randomUUID();
  const project_id = randomUUID(), space_id = randomUUID();
  await db.insert(schema.orgs).values({ id: org_id, name: 'Shipping', slug: 'shipping-' + role });
  for (const [id, name] of [[owner, 'owner'], [user_id, role]]) {
    await db.insert(schema.users).values({ id, name, email: id + '@example.test' });
    await db.insert(schema.orgMembers).values({ id: randomUUID(), org_id, user_id: id, role: name, is_active: true });
  }
  await db.insert(schema.projects).values({ id: project_id, org_id, name: 'Orders', prefix: 'ORD',
    lead_id: owner, task_counter: size.tasks + 1 });
  await db.insert(schema.spaces).values({ id: space_id, org_id, name: 'orders', created_by: owner });
  await db.insert(schema.spaceMembers).values({ id: randomUUID(), space_id, user_id });
  const hidden = randomUUID();
  await db.insert(schema.tasks).values({ id: hidden, org_id, project_id, number: size.tasks + 1,
    title: 'Restricted shipment', created_by: owner, metadata: { visibility: 'restricted' } });
  const ids = Array.from({ length: size.tasks }, () => randomUUID());
  const day = Date.parse(process.env.FIXTURE_DAY);
  const dates = i => ({ created_at: new Date(day - i * 1000), updated_at: new Date(day - i * 1000) });
  await insertRows(schema.tasks, size.tasks, i => ({ id: ids[i], org_id, project_id, number: i + 1,
    ...dates(i), parent_task_id: role === 'guest' ? hidden : null,
    title: 'Parcel ' + i, status: 'todo', priority: 'p1', assignee_id: user_id, created_by: owner }));
  const messages = Array.from({ length: size.messages }, () => randomUUID());
  await insertRows(schema.messages, size.messages, i => ({ id: messages[i], org_id, user_id: owner, space_id,
    ...dates(i), content: 'Parcel update ' + i + ' @' + role + ' ' + user_id }));
  await insertRows(schema.taskActivity, size.history, i => ({ id: randomUUID(), org_id, user_id,
    created_at: new Date(day - i * 1000),
    task_id: ids[i % ids.length], action: 'status_changed', field: 'status', old_value: 'backlog', new_value: 'todo' }));
  await installApps(org_id, owner, size.apps - grantGroups(size.apps).length);
  const drive_id = randomUUID(), document_id = randomUUID();
  if (role !== 'guest') {
    await db.insert(drives).values({ id: drive_id, org_id, name: 'My drive', kind: 'personal',
      owner_user_id: user_id, created_by: user_id });
    await db.insert(driveMembers).values({ id: randomUUID(), org_id, drive_id, principal_type: 'user',
      principal_id: user_id, role: 'full' });
    await db.insert(documents).values({ id: document_id, org_id, drive_id, title: 'Parcel 42', ...dates(0),
      created_by: user_id, content_text: 'Shipping checklist', content_json: { type: 'doc', content: [
        { type: 'paragraph', attrs:{ id:'shipping-checklist' }, content: [{ type: 'text', text: 'Shipping checklist' }] },
      ] } });
  }
  const visible = await db.select({ id: schema.tasks.id }).from(schema.tasks)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.tasks.project_id))
    .where(and(eq(schema.tasks.org_id, org_id), eq(schema.projects.org_id, org_id), visibleTaskCondition(user_id)));
  const allowed = new Set(visible.map(t => t.id));
  if (allowed.has(hidden) || !ids.every(id => allowed.has(id))) throw Error('Web task visibility mismatch');
  return { org_id, user_id, project_id, task_id: ids[0], space_id, document_id, drive_id,
    assigned: ids.slice(0, 50), hidden, messages: messages.slice(0, 5), owner, role, day, firstWrite:size.tasks+2 };
}

export async function credentials({ org_id, user_id, role }, round) {
  sequence = 1000000 + round * 100;
  const client_id = randomUUID();
  await db.insert(schema.oauthClients).values({ client_id, client_name: 'Shipping', redirect_uris: ['http://localhost/callback'] });
  async function issue(scopes) {
    const id = randomUUID();
    await db.insert(schema.oauthGrants).values({ id, org_id, user_id, client_id, app_name: 'Shipping',
      connector_profile: oauth.profileForScopes(scopes), scopes });
    return (await oauth.issueTokensForGrant(id, org_id, user_id, client_id, oauth.metadataUrls().resource, scopes)).access_token;
  }
  const guest = ['read:workspace','read:messages','read:tasks'];
  const broad = role === 'guest' ? guest : [...oauth.REMOTE_MCP_SCOPES];
  const tokens = {
    legacy: await issue(broad),
    read: await issue(role === 'guest' ? guest : [...oauth.REMOTE_MCP_DEFAULT_READ_SCOPES]),
    group: await issue(['read:tasks', 'write:tasks']),
    personal: (await issuePersonalMcpToken({ orgId: org_id, userId: user_id, createdBy: user_id,
      name: 'Shipping', scopes: broad })).raw,
  };
  Object.defineProperty(tokens,'moduleViewer',{value:role === 'guest' ?
    await issue([...guest,'read:modules']) : tokens.legacy});
  return tokens;
}

// Restore the same synthetic last-use state before each untimed block opener.
// Keep grants, token lifetime, scopes and the actual authentication path intact.
export async function prepareBlock(orgId,tokens,profile) {
  const table=profile==='legacy'?schema.oauthAccessTokens:schema.mcpTokens;
  const identity=profile==='legacy'
    ? eq(table.token_hash,oauth.sha256(tokens.legacy))
    : eq(table.id,tokens.fixtureIds[profile]);
  const result=await db.update(table).set({last_used_at:null}).where(and(eq(table.org_id,orgId),identity));
  if (result.rowCount!==1) throw Error('Credential setup');
}

export async function employee({ org_id, user_id }, slug='courier', hash=null) {
  const id = randomUUID(), agent = randomUUID();
  await db.insert(schema.users).values({ id: agent, kind: 'agent', name: 'Courier', email: agent + '@example.test' });
  await db.insert(schema.orgMembers).values({ org_id, user_id: agent, role: 'member', is_active: true });
  await db.insert(schema.agentEmployees).values({ id, org_id, user_id: agent, name: 'Courier',
    slug, mcp_token_hash:hash, role: 'custom', system_prompt: 'Test', trust_level: 'standard',
    is_byoa: true, is_active: true, created_by: user_id });
  if (!hash) return issueEmployeeToken(org_id, id);
}

// Historical rows have no corresponding first-class token. Prepare hashes outside the quota.
export async function historical(ids) {
  const tokens = {};
  for (let i=0; i<profiles[ids.role].gateways; i++) {
    const index = i - (profiles[ids.role].gateways - 2);
    const raw = index === 1 ? oauth.randomToken('deft_oat') : randomBytes(32).toString('base64url');
    await employee(ids,'historical-'+i,await bcrypt.hash(raw,10));
    if (index >= 0) tokens[index ? 'gatewayOAuth' : 'gateway'] = raw;
  }
  return tokens;
}
