// The guest check on notices that name a task or a project
// (noticeNamesGuestHiddenTaskSql, lib/native-mention-visibility.ts) reads
// each project by a lookup on its key. Release 162 read them by JOINs, and
// PostgreSQL then tested every task of the workspace (deleted ones included),
// or every project of it and their tasks, once per notice: about 4 s for a
// guest with a few hundred unread notices, on every dashboard, notifications,
// Inbox and attention read.
//
// 1. The rewritten check gives exactly the answers the 162 check gave, for an
//    owner, a member and a guest, on every way a notice names a task or a
//    project, and the notifications and Inbox counts and lists match them.
// 2. A guest with 250 unread notices in a workspace of 4,000 tasks: the
//    unread count touches a bounded number of buffer pages (the 162 check
//    touched about 250 times as many) and finishes within a generous bound.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { notifications } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { nativeNotificationAccessSql, noticeNamesGuestHiddenTaskSql } from '../src/lib/native-mention-visibility.js';
import { memberProjectOrNamedTaskSql, taskAliasColumns } from '../src/lib/task-visibility.js';
import { guestVisibleProjectSql, projectAliasColumns } from '../src/lib/project-visibility.js';
import { fullWorkspaceViewSql } from '../src/lib/people-visibility-sql.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { inboxRoutes } from '../src/routes/inbox.js';

/** The check exactly as release 162 shipped it (a JOIN on projects), kept to prove the rewrite answers the same. */
function release162Check(userId: string | SQL, metadata: SQL, orgId: SQL, link: SQL): SQL {
  const object = sql`CASE WHEN jsonb_typeof(${metadata}) = 'object' THEN ${metadata} ELSE '{}'::jsonb END`;
  const taskIds = sql`CASE WHEN jsonb_typeof(${metadata}->'task_ids') = 'array' THEN ${metadata}->'task_ids' ELSE '[]'::jsonb END
    || CASE WHEN jsonb_typeof(${metadata}->'blocking_deps') = 'array' THEN ${metadata}->'blocking_deps' ELSE '[]'::jsonb END`;
  const ref = sql`replace(substring(${link} from '^/tasks\\?(?:[^#]*&)?task=([^&#]+)'), '%2D', '-')`;
  const refNumber = sql`substring(${ref} from '-([0-9]{1,9})$')`;
  const refPrefix = sql`left(${ref}, length(${ref}) - length(${refNumber}) - 1)`;
  return sql`(NOT ${fullWorkspaceViewSql(userId, orgId)} AND (COALESCE((
    SELECT true FROM (
        SELECT named.value AS task_id FROM jsonb_each_text(${object}) named
          WHERE right(named.key, 7) = 'task_id' OR named.key = 'taskId'
        UNION ALL SELECT listed.value FROM jsonb_array_elements_text(${taskIds}) listed
        UNION ALL SELECT ${ref}
        UNION ALL SELECT ref_task.id FROM tasks ref_task
          JOIN projects ref_project ON ref_project.id = ref_task.project_id AND ref_project.org_id = ${orgId}
          WHERE ${refNumber} IS NOT NULL AND ref_task.org_id = ${orgId}
            AND upper(ref_project.prefix) = upper(${refPrefix})
            AND ref_task.number = ${refNumber}::int
      ) noticed
      JOIN tasks noticed_task ON noticed_task.id = noticed.task_id AND noticed_task.org_id = ${orgId}
      JOIN projects noticed_project ON noticed_project.id = noticed_task.project_id
    WHERE ${memberProjectOrNamedTaskSql(userId, taskAliasColumns('noticed_task'))} IS NOT TRUE
      OR ${guestVisibleProjectSql(userId, projectAliasColumns('noticed_project'))} IS NOT TRUE
    LIMIT 1), false)
    OR COALESCE((
      SELECT true FROM (
          SELECT named_project.value AS project_id FROM jsonb_each_text(${object}) named_project
            WHERE right(named_project.key, 10) = 'project_id' OR named_project.key = 'projectId'
          UNION ALL SELECT substring(${link} from '^/tasks\\?(?:[^#]*&)?project=([^&#]+)')
        ) noticed_ref
        JOIN projects noticed_named_project ON noticed_named_project.id = noticed_ref.project_id AND noticed_named_project.org_id = ${orgId}
      WHERE ${guestVisibleProjectSql(userId, projectAliasColumns('noticed_named_project'))} IS NOT TRUE
      LIMIT 1), false)))`;
}

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const letters = run.replace(/[^a-f]/g, '').toUpperCase().padEnd(3, 'Q').slice(0, 3);
const org = randomUUID(), bulkOrg = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID(), agent = randomUUID();
const bulkGuest = randomUUID(), bulkMember = randomUUID();
// [id, name, role (none: an agent with no membership row), workspace, kind]
const people: Array<[string, string, string | null, string, 'human' | 'agent']> = [
  [owner, 'Olive Owner', 'owner', org, 'human'],
  [admin, 'Ada Admin', 'admin', org, 'human'],
  [member, 'Mo Member', 'member', org, 'human'],
  [guest, 'Gus Guest', 'guest', org, 'human'],
  [agent, 'Lou Agent', null, org, 'agent'],
  [bulkMember, 'Bo Member', 'member', bulkOrg, 'human'],
  [bulkGuest, 'Bea Guest', 'guest', bulkOrg, 'human'],
];
const VIEWERS = [owner, admin, member, guest, agent];
const nameOf = (user: string) => people.find(([id]) => id === user)![1];
const guestRoom = randomUUID(), memberRoom = randomUUID(), bulkRoom = randomUUID();

