/**
 * resolveNativeMentions, old against new on the same rows.
 *
 * The old resolver (kept below verbatim as resolveNativeMentionsBase) read the
 * caller twice (the agent boundary, then the people view) and then ran one to
 * three statements per reference, all side by side. The new one reads the
 * caller once and each kind present in one statement, one after another. The
 * live preview resolver now asks it up to a hundred references per call
 * instead of 25.
 *
 * 1. Same answers, compared with deepStrictEqual: for members, a guest, an
 *    agent held to one project and one chat, a deactivated member, an agent
 *    named with another employee id, an agent whose employee is inactive, and
 *    people from outside the workspace; for references of every kind that
 *    are visible, deleted, restricted, in another workspace, unknown, and
 *    repeated in mixed order; with document mentions on and off; and for
 *    preview texts (mentionPreviewTexts, withMentionNames) of 200 references.
 * 2. Measured old against new in the same job: statements, returned rows,
 *    pooled connection time (checkout to release) and the most connections
 *    held at once, for 1, 10, 25 and 100 references and a 200-reference
 *    preview. Lines start with `# [speed-mentions]`.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/speed-mentions-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import { NativeMentionRefsSchema, nativeMentionRef, nativeMentionToken, type NativeMentionKind, type NativeMentionRef } from '@deft/shared';
import { documents } from '@deft/db/documents';
import { closeDb, db } from '../src/lib/db.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { visibleDocumentCondition } from '../src/lib/document-access.js';
import { nativeSourceAccessSql, nativeTaskAccessSql } from '../src/lib/native-mention-visibility.js';
import { peopleViewer, personVisibleSql } from '../src/lib/people-visibility.js';
import { resolveNativeMentions, type NativeMentionContext, type NativeMentionProjection } from '../src/lib/native-mentions.js';
import { mentionPreviewTexts, withMentionNames, type MentionLabelResolver } from '../src/lib/mention-preview-text.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
const setFlag = (on: boolean) => { process.env.DEFT_NATIVE_MENTIONS_ENABLED = on ? 'true' : 'false'; };

// ---------------------------------------------------------------------------
// The one-at-a-time resolver, with the same display-name rule as the
// batched lookup. A legacy Defty without a live employee keeps its user name.
// ---------------------------------------------------------------------------
const canonicalDeftySql = sql`(ae.runtime_kind = ${DEFTY_SYSTEM_RUNTIME_KIND} AND ae.slug = ${DEFTY_SYSTEM_EMPLOYEE_SLUG} AND ae.is_byoa = false)`;
const rows = <T extends Record<string, unknown>>(result: unknown): T[] =>
  ((result as { rows?: T[] }).rows ?? []) as T[];

async function baseActiveActor(ctx: NativeMentionContext) {
  return rows<{ role: string; kind: string; employee_id: string | null; allowed_space_ids: string[] | null; project_ids: string[] | null; is_defty_system: boolean }>(
    await db.execute(sql`SELECT om.role, u.kind, ae.id AS employee_id, ae.space_ids AS allowed_space_ids, ae.project_ids, ${canonicalDeftySql} AS is_defty_system
      FROM org_members om JOIN users u ON u.id = om.user_id
      LEFT JOIN agent_employees ae ON ae.user_id = u.id AND ae.org_id = om.org_id
        AND ae.is_active = true AND (ae.is_deleted = false OR ${canonicalDeftySql})
      WHERE om.org_id = ${ctx.orgId} AND om.user_id = ${ctx.userId} AND om.is_active = true
      LIMIT 1`),
  )[0] ?? null;
}

async function baseEmployeeBoundary(ctx: NativeMentionContext, source: { project_id: string | null; space_id: string | null }): Promise<boolean> {
  const actor = await baseActiveActor(ctx);
  if (!actor) return false;
  if (ctx.employeeId && actor.employee_id !== ctx.employeeId) return false;
  if (actor.kind !== 'agent') return !ctx.employeeId;
  if (!actor.employee_id) return false;
  if (source.project_id && !actor.is_defty_system && actor.project_ids?.length
    && !actor.project_ids.includes(source.project_id)) return false;
  return !source.space_id || !actor.allowed_space_ids?.length || actor.allowed_space_ids.includes(source.space_id);
}

/** loadNativeSource(ctx, { kind: 'wiki_page', id }) as it was. */
async function baseLoadWikiSource(ctx: NativeMentionContext, id: string) {
  const row = rows<Record<string, unknown> & { label: string; href: string; space_id: string | null; project_id: string | null }>(
    await db.execute(sql`SELECT w.id, w.content, w.title AS label, w.user_id AS owner_user_id,
        w.space_id, NULL::text AS project_id, '/knowledge?slug=' || w.slug AS href
        FROM wiki_pages w WHERE w.org_id = ${ctx.orgId} AND w.id = ${id} AND w.is_deleted = false
        ${sql``}`))[0] ?? null;
  if (!row) return row;
  const visible = rows(await db.execute(sql`SELECT 1 WHERE
    ${nativeSourceAccessSql(ctx.userId, sql`${'wiki_page'}`, sql`${id}`, sql`${ctx.orgId}`)}`));
  return visible.length && await baseEmployeeBoundary(ctx, row) ? row : null;
}

