// A paused plan step that changes an App record is checked again when the plan
// resumes. If the person who resumes it is now a guest, the answer is the same
// 404 "App not found" whether the step's record exists or not.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test as nodeTest } from 'node:test';
import pg from 'pg';

import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const test = url ? nodeTest : nodeTest.skip;
const suffix = randomUUID();
const ORG_ID = `guest-plan-replay-org-${suffix}`;
const OWNER_ID = `guest-plan-replay-owner-${suffix}`;
const GUEST_ID = `guest-plan-replay-guest-${suffix}`;
const MEMBER_ID = `guest-plan-replay-member-${suffix}`;
const NOT_FOUND = { status: 404, code: 'MODULE_NOT_FOUND', error: 'App not found' };

let moduleService: typeof import('../src/lib/module-service.js');
let agentActions: typeof import('../src/lib/agent-actions.js');
let dbModule: typeof import('../src/lib/db.js');

let recordId = '';
let manifestDigest = '';

async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function cleanup(): Promise<void> {
  await withClient(async (client) => {
    for (const table of ['module_mutation_receipts', 'module_records', 'module_versions', 'module_installations',
      'audit_log', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_ID]);
    }
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[OWNER_ID, GUEST_ID, MEMBER_ID]]);
    await client.query('DELETE FROM orgs WHERE id = $1', [ORG_ID]);
  });
}

/** The error a call throws, reduced to what the plan's step error shows. */
async function failure(call: () => Promise<unknown>) {
  try {
    await call();
  } catch (error) {
    const e = error as { status?: number; code?: string; message?: string };
    return { status: e.status, code: e.code, error: e.message };
  }
  return { status: 200, code: undefined, error: undefined };
}

function update(record: string) {
  return {
    record_id: record,
    expected_revision: 1,
    expected_manifest_digest: manifestDigest,
    patch: { name: 'Lena Holt (moved)' },
    idempotency_key: `plan-step-${suffix}`,
  };
}

function archive(record: string) {
  return {
    record_id: record,
    expected_revision: 1,
    expected_manifest_digest: manifestDigest,
    idempotency_key: `plan-step-archive-${suffix}`,
  };
}

function resume(userId: string, action: string, input: Record<string, unknown>) {
  return agentActions.preflightPlanActionInput(action, input, ORG_ID, userId, undefined, { replay: true });
}

before(async () => {
  if (!url) return;
  moduleService = await import('../src/lib/module-service.js');
  agentActions = await import('../src/lib/agent-actions.js');
  dbModule = await import('../src/lib/db.js');

  await cleanup().catch(() => undefined);
  await withClient(async (client) => {
    await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [ORG_ID, 'Juniper Row Studio', `juniper-plan-${suffix.slice(0, 12)}`]);
    await client.query(
      `INSERT INTO users (id, email, name, email_verified)
       VALUES ($1, $2, 'Rosa Lind', true), ($3, $4, 'Theo Marsh', true), ($5, $6, 'Ada Fenn', true)`,
      [OWNER_ID, `rosa-${suffix}@example.test`, GUEST_ID, `theo-${suffix}@example.test`, MEMBER_ID, `ada-${suffix}@example.test`],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES ($1, $2, $3, 'owner', true), ($4, $2, $5, 'guest', true), ($6, $2, $7, 'member', true)`,
      [randomUUID(), ORG_ID, OWNER_ID, randomUUID(), GUEST_ID, randomUUID(), MEMBER_ID],
    );
  });
  const owner = moduleService.humanModuleActor({ orgId: ORG_ID, userId: OWNER_ID, role: 'owner' });
  const installation = await moduleService.installBundledModule(owner, 'contacts');
  manifestDigest = installation.manifest_digest;
  const created = await moduleService.createModuleRecord(owner, {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    data: { name: 'Lena Holt' },
    relations: {},
    expected_manifest_digest: manifestDigest,
    idempotency_key: `seed-${suffix}`,
  });
  recordId = created.record!.id;
});

after(async () => {
  if (!url) return;
  await cleanup();
  await dbModule.closeDb();
});

test('a guest resuming a plan step gets the same 404 for a real record as for a made-up one', async () => {
  const madeUp = randomUUID();
  for (const [action, input] of [['module_record_update', update], ['module_record_archive', archive]] as const) {
    assert.deepEqual(await failure(() => resume(GUEST_ID, action, input(recordId))), NOT_FOUND, `${action}: real record`);
    assert.deepEqual(await failure(() => resume(GUEST_ID, action, input(madeUp))), NOT_FOUND, `${action}: made-up record`);
  }

  // Nothing changed the record.
  const [row] = await withClient((client) => client.query(
    'SELECT revision, is_deleted FROM module_records WHERE id = $1', [recordId],
  ).then((result) => result.rows));
  assert.equal(row.revision, 1);
  assert.equal(row.is_deleted, false);
});

test('a member resuming the same plan step is checked as before', async () => {
  // Defty's access to this App is off by default, so the member's real step
  // stops at that check, and a made-up record is still "Record not found".
  assert.deepEqual(
    await failure(() => resume(MEMBER_ID, 'module_record_update', update(recordId))),
    { status: 403, code: 'MODULE_ACCESS_DENIED', error: 'Agent access is not turned on for this app' },
  );
  assert.deepEqual(
    await failure(() => resume(MEMBER_ID, 'module_record_update', update(randomUUID()))),
    { status: undefined, code: undefined, error: 'Record not found' },
  );
});
