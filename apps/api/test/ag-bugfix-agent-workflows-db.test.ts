import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import {
  agentPlans,
  notifications,
  taskAssignees,
  taskRelationships,
  tasks,
  workflowRules,
} from '@deft/db/schema';
import { parseDeftModuleManifest, digestSupportedModuleManifest } from '@deft/shared/modules';
import { db, closeDb } from '../src/lib/db.js';
import { deftyConversationAudience } from '../src/lib/defty-audience.js';
import { compileMessageModuleCsvImport } from '../src/lib/module-csv-import.js';
import { executePlan } from '../src/lib/agent-plans.js';
import { agentPlanRoutes } from '../src/routes/agent-plans.js';
import { workIntentRoutes } from '../src/routes/work-intents.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const TEST_DATABASE_URL = safeTestDatabaseUrl();
const canRun = Boolean(TEST_DATABASE_URL);
const ciRequiresDatabase = /^(?:1|true)$/i.test(process.env.CI ?? '');

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const orgId = `ag-aw-org-${suffix}`;
const ownerId = `ag-aw-owner-${suffix}`;
const memberId = `ag-aw-member-${suffix}`;
const guestId = `ag-aw-guest-${suffix}`;
const projectId = `ag-aw-proj-${suffix}`;
const memberSpaceId = `ag-aw-space-mem-${suffix}`;
const guestSpaceId = `ag-aw-space-gst-${suffix}`;
const guestDmSpaceId = `ag-aw-space-gdm-${suffix}`;
const createdFiles: string[] = [];

type AuthedUser = {
  id: string;
  org_id: string;
  email: string;
  name: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
};

function authedApp(routes: Hono, prefix: string, user: AuthedUser): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, user as never);
    await next();
  });
  app.route(prefix, routes);
  return app;
}

const ownerUser: AuthedUser = {
  id: ownerId,
  org_id: orgId,
  email: `owner-${suffix}@example.test`,
  name: 'Owner User',
  role: 'owner',
};

const memberUser: AuthedUser = {
  id: memberId,
  org_id: orgId,
  email: `member-${suffix}@example.test`,
  name: 'Member User',
  role: 'member',
};

async function seedModule(
  client: pg.Client,
  opts: {
    moduleId: string;
    slug: string;
    name: string;
    collectionKey: string;
    collectionName: string;
    fields: Array<Record<string, unknown>>;
    agentAccess: 'none' | 'read' | 'write';
  },
) {
  const manifest = parseDeftModuleManifest({
    schema_version: '1',
    id: opts.moduleId,
    slug: opts.slug,
    version: '1.0.0',
    name: opts.name,
    collections: [{
      key: opts.collectionKey,
      name: opts.collectionName,
      fields: opts.fields,
    }],
  });
  const digest = await digestSupportedModuleManifest(manifest);
  const installId = `ag-aw-mod-${randomUUID().slice(0, 12)}`;
  const versionId = `ag-aw-ver-${randomUUID().slice(0, 12)}`;

  await client.query(
    `INSERT INTO module_installations
      (id, org_id, module_id, slug, source, is_enabled, agent_access, is_deleted,
       installed_by_user_id, installed_by_actor_type, installed_by_actor_id,
       updated_by_actor_type, updated_by_actor_id)
     VALUES ($1, $2, $3, $4, 'sideloaded', true, $5, false, $6, 'human', $6, 'human', $6)`,
    [installId, orgId, opts.moduleId, opts.slug, opts.agentAccess, ownerId],
  );
  await client.query(
    `INSERT INTO module_versions
      (id, org_id, installation_id, version, manifest_digest, manifest, is_active,
       activated_at, created_by_actor_type, created_by_actor_id)
     VALUES ($1, $2, $3, '1.0.0', $4, $5::jsonb, true, now(), 'human', $6)`,
    [versionId, orgId, installId, digest, JSON.stringify(manifest), ownerId],
  );
  return { installId, versionId, digest };
}