async function resolveNativeMentionsBase(ctx: NativeMentionContext, refs: NativeMentionRef[]): Promise<NativeMentionProjection[]> {
  NativeMentionRefsSchema.parse(refs);
  if (!(await baseEmployeeBoundary(ctx, { project_id: null, space_id: null }))) return refs.map(ref => ({ ref, state: 'unavailable' }));
  const viewer = await peopleViewer(ctx.orgId, ctx.userId);
  return Promise.all(refs.map(async ref => {
    let row: Record<string, unknown> | undefined;
    if (ref.resource_type === 'person') {
      row = rows(await db.execute(sql`SELECT CASE WHEN u.kind = 'agent' AND ae.is_deleted = false
          THEN coalesce(nullif(btrim(ae.name), ''), u.name) ELSE u.name END AS label,
          u.avatar_url, u.kind, u.title AS description
        FROM users u JOIN org_members om ON om.user_id = u.id
        LEFT JOIN agent_employees ae ON ae.user_id = u.id AND ae.org_id = om.org_id
        WHERE om.org_id = ${ctx.orgId} AND om.is_active = true AND u.id = ${ref.resource_id}
          AND ${personVisibleSql(viewer, sql`u.id`)}
          AND (u.kind <> 'agent' OR ae.is_deleted = false OR ${canonicalDeftySql}) LIMIT 1`))[0];
    } else if (ref.resource_type === 'task') {
      row = rows(await db.execute(sql`SELECT p.prefix || '-' || t.number || ' · ' || t.title AS label,
        '/tasks?task=' || t.id AS href, t.project_id
        FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE t.org_id = ${ctx.orgId} AND t.id = ${ref.resource_id} AND t.is_deleted = false
          AND p.is_deleted = false AND ${nativeTaskAccessSql(ctx.userId)} LIMIT 1`))[0];
      if (row && !(await baseEmployeeBoundary(ctx, { project_id: row.project_id as string, space_id: null }))) row = undefined;
    } else if (ref.resource_type === 'document') {
      if (process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true') {
        [row] = await db.select({ label: sql<string>`coalesce(nullif(btrim(${documents.title}), ''), 'Untitled')`, href: sql<string>`'/d/' || ${documents.id}` })
          .from(documents).where(and(eq(documents.id, ref.resource_id), visibleDocumentCondition(ctx.userId, ctx.orgId))).limit(1);
      }
    } else {
      const source = await baseLoadWikiSource(ctx, ref.resource_id);
      if (source) row = { label: source.label, href: source.href };
    }
    if (!row) return { ref, state: 'unavailable' as const };
    return {
      ref, state: 'available' as const, label: String(row.label),
      href: typeof row.href === 'string' ? row.href : undefined,
      group: ref.resource_type === 'task' ? 'Tasks' as const : ref.resource_type === 'wiki_page' ? 'Wikis' as const :
        ref.resource_type === 'document' ? 'Documents' as const :
        row.kind === 'agent' ? 'Agents' as const : 'People' as const,
      avatar_url: typeof row.avatar_url === 'string' ? row.avatar_url : null,
      description: typeof row.description === 'string' ? row.description : null,
    };
  }));
}

