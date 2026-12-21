/**
 * Phase 6.5 — agent-approval-resolver unit tests.
 *
 * Run: pnpm --filter @deft/api test -- agent-approval-resolver
 *
 * Covers:
 *   1. Approving a pending task_create action runs the executor and marks approved
 *   2. Approving an already-approved action is idempotent (no double-execute)
 *   3. Rejecting a pending action marks rejected without executing
 *   4. Approving by a user not in the org returns 403
 *   5. Approving a non-existent action returns 404
 *   6. Approve then reject returns "already approved" without changing state
 *   7. Inner function is called with the original ctx.trust_level (NOT elevated)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const ORG_ID = '1d7d869a-5e68-48d5-832e-11d8f3bb1dd6';

// Fixture ids — all prefixed so cleanup is safe even across aborted runs.
const EMP_ID = 'test-resolver-emp';
const EMP_SLUG = 'resolver-emp';
const SHADOW_USER_ID = 'test-resolver-shadow-user';
const DEFTY_EMP_ID = 'test-resolver-defty-emp';
const DEFTY_USER_ID = 'test-resolver-defty-user';
const DEFTY_SLUG = 'defty-system';
const APPROVER_USER_ID = 'test-resolver-approver';
const APPROVER_EMAIL = 'resolver-approver@test.local';
const REVIEWER_USER_ID = 'test-resolver-reviewer';
const REVIEWER_EMAIL = 'resolver-reviewer@test.local';
const OTHER_ORG_ID = '00000000-0000-0000-0000-000000000999';
const OUTSIDER_USER_ID = 'test-resolver-outsider';
const OUTSIDER_EMAIL = 'resolver-outsider@test.local';
const FOREIGN_EMP_ID = 'test-resolver-foreign-emp';
const FOREIGN_USER_ID = 'test-resolver-foreign-user';

let TEST_PROJECT_ID: string | null = null;
let TEST_SPACE_ID: string | null = null;
let CREATED_TEST_ORG = false;
let CREATED_TEST_PROJECT_ID: string | null = null;
let CREATED_TEST_SPACE_ID: string | null = null;
const SOURCE_MESSAGE_IDS: string[] = [];
const SOURCE_SPACE_IDS: string[] = [];
const TEST_WIKI_PAGE_IDS: string[] = [];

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
    const org = await c.query(`SELECT id FROM orgs WHERE id = $1`, [ORG_ID]);
    if (org.rows.length === 0) {
      await c.query(
        `INSERT INTO orgs (id, name, slug)
         VALUES ($1, 'Resolver Test Org', 'resolver-test-org')`,
        [ORG_ID],
      );
      CREATED_TEST_ORG = true;
    }

    // Shadow user for the agent employee.
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (id) DO NOTHING`,
      [SHADOW_USER_ID, 'resolver-shadow@test.local', 'Resolver Shadow User'],
    );

    // Approver — admin reviewer for the existing resolver matrix.
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Resolver Approver', false)
       ON CONFLICT (id) DO NOTHING`,
      [APPROVER_USER_ID, APPROVER_EMAIL],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'admin', true)
       ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'admin', is_active = true`,
      [ORG_ID, APPROVER_USER_ID],
    );

    // Ordinary org member used to prove cross-user approvals are forbidden.
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Resolver Reviewer', false)
       ON CONFLICT (id) DO NOTHING`,
      [REVIEWER_USER_ID, REVIEWER_EMAIL],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'member', is_active = true`,
      [ORG_ID, REVIEWER_USER_ID],
    );

    // Outsider — exists but is NOT a member of ORG_ID (will be added to
    // a dummy "other org" if needed; for the permission check we just
    // need them absent from ORG_ID's org_members).
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, 'Resolver Outsider', false)
       ON CONFLICT (id) DO NOTHING`,
      [OUTSIDER_USER_ID, OUTSIDER_EMAIL],
    );

    await c.query(
      `INSERT INTO users (id, email, name, kind, is_agent)
       VALUES ($1, 'resolver-defty@test.local', 'Defty', 'system', true)
       ON CONFLICT (id) DO UPDATE SET
         name = 'Defty',
         kind = 'system',
         is_agent = true`,
      [DEFTY_USER_ID],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [ORG_ID, DEFTY_USER_ID],
    );

    // Conservative-trust employee — important for test 7 (inner function
    // must be called with conservative trust despite approval).
    await c.query(
      `INSERT INTO agent_employees
        (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         is_byoa, is_active, created_by)
       VALUES ($1, $2, $3, 'Resolver Test Employee', $4,
         'project_manager', 'test resolver employee', 'conservative',
         true, true, $3)
       ON CONFLICT (id) DO UPDATE SET
         trust_level = 'conservative',
         is_active = true`,
      [EMP_ID, ORG_ID, SHADOW_USER_ID, EMP_SLUG],
    );

    await c.query(
      `INSERT INTO agent_employees
        (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         is_byoa, is_active, is_deleted, runtime_kind, created_by)
       VALUES ($1, $2, $3, 'Defty', $4,
         'superintendent', 'test hidden Defty employee', 'conservative',
         false, true, true, 'defty_system', $3)
       ON CONFLICT (id) DO UPDATE SET
         user_id = $3,
         trust_level = 'conservative',
         is_active = true,
         is_deleted = true,
         runtime_kind = 'defty_system'`,
      [DEFTY_EMP_ID, ORG_ID, DEFTY_USER_ID, DEFTY_SLUG],
    );

    // Project for task_create dispatch.
    const proj = await c.query(
      `SELECT id, lead_id, name FROM projects WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [ORG_ID],
    );
    if (proj.rows.length > 0) {
      TEST_PROJECT_ID = proj.rows[0].id;
      if (
        proj.rows[0].lead_id === SHADOW_USER_ID &&
        proj.rows[0].name === 'Resolver Test Project'
      ) {
        CREATED_TEST_PROJECT_ID = TEST_PROJECT_ID;
      }
    } else {
      const r = await c.query(
        `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
         VALUES (gen_random_uuid()::text, $1, 'Resolver Test Project', 'RSLV', $2, 0)
         RETURNING id`,
        [ORG_ID, SHADOW_USER_ID],
      );
      TEST_PROJECT_ID = r.rows[0].id;
      CREATED_TEST_PROJECT_ID = TEST_PROJECT_ID;
    }

    // Space for message_post dispatch.
    const sp = await c.query(
      `SELECT id FROM spaces WHERE org_id = $1 AND is_archived = false
       ORDER BY created_at ASC LIMIT 1`,
      [ORG_ID],
    );
    if (sp.rows.length > 0) {
      TEST_SPACE_ID = sp.rows[0].id;
    } else {
      const r = await c.query(
        `INSERT INTO spaces (id, org_id, name, type, created_by)
         VALUES (gen_random_uuid()::text, $1, 'Resolver Test Space', 'public', $2)
         RETURNING id`,
        [ORG_ID, APPROVER_USER_ID],
      );
      TEST_SPACE_ID = r.rows[0].id;
      CREATED_TEST_SPACE_ID = TEST_SPACE_ID;
    }

    for (const memberId of [APPROVER_USER_ID, SHADOW_USER_ID, DEFTY_USER_ID]) {
      await c.query(
        `INSERT INTO space_members (id, space_id, user_id)
         VALUES (gen_random_uuid()::text, $1, $2)
         ON CONFLICT (space_id, user_id) DO NOTHING`,
        [TEST_SPACE_ID, memberId],
      );
    }
  });
}

async function teardownFixtures() {
  await withClient(async (c) => {
    // Phase 7 — clear receipts first to satisfy FK constraints.
    await c.query(
      `DELETE FROM action_receipts
       WHERE action_id IN (SELECT id FROM agent_actions WHERE user_id = $1)
          OR action_id IN (SELECT id FROM agent_actions WHERE user_id = $2)
          OR employee_id IN ($3, $4, $5)`,
      [SHADOW_USER_ID, DEFTY_USER_ID, EMP_ID, DEFTY_EMP_ID, FOREIGN_EMP_ID],
    );
    await c.query(
      `DELETE FROM attention_items
       WHERE source_type = 'approval'
         AND source_id IN (
           SELECT id FROM agent_actions
           WHERE user_id IN ($1, $2)
              OR agent_employee_id IN ($3, $4, $5)
         )`,
      [SHADOW_USER_ID, DEFTY_USER_ID, EMP_ID, DEFTY_EMP_ID, FOREIGN_EMP_ID],
    );
    await c.query(
      `DELETE FROM agent_action_approvers
       WHERE action_id IN (
         SELECT id FROM agent_actions
         WHERE user_id IN ($1, $2)
            OR agent_employee_id IN ($3, $4, $5)
       )`,
      [SHADOW_USER_ID, DEFTY_USER_ID, EMP_ID, DEFTY_EMP_ID, FOREIGN_EMP_ID],
    );
    if (TEST_WIKI_PAGE_IDS.length > 0) {
      await c.query(
        `DELETE FROM wiki_citations
         WHERE page_id = ANY($1::text[])`,
        [TEST_WIKI_PAGE_IDS],
      );
      await c.query(
        `DELETE FROM wiki_page_versions
         WHERE page_id = ANY($1::text[])`,
        [TEST_WIKI_PAGE_IDS],
      );
      await c.query(
        `DELETE FROM wiki_ops_log
         WHERE page_id = ANY($1::text[])`,
        [TEST_WIKI_PAGE_IDS],
      );
      await c.query(
        `DELETE FROM wiki_pages
         WHERE id = ANY($1::text[])`,
        [TEST_WIKI_PAGE_IDS],
      );
    }
    await c.query(
      `DELETE FROM wiki_citations
       WHERE page_id IN (
         SELECT id FROM wiki_pages
         WHERE org_id = $1
           AND agent_employee_id IN ($2, $3)
       )`,
      [ORG_ID, EMP_ID, DEFTY_EMP_ID],
    );
    await c.query(
      `DELETE FROM wiki_ops_log
       WHERE org_id = $1
         AND page_id IN (
           SELECT id FROM wiki_pages
           WHERE org_id = $1
             AND agent_employee_id IN ($2, $3)
         )`,
      [ORG_ID, EMP_ID, DEFTY_EMP_ID],
    );
    await c.query(
      `DELETE FROM wiki_pages
       WHERE org_id = $1
         AND agent_employee_id IN ($2, $3)`,
      [ORG_ID, EMP_ID, DEFTY_EMP_ID],
    );
    await c.query(
      `DELETE FROM agent_actions
       WHERE user_id IN ($1, $2)
          OR agent_employee_id IN ($3, $4, $5)`,
      [SHADOW_USER_ID, DEFTY_USER_ID, EMP_ID, DEFTY_EMP_ID, FOREIGN_EMP_ID],
    );
    if (TEST_PROJECT_ID) {
      await c.query(
        `DELETE FROM task_comments
         WHERE task_id IN (
           SELECT id FROM tasks WHERE project_id = $1 AND created_by IN ($2, $3)
         )`,
        [TEST_PROJECT_ID, SHADOW_USER_ID, DEFTY_USER_ID],
      );
      await c.query(
        `DELETE FROM task_activity
         WHERE task_id IN (
           SELECT id FROM tasks WHERE project_id = $1 AND created_by IN ($2, $3)
         )`,
        [TEST_PROJECT_ID, SHADOW_USER_ID, DEFTY_USER_ID],
      );
      await c.query(
        `DELETE FROM tasks WHERE project_id = $1 AND created_by IN ($2, $3)`,
        [TEST_PROJECT_ID, SHADOW_USER_ID, DEFTY_USER_ID],
      );
    }
    if (SOURCE_MESSAGE_IDS.length > 0) {
      await c.query(
        `DELETE FROM messages WHERE id = ANY($1::text[])`,
        [SOURCE_MESSAGE_IDS],
      );
    }
    if (SOURCE_SPACE_IDS.length > 0) {
      await c.query(
        `DELETE FROM space_members WHERE space_id = ANY($1::text[])`,
        [SOURCE_SPACE_IDS],
      );
      await c.query(
        `DELETE FROM spaces WHERE id = ANY($1::text[])`,
        [SOURCE_SPACE_IDS],
      );
    }
    await c.query(
      `DELETE FROM messages WHERE user_id IN ($1, $2, $3, $4, $5)`,
      [
        APPROVER_USER_ID,
        OUTSIDER_USER_ID,
        SHADOW_USER_ID,
        DEFTY_USER_ID,
        FOREIGN_USER_ID,
      ],
    );
    await c.query(
      `DELETE FROM messages
       WHERE space_id IN (
         SELECT id FROM spaces
         WHERE org_id = $1
           AND created_by IN ($2, $3, $4)
       )`,
      [ORG_ID, APPROVER_USER_ID, SHADOW_USER_ID, DEFTY_USER_ID],
    );
    if (TEST_SPACE_ID) {
      await c.query(
        `DELETE FROM space_members
         WHERE space_id = $1
           AND user_id IN ($2, $3, $4)`,
        [TEST_SPACE_ID, APPROVER_USER_ID, SHADOW_USER_ID, DEFTY_USER_ID],
      );
    }
    await c.query(
      `DELETE FROM space_members
       WHERE space_id IN (
         SELECT id FROM spaces
         WHERE org_id = $1
           AND created_by IN ($2, $3, $4)
       )`,
      [ORG_ID, APPROVER_USER_ID, SHADOW_USER_ID, DEFTY_USER_ID],
    );
    await c.query(
      `DELETE FROM space_memory
       WHERE space_id IN (
         SELECT id FROM spaces
         WHERE org_id = $1
           AND created_by IN ($2, $3, $4)
       )`,
      [ORG_ID, APPROVER_USER_ID, SHADOW_USER_ID, DEFTY_USER_ID],
    );
    if (CREATED_TEST_SPACE_ID) {
      await c.query(
        `DELETE FROM spaces WHERE id = $1`,
        [CREATED_TEST_SPACE_ID],
      );
    }
    await c.query(
      `DELETE FROM spaces
       WHERE org_id = $1
         AND created_by IN ($2, $3, $4)`,
      [ORG_ID, APPROVER_USER_ID, SHADOW_USER_ID, DEFTY_USER_ID],
    );
    if (CREATED_TEST_PROJECT_ID) {
      await c.query(
        `DELETE FROM projects WHERE id = $1`,
        [CREATED_TEST_PROJECT_ID],
      );
    }
    await c.query(
      `DELETE FROM org_members WHERE user_id IN ($1, $2, $3, $4, $5, $6)`,
      [APPROVER_USER_ID, REVIEWER_USER_ID, OUTSIDER_USER_ID, SHADOW_USER_ID, DEFTY_USER_ID, FOREIGN_USER_ID],
    );
    await c.query(
      `DELETE FROM agent_employees WHERE id IN ($1, $2, $3)`,
      [EMP_ID, DEFTY_EMP_ID, FOREIGN_EMP_ID],
    );
    await c.query(
      `DELETE FROM users WHERE id IN ($1, $2, $3, $4, $5, $6)`,
      [SHADOW_USER_ID, APPROVER_USER_ID, REVIEWER_USER_ID, OUTSIDER_USER_ID, DEFTY_USER_ID, FOREIGN_USER_ID],
    );
    await c.query(
      `DELETE FROM orgs WHERE id = $1 AND slug = 'resolver-other-org'`,
      [OTHER_ORG_ID],
    );
    if (CREATED_TEST_ORG) {
      await c.query(`DELETE FROM orgs WHERE id = $1`, [ORG_ID]);
    }
  });
}

async function insertPendingTaskCreate(
  title: string,
  extraParams: Record<string, unknown> = {},
  userId: string = SHADOW_USER_ID,
): Promise<string> {
  return withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'mcp', 'task_create', $4::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        userId,
        EMP_ID,
        JSON.stringify({
          caller_employee_slug: EMP_SLUG,
          title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
          ...extraParams,
        }),
      ],
    );
    return r.rows[0].id as string;
  });
}

async function createApprovedResolverTask(title: string): Promise<string> {
  const actionId = await insertPendingTaskCreate(title);
  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(result.status, 'approved', `task setup failed: ${JSON.stringify(result)}`);

  return withClient(async (c) => {
    const row = await c.query(
      `SELECT id FROM tasks WHERE title = $1 ORDER BY created_at DESC LIMIT 1`,
      [title],
    );
    assert.equal(row.rows.length, 1, 'approved setup task should exist');
    return row.rows[0].id as string;
  });
}

async function insertLegacyPendingTaskComment(
  taskId: string,
  comment: string,
): Promise<string> {
  return withClient(async (c) => {
    const row = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'mcp',
         'add_task_comment', $4::jsonb, 'full', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        EMP_ID,
        JSON.stringify({
          task_id: taskId,
          comment,
          summary: 'Legacy task comment proposal',
          requested_by_agent: EMP_SLUG,
        }),
      ],
    );
    return row.rows[0].id as string;
  });
}

async function insertPendingTaskCreateWithForeignEmployee(title: string): Promise<string> {
  return withClient(async (c) => {
    await c.query(
      `INSERT INTO orgs (id, name, slug)
       VALUES ($1, 'Resolver Other Org', 'resolver-other-org')
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_ORG_ID],
    );
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, 'resolver-foreign@test.local', 'Resolver Foreign Employee', true)
       ON CONFLICT (id) DO NOTHING`,
      [FOREIGN_USER_ID],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [OTHER_ORG_ID, FOREIGN_USER_ID],
    );
    await c.query(
      `INSERT INTO agent_employees
        (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         is_byoa, is_active, created_by)
       VALUES ($1, $2, $3, 'Resolver Foreign Employee', 'resolver-foreign',
         'project_manager', 'foreign resolver employee', 'standard',
         true, true, $3)
       ON CONFLICT (id) DO UPDATE SET
         org_id = EXCLUDED.org_id,
         user_id = EXCLUDED.user_id,
         is_active = true`,
      [FOREIGN_EMP_ID, OTHER_ORG_ID, FOREIGN_USER_ID],
    );

    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, params,
         approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'mcp', 'task_create',
         $4::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        SHADOW_USER_ID,
        FOREIGN_EMP_ID,
        JSON.stringify({
          caller_employee_slug: 'resolver-foreign',
          title,
          project_id: TEST_PROJECT_ID,
          priority: 'p2',
        }),
      ],
    );
    return r.rows[0].id as string;
  });
}

async function insertSourceMessage(content: string): Promise<string> {
  return withClient(async (c) => {
    assert.ok(TEST_SPACE_ID, 'TEST_SPACE_ID must be seeded');
    const messageId = `test-resolver-source-${crypto.randomUUID()}`;
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [messageId, ORG_ID, TEST_SPACE_ID, APPROVER_USER_ID, content],
    );
    SOURCE_MESSAGE_IDS.push(messageId);
    return messageId;
  });
}

async function insertUnreadSourceMessage(content: string): Promise<string> {
  return withClient(async (c) => {
    const spaceId = `test-resolver-hidden-source-space-${crypto.randomUUID()}`;
    const messageId = `test-resolver-hidden-source-${crypto.randomUUID()}`;
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, created_by)
       VALUES ($1, $2, 'Resolver Hidden Source', 'private', $3)`,
      [spaceId, ORG_ID, APPROVER_USER_ID],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id)
       VALUES (gen_random_uuid()::text, $1, $2)
       ON CONFLICT (space_id, user_id) DO NOTHING`,
      [spaceId, APPROVER_USER_ID],
    );
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [messageId, ORG_ID, spaceId, APPROVER_USER_ID, content],
    );
    SOURCE_SPACE_IDS.push(spaceId);
    SOURCE_MESSAGE_IDS.push(messageId);
    return messageId;
  });
}

async function insertSourceMessageVisibleOnlyToApprover(
  content: string,
): Promise<{ messageId: string; spaceId: string }> {
  return withClient(async (c) => {
    const spaceId = `test-resolver-source-only-space-${crypto.randomUUID()}`;
    const messageId = `test-resolver-source-only-${crypto.randomUUID()}`;
    await c.query(
      `INSERT INTO spaces (id, org_id, name, type, created_by)
       VALUES ($1, $2, 'Resolver Source Only', 'private', $3)`,
      [spaceId, ORG_ID, APPROVER_USER_ID],
    );
    await c.query(
      `INSERT INTO space_members (id, space_id, user_id)
       VALUES (gen_random_uuid()::text, $1, $2)
       ON CONFLICT (space_id, user_id) DO NOTHING`,
      [spaceId, APPROVER_USER_ID],
    );
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [messageId, ORG_ID, spaceId, APPROVER_USER_ID, content],
    );
    SOURCE_SPACE_IDS.push(spaceId);
    SOURCE_MESSAGE_IDS.push(messageId);
    return { messageId, spaceId };
  });
}

async function seedForeignAssigneeUser() {
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO orgs (id, name, slug)
       VALUES ($1, 'Resolver Other Org', 'resolver-other-org')
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_ORG_ID],
    );
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, 'resolver-foreign@test.local', 'Resolver Foreign User', false)
       ON CONFLICT (id) DO UPDATE SET name = 'Resolver Foreign User'`,
      [FOREIGN_USER_ID],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active)
       VALUES (gen_random_uuid()::text, $1, $2, 'member', true)
       ON CONFLICT (org_id, user_id) DO NOTHING`,
      [OTHER_ORG_ID, FOREIGN_USER_ID],
    );
  });
}

async function insertPendingDeftyTaskCreate(
  title: string,
  sourceMessageId: string,
  extraParams: Record<string, unknown> = {},
): Promise<string> {
  return withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, message_id,
         params, approval_tier, approval_status)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty_capture', 'task_create',
         $4, $5::jsonb, 'quick', 'pending')
       RETURNING id`,
      [
        ORG_ID,
        DEFTY_USER_ID,
        DEFTY_EMP_ID,
        sourceMessageId,
        JSON.stringify({
          caller_employee_slug: DEFTY_SLUG,
          title,
          description: 'Tracked from a Defty capture test.',
          project_id: TEST_PROJECT_ID,
          space_id: TEST_SPACE_ID,
          source_message_id: sourceMessageId,
          source_space_id: TEST_SPACE_ID,
          capture_kind: 'blocker_candidate',
          proposed_by: 'defty',
          dedupe_key: `defty_capture:test:task_create:${sourceMessageId}`,
          priority: 'p2',
          ...extraParams,
        }),
      ],
    );
    return r.rows[0].id as string;
  });
}

async function insertPendingDeftyWikiCreate(
  title: string,
  sourceMessageId: string,
  extraParams: Record<string, unknown> = {},
): Promise<string> {
  // The row records the slug the page will be created at.
  const { wikiCreateProposalTarget } = await import('../src/lib/mcp-tools/wiki-create.js');
  const frozen = await wikiCreateProposalTarget({ title }, ORG_ID, DEFTY_EMP_ID);
  return withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, message_id,
         params, approval_tier, approval_status, before_state)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty_capture', 'wiki_create',
         $4, $5::jsonb, 'quick', 'pending', $6::jsonb)
       RETURNING id`,
      [
        ORG_ID,
        DEFTY_USER_ID,
        DEFTY_EMP_ID,
        sourceMessageId,
        JSON.stringify({
          caller_employee_slug: DEFTY_SLUG,
          title,
          content: 'Decision: keep chef sample boxes as the launch priority.',
          summary: 'Chef sample boxes are the launch priority.',
          type: 'decision',
          scope: 'org',
          space_id: TEST_SPACE_ID,
          source_message_id: sourceMessageId,
          source_space_id: TEST_SPACE_ID,
          source_user_id: APPROVER_USER_ID,
          capture_kind: 'decision_candidate',
          proposed_by: 'defty',
          dedupe_key: `defty_capture:test:wiki_create:${sourceMessageId}`,
          ...extraParams,
        }),
        JSON.stringify(frozen?.values.before_state ?? null),
      ],
    );
    return r.rows[0].id as string;
  });
}

async function insertPendingDeftyWikiUpdate(
  pageId: string,
  sourceMessageId: string,
  extraParams: Record<string, unknown> = {},
): Promise<string> {
  const params = {
    caller_employee_slug: DEFTY_SLUG,
    page_id: pageId,
    patch: {
      content: 'Decision: ship chef sample boxes after the Monday QA check.',
      summary: 'Chef sample boxes ship after Monday QA.',
    },
    source_message_id: sourceMessageId,
    source_space_id: TEST_SPACE_ID,
    source_user_id: APPROVER_USER_ID,
    capture_reason: 'Test governed wiki update.',
    proposed_by: 'defty',
    dedupe_key: `defty_capture:test:wiki_update:${sourceMessageId}`,
    ...extraParams,
  };
  // The row records the page revision it was proposed against. A page Defty
  // cannot reach is recorded by id only, as a proposal raced by an access change.
  const { wikiUpdateProposalTarget } = await import('../src/lib/mcp-tools/wiki-create.js');
  const frozen = await wikiUpdateProposalTarget(params, ORG_ID, DEFTY_EMP_ID);
  return withClient(async (c) => {
    const beforeState = frozen?.values.before_state ?? {
      wiki_proposal_target: {
        v: 1, mode: 'update', page_id: pageId, revision: 'sha256:0',
        slug: (await c.query('SELECT slug FROM wiki_pages WHERE id = $1', [pageId])).rows[0].slug,
      },
    };
    const r = await c.query(
      `INSERT INTO agent_actions
        (id, org_id, user_id, agent_employee_id, source, action, message_id,
         params, approval_tier, approval_status, before_state)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'defty_capture', 'wiki_update',
         $4, $5::jsonb, 'quick', 'pending', $6::jsonb)
       RETURNING id`,
      [ORG_ID, DEFTY_USER_ID, DEFTY_EMP_ID, sourceMessageId, JSON.stringify(params), JSON.stringify(beforeState)],
    );
    return r.rows[0].id as string;
  });
}

before(async () => {
  await seedFixtures();
});

after(async () => {
  await teardownFixtures();
});

// ─────────────────────────────────────────────────────────────────────────────

test('1. approving a pending task_create runs executor and marks approved', async () => {
  const title = `resolver-test-1-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'approved', `expected approved: ${JSON.stringify(result)}`);
  // @ts-expect-error narrow
  assert.ok(result.result, 'result payload should be present');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status, approved_at, executed_at, result, error
       FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].approval_status, 'approved');
    assert.ok(r.rows[0].approved_at, 'approved_at should be set');
    assert.ok(r.rows[0].executed_at, 'executed_at should be set');
    assert.equal(r.rows[0].error, null);

    const t = await c.query(
      `SELECT title FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(t.rows.length, 1, 'task row should have been created');
  });
});

test('1b. approving task_create resolves assignee_name when assignee_id is absent', async () => {
  const title = `resolver-test-1b-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title, {
    assignee_name: 'resolver approver',
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'approved', `expected approved: ${JSON.stringify(result)}`);

  await withClient(async (c) => {
    const task = await c.query(
      `SELECT assignee_id FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(task.rows.length, 1, 'task should be created');
    assert.equal(task.rows[0].assignee_id, APPROVER_USER_ID);

    const action = await c.query(
      `SELECT result FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(action.rows[0].result.assignee_id, APPROVER_USER_ID);
  });
});

test('1b2. request_human_approval normalizes add_task_comment and executes it', async () => {
  const title = `resolver-comment-normalized-${Date.now()}`;
  const taskId = await createApprovedResolverTask(title);
  const comment = 'Normalized approval comment from the agent employee.';
  const sourceMessageId = await withClient(async (c) => {
    const source = await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'Please add the reviewed handoff note.')
       RETURNING id`,
      [ORG_ID, TEST_SPACE_ID, APPROVER_USER_ID],
    );
    SOURCE_MESSAGE_IDS.push(source.rows[0].id);
    return source.rows[0].id as string;
  });
  const { requestHumanApproval } = await import('../src/lib/mcp-tools/cooperative.js');

  const queued = await requestHumanApproval(
    {
      action: 'add_task_comment',
      summary: 'Add the reviewed handoff note to the task.',
      params: { task_id: taskId, comment, source_message_id: sourceMessageId },
    },
    {
      org_id: ORG_ID,
      employee_id: EMP_ID,
      employee_slug: EMP_SLUG,
      trust_level: 'conservative',
    },
  );

  assert.equal(queued.isError, false, queued.content?.[0]?.text);
  const queuedPayload = JSON.parse(queued.content![0]!.text);
  const actionId = queuedPayload.action_id as string;

  await withClient(async (c) => {
    const action = await c.query(
      `SELECT action, params, message_id FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(action.rows[0].action, 'task_update');
    assert.equal(action.rows[0].params.task_id, taskId);
    assert.equal(action.rows[0].params.patch.comment, comment);
    assert.equal(action.rows[0].params.comment, undefined);
    assert.equal(action.rows[0].message_id, sourceMessageId);
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const approved = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(approved.status, 'approved', JSON.stringify(approved));

  await withClient(async (c) => {
    const saved = await c.query(
      `SELECT content FROM task_comments WHERE task_id = $1 AND content = $2`,
      [taskId, comment],
    );
    assert.equal(saved.rows.length, 1, 'normalized comment should be written once');
  });
});

test('1b3. legacy add_task_comment rows remain executable', async () => {
  const title = `resolver-comment-legacy-${Date.now()}`;
  const taskId = await createApprovedResolverTask(title);
  const comment = 'Compatibility comment from a pre-fix approval row.';
  const actionId = await insertLegacyPendingTaskComment(taskId, comment);
  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');

  const approved = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(approved.status, 'approved', JSON.stringify(approved));

  await withClient(async (c) => {
    const action = await c.query(
      `SELECT approval_status, executed_at, error FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(action.rows[0].approval_status, 'approved');
    assert.ok(action.rows[0].executed_at);
    assert.equal(action.rows[0].error, null);

    const saved = await c.query(
      `SELECT content FROM task_comments WHERE task_id = $1 AND content = $2`,
      [taskId, comment],
    );
    assert.equal(saved.rows.length, 1, 'legacy comment should be written once');
  });
});

test('1b4. request_human_approval rejects actions without an executor', async () => {
  const summary = `unsupported-approval-${Date.now()}`;
  const { requestHumanApproval } = await import('../src/lib/mcp-tools/cooperative.js');

  const result = await requestHumanApproval(
    {
      action: 'deploy_to_prod',
      summary,
      params: { environment: 'production' },
    },
    {
      org_id: ORG_ID,
      employee_id: EMP_ID,
      employee_slug: EMP_SLUG,
      trust_level: 'conservative',
    },
  );

  assert.equal(result.isError, true);
  assert.match(result.content?.[0]?.text ?? '', /unsupported approval action/i);
  await withClient(async (c) => {
    const row = await c.query(
      `SELECT id FROM agent_actions WHERE params->>'summary' = $1`,
      [summary],
    );
    assert.equal(row.rows.length, 0, 'unsupported action must not enter the queue');
  });
});

test('1c. approving task_create rejects direct foreign assignee_id', async () => {
  const title = `resolver-test-1c-${Date.now()}`;
  await seedForeignAssigneeUser();
  const actionId = await insertPendingTaskCreate(title, {
    assignee_id: FOREIGN_USER_ID,
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'error');
  // @ts-expect-error narrow
  assert.equal(result.code, 'EXECUTE_FAILED');
  // @ts-expect-error narrow
  assert.match(result.message, /assignee_id .* not found/i);

  await withClient(async (c) => {
    const task = await c.query(
      `SELECT id FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(task.rows.length, 0, 'foreign assignee id must not create a task');
  });
});

test('1d. approving task_create rejects unread source_message_id', async () => {
  const title = `resolver-test-1d-${Date.now()}`;
  const unreadMessageId = await insertUnreadSourceMessage('hidden source content');
  const actionId = await insertPendingTaskCreate(title, {
    source_message_id: unreadMessageId,
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'error');
  // @ts-expect-error narrow
  assert.equal(result.code, 'EXECUTE_FAILED');
  // @ts-expect-error narrow
  assert.match(result.message, /source_message_id .* not readable/i);

  await withClient(async (c) => {
    const task = await c.query(
      `SELECT id FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(task.rows.length, 0, 'unread source message must not create a task');
  });
});

test('1e. approving Defty capture accepts source_message_id readable by the captured source user', async () => {
  const title = `resolver-test-1e-${Date.now()}`;
  const { messageId, spaceId } = await insertSourceMessageVisibleOnlyToApprover(
    'source visible to human approver, not Defty system user',
  );
  const actionId = await insertPendingDeftyTaskCreate(title, messageId, {
    space_id: spaceId,
    source_space_id: spaceId,
    source_user_id: APPROVER_USER_ID,
    origin_space_id: spaceId,
    origin_user_id: APPROVER_USER_ID,
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'approved', `expected approved: ${JSON.stringify(result)}`);

  await withClient(async (c) => {
    const task = await c.query(
      `SELECT title, source_message_id, created_by
       FROM tasks
       WHERE title = $1`,
      [title],
    );
    assert.equal(task.rows.length, 1, 'Defty capture should create the task');
    assert.equal(task.rows[0].source_message_id, messageId);
    assert.equal(task.rows[0].created_by, DEFTY_USER_ID);

    const action = await c.query(
      `SELECT approval_status, error
       FROM agent_actions
       WHERE id = $1`,
      [actionId],
    );
    assert.equal(action.rows[0].approval_status, 'approved');
    assert.equal(action.rows[0].error, null);
  });
});

test('1f. approving Defty wiki_create saves knowledge with source citation', async () => {
  const title = `resolver-decision-${Date.now()}`;
  const sourceMessageId = await insertSourceMessage(
    'Decision: keep chef sample boxes as the Saturday market launch priority.',
  );
  const actionId = await insertPendingDeftyWikiCreate(title, sourceMessageId);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'approved', `expected approved: ${JSON.stringify(result)}`);
  // @ts-expect-error narrow
  assert.ok(result.result?.slug, 'approved wiki_create should return a slug');

  await withClient(async (c) => {
    const page = await c.query(
      `SELECT id, title, type, scope, space_id, origin_space_id,
              origin_message_id, origin_user_id, created_via,
              user_id, agent_employee_id, metadata
       FROM wiki_pages
       WHERE title = $1 AND org_id = $2`,
      [title, ORG_ID],
    );
    assert.equal(page.rows.length, 1, 'wiki page should have been created');
    assert.equal(page.rows[0].type, 'decision');
    assert.equal(page.rows[0].scope, 'org');
    assert.equal(page.rows[0].space_id, null, 'approved org memory should not become space-private memory');
    assert.equal(page.rows[0].origin_space_id, TEST_SPACE_ID);
    assert.equal(page.rows[0].origin_message_id, sourceMessageId);
    assert.equal(page.rows[0].origin_user_id, APPROVER_USER_ID);
    assert.equal(page.rows[0].created_via, 'wiki_create');
    assert.equal(page.rows[0].user_id, DEFTY_USER_ID);
    assert.equal(page.rows[0].agent_employee_id, DEFTY_EMP_ID);
    assert.equal(page.rows[0].metadata.source_message_id, sourceMessageId);
    assert.equal(page.rows[0].metadata.source_space_id, TEST_SPACE_ID);
    assert.equal(page.rows[0].metadata.source_user_id, APPROVER_USER_ID);

    const citation = await c.query(
      `SELECT source_type, source_id, source_space_id, source_user_id, excerpt
       FROM wiki_citations
       WHERE page_id = $1`,
      [page.rows[0].id],
    );
    assert.equal(citation.rows.length, 1, 'wiki page should cite the source message');
    assert.equal(citation.rows[0].source_type, 'message');
    assert.equal(citation.rows[0].source_id, sourceMessageId);
    assert.equal(citation.rows[0].source_space_id, TEST_SPACE_ID);
    assert.equal(citation.rows[0].source_user_id, APPROVER_USER_ID);
    assert.match(citation.rows[0].excerpt, /chef sample boxes/i);

    const op = await c.query(
      `SELECT operation, performed_by
       FROM wiki_ops_log
       WHERE page_id = $1`,
      [page.rows[0].id],
    );
    assert.equal(op.rows.length, 1, 'wiki page should have an ops log row');
    assert.equal(op.rows[0].operation, 'create');
    assert.equal(op.rows[0].performed_by, DEFTY_USER_ID);

    const action = await c.query(
      `SELECT approval_status, result, error
       FROM agent_actions
       WHERE id = $1`,
      [actionId],
    );
    assert.equal(action.rows[0].approval_status, 'approved');
    assert.equal(action.rows[0].error, null);
    assert.equal(action.rows[0].result.page_id, page.rows[0].id);

    const receipt = await c.query(
      `SELECT proposer, proposer_id, employee_id, approver_id, decision, action_name, result_json
       FROM action_receipts
       WHERE action_id = $1`,
      [actionId],
    );
    assert.equal(receipt.rows.length, 1, 'approval receipt should be written for wiki capture');
    assert.equal(receipt.rows[0].proposer, 'defty');
    assert.equal(receipt.rows[0].proposer_id, DEFTY_USER_ID);
    assert.equal(receipt.rows[0].employee_id, DEFTY_EMP_ID);
    assert.equal(receipt.rows[0].approver_id, APPROVER_USER_ID);
    assert.equal(receipt.rows[0].decision, 'approved');
    assert.equal(receipt.rows[0].action_name, 'wiki_create');
    assert.equal(receipt.rows[0].result_json.page_id, page.rows[0].id);
  });
});

test('1g. approving Defty wiki_update updates page with version history and ops log', async () => {
  const sourceMessageId = await insertSourceMessage(
    'Update: chef sample boxes ship after the Monday QA check.',
  );
  const pageId = await withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO wiki_pages
        (id, org_id, scope, type, title, slug, summary, content, confidence,
         user_id, agent_employee_id)
       VALUES (gen_random_uuid()::text, $1, 'org', 'decision', $2, $3, $4, $5, 0.9, $6, $7)
       RETURNING id`,
      [
        ORG_ID,
        `resolver-update-${Date.now()}`,
        `resolver-update-${Date.now()}`,
        'Chef sample boxes ship on Saturday.',
        'Decision: chef sample boxes ship on Saturday.',
        DEFTY_USER_ID,
        DEFTY_EMP_ID,
      ],
    );
    return r.rows[0].id as string;
  });
  const actionId = await insertPendingDeftyWikiUpdate(pageId, sourceMessageId);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'approved', `expected approved: ${JSON.stringify(result)}`);
  // @ts-expect-error narrow
  assert.equal(result.result?.page_id, pageId);
  // The page's origin is set only when it is made: the source message is a citation, never a new origin.
  // @ts-expect-error narrow
  assert.deepEqual(result.result?.changed_fields, ['content', 'summary']);

  await withClient(async (c) => {
    const page = await c.query(
      `SELECT content, summary, version, previous_content, origin_space_id, origin_message_id, origin_user_id
       FROM wiki_pages
       WHERE id = $1`,
      [pageId],
    );
    assert.deepEqual([page.rows[0].origin_space_id, page.rows[0].origin_message_id, page.rows[0].origin_user_id], [null, null, null],
      'an update never fills an empty origin');
    assert.match(page.rows[0].content, /Monday QA check/);
    assert.equal(page.rows[0].summary, 'Chef sample boxes ship after Monday QA.');
    assert.equal(page.rows[0].version, 2);
    assert.match(page.rows[0].previous_content, /Saturday/);

    const version = await c.query(
      `SELECT version, content
       FROM wiki_page_versions
       WHERE page_id = $1 AND version = 1`,
      [pageId],
    );
    assert.equal(version.rows.length, 1, 'previous page version should be snapshotted');
    assert.match(version.rows[0].content, /Saturday/);

    const op = await c.query(
      `SELECT operation, details, performed_by
       FROM wiki_ops_log
       WHERE page_id = $1 AND operation = 'update'`,
      [pageId],
    );
    assert.equal(op.rows.length, 1, 'wiki update should have an ops log row');
    assert.deepEqual(op.rows[0].details.changed_fields, ['content', 'summary']);
    assert.equal(op.rows[0].performed_by, DEFTY_USER_ID);

    const citation = await c.query(
      `SELECT source_type, source_id
       FROM wiki_citations
       WHERE page_id = $1 AND source_id = $2`,
      [pageId, sourceMessageId],
    );
    assert.equal(citation.rows.length, 1, 'wiki update should cite the source message');
  });
});

test('1h. approving Defty wiki_update rejects another user-scoped page', async () => {
  const sourceMessageId = await insertSourceMessage(
    'Update: private grower notes should be rewritten.',
  );
  const pageId = await withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO wiki_pages
        (id, org_id, scope, type, title, slug, summary, content, confidence,
         user_id, agent_employee_id)
       VALUES (gen_random_uuid()::text, $1, 'user', 'fact', $2, $3, $4, $5, 0.9,
         $6, NULL)
       RETURNING id`,
      [
        ORG_ID,
        `resolver-human-private-${Date.now()}`,
        `resolver-human-private-${Date.now()}`,
        'Private human memory.',
        'This page belongs to a human user, not Defty.',
        APPROVER_USER_ID,
      ],
    );
    return r.rows[0].id as string;
  });
  TEST_WIKI_PAGE_IDS.push(pageId);
  const actionId = await insertPendingDeftyWikiUpdate(pageId, sourceMessageId);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'error');
  // @ts-expect-error narrow
  assert.equal(result.code, 'EXECUTE_FAILED');
  // @ts-expect-error narrow
  assert.match(result.message, /no longer available to the requester/i);

  await withClient(async (c) => {
    const page = await c.query(
      `SELECT content, version
       FROM wiki_pages
       WHERE id = $1`,
      [pageId],
    );
    assert.equal(page.rows[0].content, 'This page belongs to a human user, not Defty.');
    assert.equal(page.rows[0].version, 1);

    const op = await c.query(
      `SELECT id
       FROM wiki_ops_log
       WHERE page_id = $1 AND operation = 'update'`,
      [pageId],
    );
    assert.equal(op.rows.length, 0, 'blocked update must not write an ops row');
  });
});

test('2. approving an already-approved action is idempotent', async () => {
  const title = `resolver-test-2-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');

  const first = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(first.status, 'approved');

  // Count tasks with this title BEFORE the second call.
  const beforeCount = await withClient((c) =>
    c.query(`SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1`, [title]),
  );
  assert.equal(beforeCount.rows[0].n, 1);

  const second = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(second.status, 'approved');
  assert.match(
    // @ts-expect-error narrow
    second.message ?? '',
    /already/i,
    'second approve should surface an already-approved message',
  );

  // No duplicate task rows — the inner executor must NOT have fired twice.
  const afterCount = await withClient((c) =>
    c.query(`SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1`, [title]),
  );
  assert.equal(afterCount.rows[0].n, 1, 'idempotency: no double-execute');
});

test('3. rejecting a pending action marks rejected without executing', async () => {
  const title = `resolver-test-3-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const { rejectAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await rejectAction(actionId, APPROVER_USER_ID, 'not safe');
  assert.equal(result.status, 'rejected');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status, error FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(r.rows[0].approval_status, 'rejected');
    assert.equal(r.rows[0].error, 'not safe');
    const t = await c.query(
      `SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(t.rows[0].n, 0, 'reject must not create a task row');
  });
});

test('4. approving by a user not in the org returns FORBIDDEN', async () => {
  const title = `resolver-test-4-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, OUTSIDER_USER_ID);

  assert.equal(result.status, 'error');
  // @ts-expect-error narrow
  assert.equal(result.code, 'FORBIDDEN');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(
      r.rows[0].approval_status,
      'pending',
      'row must stay pending when approver is not in the org',
    );
  });
});

test('4a. an ordinary member cannot approve another requester\'s action', async () => {
  const title = `resolver-test-4a-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title, {
    source_user_id: APPROVER_USER_ID,
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, REVIEWER_USER_ID);

  assert.equal(result.status, 'error');
  // @ts-expect-error narrowed by status above
  assert.equal(result.code, 'FORBIDDEN');
  const row = await withClient((c) =>
    c.query(`SELECT approval_status FROM agent_actions WHERE id = $1`, [actionId]),
  );
  assert.equal(row.rows[0].approval_status, 'pending');
});

test("4aa. an external agent's params do not make a member the requester", async () => {
  const title = `resolver-test-4aa-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title, {
    source_user_id: REVIEWER_USER_ID,
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, REVIEWER_USER_ID);

  assert.equal(result.status, 'error');
  // @ts-expect-error narrowed by status above
  assert.equal(result.code, 'FORBIDDEN');
});

test("4ab. the action's own user can approve their own action", async () => {
  const title = `resolver-test-4ab-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title, {}, REVIEWER_USER_ID);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, REVIEWER_USER_ID);

  assert.equal(result.status, 'approved');
  const task = await withClient((c) =>
    c.query(`SELECT id FROM tasks WHERE title = $1`, [title]),
  );
  assert.equal(task.rows.length, 1);
});

test('4b. approving an action whose employee belongs to another org returns FORBIDDEN', async () => {
  const title = `resolver-test-4b-${Date.now()}`;
  const actionId = await insertPendingTaskCreateWithForeignEmployee(title);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);

  assert.equal(result.status, 'error');
  // @ts-expect-error narrow
  assert.equal(result.code, 'FORBIDDEN');
  // @ts-expect-error narrow
  assert.match(result.message, /does not belong/i);

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(
      r.rows[0].approval_status,
      'pending',
      'cross-org employee rows must not be claimed or executed',
    );

    const tasks = await c.query(
      `SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(tasks.rows[0].n, 0, 'cross-org employee row must not create a task');
  });
});

test('4c. rejecting an action whose employee belongs to another org returns FORBIDDEN', async () => {
  const title = `resolver-test-4c-${Date.now()}`;
  const actionId = await insertPendingTaskCreateWithForeignEmployee(title);

  const { rejectAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await rejectAction(actionId, APPROVER_USER_ID, 'not my employee');

  assert.equal(result.status, 'error');
  // @ts-expect-error narrow
  assert.equal(result.code, 'FORBIDDEN');
  // @ts-expect-error narrow
  assert.match(result.message, /does not belong/i);

  await withClient(async (c) => {
    const action = await c.query(
      `SELECT approval_status, error FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(action.rows[0].approval_status, 'pending');
    assert.equal(action.rows[0].error, null);

    const receipt = await c.query(
      `SELECT COUNT(*)::int AS n FROM action_receipts WHERE action_id = $1`,
      [actionId],
    );
    assert.equal(receipt.rows[0].n, 0, 'forbidden reject must not write a receipt');
  });
});

test('5. approving a non-existent action returns NOT_FOUND', async () => {
  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(
    'ghost-action-that-does-not-exist',
    APPROVER_USER_ID,
  );
  assert.equal(result.status, 'error');
  // @ts-expect-error narrow
  assert.equal(result.code, 'NOT_FOUND');
});

test('6. approve-then-reject returns already-approved without changing state', async () => {
  const title = `resolver-test-6-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  const { approveAction, rejectAction } = await import(
    '../src/lib/agent-approval-resolver.js'
  );
  const approved = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(approved.status, 'approved');

  const rejected = await rejectAction(
    actionId,
    APPROVER_USER_ID,
    'second thoughts',
  );
  assert.equal(rejected.status, 'approved', 'reject after approve returns approved');
  // @ts-expect-error narrow
  assert.match(rejected.message ?? '', /already approved/i);

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT approval_status FROM agent_actions WHERE id = $1`,
      [actionId],
    );
    assert.equal(r.rows[0].approval_status, 'approved');
  });
});

test('7. inner executor is called with the employee\'s original trust_level', async () => {
  // The conservative employee's write was queued because shouldAutoExecute
  // returned false. When the user approves it, the inner executor must NOT
  // re-gate on trust_level — if it did, approved writes from conservative
  // employees would bounce back to pending and nothing would ever execute.
  //
  // We exercise this by approving a pending task_create and confirming the
  // task row was actually inserted (i.e. the inner executor ran) despite
  // the employee still being at trust_level='conservative'.
  const title = `resolver-test-7-${Date.now()}`;
  const actionId = await insertPendingTaskCreate(title);

  await withClient(async (c) => {
    // Sanity: employee is still conservative.
    const r = await c.query(
      `SELECT trust_level FROM agent_employees WHERE id = $1`,
      [EMP_ID],
    );
    assert.equal(r.rows[0].trust_level, 'conservative');
  });

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(result.status, 'approved');

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT id FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(
      r.rows.length,
      1,
      'conservative employee approved write must still land — no re-gating',
    );
    // And the employee's trust_level remains conservative (not elevated).
    const emp = await c.query(
      `SELECT trust_level FROM agent_employees WHERE id = $1`,
      [EMP_ID],
    );
    assert.equal(emp.rows[0].trust_level, 'conservative');
  });
});

test('8. approving a Defty capture links task, source message, activity, and receipt', async () => {
  const sourceMessageId = await insertSourceMessage('I am blocked on resolver coverage');
  const title = `resolver-defty-capture-${Date.now()}`;
  const actionId = await insertPendingDeftyTaskCreate(title, sourceMessageId);

  const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await approveAction(actionId, APPROVER_USER_ID);
  assert.equal(result.status, 'approved', `expected approved: ${JSON.stringify(result)}`);

  await withClient(async (c) => {
    const task = await c.query(
      `SELECT id, title, source_message_id, created_by
       FROM tasks
       WHERE title = $1`,
      [title],
    );
    assert.equal(task.rows.length, 1, 'Defty capture approval should create one task');
    assert.equal(task.rows[0].source_message_id, sourceMessageId);
    assert.equal(task.rows[0].created_by, DEFTY_USER_ID);

    const activity = await c.query(
      `SELECT agent_action_id, acting_agent_employee_id
       FROM task_activity
       WHERE task_id = $1 AND action = 'created'`,
      [task.rows[0].id],
    );
    assert.equal(activity.rows.length, 1, 'created activity should be written');
    assert.equal(activity.rows[0].agent_action_id, actionId);
    assert.equal(activity.rows[0].acting_agent_employee_id, DEFTY_EMP_ID);

    const receipt = await c.query(
      `SELECT proposer, proposer_id, employee_id, approver_id, decision, action_name
       FROM action_receipts
       WHERE action_id = $1`,
      [actionId],
    );
    assert.equal(receipt.rows.length, 1, 'approval receipt should be written');
    assert.equal(receipt.rows[0].proposer, 'defty');
    assert.equal(receipt.rows[0].proposer_id, DEFTY_USER_ID);
    assert.equal(receipt.rows[0].employee_id, DEFTY_EMP_ID);
    assert.equal(receipt.rows[0].approver_id, APPROVER_USER_ID);
    assert.equal(receipt.rows[0].decision, 'approved');
    assert.equal(receipt.rows[0].action_name, 'task_create');
  });
});

test('9. rejecting a Defty capture keeps Defty receipt attribution', async () => {
  const sourceMessageId = await insertSourceMessage('Maybe track this, maybe not');
  const title = `resolver-defty-reject-${Date.now()}`;
  const actionId = await insertPendingDeftyTaskCreate(title, sourceMessageId);

  const { rejectAction } = await import('../src/lib/agent-approval-resolver.js');
  const result = await rejectAction(actionId, APPROVER_USER_ID, 'not useful');
  assert.equal(result.status, 'rejected');

  await withClient(async (c) => {
    const tasksForTitle = await c.query(
      `SELECT COUNT(*)::int AS n FROM tasks WHERE title = $1`,
      [title],
    );
    assert.equal(tasksForTitle.rows[0].n, 0, 'rejected Defty capture should not create a task');

    const receipt = await c.query(
      `SELECT proposer, proposer_id, employee_id, approver_id, decision, decision_reason
       FROM action_receipts
       WHERE action_id = $1`,
      [actionId],
    );
    assert.equal(receipt.rows.length, 1, 'rejection receipt should be written');
    assert.equal(receipt.rows[0].proposer, 'defty');
    assert.equal(receipt.rows[0].proposer_id, DEFTY_USER_ID);
    assert.equal(receipt.rows[0].employee_id, DEFTY_EMP_ID);
    assert.equal(receipt.rows[0].approver_id, APPROVER_USER_ID);
    assert.equal(receipt.rows[0].decision, 'rejected');
    assert.equal(receipt.rows[0].decision_reason, 'not useful');
  });
});
