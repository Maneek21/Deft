import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { raiseApprovalAttention } from '../src/lib/speed-inbox-refresh.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgId = randomUUID();
const adminId = randomUUID();
const otherAdminId = randomUUID();
const privateSpaceId = randomUUID();
const memberId = randomUUID();
const leaverId = randomUUID();
const roles: Record<string, string> = {
  [adminId]: 'admin',
  [memberId]: 'member',
  [leaverId]: 'member',
};
const publicSpaceId = randomUUID();
const actions = {
  noRoom: randomUUID(),
  withheld: randomUUID(),
  told: randomUUID(),
  own: randomUUID(),
};

const noRoomTitle = 'Draft without a room';
const noRoomMarkdown = 'The text of a draft without a room.';
const withheldTitle = 'Private draft title';
const withheldMarkdown = 'Private draft body';
const toldTitle = 'Shared Draft Title';
const toldMarkdown = 'Body with known UTF-8 byte count: 42.';
const toldBytes = Buffer.byteLength(toldTitle) + Buffer.byteLength(toldMarkdown);
const ownTitle = 'My Own Draft';
const ownMarkdown = 'Full draft text visible to the asker.';

let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

async function getJson(viewerId: string, mount: '/api/attention' | '/api/inbox', path: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: viewerId, org_id: orgId, email: `${viewerId}@test.local`, role: roles[viewerId] } as any);
    await next();
  });
  hono.route(mount, mount === '/api/attention' ? attentionRoutes : inboxRoutes);
  const res = await hono.request(`${mount}${path}`);
  const text = await res.text();
  assert.equal(res.status, 200, `${mount}${path}: ${text}`);
  return JSON.parse(text);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (err) { unavailable = String(err); return; }

  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Redacted draft inbox', $2)`, [orgId, `redacted-draft-${suffix}`]);
  await client.query(
    `INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES
      ($1, $2, 'Draft Admin', 'human', false, true),
      ($3, $4, 'Draft Member', 'human', false, true),
      ($5, $6, 'Draft Leaver', 'human', false, true),
      ($7, $8, 'Second Admin', 'human', false, true)`,
    [
      adminId, `admin-${suffix}@test.local`,
      memberId, `member-${suffix}@test.local`,
      leaverId, `leaver-${suffix}@test.local`,
      otherAdminId, `other-admin-${suffix}@test.local`,
    ],
  );
  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
      ($1, $2, $3, 'admin', true),
      ($4, $2, $5, 'member', true),
      ($6, $2, $7, 'member', true),
      ($8, $2, $9, 'admin', true)`,
    [randomUUID(), orgId, adminId, randomUUID(), memberId, randomUUID(), leaverId, randomUUID(), otherAdminId],
  );
  await client.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'public', $4)`,
    [publicSpaceId, orgId, `draft-room-${suffix}`, memberId],
  );
  await client.query(
    `INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5), ($6, $2, $7)`,
    [randomUUID(), publicSpaceId, adminId, randomUUID(), memberId, randomUUID(), leaverId],
  );

  await client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Drafts', 'private', $3)",
    [privateSpaceId, orgId, adminId]);
  await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), privateSpaceId, adminId]);

  // Only the draft with no target can be assigned to both admins.
  await client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, conversation_id, action, params, approval_tier, approval_status, source)
     VALUES ($1, $2, $3, NULL, 'create_document', $4::jsonb, 'full', 'pending', 'mention'),
            ($5, $2, $3, NULL, 'create_document', $6::jsonb, 'full', 'pending', 'mention')`,
    [actions.noRoom, orgId, leaverId, JSON.stringify({ title: noRoomTitle, markdown: noRoomMarkdown }),
      actions.withheld, JSON.stringify({ title: withheldTitle, markdown: withheldMarkdown, space_id: privateSpaceId })],
  );
  // 2. A draft of a room: its card says how long it is.
  await client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, conversation_id, action, params, approval_tier, approval_status, source)
     VALUES ($1, $2, $3, $4, 'create_document', $5::jsonb, 'full', 'pending', 'mention')`,
    [actions.told, orgId, leaverId, publicSpaceId, JSON.stringify({ title: toldTitle, markdown: toldMarkdown })],
  );
  // 3. A draft of one's own: its card has the text.
  await client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, conversation_id, action, params, approval_tier, approval_status, source)
     VALUES ($1, $2, $3, $4, 'create_document', $5::jsonb, 'full', 'pending', 'mention')`,
    [actions.own, orgId, memberId, publicSpaceId, JSON.stringify({ title: ownTitle, markdown: ownMarkdown })],
  );

  // The admins review requests in place of somebody who left.
  await client.query(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [orgId, leaverId]);

  await raiseApprovalAttention(orgId, actions.withheld);
  await raiseApprovalAttention(orgId, actions.noRoom);
  await client.query('DELETE FROM agent_action_approvers WHERE org_id = $1 AND action_id IN ($2,$3)', [orgId, actions.withheld, actions.noRoom]);
  await raiseApprovalAttention(orgId, actions.told);
  await raiseApprovalAttention(orgId, actions.own);
});

after(async () => {
  if (client) {
    for (const table of ['attention_events', 'attention_items', 'action_receipts', 'agent_action_approvers', 'agent_actions']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await client.query('DELETE FROM space_members WHERE space_id IN ($1,$2)', [publicSpaceId, privateSpaceId]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[adminId, otherAdminId, memberId, leaverId]]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
    await client.end();
  }
  await closeDb();
});

function assertAssignedDraft(item: any) {
  assert.ok(item?.approval);
  assert.notEqual(item.approval.content_redacted, true);
  assert.deepEqual(item.approval.params, {
    summary: `Document draft, ${Buffer.byteLength(noRoomTitle) + Buffer.byteLength(noRoomMarkdown)} bytes`,
    title: { content_omitted: true, content_bytes: Buffer.byteLength(noRoomTitle) },
    markdown: { content_omitted: true, content_bytes: Buffer.byteLength(noRoomMarkdown) },
  });
  for (const text of [noRoomTitle, noRoomMarkdown]) assert.equal(JSON.stringify(item).includes(text), false);
}

test('the attention list shows the card of each draft as the other lists do', async (t) => {
  if (unavailable) { t.skip(unavailable); return; }

  const adminRes = await getJson(adminId, '/api/attention', '?limit=50');
  assertAssignedDraft(adminRes.items.find((i: any) => i.source_id === actions.noRoom));
  const withheldItem = adminRes.items.find((i: any) => i.source_id === actions.withheld);
  const toldItem = adminRes.items.find((i: any) => i.source_id === actions.told);
  assert.ok(withheldItem?.approval, 'withheld draft listed in /api/attention');
  assert.ok(toldItem?.approval, 'told draft listed in /api/attention');

  assert.equal(withheldItem.approval.content_redacted, true);
  assert.deepEqual(withheldItem.approval.params, { redacted: true });
  assert.equal('summary' in withheldItem.approval.params, false);

  assert.notEqual(toldItem.approval.content_redacted, true);
  assert.deepEqual(toldItem.approval.params, {
    summary: `Document draft, ${toldBytes} bytes`,
    title: { content_omitted: true, content_bytes: Buffer.byteLength(toldTitle) },
    markdown: { content_omitted: true, content_bytes: Buffer.byteLength(toldMarkdown) },
  });

  const memberRes = await getJson(memberId, '/api/attention', '?limit=50');
  const ownItem = memberRes.items.find((i: any) => i.source_id === actions.own);
  assert.ok(ownItem?.approval, 'own draft listed in /api/attention');
  assert.notEqual(ownItem.approval.content_redacted, true);
  assert.deepEqual(ownItem.approval.params, { title: ownTitle, markdown: ownMarkdown });
});

test('the Inbox shows the card of each draft as the other lists do', async (t) => {
  if (unavailable) { t.skip(unavailable); return; }

  const adminRes = await getJson(adminId, '/api/inbox', '?limit=50');
  assertAssignedDraft(adminRes.items.find((i: any) => i.approval?.action_id === actions.noRoom));
  const withheldItem = adminRes.items.find((i: any) => i.approval?.action_id === actions.withheld);
  const toldItem = adminRes.items.find((i: any) => i.approval?.action_id === actions.told);
  assert.ok(withheldItem?.approval, 'withheld draft listed in /api/inbox');
  assert.ok(toldItem?.approval, 'told draft listed in /api/inbox');

  assert.equal(withheldItem.approval.content_redacted, true);
  assert.deepEqual(withheldItem.approval.params, { redacted: true });
  assert.equal('summary' in withheldItem.approval.params, false);

  assert.notEqual(toldItem.approval.content_redacted, true);
  assert.deepEqual(toldItem.approval.params, {
    summary: `Document draft, ${toldBytes} bytes`,
    title: { content_omitted: true, content_bytes: Buffer.byteLength(toldTitle) },
    markdown: { content_omitted: true, content_bytes: Buffer.byteLength(toldMarkdown) },
  });

  const memberRes = await getJson(memberId, '/api/inbox', '?limit=50');
  const ownItem = memberRes.items.find((i: any) => i.approval?.action_id === actions.own);
  assert.ok(ownItem?.approval, 'own draft listed in /api/inbox');
  assert.notEqual(ownItem.approval.content_redacted, true);
  assert.deepEqual(ownItem.approval.params, { title: ownTitle, markdown: ownMarkdown });
});