// Projects. PL: linked to the guest's room. PT: connected only by the guest's
// live task. PS: linked to a room the guest is not in. PE: its only tie to the
// guest is a deleted task assigned to them. AL/DL: archived/deleted, linked
// to the guest's room. AH/DH: archived/deleted, not connected to the guest.
type ProjectRow = { id: string; prefix: string; archived?: boolean; deleted?: boolean };
const P: Record<'PL' | 'PT' | 'PS' | 'PE' | 'AL' | 'AH' | 'DL' | 'DH', ProjectRow> = {
  PL: { id: randomUUID(), prefix: `L${letters}` },
  PT: { id: randomUUID(), prefix: `T${letters}` },
  PS: { id: randomUUID(), prefix: `S${letters}` },
  PE: { id: randomUUID(), prefix: `E${letters}` },
  AL: { id: randomUUID(), prefix: `AL${letters}`, archived: true },
  AH: { id: randomUUID(), prefix: `AH${letters}`, archived: true },
  DL: { id: randomUUID(), prefix: `DL${letters}`, deleted: true },
  DH: { id: randomUUID(), prefix: `DH${letters}`, deleted: true },
};
// A project and a task of another workspace (the guest is in a room linked to
// that project there), with a prefix this workspace also has.
const foreignProject = { id: randomUUID(), prefix: P.PL.prefix }, foreignTask = randomUUID();
type TaskRow = { id: string; project: keyof typeof P; number: number; assignee: string; deleted?: boolean; restricted?: boolean };
const T = {
  visible: { id: randomUUID(), project: 'PT', number: 1, assignee: guest },
  hiddenInVisibleProject: { id: randomUUID(), project: 'PT', number: 2, assignee: member },
  hidden: { id: randomUUID(), project: 'PS', number: 1, assignee: member },
  // The task check passes (it names the guest), its project is hidden.
  deletedNamedProjectHidden: { id: randomUUID(), project: 'PE', number: 1, assignee: guest, deleted: true },
  deletedInLinkedProject: { id: randomUUID(), project: 'PL', number: 1, assignee: member, deleted: true },
  deletedHidden: { id: randomUUID(), project: 'PS', number: 2, assignee: member, deleted: true },
  restrictedInLinkedProject: { id: randomUUID(), project: 'PL', number: 2, assignee: member, restricted: true },
  linkedVisible: { id: randomUUID(), project: 'PL', number: 3, assignee: member },
  inArchivedLinked: { id: randomUUID(), project: 'AL', number: 1, assignee: member },
  inArchivedHidden: { id: randomUUID(), project: 'AH', number: 1, assignee: member },
  inDeletedLinked: { id: randomUUID(), project: 'DL', number: 1, assignee: member },
  inDeletedHidden: { id: randomUUID(), project: 'DH', number: 1, assignee: member },
} satisfies Record<string, TaskRow>;
const key = (t: TaskRow) => `${P[t.project].prefix}-${t.number}`;