async function seedCsvMessage(
  client: pg.Client,
  opts: { spaceId: string; userId: string; content: string; filename: string; csv: string },
): Promise<string> {
  const uploadDir = join(process.cwd(), 'uploads');
  await mkdir(uploadDir, { recursive: true });
  const messageId = `ag-aw-msg-${randomUUID().slice(0, 12)}`;
  const fileId = `ag-aw-file-${randomUUID().slice(0, 12)}`;
  const storageKey = `ag-aw-${suffix}-${randomUUID().slice(0, 8)}.csv`;
  const filePath = join(uploadDir, storageKey);
  await writeFile(filePath, opts.csv, 'utf8');
  createdFiles.push(filePath);

  await client.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content)
     VALUES ($1, $2, $3, $4, $5)`,
    [messageId, orgId, opts.spaceId, opts.userId, opts.content],
  );
  await client.query(
    `INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, message_id)
     VALUES ($1, $2, $3, $4, 'text/csv', $5, $6, $7)`,
    [fileId, orgId, opts.userId, opts.filename, Buffer.byteLength(opts.csv), storageKey, messageId],
  );
  return messageId;
}

before(async () => {
  if (!canRun || !TEST_DATABASE_URL) return;
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [
      orgId, `AG Bugfix AW ${suffix}`, `ag-aw-${suffix}`,
    ]);
    await client.query(
      `INSERT INTO users (id, email, name, email_verified, password_hash)
       VALUES ($1, $2, 'Owner User', true, 'hash'),
              ($3, $4, 'Member User', true, 'hash'),
              ($5, $6, 'Guest User', true, 'hash')`,
      [
        ownerId, ownerUser.email,
        memberId, memberUser.email,
        guestId, `guest-${suffix}@example.test`,
      ],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES ($1, $2, $3, 'owner', true),
              ($4, $2, $5, 'member', true),
              ($6, $2, $7, 'guest', true)`,
      [
        `ag-aw-om-o-${suffix}`, orgId, ownerId,
        `ag-aw-om-m-${suffix}`, memberId,
        `ag-aw-om-g-${suffix}`, guestId,
      ],
    );
    await client.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [projectId, orgId, `AG AW Project ${suffix}`, `AW${suffix.slice(0, 4).toUpperCase()}`, ownerId],
    );
    await client.query(
      `INSERT INTO spaces (id, org_id, name, type, created_by)
       VALUES ($1, $2, 'member-room', 'private', $3),
              ($4, $2, 'guest-shared-room', 'private', $3),
              ($5, $2, 'guest-dm', 'dm', $6)`,
      [memberSpaceId, orgId, ownerId, guestSpaceId, guestDmSpaceId, guestId],
    );
    await client.query(
      `INSERT INTO space_members (id, space_id, user_id)
       VALUES ($1, $2, $3),
              ($4, $2, $5),
              ($6, $7, $5),
              ($8, $7, $9),
              ($10, $11, $9)`,
      [
        `ag-aw-sm-1-${suffix}`, memberSpaceId, ownerId,
        `ag-aw-sm-2-${suffix}`, memberId,
        `ag-aw-sm-3-${suffix}`, guestSpaceId,
        `ag-aw-sm-4-${suffix}`, guestId,
        `ag-aw-sm-5-${suffix}`, guestDmSpaceId,
      ],
    );
  } finally {
    await client.end();
  }
});

after(async () => {
  for (const filePath of createdFiles) {
    await rm(filePath, { force: true }).catch(() => {});
  }
  if (canRun && TEST_DATABASE_URL) {
    const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query(`DELETE FROM job_queue WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM notifications WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id = $1)`, [orgId]);
      await client.query(`DELETE FROM workflow_rules WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1) OR target_task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [orgId]);
      await client.query(`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [orgId]);
      await client.query(`DELETE FROM tasks WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM agent_plans WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM files WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM space_members WHERE space_id IN ($1, $2, $3)`, [memberSpaceId, guestSpaceId, guestDmSpaceId]);
      await client.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM module_versions WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM module_installations WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM projects WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
      await client.query(`DELETE FROM users WHERE id IN ($1, $2, $3)`, [ownerId, memberId, guestId]);
    } finally {
      await client.end();
    }
  }
  await closeDb();
});

