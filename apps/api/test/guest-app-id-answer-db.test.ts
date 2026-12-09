// A guest who asks for a workspace App, or an App record, by its id gets the
// same answer whether that App or record exists or not: 404 "App not found".
// Guests cannot open workspace Apps at all; the answer must not tell them
// which ids are real.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test as nodeTest } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

import { formatModuleRecordResourceId } from '@deft/shared/modules';
import { RESOURCE_CONTRACT_VERSIONS } from '@deft/shared/resources';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const test = url ? nodeTest : nodeTest.skip;
const suffix = randomUUID();
const ORG_ID = `guest-app-id-org-${suffix}`;
const OWNER_ID = `guest-app-id-owner-${suffix}`;
const GUEST_ID = `guest-app-id-guest-${suffix}`;
const MEMBER_ID = `guest-app-id-member-${suffix}`;
const NOT_FOUND = { status: 404, code: 'MODULE_NOT_FOUND', error: 'App not found' };

let moduleService: typeof import('../src/lib/module-service.js');
let dbModule: typeof import('../src/lib/db.js');

let installationId = '';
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
    for (const table of ['cross_references', 'tasks', 'projects', 'module_saved_views', 'module_mutation_receipts',
      'module_records', 'module_versions', 'module_installations', 'audit_log', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_ID]);
    }
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[OWNER_ID, GUEST_ID, MEMBER_ID]]);
    await client.query('DELETE FROM orgs WHERE id = $1', [ORG_ID]);
  });
}

let routes: typeof import('../src/routes/modules.js');

/** The module routes, signed in as one person. */
function signedIn(userId: string, role: 'owner' | 'member' | 'guest'): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: `${userId}@example.test`, name: role, role } as never);
    await next();
  });
  app.route('/api/modules', routes.moduleRoutes);
  return app;
}

/** The answer to a request, without anything that differs per request. */
async function answer(response: Response) {
  const body = await response.json() as { error?: string; code?: string };
  return { status: response.status, code: body.code, error: body.error };
}

/** The error a service call throws, reduced to what a caller sees. */
async function failure(call: () => Promise<unknown>) {
  try {
    await call();
  } catch (error) {
    const e = error as { status?: number; code?: string; message?: string };
    return { status: e.status, code: e.code, error: e.message };
  }
  return { status: 200, code: undefined, error: undefined };
}

function ref(installation: string, record: string) {
  return {
    schema_version: RESOURCE_CONTRACT_VERSIONS.ref,
    provider: { kind: 'module' as const, provider_instance_id: installation },
    resource_type: 'contacts',
    resource_id: record,
  };
}

