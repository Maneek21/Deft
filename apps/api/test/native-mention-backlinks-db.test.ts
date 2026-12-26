/**
 * nativeMentionBacklinks, old against new on the same rows.
 *
 * The old list (kept below verbatim, with its own loader) read every source on its own: its row, the access rule and
 * the reader. The new one reads the reader once and the sources of a kind together.
 *
 * 1. Same list, in the same order, for the owner, an admin, members, a guest, agents (one held to a project and a
 *    chat, one inactive, one named with another employee), a deactivated person and people from outside; for sources of
 *    every kind that are open, private, restricted, deleted, in another workspace, or no longer hold the mention; and
 *    again after people lose access.
 * 2. Same sources, compared one by one for every reader, without the list's own filter in front.
 * 3. Fewer statements.
 * 4. A target named by more sources than one read takes: the same list, and no more than one group of texts at a time.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/native-mention-backlinks-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  NativeMentionLimitError, NativeMentionSourceSchema, extractNativeMentions, leadingNativeMentions, nativeMentionKey, nativeMentionRef,
  nativeMentionToken, type NativeMentionRef, type NativeMentionSource,
} from '@deft/shared';
import { nativeReferenceStates } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG, DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { nativeSourceAccessSql } from '../src/lib/native-mention-visibility.js';
import {
  NativeMentionError, documentMentionContent, loadNativeSources, nativeMentionBacklinks, reconcileNativeMentions, resolveNativeMentions,
  type NativeMentionContext,
} from '../src/lib/native-mentions.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const flagBefore = process.env.DEFT_NATIVE_MENTIONS_ENABLED;

// ---------------------------------------------------------------------------
// The list before this change
// ---------------------------------------------------------------------------
type SourceRow = Record<string, unknown> & {
  id: string; content: string; label: string; owner_user_id: string | null; space_id: string | null; project_id: string | null; href: string;
};
const canonicalDeftySql = sql`(ae.runtime_kind = ${DEFTY_SYSTEM_RUNTIME_KIND} AND ae.slug = ${DEFTY_SYSTEM_EMPLOYEE_SLUG} AND ae.is_byoa = false)`;
const rows = <T extends Record<string, unknown>>(result: unknown): T[] => ((result as { rows?: T[] }).rows ?? []) as T[];

async function baseActiveActor(ctx: NativeMentionContext, executor: Pick<typeof db, 'execute'> = db) {
  return rows<{ role: string; kind: string; employee_id: string | null; allowed_space_ids: string[] | null; project_ids: string[] | null; is_defty_system: boolean }>(
    await executor.execute(sql`SELECT om.role, u.kind, ae.id AS employee_id, ae.space_ids AS allowed_space_ids, ae.project_ids, ${canonicalDeftySql} AS is_defty_system
      FROM org_members om JOIN users u ON u.id = om.user_id
      LEFT JOIN agent_employees ae ON ae.user_id = u.id AND ae.org_id = om.org_id
        AND ae.is_active = true AND (ae.is_deleted = false OR ${canonicalDeftySql})
      WHERE om.org_id = ${ctx.orgId} AND om.user_id = ${ctx.userId} AND om.is_active = true
      LIMIT 1`),
  )[0] ?? null;
}

/** employeeBoundary's rule for an actor already read (activeActor), with no database access. */
function baseActorAllows(ctx: NativeMentionContext, actor: Awaited<ReturnType<typeof baseActiveActor>>, source: { project_id: string | null; space_id: string | null }): boolean {
  if (!actor) return false;
  if (ctx.employeeId && actor.employee_id !== ctx.employeeId) return false;
  if (actor.kind !== 'agent') return !ctx.employeeId;
  if (!actor.employee_id) return false;
  if (source.project_id && !actor.is_defty_system && actor.project_ids?.length
    && !actor.project_ids.includes(source.project_id)) return false;
  return !source.space_id || !actor.allowed_space_ids?.length || actor.allowed_space_ids.includes(source.space_id);
}

