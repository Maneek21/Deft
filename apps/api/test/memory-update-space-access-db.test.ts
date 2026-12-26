// MCP memory_update reaches a space page only through its space, as reading
// it does: an agent employee that is not in a private space (never joined,
// or removed) gets the same answer as for a page that does not exist, from
// the handler (before anything is queued) and from the executor that an
// approved promotion runs later. A space page with no space stays its own
// writer's. The employee's own memory is unchanged. A change to an org page,
// whoever wrote it, follows the approval rule wiki_update has.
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
const room = randomUUID();
const openRoom = randomUUID();
const archivedRoom = randomUUID();
const person = randomUUID();
// An agent employee (Scout) and the user it acts as.
const scout = { employee: randomUUID(), user: randomUUID() };
// Another agent employee (Tern) whose pages Scout meets.
const tern = { employee: randomUUID(), user: randomUUID() };
let client: pg.Client | undefined;
let seeded = false;
const q = (text: string, values: unknown[] = []) => client!.query(text, values);
const ctx = (trust: ToolContext['trust_level'] = 'conservative'): ToolContext =>
  ({ org_id: orgId, employee_id: scout.employee, employee_slug: `scout-${scout.employee}`, trust_level: trust });

async function page(opts: { scope: 'space' | 'user' | 'org'; spaceId: string | null; byScout?: boolean }) {
  const id = randomUUID();
  const slug = `memory-update-space-${id}`;
  const content = `Berth notes ${id}.`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,agent_employee_id,type,title,slug,content,created_via)
    VALUES($1,$2,$3,$4,$5,$6,'fact',$7,$8,$9,'manual')`,
  [id, orgId, opts.scope, opts.spaceId, opts.byScout ? scout.user : person, opts.byScout ? scout.employee : null, `Berth notes ${id.slice(0, 8)}`, slug, content]);
  return { id, slug, content };
}
async function current(id: string) {
  return (await q('SELECT content, scope, version FROM wiki_pages WHERE id=$1', [id])).rows[0] as { content: string; scope: string; version: number };
}
async function queuedFor(slug: string) {
  return (await q("SELECT count(*)::int AS n FROM agent_actions WHERE org_id=$1 AND action='memory_update' AND approval_status='pending' AND params->>'slug'=$2", [orgId, slug])).rows[0].n as number;
}
const text = (result: ToolResult) => result.content.map((c) => c.text).join('');
async function joinRoom(spaceId: string) {
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [randomUUID(), spaceId, scout.user]);
}
async function leaveRoom(spaceId: string) {
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [spaceId, scout.user]);
}
/** What a page that does not exist gets, with its slug taken out. */
async function notFoundText() {
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const missing = `memory-update-space-missing-${randomUUID()}`;
  const result = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: missing, patch: { body: 'x' } }, ctx());
  assert.equal(result.isError, true);
  return text(result).replace(missing, '<slug>');
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Memory update space access', `memory-update-space-${orgId}`]);
  seeded = true;
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Rhea Lund','human',false)", [person, `${person}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, person]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Berth room','private',$3)", [room, orgId, person]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Open berth room','public',$3)", [openRoom, orgId, person]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,'Old berth room','private',$3,true)", [archivedRoom, orgId, person]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, person]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Scout','agent',true,$3)", [scout.user, `${scout.user}@example.test`, scout.employee]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, scout.user]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Scout',$4,'custom','Made-up agent.','conservative',true,true,'custom_mcp',$5)`, [scout.employee, orgId, scout.user, `scout-${scout.employee}`, person]);
  await q("INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,'Tern','agent',true,$3)", [tern.user, `${tern.user}@example.test`, tern.employee]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, tern.user]);
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Tern',$4,'custom','Made-up agent.','conservative',true,true,'custom_mcp',$5)`, [tern.employee, orgId, tern.user, `tern-${tern.employee}`, person]);
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM action_receipts WHERE org_id=$1', [orgId]);
    await q('DELETE FROM agent_actions WHERE org_id=$1', [orgId]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [[room, openRoom, archivedRoom]]);
    for (const table of ['wiki_ops_log', 'wiki_pages', 'spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await q('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[person, scout.user, tern.user]]);
  }
  await client?.end();
  await closeDb();
});