// Every way a notice names a task or a project, and whether it is hidden from
// the guest. Owners, admins, members and agents see every one.
type Notice = { name: string; metadata: unknown; link: string | null; hiddenFromGuest: boolean; read?: boolean };
const NOTICES: Notice[] = [
  { name: 'visible task by id', metadata: { task_id: T.visible.id }, link: null, hiddenFromGuest: false },
  { name: 'visible task by key link', metadata: {}, link: `/tasks?task=${key(T.visible)}`, hiddenFromGuest: false },
  { name: 'visible task by encoded key link', metadata: {}, link: `/tasks?task=${key(T.visible).replaceAll('-', '%2D')}`, hiddenFromGuest: false },
  { name: 'visible task by id link', metadata: {}, link: `/tasks?task=${T.visible.id}`, hiddenFromGuest: false },
  { name: 'visible task, read', metadata: { task_id: T.visible.id }, link: null, hiddenFromGuest: false, read: true },
  { name: 'linked project task', metadata: { parent_task_id: T.linkedVisible.id }, link: null, hiddenFromGuest: false },
  { name: 'hidden task by id', metadata: { task_id: T.hidden.id }, link: null, hiddenFromGuest: true },
  { name: 'hidden task by key link', metadata: {}, link: `/tasks?task=${key(T.hidden)}`, hiddenFromGuest: true },
  { name: 'hidden task, read', metadata: { taskId: T.hidden.id }, link: null, hiddenFromGuest: true, read: true },
  { name: 'hidden task in a visible project', metadata: { task_id: T.hiddenInVisibleProject.id }, link: null, hiddenFromGuest: true },
  { name: 'task_ids mixing visible and hidden', metadata: { task_ids: [T.visible.id, T.hidden.id] }, link: null, hiddenFromGuest: true },
  { name: 'task_ids all visible', metadata: { task_ids: [T.visible.id, T.linkedVisible.id] }, link: null, hiddenFromGuest: false },
  { name: 'blocking_deps hidden', metadata: { blocking_deps: [T.hiddenInVisibleProject.id] }, link: null, hiddenFromGuest: true },
  { name: 'task check passes, project hidden', metadata: { task_id: T.deletedNamedProjectHidden.id }, link: null, hiddenFromGuest: true },
  { name: 'task check passes, project hidden, by key link', metadata: {}, link: `/tasks?task=${key(T.deletedNamedProjectHidden)}`, hiddenFromGuest: true },
  { name: 'deleted task of a linked project', metadata: { task_id: T.deletedInLinkedProject.id }, link: null, hiddenFromGuest: false },
  { name: 'deleted hidden task', metadata: { task_id: T.deletedHidden.id }, link: null, hiddenFromGuest: true },
  { name: 'restricted task of a linked project', metadata: { task_id: T.restrictedInLinkedProject.id }, link: null, hiddenFromGuest: true },
  { name: 'project directly: linked', metadata: { project_id: P.PL.id }, link: null, hiddenFromGuest: false },
  { name: 'project directly: connected by a task', metadata: { projectId: P.PT.id }, link: null, hiddenFromGuest: false },
  { name: 'project directly: hidden', metadata: { project_id: P.PS.id }, link: null, hiddenFromGuest: true },
  { name: 'project directly: only a deleted task', metadata: { source_project_id: P.PE.id }, link: null, hiddenFromGuest: true },
  { name: 'project link: hidden', metadata: {}, link: `/tasks?project=${P.PS.id}`, hiddenFromGuest: true },
  { name: 'project link: linked', metadata: {}, link: `/tasks?project=${P.PL.id}`, hiddenFromGuest: false },
  { name: 'visible task, hidden project named too', metadata: { task_id: T.visible.id, project_id: P.PS.id }, link: null, hiddenFromGuest: true },
  { name: 'unknown task id', metadata: { task_id: randomUUID() }, link: null, hiddenFromGuest: false },
  { name: 'unknown key', metadata: {}, link: `/tasks?task=${P.PS.prefix}-999`, hiddenFromGuest: false },
  { name: 'hidden task by key link in small letters', metadata: {}, link: `/tasks?view=list&task=${key(T.hidden).toLowerCase()}`, hiddenFromGuest: true },
  { name: 'key link with more digits than a number has', metadata: {}, link: `/tasks?task=${P.PS.prefix}-1234567890`, hiddenFromGuest: false },
  { name: 'key link with no number', metadata: {}, link: `/tasks?task=${P.PS.prefix}-`, hiddenFromGuest: false },
  { name: 'names nothing', metadata: { reminder: 'x' }, link: null, hiddenFromGuest: false },
  { name: 'metadata not an object', metadata: ['task_id'], link: null, hiddenFromGuest: false },
  // Project and task references that resolve to nothing in this workspace name nothing.
  { name: 'project directly: no such project', metadata: { project_id: randomUUID() }, link: null, hiddenFromGuest: false },
  { name: 'project link: no such project', metadata: {}, link: `/tasks?project=${randomUUID()}`, hiddenFromGuest: false },
  { name: 'project directly: another workspace', metadata: { project_id: foreignProject.id }, link: null, hiddenFromGuest: false },
  { name: 'project link: another workspace', metadata: {}, link: `/tasks?project=${foreignProject.id}`, hiddenFromGuest: false },
  { name: 'task of another workspace by id', metadata: { task_id: foreignTask }, link: null, hiddenFromGuest: false },
  { name: 'task of another workspace by id link', metadata: {}, link: `/tasks?task=${foreignTask}`, hiddenFromGuest: false },
  // Archived and deleted projects follow the same connection rule.
  { name: 'task of an archived linked project', metadata: { task_id: T.inArchivedLinked.id }, link: null, hiddenFromGuest: false },
  { name: 'task of an archived hidden project', metadata: { task_id: T.inArchivedHidden.id }, link: null, hiddenFromGuest: true },
  { name: 'task of an archived hidden project by key link', metadata: {}, link: `/tasks?task=${key(T.inArchivedHidden)}`, hiddenFromGuest: true },
  { name: 'project directly: archived linked', metadata: { project_id: P.AL.id }, link: null, hiddenFromGuest: false },
  { name: 'project link: archived hidden', metadata: {}, link: `/tasks?project=${P.AH.id}`, hiddenFromGuest: true },
  { name: 'task of a deleted linked project', metadata: { task_id: T.inDeletedLinked.id }, link: null, hiddenFromGuest: false },
  { name: 'task of a deleted hidden project', metadata: { task_id: T.inDeletedHidden.id }, link: null, hiddenFromGuest: true },
  { name: 'project directly: deleted hidden', metadata: { project_id: P.DH.id }, link: null, hiddenFromGuest: true },
  { name: 'project link: deleted linked', metadata: {}, link: `/tasks?project=${P.DL.id}`, hiddenFromGuest: false },
];
// notice id -> [user, notice]
const rows = new Map<string, [string, Notice]>();

