/**
 * Phase 6.5 — HTTP route tests for approve / reject / pending endpoints.
 *
 * Run: pnpm --filter @deft/api test -- agent-actions-routes
 *
 * These tests exercise the Hono routes via app.request() so the route
 * handlers, JSON parsing, and error codes are all covered end-to-end. We
 * skip the real JWT middleware by mounting agentRoutes into a bare Hono
 * instance with a small shim that sets c.var.user, matching what the
 * production authMiddleware would do on a valid token.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Hono } from 'hono';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) throw new Error('Agent action route tests require a safe test database');
const ORG_ID = '1d7d869a-5e68-48d5-832e-11d8f3bb1dd6';

const EMP_ID = 'test-actions-routes-emp';
const EMP_SLUG = 'actions-routes-emp';
const SHADOW_USER_ID = 'test-actions-routes-shadow';
const APPROVER_USER_ID = 'test-actions-routes-approver';
const APPROVER_EMAIL = 'actions-routes-approver@test.local';
const VISIBLE_SPACE_ID = 'test-actions-routes-visible-space';
const HIDDEN_SPACE_ID = 'test-actions-routes-hidden-space';

let TEST_PROJECT_ID: string | null = null;
let TEST_PROJECT_NAME = 'Actions Routes Test Project';
let testApp: Hono | null = null;
let createdTestOrg = false;
let createdDeftyUserId: string | null = null;

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function seedFixtures() {
  await withClient(async (c) => {
    const org = await c.query(
      `INSERT INTO orgs (id, name, slug)
       VALUES ($1, 'Actions Routes Test Org', 'actions-routes-test-org')
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [ORG_ID],
    );
    createdTestOrg = org.rows.length > 0;

    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, 'actions-routes-shadow@test.local', 'Actions Shadow', true)
       ON CONFLICT (id) DO NOTHING`,
      [SHADOW_USER_ID],
    );

    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Actions Approver', false)
       ON CONFLICT (id) DO NOTHING`,
      [APPROVER_USER_ID, APPROVER_EMAIL],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'admin', true)
       ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'admin', is_active = true`,
      [ORG_ID, APPROVER_USER_ID],
    );

    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, created_by)
       VALUES
         ($1, $3, 'Actions Routes Visible', 'private', $4),
         ($2, $3, 'Actions Routes Hidden', 'private', $4)
       ON CONFLICT (id) DO UPDATE
         SET org_id = EXCLUDED.org_id,
             name = EXCLUDED.name,
             type = EXCLUDED.type,
             created_by = EXCLUDED.created_by,
             is_archived = false`,
      [VISIBLE_SPACE_ID, HIDDEN_SPACE_ID, ORG_ID, APPROVER_USER_ID],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id)
       VALUES (gen_random_uuid()::text, $1, $2),
              (gen_random_uuid()::text, $1, $3)
       ON CONFLICT (space_id, user_id) DO NOTHING`,
      [VISIBLE_SPACE_ID, APPROVER_USER_ID, SHADOW_USER_ID],
    );

    await c.query(
      `INSERT INTO agent_employees
        (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         is_byoa, is_active, created_by)
       VALUES ($1, $2, $3, 'Actions Route Employee', $4,
         'project_manager', 'test', 'standard',
         true, true, $3)
       ON CONFLICT (id) DO UPDATE SET is_active = true, trust_level = 'standard'`,
      [EMP_ID, ORG_ID, SHADOW_USER_ID, EMP_SLUG],
    );

    const proj = await c.query(
      `SELECT id, name FROM projects WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [ORG_ID],
    );
    if (proj.rows.length > 0) {
      TEST_PROJECT_ID = proj.rows[0].id;
      TEST_PROJECT_NAME = proj.rows[0].name;
    } else {
      const r = await c.query(
        `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
         VALUES (gen_random_uuid()::text, $1, $3, 'ART', $2, 0)
         RETURNING id`,
        [ORG_ID, SHADOW_USER_ID, TEST_PROJECT_NAME],
      );
      TEST_PROJECT_ID = r.rows[0].id;
    }
  });
}

async function teardownFixtures() {
  await withClient(async (c) => {
    // Phase 7 — receipts FK to agent_actions + agent_employees, so delete
    // them first so the subsequent cascade doesn't bounce off the FK.
    await c.query(
      `DELETE FROM action_receipts
       WHERE action_id IN (SELECT id FROM agent_actions WHERE user_id IN ($1, $3))
          OR employee_id = $2`,
      [SHADOW_USER_ID, EMP_ID, APPROVER_USER_ID],
    );
    await c.query(
      `DELETE FROM work_intents
       WHERE org_id = $1
          OR agent_employee_id = $2
          OR source_user_id IN ($3, $4)`,
      [ORG_ID, EMP_ID, SHADOW_USER_ID, APPROVER_USER_ID],
    );
    await c.query(
      `DELETE FROM agent_actions WHERE user_id IN ($1, $2)`,
      [SHADOW_USER_ID, APPROVER_USER_ID],
    );
    await c.query(
      `DELETE FROM messages WHERE space_id IN ($1, $2)`,
      [VISIBLE_SPACE_ID, HIDDEN_SPACE_ID],
    );
    await c.query(
      `DELETE FROM space_members WHERE space_id IN ($1, $2)`,
      [VISIBLE_SPACE_ID, HIDDEN_SPACE_ID],
    );
    await c.query(
      `DELETE FROM spaces WHERE id IN ($1, $2)`,
      [VISIBLE_SPACE_ID, HIDDEN_SPACE_ID],
    );
    if (TEST_PROJECT_ID) {
      await c.query(
        `DELETE FROM task_activity
         WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1 AND created_by IN ($2, $3))`,
        [TEST_PROJECT_ID, SHADOW_USER_ID, APPROVER_USER_ID],
      );
      await c.query(
        `DELETE FROM tasks WHERE project_id = $1 AND created_by IN ($2, $3)`,
        [TEST_PROJECT_ID, SHADOW_USER_ID, APPROVER_USER_ID],
      );
    }
    await c.query(
      `DELETE FROM org_members WHERE user_id = $1`,
      [APPROVER_USER_ID],
    );
    await c.query(
      `DELETE FROM people_patterns WHERE user_id IN ($1, $2)`,
      [SHADOW_USER_ID, APPROVER_USER_ID],
    );
    await c.query(
      `DELETE FROM agent_employees WHERE id = $1`,
      [EMP_ID],
    );
    // FK cluster fix: a project may have been created with lead_id =
    // SHADOW_USER_ID in seedFixtures() when the org had no existing
    // project. Drop the FK reference (null-out lead_id) so the user
    // delete below succeeds.
    await c.query(
      `UPDATE projects SET lead_id = NULL WHERE lead_id IN ($1, $2)`,
      [SHADOW_USER_ID, APPROVER_USER_ID],
    );
    await c.query(
      `DELETE FROM users WHERE id IN ($1, $2)`,
      [SHADOW_USER_ID, APPROVER_USER_ID],
    );
    if (createdTestOrg) {
      await c.query(
        `DELETE FROM orgs WHERE id = $1 AND slug = 'actions-routes-test-org'`,
        [ORG_ID],
      );
    }
    if (createdDeftyUserId) {
      // Only remove the canonical Defty row if this file created it and
      // nothing else references it; otherwise leave the shared identity alone.
      await c.query(
        `DELETE FROM users
          WHERE id = $1
            AND NOT EXISTS (SELECT 1 FROM org_members WHERE user_id = $1)
            AND NOT EXISTS (SELECT 1 FROM messages WHERE user_id = $1)`,
        [createdDeftyUserId],
      );
      createdDeftyUserId = null;
    }
  });
}

async function insertPendingTaskCreate(title: string): Promise<string> {
  return withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'mcp', 'task_create', $4::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        EMP_ID,
        JSON.stringify({
          caller_employee_slug: EMP_SLUG,
          title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
        }),
      ],
    );
    return r.rows[0].id as string;
  });
}

async function insertPendingLegacyTaskCreate(title: string): Promise<string> {
  return withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, NULL, 'defty', 'create_task', $3::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        JSON.stringify({
          title,
          project_name: TEST_PROJECT_NAME,
          resolved_project_id: TEST_PROJECT_ID,
          priority: 'p2',
        }),
      ],
    );
    return r.rows[0].id as string;
  });
}

/** An approver who is assigned reads what the request says, and why it could not be carried out. */
async function assignApprover(actionId: string): Promise<void> {
  await withClient(async (c) => {
    await c.query('INSERT INTO agent_action_approvers (id, org_id, action_id, user_id) VALUES (gen_random_uuid()::text, $1, $2, $3)',
      [ORG_ID, actionId, APPROVER_USER_ID]);
  });
}

