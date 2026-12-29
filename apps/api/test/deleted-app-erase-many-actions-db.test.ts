/**
 * The erase finds the agents' actions of an app by the id of the record
 * (endProposals in lib/deleted-app-erase.ts), also with many of both.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/deleted-app-erase-many-actions-db.test.ts
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { eraseDeletedApp } from '../src/lib/deleted-app-erase.js';
import { humanModuleActor, installModuleFromManifest } from '../src/lib/module-service.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const opts = { skip: !safeTestDatabaseUrl() && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
// As with more records than fit into the memory of a query: PostgreSQL looks them up one by one.
process.env.PGOPTIONS = '-c work_mem=64kB';
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string;
const q = async (query: ReturnType<typeof sql>) => (await db.execute(query)).rows as Array<Record<string, any>>;

before(async () => {
  if (opts.skip) return;
  ws = await createAgentAccessWorkspace('Many');
  owner = await ws.person('Owner', 'owner');
});
after(async () => {
  if (ws) await dropWorkspace(ws.orgId, [owner]);
  await closeDb();
});

test('30,000 records and 5,000 actions that still hold values stay within the time of a statement', opts, async () => {
  const app = await installModuleFromManifest(humanModuleActor({ orgId: ws.orgId, userId: owner, role: 'owner', source: 'rest' }), {
    schema_version: '1', id: 'test.many', slug: 'many', version: '1.0.0', name: 'Many',
    collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], search: { title_field: 'name', fields: ['name'] } }],
  }, { source: 'sideloaded' });
  await q(sql`INSERT INTO module_records (id, org_id, installation_id, collection_key, data, search_title, validated_version_id, created_by_actor_type, created_by_actor_id, updated_by_actor_type, updated_by_actor_id)
    SELECT ${`${app.id}:`} || n, ${ws.orgId}, ${app.id}, 'rows', '{"name":"Row"}', 'Row', ${app.active_version_id}, 'human', ${owner}, 'human', ${owner} FROM generate_series(1, 30000) n`);
  await q(sql`ANALYZE module_records`);
  await q(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_status, approval_tier, executed_at)
    SELECT ${`${app.id}:a`} || n, ${ws.orgId}, ${owner}, (ARRAY['module_record_update', 'module_record_task_link'])[n % 2 + 1],
      CASE n % 2 WHEN 0 THEN jsonb_build_object('record_id', ${`${app.id}:`} || 25000 + n, 'patch', '{"name":"Value"}'::jsonb)
        ELSE jsonb_build_object('resource_id', ${`module_record:${app.id}:`} || 25000 + n, 'task_identifier', 'T-1', 'idempotency_key', 'Value') END, 'rejected', 'full', now()
    FROM generate_series(1, 5000) n`);
  // Without the prefix it names no record.
  await q(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_status, approval_tier, executed_at)
    VALUES (${`${app.id}:odd`}, ${ws.orgId}, ${owner}, 'module_record_task_link', ${JSON.stringify({ resource_id: `${app.id}:1`, idempotency_key: 'Value' })}::jsonb, 'rejected', 'full', now())`);
  await q(sql`UPDATE module_installations SET is_deleted = true, deleted_at = now() - interval '40 days', deleted_by_actor_type = 'human', deleted_by_actor_id = ${owner},
    is_enabled = false, disabled_at = now() WHERE id = ${app.id}`);

  const start = Date.now();
  assert.equal(await eraseDeletedApp({ id: app.id, org_id: ws.orgId }), true);
  console.log(`erased in ${Date.now() - start} ms`);
  assert.deepEqual((await q(sql`SELECT id FROM agent_actions WHERE org_id = ${ws.orgId} AND params::text LIKE '%Value%'`)).map(({ id }) => id), [`${app.id}:odd`]);
});