test('H-7: CSV import compiler blocks guests, guest-shared spaces, and read/none modules while permitting writable modules for members', { skip: !canRun && !ciRequiresDatabase }, async () => {
  assert.ok(canRun && TEST_DATABASE_URL);
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    await seedModule(client, {
      moduleId: `com.agaw.secretcrm.m${suffix}`,
      slug: `secret-crm-${suffix}`,
      name: 'Confidential CRM',
      collectionKey: 'secret_deals',
      collectionName: 'CRM Secret Deals',
      agentAccess: 'read',
      fields: [
        { key: 'deal_name', label: 'Deal Name', type: 'text', required: true },
        { key: 'secret_margin_pct', label: 'Secret Margin', type: 'number', required: true },
      ],
    });
    await seedModule(client, {
      moduleId: `com.agaw.secrethr.m${suffix}`,
      slug: `secret-hr-${suffix}`,
      name: 'Confidential HR',
      collectionKey: 'comp_records',
      collectionName: 'HR Compensation Records',
      agentAccess: 'write',
      fields: [
        { key: 'employee_name', label: 'Employee Name', type: 'text', required: true },
      ],
    });
    await seedModule(client, {
      moduleId: `com.agaw.locked.m${suffix}`,
      slug: `locked-app-${suffix}`,
      name: 'Locked App',
      collectionKey: 'vault_items',
      collectionName: 'Vault Items',
      agentAccess: 'none',
      fields: [
        { key: 'label', label: 'Label', type: 'text', required: true },
      ],
    });

    // 1. Guest user cannot discover or compile against any module (even agent_access='write')
    const guestMsgId = await seedCsvMessage(client, {
      spaceId: guestDmSpaceId,
      userId: guestId,
      content: 'Import this CSV into comp_records',
      filename: 'hr.csv',
      csv: 'employee_name\nAlice',
    });
    const guestDraft = await compileMessageModuleCsvImport({
      orgId,
      userId: guestId,
      messageId: guestMsgId,
      promptContent: 'Import this CSV into comp_records',
    });
    assert.equal(guestDraft, null);

    // 2. Member in a guest-shared room must get null (both with explicit audience and implicit space lookup)
    const sharedMsgId = await seedCsvMessage(client, {
      spaceId: guestSpaceId,
      userId: memberId,
      content: 'Import this CSV into comp_records',
      filename: 'hr.csv',
      csv: 'employee_name\nBob',
    });
    const guestAudience = await deftyConversationAudience(orgId, guestSpaceId, memberId);
    const sharedWithAudience = await compileMessageModuleCsvImport({
      orgId,
      userId: memberId,
      messageId: sharedMsgId,
      promptContent: 'Import this CSV into comp_records',
      audience: guestAudience,
    });
    assert.equal(sharedWithAudience, null);

    const sharedWithoutAudience = await compileMessageModuleCsvImport({
      orgId,
      userId: memberId,
      messageId: sharedMsgId,
      promptContent: 'Import this CSV into comp_records',
    });
    assert.equal(sharedWithoutAudience, null);

    // 3. Member targeting agent_access='read' module cannot compile or probe its schema (generic clarification only, no module/field disclosure)
    const readTargetMsgId = await seedCsvMessage(client, {
      spaceId: memberSpaceId,
      userId: memberId,
      content: 'Import this CSV into secret_deals',
      filename: 'deals.csv',
      csv: 'deal_name,secret_margin_pct\nProject X,45',
    });
    const memberAudience = await deftyConversationAudience(orgId, memberSpaceId, memberId);
    const readDraft = await compileMessageModuleCsvImport({
      orgId,
      userId: memberId,
      messageId: readTargetMsgId,
      promptContent: 'Import this CSV into secret_deals',
      audience: memberAudience,
    });
    assert.ok(readDraft);
    assert.equal(readDraft.actions.length, 0);
    assert.equal(readDraft.clarification, 'Which enabled module collection should I import this CSV into?');
    assert.doesNotMatch(readDraft.clarification ?? '', /secret|crm|deal|margin|hr|comp/i);

    // 4. Member targeting agent_access='none' module gets generic clarification (zero actions, zero disclosure)
    const noneTargetMsgId = await seedCsvMessage(client, {
      spaceId: memberSpaceId,
      userId: memberId,
      content: 'Import this CSV into vault_items',
      filename: 'vault.csv',
      csv: 'label\nSecret',
    });
    const noneDraft = await compileMessageModuleCsvImport({
      orgId,
      userId: memberId,
      messageId: noneTargetMsgId,
      promptContent: 'Import this CSV into vault_items',
      audience: memberAudience,
    });
    assert.ok(noneDraft);
    assert.equal(noneDraft.actions.length, 0);
    assert.equal(noneDraft.clarification, 'Which enabled module collection should I import this CSV into?');

    // 5. Member in a non-guest space targeting agent_access='write' compiles cleanly
    const writeTargetMsgId = await seedCsvMessage(client, {
      spaceId: memberSpaceId,
      userId: memberId,
      content: 'Import this CSV into comp_records',
      filename: 'hr.csv',
      csv: 'employee_name\nAda Lovelace',
    });
    const writeDraft = await compileMessageModuleCsvImport({
      orgId,
      userId: memberId,
      messageId: writeTargetMsgId,
      promptContent: 'Import this CSV into comp_records',
      audience: memberAudience,
    });
    assert.ok(writeDraft);
    assert.equal(writeDraft.actions.length, 1);
    assert.equal(writeDraft.actions[0]!.action, 'module_record_bulk_create');
    assert.equal(writeDraft.actions[0]!.params.collection_key, 'comp_records');

    // 6. Deleted/missing message fails closed without audience
    await client.query(`UPDATE messages SET is_deleted = true WHERE id = $1`, [writeTargetMsgId]);
    const deletedMsgDraft = await compileMessageModuleCsvImport({
      orgId,
      userId: memberId,
      messageId: writeTargetMsgId,
      promptContent: 'Import this CSV into comp_records',
    });
    assert.equal(deletedMsgDraft, null);

    // 7. When no writable modules exist at all (only read/none), compiler returns null
    await client.query(
      `UPDATE module_installations SET agent_access = 'read' WHERE org_id = $1 AND agent_access = 'write'`,
      [orgId],
    );
    const noWritableDraft = await compileMessageModuleCsvImport({
      orgId,
      userId: memberId,
      messageId: readTargetMsgId,
      promptContent: 'Import this CSV into secret_deals',
      audience: memberAudience,
    });
    assert.equal(noWritableDraft, null);
  } finally {
    await client.end();
  }
});