/** The preview resolver before this change: the old resolver, asked 25 at a time (a given resolver still is). */
const baseResolver: MentionLabelResolver = (reader, refs) => resolveNativeMentionsBase(reader, refs);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
let fx: DrivesFixture;
const run = randomUUID().slice(0, 8);
const P = { projA: randomUUID(), projB: randomUUID(), projDeleted: randomUUID(), projOther: randomUUID() };
const bulk = { people: [] as string[], tasks: [] as string[], wikis: [] as string[], docs: [] as string[] };
const ids: Record<string, string> = {};
const refs: Record<string, NativeMentionRef> = {};
const viewers: Record<string, NativeMentionContext> = {};

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('speed-mentions');
  const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
  const org = fx.orgId, other = fx.otherOrgId, people = fx.people;

  // Agents: one held to project A and the team chat (a member of both chats),
  // one whose employee is inactive, one whose employee is deleted, Defty's own
  // (deleted, still named), and an agent user with no employee at all.
  const restrictedEmployee = randomUUID(), inactiveEmployee = randomUUID(), deletedEmployee = randomUUID(), deftyEmployee = randomUUID();
  ids.agentRestricted = await fx.addPerson({ kind: 'agent', agentEmployeeId: restrictedEmployee });
  ids.agentInactive = await fx.addPerson({ kind: 'agent', agentEmployeeId: inactiveEmployee });
  ids.agentDeleted = await fx.addPerson({ kind: 'agent', agentEmployeeId: deletedEmployee });
  ids.defty = await fx.addPerson({ kind: 'agent', agentEmployeeId: deftyEmployee });
  ids.agentNoEmployee = await fx.addPerson({ kind: 'agent' });
  ids.deactivated = await fx.addPerson({ active: false });
  // Keep the account and employee names different so we can tell which one a mention uses.
  await q(`UPDATE users SET name = 'System account' WHERE id = $1`, [ids.defty]);
  await q(`UPDATE agent_employees SET name = 'Project helper', project_ids = ARRAY[$2]::text[], space_ids = ARRAY[$3]::text[] WHERE id = $1`,
    [restrictedEmployee, P.projA, fx.spaces.team]);
  await q(`UPDATE agent_employees SET is_active = false WHERE id = $1`, [inactiveEmployee]);
  await q(`UPDATE agent_employees SET is_deleted = true WHERE id = $1`, [deletedEmployee]);
  await q(`UPDATE agent_employees SET runtime_kind = $2, slug = $3, is_byoa = false, is_deleted = true WHERE id = $1`,
    [deftyEmployee, DEFTY_SYSTEM_RUNTIME_KIND, DEFTY_SYSTEM_EMPLOYEE_SLUG]);
  for (const space of [fx.spaces.team, fx.spaces.other]) {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, ids.agentRestricted]);
  }
  const { rows: [agentUserEmployee] } = await q('SELECT id FROM agent_employees WHERE org_id = $1 AND user_id = $2', [org, people.agentUser]);

  // Projects and tasks. Project A is linked to the team chat (the guest sees its
  // tasks); project B is not; one project is deleted; one is in the other workspace.
  for (const [id, orgId, prefix, lead, deleted] of [
    [P.projA, org, 'SPA', people.owner, false], [P.projB, org, 'SPB', people.owner, false],
    [P.projDeleted, org, 'SPD', people.owner, true], [P.projOther, other, 'SPO', people.outsider, false],
  ] as const) {
    await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter, is_deleted) VALUES ($1, $2, $3, $4, $5, 500, $6)`,
      [id, orgId, `Speed ${prefix} ${run}`, prefix, lead, deleted]);
  }
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), P.projA, fx.spaces.team]);
  const task = async (name: string, projectId: string, number: number, extra: { metadata?: unknown; deleted?: boolean; assignee?: string; orgId?: string; by?: string } = {}) => {
    ids[name] = randomUUID();
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by, assignee_id, metadata, is_deleted)
      VALUES ($1, $2, $3, $4, $5, 'todo', 'p2', $6, $7, $8::jsonb, $9)`,
    [ids[name], extra.orgId ?? org, projectId, number, `Speed ${name}`, extra.by ?? people.owner, extra.assignee ?? null,
      JSON.stringify(extra.metadata ?? {}), extra.deleted === true]);
  };
  await task('taskA', P.projA, 1);
  await task('taskB', P.projB, 2);
  await task('taskGuestNamed', P.projB, 3, { assignee: people.guest });
  await task('taskRestricted', P.projA, 4, { metadata: { visibility: 'restricted', visible_user_ids: [people.member2] } });
  await task('taskDeleted', P.projA, 5, { deleted: true });
  await task('taskInDeletedProject', P.projDeleted, 6);
  await task('taskOtherOrg', P.projOther, 7, { orgId: other, by: people.outsider });

  // Documents: the open Workspace drive, a blank title, a private drive (unshared,
  // and one shared with the guest), a deleted one, one in the other workspace.
  const privateDrive = await fx.insertDrive({ kind: 'private' });
  const otherDrive = randomUUID();
  await q(`INSERT INTO drives (id, org_id, name, kind, system_key, default_role, created_by) VALUES ($1, $2, 'Workspace', 'open', 'workspace', 'edit', $3)`,
    [otherDrive, other, people.outsider]);
  ids.docWorkspace = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `Speed plan ${run}` });
  ids.docBlank = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: '   ' });
  ids.docPrivate = await fx.insertDocument({ driveId: privateDrive, title: 'Speed private' });
  ids.docSharedGuest = await fx.insertDocument({ driveId: privateDrive, title: 'Speed shared' });
  await fx.share(ids.docSharedGuest, { user: people.guest }, 'view');
  ids.docDeleted = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Speed deleted', deleted: true });
  ids.docOtherOrg = await fx.insertDocument({ driveId: otherDrive, title: 'Speed elsewhere' });

  // Wiki pages: the workspace, the team chat, the private chat, one person's own,
  // a deleted one, one in the other workspace.
  const wiki = async (name: string, scope: 'org' | 'space' | 'user', extra: { space?: string; user?: string; deleted?: boolean; orgId?: string } = {}) => {
    ids[name] = randomUUID();
    await q(`INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, type, title, slug, content, is_deleted)
      VALUES ($1, $2, $3, $4, $5, 'fact', $6, $7, 'x', $8)`,
    [ids[name], extra.orgId ?? org, scope, extra.space ?? null, extra.user ?? people.owner, `Speed ${name}`, `speed-${name}-${run}`.toLowerCase(), extra.deleted === true]);
  };
  await wiki('wikiOrg', 'org');
  await wiki('wikiTeam', 'space', { space: fx.spaces.team });
  await wiki('wikiOther', 'space', { space: fx.spaces.other });
  await wiki('wikiMine', 'user', { user: people.member });
  await wiki('wikiDeleted', 'org', { deleted: true });
  await wiki('wikiOtherOrg', 'org', { orgId: other, user: people.outsider });

  // Two hundred references a member can see, for the preview and the measurements.
  bulk.people = Array.from({ length: 110 }, () => randomUUID());
  await q(`INSERT INTO users (id, email, name, kind, is_agent)
    SELECT id, 'speed-' || $2 || '-' || n || '@mentions.test', 'Speed person ' || n, 'human', false
    FROM unnest($1::text[]) WITH ORDINALITY AS u(id, n)`, [bulk.people, run]);
  await q(`INSERT INTO org_members (id, org_id, user_id, role) SELECT gen_random_uuid()::text, $2, id, 'member' FROM unnest($1::text[]) AS u(id)`,
    [bulk.people, org]);
  bulk.tasks = Array.from({ length: 40 }, () => randomUUID());
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    SELECT id, $2, $3, 100 + n, 'Speed bulk ' || n, 'todo', 'p2', $4 FROM unnest($1::text[]) WITH ORDINALITY AS t(id, n)`,
  [bulk.tasks, org, P.projA, people.owner]);
  bulk.wikis = Array.from({ length: 25 }, () => randomUUID());
  await q(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content)
    SELECT id, $2, 'org', $3, 'fact', 'Speed bulk page ' || n, 'speed-bulk-' || $4 || '-' || n, 'x' FROM unnest($1::text[]) WITH ORDINALITY AS w(id, n)`,
  [bulk.wikis, org, people.owner, run]);
  for (let n = 0; n < 25; n += 1) bulk.docs.push(await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `Speed bulk doc ${n}` }));

  const person = (name: string, id: string) => { refs[name] = nativeMentionRef('person', id); };
  for (const name of ['owner', 'admin', 'member', 'member2', 'guest', 'agentUser', 'outsider'] as const) person(name, people[name]);
  for (const name of ['agentRestricted', 'agentInactive', 'agentDeleted', 'defty', 'agentNoEmployee', 'deactivated']) person(name, ids[name]!);
  refs.personUnknown = nativeMentionRef('person', randomUUID());
  for (const name of ['taskA', 'taskB', 'taskGuestNamed', 'taskRestricted', 'taskDeleted', 'taskInDeletedProject', 'taskOtherOrg']) refs[name] = nativeMentionRef('task', ids[name]!);
  refs.taskUnknown = nativeMentionRef('task', randomUUID());
  for (const name of ['docWorkspace', 'docBlank', 'docPrivate', 'docSharedGuest', 'docDeleted', 'docOtherOrg']) refs[name] = nativeMentionRef('document', ids[name]!);
  refs.docUnknown = nativeMentionRef('document', randomUUID());
  for (const name of ['wikiOrg', 'wikiTeam', 'wikiOther', 'wikiMine', 'wikiDeleted', 'wikiOtherOrg']) refs[name] = nativeMentionRef('wiki_page', ids[name]!);
  refs.wikiUnknown = nativeMentionRef('wiki_page', randomUUID());

  const as = (userId: string, employeeId?: string): NativeMentionContext => ({ orgId: org, userId, ...(employeeId ? { employeeId } : {}) });
  Object.assign(viewers, {
    owner: as(people.owner), admin: as(people.admin), member: as(people.member), member2: as(people.member2), guest: as(people.guest),
    agentUser: as(people.agentUser, agentUserEmployee.id),
    agentUserNoEmployeeId: as(people.agentUser),
    agentRestricted: as(ids.agentRestricted, restrictedEmployee),
    agentRestrictedOtherEmployeeId: as(ids.agentRestricted, randomUUID()),
    agentInactive: as(ids.agentInactive, inactiveEmployee),
    agentNoEmployee: as(ids.agentNoEmployee),
    personAsEmployee: as(people.member, restrictedEmployee),
    deactivated: as(ids.deactivated),
    outsider: as(people.outsider),
    unknownUser: as(randomUUID()),
  });
});