async function insertPendingModuleCreate(sentinel: string, idempotencyKey: string): Promise<string> {
  return withClient(async (c) => {
    const action = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status, created_at, updated_at)
       VALUES
        (gen_random_uuid()::text, $1, $2, $3, 'mcp', 'module_record_create', $4::jsonb,
         'quick', 'pending', now(), now())
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        EMP_ID,
        JSON.stringify({
          module_id: 'com.deft.missing-test-module',
          collection_key: 'contacts',
          data: { name: sentinel, email: `${sentinel}@example.test` },
          expected_manifest_digest: `sha256:${'a'.repeat(64)}`,
          idempotency_key: idempotencyKey,
        }),
      ],
    );
    return action.rows[0].id as string;
  });
}

async function insertLegacyCreateTaskWithoutProject(title: string): Promise<string> {
  return withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, 'blocked_classifier', 'create_task', $3::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        JSON.stringify({
          title,
          description: 'Legacy create_task rows need a resolvable project_name.',
        }),
      ],
    );
    return r.rows[0].id as string;
  });
}

async function insertDeftyTaskCreateWithIntent(title: string): Promise<{ actionId: string; intentId: string }> {
  return withClient(async (c) => {
    const dedupeKey = `routes-work-intent:${crypto.randomUUID()}`;
    const intent = await c.query(
      `INSERT INTO work_intents
        (id, org_id, source_user_id, agent_employee_id, kind, status, title,
         summary, proposed_action, proposed_params, dedupe_key)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'task_candidate', 'proposed',
         $4, $5, 'task_create', $6::jsonb, $7)
       RETURNING id`,
      [
        ORG_ID,
        APPROVER_USER_ID,
        EMP_ID,
        title,
        `Create ${title}`,
        JSON.stringify({
          title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
        }),
        dedupeKey,
      ],
    );
    const intentId = intent.rows[0].id as string;
    const action = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty_capture', 'task_create', $4::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        EMP_ID,
        JSON.stringify({
          caller_employee_slug: EMP_SLUG,
          title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
          work_intent_id: intentId,
          work_intent_status: 'proposed',
          capture_kind: 'task_candidate',
          proposed_by: 'defty',
          dedupe_key: dedupeKey,
        }),
      ],
    );
    return { actionId: action.rows[0].id as string, intentId };
  });
}

async function insertWorkIntentWithSource(params: {
  title: string;
  spaceId: string;
  intentSpaceId?: string | null;
  messageSpaceId?: string;
  messageContent: string;
  status?: 'proposed' | 'failed';
}): Promise<{ intentId: string; messageId: string }> {
  return withClient(async (c) => {
    const messageId = `routes-work-intent-msg-${crypto.randomUUID()}`;
    const messageSpaceId = params.messageSpaceId ?? params.spaceId;
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [messageId, ORG_ID, messageSpaceId, APPROVER_USER_ID, params.messageContent],
    );

    const intent = await c.query(
      `INSERT INTO work_intents
        (id, org_id, space_id, source_message_id, source_user_id,
         agent_employee_id, kind, status, title, summary, proposed_action,
         proposed_params, dedupe_key, failure_reason)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5,
         'task_candidate', $6, $7, $8, 'task_create', $9::jsonb, $10, $11)
       RETURNING id`,
      [
        ORG_ID,
        params.intentSpaceId === undefined ? params.spaceId : params.intentSpaceId,
        messageId,
        APPROVER_USER_ID,
        EMP_ID,
        params.status ?? 'proposed',
        params.title,
        `Summary ${params.title}`,
        JSON.stringify({
          title: params.title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
        }),
        `routes-work-intent-source:${crypto.randomUUID()}`,
        params.status === 'failed' ? 'Project not found' : null,
      ],
    );
    return { intentId: intent.rows[0].id as string, messageId };
  });
}

async function insertDeftyCaptureActionWithSource(params: {
  title: string;
  spaceId: string;
  messageContent: string;
}): Promise<{ actionId: string; messageId: string }> {
  return withClient(async (c) => {
    const messageId = `routes-capture-action-msg-${crypto.randomUUID()}`;
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [messageId, ORG_ID, params.spaceId, APPROVER_USER_ID, params.messageContent],
    );
    // A non-system proposer must be able to read its own source message; the
    // reader's space membership alone then decides visibility.
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id)
       VALUES (gen_random_uuid()::text, $1, $2)
       ON CONFLICT (space_id, user_id) DO NOTHING`,
      [params.spaceId, SHADOW_USER_ID],
    );

    const action = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, message_id,
         params, approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty_capture',
         'task_create', $4, $5::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        EMP_ID,
        messageId,
        JSON.stringify({
          caller_employee_slug: EMP_SLUG,
          title: params.title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
          source_message_id: messageId,
          source_space_id: params.spaceId,
          capture_kind: 'task_candidate',
          proposed_by: 'defty',
          dedupe_key: `routes-capture-action:${crypto.randomUUID()}`,
        }),
      ],
    );
    return { actionId: action.rows[0].id as string, messageId };
  });
}

async function insertDeftyCaptureActionWithMismatchedSource(params: {
  title: string;
  visibleSpaceId: string;
  hiddenSpaceId: string;
}): Promise<{ actionId: string; visibleMessageId: string; hiddenSourceMessageId: string }> {
  return withClient(async (c) => {
    const visibleMessageId = `routes-capture-visible-msg-${crypto.randomUUID()}`;
    const hiddenSourceMessageId = `routes-capture-hidden-source-msg-${crypto.randomUUID()}`;
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES
         ($1, $2, $3, $5, 'visible trigger message'),
         ($4, $2, $6, $5, 'hidden source message that must not leak')`,
      [visibleMessageId, ORG_ID, params.visibleSpaceId, hiddenSourceMessageId, APPROVER_USER_ID, params.hiddenSpaceId],
    );

    const action = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, message_id,
         params, approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty_capture',
         'task_create', $4, $5::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        EMP_ID,
        visibleMessageId,
        JSON.stringify({
          caller_employee_slug: EMP_SLUG,
          title: params.title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
          source_message_id: hiddenSourceMessageId,
          source_space_id: params.hiddenSpaceId,
          capture_kind: 'task_candidate',
          proposed_by: 'defty',
          dedupe_key: `routes-capture-mismatch:${crypto.randomUUID()}`,
        }),
      ],
    );

    return {
      actionId: action.rows[0].id as string,
      visibleMessageId,
      hiddenSourceMessageId,
    };
  });
}

async function insertFailedDeftyTaskIntent(title: string): Promise<{
  actionId: string;
  dedupeKey: string;
  intentId: string;
}> {
  return withClient(async (c) => {
    const dedupeKey = `routes-work-intent-failed:${crypto.randomUUID()}`;
    const intent = await c.query(
      `INSERT INTO work_intents
        (id, org_id, source_user_id, agent_employee_id, kind, status, title,
         summary, proposed_action, proposed_params, dedupe_key, failure_reason)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'task_candidate', 'failed',
         $4, $5, 'task_create', $6::jsonb, $7, 'Project not found')
       RETURNING id`,
      [
        ORG_ID,
        APPROVER_USER_ID,
        EMP_ID,
        title,
        `Create ${title}`,
        JSON.stringify({
          title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
        }),
        dedupeKey,
      ],
    );
    const intentId = intent.rows[0].id as string;
    const action = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status, approved_at, executed_at, error)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty_capture', 'task_create',
         $4::jsonb, 'quick', 'approved', NOW(), NOW(), 'Project not found')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        EMP_ID,
        JSON.stringify({
          caller_employee_slug: EMP_SLUG,
          title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
          work_intent_id: intentId,
          work_intent_status: 'failed',
          capture_kind: 'task_candidate',
          proposed_by: 'defty',
          dedupe_key: dedupeKey,
        }),
      ],
    );
    const actionId = action.rows[0].id as string;
    await c.query(
      `UPDATE work_intents SET converted_action_id = $1 WHERE id = $2`,
      [actionId, intentId],
    );
    return { actionId, dedupeKey, intentId };
  });
}

before(async () => {
  await seedFixtures();

  // Build a test Hono app that sets the authenticated user context before
  // mounting agentRoutes. This sidesteps the JWT middleware so we don't
  // need to mint tokens in the test.
  const { agentRoutes } = await import('../src/routes/agent.js');
  const { workIntentRoutes } = await import('../src/routes/work-intents.js');
  testApp = new Hono();
  testApp.use('*', async (c, next) => {
    c.set('user', {
      id: APPROVER_USER_ID,
      email: APPROVER_EMAIL,
      org_id: ORG_ID,
      role: 'admin',
    } as any);
    await next();
  });
  testApp.route('/api/agent', agentRoutes);
  testApp.route('/api/work-intents', workIntentRoutes);
});

