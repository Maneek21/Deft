// A decision that was taken back keeps its confidence. Whatever puts pages in order has what holds now first, and
// whatever an agent or an answer is made from says that the decision was reversed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { retrieveContext } from '../src/lib/retrieve-context.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const ana = randomUUID();
const scout = randomUUID();
const employeeId = randomUUID();
const teamId = randomUUID();
/** Reversed, at 100%, and the page changed last. */
const old = { id: randomUUID(), slug: `ferry-monday-${orgId}`, title: 'The ferry leaves on Monday' };
/** What holds now, at 60%. */
const current = { id: randomUUID(), slug: `ferry-thursday-${orgId}`, title: 'The ferry leaves on Thursday' };
const both = [old.id, current.id];
let client: pg.Client;
let app: Hono;
const q = (text: string, values: unknown[] = []) => client.query(text, values);
const get = async (path: string) => {
  const response = await app.request(path);
  assert.equal(response.status, 200);
  return response;
};
const employee = { org_id: orgId, employee_id: employeeId, employee_slug: 'scout', trust_level: 'standard' } as const;
const person = { org_id: orgId, user_id: ana, role: 'member' as const, scopes: ['read:workspace', 'read:wiki'] };
const said = (result: { content: Array<{ text?: string }>; isError?: boolean }) => {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text!);
};
const near = (value: number, expected: number) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} is ${expected}`);

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Ferry office', `ferry-${orgId}`]);
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@example.test','Ana Reyes','human',false),($2,$2||'@example.test','Scout','agent',true)", [ana, scout]);
  for (const id of [ana, scout]) await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,is_active,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Help.','standard',true,true,$5)`, [employeeId, orgId, scout, `scout-${orgId}`, ana]);
  const page = (id: string, slug: string, title: string, type: string, confidence: number, tags: string[], hours: number) => q(
    `INSERT INTO wiki_pages(id,org_id,scope,type,title,slug,summary,content,confidence,tags,created_via,updated_at)
     VALUES($1,$2,'org',$3,$4,$5,NULL,$6,$7,$8,'manual',now() - $9 * interval '1 hour')`, [id, orgId, type, title, slug, `${title}.`, confidence, tags, hours]);
  await page(old.id, old.slug, old.title, 'decision', 1, ['harbour', 'reversed'], 0);
  await page(current.id, current.slug, current.title, 'decision', 0.6, ['harbour'], 5);
  // As many others as the map draws at least, each less sure than the reversed decision was.
  for (let i = 0; i < 24; i += 1) await page(randomUUID(), `pier-${i}-${orgId}`, `Pier number ${i}`, 'fact', 0.7, [], 10 + i);
  await q("INSERT INTO teams(id,org_id,name,handle,visibility,lead_user_id,created_by) VALUES($1,$2,'Harbour',$3,'org',$4,$4)", [teamId, orgId, `harbour-${orgId.slice(0, 8)}`, ana]);
  for (const id of [ana, scout]) await q("INSERT INTO team_members(id,org_id,team_id,user_id,role) VALUES($1,$2,$3,$4,'member')", [randomUUID(), orgId, teamId, id]);
  for (const { id, title } of [old, current]) {
    await q("INSERT INTO team_resources(id,org_id,team_id,resource_type,resource_id,label,created_by) VALUES($1,$2,$3,'wiki_page',$4,$5,$6)", [randomUUID(), orgId, teamId, id, title, ana]);
  }
  const { wikiRoutes } = await import('../src/routes/wiki.js');
  const { decisionRoutes } = await import('../src/routes/decisions.js');
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: ana, org_id: orgId, role: 'member', email: `${ana}@example.test` } as any);
    await next();
  });
  app.route('/api/wiki', wikiRoutes);
  app.route('/api/decisions', decisionRoutes);
});

after(async () => {
  if (client) {
    for (const table of ['team_resources', 'team_members', 'teams', 'wiki_ops_log', 'wiki_pages', 'agent_employees', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[ana, scout]]);
    await client.end();
  }
  await closeDb();
});