after(async () => {
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  if (skip) return;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const q = (text: string, values: unknown[]) => fx.client.query(text, values);
    await q('DELETE FROM wiki_pages WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM tasks WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM projects WHERE org_id = ANY($1::text[])', [orgs]);
    await q('DELETE FROM org_members WHERE user_id = ANY($1::text[])', [bulk.people]);
    await q('DELETE FROM users WHERE id = ANY($1::text[])', [bulk.people]);
    // Documents, drives, chats, employees, memberships, both workspaces and the fixture's people.
    await fx.teardown();
  }
  await closeDb();
});

// ---------------------------------------------------------------------------
// 1. Same answers
// ---------------------------------------------------------------------------
/** Old and new on the same rows; the new answer is returned. */
async function same(ctx: NativeMentionContext, list: NativeMentionRef[], label: string) {
  const old = await resolveNativeMentionsBase(ctx, list);
  const fresh = await resolveNativeMentions(ctx, list);
  assert.deepStrictEqual(fresh, old, label);
  return fresh;
}

/** Every fixture reference, then repeats, in a mixed order. */
function mixedFixtureRefs(): NativeMentionRef[] {
  const all = Object.values(refs);
  const repeats = [refs.taskA!, refs.member!, refs.wikiOrg!, refs.docWorkspace!, refs.personUnknown!, refs.taskRestricted!, refs.member!, refs.wikiOther!];
  const list = [...all, ...repeats];
  // A fixed shuffle (37 is prime to the length), so kinds and repeats are mixed.
  return list.map((ref, n) => ({ ref, key: (n * 37) % list.length })).sort((a, b) => a.key - b.key).map(({ ref }) => ref);
}