before(async () => {
  await c.connect();
  for (const [id, name] of [[org, 'Guest Notices'], [bulkOrg, 'Guest Notices Bulk'], [otherOrg, 'Guest Notices Other']]) {
    await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [id, name, `gntc-${run}-${id.slice(0, 6)}`]);
  }
  for (const [id, name, role, userOrg, kind] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, $4, $5, 'hash')`,
      [id, `gntc-${run}-${id}@test.local`, `${name} ${run}`, kind, kind === 'agent']);
    if (role) await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [userOrg, id, role]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'gntc guest room', 'private', $4), ($2, $3, 'gntc member room', 'public', $4)`,
    [guestRoom, memberRoom, org, owner]);
  for (const [room, user] of [[guestRoom, guest], [guestRoom, member], [memberRoom, member], [memberRoom, owner]]) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  }
  for (const [k, p] of Object.entries(P)) {
    await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter, is_archived, is_deleted, deleted_at) VALUES ($1, $2, $3, $4, 100, $5, $6, $7)`,
      [p.id, org, `gntc ${k} ${run}`, p.prefix, p.archived ?? false, p.deleted ?? false, p.deleted ? new Date() : null]);
  }
  for (const [project, room] of [[P.PL.id, guestRoom], [P.PS.id, memberRoom], [P.AL.id, guestRoom], [P.DL.id, guestRoom]]) {
    await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
  }
  const foreignRoom = randomUUID();
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'gntc foreign room', 'private', $3)`, [foreignRoom, otherOrg, owner]);
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [foreignRoom, guest]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, $3, $4, 100)`,
    [foreignProject.id, otherOrg, `gntc foreign ${run}`, foreignProject.prefix]);
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [foreignProject.id, foreignRoom]);
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status) VALUES ($1, $2, $3, 1, $4, $5, $5, 'todo')`,
    [foreignTask, otherOrg, foreignProject.id, `gntc-${run} foreign`, owner]);
  for (const t of Object.values(T) as TaskRow[]) {
    await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status, is_deleted, metadata)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'todo', $8, $9)`,
    [t.id, org, P[t.project].id, t.number, `gntc-${run} ${key(t)}`, member, t.assignee, t.deleted ?? false,
      JSON.stringify(t.restricted ? { visibility: 'restricted' } : {})]);
  }
  for (const user of VIEWERS) {
    for (const notice of NOTICES) {
      const id = randomUUID();
      rows.set(id, [user, notice]);
      await c.query(`INSERT INTO notifications (id, org_id, user_id, type, title, link, metadata, is_read)
        VALUES ($1, $2, $3, 'task_updated', $4, $5, $6, $7)`, [id, org, user, notice.name, notice.link, JSON.stringify(notice.metadata), notice.read ?? false]);
    }
  }
});

after(async () => {
  for (const o of [org, bulkOrg, otherOrg]) {
    await c.query(`DELETE FROM notifications WHERE org_id = $1`, [o]).catch(() => {});
    await c.query(`DELETE FROM tasks WHERE org_id = $1`, [o]);
    await c.query(`DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)`, [o]);
    await c.query(`DELETE FROM projects WHERE org_id = $1`, [o]);
    await c.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [o]);
    await c.query(`DELETE FROM spaces WHERE org_id = $1`, [o]);
    await c.query(`DELETE FROM org_members WHERE org_id = $1`, [o]);
  }
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [people.map(([id]) => id)]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, bulkOrg, otherOrg]]);
  await c.end();
});

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    // A guest's session claims role 'member': only org_members makes them a guest.
    const role = people.find(([id]) => id === viewer)![2];
    ctx.set('user', { id: viewer, org_id: org, email: `gntc-${run}-${viewer}@test.local`, sid: 's', role: !role || role === 'guest' ? 'member' : role } as never);
    await next();
  });
  hono.route('/api/notifications', notificationRoutes);
  hono.route('/api/inbox', inboxRoutes);
  return hono;
}

async function getJson(viewer: string, path: string) {
  const res = await app(viewer).request(path);
  const text = await res.text();
  assert.equal(res.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}

test('the check answers exactly as the 162 check for every notice and every role', async () => {
  for (const user of VIEWERS) {
    const result = await db.execute(sql`SELECT n.id,
        ${release162Check(user, sql`n.metadata`, sql`n.org_id`, sql`n.link`)} AS before,
        ${noticeNamesGuestHiddenTaskSql(user, sql`n.metadata`, sql`n.org_id`, sql`n.link`)} AS after
      FROM notifications n WHERE n.org_id = ${org} AND n.user_id = ${user}`);
    const answers = (result as unknown as { rows: Array<{ id: string; before: boolean; after: boolean }> }).rows;
    assert.equal(answers.length, NOTICES.length);
    for (const row of answers) {
      const [, notice] = rows.get(row.id)!;
      const expected = user === guest && notice.hiddenFromGuest;
      assert.equal(row.before, expected, `162 check, ${notice.name}, ${nameOf(user)}`);
      assert.equal(row.after, row.before, `rewrite differs from 162: ${notice.name}, ${nameOf(user)}`);
    }
  }
});

test('notifications list, unread count and Inbox count match the expected visibility for every role', async () => {
  assert.ok(NOTICES.length <= 50, 'every notice fits on the first page of the list');
  for (const user of VIEWERS) {
    const expected = [...rows].filter(([, [u, n]]) => u === user && !(user === guest && n.hiddenFromGuest));
    const listed = await getJson(user, '/api/notifications');
    assert.deepEqual(listed.notifications.map((n: { id: string }) => n.id).sort(), expected.map(([id]) => id).sort(), `list for ${nameOf(user)}`);
    const unread = expected.filter(([, [, n]]) => !n.read).length;
    assert.equal(listed.unread_count, unread, `unread count for ${nameOf(user)}`);
    const inbox = await getJson(user, '/api/inbox?count_only=1');
    assert.equal(inbox.unread_count, unread, `Inbox count for ${nameOf(user)}`);
  }
  // Sanity: the fixture hides something from the guest and leaves something visible.
  assert.ok(NOTICES.some((n) => n.hiddenFromGuest) && NOTICES.some((n) => !n.hiddenFromGuest));
});

test('a guest with 250 unread notices in a workspace of 4,000 tasks: each named task is read by its key', async () => {
  // A workspace with one project linked to the guest's room and one they
  // cannot see, 2,000 tasks each (a quarter of them deleted).
  const linked = randomUUID(), secret = randomUUID();
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'gntc bulk room', 'private', $3)`, [bulkRoom, bulkOrg, bulkMember]);
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)`, [bulkRoom, bulkGuest, bulkMember]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $3, 'gntc bulk linked', $4, 3000), ($2, $3, 'gntc bulk secret', $5, 3000)`,
    [linked, secret, bulkOrg, `BL${letters}`, `BS${letters}`]);
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [linked, bulkRoom]);
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status, is_deleted)
    SELECT gen_random_uuid()::text, $1, CASE WHEN n % 2 = 0 THEN $2 ELSE $3 END, n, 'gntc bulk ' || n, $4, $4, 'todo', n % 4 = 1
    FROM generate_series(1, 4000) n`, [bulkOrg, linked, secret, bulkMember]);
  // 250 unread notices naming a task each (by id, or by key link for a fifth), half of each project.
  await c.query(`INSERT INTO notifications (id, org_id, user_id, type, title, link, metadata)
    SELECT gen_random_uuid()::text, $1, $2, 'system', 'gntc bulk notice',
      CASE WHEN picked.n % 5 = 0 THEN '/tasks?task=' || p.prefix || '-' || t.number END,
      CASE WHEN picked.n % 5 = 0 THEN '{}'::jsonb ELSE jsonb_build_object('task_id', t.id) END
    FROM (SELECT n FROM generate_series(1, 250) n) picked
    JOIN tasks t ON t.org_id = $1 AND t.number = picked.n * 16 - picked.n % 2
    JOIN projects p ON p.id = t.project_id`, [bulkOrg, bulkGuest]);
  await c.query(`ANALYZE tasks`);
  await c.query(`ANALYZE projects`);
  await c.query(`ANALYZE notifications`);

  // The unread count exactly as GET /api/notifications runs it.
  const query = db.select({ count: sql<number>`count(*)::int` }).from(notifications).where(and(
    eq(notifications.user_id, bulkGuest),
    eq(notifications.org_id, bulkOrg),
    nativeNotificationAccessSql(bulkGuest, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
    eq(notifications.is_read, false),
  ));
  const [count] = await query;
  // Every other notice names a task of the secret project. A deleted task of
  // the linked project does not hide its notice (the linked room connects it).
  assert.equal(count.count, 125, 'half the notices are shown');

  // The work it does, as buffer pages touched: deterministic, unlike time. On
  // this fixture the 162 check touched about 1,050,000 pages (it tested every
  // task, or every project and its tasks, per notice); a lookup by key about
  // 4,000. JIT is off so compile time does not count against the time bound.
  const { sql: text, params } = query.toSQL();
  await c.query('SET jit = off');
  try {
    const explained = await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params);
    const plan = (explained.rows[0] as Record<string, any>)['QUERY PLAN'][0];
    const pages = (plan['Plan']['Shared Hit Blocks'] ?? 0) + (plan['Plan']['Shared Read Blocks'] ?? 0);
    assert.ok(pages < 50_000, `the unread count touched ${pages} buffer pages`);
    assert.ok(plan['Execution Time'] < 5_000, `the unread count took ${plan['Execution Time']} ms`);
    // The key in a link is taken apart once for a notice, not again for every project of the workspace: 3,000
    // notices in a workspace of 20 projects took a second for that alone.
    const parts = (node: Record<string, any>): Array<Record<string, any>> => [node, ...(node['Plans'] ?? []).flatMap(parts)];
    const byPrefix = parts(plan['Plan']).filter((node) => node['Alias'] === 'ref_project');
    assert.ok(byPrefix.length > 0, 'the projects are looked up by the prefix in the link');
    assert.ok(byPrefix.every((node) => !/substring/i.test(JSON.stringify({ ...node, Plans: undefined }))), JSON.stringify(byPrefix));
  } finally {
    await c.query('RESET jit');
  }
});
