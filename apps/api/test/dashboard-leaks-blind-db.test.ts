/** Blind release-164 adversarial tests. Run against an explicit disposable DB:
 * pnpm --filter @deft/api exec tsx --experimental-test-module-mocks --test \
 *   --test-concurrency=1 --test-force-exit test/dashboard-leaks-blind-db.test.ts
 * The builder's dashboard-and-defty-visibility-db.test.ts was not consulted.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, mock, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

// Exercise real SQL/FTS, without model/network dependencies.
mock.module(new URL('../src/lib/embed.ts', import.meta.url).href, {
  namedExports: { EMBED_DIMS: 1536, embed: async () => null, embedQuiet: async () => null },
});
after(async () => {
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

const target = processTestDatabaseUrl();
type Fixture = {
  c: pg.Client; org: string; viewer: string; author: string; shadow: string;
  employee: string; otherEmployee: string; otherShadow: string;
  open: string; private: string; public: string; archived: string; message: string;
  users: string[]; ctx: ToolContext;
};
type Page = {
  id: string; title: string; slug: string; content: string; summary: string;
};
type PageOptions = {
  scope?: 'org' | 'user' | 'space'; user?: string | null; space?: string;
  via?: string; employee?: string; origin?: string; citation?: boolean; type?: 'fact' | 'decision';
};

async function fixture(run: (f: Fixture) => Promise<void>) {
  assert.ok(target, 'matching explicit disposable DATABASE_URL and DEFT_TEST_DATABASE_URL required');
  const c = new pg.Client({ connectionString: target, connectionTimeoutMillis: 3000 });
  await c.connect();
  const viewer = randomUUID(), author = randomUUID(), shadow = randomUUID(), otherShadow = randomUUID();
  const employee = randomUUID();
  const f: Fixture = {
    c, org: randomUUID(), viewer, author, shadow, otherShadow, employee, otherEmployee: randomUUID(),
    open: randomUUID(), private: randomUUID(), public: randomUUID(), archived: randomUUID(), message: randomUUID(),
    users: [viewer, author, shadow, otherShadow],
    ctx: { org_id: '', employee_id: employee, employee_slug: employee, trust_level: 'standard' },
  };
  f.ctx.org_id = f.org;
  try {
    await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [f.org]);
    for (const id of f.users) {
      await c.query('INSERT INTO users(id,email,name,is_agent) VALUES($1,$1||\'@blind.test\',$1,$2)',
        [id, id === shadow || id === otherShadow]);
      await c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)",
        [randomUUID(), f.org, id]);
    }
    for (const [id, user] of [[employee, shadow], [f.otherEmployee, otherShadow]]) {
      await c.query(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,is_active,created_by)
        VALUES($1,$2,$3,$1,$1,'custom','Fixture','standard',true,true,$4)`, [id, f.org, user, author]);
    }
    for (const id of [f.open, f.private, f.public, f.archived]) {
      await c.query('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$1,$3,$4,$5)',
        [id, f.org, id === f.public ? 'public' : 'private', author, id === f.archived]);
    }
    for (const id of [viewer, shadow]) {
      for (const room of [f.open, f.archived]) await join(f, id, room);
    }
    await c.query('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)',
      [f.message, f.org, f.open, viewer, 'quartz beacon']);
    await run(f);
  } finally {
    try {
      for (const table of ['wiki_citations', 'wiki_pages', 'people_interactions', 'messages']) {
        await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [f.org]);
      }
      await c.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [f.org]);
      await c.query('DELETE FROM spaces WHERE org_id=$1', [f.org]);
      await c.query('DELETE FROM agent_employees WHERE org_id=$1', [f.org]);
      await c.query('DELETE FROM org_members WHERE org_id=$1', [f.org]);
      await c.query('DELETE FROM orgs WHERE id=$1', [f.org]);
      await c.query('DELETE FROM users WHERE id=ANY($1::text[])', [f.users]);
    } finally { await c.end(); }
  }
}

async function join(f: Fixture, user: string, space: string) {
  await f.c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, user]);
}
async function page(f: Fixture, opts: PageOptions = {}): Promise<Page> {
  const id = randomUUID();
  const p = { id, title: `Quartz Beacon SECRET ${id}`, slug: `quartz-beacon-${id}`,
    content: `PRIVATE-BODY-${id} quartz beacon`, summary: `PRIVATE-SUMMARY-${id}` };
  await f.c.query(`INSERT INTO wiki_pages(id,org_id,title,slug,content,summary,type,scope,user_id,space_id,
    created_via,agent_employee_id,origin_space_id,search_vector,confidence)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,to_tsvector('english','quartz beacon'),0.9)`,
  [id, f.org, p.title, p.slug, p.content, p.summary, opts.type ?? 'decision', opts.scope ?? 'org',
    opts.user === undefined ? f.author : opts.user, opts.space ?? null, opts.via ?? null,
    opts.employee ?? null, opts.origin ?? null]);
  if (opts.citation) await f.c.query(`INSERT INTO wiki_citations(id,org_id,page_id,source_type,source_id,source_space_id)
    VALUES($1,$2,$3,'message',$4,$5)`, [randomUUID(), f.org, id, f.message, f.open]);
  return p;
}
function absent(value: unknown, pages: Page[], fields: Array<keyof Page> = ['id', 'title', 'slug', 'content', 'summary']) {
  const serialized = JSON.stringify(value);
  for (const p of pages) for (const field of fields) {
    assert.ok(!serialized.includes(p[field]), `hidden ${field} leaked: ${p.id}`);
  }
}
async function dashboard(f: Fixture, path = '', claim: 'member' | 'guest' = 'member') {
  const { dashboardRoutes } = await import('../src/routes/dashboard.js');
  const app = new Hono<{ Variables: { user: { id: string; org_id: string; role: string; email: string } } }>();
  app.use('*', async (c, next) => {
    c.set('user', { id: f.viewer, org_id: f.org, role: claim, email: `${f.viewer}@blind.test` });
    await next();
  });
  app.route('/api/dashboard', dashboardRoutes);
  const response = await app.request(`/api/dashboard${path}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as {
    recent_decisions: Page[]; attention: Array<{ kind: string; title: string }>;
    activity: { spaces_active: string[] }; top_collaborators: Array<{ name: string }>;
  };
}
const check = (name: string, run: (f: Fixture) => Promise<void>) => test(name,
  { concurrency: false, skip: target ? false : 'explicit disposable database not configured' }, () => fixture(run));
const routed = ['email_knowledge_auto', 'app_integration_capture', 'app_integration_transfer'] as const;

for (const role of ['member', 'guest'] as const) {
  check(`dashboard ${role}: hidden newest decisions do not leak or crowd out org decisions`, async (f) => {
    await f.c.query('UPDATE org_members SET role=$1 WHERE org_id=$2 AND user_id=$3', [role, f.org, f.viewer]);
    const allowed = await page(f, role === 'guest' ? { origin: f.open } : {});
    await f.c.query("UPDATE wiki_pages SET updated_at=NOW()-INTERVAL '1 day' WHERE id=$1", [allowed.id]);
    const hidden = [await page(f, { scope: 'user' }),
      await page(f, { scope: 'space', space: f.private }), await page(f, { scope: 'space', space: f.public })];
    if (role === 'guest') hidden.push(await page(f));
    for (const via of routed) {
      for (const opts of [
        { scope: 'org' as const },
        { scope: 'space' as const, space: f.archived, user: f.viewer },
        { scope: 'space' as const, space: f.private, user: f.viewer },
      ]) hidden.push(await page(f, { ...opts, via }));
    }
    const body = await dashboard(f, '', role);
    absent(body, hidden);
    assert.deepEqual(body.recent_decisions.map(p => p.id), [allowed.id]);
    assert.deepEqual(body.attention.filter(a => a.kind === 'recent_decision').map(a => a.title), [allowed.title]);
  });
}

check('dashboard: only a reversed decision is marked, in the list and under Needs you', async (f) => {
  const [holds, reversed] = [await page(f), await page(f)];
  await f.c.query("UPDATE wiki_pages SET tags=ARRAY['pricing'] WHERE id=$1", [holds.id]);
  await f.c.query("UPDATE wiki_pages SET tags=ARRAY['pricing','reversed'] WHERE id=$1", [reversed.id]);
  const body = await dashboard(f) as unknown as Record<'recent_decisions' | 'attention', Array<Record<string, unknown>>>;
  for (const [rows, key] of [[body.recent_decisions, 'id'], [body.attention, 'wiki_page_id']] as const) {
    const row = (id: string) => rows.find((one) => one[key] === id)!;
    assert.equal(row(reversed.id).is_reversed, true);
    for (const added of ['is_reversed', 'tags', 'type']) assert.equal(added in row(holds.id), false, added);
  }
});

for (const via of routed) check(`dashboard ${via}: retained author loses access on removal and archive`, async (f) => {
  const allowed = await page(f);
  const p = await page(f, { scope: 'space', space: f.open, user: f.viewer, via });
  assert.ok((await dashboard(f)).recent_decisions.some(row => row.id === p.id));
  await f.c.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.open, f.viewer]);
  absent(await dashboard(f), [p]);
  await join(f, f.viewer, f.open);
  assert.ok((await dashboard(f)).recent_decisions.some(row => row.id === p.id));
  await f.c.query('UPDATE spaces SET is_archived=true WHERE id=$1', [f.open]);
  const archived = await dashboard(f);
  absent(archived, [p]);
  assert.ok(archived.recent_decisions.some(row => row.id === allowed.id));
});

check('insights: current membership and archive state beat recent posting history', async (f) => {
  for (const space of [f.private, f.archived]) {
    await f.c.query('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,\'recent\')',
      [randomUUID(), f.org, space, f.viewer]);
  }
  // A real join/leave transition, not just a missing membership fixture.
  await join(f, f.viewer, f.private);
  assert.ok((await dashboard(f, '/my-insights')).activity.spaces_active.includes(f.private));
  await f.c.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.private, f.viewer]);
  assert.deepEqual((await dashboard(f, '/my-insights')).activity.spaces_active, [f.open]);
});

check('insights: forged member claim cannot widen DB guest role or let hidden scores consume limit', async (f) => {
  await f.c.query("UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=$2", [f.org, f.viewer]);
  await join(f, f.author, f.open);
  const removed = randomUUID();
  for (let i = 0; i < 8; i++) {
    const id = i === 0 ? removed : randomUUID();
    f.users.push(id);
    await f.c.query('INSERT INTO users(id,email,name) VALUES($1,$1||\'@blind.test\',$1)', [id]);
    await f.c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',$4)",
      [randomUUID(), f.org, id, i !== 0]);
    if (i === 0) await join(f, id, f.open);
    await f.c.query(`INSERT INTO people_interactions(id,org_id,user_a_id,user_b_id,recency_weighted_score)
      VALUES($1,$2,$3,$4,$5)`, [randomUUID(), f.org, f.viewer, id, i === 0 ? 1000 : 100]);
  }
  await f.c.query(`INSERT INTO people_interactions(id,org_id,user_a_id,user_b_id,recency_weighted_score)
    VALUES($1,$2,$3,$4,1)`, [randomUUID(), f.org, f.author, f.viewer]);
  for (const claim of ['guest', 'member'] as const) {
    assert.deepEqual((await dashboard(f, '/my-insights', claim)).top_collaborators.map(p => p.name), [f.author]);
  }
  await f.c.query("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [f.org, f.viewer]);
  const member = await dashboard(f, '/my-insights');
  assert.equal(member.top_collaborators.length, 5);
  assert.ok(!member.top_collaborators.some(p => p.name === removed));
});

check('Defty: hidden targets behave exactly like missing targets for every lookup and write mode', async (f) => {
  const { resolvePendingActionTargets: resolve } = await import('../src/workers/handlers/agent-reply.js');
  const hidden = [await page(f, { scope: 'user' }), await page(f, { scope: 'space', space: f.private })];
  for (const via of routed) {
    hidden.push(await page(f, { scope: 'org', via }));
    hidden.push(await page(f, { scope: 'space', space: f.archived, user: f.viewer, via }));
    hidden.push(await page(f, { scope: 'space', space: f.private, user: f.viewer, via }));
  }
  for (const p of hidden) {
    for (const lookup of [{ slug: p.slug }, { title: p.title.toUpperCase() },
      // Matches candidateSlug, but deliberately differs from the stored title.
      { title: p.slug.replaceAll('-', ' ') }]) {
      for (const mode of ['create', 'update'] as const) for (const operation of ['append', 'replace'] as const) {
        const params = { ...lookup, content: 'Safe addition.', requested_wiki_write_mode: mode,
          requested_wiki_update_operation: operation };
        const action = { action: 'wiki_write', params };
        const before = await resolve(f.org, f.viewer, f.open, [action], 'Append Safe addition.');
        // Remove only this target to compare identical untrusted lookup input against real absence.
        await f.c.query('UPDATE wiki_pages SET is_deleted=true WHERE id=$1', [p.id]);
        let missing: Awaited<ReturnType<typeof resolve>>;
        try { missing = await resolve(f.org, f.viewer, f.open, [action], 'Append Safe addition.'); }
        finally { await f.c.query('UPDATE wiki_pages SET is_deleted=false WHERE id=$1', [p.id]); }
        assert.deepEqual(before, missing, `${mode}/${operation}/${JSON.stringify(lookup)}`);
        absent(before, [p], ['content', 'summary']);
        if ('slug' in lookup) absent(before, [p], ['title']);
        for (const proposed of before.actions) {
          assert.equal(proposed.params.wiki_write_mode, 'create');
          assert.equal(proposed.params.content, 'Safe addition.');
          assert.equal(proposed.params.resolved_wiki_page_id, undefined);
        }
      }
    }
    for (const action of ['link_decision_to_tasks', 'mark_decision_implemented']) {
      const run = (id: string) => resolve(f.org, f.viewer, f.open, [{ action, params: { decision_id: id, task_ids: [] } }]);
      const result = await run(p.id);
      assert.deepEqual(result, await run(randomUUID()));
      absent(result, [p]);
      assert.equal(result.actions.length, 0);
    }
  }
  const visible = await page(f);
  const update = await resolve(f.org, f.viewer, f.open, [{ action: 'wiki_write', params: {
    slug: visible.slug, content: 'Safe addition.', requested_wiki_write_mode: 'update', requested_wiki_update_operation: 'append',
  } }]);
  assert.equal(update.actions[0]?.params.resolved_wiki_page_id, visible.id);
  assert.ok(String(update.actions[0]?.params.content).includes(visible.content));
  for (const action of ['link_decision_to_tasks', 'mark_decision_implemented']) {
    const result = await resolve(f.org, f.viewer, f.open, [{ action, params: { decision_id: visible.id, task_ids: [] } }]);
    assert.equal(result.actions[0]?.params.resolved_decision_title, visible.title);
  }
});

function success(result: ToolResult): string {
  assert.ok(!result.isError, JSON.stringify(result));
  return JSON.stringify(result);
}

check('MCP: origin, citations and employee attribution never widen wiki audience', async (f) => {
  const { platformContext, _clearPlatformContextCache } = await import('../src/lib/mcp-tools/context.js');
  const { memoryRecall, memoryList } = await import('../src/lib/mcp-tools/memory.js');
  const { retrieveContext } = await import('../src/lib/retrieve-context.js');
  const common = { type: 'fact' as const, origin: f.open, citation: true, employee: f.employee };
  const org = await page(f, { type: 'fact', origin: f.open, citation: true });
  const own = await page(f, { ...common, scope: 'user', user: null, via: 'hermes_memory_sync' });
  const hidden = [
    await page(f, { ...common, scope: 'user' }),
    await page(f, { ...common, scope: 'space', space: f.private }),
    await page(f, { ...common, scope: 'user', user: null, employee: f.otherEmployee, via: 'hermes_memory_sync' }),
  ];
  // Isolate each lure too, so one relevance branch cannot mask another.
  for (const lure of [{ origin: f.open }, { citation: true }, { employee: f.employee }]) {
    for (const boundary of [{ scope: 'user' as const }, { scope: 'space' as const, space: f.private }]) {
      hidden.push(await page(f, { type: 'fact', ...boundary, ...lure }));
    }
  }
  for (const via of routed) for (const opts of [
    { scope: 'org' as const }, { scope: 'space' as const, space: f.archived, user: f.shadow },
    { scope: 'space' as const, space: f.private, user: f.shadow },
    { scope: 'user' as const, user: null },
  ]) hidden.push(await page(f, { ...common, ...opts, via }));
  const args = { caller_employee_slug: f.employee };
  const listed = success(await memoryList({ ...args, limit: 100 }, f.ctx));
  absent(listed, hidden);
  for (const p of [org, own]) assert.ok(listed.includes(p.title), 'positive list control');
  for (const query of ['quartz beacon', 'quartz beacons']) {
    for (const scope of ['own', 'org', 'all'] as const) for (const space_id of [undefined, f.open]) {
      for (const include_org of [false, true]) {
        // Plural 'beacons' hits FTS stemming while the direct substring branch misses.
        const recalled = success(await memoryRecall({ ...args, scope, space_id, include_org, query, limit: 25 }, f.ctx));
        absent(recalled, hidden);
        if (scope !== 'own') assert.ok(recalled.includes(org.title), 'org recall positive control');
        if (scope !== 'org') assert.ok(recalled.includes(own.title), 'own recall positive control');
      }
    }
  }
  const noSpaceMessage = randomUUID();
  await f.c.query('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,\'quartz beacon\')',
    [noSpaceMessage, f.org, f.open, f.shadow]);
  for (const query of [false, true]) for (const space of [false, true]) {
    _clearPlatformContextCache();
    const result = success(await platformContext({ ...args, trigger: {
      kind: 'blind-test', ...(space ? { space_id: f.open } : {}),
      ...(query ? { triggering_message_id: noSpaceMessage } : {}),
    } }, f.ctx));
    absent(result, hidden);
    for (const p of [org, own]) assert.ok(result.includes(p.title), `context positive control query=${query} space=${space}`);
  }
  const human = await retrieveContext({ query: 'quartz beacon', org_id: f.org, user_id: f.viewer,
    agent_employee_id: f.employee, types: ['wiki'], hybrid: false, limit: 50 });
  absent(human, [own, ...hidden]);
  assert.ok(human.some(p => p.source_id === org.id), 'human retrieval positive control');
});