const stateOf = (shown: NativeMentionProjection[], ref: NativeMentionRef) => shown.find((item) => item.ref === ref)?.state;

test('same answers as before for every viewer, every kind and every case, mentions on and off', { skip }, async () => {
  const list = mixedFixtureRefs();
  assert.ok(list.length <= 100);
  for (const on of [true, false]) {
    setFlag(on);
    for (const [name, ctx] of Object.entries(viewers)) {
      const shown = await same(ctx, list, `${name}, mentions ${on ? 'on' : 'off'}: all at once`);
      assert.equal(shown.length, list.length);
      shown.forEach((item, at) => assert.equal(item.ref, list[at], `${name}: answer ${at} is for reference ${at}`));
      for (const [refName, ref] of Object.entries(refs)) {
        await same(ctx, [ref], `${name}, mentions ${on ? 'on' : 'off'}: ${refName} alone`);
      }
    }
  }
});

test('the fixture reaches every rule it is meant to (checked on the new answers)', { skip }, async () => {
  setFlag(true);
  const list = mixedFixtureRefs();
  const states = async (viewer: string) => {
    const shown = await same(viewers[viewer]!, list, viewer);
    return (name: string) => stateOf(shown, refs[name]!);
  };
  const member = await states('member');
  const agents = await resolveNativeMentions(viewers.member!, [refs.agentUser!, refs.agentRestricted!, refs.defty!]);
  assert.deepEqual(agents.map(row => row.label), ['Agent', 'Project helper', 'System account'],
    'live employees use their own names and a deleted system employee retains the account name');
  for (const name of ['member2', 'agentUser', 'agentInactive', 'defty', 'taskA', 'taskB', 'docWorkspace', 'docBlank', 'wikiOrg', 'wikiTeam', 'wikiMine']) {
    assert.equal(member(name), 'available', `member sees ${name}`);
  }
  for (const name of ['outsider', 'deactivated', 'agentDeleted', 'agentNoEmployee', 'personUnknown',
    'taskRestricted', 'taskDeleted', 'taskInDeletedProject', 'taskOtherOrg', 'taskUnknown',
    'docPrivate', 'docDeleted', 'docOtherOrg', 'docUnknown', 'wikiOther', 'wikiDeleted', 'wikiOtherOrg', 'wikiUnknown']) {
    assert.equal(member(name), 'unavailable', `member does not see ${name}`);
  }
  const blank = (await resolveNativeMentions(viewers.member!, [refs.docBlank!]))[0]!;
  assert.equal(blank.label, 'Untitled');
  const member2 = await states('member2');
  assert.equal(member2('taskRestricted'), 'available', 'a restricted task names member2');
  assert.equal(member2('wikiOther'), 'available', 'member2 is in the private chat');
  assert.equal(member2('wikiMine'), 'unavailable', 'another person\'s own page');
  const guest = await states('guest');
  assert.equal(guest('member'), 'available', 'shares the team chat');
  assert.equal(guest('owner'), 'unavailable', 'shares no chat with the guest');
  assert.equal(guest('admin'), 'unavailable');
  assert.equal(guest('taskA'), 'available', 'project A is linked to the team chat');
  assert.equal(guest('taskB'), 'unavailable', 'project B is not');
  assert.equal(guest('taskGuestNamed'), 'available', 'a task that names the guest');
  assert.equal(guest('docSharedGuest'), 'available');
  const agent = await states('agentRestricted');
  assert.equal(agent('taskA'), 'available');
  assert.equal(agent('taskB'), 'unavailable', 'outside its project');
  assert.equal(agent('wikiTeam'), 'available');
  assert.equal(agent('wikiOther'), 'unavailable', 'a member of that chat, but outside its chats');
  assert.equal(agent('wikiOrg'), 'available');
  for (const viewer of ['agentRestrictedOtherEmployeeId', 'agentInactive', 'agentNoEmployee', 'personAsEmployee', 'deactivated', 'outsider', 'unknownUser']) {
    const shown = await same(viewers[viewer]!, list, viewer);
    assert.ok(shown.every((item) => item.state === 'unavailable' && Object.keys(item).join() === 'ref,state'), `${viewer}: nothing`);
  }
  setFlag(false);
  const off = await states('member');
  for (const name of ['docWorkspace', 'docBlank']) assert.equal(off(name), 'unavailable', `${name} with mentions off`);
});

