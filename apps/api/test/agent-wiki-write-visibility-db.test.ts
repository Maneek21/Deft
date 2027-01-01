/**
 * Agent wiki writes (the wiki_write and wiki_suggest_update tools, and the
 * approved wiki_write action) only change or link pages the requester may
 * still see and write. A page they cannot see, a page in a private space they
 * left, a deleted page and a missing slug all answer the same "not found",
 * and a refused call writes nothing: no page change, no link change, no ops
 * log row.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { authorizeNativeActionTarget } from '../src/lib/agent-action-visibility.js';
import { executeAction } from '../src/lib/agent-actions.js';
import { approvalReviewFacts } from '../src/lib/approval-review-facts.js';
import { executeWikiWriteAction, wikiProposalTargetValues } from '../src/lib/wiki-proposal-target.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR } from '../src/lib/guest-org-memory.js';
import { resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { createNativeKnowledge } from '../src/lib/native-context-create.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const run = randomUUID().slice(0, 8);
const ORG = randomUUID();
const A = randomUUID();
const B = randomUUID();
const G = randomUUID();
const SHADOW = randomUUID();
const EMPLOYEE = randomUUID();
const PRIVATE_SPACE = randomUUID();
const LEFT_SPACE = randomUUID();
const SHARED_SPACE = randomUUID();

const page = (name: string) => ({ id: randomUUID(), slug: `${name}-${run}` });
const ORG_PAGE = page('org-page');
const ORG_TARGET = page('org-target');
const PERSONAL = page('personal');
const PRIVATE = page('private-space');
const LEFT = page('left-space');
const NO_SPACE = page('no-space');
const DELETED = page('deleted');
const MISSING = `missing-${run}`;

function rows<T = Record<string, unknown>>(result: unknown): T[] {
  return ((result as any).rows ?? result) as T[];
}

async function snapshot(): Promise<string> {
  const pages = await db.execute(sql`SELECT id, slug, title, content, summary, type, version, is_deleted
    FROM wiki_pages WHERE org_id = ${ORG} ORDER BY id`);
  const links = await db.execute(sql`SELECT source_page_id, target_page_id FROM wiki_links
    WHERE org_id = ${ORG} ORDER BY source_page_id, target_page_id`);
  const ops = await db.execute(sql`SELECT count(*)::int AS n FROM wiki_ops_log WHERE org_id = ${ORG}`);
  const versions = await db.execute(sql`SELECT count(*)::int AS n FROM wiki_page_versions
    WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${ORG})`);
  return JSON.stringify({ pages: rows(pages), links: rows(links), ops: rows(ops), versions: rows(versions) });
}

async function linksFrom(pageId: string): Promise<string[]> {
  return rows<{ target_page_id: string }>(await db.execute(sql`SELECT target_page_id FROM wiki_links
    WHERE source_page_id = ${pageId} ORDER BY target_page_id`)).map((row) => row.target_page_id);
}

const notFound = (slug: string) => ({ result: { error: `Wiki page "${slug}" not found` }, citations: [] });

/** The callers the tool checks run as: a member outside the page's audience, and a custom agent. */
const outsiders: Array<{ name: string; userId: string; employeeId?: string }> = [
  { name: 'member B', userId: B },
  { name: 'custom agent', userId: B, employeeId: EMPLOYEE },
  { name: 'agent at its own work', userId: SHADOW, employeeId: EMPLOYEE },
];

async function tool(name: string, params: Record<string, unknown>, userId: string, employeeId?: string) {
  return executeToolCall(name, params, ORG, userId, undefined, employeeId);
}

async function refusedToolCall(name: string, params: Record<string, unknown>, userId: string,
  employeeId: string | undefined, expected: unknown) {
  const beforeState = await snapshot();
  const response = await tool(name, params, userId, employeeId);
  assert.deepEqual(response, expected, `${name} ${JSON.stringify(params)}`);
  assert.equal(await snapshot(), beforeState, `${name} ${JSON.stringify(params)} wrote nothing`);
}