test('an employee in the space updates its space pages, its own and a person\'s', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  await joinRoom(room);
  try {
    for (const target of [await page({ scope: 'space', spaceId: room }), await page({ scope: 'space', spaceId: room, byScout: true })]) {
      const result = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch: { body: `Updated in the room ${target.id}.` } }, ctx());
      assert.ok(!result.isError, text(result));
      assert.equal((await current(target.id)).content, `Updated in the room ${target.id}.`);
    }
  } finally {
    await leaveRoom(room);
  }
});

test('an employee that never joined a private space gets not-found for a page there, and nothing changes or is queued', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const expected = await notFoundText();
  const target = await page({ scope: 'space', spaceId: room });
  for (const patch of [{ body: 'Changed from outside.' }, { title: 'Renamed from outside' }, { scope: 'org' as const }, { body: 'Promoted from outside.', scope: 'org' as const }]) {
    const result = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch }, ctx());
    assert.equal(result.isError, true, `${JSON.stringify(patch)}: ${text(result)}`);
    assert.equal(text(result).replace(target.slug, '<slug>'), expected, 'reads the same as a page that does not exist');
  }
  assert.deepEqual(await current(target.id), { content: target.content, scope: 'space', version: 1 });
  assert.equal(await queuedFor(target.slug), 0, 'no promotion is queued');
});

test('an employee removed from the space loses its own space page there, until it is back', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const expected = await notFoundText();
  const own = await page({ scope: 'space', spaceId: room, byScout: true });
  await joinRoom(room);
  await leaveRoom(room);
  const refused = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: own.slug, patch: { body: 'Changed after leaving.' } }, ctx());
  assert.equal(refused.isError, true);
  assert.equal(text(refused).replace(own.slug, '<slug>'), expected);
  assert.equal((await current(own.id)).content, own.content);
  await joinRoom(room);
  try {
    const back = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: own.slug, patch: { body: 'Changed after coming back.' } }, ctx());
    assert.ok(!back.isError, text(back));
    assert.equal((await current(own.id)).content, 'Changed after coming back.');
  } finally {
    await leaveRoom(room);
  }
});

test('a promotion queued while in the space is refused when it runs after the employee left', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate, executeMemoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const expected = await notFoundText();
  const target = await page({ scope: 'space', spaceId: room });
  await joinRoom(room);
  const queued = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch: { body: 'Promoted.', scope: 'org' } }, ctx());
  assert.ok(!queued.isError, text(queued));
  assert.equal(await queuedFor(target.slug), 1, 'a conservative employee\'s promotion waits for approval');
  const [row] = (await q("SELECT params FROM agent_actions WHERE org_id=$1 AND action='memory_update' AND params->>'slug'=$2", [orgId, target.slug])).rows;
  await leaveRoom(room);
  // The approval resolver runs the stored params through executeMemoryUpdate.
  const ran = await executeMemoryUpdate(row.params, ctx(), { skipReceipt: true });
  assert.equal(ran.isError, true);
  assert.equal(text(ran).replace(target.slug, '<slug>'), expected);
  assert.deepEqual(await current(target.id), { content: target.content, scope: 'space', version: 1 });
});

test('a space page with no space is its own writer\'s: the employee updates its own, not a person\'s', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const expected = await notFoundText();
  const own = await page({ scope: 'space', spaceId: null, byScout: true });
  const theirs = await page({ scope: 'space', spaceId: null });
  const ok = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: own.slug, patch: { body: 'Own loose page updated.' } }, ctx());
  assert.ok(!ok.isError, text(ok));
  assert.equal((await current(own.id)).content, 'Own loose page updated.');
  const refused = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: theirs.slug, patch: { body: 'Changed.' } }, ctx());
  assert.equal(refused.isError, true);
  assert.equal(text(refused).replace(theirs.slug, '<slug>'), expected);
  assert.equal((await current(theirs.id)).content, theirs.content);
});

