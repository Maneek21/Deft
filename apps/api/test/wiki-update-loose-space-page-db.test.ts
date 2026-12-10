// MCP wiki_update on a space page with no space set: the page belongs to
// whoever wrote it (the employee, or the user it acts as), as such a page is
// read (lib/wiki-visibility.ts). Another employee gets the answer a page that
// does not exist gets: when proposing, when an update runs at once, and when
// an approved proposal runs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const person = randomUUID();
const scout = { employee: randomUUID(), user: randomUUID(), name: 'Scout' };
const pilot = { employee: randomUUID(), user: randomUUID(), name: 'Pilot' };
let client: pg.Client | undefined;
let seeded = false;
const q = (text: string, values: unknown[] = []) => client!.query(text, values);
const ctxOf = (who: typeof scout, trust: 'conservative' | 'autonomous'): ToolContext =>
  ({ org_id: orgId, employee_id: who.employee, employee_slug: `${who.name.toLowerCase()}-${who.employee}`, trust_level: trust });
const text = (result: ToolResult) => result.content.map((c) => c.text).join('');

async function loosePage(writer: 'scout' | 'person') {
  const id = randomUUID();
  const slug = `loose-space-page-${id}`;
  const content = `Dock rota ${id}.`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,agent_employee_id,type,title,slug,content,created_via)
    VALUES($1,$2,'space',NULL,$3,$4,'fact',$5,$6,$7,'manual')`,
  [id, orgId, writer === 'scout' ? scout.user : person, writer === 'scout' ? scout.employee : null, `Dock rota ${id.slice(0, 8)}`, slug, content]);
  return { id, slug, content };
}
async function current(id: string) {
  return (await q('SELECT content, version FROM wiki_pages WHERE id=$1', [id])).rows[0] as { content: string; version: number };
}
async function queued(employee: string) {
  return (await q("SELECT count(*)::int AS n FROM agent_actions WHERE org_id=$1 AND agent_employee_id=$2 AND action='wiki_update'", [orgId, employee])).rows[0].n as number;
}
/** An approved proposal as an earlier release could have queued it. */
async function approvedProposal(who: typeof scout, target: { id: string; slug: string }, content: string) {
  const id = randomUUID();
  const args = { caller_employee_slug: ctxOf(who, 'conservative').employee_slug, slug: target.slug, patch: { content } };
  await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,source,action,params,approval_tier,approval_status,approved_at,before_state)
    VALUES($1,$2,$3,$4,'mcp','wiki_update',$5::jsonb,'quick','approved',now(),$6::jsonb)`,
  [id, orgId, who.user, who.employee, JSON.stringify(args),
    JSON.stringify({ wiki_proposal_target: { v: 1, mode: 'update', slug: target.slug, page_id: target.id, revision: 'frozen-before-the-change' } })]);
  return { id, args };
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Loose space page', `loose-space-page-${orgId}`]);
  seeded = true;
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Rhea Lund','human',false)", [person, `${person}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, person]);
  for (const who of [scout, pilot]) {
    await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,$3,'agent',true,$4)", [who.user, `${who.user}@example.test`, who.name, who.employee]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, who.user]);
    await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
      VALUES($1,$2,$3,$4,$5,'custom','Made-up agent.','conservative',true,true,'custom_mcp',$6)`,
    [who.employee, orgId, who.user, who.name, `${who.name.toLowerCase()}-${who.employee}`, person]);
  }
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM action_receipts WHERE org_id=$1', [orgId]);
    for (const table of ['wiki_ops_log', 'wiki_page_versions']) {
      await q(`DELETE FROM ${table} WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=$1)`, [orgId]);
    }
    for (const table of ['agent_actions', 'wiki_pages', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await q('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[person, scout.user, pilot.user]]);
  }
  await client?.end();
  await closeDb();
});

test('another employee proposing an update to a space page with no space gets the not-found answer, and nothing is queued', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { wikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const missing = await wikiUpdate({ caller_employee_slug: 'pilot', slug: `loose-space-page-missing-${randomUUID()}`, patch: { content: 'x' } }, ctxOf(pilot, 'conservative'));
  assert.equal(missing.isError, true);
  for (const writer of ['scout', 'person'] as const) {
    const page = await loosePage(writer);
    const result = await wikiUpdate({ caller_employee_slug: 'pilot', slug: page.slug, patch: { content: 'Changed by another employee.' } }, ctxOf(pilot, 'conservative'));
    assert.equal(result.isError, true, `${writer}'s page: ${text(result)}`);
    assert.equal(text(result), text(missing), `${writer}'s page reads as a missing page`);
    assert.deepEqual(result.structuredContent, missing.structuredContent);
    assert.deepEqual(await current(page.id), { content: page.content, version: 1 });
  }
  assert.equal(await queued(pilot.employee), 0, 'nothing is queued for approval');
});