before(async () => {
  if (!url) return;
  moduleService = await import('../src/lib/module-service.js');
  dbModule = await import('../src/lib/db.js');
  routes = await import('../src/routes/modules.js');

  await cleanup().catch(() => undefined);
  await withClient(async (client) => {
    await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [ORG_ID, 'Juniper Row Studio', `juniper-${suffix.slice(0, 12)}`]);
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
  installationId = installation.id;
  manifestDigest = installation.manifest_digest;
  const created = await moduleService.createModuleRecord(owner, {
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    data: { name: `Lena Holt ${suffix.slice(0, 8)}` },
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

test('over the web, a guest gets the same 404 for a real App or record as for a made-up one', async () => {
  const guest = signedIn(GUEST_ID, 'guest');
  const missingRecord = randomUUID();
  const pairs: Array<[string, string, RequestInit?]> = [
    ['/api/modules/contacts', '/api/modules/no-such-app'],
    ['/api/modules/contacts/records?collection_key=contacts', '/api/modules/no-such-app/records?collection_key=contacts'],
    [`/api/modules/contacts/records/${recordId}`, `/api/modules/contacts/records/${missingRecord}`],
    [`/api/modules/contacts/records/${recordId}`, `/api/modules/no-such-app/records/${recordId}`],
    [`/api/modules/contacts/records/${recordId}/relations`, `/api/modules/no-such-app/records/${missingRecord}/relations`],
    ['/api/modules/contacts/saved-views', '/api/modules/no-such-app/saved-views'],
    ['/api/modules/contacts/references?collection_key=contacts', '/api/modules/no-such-app/references?collection_key=contacts'],
    ['/api/modules/contacts', '/api/modules/no-such-app', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    }],
    ['/api/modules/bundled/contacts/install', '/api/modules/bundled/no-such-app/install', { method: 'POST' }],
    ['/api/modules/bundled/contacts/update', '/api/modules/bundled/no-such-app/update', { method: 'POST' }],
    [`/api/modules/contacts/records/${recordId}`, `/api/modules/no-such-app/records/${missingRecord}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ patch: { name: 'Changed' }, expected_revision: 1, expected_manifest_digest: manifestDigest }),
    }],
  ];
  for (const [real, madeUp, init] of pairs) {
    const realAnswer = await answer(await guest.request(real, init));
    const madeUpAnswer = await answer(await guest.request(madeUp, init));
    assert.deepEqual(realAnswer, NOT_FOUND, `${init?.method ?? 'GET'} ${real}`);
    assert.deepEqual(madeUpAnswer, NOT_FOUND, `${init?.method ?? 'GET'} ${madeUp}`);
  }

  // A workspace member still reads the App and its record.
  const member = signedIn(MEMBER_ID, 'member');
  assert.equal((await member.request('/api/modules/contacts')).status, 200);
  assert.equal((await member.request(`/api/modules/contacts/records/${recordId}`)).status, 200);
  // The App list is unchanged for guests: still refused outright.
  assert.equal((await guest.request('/api/modules')).status, 403);
});

test('a guest, a guest\'s assistant and Defty for a guest get the same 404 by any App or record id', async () => {
  const guests = [
    moduleService.humanModuleActor({ orgId: ORG_ID, userId: GUEST_ID, role: 'guest' }),
    moduleService.humanModuleActor({
      orgId: ORG_ID, userId: GUEST_ID, role: 'guest', source: 'mcp', scopes: ['read:modules', 'write:modules'],
    }),
    moduleService.deftyModuleActor({ orgId: ORG_ID, userId: GUEST_ID, role: 'guest' }),
  ];
  const missingRecord = randomUUID();
  const missingInstallation = randomUUID();
  const { db } = dbModule;
  for (const actor of guests) {
    const label = `${actor.kind}/${actor.source}`;
    const calls: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ['App by module id',
        () => moduleService.getModuleInstallation(actor, { moduleId: 'com.deft.contacts' }),
        () => moduleService.getModuleInstallation(actor, { moduleId: 'com.example.not-installed' })],
      ['record by id',
        () => moduleService.getModuleRecord(actor, recordId),
        () => moduleService.getModuleRecord(actor, missingRecord)],
      ['record relations',
        () => moduleService.getModuleRecordRelations(actor, recordId),
        () => moduleService.getModuleRecordRelations(actor, missingRecord)],
      ['record fields by reference',
        () => moduleService.readModuleRecordScalarFields(actor, ref(installationId, recordId), ['name']),
        () => moduleService.readModuleRecordScalarFields(actor, ref(missingInstallation, missingRecord), ['name'])],
      ['relation endpoint',
        () => moduleService.resolveModuleRelationEndpointWithExecutor(db, actor, ref(installationId, recordId), 'read'),
        () => moduleService.resolveModuleRelationEndpointWithExecutor(db, actor, ref(missingInstallation, recordId), 'read')],
      ['App history',
        () => moduleService.assertModuleAuditReadAccess(actor, 'module_installation', installationId),
        () => moduleService.assertModuleAuditReadAccess(actor, 'module_installation', missingInstallation)],
      ['record history',
        () => moduleService.assertModuleAuditReadAccess(actor, 'module_record', formatModuleRecordResourceId(recordId)),
        () => moduleService.assertModuleAuditReadAccess(actor, 'module_record', formatModuleRecordResourceId(missingRecord))],
      ['record update check',
        () => moduleService.preflightModuleMutationWithExecutor(db, actor, 'module_record_update', {
          record_id: recordId, expected_revision: 1, expected_manifest_digest: manifestDigest, patch: { name: 'x' },
        } as never),
        () => moduleService.preflightModuleMutationWithExecutor(db, actor, 'module_record_update', {
          record_id: missingRecord, expected_revision: 1, expected_manifest_digest: manifestDigest, patch: { name: 'x' },
        } as never)],
      ['record update',
        () => moduleService.updateModuleRecord(actor, {
          record_id: recordId, expected_revision: 1, expected_manifest_digest: manifestDigest, patch: { name: 'x' },
        } as never),
        () => moduleService.updateModuleRecord(actor, {
          record_id: missingRecord, expected_revision: 1, expected_manifest_digest: manifestDigest, patch: { name: 'x' },
        } as never)],
      ['record archive',
        () => moduleService.archiveModuleRecord(actor, {
          record_id: recordId, expected_revision: 1, expected_manifest_digest: manifestDigest,
        } as never),
        () => moduleService.archiveModuleRecord(actor, {
          record_id: missingRecord, expected_revision: 1, expected_manifest_digest: manifestDigest,
        } as never)],
    ];
    for (const [name, real, madeUp] of calls) {
      assert.deepEqual(await failure(real), NOT_FOUND, `${label}: ${name}, real id`);
      assert.deepEqual(await failure(madeUp), NOT_FOUND, `${label}: ${name}, made-up id`);
    }
  }

  // Nothing changed: the record is as the owner left it.
  const owner = moduleService.humanModuleActor({ orgId: ORG_ID, userId: OWNER_ID, role: 'owner' });
  const record = await moduleService.getModuleRecord(owner, recordId);
  assert.equal(record.revision, 1);
  assert.match(String((record.data as Record<string, unknown>).name), /^Lena Holt /);
});

test('a guest linking a task they can see, retrying a change, or installing a bundled App gets the same 404', async () => {
  const taskLinks = await import('../src/lib/module-task-links.js');
  const owner = moduleService.humanModuleActor({ orgId: ORG_ID, userId: OWNER_ID, role: 'owner' });
  const member = moduleService.humanModuleActor({ orgId: ORG_ID, userId: MEMBER_ID, role: 'member' });
  const guests = [
    moduleService.humanModuleActor({ orgId: ORG_ID, userId: GUEST_ID, role: 'guest' }),
    moduleService.humanModuleActor({
      orgId: ORG_ID, userId: GUEST_ID, role: 'guest', source: 'mcp',
      scopes: ['read:modules', 'write:modules', 'read:tasks', 'write:tasks'],
    }),
  ];
  // A task the guest can see: it is assigned to them.
  const projectId = `guest-app-id-project-${suffix}`;
  const taskId = `guest-app-id-task-${suffix}`;
  await withClient(async (client) => {
    await client.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, 'Field work', $3, $4)`,
      [projectId, ORG_ID, `GA${suffix.slice(0, 6).toUpperCase()}`, OWNER_ID],
    );
    await client.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by, assignee_id)
       VALUES ($1, $2, $3, 1, 'Call the supplier', 'todo', 'p2', $4, $5)`,
      [taskId, ORG_ID, projectId, OWNER_ID, GUEST_ID],
    );
  });
  // A member changes a second record with an idempotency key, and is later a guest.
  const second = await moduleService.createModuleRecord(owner, {
    module_id: 'com.deft.contacts', collection_key: 'contacts', data: { name: `Mira Dunn ${suffix.slice(0, 8)}` },
    relations: {}, expected_manifest_digest: manifestDigest, idempotency_key: `second-${suffix}`,
  });
  const secondId = second.record!.id;
  const update = {
    record_id: secondId, expected_revision: 1, expected_manifest_digest: manifestDigest,
    patch: { name: `Mira Dunn-Price ${suffix.slice(0, 8)}` }, idempotency_key: `member-change-${suffix}`,
  };
  await moduleService.updateModuleRecord(member, update as never);
  const demoted = moduleService.humanModuleActor({ orgId: ORG_ID, userId: MEMBER_ID, role: 'guest' });
  assert.deepEqual(await failure(() => moduleService.updateModuleRecord(demoted, update as never)), NOT_FOUND);
  assert.deepEqual(
    await failure(() => moduleService.updateModuleRecord(demoted, { ...update, record_id: randomUUID() } as never)),
    NOT_FOUND,
  );
  assert.deepEqual(
    await failure(() => moduleService.archiveModuleRecord(demoted, {
      record_id: secondId, expected_revision: 2, expected_manifest_digest: manifestDigest, idempotency_key: update.idempotency_key,
    } as never)),
    NOT_FOUND,
  );

  const missingRecord = randomUUID();
  for (const actor of guests) {
    const label = `${actor.kind}/${actor.source}`;
    const calls: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ['link a record to the task',
        () => taskLinks.linkModuleRecordToTask(actor, taskId, formatModuleRecordResourceId(recordId)),
        () => taskLinks.linkModuleRecordToTask(actor, taskId, formatModuleRecordResourceId(missingRecord))],
      ['unlink a record from the task',
        () => taskLinks.unlinkModuleRecordFromTask(actor, taskId, recordId),
        () => taskLinks.unlinkModuleRecordFromTask(actor, taskId, missingRecord)],
      ['install a bundled App',
        () => moduleService.installBundledModule(actor, 'contacts'),
        () => moduleService.installBundledModule(actor, 'no-such-app')],
      ['update a bundled App',
        () => moduleService.updateBundledModule(actor, 'contacts'),
        () => moduleService.updateBundledModule(actor, 'no-such-app')],
    ];
    for (const [name, real, madeUp] of calls) {
      assert.deepEqual(await failure(real), NOT_FOUND, `${label}: ${name}, real id`);
      assert.deepEqual(await failure(madeUp), NOT_FOUND, `${label}: ${name}, made-up id`);
    }
  }

  // Nothing changed: no link, and the second record keeps the member's change.
  const links = await withClient(async (client) => (await client.query(
    'SELECT count(*)::int AS n FROM cross_references WHERE org_id = $1', [ORG_ID])).rows[0].n as number);
  assert.equal(links, 0);
  const after = await moduleService.getModuleRecord(owner, secondId);
  assert.equal(after.revision, 2);
});