/** A text naming `list`, one token each, with plain words between. */
const textOf = (list: NativeMentionRef[]) => list.map((ref, n) => `w${n} ${nativeMentionToken(ref)}`).join(' ');
const bulkRefs = () => [
  ...bulk.people.map((id) => nativeMentionRef('person', id)), ...bulk.tasks.map((id) => nativeMentionRef('task', id)),
  ...bulk.wikis.map((id) => nativeMentionRef('wiki_page', id)), ...bulk.docs.map((id) => nativeMentionRef('document', id)),
];

test('previews of 200 references read the same as before, for every reader', { skip }, async () => {
  setFlag(true);
  const many = bulkRefs();
  assert.equal(many.length, 200);
  const texts = [textOf(many), textOf(mixedFixtureRefs()), textOf([...mixedFixtureRefs(), ...many]), 'no mentions', null];
  for (const name of ['owner', 'member', 'member2', 'guest', 'agentRestricted', 'deactivated', 'outsider']) {
    const reader = { orgId: fx.orgId, userId: viewers[name]!.userId };
    const old = await mentionPreviewTexts(reader, texts, baseResolver, { html: true, limit: 4000 });
    const fresh = await mentionPreviewTexts(reader, texts, undefined, { html: true, limit: 4000 });
    assert.deepStrictEqual(fresh, old, `${name}: preview texts`);
    const whole = await mentionPreviewTexts(reader, texts);
    assert.deepStrictEqual(whole, await mentionPreviewTexts(reader, texts, baseResolver), `${name}: whole texts`);
  }
  const member = await mentionPreviewTexts({ orgId: fx.orgId, userId: fx.people.member }, [textOf(many)]);
  assert.ok(!member[0]!.includes('[[deft:'), 'no stored token is shown');
  assert.ok(member[0]!.includes('@Speed person 110') && member[0]!.includes('@Speed bulk doc 24'), 'all 200 named');

  const items = ['owner', 'member', 'guest', 'agentRestricted', 'outsider'].flatMap((name, n) => [
    { id: `${name}-1`, org_id: fx.orgId, user_id: viewers[name]!.userId, body: textOf(many.slice(n * 10)), type: 'mention' },
    { id: `${name}-2`, org_id: fx.orgId, user_id: viewers[name]!.userId, body: textOf(mixedFixtureRefs()), kind: 'task_assigned' },
    { id: `${name}-3`, org_id: fx.orgId, user_id: viewers[name]!.userId, body: null },
  ]);
  assert.deepStrictEqual(await withMentionNames(items), await withMentionNames(items, baseResolver), 'withMentionNames');
});