test('a public space is open to the employee as the space is; an archived space is not', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const expected = await notFoundText();
  const open = await page({ scope: 'space', spaceId: openRoom });
  const done = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: open.slug, patch: { body: 'Updated in the open room.' } }, ctx());
  assert.ok(!done.isError, text(done));
  const archived = await page({ scope: 'space', spaceId: archivedRoom, byScout: true });
  await joinRoom(archivedRoom);
  try {
    const refused = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: archived.slug, patch: { body: 'Changed in the old room.' } }, ctx());
    assert.equal(refused.isError, true);
    assert.equal(text(refused).replace(archived.slug, '<slug>'), expected);
    assert.equal((await current(archived.id)).content, archived.content);
  } finally {
    await leaveRoom(archivedRoom);
  }
});

test('a page moved to a space the employee is not in while the update runs is refused, and the update does not land', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const expected = await notFoundText();
  const customs = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Customs room','private',$3)", [customs, orgId, person]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), customs, person]);
  const target = await page({ scope: 'space', spaceId: room, byScout: true });
  await joinRoom(room);
  const mover = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await mover.connect();
  try {
    // A person moves the page to the customs room; the move has not committed
    // when the update starts, so the update must wait for it and check the
    // space the page ends up in.
    await mover.query('BEGIN');
    await mover.query('UPDATE wiki_pages SET space_id=$1, updated_at=now() WHERE id=$2', [customs, target.id]);
    const moverPid = (await mover.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const running = memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch: { body: 'Changed while the page moved.' } }, ctx());
    // Commit once the update is held up by the move, not after a guessed delay.
    const deadline = Date.now() + 15_000;
    for (;;) {
      const waiting = (await q('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [moverPid])).rows[0].n as number;
      if (waiting > 0) break;
      assert.ok(Date.now() < deadline, 'the update never waited for the move');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await mover.query('COMMIT');
    const result = await running;
    assert.equal(result.isError, true, text(result));
    assert.equal(text(result).replace(target.slug, '<slug>'), expected, 'reads the same as a page that does not exist');
    const [row] = (await q('SELECT content, space_id, version FROM wiki_pages WHERE id=$1', [target.id])).rows;
    assert.deepEqual(row, { content: target.content, space_id: customs, version: 1 });
  } finally {
    await mover.query('ROLLBACK').catch(() => undefined);
    await mover.end();
    await leaveRoom(room);
    await q('DELETE FROM space_members WHERE space_id=$1', [customs]);
  }
});

test('a removal from the space that starts while the update runs waits for it, and neither side fails', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const target = await page({ scope: 'space', spaceId: room, byScout: true });
  await joinRoom(room);
  const remover = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await remover.connect();
  try {
    // A removal holds the membership row first (Postgres locks the row before
    // the space_members trigger runs), then the trigger asks for the space row.
    await remover.query('BEGIN');
    await remover.query('SELECT id FROM space_members WHERE space_id=$1 AND user_id=$2 FOR UPDATE', [room, scout.user]);
    const removerPid = (await remover.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    let settled = false;
    const running = memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch: { body: 'Changed while a removal started.' } }, ctx())
      .finally(() => { settled = true; });
    // Go on once the update has finished, or is held up by the removal.
    const deadline = Date.now() + 15_000;
    while (!settled) {
      const waiting = (await q('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [removerPid])).rows[0].n as number;
      if (waiting > 0) break;
      assert.ok(Date.now() < deadline, 'the update neither finished nor waited');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const removal = remover.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, scout.user]);
    const result = await running;
    await removal;
    await remover.query('COMMIT');
    assert.ok(!result.isError, `the update is not aborted: ${text(result)}`);
    assert.equal((await current(target.id)).content, 'Changed while a removal started.');
    assert.equal((await q('SELECT count(*)::int AS n FROM space_members WHERE space_id=$1 AND user_id=$2', [room, scout.user])).rows[0].n, 0, 'the removal went through');
  } finally {
    await remover.query('ROLLBACK').catch(() => undefined);
    await remover.end();
    await leaveRoom(room);
  }
});

test('the employee\'s own memory and org pages are unchanged by the space rule', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const memory = await page({ scope: 'user', spaceId: null, byScout: true });
  const org = await page({ scope: 'org', spaceId: null });
  // A conservative employee's own memory changes at once; a workspace-wide page is gated (below), so it is tried at standard.
  for (const [target, trust] of [[memory, 'conservative'], [org, 'standard']] as const) {
    const result = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch: { body: `Kept working ${target.id}.` } }, ctx(trust));
    assert.ok(!result.isError, text(result));
    assert.equal((await current(target.id)).content, `Kept working ${target.id}.`);
  }
});