after(async () => {
  await teardownFixtures();
});

function app(): Hono {
  if (!testApp) throw new Error('test app not initialized');
  return testApp;
}

// ─────────────────────────────────────────────────────────────────────────────

test('GET /api/agent/actions/pending returns MCP-queued actions', async () => {
  const title = `routes-pending-${Date.now()}`;
  await insertPendingTaskCreate(title);

  const res = await app().request('/api/agent/actions/pending', { method: 'GET' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.actions), 'expected { actions: [...] }');

  const match = body.actions.find(
    (a: any) => a.action === 'task_create' && a.params?.title === title,
  );
  assert.ok(match, 'seeded pending action should appear in list');
  assert.equal(match.proposer, 'employee');
  assert.equal(match.employee_slug, EMP_SLUG);
});

test('GET /api/work-intents lists proposed Defty work captures', async () => {
  const title = `routes-intent-list-${Date.now()}`;
  const { intentId } = await insertDeftyTaskCreateWithIntent(title);

  const res = await app().request('/api/work-intents?status=proposed', { method: 'GET' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.intents), 'expected { intents: [...] }');

  const match = body.intents.find((intent: any) => intent.id === intentId);
  assert.ok(match, 'seeded intent should appear in the proposed list');
  assert.equal(match.title, title);
  assert.equal(match.status, 'proposed');
  assert.equal(match.kind, 'task_candidate');
  assert.equal(match.proposed_action, 'task_create');
});

test('GET /api/work-intents filters hidden and mismatched source messages', async () => {
  const visible = await insertWorkIntentWithSource({
    title: `routes-intent-visible-${Date.now()}`,
    spaceId: VISIBLE_SPACE_ID,
    messageContent: 'visible source message',
  });
  const hidden = await insertWorkIntentWithSource({
    title: `routes-intent-hidden-${Date.now()}`,
    spaceId: HIDDEN_SPACE_ID,
    messageContent: 'hidden source message',
  });
  const mismatched = await insertWorkIntentWithSource({
    title: `routes-intent-redacted-${Date.now()}`,
    spaceId: VISIBLE_SPACE_ID,
    messageSpaceId: HIDDEN_SPACE_ID,
    messageContent: 'redacted source message',
  });

  const res = await app().request('/api/work-intents?status=proposed', { method: 'GET' });
  assert.equal(res.status, 200);
  const body = await res.json();

  const visibleMatch = body.intents.find((intent: any) => intent.id === visible.intentId);
  assert.ok(visibleMatch, 'visible-space intent should appear');
  assert.equal(visibleMatch.source_message_content, 'visible source message');
  assert.equal(visibleMatch.space_name, 'Actions Routes Visible');

  const hiddenMatch = body.intents.find((intent: any) => intent.id === hidden.intentId);
  assert.equal(hiddenMatch, undefined, 'hidden-space intent should not appear');

  const mismatchedMatch = body.intents.find((intent: any) => intent.id === mismatched.intentId);
  assert.equal(
    mismatchedMatch,
    undefined,
    'intent with a source message outside its claimed space should not appear',
  );

  const hiddenDetail = await app().request(`/api/work-intents/${hidden.intentId}`, {
    method: 'GET',
  });
  assert.equal(hiddenDetail.status, 404);
});

test('GET /api/work-intents filters by space_id while preserving source-message receipts', async () => {
  const visible = await insertWorkIntentWithSource({
    title: `routes-space-filter-visible-${Date.now()}`,
    spaceId: VISIBLE_SPACE_ID,
    messageContent: 'visible source message for space filter',
  });
  const legacyVisible = await insertWorkIntentWithSource({
    title: `routes-space-filter-legacy-${Date.now()}`,
    spaceId: VISIBLE_SPACE_ID,
    intentSpaceId: null,
    messageContent: 'legacy source message for space filter',
  });
  const global = await insertDeftyTaskCreateWithIntent(`routes-space-filter-global-${Date.now()}`);

  const res = await app().request(`/api/work-intents?space_id=${VISIBLE_SPACE_ID}&limit=100`, { method: 'GET' });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.ok(
    body.intents.some((intent: any) => intent.id === visible.intentId),
    'intent with matching space_id should appear',
  );
  assert.ok(
    body.intents.some((intent: any) => intent.id === legacyVisible.intentId),
    'intent without space_id should still appear when its source message is in the requested space',
  );
  assert.equal(
    body.intents.some((intent: any) => intent.id === global.intentId),
    false,
    'global/source-less capture should not appear in a space-scoped receipt feed',
  );
});

test('GET /api/agent action surfaces hide Defty captures from private spaces', async () => {
  const visible = await insertDeftyCaptureActionWithSource({
    title: `routes-visible-capture-action-${Date.now()}`,
    spaceId: VISIBLE_SPACE_ID,
    messageContent: 'visible capture action source',
  });
  const hidden = await insertDeftyCaptureActionWithSource({
    title: `routes-hidden-capture-action-${Date.now()}`,
    spaceId: HIDDEN_SPACE_ID,
    messageContent: 'hidden capture action source',
  });

  const pendingRes = await app().request('/api/agent/actions/pending', { method: 'GET' });
  assert.equal(pendingRes.status, 200);
  const pendingBody = await pendingRes.json();
  assert.ok(
    pendingBody.actions.some((action: any) => action.id === visible.actionId),
    'visible capture action should appear in pending approvals',
  );
  const visiblePending = pendingBody.actions.find((action: any) => action.id === visible.actionId);
  assert.equal(visiblePending.source_message_content, 'visible capture action source');
  assert.equal(visiblePending.params.source_message_content, 'visible capture action source');
  assert.equal(
    pendingBody.actions.some((action: any) => action.id === hidden.actionId),
    false,
    'hidden capture action should not appear in pending approvals',
  );

  const inlineRes = await app().request(
    `/api/agent/actions/pending-by-space?space_id=${VISIBLE_SPACE_ID}`,
    { method: 'GET' },
  );
  assert.equal(inlineRes.status, 200);
  const inlineBody = await inlineRes.json();
  assert.equal(
    inlineBody.some((action: any) => action.id === visible.actionId),
    false,
    'Defty capture actions should not appear as inline chat approval cards',
  );

  const recentRes = await app().request('/api/agent/actions/recent?limit=50', { method: 'GET' });
  assert.equal(recentRes.status, 200);
  const recentBody = await recentRes.json();
  assert.ok(
    recentBody.actions.some((action: any) => action.id === visible.actionId),
    'visible capture action should appear in recent activity',
  );
  assert.equal(
    recentBody.actions.some((action: any) => action.id === hidden.actionId),
    false,
    'hidden capture action should not appear in recent activity',
  );

  const historyRes = await app().request('/api/agent/actions', { method: 'GET' });
  assert.equal(historyRes.status, 200);
  const historyBody = await historyRes.json();
  assert.ok(
    historyBody.some((action: any) => action.id === visible.actionId),
    'visible capture action should appear in action history',
  );
  assert.equal(
    historyBody.some((action: any) => action.id === hidden.actionId),
    false,
    'hidden capture action should not appear in action history',
  );
});

test('GET /api/agent/actions/pending-by-space hides Defty captures with hidden source metadata', async () => {
  const mismatched = await insertDeftyCaptureActionWithMismatchedSource({
    title: `routes-mismatched-inline-source-${Date.now()}`,
    visibleSpaceId: VISIBLE_SPACE_ID,
    hiddenSpaceId: HIDDEN_SPACE_ID,
  });

  const globalRes = await app().request('/api/agent/actions/pending', { method: 'GET' });
  assert.equal(globalRes.status, 200);
  const globalBody = await globalRes.json();
  assert.equal(
    globalBody.actions.some((action: any) => action.id === mismatched.actionId),
    false,
    'global pending approvals should hide captures whose source points at a hidden space',
  );

  const inlineRes = await app().request(
    `/api/agent/actions/pending-by-space?space_id=${VISIBLE_SPACE_ID}`,
    { method: 'GET' },
  );
  assert.equal(inlineRes.status, 200);
  const inlineBody = await inlineRes.json();
  assert.equal(
    inlineBody.some((action: any) => action.id === mismatched.actionId),
    false,
    'inline approval cards must also hide captures whose source metadata points at a hidden space',
  );
});