async function baseLoadNativeSource(
  ctx: NativeMentionContext, source: NativeMentionSource,
): Promise<SourceRow | null> {
  const src = NativeMentionSourceSchema.parse(source);
  let query;
  switch (src.kind) {
    case 'message':
      query = sql`SELECT m.id, m.content, 'Chat message' AS label, m.user_id AS owner_user_id,
        m.space_id, NULL::text AS project_id,
        '/chat?space=' || m.space_id || '&message=' || m.id
          || CASE WHEN m.parent_id IS NULL THEN '' ELSE '&thread=' || m.parent_id END AS href
        FROM messages m WHERE m.org_id = ${ctx.orgId} AND m.id = ${src.id} AND m.is_deleted = false`; break;
    case 'task':
      query = sql`SELECT t.id, coalesce(t.description, '') AS content, t.title AS label,
        t.created_by AS owner_user_id, NULL::text AS space_id, t.project_id,
        '/tasks?task=' || t.id || '&field=description' AS href
        FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE t.org_id = ${ctx.orgId} AND t.id = ${src.id} AND t.is_deleted = false AND p.is_deleted = false`; break;
    case 'task_comment':
      query = sql`SELECT tc.id, tc.content, t.title || ' · Comment' AS label,
        tc.user_id AS owner_user_id, NULL::text AS space_id, t.project_id,
        '/tasks?task=' || t.id || '&comment=' || tc.id AS href
        FROM task_comments tc JOIN tasks t ON t.id = tc.task_id AND t.org_id = tc.org_id
        JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
        WHERE tc.org_id = ${ctx.orgId} AND tc.id = ${src.id} AND tc.is_deleted = false
          AND t.is_deleted = false AND p.is_deleted = false`; break;
    case 'wiki_page':
      query = sql`SELECT w.id, w.content, w.title AS label, w.user_id AS owner_user_id,
        w.space_id, NULL::text AS project_id, '/knowledge?slug=' || w.slug AS href
        FROM wiki_pages w WHERE w.org_id = ${ctx.orgId} AND w.id = ${src.id} AND w.is_deleted = false`; break;
    case 'document':
      // The content is the document's mention nodes as tokens (documentMentionContent), never its text.
      query = sql`SELECT d.id, d.content_json, coalesce(nullif(btrim(d.title), ''), 'Untitled') AS label,
        d.created_by AS owner_user_id, NULL::text AS space_id, NULL::text AS project_id, '/d/' || d.id AS href
        FROM documents d WHERE d.org_id = ${ctx.orgId} AND d.id = ${src.id} AND d.is_deleted = false`; break;
    case 'document_comment':
      // Never a recorded source: comment mentions are told by lib/document-comments.ts (drives S1).
      return null;
    default: {
      const unhandled: never = src.kind;
      return unhandled;
    }
  }
  let row = rows<SourceRow>(await db.execute(query))[0] ?? null;
  if (row && src.kind === 'document') {
    const { content_json: json, ...rest } = row;
    row = { ...rest, content: documentMentionContent(json) };
  }
  if (!row) return null;
  const visible = rows(await db.execute(sql`SELECT 1 WHERE
    ${nativeSourceAccessSql(ctx.userId, sql`${src.kind}`, sql`${src.id}`, sql`${ctx.orgId}`)}`));
  return visible.length && baseActorAllows(ctx, await baseActiveActor(ctx), row) ? row : null;
}

const manyEditors = (kind: NativeMentionSource['kind']) => kind === 'task' || kind === 'wiki_page' || kind === 'document';
const sourceReferences = (kind: NativeMentionSource['kind'], content: string): NativeMentionRef[] =>
  manyEditors(kind) ? leadingNativeMentions(content) : extractNativeMentions(content);

async function baseBacklinks(ctx: NativeMentionContext, target: NativeMentionRef) {
  const [resolved] = await resolveNativeMentions(ctx, [target]);
  if (resolved?.state !== 'available') throw new NativeMentionError('NOT_FOUND', 'Reference not found', 404);
  const states = await db.select().from(nativeReferenceStates).where(and(
    eq(nativeReferenceStates.org_id, ctx.orgId), eq(nativeReferenceStates.is_deleted, false),
    nativeSourceAccessSql(ctx.userId, sql`${nativeReferenceStates.source_kind}`, sql`${nativeReferenceStates.source_id}`, sql`${nativeReferenceStates.org_id}`),
    sql`${nativeReferenceStates.current_refs} @> ${JSON.stringify([{ resource_type: target.resource_type, resource_id: target.resource_id }])}::jsonb`,
  )).orderBy(desc(nativeReferenceStates.updated_at)).limit(200);
  const backlinks: Array<{ source: NativeMentionSource; label: string; href: string }> = [];
  for (const state of states) {
    const source = NativeMentionSourceSchema.parse({ kind: state.source_kind, id: state.source_id });
    const current = await baseLoadNativeSource(ctx, source);
    let references: NativeMentionRef[] = [];
    try { if (current) references = sourceReferences(source.kind, current.content); } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
    if (current && references.some(ref => nativeMentionKey(ref) === nativeMentionKey(target))) {
      backlinks.push({ source, label: current.label || 'Untitled', href: current.href });
    }
  }
  return { backlinks, count: backlinks.length, limited: backlinks.length === 200 };
}