test('a change to a workspace-wide page waits for approval as wiki_update does, whoever wrote the page, and lands once approved', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate, executeMemoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  // Written by a person, by Scout itself, and by Tern (agent_employee_id is kept for audit).
  const ternsPage = { id: randomUUID(), slug: `memory-update-space-tern-org-${randomUUID()}`, content: 'Rota as Tern wrote it.' };
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,agent_employee_id,type,title,slug,content,created_via)
    VALUES($1,$2,'org',NULL,$3,$4,'fact','Berth shift rota',$5,$6,'manual')`,
  [ternsPage.id, orgId, tern.user, tern.employee, ternsPage.slug, ternsPage.content]);
  for (const target of [await page({ scope: 'org', spaceId: null }), await page({ scope: 'org', spaceId: null, byScout: true }), ternsPage]) {
    const proposed = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch: { body: `Proposed for ${target.id}.` } }, ctx());
    assert.ok(!proposed.isError, text(proposed));
    assert.match(text(proposed), /approval/);
    assert.deepEqual(await current(target.id), { content: target.content, scope: 'org', version: 1 }, 'nothing changes before approval');
    assert.equal(await queuedFor(target.slug), 1);
    const [row] = (await q("SELECT params, approval_tier FROM agent_actions WHERE org_id=$1 AND action='memory_update' AND params->>'slug'=$2", [orgId, target.slug])).rows;
    assert.equal(row.approval_tier, 'quick');
    // The approval resolver runs the stored params through executeMemoryUpdate.
    const ran = await executeMemoryUpdate(row.params, ctx(), { skipReceipt: true });
    assert.ok(!ran.isError, text(ran));
    assert.deepEqual(await current(target.id), { content: `Proposed for ${target.id}.`, scope: 'org', version: 2 });
    // The page moved on since that proposal: running it again is refused.
    const stale = await executeMemoryUpdate(row.params, ctx(), { skipReceipt: true });
    assert.equal(stale.isError, true);
    assert.match(text(stale), /changed since approval was requested/);
    // A direct change that met a page made workspace-wide in the meantime writes nothing.
    const late = await executeMemoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: target.slug, patch: { body: 'Too late.' } }, ctx(), { refuseOrgPage: true });
    assert.equal(late.isError, true);
    assert.equal((await current(target.id)).version, 2);
  }
});

test('an employee whose trust level runs wiki_update at once also changes a workspace-wide page at once, another employee\'s included', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const shared = { id: randomUUID(), slug: `memory-update-space-tern-org-${randomUUID()}` };
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,agent_employee_id,type,title,slug,content,created_via)
    VALUES($1,$2,'org',NULL,$3,$4,'fact','Berth shift rota',$5,'Rota as Tern wrote it.','manual')`,
  [shared.id, orgId, tern.user, tern.employee, shared.slug]);
  const done = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: shared.slug, patch: { body: 'Rota updated by Scout.' } }, ctx('standard'));
  assert.ok(!done.isError, text(done));
  assert.equal((await current(shared.id)).content, 'Rota updated by Scout.');
  assert.equal(await queuedFor(shared.slug), 0);

  // Tern's own page in a space Scout is in is still Tern's.
  const ternsSpacePage = { id: randomUUID(), slug: `memory-update-space-tern-room-${randomUUID()}` };
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,agent_employee_id,type,title,slug,content,created_via)
    VALUES($1,$2,'space',$3,$4,$5,'fact','Tern room notes',$6,'Tern notes.','manual')`,
  [ternsSpacePage.id, orgId, room, tern.user, tern.employee, ternsSpacePage.slug]);
  await joinRoom(room);
  try {
    const refused = await memoryUpdate({ caller_employee_slug: ctx().employee_slug, slug: ternsSpacePage.slug, patch: { body: 'Changed by Scout.' } }, ctx());
    assert.equal(refused.isError, true, text(refused));
    assert.match(text(refused), /another employee's memory/);
    assert.deepEqual(await current(ternsSpacePage.id), { content: 'Tern notes.', scope: 'space', version: 1 });
  } finally {
    await leaveRoom(room);
  }
});
