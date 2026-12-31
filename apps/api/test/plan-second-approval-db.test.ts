import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import {
  compileMessageWorkspacePlanImport,
  WORKSPACE_PLAN_IMPORT_ACTION,
} from '../src/lib/workspace-plan-import.js';
import { humanApprovalApprove } from '../src/lib/mcp-tools/human.js';
import { agentRoutes } from '../src/routes/agent.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgId = randomUUID();
const memberId = randomUUID();
const colleagueId = randomUUID();
const spaceId = randomUUID();

let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user' as never, { id: memberId, org_id: orgId, email: `${memberId}@test.local`, role: 'member' } as never);
  await next();
});
app.route('/api/agent', agentRoutes);

async function attachPlanCsv(csv: string): Promise<{ msgId: string; fileId: string }> {
  const msgId = randomUUID();
  const fileId = randomUUID();
  const sha = `sha256:${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
  await client!.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content)
     VALUES ($1, $2, $3, $4, 'Import this spreadsheet into projects and tasks')`,
    [msgId, orgId, spaceId, memberId],
  );
  await client!.query(
    `INSERT INTO files (
       id, org_id, uploaded_by, filename, mime_type, detected_mime_type,
       size_bytes, storage_key, attachment_kind, processing_status,
       content_sha256, processed_at
     ) VALUES ($1, $2, $3, 'plan.csv', 'text/csv', 'text/csv', $4, $5, 'spreadsheet', 'ready', $6, now())`,
    [fileId, orgId, memberId, Buffer.byteLength(csv), `${fileId}-plan.csv`, sha],
  );
  await client!.query(
    `INSERT INTO message_attachments (org_id, message_id, file_id, position) VALUES ($1, $2, $3, 0)`,
    [orgId, msgId, fileId],
  );
  await client!.query(
    `INSERT INTO attachment_derivatives (org_id, file_id, kind, mime_type, content, size_bytes)
     VALUES ($1, $2, 'text', 'text/plain', $3, $4)`,
    [orgId, fileId, csv, Buffer.byteLength(csv)],
  );
  return { msgId, fileId };
}

async function preparePlan(csv: string): Promise<string> {
  const { msgId, fileId } = await attachPlanCsv(csv);
  const draft = await compileMessageWorkspacePlanImport({
    orgId,
    actorUserId: memberId,
    messageId: msgId,
    attachmentId: fileId,
    promptContent: 'Import this spreadsheet into projects and tasks',
    force: true,
  });
  assert.ok(draft && !draft.clarification && draft.actions.length === 1, draft?.clarification ?? 'missing draft');
  const proposal = draft!.actions[0]!;
  const actionId = randomUUID();
  await client!.query(
    `INSERT INTO agent_actions (
       id, org_id, user_id, message_id, conversation_id, source, action, params, approval_tier, approval_status
     ) VALUES ($1, $2, $3, $4, $5, 'deterministic_workspace_plan_import', $6, $7::jsonb, 'full', 'pending')`,
    [actionId, orgId, memberId, msgId, spaceId, WORKSPACE_PLAN_IMPORT_ACTION, JSON.stringify(proposal.params)],
  );
  return actionId;
}

async function decide(actionId: string, decision: 'approve' | 'reject' = 'approve') {
  const res = await app.request(`/api/agent/actions/${actionId}/${decision}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const body = await res.json();
  return { status: res.status, body };
}

const stored = async (actionId: string) => (await client!.query(
  `SELECT approval_status, executed_at FROM agent_actions WHERE id = $1`, [actionId])).rows[0];

async function projectCount(prefix: string) {
  return (await client!.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM projects WHERE org_id = $1 AND prefix = $2`,
    [orgId, prefix],
  )).rows[0]!.count;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (err) { unavailable = String(err); return; }
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Plan second approval', $2)`, [orgId, `plan-2nd-${suffix}`]);
  await client.query(
    `INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES
      ($1, $2, 'Plan Member', 'human', false, true),
      ($3, $4, 'Plan Colleague', 'human', false, true)`,
    [memberId, `member-${suffix}@test.local`, colleagueId, `colleague-${suffix}@test.local`],
  );
  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
      ($1, $2, $3, 'member', true),
      ($4, $2, $5, 'member', true)`,
    [randomUUID(), orgId, memberId, randomUUID(), colleagueId],
  );
  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'public', $4)`,
    [spaceId, orgId, `plan-room-${suffix}`, memberId],
  );
  await client.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
    [randomUUID(), spaceId, memberId, randomUUID(), colleagueId],
  );
});

after(async () => {
  if (client) {
    await client.query(`DELETE FROM attention_items WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM action_receipts WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM agent_action_approvers WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM task_activity WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM tasks WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM agent_actions WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM attachment_derivatives WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM message_attachments WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM files WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM space_members WHERE space_id = $1`, [spaceId]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM projects WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[memberId, colleagueId]]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
    await client.end();
  }
  await closeDb();
});

for (const [what, first, second, reason] of [
  ['prefix', 'Shared one,SHM', 'Shared one,SHM', /^Project prefix SHM is no longer available/],
  ['name', 'Same name,SM1', 'Same name,SM2', /^Project name 'Same name' is no longer available/],
] as const) {
  test(`a second plan for a new project whose ${what} is in use is not offered for another approval`, async (t) => {
    if (unavailable) { t.skip(unavailable); return; }
    const one = await preparePlan(`Project,Project Prefix,Task\n${first},First task`);
    const two = await preparePlan(`Project,Project Prefix,Task\n${second},Second task`);
    assert.equal((await decide(one)).body.success, true);
    const { status, body } = await decide(two);
    assert.equal(status, 200);
    assert.equal(body.status, 'pending');
    assert.equal(body.approve_again, false);
    assert.match(body.error, reason);
    assert.deepEqual(await stored(two), { approval_status: 'pending', executed_at: null });
    const told = await humanApprovalApprove({ action_id: two }, {
      org_id: orgId, user_id: memberId, role: 'member', scopes: ['read:workspace', 'write:workspace', 'write:tasks'], token_id: randomUUID().slice(0, 8),
    });
    const { approve_again, message } = JSON.parse(told.content[0]!.text!);
    assert.deepEqual([approve_again, message], [false,
      'The action did not complete. It is still pending, but approving it again would not change that. It can be rejected.']);
    assert.equal((await decide(two, 'reject')).body.success, true);
    assert.equal((await stored(two)).approval_status, 'rejected');
    assert.equal(await projectCount(first.split(',')[1]!), 1);
    if (what === 'name') assert.equal(await projectCount('SM2'), 0);
  });
}

test('a plan with a task for somebody who is away for now can be approved again later', async (t) => {
  if (unavailable) { t.skip(unavailable); return; }
  const id = await preparePlan('Project,Project Prefix,Task,Assignee\nLater on,LTR,First task,Plan Colleague');
  const away = (value: boolean) => client!.query(
    `UPDATE org_members SET is_active = $3 WHERE org_id = $1 AND user_id = $2`, [orgId, colleagueId, !value]);
  await away(true);
  const refused = (await decide(id)).body;
  await away(false);
  assert.equal(refused.status, 'pending');
  assert.equal(refused.retryable, true);
  assert.equal('approve_again' in refused, false);
  assert.equal((await decide(id)).body.success, true);
  assert.equal(await projectCount('LTR'), 1);
});