// ---------------------------------------------------------------------------
// 2. Measured, old against new, in the same job
// ---------------------------------------------------------------------------
type Tally = { statements: number; rows: number; holdMs: number; peak: number; current: number };
const pool = (db as typeof db & { $client: pg.Pool }).$client;
let tally: Tally | null = null;
const acquiredAt = new Map<unknown, number>();
pool.on('acquire', (client) => {
  if (!tally) return;
  acquiredAt.set(client, performance.now());
  tally.current += 1;
  tally.peak = Math.max(tally.peak, tally.current);
});
pool.on('release', (_error: unknown, client: unknown) => {
  const at = acquiredAt.get(client);
  if (at === undefined) return;
  acquiredAt.delete(client);
  if (!tally) return;
  tally.holdMs += performance.now() - at;
  tally.current -= 1;
});
const originalQuery = pool.query.bind(pool) as (...args: unknown[]) => Promise<pg.QueryResult>;
(pool as unknown as { query: (...args: unknown[]) => Promise<pg.QueryResult> }).query = async (...args: unknown[]) => {
  const result = await originalQuery(...args);
  if (tally) {
    tally.statements += 1;
    tally.rows += Array.isArray(result?.rows) ? result.rows.length : 0;
  }
  return result;
};
async function measured(work: () => Promise<unknown>): Promise<Tally> {
  const mine: Tally = { statements: 0, rows: 0, holdMs: 0, peak: 0, current: 0 };
  acquiredAt.clear();
  tally = mine;
  try {
    await work();
  } finally {
    tally = null;
  }
  assert.equal(mine.current, 0, 'every checkout was released');
  return mine;
}
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

