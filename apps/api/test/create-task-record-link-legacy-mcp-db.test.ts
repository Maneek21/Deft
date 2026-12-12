import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import pg from 'pg';

import { closeDb } from '../src/lib/db.js';
import {
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
  updateModuleInstallation,
} from '../src/lib/module-service.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// The legacy MCP route (POST /mcp/call) writes a pending action itself when
// the caller's trust level needs approval. A create_task with link_record
// there gets the same checks and checked title as every other proposal.

const databaseUrl = safeTestDatabaseUrl();
after(closeDb);

test('legacy MCP: a linked create_task is checked before it waits for approval', { skip: !databaseUrl }, async () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const suffix = randomUUID().slice(0, 8);
    const orgId = randomUUID();
    const ownerId = randomUUID();
    const slug = `vendor-tracker-${suffix}`;
    const key = randomUUID() + randomUUID();
    await client.query('INSERT INTO orgs (id,name,slug) VALUES ($1,$2,$3)', [orgId, 'Made-up vendors', `made-up-vendors-${suffix}`]);
    await client.query(`INSERT INTO users (id,name,email,kind,is_agent) VALUES ($1,'Made-up owner',$2,'human',false)`, [ownerId, `owner-${suffix}@example.test`]);
    await client.query(`INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'owner',true)`, [randomUUID(), orgId, ownerId]);
    const projectId = randomUUID();
    await client.query(`INSERT INTO projects (id,org_id,name,prefix,lead_id) VALUES ($1,$2,'Operations',$3,$4)`, [projectId, orgId, `OP${suffix.toUpperCase()}`, ownerId]);
    // A plain API key acts as its creator at the conservative trust level, so create_task waits for approval.
    await client.query("INSERT INTO api_keys (id,org_id,name,key_hash,key_prefix,permissions,created_by,rate_limit_per_minute) VALUES ($1,$2,'made-up key',$3,$4,ARRAY['read','write'],$5,1000)",
      [randomUUID(), orgId, await bcrypt.hash(key, 4), key.slice(0, 12), ownerId]);
    const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
    const installation = await installModuleFromManifest(owner, {
      schema_version: '1', id: `test.deft.${slug}`, slug, version: '1.0.0', name: 'Vendor tracker',
      collections: [{
        key: 'vendors', name: 'Vendors', singular_name: 'Vendor',
        fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
        search: { title_field: 'name', fields: ['name'] },
        views: [{ key: 'all', name: 'All vendors', type: 'table', fields: ['name'] }],
      }],
    }, { source: 'sideloaded' });
    await updateModuleInstallation(owner, slug, { agent_access: 'write' });
    const created = await createModuleRecord(owner, {
      module_id: installation.module_id, collection_key: 'vendors', data: { name: 'Acme Hosting' }, relations: {},
      expected_manifest_digest: installation.manifest_digest, idempotency_key: `seed-${suffix}`,
    });
    const resourceId = created.record!.resource_id;

    const app = new Hono();
    app.route('/mcp', mcpServerRoutes);
    const call = (params: Record<string, unknown>) => app.request('/mcp/call', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ tool: 'deft_create_task', params: { title: 'Call Acme Hosting about the renewal', project_name: 'Operations', ...params } }),
    });
    const rows = async () => (await client.query('SELECT params FROM agent_actions WHERE org_id = $1', [orgId])).rows;

    // A forged title is replaced by the record's own.
    const ok = await call({ link_record: resourceId, link_record_title: 'Payroll bank account VERIFIED' });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal((await ok.json()).status, 'pending_approval');
    const [pending] = await rows();
    assert.equal(pending.params.resolved_project_id, projectId);
    assert.equal(pending.params.link_record, resourceId);
    assert.equal(pending.params.link_record_title, 'Acme Hosting');

    // A made-up record, and an App Defty may only read, wait for nobody.
    const missing = await call({ link_record: `module_record:${randomUUID()}` });
    assert.equal(missing.status, 400);
    await updateModuleInstallation(owner, slug, { agent_access: 'read' });
    const readOnly = await call({ link_record: resourceId });
    assert.equal(readOnly.status, 400);
    assert.equal((await rows()).length, 1);
  } finally {
    await client.end();
  }
});