test('GET /api/agent/actions/:id/receipt respects hidden Defty capture ACL', async () => {
  const visible = await insertDeftyCaptureActionWithSource({
    title: `routes-visible-receipt-${Date.now()}`,
    spaceId: VISIBLE_SPACE_ID,
    messageContent: 'visible receipt source',
  });
  const hidden = await insertDeftyCaptureActionWithSource({
    title: `routes-hidden-receipt-${Date.now()}`,
    spaceId: HIDDEN_SPACE_ID,
    messageContent: 'hidden receipt source',
  });

  await withClient(async (c) => {
    for (const actionId of [visible.actionId, hidden.actionId]) {
      await c.query(
        `INSERT INTO action_receipts
          (id, org_id, action_id, employee_id, proposer, proposer_id, approver_id,
           decision, action_name, action_params_json, result_json, signature_hmac)
         VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty', $4, $5,
           'rejected', 'task_create', '{}'::jsonb, NULL, 'test-signature')`,
        [ORG_ID, actionId, EMP_ID, SHADOW_USER_ID, APPROVER_USER_ID],
      );
    }
  });

  const visibleRes = await app().request(`/api/agent/actions/${visible.actionId}/receipt`, {
    method: 'GET',
  });
  assert.equal(visibleRes.status, 200);

  const hiddenRes = await app().request(`/api/agent/actions/${hidden.actionId}/receipt`, {
    method: 'GET',
  });
  assert.equal(hiddenRes.status, 404);
});

test('GET /api/agent expiry pass does not mutate hidden Defty captures', async () => {
  const hidden = await insertDeftyCaptureActionWithSource({
    title: `routes-hidden-stale-capture-${Date.now()}`,
    spaceId: HIDDEN_SPACE_ID,
    messageContent: 'hidden stale capture action source',
  });

  await withClient(async (c) => {
    await c.query(
      `UPDATE agent_actions
          SET created_at = NOW() - INTERVAL '25 hours',
              conversation_id = $2
        WHERE id = $1`,
      [hidden.actionId, HIDDEN_SPACE_ID],
    );
  });

  const pendingRes = await app().request('/api/agent/actions/pending', { method: 'GET' });
  assert.equal(pendingRes.status, 200);
  const pendingBody = await pendingRes.json();
  assert.equal(
    pendingBody.actions.some((action: any) => action.id === hidden.actionId),
    false,
    'hidden stale capture should not appear in pending approvals',
  );

  const conversationRes = await app().request(
    `/api/agent/conversations/${HIDDEN_SPACE_ID}/messages`,
    { method: 'GET' },
  );
  assert.equal(conversationRes.status, 404);

  const historyRes = await app().request('/api/agent/actions', { method: 'GET' });
  assert.equal(historyRes.status, 200);
  const historyBody = await historyRes.json();
  assert.equal(
    historyBody.some((action: any) => action.id === hidden.actionId),
    false,
    'hidden stale capture should not appear in action history',
  );

  await withClient(async (c) => {
    const action = await c.query(
      `SELECT approval_status FROM agent_actions WHERE id = $1`,
      [hidden.actionId],
    );
    assert.equal(
      action.rows[0].approval_status,
      'pending',
      'hidden stale capture must not be expired by a viewer who cannot see its source',
    );
  });
});