test('M-12: pause guards status, approve/resume serialize with concurrent PUT, PUT resets current_step, and resume enforces step policies', { skip: !canRun && !ciRequiresDatabase }, async () => {
  assert.ok(canRun && TEST_DATABASE_URL);
  const app = authedApp(agentPlanRoutes, '/api/agent-plans', ownerUser);
  const locker = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await locker.connect();

  try {
    // (a) pause TOCTOU race: concurrent completion must not be overwritten back to 'paused'
    const pausePlanId = randomUUID();
    await db.insert(agentPlans).values({
      id: pausePlanId,
      org_id: orgId,
      user_id: ownerId,
      title: 'Pause race plan',
      status: 'executing',
      steps: [{ id: 's1', tool: 'search_tasks', description: 'Search', params: {}, status: 'running' }],
      current_step: 0,
    });

    await locker.query('BEGIN');
    await locker.query('SELECT id FROM agent_plans WHERE id = $1 FOR UPDATE', [pausePlanId]);
    const pauseReq = app.request(`/api/agent-plans/${pausePlanId}/pause`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 80));
    await locker.query(`UPDATE agent_plans SET status = 'completed' WHERE id = $1`, [pausePlanId]);
    await locker.query('COMMIT');

    const pauseRes = await pauseReq;
    assert.equal(pauseRes.status, 400);
    assert.equal((await pauseRes.json() as { code: string }).code, 'INVALID_STATE');
    const [pauseRow] = await db.select({ status: agentPlans.status }).from(agentPlans).where(eq(agentPlans.id, pausePlanId));
    assert.equal(pauseRow?.status, 'completed');

    // (b) approve TOCTOU race: concurrent PUT edits must not be clobbered by stale pre-tx steps
    const approvePlanId = randomUUID();
    await db.insert(agentPlans).values({
      id: approvePlanId,
      org_id: orgId,
      user_id: ownerId,
      title: 'Approve race plan',
      status: 'draft',
      steps: [{ id: 's_orig', tool: 'search_tasks', description: 'ORIGINAL_STEP', params: {}, status: 'pending' }],
      current_step: 0,
    });

    await locker.query('BEGIN');
    await locker.query('SELECT id FROM agent_plans WHERE id = $1 FOR UPDATE', [approvePlanId]);
    const approveReq = app.request(`/api/agent-plans/${approvePlanId}/approve`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 80));
    await locker.query(
      `UPDATE agent_plans SET steps = $2::jsonb WHERE id = $1`,
      [approvePlanId, JSON.stringify([{ id: 's_edited', tool: 'search_tasks', description: 'EDITED_STEP', params: {}, status: 'pending' }])],
    );
    await locker.query('COMMIT');

    const approveRes = await approveReq;
    assert.equal(approveRes.status, 200);
    const [approvedRow] = await db.select().from(agentPlans).where(eq(agentPlans.id, approvePlanId));
    const approvedSteps = approvedRow?.steps as Array<{ id: string; description: string; approved_by_user_id?: string }>;
    assert.equal(approvedSteps.length, 1);
    assert.equal(approvedSteps[0]!.id, 's_edited');
    assert.equal(approvedSteps[0]!.description, 'EDITED_STEP');
    assert.equal(approvedSteps[0]!.approved_by_user_id, ownerId);

    // (c) PUT on a paused plan at current_step=1 resets current_step and executes cleanly to completed
    const wedgePlanId = randomUUID();
    await db.insert(agentPlans).values({
      id: wedgePlanId,
      org_id: orgId,
      user_id: ownerId,
      title: 'Paused wedge plan',
      status: 'paused',
      steps: [
        { id: 's0', tool: 'search_tasks', description: 'Done step', params: {}, status: 'completed' },
        { id: 's1', tool: 'search_tasks', description: 'Pending step', params: {}, status: 'pending' },
      ],
      current_step: 1,
    });

    const putRes = await app.request(`/api/agent-plans/${wedgePlanId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steps: [{ id: 's_fresh', tool: 'search_tasks', description: 'Fresh single step', params: {} }],
      }),
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json() as { current_step: number; steps: Array<{ id: string }> };
    assert.equal(putBody.current_step, 0);
    assert.equal(putBody.steps.length, 1);

    const approveWedgeRes = await app.request(`/api/agent-plans/${wedgePlanId}/approve`, { method: 'POST' });
    assert.equal(approveWedgeRes.status, 200);

    await executePlan(wedgePlanId, orgId, ownerId);
    const [afterExec] = await db.select().from(agentPlans).where(eq(agentPlans.id, wedgePlanId));
    assert.equal(afterExec?.status, 'completed');
    assert.equal((afterExec?.steps as Array<{ status: string }>)[0]!.status, 'completed');

    // (d) resume enforces assertPlanStepsAllowedFor (rejecting comment_on_document with 403)
    const disallowedPlanId = randomUUID();
    await db.insert(agentPlans).values({
      id: disallowedPlanId,
      org_id: orgId,
      user_id: ownerId,
      title: 'Disallowed resume plan',
      status: 'paused',
      steps: [{ id: 's_bad', tool: 'comment_on_document', description: 'Bad step', params: {}, status: 'pending' }],
      current_step: 0,
    });

    const resumeBadRes = await app.request(`/api/agent-plans/${disallowedPlanId}/resume`, { method: 'POST' });
    assert.equal(resumeBadRes.status, 403);
    assert.equal((await resumeBadRes.json() as { code: string }).code, 'FORBIDDEN');
    const [badRow] = await db.select({ status: agentPlans.status }).from(agentPlans).where(eq(agentPlans.id, disallowedPlanId));
    assert.equal(badRow?.status, 'paused');

    // (e) resume TOCTOU race: concurrent PUT edits must be preserved
    const resumeRaceId = randomUUID();
    await db.insert(agentPlans).values({
      id: resumeRaceId,
      org_id: orgId,
      user_id: ownerId,
      title: 'Resume race plan',
      status: 'paused',
      steps: [{ id: 's_old', tool: 'search_tasks', description: 'OLD_STEP', params: {}, status: 'waiting_approval' }],
      current_step: 0,
    });

    await locker.query('BEGIN');
    await locker.query('SELECT id FROM agent_plans WHERE id = $1 FOR UPDATE', [resumeRaceId]);
    const resumeReq = app.request(`/api/agent-plans/${resumeRaceId}/resume`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 80));
    await locker.query(
      `UPDATE agent_plans SET steps = $2::jsonb WHERE id = $1`,
      [resumeRaceId, JSON.stringify([{ id: 's_new', tool: 'search_tasks', description: 'NEW_RESUMED_STEP', params: {}, status: 'waiting_approval' }])],
    );
    await locker.query('COMMIT');

    const resumeRes = await resumeReq;
    assert.equal(resumeRes.status, 200);
    const [resumedRow] = await db.select().from(agentPlans).where(eq(agentPlans.id, resumeRaceId));
    const resumedSteps = resumedRow?.steps as Array<{ id: string; status: string; approved_by_user_id?: string }>;
    assert.equal(resumedSteps[0]!.id, 's_new');
    assert.equal(resumedSteps[0]!.status, 'pending');
    assert.equal(resumedSteps[0]!.approved_by_user_id, ownerId);

    // (f) non-fail-fast plan with a failed step, paused then resumed, must NOT re-run the failed step
    const failedResumeId = randomUUID();
    await db.insert(agentPlans).values({
      id: failedResumeId,
      org_id: orgId,
      user_id: ownerId,
      title: 'Failed step non-replay plan',
      status: 'paused',
      fail_fast: false,
      steps: [
        { id: 's_failed', tool: 'search_tasks', description: 'Already failed step', params: {}, status: 'failed', error: 'prior failure' },
        { id: 's_next', tool: 'search_tasks', description: 'Next pending step', params: {}, status: 'pending' },
      ],
      current_step: 1,
    });

    // Editing while paused keeps current_step at the first pending step (index 1), not the failed step (index 0)
    const editFailedPlanRes = await app.request(`/api/agent-plans/${failedResumeId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steps: [
          { id: 's_failed', tool: 'search_tasks', description: 'Already failed step', params: {} },
          { id: 's_next', tool: 'search_tasks', description: 'Updated next step', params: {} },
        ],
      }),
    });
    assert.equal(editFailedPlanRes.status, 200);
    assert.equal((await editFailedPlanRes.json() as { current_step: number }).current_step, 1);

    const resumeFailedRes = await app.request(`/api/agent-plans/${failedResumeId}/resume`, { method: 'POST' });
    assert.equal(resumeFailedRes.status, 200);

    const startedStepIds: string[] = [];
    await executePlan(failedResumeId, orgId, ownerId, (evt) => {
      if (evt.type === 'step:start' && evt.stepId) startedStepIds.push(evt.stepId);
    });
    assert.deepEqual(startedStepIds, ['s_next']);
    const [afterFailedResume] = await db.select().from(agentPlans).where(eq(agentPlans.id, failedResumeId));
    assert.equal(afterFailedResume?.status, 'failed');
    const finalSteps = afterFailedResume?.steps as Array<{ id: string; status: string; error?: string }>;
    assert.equal(finalSteps[0]!.id, 's_failed');
    assert.equal(finalSteps[0]!.status, 'failed');
    assert.equal(finalSteps[0]!.error, 'prior failure');
    assert.equal(finalSteps[1]!.id, 's_next');
    assert.equal(finalSteps[1]!.status, 'completed');
  } finally {
    await locker.end();
  }
});

