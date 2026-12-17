/**
 * W2-AI-001: a guest never writes team-wide (org) memory, on any path.
 *
 * Org memory is the org-scope wiki (including decisions) and org-scope
 * agent_memory. Covered: REST wiki create / edit / delete, REST decision
 * edit, REST space knowledge edit / delete, human MCP memory_write and
 * wiki_upsert, and the approved Defty wiki_write and note_to_wiki executors.
 * Members keep the access they had, and a guest keeps their own and space
 * pages.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL;
if (!DATABASE_URL || !/(?:test|ci|acceptance)/i.test(new URL(DATABASE_URL).pathname)) {
  throw new Error('Guest org memory proof requires a disposable DEFT_TEST_DATABASE_URL');
}

const ORG_ID = randomUUID();
const MEMBER_ID = randomUUID();
const GUEST_ID = randomUUID();
const SPACE_ID = randomUUID();
const ROLES: Record<string, 'member' | 'guest'> = { [MEMBER_ID]: 'member', [GUEST_ID]: 'guest' };
const tag = ORG_ID.slice(0, 8);

let db: typeof import('../src/lib/db.js').db;
let closeDb: (() => Promise<void>) | undefined;
let sql: typeof import('drizzle-orm').sql;
let wikiRoutes: typeof import('../src/routes/wiki.js').wikiRoutes;
let decisionRoutes: typeof import('../src/routes/decisions.js').decisionRoutes;
let knowledgeRoutes: typeof import('../src/routes/knowledge.js').knowledgeRoutes;
let human: typeof import('../src/lib/mcp-tools/human.js');
let proposal: typeof import('../src/lib/wiki-proposal-target.js');
let executeAction: typeof import('../src/lib/agent-actions.js').executeAction;

before(async () => {
  process.env.DATABASE_URL = DATABASE_URL;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ sql } = await import('drizzle-orm'));
  ({ wikiRoutes } = await import('../src/routes/wiki.js'));
  ({ decisionRoutes } = await import('../src/routes/decisions.js'));
  ({ knowledgeRoutes } = await import('../src/routes/knowledge.js'));
  human = await import('../src/lib/mcp-tools/human.js');
  proposal = await import('../src/lib/wiki-proposal-target.js');
  ({ executeAction } = await import('../src/lib/agent-actions.js'));
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${ORG_ID}, 'Guest memory org', ${'guestmem-' + tag})`);
  for (const [id, role] of Object.entries(ROLES)) {
    await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${id}, ${id + '@test.local'}, ${'Person ' + role})`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG_ID}, ${id}, ${role}, true)`);
  }
  await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${SPACE_ID}, ${ORG_ID}, ${'shared-' + tag}, 'public', ${MEMBER_ID})`);
  for (const id of Object.keys(ROLES)) {
    await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${SPACE_ID}, ${id})`);
  }
});

after(async () => {
  for (const statement of [
    sql`DELETE FROM wiki_ops_log WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${ORG_ID})`,
    sql`DELETE FROM wiki_links WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM notifications WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM audit_log WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM agent_actions WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM wiki_pages WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM notes WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM space_members WHERE space_id = ${SPACE_ID}`,
    sql`DELETE FROM spaces WHERE org_id = ${ORG_ID}`,
    sql`DELETE FROM org_members WHERE org_id = ${ORG_ID}`,
  ]) await db.execute(statement).catch(() => undefined);
  for (const id of Object.keys(ROLES)) await db.execute(sql`DELETE FROM users WHERE id = ${id}`).catch(() => undefined);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${ORG_ID}`).catch(() => undefined);
  await closeDb?.();
});

function rows<T = Record<string, unknown>>(result: unknown): T[] {
  return ((result as any).rows ?? result) as T[];
}

function call(userId: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG_ID, email: userId + '@test.local', role: ROLES[userId] } as any);
    await next();
  });
  app.route('/api/wiki', wikiRoutes);
  app.route('/api/decisions', decisionRoutes);
  app.route('/api/spaces', knowledgeRoutes);
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function orgPageCount(): Promise<number> {
  const result = await db.execute(sql`SELECT count(*)::int AS n FROM wiki_pages WHERE org_id = ${ORG_ID} AND scope = 'org' AND is_deleted = false`);
  return Number(rows<{ n: number }>(result)[0]?.n ?? 0);
}

async function seedOrgPage(type = 'fact', extra: { space_id?: string } = {}) {
  const id = randomUUID();
  const slug = `org-page-${randomUUID().slice(0, 8)}`;
  await db.execute(sql`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, space_id)
    VALUES (${id}, ${ORG_ID}, 'org', ${type}, ${'Org page ' + slug}, ${slug}, 'before', ${extra.space_id ?? null})`);
  return { id, slug };
}

async function pageState(id: string) {
  return rows<{ content: string; is_deleted: boolean; tags: string[] | null; scope: string }>(
    await db.execute(sql`SELECT content, is_deleted, tags, scope FROM wiki_pages WHERE id = ${id}`),
  )[0];
}

const mcp = (userId: string) => ({ org_id: ORG_ID, user_id: userId, role: ROLES[userId]!, scopes: ['read:wiki', 'write:wiki'], token_id: `t-${userId}` });

test('REST: a guest cannot create an org wiki page; own and space pages still work; a member still can', async () => {
  const before = await orgPageCount();
  const guestOrg = await call(GUEST_ID, 'POST', '/api/wiki', { title: `Guest org ${tag}`, content: 'x', type: 'fact', scope: 'org' });
  assert.equal(guestOrg.status, 403, await guestOrg.clone().text());
  assert.equal((await guestOrg.json() as { code: string }).code, 'GUEST_ORG_MEMORY_WRITE');
  const guestDefault = await call(GUEST_ID, 'POST', '/api/wiki', { title: `Guest default ${tag}`, content: 'x', type: 'fact' });
  assert.equal(guestDefault.status, 403, 'the default scope is org');
  assert.equal(await orgPageCount(), before);

  const guestOwn = await call(GUEST_ID, 'POST', '/api/wiki', { title: `Guest own ${tag}`, content: 'x', type: 'fact', scope: 'user' });
  assert.equal(guestOwn.status, 201, await guestOwn.clone().text());
  const guestSpace = await call(GUEST_ID, 'POST', '/api/wiki', { title: `Guest space ${tag}`, content: 'x', type: 'fact', scope: 'space', space_id: SPACE_ID });
  assert.equal(guestSpace.status, 201, await guestSpace.clone().text());

  const member = await call(MEMBER_ID, 'POST', '/api/wiki', { title: `Member org ${tag}`, content: 'x', type: 'fact', scope: 'org' });
  assert.equal(member.status, 201, await member.clone().text());
  assert.equal(await orgPageCount(), before + 1);
});

test('REST: a guest cannot edit or delete an org wiki page; a member still can', async () => {
  const page = await seedOrgPage();
  const edit = await call(GUEST_ID, 'PATCH', `/api/wiki/${page.slug}`, { content: 'changed by a guest' });
  assert.equal(edit.status, 403, await edit.clone().text());
  const remove = await call(GUEST_ID, 'DELETE', `/api/wiki/${page.slug}`);
  assert.equal(remove.status, 403, await remove.clone().text());
  assert.deepEqual({ ...(await pageState(page.id)), tags: undefined }, { content: 'before', is_deleted: false, tags: undefined, scope: 'org' });

  const memberEdit = await call(MEMBER_ID, 'PATCH', `/api/wiki/${page.slug}`, { content: 'after' });
  assert.equal(memberEdit.status, 200, await memberEdit.clone().text());
  assert.equal((await pageState(page.id))!.content, 'after');
});

test('REST: a guest cannot change an org decision or org knowledge filed under a space', async () => {
  const decision = await seedOrgPage('decision');
  const reverse = await call(GUEST_ID, 'PATCH', `/api/decisions/${decision.id}`, { is_reversed: true });
  assert.equal(reverse.status, 403, await reverse.clone().text());
  assert.deepEqual((await pageState(decision.id))!.tags ?? [], []);

  const filed = await seedOrgPage('fact', { space_id: SPACE_ID });
  const knowledgeEdit = await call(GUEST_ID, 'PATCH', `/api/spaces/${SPACE_ID}/knowledge/${filed.id}`, { content: 'guest edit' });
  assert.notEqual(knowledgeEdit.status, 200, await knowledgeEdit.clone().text());
  const knowledgeDelete = await call(GUEST_ID, 'DELETE', `/api/spaces/${SPACE_ID}/knowledge/${filed.id}`);
  assert.notEqual(knowledgeDelete.status, 200, await knowledgeDelete.clone().text());
  assert.deepEqual({ ...(await pageState(filed.id)), tags: undefined }, { content: 'before', is_deleted: false, tags: undefined, scope: 'org' });

  const memberReverse = await call(MEMBER_ID, 'PATCH', `/api/decisions/${decision.id}`, { is_reversed: true });
  assert.equal(memberReverse.status, 200, await memberReverse.clone().text());
});

test('MCP: a guest with write:wiki cannot write org memory through memory_write or wiki_upsert', async t => {
  const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
  const base = mcp(GUEST_ID);
  const { tokenId } = await issuePersonalMcpToken({
    orgId: ORG_ID, userId: GUEST_ID, createdBy: GUEST_ID, name: 'Personal write contract', scopes: base.scopes,
  });
  const actor = { ...base, principal_kind: 'human' as const, token_id: tokenId };
  const refused = { isError: true, structuredContent: { code: 'VALIDATION_ERROR' },
    content: [{ type: 'text', text: 'VALIDATION_ERROR: idempotency_key is not accepted for this tool.' }] };
  t.after(async () => { await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id=${ORG_ID} AND id=${tokenId}`); });
  const before = await orgPageCount();
  const guestMemory = { title: `Guest memory ${tag}`, body: 'guest fact' };
  const write = await human.humanMemoryWrite(guestMemory, actor);
  const keyedGuest = { ...guestMemory, idempotency_key: randomUUID() };
  assert.deepEqual(await human.humanMemoryWrite(keyedGuest, actor), write);
  assert.equal(write.isError, true, JSON.stringify(write));
  for (const input of [
    { title: `Guest upsert ${tag}`, content: 'guest fact' },
    { title: `Guest upsert org ${tag}`, content: 'guest fact', scope: 'org' as const },
  ]) {
    const denied = await human.humanWikiUpsert(input, actor);
    assert.equal(denied.isError, true, JSON.stringify(denied));
    assert.match(denied.content[0]!.text, /^wiki_upsert: /);
    assert.deepEqual(await human.humanWikiUpsert({ ...input, idempotency_key: `g-${input.scope ?? 'default'}-${tag}` }, actor), denied);
  }
  assert.equal(await orgPageCount(), before);

  const input = { title: `Guest own upsert ${tag}`, content: 'mine', scope: 'user' as const };
  const pages = async () => rows(await db.execute(sql`SELECT * FROM wiki_pages WHERE org_id=${ORG_ID} ORDER BY id`));
  const initial = await pages();
  assert.deepEqual(await human.humanWikiUpsert({ ...input, idempotency_key: `g3-${tag}` }, actor), refused);
  assert.deepEqual(await pages(), initial);
  const own = await human.humanWikiUpsert(input, actor);
  assert.notEqual(own.isError, true, JSON.stringify(own));
  assert.equal((await pages()).length, initial.length + 1);
  assert.equal(await orgPageCount(), before);

  const memberBase = mcp(MEMBER_ID);
  const issued = await issuePersonalMcpToken({
    orgId: ORG_ID, userId: MEMBER_ID, createdBy: MEMBER_ID, name: 'Member memory', scopes: memberBase.scopes,
  });
  t.after(async () => { await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id=${ORG_ID} AND id=${issued.tokenId}`); });
  const writer = { ...memberBase, principal_kind: 'human' as const, token_id: issued.tokenId };
  const memory = { title: `Member memory ${tag}`, body: 'member fact' };
  const keyed = { ...memory, idempotency_key: randomUUID() };
  const prior = await pages();
  assert.deepEqual(await human.humanMemoryWrite(keyed, writer), refused);
  assert.deepEqual(await pages(), prior);
  const member = await human.humanMemoryWrite(memory, writer);
  assert.notEqual(member.isError, true, JSON.stringify(member));
  assert.equal(await orgPageCount(), before + 1);
});

test('Defty: an approved wiki_write requested by a guest writes no org page', async () => {
  const before = await orgPageCount();
  const params = { title: `Guest proposal ${tag}`, content: 'proposed by a guest', type: 'fact' };
  const targetValues = await proposal.wikiProposalTargetValues('wiki_write', params, ORG_ID, GUEST_ID);
  const actionId = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, before_state)
    VALUES (${actionId}, ${ORG_ID}, ${GUEST_ID}, 'wiki_write', ${JSON.stringify(params)}::jsonb, 'quick', 'approved', ${JSON.stringify((targetValues as any).before_state ?? null)}::jsonb)`);
  const result = await proposal.executeWikiWriteAction({ actionId, params, orgId: ORG_ID, userId: GUEST_ID });
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(await orgPageCount(), before);

  const page = await seedOrgPage();
  const updateParams = { slug: page.slug, title: 'Changed', content: 'changed by a guest proposal', type: 'fact' };
  const updateTarget = await proposal.wikiProposalTargetValues('wiki_write', updateParams, ORG_ID, GUEST_ID);
  const updateId = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, before_state)
    VALUES (${updateId}, ${ORG_ID}, ${GUEST_ID}, 'wiki_write', ${JSON.stringify(updateParams)}::jsonb, 'quick', 'approved', ${JSON.stringify((updateTarget as any).before_state ?? null)}::jsonb)`);
  const updated = await proposal.executeWikiWriteAction({ actionId: updateId, params: updateParams, orgId: ORG_ID, userId: GUEST_ID });
  assert.equal(updated.success, false, JSON.stringify(updated));
  assert.equal((await pageState(page.id))!.content, 'before');
});

test('Defty: an approved note_to_wiki requested by a guest writes no org page', async () => {
  const noteId = randomUUID();
  await db.execute(sql`INSERT INTO notes (id, org_id, user_id, title, content) VALUES (${noteId}, ${ORG_ID}, ${GUEST_ID}, ${'Guest note ' + tag}, 'guest note body')`);
  const before = await orgPageCount();
  const actionId = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status)
    VALUES (${actionId}, ${ORG_ID}, ${GUEST_ID}, 'note_to_wiki', ${JSON.stringify({ note_id: noteId })}::jsonb, 'quick', 'approved')`);
  // Under the guest's own approval, so the refusal is the guest rule's.
  const result = await executeAction(actionId, 'note_to_wiki', { note_id: noteId }, ORG_ID, GUEST_ID, { approvedByUserId: GUEST_ID });
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(await orgPageCount(), before);
});