test('the search, the export and the map have what holds now first', { skip }, async () => {
  // Both titles match alike, so the confidence decides.
  const search = await (await get('/api/wiki?q=ferry%20leaves')).json();
  assert.equal(search.search_mode, 'full_text');
  assert.deepEqual(search.pages.map((page: any) => page.id), [current.id, old.id]);
  near(search.pages[1].confidence, 1);

  const map = await (await get('/api/wiki/graph?limit=25')).json();
  assert.equal(map.total, 26);
  assert.equal(map.nodes.length, 25);
  assert.equal(map.nodes.some((node: any) => node.id === old.id), false, 'the one page over the limit is the reversed decision');

  const { pages } = await (await get('/api/wiki/export')).json();
  assert.equal(pages.at(-1).id, old.id);
  const text = await (await get('/api/wiki/export?format=md')).text();
  assert.match(text, /# The ferry leaves on Monday\n\n> Type: decision \(reversed\) \|/);
  assert.match(text, /# The ferry leaves on Thursday\n\n> Type: decision \|/);
});

test('decisions found without a hit in the full text have what holds now first', { skip }, async () => {
  // No page has all of these words, so the full text finds none and the words are counted.
  const hits = await retrieveContext({ query: 'ferry leaves harbour timetable', org_id: orgId, user_id: ana, types: ['decisions'], limit: 10, hybrid: false });
  assert.deepEqual(hits.map((hit) => [hit.source_id, hit.metadata?.retrieval, hit.metadata?.is_reversed]), [
    [current.id, 'text_fallback', undefined], [old.id, 'text_fallback', true],
  ]);
  assert.ok(hits[0]!.score > hits[1]!.score, 'also beside pages, notes and tasks');
});

test('an agent is told which decision was reversed, in its lists, its search and its team', { skip }, async () => {
  const { memoryList, memoryRecall } = await import('../src/lib/mcp-tools/memory.js');
  const { teamContext } = await import('../src/lib/mcp-tools/team-context.js');
  const { platformContext } = await import('../src/lib/mcp-tools/context.js');
  const told = (rows: any[]) => {
    const of = (page: { slug: string }) => rows.find((row) => row.slug === page.slug);
    assert.equal(of(old).is_reversed, true);
    assert.ok(of(old).confidence <= 0.2 + 1e-6, 'nothing leans on it');
    assert.equal(of(current).is_reversed, false);
  };

  const listed = said(await memoryList({ caller_employee_slug: 'scout', limit: 100 }, employee as any));
  told(listed);
  assert.equal(listed[0].slug, old.slug, 'this list is by the last change');
  assert.equal('is_reversed' in listed.find((row: any) => row.type === 'fact'), false, 'only a decision says so');

  const recalled = said(await memoryRecall({ caller_employee_slug: 'scout', query: 'ferry leaves' }, employee as any));
  told(recalled);
  assert.deepEqual(recalled.map((row: any) => row.slug), [current.slug, old.slug]);

  const team = said(await teamContext({ caller_employee_slug: 'scout', team_id: teamId } as any, employee as any));
  told(team.resources.map((resource: any) => resource.metadata));

  const packet = said(await platformContext({ caller_employee_slug: 'scout' } as any, employee as any));
  assert.equal(packet.relevant_wiki_snippets.some((row: any) => row.slug === old.slug), false, 'five surer pages come first');
});

test('a person asking through their own tools, and Defty, are told too', { skip }, async () => {
  const { humanMemoryList } = await import('../src/lib/mcp-tools/human/domains/knowledge.js');
  const { humanFetch, humanSearch } = await import('../src/lib/mcp-tools/human/domains/search.js');
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const listed = said(await humanMemoryList({ limit: 100 }, person));
  const found = said(await humanSearch({ query: 'ferry leaves' }, person));
  const searched = (await executeToolCall('wiki_search', { query: 'ferry leaves' }, orgId, ana)).result as any;
  for (const [page, reversed] of [[old, true], [current, false]] as const) {
    assert.equal(listed.find((row: any) => row.slug === page.slug).is_reversed, reversed, 'memory_list');
    assert.equal(found.find((row: any) => row.id === `wiki:${page.slug}`).is_reversed, reversed, 'search');
    assert.equal(said(await humanFetch({ id: `wiki:${page.slug}` }, person)).is_reversed, reversed, 'fetch');
    assert.equal(searched.pages.find((row: any) => row.id === page.id).is_reversed, reversed, 'wiki_search');
  }
});

test('an answer is made from sources that say what was reversed', { skip }, async () => {
  const { buildKnowledgeAnswerContext } = await import('../src/lib/knowledge-answer-context.js');
  const asked = await app.request('/api/wiki/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'ferry leaves' }) });
  const { sources } = await asked.json() as any;
  const of = (id: string) => sources.find((source: any) => source.source_id === id);
  assert.deepEqual(both.map((id) => of(id).is_reversed), [true, false]);
  const { text } = buildKnowledgeAnswerContext(both.map((id) => ({ ...of(id), content: 'x' })));
  assert.equal(text.match(/This decision was reversed: it no longer holds\./g)?.length, 1);
});

test('decision listing validates page and limit bounds and preserves filters', { skip }, async () => {
  const d1 = randomUUID(), d2 = randomUUID(), d3 = randomUUID();
  const extraIds = [d1, d2, d3];
  try {
    for (const [index, id] of extraIds.entries()) {
      await q(
        `INSERT INTO wiki_pages(id,org_id,scope,type,title,slug,summary,content,confidence,tags,created_via,created_at,updated_at)
         VALUES($1,$2,'org','decision',$3,$4,NULL,$5,0.8,$6,'manual',now() + $7 * interval '1 minute',now() + $7 * interval '1 minute')`,
        [id, orgId, `Berth schedule ${index + 1}`, `berth-${index + 1}-${orgId}`, `Berth note ${index + 1}.`, ['harbour'], 10 + index],
      );
    }

    for (const path of ['/api/decisions', '/api/decisions?page=&limit=']) {
      const res = await (await get(path)).json() as any;
      assert.equal(res.page, 1, path);
      assert.equal(res.limit, 20, path);
      assert.equal(res.decisions.length, 5, path);
    }

    const page1 = await (await get('/api/decisions?query=Berth%20schedule&page=1&limit=2')).json() as any;
    assert.equal(page1.page, 1);
    assert.equal(page1.limit, 2);
    assert.deepEqual(page1.decisions.map((d: any) => d.id), [d3, d2]);

    const page2 = await (await get('/api/decisions?query=Berth%20schedule&page=2&limit=2')).json() as any;
    assert.equal(page2.page, 2);
    assert.equal(page2.limit, 2);
    assert.deepEqual(page2.decisions.map((d: any) => d.id), [d1]);

    const page3 = await (await get('/api/decisions?query=Berth%20schedule&page=3&limit=2')).json() as any;
    assert.equal(page3.page, 3);
    assert.equal(page3.limit, 2);
    assert.equal(page3.decisions.length, 0);

    const maxLimit = await (await get('/api/decisions?limit=100')).json() as any;
    assert.equal(maxLimit.page, 1);
    assert.equal(maxLimit.limit, 100);
    assert.equal(maxLimit.decisions.length, 5);

    const maxPage = await (await get('/api/decisions?page=21474837&limit=100')).json() as any;
    assert.equal(maxPage.page, 21_474_837);
    assert.equal(maxPage.limit, 100);
    assert.equal(maxPage.decisions.length, 0);

    const filtered = await (await get('/api/decisions?query=ferry%20leaves')).json() as any;
    assert.deepEqual(
      new Set(filtered.decisions.map((d: any) => d.id)),
      new Set([old.id, current.id]),
    );
    assert.equal(filtered.decisions.find((d: any) => d.id === old.id)?.is_reversed, true);
    assert.equal(filtered.decisions.find((d: any) => d.id === current.id)?.is_reversed, false);

    const emptySpace = await (await get(`/api/decisions?space_id=${randomUUID()}`)).json() as any;
    assert.equal(emptySpace.decisions.length, 0);

    for (const badQuery of [
      'page=0',
      'page=-1',
      'page=abc',
      'page=2junk',
      'page=1.5',
      'page=1e2',
      'page=21474838',
      'page=999999999',
      'page=999999999999999999999',
      'limit=0',
      'limit=-5',
      'limit=abc',
      'limit=2junk',
      'limit=1.5',
      'limit=1e2',
      'limit=101',
      'limit=999999999999999999999',
    ]) {
      const res = await app.request(`/api/decisions?${badQuery}`);
      assert.equal(res.status, 400, badQuery);
      const body = await res.json() as { error: string; code: string };
      assert.equal(body.code, 'VALIDATION_ERROR', badQuery);
      assert.ok(body.error.length > 0, badQuery);
    }
  } finally {
    await q('DELETE FROM wiki_pages WHERE org_id = $1 AND id = ANY($2::text[])', [orgId, extraIds]);
  }
});