test('M-17: assign_to removes co-assignee duplicate and unblock_dependents requires blocker done and zero remaining open blockers', { skip: !canRun && !ciRequiresDatabase }, async () => {
  assert.ok(canRun && TEST_DATABASE_URL);

  // (a) assign_to prunes promoted user from task_assignees
  const assignTaskId = randomUUID();
  const assignRuleId = randomUUID();
  await db.insert(tasks).values({
    id: assignTaskId,
    org_id: orgId,
    project_id: projectId,
    number: 101,
    title: 'Co-assignee promotion task',
    status: 'in_progress',
    assignee_id: ownerId,
    created_by: ownerId,
  });
  await db.insert(taskAssignees).values({
    task_id: assignTaskId,
    user_id: memberId,
  });
  await db.insert(workflowRules).values({
    id: assignRuleId,
    org_id: orgId,
    name: 'Assign to member',
    trigger_type: 'task.status_changed',
    trigger_config: { to_status: 'in_progress' },
    action_type: 'assign_to',
    action_config: { user_id: memberId },
    is_active: true,
    created_by: ownerId,
  });

  await handleWorkflowExecute({
    id: `job-assign-${suffix}`,
    name: 'workflow-execute',
    data: { workflow_id: assignRuleId, task_id: assignTaskId, actor_user_id: ownerId, org_id: orgId },
  } as any);

  const [updatedTask] = await db.select({ assignee_id: tasks.assignee_id }).from(tasks).where(eq(tasks.id, assignTaskId));
  assert.equal(updatedTask?.assignee_id, memberId);
  const coAssignees = await db.select().from(taskAssignees).where(eq(taskAssignees.task_id, assignTaskId));
  assert.equal(coAssignees.length, 0);

  // (b) unblock_dependents: does not fire when blocker is not 'done', and waits until ALL open blockers finish
  const blocker1Id = randomUUID();
  const blocker2Id = randomUUID();
  const dependentId = randomUUID();
  const unblockRuleId = randomUUID();

  await db.insert(tasks).values([
    {
      id: blocker1Id,
      org_id: orgId,
      project_id: projectId,
      number: 102,
      title: 'Blocker One',
      status: 'in_progress',
      created_by: ownerId,
    },
    {
      id: blocker2Id,
      org_id: orgId,
      project_id: projectId,
      number: 103,
      title: 'Blocker Two',
      status: 'todo',
      created_by: ownerId,
    },
    {
      id: dependentId,
      org_id: orgId,
      project_id: projectId,
      number: 104,
      title: 'Dependent Task',
      status: 'todo',
      assignee_id: memberId,
      created_by: ownerId,
    },
  ]);
  await db.insert(taskRelationships).values([
    { source_task_id: blocker1Id, target_task_id: dependentId, type: 'blocks' },
    { source_task_id: blocker2Id, target_task_id: dependentId, type: 'blocks' },
  ]);
  await db.insert(workflowRules).values({
    id: unblockRuleId,
    org_id: orgId,
    name: 'Legacy unblock rule',
    trigger_type: 'task.status_changed',
    trigger_config: {},
    action_type: 'unblock_dependents',
    action_config: { actions: [{ kind: 'unblock_dependents' }] },
    is_active: true,
    created_by: ownerId,
  });

  const countUnblockNotifs = async () => {
    const rows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(
        eq(notifications.org_id, orgId),
        eq(notifications.user_id, memberId),
        sql`${notifications.metadata}->>'subtype' = 'unblocked'`,
        sql`${notifications.metadata}->>'task_id' = ${dependentId}`,
      ));
    return rows.length;
  };

  // Trigger while blocker1 is still in_progress -> 0 notifications
  await handleWorkflowExecute({
    id: `job-unblock-1-${suffix}`,
    name: 'workflow-execute',
    data: { workflow_id: unblockRuleId, task_id: blocker1Id, actor_user_id: ownerId, org_id: orgId },
  } as any);
  assert.equal(await countUnblockNotifs(), 0);

  // Move blocker1 -> done while blocker2 is still todo -> still 0 notifications
  await db.update(tasks).set({ status: 'done' }).where(eq(tasks.id, blocker1Id));
  await handleWorkflowExecute({
    id: `job-unblock-2-${suffix}`,
    name: 'workflow-execute',
    data: { workflow_id: unblockRuleId, task_id: blocker1Id, actor_user_id: ownerId, org_id: orgId },
  } as any);
  assert.equal(await countUnblockNotifs(), 0);

  // Move blocker2 -> done -> now all blockers are done, fires exactly 1 notification
  await db.update(tasks).set({ status: 'done' }).where(eq(tasks.id, blocker2Id));
  await handleWorkflowExecute({
    id: `job-unblock-3-${suffix}`,
    name: 'workflow-execute',
    data: { workflow_id: unblockRuleId, task_id: blocker2Id, actor_user_id: ownerId, org_id: orgId },
  } as any);
  assert.equal(await countUnblockNotifs(), 1);
});

test('L-1.5: GET /api/work-intents/observations rejects invalid status enum with 400 VALIDATION_ERROR', { skip: !canRun && !ciRequiresDatabase }, async () => {
  assert.ok(canRun && TEST_DATABASE_URL);
  const app = authedApp(workIntentRoutes, '/api/work-intents', ownerUser);

  const baseline = await app.request('/api/work-intents/observations');
  assert.equal(baseline.status, 200);

  const valid = await app.request('/api/work-intents/observations?status=captured');
  assert.equal(valid.status, 200);

  const invalid = await app.request('/api/work-intents/observations?status=invalid');
  assert.equal(invalid.status, 400);
  const body = await invalid.json() as { error: string; code: string };
  assert.equal(body.code, 'VALIDATION_ERROR');
  assert.equal(body.error, 'Invalid observation status');
});