test('another employee whose update runs at once gets the not-found answer, and the page is unchanged', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { wikiUpdate, executeWikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const missing = await executeWikiUpdate({ caller_employee_slug: 'pilot', slug: `loose-space-page-missing-${randomUUID()}`, patch: { content: 'x' } }, ctxOf(pilot, 'autonomous'));
  assert.equal(missing.isError, true);
  for (const writer of ['scout', 'person'] as const) {
    const page = await loosePage(writer);
    for (const run of [
      () => executeWikiUpdate({ caller_employee_slug: 'pilot', slug: page.slug, patch: { content: 'Changed at once by another employee.' } }, ctxOf(pilot, 'autonomous')),
      () => wikiUpdate({ caller_employee_slug: 'pilot', slug: page.slug, patch: { content: 'Changed at once by another employee.' } }, ctxOf(pilot, 'autonomous')),
    ]) {
      const result = await run();
      assert.equal(result.isError, true, `${writer}'s page: ${text(result)}`);
      assert.equal(text(result), text(missing), `${writer}'s page reads as a missing page`);
    }
    assert.deepEqual(await current(page.id), { content: page.content, version: 1 });
  }
});

test('an approved proposal by another employee is refused as unavailable when it runs, as for a deleted page', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { executeWikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const gone = await loosePage('scout');
  const goneProposal = await approvedProposal(pilot, gone, 'Changed after approval.');
  await q('UPDATE wiki_pages SET is_deleted=true WHERE id=$1', [gone.id]);
  const deleted = await executeWikiUpdate(goneProposal.args, ctxOf(pilot, 'conservative'), { actionId: goneProposal.id, skipReceipt: true });
  assert.equal(deleted.isError, true);
  for (const writer of ['scout', 'person'] as const) {
    const page = await loosePage(writer);
    const proposal = await approvedProposal(pilot, page, 'Changed after approval.');
    const result = await executeWikiUpdate(proposal.args, ctxOf(pilot, 'conservative'), { actionId: proposal.id, skipReceipt: true });
    assert.equal(result.isError, true, `${writer}'s page: ${text(result)}`);
    assert.equal(text(result), text(deleted), `${writer}'s page reads as a deleted page`);
    assert.deepEqual(await current(page.id), { content: page.content, version: 1 });
  }
});

test('the employee that wrote a space page with no space still proposes and makes updates to it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { wikiUpdate, executeWikiUpdate } = await import('../src/lib/mcp-tools/wiki-create.js');
  const page = await loosePage('scout');
  const before = await queued(scout.employee);
  const proposed = await wikiUpdate({ caller_employee_slug: 'scout', slug: page.slug, patch: { content: 'Proposed by its writer.' } }, ctxOf(scout, 'conservative'));
  assert.ok(!proposed.isError, text(proposed));
  assert.equal(await queued(scout.employee), before + 1, 'the proposal waits for approval');
  const done = await executeWikiUpdate({ caller_employee_slug: 'scout', slug: page.slug, patch: { content: 'Updated by its writer.' } }, ctxOf(scout, 'autonomous'));
  assert.ok(!done.isError, text(done));
  assert.equal((await current(page.id)).content, 'Updated by its writer.');
});