// ---------------------------------------------------------------------------
// Fixtures: every source names the same person, task, page and document
// ---------------------------------------------------------------------------
let fx: DrivesFixture;
const run = randomUUID().slice(0, 8);
const sources: Record<string, NativeMentionSource> = {};
const viewers: Record<string, NativeMentionContext> = {};
const targets: Record<string, NativeMentionRef> = {};
const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);

before(async () => {
  if (skip) return;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  fx = await setupDrivesFixture('mention-backlinks');
  const { orgId: org, otherOrgId: other, people, spaces } = fx;
  const projects = { a: randomUUID(), b: randomUUID(), deleted: randomUUID(), other: randomUUID() };
  for (const [id, orgId, prefix, deleted] of [[projects.a, org, 'MBA', false], [projects.b, org, 'MBB', false],
    [projects.deleted, org, 'MBD', false], [projects.other, other, 'MBO', false]] as const) {
    await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter, is_deleted) VALUES ($1, $2, $3, $4, $5, 500, $6)`,
      [id, orgId, `Mentions ${prefix} ${run}`, prefix, orgId === org ? people.owner : people.outsider, deleted]);
  }
  // Project A belongs to the team chat, so the guest sees its tasks; project B does not.
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), projects.a, spaces.team]);

  const held = randomUUID(), inactive = randomUUID();
  const heldUser = await fx.addPerson({ kind: 'agent', agentEmployeeId: held });
  const inactiveUser = await fx.addPerson({ kind: 'agent', agentEmployeeId: inactive });
  await q(`UPDATE agent_employees SET project_ids = ARRAY[$2]::text[], space_ids = ARRAY[$3]::text[] WHERE id = $1`, [held, projects.a, spaces.team]);
  await q(`UPDATE agent_employees SET is_active = false WHERE id = $1`, [inactive]);
  for (const space of [spaces.team, spaces.other]) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), space, heldUser]);
  const deactivated = await fx.addPerson({ active: false });
  const { rows: [agentUserEmployee] } = await q('SELECT id FROM agent_employees WHERE org_id = $1 AND user_id = $2', [org, people.agentUser]);

  const targetTask = randomUUID(), targetPage = randomUUID();
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by) VALUES ($1, $2, $3, 1, 'Target', 'todo', 'p2', $4)`,
    [targetTask, org, projects.a, people.owner]);
  await q(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content) VALUES ($1, $2, 'org', $3, 'fact', 'Target', $4, 'x')`,
    [targetPage, org, people.owner, `mb-target-${run}`]);
  targets.person = nativeMentionRef('person', people.member);
  targets.task = nativeMentionRef('task', targetTask);
  targets.page = nativeMentionRef('wiki_page', targetPage);
  targets.document = nativeMentionRef('document', await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Target' }));
  const all = Object.values(targets);
  const text = all.map((ref) => nativeMentionToken(ref)).join(' ');
  const nodes = (list: NativeMentionRef[]) => ({ type: 'doc', content: [{ type: 'paragraph',
    content: list.map((ref) => ({ type: 'nativeMention', attrs: { kind: ref.resource_type, id: ref.resource_id } })) }] });
  const add = (name: string, kind: NativeMentionSource['kind'], id: string) => { sources[name] = { kind, id }; };

  // Chat: a public and a private channel, a direct chat, an archived public one, a thread reply.
  const dm = randomUUID(), archived = randomUUID();
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES ($1, $3, 'dm', 'dm', $4, false), ($2, $3, 'old', 'public', $4, true)`,
    [dm, archived, org, people.owner]);
  for (const user of [people.member, people.admin]) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), dm, user]);
  const otherRoom = randomUUID();
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'elsewhere', 'public', $3)`, [otherRoom, other, people.outsider]);
  const message = async (name: string, space: string, extra: { parent?: string; content?: string; orgId?: string; by?: string } = {}) => {
    const id = randomUUID();
    await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, extra.orgId ?? org, space, extra.by ?? people.owner, extra.content ?? text, extra.parent ?? null]);
    add(name, 'message', id);
    return id;
  };
  const parent = await message('messageTeam', spaces.team);
  await message('messageReply', spaces.team, { parent });
  await message('messagePrivate', spaces.other);
  await message('messageDm', dm);
  await message('messageArchived', archived);
  await message('messageDeleted', spaces.team);
  await message('messageEdited', spaces.team);
  await message('messageTooMany', spaces.team);
  await message('messageOtherOrg', otherRoom, { orgId: other, by: people.outsider });

  // Tasks and comments on them.
  let number = 1;
  const task = async (name: string, project: string, extra: { metadata?: unknown; assignee?: string; orgId?: string; by?: string } = {}) => {
    const id = randomUUID(), comment = randomUUID();
    await q(`INSERT INTO tasks (id, org_id, project_id, number, title, description, status, priority, created_by, assignee_id, metadata)
      VALUES ($1, $2, $3, $4, $5, $6, 'todo', 'p2', $7, $8, $9::jsonb)`,
    [id, extra.orgId ?? org, project, ++number, `Task ${name}`, text, extra.by ?? people.owner, extra.assignee ?? null, JSON.stringify(extra.metadata ?? {})]);
    await q(`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES ($1, $2, $3, $4, $5)`,
      [comment, extra.orgId ?? org, id, extra.by ?? people.owner, text]);
    add(name, 'task', id);
    add(`${name}Comment`, 'task_comment', comment);
  };
  await task('taskA', projects.a);
  await task('taskB', projects.b);
  await task('taskGuestNamed', projects.b, { assignee: people.guest });
  await task('taskRestricted', projects.a, { metadata: { visibility: 'restricted', visible_user_ids: [people.member2] } });
  await task('taskDeleted', projects.a);
  await task('taskInDeletedProject', projects.deleted);
  await task('taskOtherOrg', projects.other, { orgId: other, by: people.outsider });
  await task('taskCommentDeleted', projects.a);

  // Pages: everyone's, a chat's, a private chat's, one person's own, an email capture in a chat.
  const page = async (name: string, scope: string, extra: { space?: string; user?: string; orgId?: string; via?: string } = {}) => {
    const id = randomUUID();
    await q(`INSERT INTO wiki_pages (id, org_id, scope, space_id, user_id, type, title, slug, content, created_via)
      VALUES ($1, $2, $3, $4, $5, 'fact', $6, $7, $8, coalesce($9, 'manual'))`,
    [id, extra.orgId ?? org, scope, extra.space ?? null, extra.user ?? people.owner, `Page ${name}`, `mb-${name}-${run}`.toLowerCase(), text, extra.via ?? null]);
    add(name, 'wiki_page', id);
  };
  await page('pageOrg', 'org');
  await page('pageTeam', 'space', { space: spaces.team });
  await page('pagePrivate', 'space', { space: spaces.other });
  await page('pageMine', 'user', { user: people.member });
  await page('pageCapturedTeam', 'space', { space: spaces.team, via: 'email_knowledge_auto' });
  await page('pageCapturedOrg', 'org', { via: 'app_integration_capture' });
  await page('pageDeleted', 'org');
  await page('pageOtherOrg', 'org', { orgId: other, user: people.outsider });

  // Documents: the open drive, a private one, shared with the guest or with the team chat, a personal one.
  const json = nodes(all) as never;
  const privateDrive = await fx.insertDrive({ kind: 'private' });
  const personalDrive = await fx.insertDrive({ kind: 'personal', ownerUserId: people.member });
  add('documentOpen', 'document', await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Open', json }));
  add('documentBlankTitle', 'document', await fx.insertDocument({ driveId: fx.workspaceDriveId, title: '  ', json }));
  add('documentPrivate', 'document', await fx.insertDocument({ driveId: privateDrive, title: 'Private', json }));
  add('documentPersonal', 'document', await fx.insertDocument({ driveId: personalDrive, title: 'Personal', json }));
  add('documentGuest', 'document', await fx.insertDocument({ driveId: privateDrive, title: 'For the guest', json }));
  add('documentTeam', 'document', await fx.insertDocument({ driveId: privateDrive, title: 'For the team', json }));
  add('documentDeleted', 'document', await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Deleted', json }));
  const otherDrive = randomUUID();
  await q(`INSERT INTO drives (id, org_id, name, kind, default_role, created_by) VALUES ($1, $2, 'Elsewhere', 'open', 'edit', $3)`,
    [otherDrive, other, people.outsider]);
  add('documentOtherOrg', 'document', await fx.insertDocument({ driveId: otherDrive, title: 'Elsewhere', json }));
  await fx.share(sources.documentGuest!.id, { user: people.guest }, 'view');
  await fx.share(sources.documentTeam!.id, { space: spaces.team }, 'view');

  for (const [name, source] of Object.entries(sources)) await reconcileNativeMentions(name.includes('OtherOrg') ? other : org, source);
  // A document comment is never recorded; one that were must stay out of the list.
  add('documentComment', 'document_comment', randomUUID());
  await db.insert(nativeReferenceStates).values({ org_id: org, source_kind: 'document_comment', source_id: sources.documentComment!.id, content_hash: 'x', current_refs: all });
  // Nor may a row of this workspace that names a document of another one bring it in.
  await db.insert(nativeReferenceStates).values({ org_id: org, source_kind: 'document', source_id: sources.documentOtherOrg!.id, content_hash: 'x', current_refs: all });
  // Changed since their mentions were recorded.
  await q('UPDATE messages SET is_deleted = true WHERE id = $1', [sources.messageDeleted!.id]);
  await q(`UPDATE messages SET content = 'no mention now' WHERE id = $1`, [sources.messageEdited!.id]);
  await q('UPDATE messages SET content = $2 WHERE id = $1', [sources.messageTooMany!.id,
    `${text} ${Array.from({ length: 101 }, () => nativeMentionToken(nativeMentionRef('task', randomUUID()))).join(' ')}`]);
  await q('UPDATE tasks SET is_deleted = true WHERE id = $1', [sources.taskDeleted!.id]);
  await q('UPDATE task_comments SET is_deleted = true WHERE id = $1', [sources.taskCommentDeletedComment!.id]);
  await q('UPDATE projects SET is_deleted = true WHERE id = $1', [projects.deleted]);
  await q('UPDATE wiki_pages SET is_deleted = true WHERE id = $1', [sources.pageDeleted!.id]);
  await q('UPDATE documents SET is_deleted = true, deleted_at = now() WHERE id = $1', [sources.documentDeleted!.id]);
  // One order for both lists: the newest first, no two at the same moment.
  await q(`UPDATE native_reference_states s SET updated_at = now() - (o.n || ' minutes')::interval
    FROM (SELECT id, row_number() OVER (ORDER BY md5(id)) AS n FROM native_reference_states WHERE org_id = $1) o WHERE o.id = s.id`, [org]);

  const as = (userId: string, employeeId?: string): NativeMentionContext => ({ orgId: org, userId, ...(employeeId ? { employeeId } : {}) });
  Object.assign(viewers, {
    owner: as(people.owner), admin: as(people.admin), member: as(people.member), member2: as(people.member2), guest: as(people.guest),
    agent: as(people.agentUser, agentUserEmployee.id), agentWithoutEmployeeId: as(people.agentUser), agentHeld: as(heldUser, held),
    agentOtherEmployeeId: as(heldUser, randomUUID()), agentInactive: as(inactiveUser, inactive), personAsEmployee: as(people.member, held),
    deactivated: as(deactivated), outsider: as(people.outsider), unknown: as(randomUUID()),
  });
});

after(async () => {
  if (flagBefore === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flagBefore;
  if (skip) return;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    for (const table of ['native_reference_states', 'messages', 'wiki_pages', 'task_comments', 'tasks']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))', [orgs]);
    await q('DELETE FROM projects WHERE org_id = ANY($1::text[])', [orgs]);
    await fx.teardown();
  }
  await closeDb();
});

const listOrRefusal = async (list: typeof nativeMentionBacklinks, ctx: NativeMentionContext, target: NativeMentionRef) => {
  try { return await list(ctx, target); }
  catch (error) { if (error instanceof NativeMentionError) return `${error.status} ${error.code}`; throw error; }
};
const nameOf = (source: NativeMentionSource) => Object.entries(sources).find(([, one]) => one.id === source.id)![0];

/** Both comparisons for every reader; answers what each sees, by name. */
async function compare(when: string) {
  const seen: Record<string, string[]> = {};
  const list = Object.values(sources);
  for (const [viewer, ctx] of Object.entries(viewers)) {
    for (const [target, ref] of Object.entries(targets)) {
      const old = await listOrRefusal(baseBacklinks, ctx, ref);
      const fresh = await listOrRefusal(nativeMentionBacklinks, ctx, ref);
      assert.deepStrictEqual(fresh, old, `${when}, ${viewer}: where the ${target} is mentioned`);
      if (target === 'task') seen[viewer] = typeof fresh === 'string' ? [fresh] : fresh.backlinks.map((row) => nameOf(row.source)).sort();
    }
    const together = new Map<string, unknown>();
    await loadNativeSources(ctx, [...list, ...list], (source, row) => {
      const key = `${source.kind}:${source.id}`;
      assert.ok(!together.has(key), `${key} handed over once`);
      together.set(key, row);
    });
    for (const [name, source] of Object.entries(sources)) {
      assert.deepStrictEqual(together.get(`${source.kind}:${source.id}`) ?? null, await baseLoadNativeSource(ctx, source), `${when}, ${viewer}: ${name}`);
    }
  }
  return seen;
}

test('the same list and the same sources as one by one, for every reader and kind, and after access is lost', { skip }, async () => {
  const seen = await compare('at first');
  const kinds = (names: string[]) => [...new Set(names.map((name) => sources[name]!.kind))].sort();
  // The fixture reaches every kind and rule.
  assert.deepEqual(kinds(seen.member!), ['document', 'message', 'task', 'task_comment', 'wiki_page']);
  assert.deepEqual(kinds(seen.guest!), ['document', 'message', 'task', 'task_comment', 'wiki_page']);
  for (const name of ['messageTeam', 'messageReply', 'messageDm', 'taskA', 'taskB', 'pageMine', 'documentOpen', 'documentPersonal', 'documentTeam', 'pageCapturedTeam']) assert.ok(seen.member!.includes(name), `member: ${name}`);
  for (const name of ['messagePrivate', 'messageDeleted', 'messageEdited', 'messageTooMany', 'messageOtherOrg', 'taskRestricted', 'taskRestrictedComment', 'taskDeleted',
    'taskInDeletedProject', 'taskCommentDeletedComment', 'taskOtherOrg', 'pagePrivate', 'pageCapturedOrg', 'pageDeleted', 'documentPrivate', 'documentGuest', 'documentDeleted', 'documentOtherOrg', 'documentComment']) {
    assert.ok(!seen.member!.includes(name), `not the member: ${name}`);
  }
  for (const name of ['messagePrivate', 'taskRestricted', 'pagePrivate']) assert.ok(seen.member2!.includes(name), `member2: ${name}`);
  for (const name of ['taskGuestNamed', 'documentGuest', 'documentTeam', 'pageTeam']) assert.ok(seen.guest!.includes(name), `guest: ${name}`);
  for (const name of ['taskB', 'taskBComment', 'documentPersonal', 'messageDm']) assert.ok(!seen.guest!.includes(name), `not the guest: ${name}`);
  assert.ok(seen.agentHeld!.includes('messageTeam') && !seen.agentHeld!.includes('messagePrivate') && !seen.agentHeld!.includes('taskB'));
  for (const viewer of ['agentOtherEmployeeId', 'agentInactive', 'personAsEmployee', 'deactivated', 'outsider', 'unknown']) assert.deepEqual(seen[viewer], ['404 NOT_FOUND'], viewer);

  // Access lost: out of a chat, a share withdrawn, a task restricted, a person deactivated.
  await fx.removeSpaceMember(fx.spaces.other, fx.people.member2);
  await fx.removeSpaceMember(fx.spaces.team, fx.people.agentUser);
  await q('DELETE FROM document_shares WHERE document_id = $1', [sources.documentGuest!.id]);
  await q(`UPDATE tasks SET metadata = '{"visibility":"restricted"}'::jsonb WHERE id = $1`, [sources.taskA!.id]);
  await q('UPDATE org_members SET is_active = false WHERE user_id = $1 AND org_id = $2', [fx.people.admin, fx.orgId]);
  const later = await compare('after losing access');
  for (const name of ['messagePrivate', 'pagePrivate', 'taskA', 'taskAComment']) assert.ok(seen.member2!.includes(name) && !later.member2!.includes(name), `member2 lost ${name}`);
  assert.ok(!later.guest!.includes('documentGuest') && !later.guest!.includes('taskA') && later.guest!.includes('documentTeam'));
  assert.ok(seen.agent!.includes('documentTeam') && !later.agent!.includes('documentTeam'));
  assert.ok(seen.admin!.length > 0);
  assert.deepEqual(later.admin, ['404 NOT_FOUND']);
});

/** Runs `work`; answers the rows each statement brought, in order. `log` can also hold what `work` notes. */
async function recorded(work: (log: Array<number | string>) => Promise<unknown>) {
  const pool = (db as typeof db & { $client: pg.Pool }).$client;
  const query = pool.query;
  const log: Array<number | string> = [];
  pool.query = async function counted(this: pg.Pool, ...args: unknown[]) {
    const result = await (query as (...a: unknown[]) => Promise<{ rows: unknown[] }>).apply(this, args);
    log.push(result.rows.length);
    return result;
  } as typeof pool.query;
  try { await work(log); } finally { pool.query = query; }
  return log;
}

test('the list takes far fewer statements', { skip }, async () => {
  let listed = 0;
  const old = (await recorded(async () => { listed = (await baseBacklinks(viewers.owner!, targets.task!)).count; })).length;
  const statements = (await recorded(() => nativeMentionBacklinks(viewers.owner!, targets.task!))).length;
  console.log(`# [mention-backlinks] ${listed} listed: ${old} statements one by one, ${statements} together`);
  assert.ok(old > 3 * listed && statements <= 12, `${old} and ${statements}`);
});

