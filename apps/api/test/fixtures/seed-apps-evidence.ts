import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { agentActions, agentEmployees, onboardingState, orgMembers, orgs, projects, tasks, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import {
  createModuleRecord,
  humanModuleActor,
  installModuleFromManifest,
  updateModuleInstallation,
} from '../../src/lib/module-service.js';
import { linkModuleRecordToTask } from '../../src/lib/module-task-links.js';
import { MODULE_MCP_WRITE_TOOLS } from '../../src/lib/mcp-tools/modules.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the browser evidence run of the App
// board, status rules and Task-side App links. Every person, company and
// record here is invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_APPS_FIXTURE_PATH;
if (!output) throw new Error('DEFT_APPS_FIXTURE_PATH is required');

const pad = (value: number) => String(value).padStart(2, '0');

try {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const assigneeId = randomUUID();
  const guestId = randomUUID();
  const agentUserId = randomUUID();
  const employeeId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const slug = 'release-desk';
  const moduleId = 'test.evidence.release-desk';
  const password = 'apps-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);

  await db.insert(orgs).values({
    id: orgId,
    name: 'Harbour Works',
    slug: `harbour-works-${orgId}`,
    timezone: 'UTC',
    settings: { onboarding_completed: true },
  });
  const people = [
    { id: ownerId, name: 'Asha Verma', email: `asha-${ownerId}@example.test`, role: 'owner' },
    { id: memberId, name: 'Cleo Park', email: `cleo-${memberId}@example.test`, role: 'member' },
    { id: assigneeId, name: 'Dev Malik', email: `dev-${assigneeId}@example.test`, role: 'member' },
    { id: guestId, name: 'Finn Okoro', email: `finn-${guestId}@example.test`, role: 'guest' },
  ] as const;
  await db.insert(users).values([
    ...people.map((person) => ({
      id: person.id,
      name: person.name,
      email: person.email,
      kind: 'human' as const,
      password_hash: passwordHash,
      email_verified: true,
    })),
    {
      id: agentUserId,
      name: 'Scout Agent',
      email: `scout-${agentUserId}@example.test`,
      kind: 'agent' as const,
      is_agent: true,
      agent_employee_id: employeeId,
    },
  ]);
  await db.insert(orgMembers).values([
    ...people.map((person) => ({ org_id: orgId, user_id: person.id, role: person.role })),
    { org_id: orgId, user_id: agentUserId, role: 'member' as const },
  ]);
  await db.insert(onboardingState).values(people.map((person) => ({ user_id: person.id, completed: true })));
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: orgId,
    user_id: agentUserId,
    name: 'Scout Agent',
    slug: `scout-${employeeId}`,
    role: 'custom',
    system_prompt: 'Synthetic offline agent for the App evidence run.',
    trust_level: 'conservative',
    created_by: ownerId,
    is_byoa: true,
    runtime_kind: 'custom_mcp',
  });

  const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner' });
  const member = humanModuleActor({ orgId, userId: memberId, role: 'member' });

  const installation = await installModuleFromManifest(owner, {
    schema_version: '1',
    id: moduleId,
    slug,
    version: '1.0.0',
    name: 'Release desk',
    collections: [
      {
        key: 'releases',
        name: 'Releases',
        singular_name: 'Release',
        fields: [
          { key: 'name', label: 'Name', type: 'text', required: true },
          {
            key: 'stage',
            label: 'Stage',
            type: 'single_select',
            options: [
              { value: 'planned', label: 'Planned' },
              { value: 'in_review', label: 'In review' },
              { value: 'shipped', label: 'Shipped' },
            ],
          },
          { key: 'release_owner', label: 'Release owner', type: 'member' },
          { key: 'release_on', label: 'Release date', type: 'date' },
          { key: 'review_at', label: 'Review meeting', type: 'datetime' },
          { key: 'shipped_on', label: 'Shipped on', type: 'date' },
          { key: 'notes', label: 'Notes', type: 'text' },
        ],
        search: { title_field: 'name', fields: ['name'] },
        views: [
          { key: 'all', name: 'All releases', type: 'table', fields: ['name', 'stage', 'release_owner', 'release_on'] },
          { key: 'board', name: 'Board', type: 'board', fields: ['name', 'release_owner'], group_by: 'stage' },
        ],
      },
      {
        key: 'vendors',
        name: 'Vendors',
        singular_name: 'Vendor',
        fields: [
          { key: 'name', label: 'Name', type: 'text', required: true },
          { key: 'renewal_on', label: 'Renewal date', type: 'date' },
        ],
        search: { title_field: 'name', fields: ['name'] },
        views: [{ key: 'all', name: 'All vendors', type: 'table', fields: ['name', 'renewal_on'] }],
      },
    ],
  }, { source: 'sideloaded' });
  await updateModuleInstallation(owner, slug, { agent_access: 'write' });
  const digest = installation.manifest_digest;

  // Everything is dated in the current month (UTC).
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
  const day = (value: number) => `${month}-${pad(value)}`;
  const create = async (collectionKey: string, data: Record<string, unknown>) => (await createModuleRecord(member, {
    module_id: moduleId,
    collection_key: collectionKey,
    data,
    expected_manifest_digest: digest,
    idempotency_key: randomUUID(),
  })).record!;

  const releases = {
    tide: await create('releases', { name: 'Tide table export', stage: 'planned', release_on: day(4), review_at: `${day(2)}T10:30:00.000Z` }),
    map: await create('releases', { name: 'Harbour map refresh', stage: 'planned', release_on: day(9), review_at: `${day(8)}T14:00:00.000Z` }),
    berth: await create('releases', { name: 'Berth booking form', stage: 'in_review', release_on: day(9), review_at: `${day(6)}T09:00:00.000Z` }),
    crane: await create('releases', { name: 'Crane schedule sync', stage: 'in_review', release_on: day(14), review_at: `${day(12)}T16:15:00.000Z` }),
    manifest: await create('releases', { name: 'Cargo manifest print view', stage: 'planned', release_on: day(18) }),
    pilot: await create('releases', { name: 'Pilot roster alerts', stage: 'shipped', release_on: day(22), shipped_on: day(22) }),
    weather: await create('releases', { name: 'Weather hold banner', stage: 'planned', release_on: day(26), review_at: `${day(24)}T11:00:00.000Z` }),
    undated: await create('releases', { name: 'Customs notice archive', stage: 'planned' }),
  };
  await create('vendors', { name: 'Northline Charts', renewal_on: day(11) });
  await create('vendors', { name: 'Saltmarsh Hosting', renewal_on: day(20) });

  // A task with two linked releases. The guest is its assignee, so the guest can open it.
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Harbour launch', prefix: 'HBR', lead_id: ownerId, task_counter: 8 });
  await db.insert(tasks).values({
    id: taskId,
    org_id: orgId,
    project_id: projectId,
    number: 7,
    title: 'Prepare release notes',
    status: 'todo',
    priority: 'p2',
    created_by: ownerId,
    assignee_id: guestId,
  });
  await linkModuleRecordToTask(member, taskId, releases.berth.resource_id);
  await linkModuleRecordToTask(member, taskId, releases.pilot.resource_id);

  // An agent proposes a record change; with conservative trust it waits for a person's approval.
  const proposal = await MODULE_MCP_WRITE_TOOLS.module_record_update!({
    record_id: releases.crane.id,
    patch: { stage: 'shipped' },
    expected_revision: releases.crane.revision,
    expected_manifest_digest: digest,
    idempotency_key: `evidence-${randomUUID()}`,
  }, {
    org_id: orgId,
    employee_id: employeeId,
    employee_slug: `scout-${employeeId}`,
    trust_level: 'conservative',
    scopes: ['read:modules', 'write:modules'],
  });
  const [pending] = await db
    .select({ id: agentActions.id, status: agentActions.approval_status, action: agentActions.action })
    .from(agentActions)
    .where(eq(agentActions.org_id, orgId));
  if (!pending || pending.status !== 'pending' || pending.action !== 'module_record_update') {
    throw new Error(`The agent's record change was not queued for approval: ${JSON.stringify(proposal).slice(0, 600)}`);
  }

  await writeFile(output, JSON.stringify({
    orgId,
    password,
    ownerEmail: people[0].email,
    memberEmail: people[1].email,
    guestEmail: people[3].email,
    ownerName: people[0].name,
    memberName: people[1].name,
    assigneeName: people[2].name,
    assigneeId,
    guestName: people[3].name,
    agentName: 'Scout Agent',
    agentUserId,
    slug,
    month,
    taskId,
    pendingActionId: pending.id,
    releases: Object.fromEntries(Object.entries(releases).map(([key, record]) => [key, { id: record.id, name: record.data.name }])),
  }, null, 2));
  console.log('Synthetic App evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