async function runAction(params: Record<string, unknown>, userId: string) {
  const frozen = await wikiProposalTargetValues('wiki_write', params, ORG, userId);
  const actionId = randomUUID();
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, before_state)
    VALUES (${actionId}, ${ORG}, ${userId}, 'native', 'wiki_write', ${JSON.stringify(params)}::jsonb, 'quick', 'approved',
      ${JSON.stringify(frozen.before_state ?? null)}::jsonb)`);
  return executeAction(actionId, 'wiki_write', params, ORG, userId);
}

async function refusedAction(params: Record<string, unknown>, userId: string, error: string) {
  const beforeState = await snapshot();
  const result = await runAction(params, userId);
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.error, error, JSON.stringify(params));
  assert.equal(await snapshot(), beforeState, `${JSON.stringify(params)} wrote nothing`);
}

describe('agent wiki writes check page visibility', { skip: !safeTestDatabaseUrl() }, () => {
  before(async () => {
    await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${ORG}, 'Wiki write org', ${'wiki-write-' + run})`);
    for (const [id, role] of [[A, 'owner'], [B, 'member'], [G, 'guest']] as const) {
      await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent) VALUES (${id}, ${`${id}@wiki-write.test`}, ${'Person ' + role}, 'human', false)`);
      await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG}, ${id}, ${role}, true)`);
    }
    await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent) VALUES (${SHADOW}, ${`${SHADOW}@wiki-write.test`}, 'Wiki agent', 'agent', true)`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG}, ${SHADOW}, 'member', true)`);
    await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
      VALUES (${EMPLOYEE}, ${ORG}, ${SHADOW}, 'Wiki agent', ${'wiki-agent-' + run}, 'project_manager', 'Fixture', 'conservative', true, true, ${A})`);
    await db.execute(sql`UPDATE users SET agent_employee_id = ${EMPLOYEE} WHERE id = ${SHADOW}`);

    for (const [id, type, members] of [
      [PRIVATE_SPACE, 'private', [A]],
      [LEFT_SPACE, 'private', []],
      [SHARED_SPACE, 'public', [A, B, G, SHADOW]],
    ] as const) {
      await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${id}, ${ORG}, ${'space-' + id.slice(0, 8)}, ${type}, ${A})`);
      for (const member of members) {
        await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${id}, ${member})`);
      }
    }

    const insertPage = (p: { id: string; slug: string }, scope: string, extra: { user_id?: string; space_id?: string; is_deleted?: boolean } = {}) =>
      db.execute(sql`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, summary, content, user_id, space_id, is_deleted)
        VALUES (${p.id}, ${ORG}, ${scope}, 'fact', ${'Title ' + p.slug}, ${p.slug}, 'summary', 'before', ${extra.user_id ?? null},
          ${extra.space_id ?? null}, ${extra.is_deleted ?? false})`);
    await insertPage(ORG_PAGE, 'org', { user_id: A });
    await insertPage(ORG_TARGET, 'org', { user_id: A });
    await insertPage(PERSONAL, 'user', { user_id: A });
    await insertPage(PRIVATE, 'space', { user_id: A, space_id: PRIVATE_SPACE });
    // A wrote this page in a private space, then left the space.
    await insertPage(LEFT, 'space', { user_id: A, space_id: LEFT_SPACE });
    // Older space-scoped page with no space_id belongs only to its author.
    await insertPage(NO_SPACE, 'space', { user_id: A });
    await insertPage(DELETED, 'org', { user_id: A, is_deleted: true });
    await db.execute(sql`INSERT INTO wiki_links (id, org_id, source_page_id, target_page_id) VALUES (${randomUUID()}, ${ORG}, ${ORG_PAGE.id}, ${ORG_TARGET.id})`);
  });

  after(async () => {
    try {
      for (const statement of [
        sql`DELETE FROM wiki_ops_log WHERE org_id = ${ORG}`,
        sql`DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = ${ORG})`,
        sql`DELETE FROM wiki_links WHERE org_id = ${ORG}`,
        sql`DELETE FROM notifications WHERE org_id = ${ORG}`,
        sql`DELETE FROM audit_log WHERE org_id = ${ORG}`,
        sql`DELETE FROM agent_actions WHERE org_id = ${ORG}`,
        sql`DELETE FROM wiki_pages WHERE org_id = ${ORG}`,
        sql`DELETE FROM space_members WHERE space_id IN (${PRIVATE_SPACE}, ${LEFT_SPACE}, ${SHARED_SPACE})`,
        sql`DELETE FROM spaces WHERE org_id = ${ORG}`,
        sql`UPDATE users SET agent_employee_id = NULL WHERE id = ${SHADOW}`,
        sql`DELETE FROM agent_employees WHERE org_id = ${ORG}`,
        sql`DELETE FROM org_members WHERE org_id = ${ORG}`,
        sql`DELETE FROM users WHERE id IN (${A}, ${B}, ${G}, ${SHADOW})`,
        sql`DELETE FROM orgs WHERE id = ${ORG}`,
      ]) await db.execute(statement).catch(() => undefined);
    } finally {
      await closeDb();
    }
  });

  test('wiki_write cannot update a page the caller cannot write, and answers like a missing page', async () => {
    for (const caller of outsiders) {
      for (const slug of [PERSONAL.slug, PRIVATE.slug, LEFT.slug, MISSING]) {
        await refusedToolCall('wiki_write', { slug, content: `changed by ${caller.name}`, title: 'Changed' },
          caller.userId, caller.employeeId, notFound(slug));
      }
    }
    // The author of a page in a private space they left can no longer change it.
    await refusedToolCall('wiki_write', { slug: LEFT.slug, content: 'changed after leaving' }, A, undefined, notFound(LEFT.slug));
  });

  test('wiki_write refuses a related slug the caller cannot see, on update and on create, before writing', async () => {
    const hidden = [PERSONAL.slug, PRIVATE.slug, LEFT.slug, DELETED.slug, MISSING];
    for (const caller of outsiders) {
      for (const slug of hidden) {
        for (const related of [[slug], [ORG_TARGET.slug, slug]]) {
          await refusedToolCall('wiki_write', { slug: ORG_PAGE.slug, content: `linked by ${caller.name}`, related_slugs: related },
            caller.userId, caller.employeeId, notFound(slug));
          await refusedToolCall('wiki_write', { title: `New page ${randomUUID()}`, content: 'new', type: 'fact', related_slugs: related },
            caller.userId, caller.employeeId, notFound(slug));
        }
      }
    }
    for (const slug of [LEFT.slug, DELETED.slug, MISSING]) {
      await refusedToolCall('wiki_write', { slug: ORG_PAGE.slug, content: 'linked by A', related_slugs: [ORG_TARGET.slug, slug] },
        A, undefined, notFound(slug));
    }
    assert.deepEqual(await linksFrom(ORG_PAGE.id), [ORG_TARGET.id], 'the existing link is kept');
  });

  test('wiki_suggest_update answers a page the caller cannot see like a missing page', async () => {
    for (const caller of outsiders) {
      for (const slug of [PERSONAL.slug, PRIVATE.slug, MISSING]) {
        await refusedToolCall('wiki_suggest_update', { slug, suggested_content: 'new text', reason: 'outdated' },
          caller.userId, caller.employeeId, notFound(slug));
      }
    }
  });

  test('an approved wiki_write action refuses hidden pages and hidden related slugs with nothing written', async () => {
    for (const slug of [PERSONAL.slug, PRIVATE.slug, LEFT.slug, MISSING]) {
      await refusedAction({ slug, content: 'changed by B action' }, B, `Wiki page "${slug}" not found`);
    }
    await refusedAction({ slug: LEFT.slug, content: 'changed after leaving' }, A, `Wiki page "${LEFT.slug}" not found`);
    for (const slug of [PERSONAL.slug, PRIVATE.slug, LEFT.slug, DELETED.slug, MISSING]) {
      await refusedAction({ slug: ORG_PAGE.slug, content: 'linked by B action', related_slugs: [ORG_TARGET.slug, slug] },
        B, `Wiki page "${slug}" not found`);
      await refusedAction({ title: `Action page ${randomUUID()}`, content: 'new', type: 'fact', related_slugs: [slug] },
        B, `Wiki page "${slug}" not found`);
    }
    assert.deepEqual(await linksFrom(ORG_PAGE.id), [ORG_TARGET.id], 'the existing link is kept');
  });

  test('malformed targets are refused with nothing written', async () => {
    for (const params of [
      { slug: 42, content: 'x' },
      { slug: ORG_PAGE.slug, content: 'x', related_slugs: 'org-target' },
      { slug: ORG_PAGE.slug, content: 'x', related_slugs: [7] },
      { title: `Bad ${randomUUID()}`, content: 'x', type: 'fact', related_slugs: [null] },
    ]) {
      await refusedToolCall('wiki_write', params, A, undefined, { result: { error: 'Invalid action target' }, citations: [] });
      await refusedAction(params, A, 'Invalid action target');
    }
    await refusedToolCall('wiki_suggest_update', { slug: 42, suggested_content: 'x', reason: 'r' }, A, undefined,
      { result: { error: 'Invalid action target' }, citations: [] });
    await refusedToolCall('wiki_suggest_update', { slug: '', suggested_content: 'x', reason: 'r' }, A, undefined,
      { result: { error: 'slug, suggested_content, and reason are required' }, citations: [] });
    const badProposal = await resolvePendingActionTargets(ORG, A, SHARED_SPACE, [
      { action: 'wiki_write', params: { slug: 42, title: `Bad title ${run}`, content: 'x', type: 'fact' } },
    ]);
    assert.equal(badProposal.actions.length, 0);
    assert.ok(badProposal.warnings.includes('Invalid action target'));
    const createFrozen = await wikiProposalTargetValues('wiki_write', { title: `Bad create ${run}`, content: 'x', type: 'fact' }, ORG, A);
    const badActionId = randomUUID();
    await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, before_state)
      VALUES (${badActionId}, ${ORG}, ${A}, 'native', 'wiki_write', '{}'::jsonb, 'quick', 'approved', ${JSON.stringify(createFrozen.before_state)}::jsonb)`);
    const directMalformed = await executeWikiWriteAction({
      actionId: badActionId, params: { slug: 42, title: `Bad create ${run}`, content: 'x', type: 'fact' }, orgId: ORG, userId: A,
    });
    assert.equal(directMalformed.success, false);
    assert.equal(directMalformed.error, 'Invalid action target');
  });

  test('a card for a Knowledge entry says its space exactly, or there is no card', async () => {
    const [space] = (await db.execute(sql`SELECT name FROM spaces WHERE id = ${SHARED_SPACE}`)).rows as Array<{ name: string }>;
    const propose = (space_name: string) => resolvePendingActionTargets(ORG, A, SHARED_SPACE, [
      { action: 'add_knowledge', params: { space_name, title: `Entry ${run}`, content: 'x', type: 'note' } },
    ]);
    for (const said of [space!.name.toUpperCase(), `#${space!.name}`, ` ${space!.name} `]) assert.equal((await propose(said)).actions.length, 1, said);
    const part = space!.name.slice(0, -1);
    const similar = await propose(part);
    assert.equal(similar.actions.length, 0);
    assert.deepEqual(similar.warnings, [`Space "${part}" not found. Use its full name.`]);
  });

  test('a space whose own name starts with # is found, and told from one without it', async () => {
    const made = async (name: string) => {
      const id = randomUUID();
      await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${id}, ${ORG}, ${name}, 'private', ${A})`);
      await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${id}, ${A})`);
      return id;
    };
    const goesTo = async (space_name: string) => {
      const target = await authorizeNativeActionTarget('add_knowledge', { space_name, title: `Entry ${run}`, content: 'x', type: 'note' }, ORG, A);
      return 'error' in target ? target.error : target.params.resolved_space_id;
    };
    const signed = await made(`#growth ${run}`);
    assert.equal(await goesTo(`#growth ${run}`), signed);
    assert.equal(await goesTo(`growth ${run}`), signed);
    const plain = await made(`growth ${run}`);
    assert.equal(await goesTo(`#growth ${run}`), signed);
    assert.equal(await goesTo(`Growth ${run}`), plain);
  });

  test('a Knowledge entry goes to the space it was proposed for, not to another one that has its name since', async () => {
    const name = `launch ${run}`;
    const made = async () => {
      const id = randomUUID();
      await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${id}, ${ORG}, ${name}, 'private', ${A})`);
      await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${id}, ${A})`);
      return id;
    };
    const rename = (id: string, to: string) => db.execute(sql`UPDATE spaces SET name = ${to} WHERE id = ${id}`);
    const card = async (title: string, forged: Record<string, unknown> = {}) => {
      const params = { space_name: name, title, content: 'x', type: 'note', ...forged };
      const [id, kept] = [randomUUID(), await wikiProposalTargetValues('add_knowledge', params, ORG, A)];
      await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, before_state)
        VALUES (${id}, ${ORG}, ${A}, 'native', 'add_knowledge', ${JSON.stringify(params)}::jsonb, 'quick', 'pending', ${kept.before_state ? JSON.stringify(kept.before_state) : null}::jsonb)`);
      const target = async () => (await approvalReviewFacts({ id: A, org_id: ORG, role: 'owner' }, [id])).get(id)?.target;
      return { target, yes: async () => executeAction(id, 'add_knowledge', params, ORG, A) };
    };
    const at = async (title: string) => rows<{ space_id: string }>(await db.execute(sql`SELECT space_id FROM wiki_pages WHERE org_id = ${ORG} AND title = ${title}`)).map((row) => row.space_id);

    const first = await made();
    const [stays, moves, forged] = [await card(`Stays ${run}`), await card(`Moves ${run}`), await card(`Forged ${run}`, { resolved_space_id: SHARED_SPACE, space_id: SHARED_SPACE })];
    assert.deepEqual(await moves.target(), { kind: 'space', id: first, name });
    assert.equal((await stays.yes()).success, true);
    assert.deepEqual(await at(`Stays ${run}`), [first]);
    assert.equal((await forged.yes()).success, true, 'ids of the caller say nothing');
    assert.deepEqual(await at(`Forged ${run}`), [first]);

    await rename(first, `launch old ${run}`);
    assert.equal((await moves.yes()).error, `Space "${name}" not found`);
    const second = await made();
    const refused = await moves.yes();
    assert.equal(refused.success, false, JSON.stringify(refused));
    assert.equal(refused.error, `Another space is called "${name}" now. Ask for this again.`);
    assert.deepEqual(await at(`Moves ${run}`), []);
    assert.deepEqual(await moves.target(), { kind: 'space', id: '', name: null }, 'the card does not name the other one');

    // Proposed for the space that has the name now.
    assert.equal((await (await card(`Later ${run}`)).yes()).success, true);
    assert.deepEqual(await at(`Later ${run}`), [second]);
  });

  test('a guest cannot write org pages through the wiki_write tool', async () => {
    const guestError = { result: { error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, citations: [] };
    // A company page from outside the guest's rooms is hidden from them, so it is not found.
    await refusedToolCall('wiki_write', { slug: ORG_PAGE.slug, content: 'changed by a guest' }, G, undefined,
      { result: { error: `Wiki page "${ORG_PAGE.slug}" not found` }, citations: [] });
    // One that came out of a room the guest is in is visible to them, and still not theirs to write.
    const fromRoom = page('org-from-room');
    await db.execute(sql`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, summary, content, user_id, origin_space_id)
      VALUES (${fromRoom.id}, ${ORG}, 'org', 'fact', ${'Title ' + fromRoom.slug}, ${fromRoom.slug}, 'summary', 'before', ${A}, ${SHARED_SPACE})`);
    await refusedToolCall('wiki_write', { slug: fromRoom.slug, content: 'changed by a guest' }, G, undefined, guestError);
    await refusedToolCall('wiki_write', { title: `Guest page ${randomUUID()}`, content: 'x', type: 'fact' }, G, undefined, guestError);
  });

  test('the caller still updates and links pages they can write', async () => {
    const own = await tool('wiki_write', { slug: PERSONAL.slug, content: 'mine, updated' }, A);
    assert.deepEqual(own.result, { success: true, slug: PERSONAL.slug, action: 'updated' });
    const space = await tool('wiki_write', { slug: PRIVATE.slug, content: 'space, updated' }, A);
    assert.deepEqual(space.result, { success: true, slug: PRIVATE.slug, action: 'updated' });
    const linked = await tool('wiki_write', { slug: ORG_PAGE.slug, content: 'org, linked', related_slugs: [ORG_TARGET.slug, PRIVATE.slug] }, A);
    assert.deepEqual(linked.result, { success: true, slug: ORG_PAGE.slug, action: 'updated' });
    assert.deepEqual(await linksFrom(ORG_PAGE.id), [ORG_TARGET.id, PRIVATE.id].sort());
    const created = await tool('wiki_write', { title: `Created page ${run}`, content: 'new', type: 'fact', related_slugs: [ORG_TARGET.slug] }, A);
    assert.equal((created.result as any).action, 'created', JSON.stringify(created));
    const [createdRow] = rows<{ id: string }>(await db.execute(sql`SELECT id FROM wiki_pages WHERE org_id = ${ORG} AND slug = ${(created.result as any).slug}`));
    assert.deepEqual(await linksFrom(createdRow!.id), [ORG_TARGET.id]);

    const suggestion = await tool('wiki_suggest_update', { slug: PRIVATE.slug, suggested_content: 'more', reason: 'new facts' }, A);
    assert.equal((suggestion.result as any).success, true, JSON.stringify(suggestion));
    const orgSuggestion = await tool('wiki_suggest_update', { slug: ORG_PAGE.slug, suggested_content: 'more', reason: 'new facts' }, SHADOW, EMPLOYEE);
    assert.equal((orgSuggestion.result as any).success, true, JSON.stringify(orgSuggestion));
    const autonomousWrite = await tool('wiki_write', { slug: ORG_PAGE.slug, content: 'org, updated by the agent' }, SHADOW, EMPLOYEE);
    assert.deepEqual(autonomousWrite.result, { success: true, slug: ORG_PAGE.slug, action: 'updated' });

    for (const slug of [PERSONAL.slug, PRIVATE.slug, LEFT.slug, DELETED.slug, MISSING]) {
      const prepared = await resolvePendingActionTargets(ORG, B, SHARED_SPACE, [
        { action: 'wiki_write', params: { slug: ORG_PAGE.slug, content: 'x', related_slugs: [ORG_TARGET.slug, slug], requested_wiki_write_mode: 'update' } },
      ]);
      assert.equal(prepared.actions.length, 0, slug);
      assert.ok(prepared.warnings.includes(`I could not find wiki page "${slug}".`), JSON.stringify(prepared.warnings));
    }

    const actionUpdate = await runAction({ slug: PRIVATE.slug, content: 'space, updated by action' }, A);
    assert.equal(actionUpdate.success, true, JSON.stringify(actionUpdate));
    const actionLinked = await runAction({ slug: ORG_PAGE.slug, content: 'org, relinked by action', related_slugs: [ORG_TARGET.slug, PERSONAL.slug] }, A);
    assert.equal(actionLinked.success, true, JSON.stringify(actionLinked));
    assert.deepEqual(await linksFrom(ORG_PAGE.id), [ORG_TARGET.id, PERSONAL.id].sort());
    const actionCreated = await runAction({ title: `Action created ${run}`, content: 'new', type: 'fact', related_slugs: [ORG_TARGET.slug] }, A);
    assert.equal(actionCreated.success, true, JSON.stringify(actionCreated));
    assert.deepEqual(await linksFrom(actionCreated.result.page_id), [ORG_TARGET.id]);
  });

  test('a space page with no space stays writable by its author, and hidden from others and their agents', async () => {
    for (const caller of outsiders) {
      await refusedToolCall('wiki_write', { slug: NO_SPACE.slug, content: `changed by ${caller.name}`, title: 'Changed' },
        caller.userId, caller.employeeId, notFound(NO_SPACE.slug));
      await refusedToolCall('wiki_write', { slug: ORG_PAGE.slug, content: `linked by ${caller.name}`, related_slugs: [ORG_TARGET.slug, NO_SPACE.slug] },
        caller.userId, caller.employeeId, notFound(NO_SPACE.slug));
      await refusedToolCall('wiki_suggest_update', { slug: NO_SPACE.slug, suggested_content: 'new text', reason: 'outdated' },
        caller.userId, caller.employeeId, notFound(NO_SPACE.slug));
    }
    await refusedAction({ slug: NO_SPACE.slug, content: 'changed by B action' }, B, `Wiki page "${NO_SPACE.slug}" not found`);
    await refusedAction({ slug: ORG_PAGE.slug, content: 'linked by B action', related_slugs: [ORG_TARGET.slug, NO_SPACE.slug] },
      B, `Wiki page "${NO_SPACE.slug}" not found`);
    const blockedProposal = await resolvePendingActionTargets(ORG, B, SHARED_SPACE, [
      { action: 'wiki_write', params: { slug: NO_SPACE.slug, content: 'x', requested_wiki_write_mode: 'update' } },
    ]);
    assert.equal(blockedProposal.actions.length, 0);
    assert.ok(blockedProposal.warnings.includes(`I could not find wiki page "${NO_SPACE.slug}".`));

    const toolUpdate = await tool('wiki_write', { slug: NO_SPACE.slug, content: 'author updated via tool' }, A);
    assert.deepEqual(toolUpdate.result, { success: true, slug: NO_SPACE.slug, action: 'updated' });
    const toolLink = await tool('wiki_write', { slug: ORG_PAGE.slug, content: 'author linked no-space', related_slugs: [ORG_TARGET.slug, NO_SPACE.slug] }, A);
    assert.deepEqual(toolLink.result, { success: true, slug: ORG_PAGE.slug, action: 'updated' });
    assert.deepEqual(await linksFrom(ORG_PAGE.id), [ORG_TARGET.id, NO_SPACE.id].sort());
    const allowedProposal = await resolvePendingActionTargets(ORG, A, SHARED_SPACE, [
      { action: 'wiki_write', params: { slug: NO_SPACE.slug, content: 'author proposed update', requested_wiki_write_mode: 'update' } },
    ]);
    assert.equal(allowedProposal.actions.length, 1, JSON.stringify(allowedProposal.warnings));
    const actionUpdate = await runAction({ slug: NO_SPACE.slug, content: 'author updated via action' }, A);
    assert.equal(actionUpdate.success, true, JSON.stringify(actionUpdate));
  });

  test('wiki_write, add_knowledge and createNativeKnowledge guard reserved and empty titles and handle duplicates', async () => {
    const reserved = ['Graph', 'Log', 'Stats', 'Contradictions', 'Export', 'Doctor'];
    const removePages = async (ids: string[]) => {
      for (const id of ids) {
        await db.execute(sql`DELETE FROM wiki_ops_log WHERE org_id = ${ORG} AND page_id = ${id}`);
        await db.execute(sql`DELETE FROM wiki_pages WHERE org_id = ${ORG} AND id = ${id}`);
      }
    };
    const pageById = async (id: string) =>
      rows<{ id: string; slug: string; title: string; content: string; scope: string; space_id: string | null; origin_space_id: string | null; origin_user_id: string | null; created_via: string | null }>(
        await db.execute(sql`SELECT id, slug, title, content, scope, space_id, origin_space_id, origin_user_id, created_via
          FROM wiki_pages WHERE org_id = ${ORG} AND id = ${id}`),
      )[0];
    const pageBySlug = async (slug: string) =>
      rows<{ id: string; slug: string; title: string; content: string }>(
        await db.execute(sql`SELECT id, slug, title, content FROM wiki_pages WHERE org_id = ${ORG} AND slug = ${slug}`),
      )[0];

    // 1. wiki_write tool creates: reserved titles, empty-normalizing titles, and duplicate/concurrent names.
    const wikiToolIds: string[] = [];
    for (const word of reserved) {
      const res = await tool('wiki_write', { title: word, content: `body for ${word}`, type: 'fact', related_slugs: [ORG_TARGET.slug] }, A);
      const result = res.result as { success?: boolean; slug?: string; action?: string };
      assert.equal(result.success, true, JSON.stringify(res));
      assert.equal(result.action, 'created');
      const expected = `${word.toLowerCase()}-page`;
      assert.equal(result.slug, expected, `reserved title ${word}`);
      const saved = await pageBySlug(expected);
      assert.ok(saved, `row stored for ${expected}`);
      assert.equal(saved.title, word);
      assert.deepEqual(await linksFrom(saved.id), [ORG_TARGET.id]);
      wikiToolIds.push(saved.id);
    }

    const emptyFirst = (await tool('wiki_write', { title: '!!!', content: 'first empty', type: 'fact' }, A)).result as { success?: boolean; slug?: string };
    const emptySecond = (await tool('wiki_write', { title: '???', content: 'second empty', type: 'fact' }, A)).result as { success?: boolean; slug?: string };
    assert.equal(emptyFirst.success, true);
    assert.equal(emptySecond.success, true);
    assert.equal(emptyFirst.slug, 'page');
    assert.match(emptySecond.slug!, /^page-[0-9a-f]+$/);
    for (const [slug, content] of [[emptyFirst.slug!, 'first empty'], [emptySecond.slug!, 'second empty']] as const) {
      const saved = await pageBySlug(slug);
      assert.ok(saved, `row stored for ${slug}`);
      assert.equal(saved.content, content);
      wikiToolIds.push(saved.id);
    }

    const dupFirst = (await tool('wiki_write', { title: 'Sprint Notes', content: 'dup 1', type: 'fact' }, A)).result as { success?: boolean; slug?: string };
    assert.equal(dupFirst.success, true);
    assert.equal(dupFirst.slug, 'sprint-notes');
    const [dupTwo, dupThree] = await Promise.all([
      tool('wiki_write', { title: 'Sprint Notes', content: 'dup 2', type: 'fact', related_slugs: [ORG_TARGET.slug] }, A),
      tool('wiki_write', { title: 'Sprint Notes', content: 'dup 3', type: 'fact', related_slugs: [ORG_TARGET.slug] }, A),
    ]);
    const dupResults = [dupFirst, dupTwo.result as { success?: boolean; slug?: string }, dupThree.result as { success?: boolean; slug?: string }];
    const dupSlugs = dupResults.map((r) => {
      assert.equal(r.success, true, JSON.stringify(r));
      return r.slug!;
    });
    assert.equal(new Set(dupSlugs).size, 3, 'all duplicate wiki_write creates receive distinct slugs');
    for (const slug of dupSlugs.slice(1)) {
      assert.match(slug, /^sprint-notes-[0-9a-f]+$/);
    }
    for (const slug of dupSlugs) {
      const saved = await pageBySlug(slug);
      assert.ok(saved, `row stored for ${slug}`);
      assert.equal(saved.title, 'Sprint Notes');
      const [ops] = rows<{ n: number }>(await db.execute(sql`SELECT count(*)::int AS n FROM wiki_ops_log
        WHERE org_id = ${ORG} AND operation = 'create' AND page_id = ${saved.id}`));
      assert.equal(ops?.n, 1);
      wikiToolIds.push(saved.id);
    }
    await removePages(wikiToolIds);

    // 2. add_knowledge action creates: reserved titles, existing 'knowledge' fallback, ordinary and duplicate names.
    const [sharedSpace] = rows<{ name: string }>(await db.execute(sql`SELECT name FROM spaces WHERE org_id = ${ORG} AND id = ${SHARED_SPACE}`));
    const runAddKnowledge = async (title: string, content = 'body') => {
      const params = { space_name: sharedSpace!.name, title, content, type: 'note' };
      const id = randomUUID();
      const kept = await wikiProposalTargetValues('add_knowledge', params, ORG, A);
      await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, before_state)
        VALUES (${id}, ${ORG}, ${A}, 'native', 'add_knowledge', ${JSON.stringify(params)}::jsonb, 'quick', 'pending', ${kept.before_state ? JSON.stringify(kept.before_state) : null}::jsonb)`);
      return executeAction(id, 'add_knowledge', params, ORG, A);
    };

    const knowledgeActionIds: string[] = [];
    for (const word of reserved) {
      const res = await runAddKnowledge(word, `space note for ${word}`);
      assert.equal(res.success, true, JSON.stringify(res));
      const saved = await pageById(res.result.knowledge_id);
      assert.ok(saved);
      assert.equal(saved.slug, `${word.toLowerCase()}-page`);
      assert.equal(saved.scope, 'space');
      assert.equal(saved.space_id, SHARED_SPACE);
      knowledgeActionIds.push(saved.id);
    }

    const emptyK1 = await runAddKnowledge('!!!', 'first empty');
    const emptyK2 = await runAddKnowledge('???', 'second empty');
    assert.equal(emptyK1.success, true, JSON.stringify(emptyK1));
    assert.equal(emptyK2.success, true, JSON.stringify(emptyK2));
    const emptyK1Row = await pageById(emptyK1.result.knowledge_id);
    const emptyK2Row = await pageById(emptyK2.result.knowledge_id);
    assert.equal(emptyK1Row?.slug, 'knowledge', 'empty title keeps knowledge fallback');
    assert.match(emptyK2Row?.slug ?? '', /^knowledge-[0-9a-f]+$/);
    knowledgeActionIds.push(emptyK1Row!.id, emptyK2Row!.id);

    const ordinaryK = await runAddKnowledge('Release Checklist', 'v1');
    assert.equal(ordinaryK.success, true, JSON.stringify(ordinaryK));
    const ordinaryKRow = await pageById(ordinaryK.result.knowledge_id);
    assert.equal(ordinaryKRow?.slug, 'release-checklist');
    knowledgeActionIds.push(ordinaryKRow!.id);

    const dupK = await Promise.all([
      runAddKnowledge('Release Checklist', 'v2'),
      runAddKnowledge('Release Checklist', 'v3'),
    ]);
    const dupKSlugs = new Set<string>([ordinaryKRow!.slug]);
    for (const res of dupK) {
      assert.equal(res.success, true, JSON.stringify(res));
      const saved = await pageById(res.result.knowledge_id);
      assert.ok(saved);
      assert.match(saved.slug, /^release-checklist-[0-9a-f]+$/);
      dupKSlugs.add(saved.slug);
      knowledgeActionIds.push(saved.id);
    }
    assert.equal(dupKSlugs.size, 3);
    await removePages(knowledgeActionIds);

    // 3. createNativeKnowledge: reserved titles, 'knowledge' fallback, ordinary and concurrent duplicates (including tx).
    const nativeIds: string[] = [];
    for (const word of reserved) {
      const entry = await createNativeKnowledge(db, { id: A, org_id: ORG }, {
        space_id: SHARED_SPACE, type: 'fact', title: word, content: `native ${word}`, metadata: null,
      });
      assert.equal(entry.slug, `${word.toLowerCase()}-page`);
      const saved = await pageById(entry.id);
      assert.equal(saved?.slug, entry.slug);
      assert.equal(saved?.origin_space_id, SHARED_SPACE);
      assert.equal(saved?.origin_user_id, A);
      assert.equal(saved?.created_via, 'space_knowledge_panel');
      nativeIds.push(entry.id);
    }

    const nativeEmpty1 = await createNativeKnowledge(db, { id: A, org_id: ORG }, {
      space_id: SHARED_SPACE, type: 'fact', title: '!!!', content: 'empty 1', metadata: null,
    });
    const nativeEmpty2 = await db.transaction((tx) => createNativeKnowledge(tx, { id: A, org_id: ORG }, {
      space_id: SHARED_SPACE, type: 'fact', title: '   ', content: 'empty 2', metadata: null,
    }));
    assert.equal(nativeEmpty1.slug, 'knowledge');
    assert.match(nativeEmpty2.slug, /^knowledge-[0-9a-f]+$/);
    assert.equal((await pageById(nativeEmpty1.id))?.slug, nativeEmpty1.slug);
    assert.equal((await pageById(nativeEmpty2.id))?.slug, nativeEmpty2.slug);
    nativeIds.push(nativeEmpty1.id, nativeEmpty2.id);

    const nativeOrdinary = await createNativeKnowledge(db, { id: A, org_id: ORG }, {
      space_id: SHARED_SPACE, type: 'fact', title: 'Design Review', content: 'd1', metadata: null,
    });
    assert.equal(nativeOrdinary.slug, 'design-review');
    nativeIds.push(nativeOrdinary.id);

    const nativeDups = await Promise.all([
      createNativeKnowledge(db, { id: A, org_id: ORG }, {
        space_id: SHARED_SPACE, type: 'fact', title: 'Design Review', content: 'd2', metadata: null,
      }),
      db.transaction((tx) => createNativeKnowledge(tx, { id: A, org_id: ORG }, {
        space_id: SHARED_SPACE, type: 'fact', title: 'Design Review', content: 'd3', metadata: null,
      })),
    ]);
    const nativeDupSlugs = new Set<string>([nativeOrdinary.slug]);
    for (const entry of nativeDups) {
      assert.match(entry.slug, /^design-review-[0-9a-f]+$/);
      assert.equal((await pageById(entry.id))?.slug, entry.slug);
      nativeDupSlugs.add(entry.slug);
      nativeIds.push(entry.id);
    }
    assert.equal(nativeDupSlugs.size, 3);
    await removePages(nativeIds);
  });
});
