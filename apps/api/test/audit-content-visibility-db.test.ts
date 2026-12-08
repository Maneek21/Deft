/**
 * The workspace audit log (GET /api/audit) shows an entry's states and
 * metadata only when the viewer can read the item the entry is about, for
 * every kind of item, not only messages. An owner or admin who cannot read a
 * member's private note, knowledge or a canvas in a private room, a personal
 * wiki page, a restricted task or someone else's reminder still sees that
 * the entry exists (who, what action, when), but not its title, room name or
 * content. A readable parent task's entry that embeds a subtask the viewer
 * cannot read (create with subtasks, or its undo) is stripped too. Visibility is judged on the row whether or not it is deleted, and
 * a row that is missing, or an entity type that is not on the reviewed
 * pass-through list, is stripped too (fail closed).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/audit-content-visibility-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const stamp = Date.now();
const p = (name: string) => `w164p1-${name}-${stamp}`;

const ORG = p('org');
const OWNER = p('owner');   // owner, in no private room
const ADMIN = p('admin');   // admin, in ADMIN_SPACE only
const MEMBER = p('member'); // member, in PRIVATE_SPACE only
const PRIVATE_SPACE = p('private-space');
const ADMIN_SPACE = p('admin-space');
const PROJECT = p('project');
const ORG_TASK = p('org-task');
const RESTRICTED_TASK = p('restricted-task');
const DELETED_RESTRICTED_TASK = p('deleted-restricted-task');
const PRIVATE_NOTE = p('private-note');
const DELETED_PRIVATE_NOTE = p('deleted-private-note');
const DELETED_ORG_NOTE = p('deleted-org-note');
const PRIVATE_KNOWLEDGE = p('private-knowledge');
// Knowledge saved in a private room whose page later became workspace-wide
// while space_id stayed (finding X1): the page is readable, the room is not.
const ORG_SCOPED_ROOM_KNOWLEDGE = p('org-scoped-room-knowledge');
const ADMIN_KNOWLEDGE = p('admin-knowledge');
const PERSONAL_PAGE = p('personal-page');
const PRIVATE_DECISION = p('private-decision');
const ORG_PAGE = p('org-page');
const PRIVATE_CANVAS = p('private-canvas');
const ADMIN_CANVAS = p('admin-canvas');
const MEMBER_REMINDER = p('member-reminder');
const OWNER_REMINDER = p('owner-reminder');
const MISSING_TASK = p('missing-task');
const APP_INSTALLATION = p('app-installation');
const MYSTERY = p('mystery');
const BATCH_HIDDEN = p('batch-hidden');
const BATCH_VISIBLE = p('batch-visible');
const SUBTASK_PARENT = p('subtask-parent');

// Strings no owner or admin outside the item may ever see.
const SECRET = `w164p1secret${stamp}`;
// Strings only ADMIN (a member of ADMIN_SPACE) may see.
const ADMIN_ONLY = `w164p1adminonly${stamp}`;
// Strings every owner and admin may see.
const SHOWN = `w164p1shown${stamp}`;
// The owner's own reminder: only the owner may see it.
const OWNER_ONLY = `w164p1owneronly${stamp}`;

const audit = (entity: string) => p(`audit-${entity}`);

type AuditFixture = {
  key: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  metadata?: unknown;
};

const FIXTURES: AuditFixture[] = [
  { key: 'private-note', entityType: 'note', entityId: PRIVATE_NOTE, after: { title: `${SECRET} private note`, visibility: 'private' }, metadata: { action_id: p('a1') } },
  { key: 'deleted-private-note', entityType: 'note', entityId: DELETED_PRIVATE_NOTE, after: { title: `${SECRET} deleted private note`, visibility: 'private' } },
  { key: 'deleted-org-note', entityType: 'note', entityId: DELETED_ORG_NOTE, after: { title: `${SHOWN} deleted org note`, visibility: 'org' } },
  { key: 'private-knowledge', entityType: 'knowledge', entityId: PRIVATE_KNOWLEDGE, after: { type: 'fact', title: `${SECRET} knowledge`, space: `${SECRET} room` } },
  { key: 'org-scoped-room-knowledge', entityType: 'knowledge', entityId: ORG_SCOPED_ROOM_KNOWLEDGE, after: { type: 'fact', title: 'Readable title', space: `${SECRET} room` } },
  { key: 'admin-knowledge', entityType: 'knowledge', entityId: ADMIN_KNOWLEDGE, after: { type: 'fact', title: `${ADMIN_ONLY} knowledge`, space: `${ADMIN_ONLY} room` } },
  { key: 'personal-page', entityType: 'wiki_page', entityId: PERSONAL_PAGE, after: { title: `${SECRET} personal page`, slug: p('personal-slug') } },
  { key: 'private-decision', entityType: 'decision', entityId: PRIVATE_DECISION, after: { implemented_at: '2026-12-05T00:00:00.000Z' }, metadata: { note: `${SECRET} decision` } },
  { key: 'org-page', entityType: 'wiki_page', entityId: ORG_PAGE, before: { content: `${SHOWN} old` }, after: { content: `${SHOWN} new` } },
  { key: 'private-canvas', entityType: 'canvas', entityId: PRIVATE_CANVAS, after: { space_id: PRIVATE_SPACE, title: `${SECRET} canvas` }, metadata: { space_name: `${SECRET} room` } },
  { key: 'admin-canvas', entityType: 'canvas', entityId: ADMIN_CANVAS, after: { space_id: ADMIN_SPACE, title: `${ADMIN_ONLY} canvas` }, metadata: { space_name: `${ADMIN_ONLY} room` } },
  { key: 'restricted-task', entityType: 'task', entityId: RESTRICTED_TASK, after: { title: `${SECRET} restricted task` } },
  { key: 'deleted-restricted-task', entityType: 'task', entityId: DELETED_RESTRICTED_TASK, before: { title: `${SECRET} deleted restricted task` }, after: { is_deleted: true } },
  { key: 'org-task', entityType: 'task', entityId: ORG_TASK, after: { title: `${SHOWN} org task` }, metadata: { action_id: p('a2') } },
  { key: 'missing-task', entityType: 'task', entityId: MISSING_TASK, after: { title: `${SECRET} missing task` } },
  { key: 'batch-hidden', entityType: 'task_batch', entityId: BATCH_HIDDEN, before: { task_ids: [ORG_TASK, RESTRICTED_TASK] }, after: { task_ids: [ORG_TASK, RESTRICTED_TASK], updates: { status: `${SECRET}` } } },
  { key: 'parent-hidden-subtask', entityType: 'task', entityId: SUBTASK_PARENT, after: { id: SUBTASK_PARENT, title: 'Readable parent', subtasks: [{ id: ORG_TASK, title: `${SHOWN} org task` }, { id: RESTRICTED_TASK, title: `${SECRET} restricted subtask`, description: `${SECRET} subtask body` }] }, metadata: { subtask_count: 2 } },
  { key: 'undo-parent-hidden-subtask', entityType: 'task', entityId: SUBTASK_PARENT, before: { id: SUBTASK_PARENT, subtasks: [{ id: RESTRICTED_TASK, title: `${SECRET} undone subtask` }] }, after: { is_deleted: true } },
  { key: 'parent-malformed-subtask', entityType: 'task', entityId: SUBTASK_PARENT, after: { id: SUBTASK_PARENT, subtasks: [{ title: `${SECRET} subtask without id` }] } },
  { key: 'parent-visible-subtask', entityType: 'task', entityId: SUBTASK_PARENT, after: { id: SUBTASK_PARENT, title: 'Readable parent', subtasks: [{ id: ORG_TASK, title: `${SHOWN} org task` }] }, metadata: { subtask_count: 1 } },
  { key: 'batch-visible', entityType: 'task_batch', entityId: BATCH_VISIBLE, before: { task_ids: [ORG_TASK] }, after: { task_ids: [ORG_TASK], updates: { status: `${SHOWN}` } } },
  { key: 'member-reminder', entityType: 'reminder', entityId: MEMBER_REMINDER, after: { content: `${SECRET} reminder`, fire_at: '2026-12-06T00:00:00.000Z' } },
  { key: 'owner-reminder', entityType: 'reminder', entityId: OWNER_REMINDER, after: { content: `${OWNER_ONLY} reminder`, fire_at: '2026-12-06T00:00:00.000Z' } },
  { key: 'mystery', entityType: 'w164p1_unreviewed_type', entityId: MYSTERY, after: { title: `${SECRET} unknown type` } },
  { key: 'app-installation', entityType: 'app_installation', entityId: APP_INSTALLATION, before: { state: 'pending' }, after: { state: `${SHOWN} active` }, metadata: { review_digest: `${SHOWN}-digest` } },
];

async function q(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

before(async () => {
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)`, [ORG]);
  for (const [user, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [MEMBER, 'member']]) {
    await q(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $1, false)`, [user, `${user}@test.local`]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [ORG, user, role]);
  }
  for (const [space, name, member] of [[PRIVATE_SPACE, `${SECRET} room`, MEMBER], [ADMIN_SPACE, `${ADMIN_ONLY} room`, ADMIN]]) {
    await q(
      `INSERT INTO spaces (id, org_id, name, type, is_default, is_archived, agent_enabled, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'private', false, false, true, $4, NOW(), NOW())`,
      [space, ORG, name, member],
    );
    await q(
      `INSERT INTO space_members (id, space_id, user_id, is_muted, notification_level, joined_at)
       VALUES (gen_random_uuid()::text, $1, $2, false, 'all', NOW())`,
      [space, member],
    );
  }
  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $1, $3, NULL)`, [PROJECT, ORG, `P${String(stamp).slice(-6)}`]);
  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id, metadata, is_deleted)
     VALUES ($1, $4, $5, 1, $6, 'todo', $7, NULL, '{}'::jsonb, false),
            ($2, $4, $5, 2, $8, 'todo', $7, $7, '{"visibility":"restricted"}'::jsonb, false),
            ($3, $4, $5, 3, $9, 'todo', $7, $7, '{"visibility":"restricted"}'::jsonb, true),
            ($10, $4, $5, 4, 'Readable parent', 'todo', $7, NULL, '{}'::jsonb, false)`,
    [ORG_TASK, RESTRICTED_TASK, DELETED_RESTRICTED_TASK, ORG, PROJECT, `${SHOWN} org task`, MEMBER, `${SECRET} restricted task`, `${SECRET} deleted restricted task`, SUBTASK_PARENT],
  );
  await q(
    `INSERT INTO notes (id, org_id, user_id, title, content, visibility, is_deleted)
     VALUES ($1, $4, $5, $6, 'body', 'private', false),
            ($2, $4, $5, $7, 'body', 'private', true),
            ($3, $4, $5, $8, 'body', 'org', true)`,
    [PRIVATE_NOTE, DELETED_PRIVATE_NOTE, DELETED_ORG_NOTE, ORG, MEMBER, `${SECRET} private note`, `${SECRET} deleted private note`, `${SHOWN} deleted org note`],
  );
  const pages: Array<[string, string, string | null, string, string, string]> = [
    [PRIVATE_KNOWLEDGE, 'space', PRIVATE_SPACE, MEMBER, 'fact', `${SECRET} knowledge`],
    [ORG_SCOPED_ROOM_KNOWLEDGE, 'org', PRIVATE_SPACE, MEMBER, 'fact', 'Readable title'],
    [ADMIN_KNOWLEDGE, 'space', ADMIN_SPACE, ADMIN, 'fact', `${ADMIN_ONLY} knowledge`],
    [PERSONAL_PAGE, 'user', null, MEMBER, 'fact', `${SECRET} personal page`],
    [PRIVATE_DECISION, 'space', PRIVATE_SPACE, MEMBER, 'decision', `${SECRET} decision`],
    [ORG_PAGE, 'org', null, MEMBER, 'fact', `${SHOWN} org page`],
  ];
  for (const [id, scope, spaceId, userId, type, title] of pages) {
    await q(
      `INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, type, title, slug, content)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $1, 'content')`,
      [id, ORG, scope, spaceId, userId, type, title],
    );
  }
  await q(
    `INSERT INTO canvases (id, org_id, space_id, title) VALUES ($1, $3, $4, $5), ($2, $3, $6, $7)`,
    [PRIVATE_CANVAS, ADMIN_CANVAS, ORG, PRIVATE_SPACE, `${SECRET} canvas`, ADMIN_SPACE, `${ADMIN_ONLY} canvas`],
  );
  await q(
    `INSERT INTO reminders (id, org_id, user_id, message, remind_at, is_sent)
     VALUES ($1, $3, $4, $5, NOW() + interval '1 day', false), ($2, $3, $6, $7, NOW() + interval '1 day', false)`,
    [MEMBER_REMINDER, OWNER_REMINDER, ORG, MEMBER, `${SECRET} reminder`, OWNER, `${OWNER_ONLY} reminder`],
  );
  for (const fixture of FIXTURES) {
    await q(
      `INSERT INTO audit_log (id, org_id, actor_type, actor_id, action, entity_type, entity_id, before_state, after_state, metadata)
       VALUES ($1, $2, 'agent', $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)`,
      [
        audit(fixture.key), ORG, MEMBER, `w164p1_${fixture.key}`, fixture.entityType, fixture.entityId,
        fixture.before === undefined ? null : JSON.stringify(fixture.before),
        fixture.after === undefined ? null : JSON.stringify(fixture.after),
        fixture.metadata === undefined ? null : JSON.stringify(fixture.metadata),
      ],
    );
  }
});

after(async () => {
  await q(`DELETE FROM audit_log WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM reminders WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM canvases WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM wiki_pages WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM notes WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM tasks WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM projects WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM space_members WHERE space_id = ANY($1)`, [[PRIVATE_SPACE, ADMIN_SPACE]]);
  await q(`DELETE FROM spaces WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM org_members WHERE org_id = $1`, [ORG]);
  await q(`DELETE FROM users WHERE id = ANY($1)`, [[OWNER, ADMIN, MEMBER]]).catch(() => undefined);
  await q(`DELETE FROM orgs WHERE id = $1`, [ORG]).catch(() => undefined);
});

type Row = Record<string, unknown> & { id: string; entity_id: string };

async function browse(userId: string, role: string, query = '?limit=200') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG, email: `${userId}@test.local`, role, sid: `w164p1-${stamp}` });
    await next();
  });
  app.route('/api/audit', (await import('../src/routes/audit.js')).auditRoutes);
  const res = await app.request(`/api/audit${query}`);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const rows = JSON.parse(text) as Row[];
  return { text, rows, byKey: (key: string) => rows.find((row) => row.id === audit(key)) };
}

function assertStripped(row: Row | undefined, key: string, entityType: string, entityId: string) {
  assert.ok(row, `the ${key} entry is still listed`);
  assert.equal(row.entity_type, entityType, key);
  assert.equal(row.entity_id, entityId, key);
  assert.equal(row.actor_id, MEMBER, key);
  assert.equal(row.action, `w164p1_${key}`, key);
  assert.ok(row.created_at, key);
  assert.equal(row.before_state, null, key);
  assert.equal(row.after_state, null, key);
  assert.equal(row.metadata, null, key);
  assert.equal(row.content_omitted, true, key);
}

function assertKept(row: Row | undefined, key: string) {
  const fixture = FIXTURES.find((f) => f.key === key)!;
  assert.ok(row, `the ${key} entry is listed`);
  assert.deepEqual(row.before_state, fixture.before ?? null, key);
  assert.deepEqual(row.after_state, fixture.after ?? null, key);
  assert.deepEqual(row.metadata, fixture.metadata ?? null, key);
  assert.notEqual(row.content_omitted, true, key);
}

const HIDDEN_FROM_BOTH: Array<[string, string, string]> = [
  ['private-note', 'note', PRIVATE_NOTE],
  ['deleted-private-note', 'note', DELETED_PRIVATE_NOTE],
  ['private-knowledge', 'knowledge', PRIVATE_KNOWLEDGE],
  ['org-scoped-room-knowledge', 'knowledge', ORG_SCOPED_ROOM_KNOWLEDGE],
  ['personal-page', 'wiki_page', PERSONAL_PAGE],
  ['private-decision', 'decision', PRIVATE_DECISION],
  ['private-canvas', 'canvas', PRIVATE_CANVAS],
  ['restricted-task', 'task', RESTRICTED_TASK],
  ['deleted-restricted-task', 'task', DELETED_RESTRICTED_TASK],
  ['missing-task', 'task', MISSING_TASK],
  ['batch-hidden', 'task_batch', BATCH_HIDDEN],
  ['parent-hidden-subtask', 'task', SUBTASK_PARENT],
  ['undo-parent-hidden-subtask', 'task', SUBTASK_PARENT],
  ['parent-malformed-subtask', 'task', SUBTASK_PARENT],
  ['member-reminder', 'reminder', MEMBER_REMINDER],
  ['mystery', 'w164p1_unreviewed_type', MYSTERY],
];

for (const [viewer, role] of [[OWNER, 'owner'], [ADMIN, 'admin']] as const) {
  test(`${role}: entries about items they cannot read keep who, what and when, and nothing else`, async () => {
    const res = await browse(viewer, role);
    for (const [key, entityType, entityId] of HIDDEN_FROM_BOTH) {
      assertStripped(res.byKey(key), key, entityType, entityId);
    }
    assert.ok(!res.text.includes(SECRET), `no hidden title, room name or content reaches the ${role}`);
  });

  test(`${role}: entries about items they can read are unchanged`, async () => {
    const res = await browse(viewer, role);
    for (const key of ['org-task', 'deleted-org-note', 'org-page', 'batch-visible', 'parent-visible-subtask', 'app-installation']) {
      assertKept(res.byKey(key), key);
    }
  });

  test(`${role}: the filtered view of one entity is stripped the same way`, async () => {
    const res = await browse(viewer, role, `?entity_type=note&entity_id=${encodeURIComponent(PRIVATE_NOTE)}`);
    assert.equal(res.rows.length, 1);
    assertStripped(res.rows[0], 'private-note', 'note', PRIVATE_NOTE);
    assert.ok(!res.text.includes(SECRET), res.text);
  });
}

test('an admin sees knowledge and a canvas in a private room they are in; an owner outside it does not', async () => {
  const admin = await browse(ADMIN, 'admin');
  assertKept(admin.byKey('admin-knowledge'), 'admin-knowledge');
  assertKept(admin.byKey('admin-canvas'), 'admin-canvas');
  assert.ok(admin.text.includes(ADMIN_ONLY));

  const owner = await browse(OWNER, 'owner');
  assertStripped(owner.byKey('admin-knowledge'), 'admin-knowledge', 'knowledge', ADMIN_KNOWLEDGE);
  assertStripped(owner.byKey('admin-canvas'), 'admin-canvas', 'canvas', ADMIN_CANVAS);
  assert.ok(!owner.text.includes(ADMIN_ONLY), owner.text);
});

test('a reminder entry is shown only to the person the reminder belongs to', async () => {
  const owner = await browse(OWNER, 'owner');
  assertKept(owner.byKey('owner-reminder'), 'owner-reminder');

  const admin = await browse(ADMIN, 'admin');
  assertStripped(admin.byKey('owner-reminder'), 'owner-reminder', 'reminder', OWNER_REMINDER);
  assert.ok(!admin.text.includes(OWNER_ONLY), admin.text);
});