test('a target named by many: the same list, and one group of texts at a time', { skip }, async () => {
  const { orgId: org, people, spaces } = fx;
  const target = nativeMentionRef('task', randomUUID());
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by)
    SELECT $1, org_id, project_id, 400, 'Named by many', 'todo', 'p2', created_by FROM tasks WHERE id = $2`, [target.resource_id, sources.taskB!.id]);
  const token = nativeMentionToken(target);
  const json = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'nativeMention', attrs: { kind: 'task', id: target.resource_id } }] }] } as never;
  const many: NativeMentionSource[] = [];
  for (let n = 0; n < 30; n += 1) {
    const id = randomUUID();
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [id, org, spaces.team, people.owner, `${n} ${token}`]);
    many.push({ kind: 'message', id });
  }
  for (let n = 0; n < 12; n += 1) {
    const id = randomUUID();
    await q(`INSERT INTO wiki_pages (id, org_id, scope, user_id, type, title, slug, content) VALUES ($1, $2, 'org', $3, 'fact', $4, $5, $6)`,
      [id, org, people.owner, `Many ${n}`, `mb-many-${n}-${run}`, token]);
    many.push({ kind: 'wiki_page', id });
    if (n < 7) many.push({ kind: 'document', id: await fx.insertDocument({ driveId: fx.workspaceDriveId, title: `Many ${n}`, json }) });
  }
  for (const source of many) await reconcileNativeMentions(org, source);
  // The kinds mixed in one order, no two at the same moment.
  await q(`UPDATE native_reference_states s SET updated_at = now() - (o.n || ' minutes')::interval
    FROM (SELECT id, row_number() OVER (ORDER BY md5(source_id)) AS n FROM native_reference_states WHERE org_id = $1 AND source_id = ANY($2::text[])) o
    WHERE o.id = s.id`, [org, many.map((source) => source.id)]);

  for (const viewer of ['owner', 'member'] as const) {
    const old = await baseBacklinks(viewers[viewer]!, target);
    assert.equal(old.count, 49);
    assert.deepStrictEqual(await nativeMentionBacklinks(viewers[viewer]!, target), old, viewer);
  }

  const log = await recorded((notes) => loadNativeSources(viewers.owner!, many, (source) => { notes.push(source.kind); }));
  // Each group's sources come before the next group is read: the reader first, then rows and as many hand-overs.
  const groups: Record<string, number[]> = {};
  let at = 1;
  while (at < log.length) {
    const size = log[at] as number;
    const handed = log.slice(at + 1, at + 1 + size);
    assert.equal(typeof size, 'number');
    assert.deepEqual([handed.length, new Set(handed).size, typeof handed[0]], [size, 1, 'string'], `handed over as read: ${log.join(' ')}`);
    (groups[handed[0] as string] ??= []).push(size);
    at += 1 + size;
  }
  assert.deepEqual(groups, { message: [25, 5], wiki_page: [5, 5, 2], document: [5, 2] });
});