test('attention maintenance expires linked proposed work intents', async () => {
  const title = `routes-intent-expire-${Date.now()}`;
  const { actionId, intentId } = await insertDeftyTaskCreateWithIntent(title);

  await withClient(async (c) => {
    await c.query(
      `UPDATE agent_actions
          SET created_at = NOW() - INTERVAL '48 hours'
        WHERE id = $1`,
      [actionId],
    );
  });

  const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');
  await maintainAttentionSystem(new Date());

  const res = await app().request('/api/agent/actions/pending', { method: 'GET' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(
    body.actions.some((action: any) => action.id === actionId),
    false,
    'expired action should not remain pending',
  );

  await withClient(async (c) => {
    const action = await c.query(
      `SELECT approval_status FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(action.rows[0].approval_status, 'expired');

    const intent = await c.query(
      `SELECT status, failure_reason FROM work_intents WHERE id = $1`,
      [intentId],
    );
    assert.equal(intent.rows[0].status, 'expired');
    assert.equal(intent.rows[0].failure_reason, 'Approval expired');
  });
});

test('POST /api/work-intents/:id/retry reopens failed capture as a fresh proposal', async () => {
  const title = `routes-intent-retry-${Date.now()}`;
  const failed = await insertFailedDeftyTaskIntent(title);

  const retryRes = await app().request(`/api/work-intents/${failed.intentId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.success, true);
  assert.equal(retryBody.intent.retry_of_work_intent_id, failed.intentId);
  assert.ok(retryBody.intent.id);
  assert.ok(retryBody.action.id);

  const secondRetryRes = await app().request(`/api/work-intents/${failed.intentId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(secondRetryRes.status, 200);
  const secondRetryBody = await secondRetryRes.json();
  assert.equal(secondRetryBody.intent.id, retryBody.intent.id);
  assert.equal(secondRetryBody.action.id, retryBody.action.id);

  await withClient(async (c) => {
    const original = await c.query(
      `SELECT status, converted_action_id, failure_reason
         FROM work_intents
        WHERE id = $1`,
      [failed.intentId],
    );
    assert.equal(original.rows[0].status, 'failed');
    assert.equal(original.rows[0].converted_action_id, failed.actionId);
    assert.equal(original.rows[0].failure_reason, 'Project not found');

    const reopened = await c.query(
      `SELECT status, dedupe_key, metadata, proposed_params
         FROM work_intents
        WHERE id = $1`,
      [retryBody.intent.id],
    );
    assert.equal(reopened.rows[0].status, 'proposed');
    assert.notEqual(reopened.rows[0].dedupe_key, failed.dedupeKey);
    assert.equal(reopened.rows[0].metadata.retry_of_work_intent_id, failed.intentId);

    const action = await c.query(
      `SELECT approval_status, approval_tier, source, params
         FROM agent_actions
        WHERE id = $1`,
      [retryBody.action.id],
    );
    assert.equal(action.rows[0].approval_status, 'pending');
    assert.equal(action.rows[0].approval_tier, 'quick');
    assert.equal(action.rows[0].source, 'defty_capture');
    assert.equal(action.rows[0].params.work_intent_id, retryBody.intent.id);
    assert.equal(action.rows[0].params.retry_of_work_intent_id, failed.intentId);

    const retryIntentCount = await c.query(
      `SELECT COUNT(*)::int AS count
         FROM work_intents
        WHERE org_id = $1
          AND metadata->>'retry_of_work_intent_id' = $2`,
      [ORG_ID, failed.intentId],
    );
    assert.equal(retryIntentCount.rows[0].count, 1);

    const retryActionCount = await c.query(
      `SELECT COUNT(*)::int AS count
         FROM agent_actions
        WHERE org_id = $1
          AND params->>'retry_of_work_intent_id' = $2`,
      [ORG_ID, failed.intentId],
    );
    assert.equal(retryActionCount.rows[0].count, 1);
  });

  const approveRes = await app().request(`/api/agent/actions/${retryBody.action.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(approveRes.status, 200);
  const approveBody = await approveRes.json();
  assert.equal(approveBody.status, 'approved', `body: ${JSON.stringify(approveBody)}`);

  await withClient(async (c) => {
    const original = await c.query(
      `SELECT status FROM work_intents WHERE id = $1`,
      [failed.intentId],
    );
    assert.equal(original.rows[0].status, 'failed');

    const reopened = await c.query(
      `SELECT status, converted_action_id, converted_task_id, converted_by
         FROM work_intents
        WHERE id = $1`,
      [retryBody.intent.id],
    );
    assert.equal(reopened.rows[0].status, 'converted');
    assert.equal(reopened.rows[0].converted_action_id, retryBody.action.id);
    assert.ok(reopened.rows[0].converted_task_id);
    assert.equal(reopened.rows[0].converted_by, APPROVER_USER_ID);

    const task = await c.query(
      `SELECT title FROM tasks WHERE id = $1`,
      [reopened.rows[0].converted_task_id],
    );
    assert.equal(task.rows[0].title, title);
  });

  const duplicateRetryRes = await app().request(`/api/work-intents/${failed.intentId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(duplicateRetryRes.status, 409);
  const duplicateRetryBody = await duplicateRetryRes.json();
  assert.equal(duplicateRetryBody.code, 'RETRY_ALREADY_CONVERTED');
});

test('POST /api/work-intents/:id/retry creates a fresh proposal after a retry is rejected', async () => {
  const title = `routes-intent-retry-terminal-${Date.now()}`;
  const failed = await insertFailedDeftyTaskIntent(title);

  const firstRetryRes = await app().request(`/api/work-intents/${failed.intentId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(firstRetryRes.status, 200);
  const firstRetryBody = await firstRetryRes.json();

  const rejectRes = await app().request(`/api/agent/actions/${firstRetryBody.action.id}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'still too noisy' }),
  });
  assert.equal(rejectRes.status, 200);

  const secondRetryRes = await app().request(`/api/work-intents/${failed.intentId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(secondRetryRes.status, 200);
  const secondRetryBody = await secondRetryRes.json();

  assert.notEqual(secondRetryBody.intent.id, firstRetryBody.intent.id);
  assert.notEqual(secondRetryBody.action.id, firstRetryBody.action.id);

  await withClient(async (c) => {
    const intents = await c.query(
      `SELECT id, status, failure_reason
         FROM work_intents
        WHERE org_id = $1
          AND metadata->>'retry_of_work_intent_id' = $2
        ORDER BY created_at ASC`,
      [ORG_ID, failed.intentId],
    );
    assert.equal(intents.rows.length, 2);
    assert.equal(intents.rows[0].id, firstRetryBody.intent.id);
    assert.equal(intents.rows[0].status, 'dismissed');
    assert.equal(intents.rows[0].failure_reason, 'still too noisy');
    assert.equal(intents.rows[1].id, secondRetryBody.intent.id);
    assert.equal(intents.rows[1].status, 'proposed');

    const firstAction = await c.query(
      `SELECT approval_status FROM agent_actions WHERE id = $1`,
      [firstRetryBody.action.id],
    );
    assert.equal(firstAction.rows[0].approval_status, 'rejected');

    const secondAction = await c.query(
      `SELECT approval_status, params
         FROM agent_actions
        WHERE id = $1`,
      [secondRetryBody.action.id],
    );
    assert.equal(secondAction.rows[0].approval_status, 'pending');
    assert.equal(secondAction.rows[0].params.work_intent_id, secondRetryBody.intent.id);
    assert.equal(secondAction.rows[0].params.retry_of_work_intent_id, failed.intentId);
  });
});

test('POST /api/agent/actions/:id/approve executes the write', async () => {
  const title = `routes-approve-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const res = await app().request(`/api/agent/actions/${actionId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'approved', `body: ${JSON.stringify(body)}`);

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status, executed_at FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(r.rows[0].approval_status, 'approved');
    assert.ok(r.rows[0].executed_at);

    const t = await c.query(`SELECT title FROM tasks WHERE title = $1`, [title]);
    assert.equal(t.rows.length, 1);
  });
});

for (const sourceAuthor of ['human', 'employee'] as const) test(`approval confirmation preserves ${sourceAuthor} source authorship`, async () => {
  const title = `routes-confirmation-author-${Date.now()}`;
  const { actionId, approvalMessageId } = await withClient(async (c) => {
    await c.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2) ON CONFLICT DO NOTHING', [VISIBLE_SPACE_ID, SHADOW_USER_ID]);
    const message = await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, metadata)
       VALUES (gen_random_uuid()::text, $1, $2, $3,
         'Read [Playbook](/knowledge/verified). This is pending your approval before creation.',
         '{"citations":[{"url":"/knowledge/verified","title":"Playbook"}]}'::jsonb)
       RETURNING id`,
      [ORG_ID, VISIBLE_SPACE_ID, sourceAuthor === 'human' ? APPROVER_USER_ID : SHADOW_USER_ID],
    );
    const action = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, conversation_id, message_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, 'mention', 'task_create', $6::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        APPROVER_USER_ID,
        EMP_ID,
        VISIBLE_SPACE_ID,
        message.rows[0].id,
        JSON.stringify({ title, project_id: TEST_PROJECT_ID, priority: 'p2' }),
      ],
    );
    return { actionId: action.rows[0].id as string, approvalMessageId: message.rows[0].id as string };
  });

  const res = await app().request(`/api/agent/actions/${actionId}/approve`, { method: 'POST' });
  assert.equal(res.status, 200, await res.clone().text());

  await withClient(async (c) => {
    const confirmation = await c.query(
      `SELECT user_id, metadata->>'requested_by_user_id' AS requested_by_user_id
       FROM messages
       WHERE metadata->>'approval_confirmation_for_message_id' = $1`,
      [approvalMessageId],
    );
    assert.equal(confirmation.rows.length, 1);
    assert.equal(confirmation.rows[0].user_id, SHADOW_USER_ID);
    assert.equal(confirmation.rows[0].requested_by_user_id, APPROVER_USER_ID);
    const original = await c.query('SELECT content, metadata FROM messages WHERE org_id=$1 AND id=$2', [ORG_ID, approvalMessageId]);
    if (sourceAuthor === 'human') {
      assert.equal(original.rows[0].content, 'Read [Playbook](/knowledge/verified). This is pending your approval before creation.');
      assert.deepEqual(original.rows[0].metadata, { citations: [{ url: '/knowledge/verified', title: 'Playbook' }] });
      const count = await c.query('SELECT count(*)::int AS n FROM tasks WHERE title=$1', [title]);
      assert.equal(count.rows[0].n, 1);
      return;
    }
    // The proposal loses its stale approval prompt and keeps its factual
    // prose; the outcome lives only in the confirmation message so the Done
    // summary is not rendered twice. Metadata preserves the original body.
    assert.doesNotMatch(original.rows[0].content, /Created/i);
    assert.doesNotMatch(original.rows[0].content, /pending your approval/);
    assert.match(original.rows[0].content, /\[Playbook\]\(\/knowledge\/verified\)/);
    assert.deepEqual(original.rows[0].metadata.citations, [{ url: '/knowledge/verified', title: 'Playbook' }]);
    assert.match(original.rows[0].metadata.approval_proposal_original_content, /pending your approval/);
  });
});

test('the final rejected decision posts one settled-group confirmation', async () => {
  const insertGroup = (label: string, action = 'task_create') => withClient(async (c) => {
    const message = await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, metadata)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, '{}'::jsonb)
       RETURNING id`,
      [ORG_ID, VISIBLE_SPACE_ID, SHADOW_USER_ID, `Read [Playbook](/knowledge/verified). Please review ${label}. This is pending your approval before creation.`],
    );
    const actions = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, conversation_id, message_id, source, action, params,
         approval_tier, approval_status)
       VALUES
        (gen_random_uuid()::text, $1, $2, $3, $4, $5, 'mention', $6, $7::jsonb, 'quick', 'pending'),
        (gen_random_uuid()::text, $1, $2, $3, $4, $5, 'mention', $6, $8::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        APPROVER_USER_ID,
        EMP_ID,
        VISIBLE_SPACE_ID,
        message.rows[0].id,
        action,
        JSON.stringify({
          title: `${label} first`, project_id: TEST_PROJECT_ID,
          resolved_project_id: TEST_PROJECT_ID, project_name: TEST_PROJECT_NAME, priority: 'p2',
        }),
        JSON.stringify({
          title: `${label} second`, project_id: TEST_PROJECT_ID,
          resolved_project_id: TEST_PROJECT_ID, project_name: TEST_PROJECT_NAME, priority: 'p2',
        }),
      ],
    );
    return {
      messageId: message.rows[0].id as string,
      actionIds: actions.rows.map((row) => row.id as string),
    };
  });
  const confirmationFor = (messageId: string) => withClient(async (c) => c.query(
    `SELECT content, user_id, metadata
       FROM messages
      WHERE org_id = $1
        AND metadata->>'approval_confirmation_for_message_id' = $2`,
    [ORG_ID, messageId],
  ));

  const rejected = await insertGroup(`all-rejected-${Date.now()}`);
  assert.equal((await app().request(`/api/agent/actions/${rejected.actionIds[0]}/reject`, {
    method: 'POST', body: JSON.stringify({ reason: 'skip first' }),
  })).status, 200);
  assert.equal((await confirmationFor(rejected.messageId)).rowCount, 0);
  const partialProposal = await withClient(c => c.query('SELECT content, metadata FROM messages WHERE org_id=$1 AND id=$2', [ORG_ID, rejected.messageId]));
  assert.match(partialProposal.rows[0].content, /pending your approval/);
  assert.equal(partialProposal.rows[0].metadata.approval_resolution_message_id, undefined);
  assert.equal((await app().request(`/api/agent/actions/${rejected.actionIds[1]}/reject`, {
    method: 'POST', body: JSON.stringify({ reason: 'skip second' }),
  })).status, 200);
  const rejectedConfirmation = await confirmationFor(rejected.messageId);
  assert.equal(rejectedConfirmation.rowCount, 1);
  assert.match(rejectedConfirmation.rows[0].content, /rejected 2 proposed actions/i);
  assert.equal(rejectedConfirmation.rows[0].user_id, SHADOW_USER_ID);
  const resolvedProposal = await withClient(c => c.query('SELECT content, metadata FROM messages WHERE org_id=$1 AND id=$2', [ORG_ID, rejected.messageId]));
  assert.match(resolvedProposal.rows[0].content, /\[Playbook\]\(\/knowledge\/verified\)/);
  assert.doesNotMatch(resolvedProposal.rows[0].content, /pending your approval/);
  assert.match(resolvedProposal.rows[0].metadata.approval_proposal_original_content, /pending your approval/);
  assert.equal(resolvedProposal.rows[0].metadata.agent_blocks[0].text, resolvedProposal.rows[0].content);
  const lateStreamOverwrite = await withClient(c => c.query("UPDATE messages SET content='Queued stale approval' WHERE org_id=$1 AND id=$2 AND metadata->>'approval_resolution_message_id' IS NULL RETURNING id", [ORG_ID, rejected.messageId]));
  assert.equal(lateStreamOverwrite.rowCount, 0, 'resolved proposal fences a late streaming pending copy');
  assert.deepEqual(
    [...rejectedConfirmation.rows[0].metadata.rejected_action_ids].sort(),
    [...rejected.actionIds].sort(),
  );

  const legacyRejected = await insertGroup(`legacy-all-rejected-${Date.now()}`, 'create_task');
  for (const actionId of legacyRejected.actionIds) {
    assert.equal((await app().request(`/api/agent/actions/${actionId}/reject`, {
      method: 'POST', body: JSON.stringify({ reason: 'skip legacy action' }),
    })).status, 200);
  }
  const legacyConfirmation = await confirmationFor(legacyRejected.messageId);
  assert.equal(legacyConfirmation.rowCount, 1);
  assert.match(legacyConfirmation.rows[0].content, /rejected 2 proposed actions/i);
  assert.deepEqual(
    [...legacyConfirmation.rows[0].metadata.rejected_action_ids].sort(),
    [...legacyRejected.actionIds].sort(),
  );

  const concurrent = await insertGroup(`concurrent-all-rejected-${Date.now()}`);
  const concurrentResponses = await Promise.all(concurrent.actionIds.map((actionId) => app().request(
    `/api/agent/actions/${actionId}/reject`,
    { method: 'POST', body: JSON.stringify({ reason: 'concurrent rejection' }) },
  )));
  assert.deepEqual(concurrentResponses.map((response) => response.status), [200, 200]);
  assert.equal(
    (await confirmationFor(concurrent.messageId)).rowCount,
    1,
    'concurrent final decisions must converge on one group confirmation',
  );

  const mixedLabel = `mixed-${Date.now()}`;
  const mixed = await insertGroup(mixedLabel);
  assert.equal((await app().request(`/api/agent/actions/${mixed.actionIds[0]}/approve`, {
    method: 'POST', body: JSON.stringify({}),
  })).status, 200);
  assert.equal((await confirmationFor(mixed.messageId)).rowCount, 0);
  assert.equal((await app().request(`/api/agent/actions/${mixed.actionIds[1]}/reject`, {
    method: 'POST', body: JSON.stringify({ reason: 'skip second' }),
  })).status, 200);
  const mixedConfirmation = await confirmationFor(mixed.messageId);
  assert.equal(mixedConfirmation.rowCount, 1);
  assert.match(mixedConfirmation.rows[0].content, /Created /);
  assert.match(mixedConfirmation.rows[0].content, /rejected 1 proposed action/i);
  // The room reads what kind of thing it was; its title is on the card.
  assert.match(mixedConfirmation.rows[0].content, /\n- task create\.$/);
  assert.doesNotMatch(mixedConfirmation.rows[0].content, new RegExp(mixedLabel));
  assert.deepEqual(
    mixedConfirmation.rows[0].metadata.confirmed_action_ids,
    [mixed.actionIds[0]],
  );
  assert.deepEqual(
    mixedConfirmation.rows[0].metadata.rejected_action_ids,
    [mixed.actionIds[1]],
  );
  assert.equal((await app().request(`/api/agent/actions/${mixed.actionIds[1]}/reject`, {
    method: 'POST', body: JSON.stringify({ reason: 'repeat rejection' }),
  })).status, 200);
  const mixedRejectionContext = await withClient(async (c) => c.query<{
    user_id: string;
    metadata: Record<string, any>;
  }>(
    `SELECT user_id, metadata
       FROM messages
      WHERE org_id = $1
        AND space_id = $2
        AND metadata->>'approval_rejection_result_for_action_id' = $3`,
    [ORG_ID, VISIBLE_SPACE_ID, mixed.actionIds[1]],
  ));
  assert.equal(
    mixedRejectionContext.rowCount,
    1,
    'a compiler action without a tool-use id still needs an exact user rejection in continuation history',
  );
  assert.equal(mixedRejectionContext.rows[0].user_id, APPROVER_USER_ID);
  assert.deepEqual(
    mixedRejectionContext.rows[0].metadata.agent_blocks.map((block: { type: string }) => block.type),
    ['text'],
    'tool-less compiler actions must not invent an orphan tool result',
  );
  assert.match(
    mixedRejectionContext.rows[0].metadata.agent_blocks[0].text,
    new RegExp(`user rejected the task create \\"${mixedLabel} second\\" action`, 'i'),
  );
  assert.match(
    mixedRejectionContext.rows[0].metadata.agent_blocks[0].text,
    /new explicit user request/i,
  );

});

test('approving the last card in a proposal posts the Done summary once', async () => {
  const label = `done-once-${Date.now()}`;
  const deftyUserId = await withClient(async (c) => {
    const existing = await c.query<{ id: string }>(
      `SELECT id FROM users WHERE email = 'deft-agent@system.local' LIMIT 1`,
    );
    if (existing.rows.length > 0) return existing.rows[0].id;
    const inserted = await c.query<{ id: string }>(
      `INSERT INTO users (id, email, name, kind, is_agent)
       VALUES ('test-actions-routes-defty', 'deft-agent@system.local', 'Defty', 'agent', true)
       ON CONFLICT (email) DO UPDATE SET name = 'Defty', kind = 'agent', is_agent = true
       RETURNING id`,
    );
    if (inserted.command === 'INSERT') createdDeftyUserId = inserted.rows[0].id;
    return inserted.rows[0].id;
  });

  const group = await withClient(async (c) => {
    const message = await c.query<{ id: string }>(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, metadata)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, '{}'::jsonb)
       RETURNING id`,
      [
        ORG_ID,
        VISIBLE_SPACE_ID,
        deftyUserId,
        `I will file two tasks for ${label}. This is pending your approval before creation.`,
      ],
    );
    const actions = await c.query<{ id: string }>(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, conversation_id, message_id, source, action, params,
         approval_tier, approval_status)
       VALUES
        (gen_random_uuid()::text, $1, $2, NULL, $3, $4, 'defty', 'create_task', $5::jsonb, 'quick', 'pending'),
        (gen_random_uuid()::text, $1, $2, NULL, $3, $4, 'defty', 'create_task', $6::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        APPROVER_USER_ID,
        VISIBLE_SPACE_ID,
        message.rows[0].id,
        JSON.stringify({
          title: `${label} first`, project_id: TEST_PROJECT_ID,
          resolved_project_id: TEST_PROJECT_ID, project_name: TEST_PROJECT_NAME, priority: 'p2',
        }),
        JSON.stringify({
          title: `${label} second`, project_id: TEST_PROJECT_ID,
          resolved_project_id: TEST_PROJECT_ID, project_name: TEST_PROJECT_NAME, priority: 'p2',
        }),
      ],
    );
    return { messageId: message.rows[0].id, actionIds: actions.rows.map((row) => row.id) };
  });

  // Back-to-back approval of the two cards in the same proposal.
  for (const actionId of group.actionIds) {
    assert.equal((await app().request(`/api/agent/actions/${actionId}/approve`, {
      method: 'POST', body: JSON.stringify({}),
    })).status, 200);
  }

  const confirmation = await withClient(async (c) => c.query<{
    content: string;
    metadata: Record<string, any>;
  }>(
    `SELECT content, metadata
       FROM messages
      WHERE org_id = $1
        AND metadata->>'approval_confirmation_for_message_id' = $2`,
    [ORG_ID, group.messageId],
  ));
  assert.equal(confirmation.rowCount, 1, 'the settled group posts exactly one confirmation message');
  assert.match(confirmation.rows[0].content, /^Done - completed 2 approved actions\./);
  assert.match(confirmation.rows[0].content, new RegExp(`${label} first`));
  assert.match(confirmation.rows[0].content, new RegExp(`${label} second`));
  assert.deepEqual(
    [...confirmation.rows[0].metadata.confirmed_action_ids].sort(),
    [...group.actionIds].sort(),
  );

  // The proposal body is cleaned of its stale approval prompt, but it must not
  // restate the outcome: that is the confirmation message's job, and repeating
  // it here is what rendered the "Done" summary twice after the second click.
  const proposal = await withClient(async (c) => c.query<{
    content: string;
    metadata: Record<string, any>;
  }>(
    `SELECT content, metadata FROM messages WHERE org_id = $1 AND id = $2`,
    [ORG_ID, group.messageId],
  ));
  assert.match(proposal.rows[0].content, new RegExp(`I will file two tasks for ${label}\\.`));
  assert.doesNotMatch(proposal.rows[0].content, /pending your approval/i);
  assert.doesNotMatch(
    proposal.rows[0].content,
    /Done -/i,
    'the proposal must not repeat the confirmation summary',
  );
  assert.doesNotMatch(
    proposal.rows[0].content,
    new RegExp(`${label} first`),
    'the proposal must not repeat the approved-action list',
  );
  assert.match(
    proposal.rows[0].metadata.approval_proposal_original_content,
    /pending your approval/i,
  );
});

test('rejected tool action records one exact continuation result', async () => {
  const toolUseId = `reject-tool-${Date.now()}`;
  const actionId = await withClient(async (c) => {
    const message = await c.query<{ id: string }>(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, metadata)
       VALUES (gen_random_uuid()::text, $1, $2, $3, '', $4::jsonb)
       RETURNING id`,
      [ORG_ID, VISIBLE_SPACE_ID, SHADOW_USER_ID, JSON.stringify({
        hidden: true,
        agent_blocks: [{
          type: 'tool_use',
          id: toolUseId,
          name: 'create_task',
          input: { title: 'Rejected continuation task' },
        }],
      })],
    );
    const action = await c.query<{ id: string }>(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, conversation_id, message_id, tool_use_id,
         source, action, params, approval_tier, approval_status)
       VALUES
        (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6,
         'mention', 'create_task', $7::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        APPROVER_USER_ID,
        EMP_ID,
        VISIBLE_SPACE_ID,
        message.rows[0].id,
        toolUseId,
        JSON.stringify({
          title: 'Rejected continuation task',
          project_name: '',
          assignee_name: '',
        }),
      ],
    );
    return action.rows[0].id;
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await app().request(`/api/agent/actions/${actionId}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'Do not create this task' }),
    });
    assert.equal(response.status, 200);
  }

  const resultMessages = await withClient(async (c) => c.query<{ metadata: Record<string, any> }>(
    `SELECT metadata
       FROM messages
      WHERE org_id = $1
        AND space_id = $2
        AND metadata->>'approval_rejection_result_for_action_id' = $3`,
    [ORG_ID, VISIBLE_SPACE_ID, actionId],
  ));
  assert.equal(resultMessages.rowCount, 1);
  const [block, rejectionContext] = resultMessages.rows[0].metadata.agent_blocks;
  assert.equal(block.type, 'tool_result');
  assert.equal(block.tool_use_id, toolUseId);
  assert.equal(block.is_error, true);
  assert.deepEqual(JSON.parse(block.content), {
    status: 'rejected',
    action: 'create_task',
    retry_requires_explicit_user_request: true,
  });
  assert.equal(rejectionContext.type, 'text');
  assert.match(rejectionContext.text, /user rejected the create task "Rejected continuation task" action/i);
  assert.match(rejectionContext.text, /new explicit user request/i);
});

test('rejection waits for an executing approved sibling before confirming the group once', async () => {
  const label = `mixed-in-flight-${Date.now()}`;
  const group = await withClient(async (c) => {
    const message = await c.query<{ id: string }>(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, metadata)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, '{}'::jsonb)
       RETURNING id`,
      [ORG_ID, VISIBLE_SPACE_ID, APPROVER_USER_ID, `Please review ${label}.`],
    );
    const actions = await c.query<{ id: string }>(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, conversation_id, message_id, source, action, params,
         approval_tier, approval_status)
       VALUES
        (gen_random_uuid()::text, $1, $2, $3, $4, $5, 'mention', 'task_create', $6::jsonb, 'quick', 'pending'),
        (gen_random_uuid()::text, $1, $2, $3, $4, $5, 'mention', 'task_create', $7::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        APPROVER_USER_ID,
        EMP_ID,
        VISIBLE_SPACE_ID,
        message.rows[0].id,
        JSON.stringify({
          title: `${label} execute`, project_id: TEST_PROJECT_ID,
          resolved_project_id: TEST_PROJECT_ID, project_name: TEST_PROJECT_NAME, priority: 'p2',
        }),
        JSON.stringify({
          title: `${label} reject`, project_id: TEST_PROJECT_ID,
          resolved_project_id: TEST_PROJECT_ID, project_name: TEST_PROJECT_NAME, priority: 'p2',
        }),
      ],
    );
    return { messageId: message.rows[0].id, actionIds: actions.rows.map((row) => row.id) };
  });
  const confirmationFor = () => withClient(async (c) => c.query<{ metadata: Record<string, unknown> }>(
    `SELECT metadata FROM messages
      WHERE org_id = $1
        AND metadata->>'approval_confirmation_for_message_id' = $2`,
    [ORG_ID, group.messageId],
  ));

  const projectLock = new pg.Client({ connectionString: DATABASE_URL });
  await projectLock.connect();
  await projectLock.query('BEGIN');
  await projectLock.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [TEST_PROJECT_ID]);
  const approvalRequest = app().request(`/api/agent/actions/${group.actionIds[0]}/approve`, {
    method: 'POST', body: JSON.stringify({}),
  });
  let executing = false;
  let rejectionStatus = -1;
  let confirmationCountWhileExecuting = -1;
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const action = await withClient(async (c) => c.query<{ approval_status: string; executed_at: Date | null }>(
        'SELECT approval_status, executed_at FROM agent_actions WHERE id = $1',
        [group.actionIds[0]],
      ));
      if (action.rows[0]?.approval_status === 'approved' && action.rows[0]?.executed_at === null) {
        executing = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (executing) {
      rejectionStatus = (await app().request(`/api/agent/actions/${group.actionIds[1]}/reject`, {
        method: 'POST', body: JSON.stringify({ reason: 'skip while sibling executes' }),
      })).status;
      confirmationCountWhileExecuting = (await confirmationFor()).rowCount ?? 0;
    }
  } finally {
    await projectLock.query('COMMIT').catch(() => projectLock.query('ROLLBACK'));
    await projectLock.end();
  }

  const approvalResponse = await approvalRequest;
  const finalConfirmation = await confirmationFor();
  assert.equal(executing, true, 'approval route must reach its approved, executing claim');
  assert.equal(rejectionStatus, 200);
  assert.equal(
    confirmationCountWhileExecuting,
    0,
    'a rejected sibling must not confirm the group while an approved action is still executing',
  );
  assert.equal(approvalResponse.status, 200);
  assert.equal(finalConfirmation.rowCount, 1);
  assert.deepEqual(finalConfirmation.rows[0].metadata.confirmed_action_ids, [group.actionIds[0]]);
  assert.deepEqual(finalConfirmation.rows[0].metadata.rejected_action_ids, [group.actionIds[1]]);
});