type Case = { name: string; size: number; base: () => Promise<unknown>; head: () => Promise<unknown> };
function cases(): Case[] {
  const ctx = viewers.member!;
  const reader = { orgId: fx.orgId, userId: fx.people.member };
  const byKind: Record<NativeMentionKind, NativeMentionRef[]> = {
    person: bulk.people.map((id) => nativeMentionRef('person', id)),
    task: bulk.tasks.map((id) => nativeMentionRef('task', id)),
    wiki_page: bulk.wikis.map((id) => nativeMentionRef('wiki_page', id)),
    document: bulk.docs.map((id) => nativeMentionRef('document', id)),
  };
  // Round robin across the kinds: 10 = 3/3/2/2, 25 = 7/6/6/6, 100 = 25 each.
  const mixed = (size: number) => {
    const out: NativeMentionRef[] = [];
    const order: NativeMentionKind[] = ['person', 'task', 'wiki_page', 'document'];
    for (let n = 0; out.length < size; n += 1) out.push(byKind[order[n % 4]!]![Math.floor(n / 4)]!);
    return out;
  };
  const direct = (name: string, list: NativeMentionRef[]): Case => ({
    name, size: list.length,
    base: () => resolveNativeMentionsBase(ctx, list),
    head: () => resolveNativeMentions(ctx, list),
  });
  const text = textOf(bulkRefs());
  return [
    direct('person x1', byKind.person.slice(0, 1)),
    direct('task x1', byKind.task.slice(0, 1)),
    direct('document x1', byKind.document.slice(0, 1)),
    direct('wiki_page x1', byKind.wiki_page.slice(0, 1)),
    direct('mixed x10', mixed(10)),
    direct('mixed x25', mixed(25)),
    direct('mixed x100', mixed(100)),
    {
      name: 'preview x200', size: 200,
      base: () => mentionPreviewTexts(reader, [text], baseResolver),
      head: () => mentionPreviewTexts(reader, [text]),
    },
  ];
}

test('fewer statements, rows, connection time and connections held at once, at every size', { skip }, async () => {
  setFlag(true);
  for (const c of cases()) {
    // Same answer from both before anything is counted.
    assert.deepStrictEqual(await c.head(), await c.base(), `${c.name}: same answer`);
    for (let n = 0; n < 2; n += 1) { await c.base(); await c.head(); }
    const base: Tally[] = [], head: Tally[] = [];
    for (let n = 0; n < 8; n += 1) {
      // Alternate which goes first, so neither always meets a warmer pool.
      if (n % 2 === 0) { base.push(await measured(c.base)); head.push(await measured(c.head)); }
      else { head.push(await measured(c.head)); base.push(await measured(c.base)); }
    }
    // The same commit against itself: how much the connection time moves with no change at all.
    const repeatA: Tally[] = [], repeatB: Tally[] = [];
    for (let n = 0; n < 8; n += 1) { repeatA.push(await measured(c.head)); repeatB.push(await measured(c.head)); }
    const summary = (list: Tally[]) => ({
      statements: median(list.map((t) => t.statements)),
      rows: median(list.map((t) => t.rows)),
      connectionSecondsMedian: Number((median(list.map((t) => t.holdMs)) / 1000).toFixed(6)),
      peakCheckouts: Math.max(...list.map((t) => t.peak)),
    });
    const a = median(repeatA.map((t) => t.holdMs)), b = median(repeatB.map((t) => t.holdMs));
    const sameCommitNoise = Number((Math.abs(a - b) / Math.max(a, b, 1e-9)).toFixed(4));
    const old = summary(base), fresh = summary(head);
    console.log(`# [speed-mentions] ${JSON.stringify({ case: c.name, refs: c.size, base: old, head: fresh, sameCommitNoise })}`);

    for (let n = 0; n < 8; n += 1) {
      assert.ok(head[n]!.statements < base[n]!.statements, `${c.name}: fewer statements (${head[n]!.statements} < ${base[n]!.statements})`);
      assert.ok(head[n]!.rows < base[n]!.rows, `${c.name}: fewer rows returned (${head[n]!.rows} < ${base[n]!.rows})`);
      assert.ok(head[n]!.peak <= base[n]!.peak, `${c.name}: never more connections at once (${head[n]!.peak} <= ${base[n]!.peak})`);
      if (c.size >= 10) assert.ok(head[n]!.peak < base[n]!.peak, `${c.name}: fewer connections at once (${head[n]!.peak} < ${base[n]!.peak})`);
    }
    assert.equal(fresh.peakCheckouts, 1, `${c.name}: one connection at a time`);
    // One mention takes well under a millisecond either way, so there the clock only shows that it did not get slow.
    const most = old.connectionSecondsMedian * (c.size >= 10 ? 1 : 1.5);
    assert.ok(fresh.connectionSecondsMedian < most,
      `${c.name}: less connection time (${fresh.connectionSecondsMedian} < ${most}, before ${old.connectionSecondsMedian})`);
  }
});
