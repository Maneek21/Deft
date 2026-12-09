import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, projects, users } from '@deft/db/schema';
import { executeActionDirect } from '../../src/lib/agent-actions.js';
import { db, closeDb } from '../../src/lib/db.js';
import { createModuleRecord, humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #761: Defty's proposal
// "create a task and link it to the Acme Hosting record" waiting in a
// person's Inbox, exactly as Defty's chat leaves it (one create_task action
// with link_record). No AI model runs; the proposal goes through the same
// executeActionDirect path Defty's chat uses. Every person, App and record
// here is invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_TASK_LINK_FIXTURE_PATH;
if (!output) throw new Error('DEFT_TASK_LINK_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const projectId = randomUUID();
  const slug = 'vendor-tracker';
  const password = 'defty-task-link-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = { id: ownerId, name: 'Lena Ortiz', email: `lena-${ownerId}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Northwind Supplies', slug: `northwind-supplies-${orgId}`, timezone: 'UTC' });
  await db.insert(users).values({ id: ownerId, name: person.name, email: person.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ownerId, role: 'owner' as const });
  await db.insert(onboardingState).values({ user_id: ownerId, completed: true });
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Operations', prefix: 'OPS', lead_id: ownerId });

  const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installation = await installModuleFromManifest(owner, {
    schema_version: '1',
    id: 'test.evidence.vendor-tracker',
    slug,
    version: '1.0.0',
    name: 'Vendor tracker',
    collections: [{
      key: 'vendors',
      name: 'Vendors',
      singular_name: 'Vendor',
      fields: [
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'service', label: 'Service', type: 'text' },
      ],
      search: { title_field: 'name', fields: ['name', 'service'] },
      views: [{ key: 'all', name: 'All vendors', type: 'table', fields: ['name', 'service'] }],
    }],
  }, { source: 'sideloaded' });
  // Open to Defty for writes, so it may propose a link at all.
  await updateModuleInstallation(owner, slug, { agent_access: 'write' });
  const record = async (name: string, service: string) => (await createModuleRecord(owner, {
    module_id: installation.module_id, collection_key: 'vendors', data: { name, service }, relations: {},
    expected_manifest_digest: installation.manifest_digest, idempotency_key: `evidence-${name}`,
  })).record!;
  const acme = await record('Acme Hosting', 'Web hosting');
  await record('Brightline Couriers', 'Deliveries');

  // Defty's proposal in Lena's name, waiting for her approval.
  const title = 'Call Acme Hosting about the renewal';
  const proposed = await executeActionDirect('create_task', {
    title, project_name: 'Operations', link_record: acme.resource_id,
  }, orgId, ownerId, null, 'quick', { source: 'agent_chat', forceApproval: true });
  if (!proposed.requiresApproval || !proposed.actionId) throw new Error(`Defty's proposal was not queued for approval: ${JSON.stringify(proposed).slice(0, 400)}`);

  await writeFile(output, JSON.stringify({
    orgId,
    password,
    person,
    slug,
    collectionKey: 'vendors',
    appName: 'Vendor tracker',
    projectId,
    prefix: 'OPS',
    record: { id: acme.id, resourceId: acme.resource_id, title: 'Acme Hosting' },
    otherRecordTitle: 'Brightline Couriers',
    taskTitle: title,
    actionId: proposed.actionId,
  }, null, 2));
  console.log('Synthetic Defty task-link evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