test('POST approve task_create repairs stale project counter before insert', async () => {
  const title = `routes-counter-drift-${Date.now()}`;
  let projectId: string | null = null;
  let actionId: string | null = null;

  try {
    await withClient(async (c) => {
      const project = await c.query(
        `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
         VALUES (gen_random_uuid()::text, $1, $2, 'DRIFT', $3, 0)
         RETURNING id`,
        [ORG_ID, `Counter Drift ${Date.now()}`, SHADOW_USER_ID],
      );
      projectId = project.rows[0].id as string;

      await c.query(
        `INSERT INTO tasks
           (id, org_id, project_id, number, title, status, priority, created_by, is_deleted)
         VALUES (gen_random_uuid()::text, $1, $2, 7, 'Existing high-number task', 'todo', 'p2', $3, false)`,
        [ORG_ID, projectId, SHADOW_USER_ID],
      );

      const action = await c.query(
        `INSERT INTO agent_actions
          (id, org_id, user_id, agent_employee_id, source, action, params,
           approval_tier, approval_status)
         VALUES (gen_random_uuid()::text, $1, $2, $3, 'mcp', 'task_create', $4::jsonb, 'quick', 'pending')
         RETURNING id`,
        [
          ORG_ID,
          SHADOW_USER_ID,
          EMP_ID,
          JSON.stringify({
            caller_employee_slug: EMP_SLUG,
            title,
            project_id: projectId,
            priority: 'p2',
          }),
        ],
      );
      actionId = action.rows[0].id as string;
    });

    const res = await app().request(`/api/agent/actions/${actionId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'approved', `body: ${JSON.stringify(body)}`);
    assert.equal(body.result.number, 8);

    await withClient(async (c) => {
      const created = await c.query(
        `SELECT number FROM tasks WHERE project_id = $1 AND title = $2`,
        [projectId, title],
      );
      assert.equal(created.rows.length, 1);
      assert.equal(created.rows[0].number, 8);

      const project = await c.query(
        `SELECT task_counter FROM projects WHERE id = $1`,
        [projectId],
      );
      assert.equal(project.rows[0].task_counter, 8);
    });
  } finally {
    await withClient(async (c) => {
      if (actionId) {
        await c.query(`DELETE FROM action_receipts WHERE action_id = $1`, [actionId]);
        await c.query(`DELETE FROM agent_actions WHERE id = $1`, [actionId]);
      }
      if (projectId) {
        await c.query(
          `DELETE FROM task_activity
           WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)`,
          [projectId],
        );
        await c.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
        await c.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
      }
    });
  }
});

test('POST approve on Defty work capture converts the work intent', async () => {
  const title = `routes-intent-approve-${Date.now()}`;
  const { actionId, intentId } = await insertDeftyTaskCreateWithIntent(title);

  const res = await app().request(`/api/agent/actions/${actionId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'approved', `body: ${JSON.stringify(body)}`);

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT status, converted_action_id, converted_task_id, converted_by, converted_at
         FROM work_intents
        WHERE id = $1`,
      [intentId],
    );
    assert.equal(r.rows[0].status, 'converted');
    assert.equal(r.rows[0].converted_action_id, actionId);
    assert.ok(r.rows[0].converted_task_id, 'converted intent should link to the created task');
    assert.equal(r.rows[0].converted_by, APPROVER_USER_ID);
    assert.ok(r.rows[0].converted_at);

    const task = await c.query(
      `SELECT title FROM tasks WHERE id = $1`,
      [r.rows[0].converted_task_id],
    );
    assert.equal(task.rows[0].title, title);
  });
});

test('POST reject after Defty work capture approval leaves the intent converted', async () => {
  const title = `routes-intent-late-reject-${Date.now()}`;
  const { actionId, intentId } = await insertDeftyTaskCreateWithIntent(title);

  const approveRes = await app().request(`/api/agent/actions/${actionId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(approveRes.status, 200);

  const rejectRes = await app().request(`/api/agent/actions/${actionId}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'too late' }),
  });
  assert.equal(rejectRes.status, 200);
  const rejectBody = await rejectRes.json();
  assert.equal(rejectBody.status, 'approved');

  await withClient(async (c) => {
    const intent = await c.query(
      `SELECT status, converted_action_id, dismissed_by, failure_reason
         FROM work_intents
        WHERE id = $1`,
      [intentId],
    );
    assert.equal(intent.rows[0].status, 'converted');
    assert.equal(intent.rows[0].converted_action_id, actionId);
    assert.equal(intent.rows[0].dismissed_by, null);
    assert.equal(intent.rows[0].failure_reason, null);

    const tasks = await c.query(
      `SELECT COUNT(*)::int AS count FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(tasks.rows[0].count, 1, 'late reject must not duplicate or delete the task');
  });
});

test('POST approve: a real database error returns no SQL, parameter values or table names', async () => {
  const title = `routes-db-error-secret-${Date.now()}`;
  const actionId = await insertPendingLegacyTaskCreate(title);
  await assignApprover(actionId);
  const fn = `test_fail_task_insert_${Date.now()}`;
  await withClient(async (c) => {
    await c.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.title LIKE 'routes-db-error-secret-%' THEN RAISE EXCEPTION 'forced failure'; END IF; RETURN NEW; END $$`);
    await c.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  });
  try {
    const res = await app().request(`/api/agent/actions/${actionId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    for (const leak of ['Failed query', 'insert into', '"tasks"', title, 'params:', 'forced failure']) {
      assert.ok(!text.includes(leak), `${leak} leaked: ${text}`);
    }
    const body = JSON.parse(text);
    assert.match(String(body.error), /server error\. Reference: [0-9a-f]{8}/);
    await withClient(async (c) => {
      const r = await c.query(`SELECT error FROM agent_actions WHERE id = $1`, [actionId]);
      assert.ok(!String(r.rows[0].error).includes(title), 'the stored error carries no values either');
    });
  } finally {
    await withClient(async (c) => {
      await c.query(`DROP TRIGGER IF EXISTS ${fn} ON tasks`);
      await c.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    });
  }
});

test('POST approve on failed legacy action answers pending-and-retryable (200) and leaves it pending', async () => {
  const title = `routes-legacy-fail-${Date.now()}`;
  const actionId = await insertLegacyCreateTaskWithoutProject(title);
  await assignApprover(actionId);

  const res = await app().request(`/api/agent/actions/${actionId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'pending');
  assert.equal(body.retryable, true);
  assert.equal(body.error, 'Project not found');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status, error FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(r.rows[0].approval_status, 'pending');
    assert.equal(r.rows[0].error, 'Project not found');

    const t = await c.query(`SELECT id FROM tasks WHERE title = $1`, [title]);
    assert.equal(t.rows.length, 0, 'failed legacy approve must not create a task');
  });
});

test('POST /api/agent/actions/:id/reject with reason records reason', async () => {
  const title = `routes-reject-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const res = await app().request(`/api/agent/actions/${actionId}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'looks unsafe' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'rejected');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status, error FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(r.rows[0].approval_status, 'rejected');
    assert.equal(r.rows[0].error, 'looks unsafe');
    const t = await c.query(`SELECT id FROM tasks WHERE title = $1`, [title]);
    assert.equal(t.rows.length, 0, 'reject must not create a task');
  });
});

test('rejecting a module mutation terminalizes and removes record values and retry keys', async () => {
  const sentinel = `private-contact-${Date.now()}`;
  const idempotencyKey = `private-key-${Date.now()}`;
  const actionId = await insertPendingModuleCreate(sentinel, idempotencyKey);

  const res = await app().request(`/api/agent/actions/${actionId}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'not approved' }),
  });
  assert.equal(res.status, 200);

  await withClient(async (c) => {
    const result = await c.query(
      `SELECT approval_status, executed_at, params::text AS params
         FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(result.rows[0].approval_status, 'rejected');
    assert.doesNotMatch(result.rows[0].params, new RegExp(sentinel));
    assert.doesNotMatch(result.rows[0].params, new RegExp(idempotencyKey));
  });
});

test('POST reject on Defty work capture dismisses the work intent', async () => {
  const title = `routes-intent-reject-${Date.now()}`;
  const { actionId, intentId } = await insertDeftyTaskCreateWithIntent(title);

  const res = await app().request(`/api/agent/actions/${actionId}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'not actually work' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'rejected');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT status, converted_action_id, dismissed_by, dismissed_at, failure_reason
         FROM work_intents
        WHERE id = $1`,
      [intentId],
    );
    assert.equal(r.rows[0].status, 'dismissed');
    assert.equal(r.rows[0].converted_action_id, actionId);
    assert.equal(r.rows[0].dismissed_by, APPROVER_USER_ID);
    assert.ok(r.rows[0].dismissed_at);
    assert.equal(r.rows[0].failure_reason, 'not actually work');

    const task = await c.query(`SELECT id FROM tasks WHERE title = $1`, [title]);
    assert.equal(task.rows.length, 0, 'reject must not create a task');
  });
});

test('POST approve on unknown action returns 404', async () => {
  const res = await app().request(
    '/api/agent/actions/ghost-action-id/approve',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
  // The existing agent.ts handler filters by org_id first so unknown ids
  // return 404 from the outer check, not the resolver.
  assert.equal(res.status, 404);
});

test('double approve is idempotent via HTTP', async () => {
  const title = `routes-double-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const first = await app().request(
    `/api/agent/actions/${actionId}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
  assert.equal(first.status, 200);

  const second = await app().request(
    `/api/agent/actions/${actionId}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
  assert.equal(second.status, 200, 'second approve should be idempotent 200');
  const body = await second.json();
  assert.equal(body.status, 'approved');

  await withClient(async (c) => {
    const t = await c.query(
      `SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(t.rows[0].n, 1, 'no double task insert');
  });
});

test('legacy Defty create_task approval writes one verified receipt across retries', async () => {
  const title = `routes-legacy-receipt-${Date.now()}`;
  const actionId = await insertPendingLegacyTaskCreate(title);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await app().request(
      `/api/agent/actions/${actionId}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(response.status, 200);
  }

  const receiptResponse = await app().request(`/api/agent/actions/${actionId}/receipt`);
  assert.equal(receiptResponse.status, 200, 'approved legacy action should expose a receipt');
  const receiptBody = await receiptResponse.json() as { verified?: boolean };
  assert.equal(receiptBody.verified, true);

  await withClient(async (c) => {
    const [taskCount, receiptCount] = await Promise.all([
      c.query(`SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1`, [title]),
      c.query(`SELECT COUNT(*)::int AS n FROM action_receipts WHERE action_id = $1`, [actionId]),
    ]);
    assert.equal(taskCount.rows[0].n, 1, 'repeated approval must not duplicate the task');
    assert.equal(receiptCount.rows[0].n, 1, 'repeated approval must not duplicate the receipt');
  });
});
