/** Blind Release 164 P2 adversarial tests. No existing p2-* tests consulted.
 * Disposable DB only; CI executes these tests (no local server required).
 */
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import {
  orgs, users, orgMembers, spaces, spaceMembers, messages, wikiPages,
  wikiCitations, wikiLinks, wikiOpsLog, projects, tasks, crossReferences, agentEmployees,
} from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { wikiRoutes } from '../src/routes/wiki.js';
import { knowledgeRoutes, knowledgeAggRoutes } from '../src/routes/knowledge.js';
import { decisionRoutes } from '../src/routes/decisions.js';
import { crossReferenceRoutes } from '../src/routes/cross-references.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { humanMemoryRecall, humanPlatformContext, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { platformContext } from '../src/lib/mcp-tools/context.js';
import { memoryRecall } from '../src/lib/mcp-tools/memory.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

after(closeDb);
const canRun = Boolean(processTestDatabaseUrl());
type Role = HumanToolContext['role'];
function unpack(result: ToolResult): any {
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text);
}
function absent(payload: unknown, secrets: string[], label: string) {
  const wire = JSON.stringify(payload);
  for (const secret of secrets) assert.ok(!wire.includes(secret), `${label} leaked ${secret}`);
}

test('blind D-003 provenance and 027 reference boundary attacks', { skip: !canRun, timeout: 300_000 }, async (t) => {
  const org = uuid(), foreignOrg = uuid();
  const owner = uuid(), admin = uuid(), member = uuid(), guest = uuid(), insider = uuid(), friend = uuid(), shadow = uuid();
  const employee = uuid(), slug = `blind-${employee}`;
  const privateRoom = uuid(), publicRoom = uuid(), archivedRoom = uuid(), foreignRoom = uuid(), sharedRoom = uuid();
  const privateMessage = uuid(), publicMessage = uuid(), archivedMessage = uuid(), foreignMessage = uuid();
  const privateName = `Private-room-${uuid()}`, archivedName = `Archived-room-${uuid()}`, foreignName = `Foreign-room-${uuid()}`;
  const hiddenName = `Hidden-person-${uuid()}`, hiddenAvatar = `https://example.test/${uuid()}.png`;
  const term = `blindneedle${uuid().replaceAll('-', '')}`;
  const people = [owner, admin, member, guest, insider, friend, shadow];
  const orgIds = [org, foreignOrg], roomIds = [privateRoom, publicRoom, archivedRoom, foreignRoom, sharedRoom];
  const pageIds: string[] = [];
  const appFor = (id: string, role: Role) => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user' as never, { id, org_id: org, role } as never); await next(); });
    app.route('/api/wiki', wikiRoutes);
    app.route('/api/knowledge', knowledgeAggRoutes);
    app.route('/api/spaces', knowledgeRoutes);
    app.route('/api/decisions', decisionRoutes);
    app.route('/api', crossReferenceRoutes);
    return app;
  };
  const request = async (id: string, role: Role, path: string, status = 200, body?: unknown) => {
    const response = await appFor(id, role).request(path, body === undefined ? undefined : {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = await response.json() as any;
    assert.equal(response.status, status, `${role} ${path}: ${JSON.stringify(json)}`);
    return json;
  };
  const page = async (label: string, values: Partial<typeof wikiPages.$inferInsert> = {}, pageOrg = org) => {
    const id = uuid(); pageIds.push(id);
    await db.insert(wikiPages).values({ id, org_id: pageOrg, type: 'decision', scope: 'org',
      title: `${term} ${label}`, slug: `blind-${id}`, content: `${term} intentionally shareable body`, ...values });
    return id;
  };
  const cite = async (id: string, message: string, room: string, time: string) => {
    await db.insert(wikiCitations).values({ id: uuid(), org_id: org, page_id: id,
      source_type: 'message', source_id: message, source_space_id: room, source_user_id: insider,
      excerpt: 'source excerpt', created_at: new Date(time) });
  };
  const human = (id: string, role: Role): HumanToolContext => ({ org_id: org, user_id: id, role,
    scopes: ['read:wiki', 'read:workspace', 'read:tasks', 'read:messages', 'read:members', 'read:projects', 'read:spaces'] });
  const employeeCtx: ToolContext = { org_id: org, employee_id: employee, employee_slug: slug, trust_level: 'conservative' };
  const hiddenProvenance = [privateRoom, privateMessage, privateName, archivedRoom, archivedMessage, archivedName,
    foreignRoom, foreignMessage, foreignName];
  try {
    await db.insert(orgs).values(orgIds.map(id => ({ id, name: 'Blind P2 fixture', slug: `blind-${id}` })));
    await db.insert(users).values(people.map(id => ({ id, email: `blind-${id}@example.test`,
      name: id === insider ? hiddenName : `Person-${id}`, avatar_url: id === insider ? hiddenAvatar : null,
      is_agent: id === shadow })));
    await db.insert(orgMembers).values(people.map(id => ({ id: uuid(), org_id: org, user_id: id,
      role: id === owner ? 'owner' as const : id === admin ? 'admin' as const : id === guest ? 'guest' as const : 'member' as const,
      is_active: true })));
    await db.insert(spaces).values([
      { id: privateRoom, org_id: org, name: privateName, type: 'private' },
      { id: publicRoom, org_id: org, name: 'Readable public room', type: 'public' },
      { id: archivedRoom, org_id: org, name: archivedName, type: 'public', is_archived: true },
      { id: foreignRoom, org_id: foreignOrg, name: foreignName, type: 'public' },
      { id: sharedRoom, org_id: org, name: 'Guest shared room', type: 'private' },
    ]);
    await db.insert(spaceMembers).values([
      ...[privateRoom, archivedRoom, publicRoom].map(space_id => ({ id: uuid(), space_id, user_id: insider })),
      ...[guest, friend, owner].map(user_id => ({ id: uuid(), space_id: sharedRoom, user_id })),
    ]);
    await db.insert(messages).values([
      { id: privateMessage, org_id: org, space_id: privateRoom, user_id: insider, content: 'Private source' },
      { id: publicMessage, org_id: org, space_id: publicRoom, user_id: friend, content: 'Public source' },
      { id: archivedMessage, org_id: org, space_id: archivedRoom, user_id: insider, content: 'Archived source' },
      { id: foreignMessage, org_id: foreignOrg, space_id: foreignRoom, user_id: insider, content: 'Foreign source' },
    ]);
    await db.insert(agentEmployees).values({ id: employee, org_id: org, user_id: shadow, name: 'Blind employee', slug,
      role: 'custom', system_prompt: 'Test fixture', created_by: owner, is_active: true });
    const privateOrigin = await page('private origin', { space_id: privateRoom, origin_space_id: privateRoom,
      origin_message_id: privateMessage, user_id: insider, origin_user_id: insider });
    const archivedOrigin = await page('archived origin', { space_id: archivedRoom, origin_space_id: archivedRoom, origin_message_id: archivedMessage });
    const publicOrigin = await page('public origin', { space_id: publicRoom, origin_space_id: publicRoom, origin_message_id: publicMessage });
    const forged = await page('forged public origin', { space_id: publicRoom, origin_space_id: publicRoom, origin_message_id: privateMessage });
    const foreign = await page('foreign origin', { space_id: foreignRoom, origin_space_id: foreignRoom, origin_message_id: foreignMessage });
    const foreignForged = await page('foreign message disguised public', { space_id: publicRoom, origin_space_id: publicRoom, origin_message_id: foreignMessage });
    const mixed = await page('mixed citations', { space_id: sharedRoom });
    await cite(mixed, publicMessage, publicRoom, '2026-01-01');
    await cite(mixed, privateMessage, privateRoom, '2026-01-02');
    await cite(forged, privateMessage, publicRoom, '2026-01-03');
    await cite(foreignForged, foreignMessage, publicRoom, '2026-01-04');
    const privateDecision = await page('private decision', { scope: 'space', space_id: privateRoom });
    const personalDecision = await page('personal decision', { scope: 'user', user_id: insider });
    const deletedDecision = await page('deleted decision', { is_deleted: true });
    const foreignDecision = await page('foreign decision', {}, foreignOrg);
    const nonDecision = await page('not a decision', { type: 'fact' });
    const friendPage = await page('shared author', { origin_space_id: sharedRoom, user_id: friend, origin_user_id: friend });
    const sharedRoomHiddenAuthor = await page('shared room hidden author', { origin_space_id: sharedRoom, user_id: insider, origin_user_id: insider });
    // MCP wiki_search excludes decision rows. Mirror every adversarial origin
    // as a fact so its redaction assertions exercise provenance, not an empty lane.
    for (const source of [privateOrigin, archivedOrigin, publicOrigin, forged, foreign, foreignForged]) {
      const [row] = await db.select().from(wikiPages).where(eq(wikiPages.id, source));
      await page(`fact mirror ${source}`, { type: 'fact', space_id: row!.space_id,
        origin_space_id: row!.origin_space_id, origin_message_id: row!.origin_message_id,
        user_id: row!.user_id, origin_user_id: row!.origin_user_id });
    }
    await db.insert(wikiLinks).values([privateDecision, deletedDecision].map(target_page_id => ({
      id: uuid(), org_id: org, source_page_id: privateOrigin, target_page_id, context: 'Hidden link context',
    })));
    await db.insert(wikiOpsLog).values([
      { id: uuid(), org_id: org, operation: 'update', page_id: privateOrigin, performed_by: insider,
        details: { space_id: publicRoom, origin_space_id: privateRoom, origin_space_name: privateName, source_message_id: privateMessage } },
      { id: uuid(), org_id: org, operation: 'update', page_id: friendPage, performed_by: 'system', details: {} },
      ...[privateDecision, deletedDecision].map(id => ({ id: uuid(), org_id: org, operation: 'contradiction', page_id: privateOrigin,
        performed_by: 'system', details: { page_a: { id: privateOrigin }, page_b: { id, title: `Hidden contradiction ${id}` } } })),
    ]);

    for (const [id, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member']] as const) {
      for (const path of ['/api/wiki?limit=100', '/api/wiki/graph', '/api/wiki/export', '/api/wiki/log',
        '/api/wiki/contradictions', '/api/wiki/doctor', '/api/knowledge?limit=100',
        `/api/spaces/knowledge/search?q=${term}`, `/api/spaces/${publicRoom}/knowledge`, '/api/decisions?limit=100']) {
        await t.test(`${role} cannot leak hidden provenance through ${path}`, async () => {
          absent(await request(id, role, path), hiddenProvenance, path);
        });
      }
      await t.test(`${role} cannot use decision filter to reveal a private room`, async () => {
        const result = await request(id, role, `/api/decisions?space_id=${privateRoom}`);
        assert.deepEqual(result.decisions, []);
      });
    }
    await t.test('individual wiki pages validate actual message rooms and foreign orgs', async () => {
      for (const id of [privateOrigin, archivedOrigin, forged, foreign, foreignForged]) {
        const result = await request(owner, 'owner', `/api/wiki/blind-${id}`);
        assert.equal(result.id, id);
        absent(result, hiddenProvenance, `page ${id}`);
      }
    });
    await t.test('mixed citations fall back to the older public citation, including PATCH response', async () => {
      for (const result of [
        await request(owner, 'owner', '/api/knowledge?limit=100'),
        await request(owner, 'owner', `/api/spaces/${sharedRoom}/knowledge`),
      ]) {
        const entry = result.entries.find((row: any) => row.id === mixed);
        assert.ok(entry, 'visible page must survive filtering');
        assert.equal(entry.source_message_id, publicMessage);
        assert.equal(entry.source_space_id, publicRoom);
      }
      const updated = await request(owner, 'owner', `/api/spaces/${sharedRoom}/knowledge/${mixed}`, 200, { title: `${term} updated` });
      assert.equal(updated.source_message_id, publicMessage);
      absent(updated, hiddenProvenance, 'PATCH');
      const detail = await request(owner, 'owner', `/api/wiki/blind-${mixed}`);
      assert.deepEqual(detail.citations.map((r: any) => r.source_id), [publicMessage]);
    });
    await t.test('positive controls preserve private and archived provenance for joined readers', async () => {
      for (const [id, room, message] of [[privateOrigin, privateRoom, privateMessage], [archivedOrigin, archivedRoom, archivedMessage]]) {
        const row = await request(insider, 'member', `/api/wiki/blind-${id}`);
        assert.equal(row.space_id, room); assert.equal(row.origin_space_id, room); assert.equal(row.origin_message_id, message);
      }
      const row = await request(member, 'member', `/api/wiki/blind-${publicOrigin}`);
      assert.equal(row.space_id, publicRoom); assert.equal(row.origin_message_id, publicMessage);
      const detail = await request(insider, 'member', `/api/wiki/blind-${mixed}`);
      assert.deepEqual(detail.citations.map((r: any) => r.source_id), [privateMessage, publicMessage]);
      const logs = await request(owner, 'owner', '/api/wiki/log');
      const mixedLog = logs.entries.find((r: any) => r.page_id === privateOrigin && r.operation === 'update');
      assert.ok(mixedLog); assert.equal(mixedLog.details.space_id, publicRoom);
      assert.equal(mixedLog.details.origin_space_id, null);
      assert.equal(mixedLog.details.origin_space_name, null);
      assert.equal(mixedLog.details.source_message_id, null);
    });
    for (const path of ['/api/wiki?limit=100', '/api/wiki/graph', '/api/wiki/export', `/api/wiki/blind-${mixed}`,
      '/api/decisions?limit=100', `/api/spaces/knowledge/search?q=${term}`]) {
      await t.test(`guest provenance and person redaction through ${path}`, async () => {
        absent(await request(guest, 'guest', path), [...hiddenProvenance, publicRoom, publicMessage, insider, hiddenName, hiddenAvatar], path);
      });
    }
    for (const unrelated of [privateOrigin, publicOrigin]) {
      await t.test(`guest cannot open unrelated org page /api/wiki/blind-${unrelated}`, async () => {
        const res = await request(guest, 'guest', `/api/wiki/blind-${unrelated}`, 404);
        absent(res, [...hiddenProvenance, publicRoom, publicMessage, insider, hiddenName, hiddenAvatar], `unrelated ${unrelated}`);
      });
    }
    await t.test('direct knowledge room URLs cannot bypass private/archived/guest boundaries', async () => {
      for (const room of [privateRoom, archivedRoom, foreignRoom]) await request(owner, 'owner', `/api/spaces/${room}/knowledge`, 403);
      await request(guest, 'guest', `/api/spaces/${publicRoom}/knowledge`, 403);
      await request(insider, 'member', `/api/spaces/${archivedRoom}/knowledge`);
    });
    await t.test('guest room and author fields depend on current shared rooms; system remains visible', async () => {
      const result = await request(guest, 'guest', '/api/knowledge?limit=100');
      absent(result, [...hiddenProvenance, publicRoom, publicMessage, insider, hiddenName, hiddenAvatar], 'guest knowledge');
      assert.equal(result.entries.find((r: any) => r.id === privateOrigin), undefined, 'unrelated org page stays hidden from guest');
      const hidden = result.entries.find((r: any) => r.id === sharedRoomHiddenAuthor);
      assert.ok(hidden); assert.equal(hidden.author_name, null); assert.equal(hidden.origin_user_id, null); assert.equal(hidden.created_by, null);
      const shared = result.entries.find((r: any) => r.id === friendPage);
      assert.ok(shared); assert.equal(shared.created_by, friend); assert.equal(shared.author_name, `Person-${friend}`);
      const logs = await request(guest, 'guest', '/api/wiki/log');
      absent(logs, [insider, hiddenName, hiddenAvatar], 'guest ops');
      assert.ok(logs.entries.some((r: any) => r.performed_by === 'system'));
    });
    await t.test('link and citation counts exclude invisible targets', async () => {
      const graph = await request(owner, 'owner', '/api/wiki/graph');
      absent(graph, [privateDecision, deletedDecision], 'graph targets');
      const detail = await request(owner, 'owner', `/api/wiki/blind-${privateOrigin}`);
      assert.deepEqual(detail.linked_pages, []);
      const mixedNode = graph.nodes.find((r: any) => r.id === mixed);
      assert.ok(mixedNode); assert.equal(mixedNode.citation_count, 1);
      const list = await request(owner, 'owner', '/api/wiki?limit=100');
      assert.equal(list.pages.find((r: any) => r.id === privateOrigin).link_count, 0);
      const stats = await request(owner, 'owner', '/api/wiki/stats');
      assert.equal(stats.total_links, 0);
      const doctor = await request(owner, 'owner', '/api/wiki/doctor');
      assert.ok(doctor.issues.orphaned.some((r: any) => r.id === privateOrigin), 'invisible links cannot cure an orphan');
      const contradictions = await request(owner, 'owner', '/api/wiki/contradictions');
      assert.deepEqual(contradictions.contradictions, []);
    });
    await t.test('wiki ask retrieval does not return forged or cross-org source message IDs', async () => {
      const response = await appFor(owner, 'owner').request('/api/wiki/ask', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: term, limit: 12 }),
      });
      const result = await response.json() as any;
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.ok(result.sources.length > 0, 'must exercise actual retrieved sources');
      absent(result, hiddenProvenance, 'wiki ask');
    });
    for (const [label, call] of [
      ['Defty search_knowledge', () => executeToolCall('search_knowledge', { query: term, limit: 50 }, org, owner)],
      ['human MCP wiki_search', async () => unpack(await humanMemoryRecall({ query: term, limit: 25 }, human(owner, 'owner')))],
      ['human platform_context', async () => unpack(await humanPlatformContext({}, human(owner, 'owner')))],
      ['employee memory_recall', async () => unpack(await memoryRecall({ caller_employee_slug: slug, query: term, limit: 25 }, employeeCtx))],
    ] as const) {
      await t.test(`${label} never returns hidden source IDs`, async () => {
        const result = await call();
        assert.ok(JSON.stringify(result).includes(term), 'non-vacuous retrieval must return a fixture page');
        absent(result, hiddenProvenance, label);
      });
    }
    await t.test('employee cached platform_context rechecks provenance after direct room revocation', async () => {
      // Force the source-bearing page into the five-row no-trigger context window.
      await db.update(wikiPages).set({ updated_at: new Date('2030-01-01') }).where(eq(wikiPages.id, privateOrigin));
      await db.insert(spaceMembers).values({ id: uuid(), space_id: privateRoom, user_id: shadow });
      try {
        const warm = unpack(await platformContext({ caller_employee_slug: slug }, employeeCtx));
        assert.ok(JSON.stringify(warm).includes(privateRoom), 'cache must actually contain private provenance');
        const cached = unpack(await platformContext({ caller_employee_slug: slug }, employeeCtx));
        assert.equal(cached._cache_hit, true, 'exercise an actual cached response before revoking access');
        await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, privateRoom), eq(spaceMembers.user_id, shadow)));
        const after = unpack(await platformContext({ caller_employee_slug: slug }, employeeCtx));
        absent(after, [privateRoom, privateMessage, privateName], 'revoked employee cache');
      } finally {
        await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, privateRoom), eq(spaceMembers.user_id, shadow)));
      }
    });

    const project = uuid(), deletedProject = uuid();
    await db.insert(projects).values([
      { id: project, org_id: org, name: 'Reference project', prefix: 'BLIND' },
      { id: deletedProject, org_id: org, name: 'Deleted reference project', prefix: 'GONE', is_deleted: true },
    ]);
    const visibleTask = uuid(), restrictedTask = uuid(), deletedTask = uuid(), deletedProjectTask = uuid();
    await db.insert(tasks).values([visibleTask, restrictedTask, deletedTask, deletedProjectTask].map((id, i) => ({
      id, org_id: org, project_id: id === deletedProjectTask ? deletedProject : project, number: i + 1,
      title: `Task-${id}`, created_by: insider, assignee_id: id === visibleTask ? guest : null,
      is_deleted: id === deletedTask, metadata: id === restrictedTask ? { visibility: 'restricted' } : null,
    })));
    const context = `DENORMALIZED-PRIVATE-${uuid()}`;
    await db.insert(crossReferences).values([
      ...[publicOrigin, sharedRoomHiddenAuthor, privateDecision, personalDecision, deletedDecision, foreignDecision, nonDecision].map(source_id => ({
        id: uuid(), org_id: org, source_type: 'decision', source_id, target_type: 'task', target_id: visibleTask,
        created_by: insider, context,
      })),
      ...[restrictedTask, deletedTask, deletedProjectTask].map(target_id => ({
        id: uuid(), org_id: org, source_type: 'decision', source_id: publicOrigin, target_type: 'task', target_id,
        created_by: insider, context,
      })),
    ]);
    await t.test('027 task references omit hidden/deleted/foreign/non-decision sources and stored context', async () => {
      const ownerResult = await request(owner, 'owner', `/api/tasks/${visibleTask}/references`);
      assert.deepEqual(new Set(ownerResult.references.map((r: any) => r.source_id)), new Set([publicOrigin, sharedRoomHiddenAuthor]));
      for (const ref of ownerResult.references) assert.equal(ref.context, null);
      absent(ownerResult, [context, privateDecision, personalDecision, deletedDecision, foreignDecision, nonDecision], 'owner task refs');

      const guestResult = await request(guest, 'guest', `/api/tasks/${visibleTask}/references`);
      assert.deepEqual(guestResult.references.map((r: any) => r.source_id), [sharedRoomHiddenAuthor]);
      assert.equal(guestResult.references[0].context, null);
      assert.equal(guestResult.references[0].author_name, null);
      assert.equal(guestResult.references[0].author_avatar, null);
      absent(guestResult, [context, publicOrigin, privateDecision, personalDecision, deletedDecision, foreignDecision, nonDecision], 'guest task refs');

      const joined = await request(insider, 'member', `/api/tasks/${visibleTask}/references`);
      assert.deepEqual(new Set(joined.references.map((r: any) => r.source_id)), new Set([publicOrigin, sharedRoomHiddenAuthor, privateDecision, personalDecision]));
    });
    await t.test('027 decision references enforce task and project lifecycle; invalid sources 404', async () => {
      const refs = await request(owner, 'owner', `/api/decisions/${publicOrigin}/references`);
      assert.deepEqual(refs.references.map((r: any) => r.target_id), [visibleTask]);
      assert.equal(refs.references[0].context, null); absent(refs, [context], 'decision refs');
      for (const id of [privateDecision, personalDecision, deletedDecision, foreignDecision, nonDecision]) {
        await request(owner, 'owner', `/api/decisions/${id}/references`, 404);
      }
      for (const id of [restrictedTask, deletedTask, deletedProjectTask]) await request(owner, 'owner', `/api/tasks/${id}/references`, 404);
      const positive = await request(insider, 'member', `/api/decisions/${privateDecision}/references`);
      assert.equal(positive.references[0].target_id, visibleTask);
    });
  } finally {
    // Child-first cleanup also covers partial setup and failing assertions.
    await db.delete(crossReferences).where(inArray(crossReferences.org_id, orgIds));
    await db.delete(tasks).where(inArray(tasks.org_id, orgIds));
    await db.delete(projects).where(inArray(projects.org_id, orgIds));
    await db.delete(wikiOpsLog).where(inArray(wikiOpsLog.org_id, orgIds));
    if (pageIds.length) {
      await db.delete(wikiCitations).where(inArray(wikiCitations.page_id, pageIds));
      await db.delete(wikiLinks).where(inArray(wikiLinks.org_id, orgIds));
      await db.delete(wikiPages).where(inArray(wikiPages.id, pageIds));
    }
    await db.delete(messages).where(inArray(messages.org_id, orgIds));
    await db.delete(spaceMembers).where(inArray(spaceMembers.space_id, roomIds));
    await db.delete(agentEmployees).where(eq(agentEmployees.id, employee));
    await db.delete(spaces).where(inArray(spaces.org_id, orgIds));
    await db.delete(orgMembers).where(inArray(orgMembers.org_id, orgIds));
    await db.delete(orgs).where(inArray(orgs.id, orgIds));
    await db.delete(users).where(inArray(users.id, people));
  }
});
