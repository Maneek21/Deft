/**
 * In a conversation other people can read, Defty's reads return only what
 * every reader can see, and say when that left something out. That answer is
 * checked against the plain comparison: the asker's own read of the same call
 * returns something else. The lists with a fixed order tell it in one read.
 *
 * Every held tool is called in rooms with members, a guest, a removed member,
 * an agent limited to one project and nobody known, over restricted tasks,
 * unlinked projects, private rooms, private documents and private wiki pages.
 *
 * Run: pnpm --filter @deft/api test test/shared-held-reads-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { executeToolCall } from '../src/lib/agent-context.js';
import { closeDb } from '../src/lib/db.js';
import { AUDIENCE_HELD_READS, deftyConversationAudience, type DeftyAudience } from '../src/lib/defty-audience.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const run = randomUUID().replace(/-/g, '').slice(0, 8);
const word = `quokka${run}`;
const org = randomUUID();
const ids = () => randomUUID();
const owner = ids(), mia = ids(), noa = ids(), gus = ids(), rex = ids(), agentUser = ids();
const linked = ids(), unlinked = ids(), exactHidden = ids(), partOpen = ids(), twinA = ids(), twinB = ids();
const openRoom = ids(), guestRoom = ids(), memberRoom = ids(), removedRoom = ids(), agentRoom = ids(), secretRoom = ids(), secretTwin = ids();
const drive = ids(), privateDoc = ids();
const P = { linked: `LK${run.slice(0, 3)}`.toUpperCase(), unlinked: `UN${run.slice(0, 3)}`.toUpperCase() };
const unknownRoom = ids();

let client: pg.Client | undefined;
let ready = false;
let clock = 0;
/** A distinct time days ago: the order is fixed, and "3d ago" does not change during the run. */
const when = () => new Date(Date.now() - 20 * 86_400_000 + 43_200_000 + (clock += 1000)).toISOString();
const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function space(id: string, type: string, name: string, members: string[]) {
  await q('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [id, org, name, type, owner]);
  for (const member of members) await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [id, member]);
}
const taskIds = new Map<string, string>();
const numbers = new Map<string, number>();
async function task(key: string, projectId: string, more: {
  restricted?: string[]; assignee?: string; status?: string; parent?: string; due?: string; title?: string;
} = {}) {
  const id = ids(), number = (numbers.get(projectId) ?? 0) + 1;
  numbers.set(projectId, number); taskIds.set(key, id);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, metadata, status, priority, parent_task_id, due_date, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'p2', $10, $11, $12)`,
  [id, org, projectId, number, more.title ?? `${key} ${word}`, owner, more.assignee ?? null,
    more.restricted ? JSON.stringify({ visibility: 'restricted', visible_user_ids: more.restricted }) : null,
    more.status ?? 'todo', more.parent ? taskIds.get(more.parent) : null, more.due ?? null, when()]);
}
async function message(spaceId: string, author: string, content: string) {
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5)',
    [org, spaceId, author, content, when()]);
}
const pageIds = new Map<string, string>();
async function page(key: string, scope: string, more: { user?: string; space?: string } = {}) {
  const id = ids(); pageIds.set(key, id);
  await q(`INSERT INTO wiki_pages (id, org_id, scope, user_id, space_id, type, title, slug, content, summary)
    VALUES ($1, $2, $3, $4, $5, 'concept', $6, $7, $8, 'about it')`,
  [id, org, scope, more.user ?? null, more.space ?? null, `${key} ${word}page`, `${key}-${run}`, `Notes on ${word}page and ${key}only${run}.`]);
}
const link = (from: string, to: string) => q('INSERT INTO wiki_links (id, org_id, source_page_id, target_page_id) VALUES (gen_random_uuid()::text, $1, $2, $3)',
  [org, pageIds.get(from), pageIds.get(to)]);
const relate = (from: string, to: string, type: string) => q('INSERT INTO task_relationships (id, source_task_id, target_task_id, type) VALUES (gen_random_uuid()::text, $1, $2, $3)',
  [taskIds.get(from), taskIds.get(to), type]);

before(async () => {
  if (!url) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)', [org, 'Held Reads Org', `held-${run}`]);
  for (const [id, name, role, active] of [[owner, 'Olu Owner', 'owner', true], [mia, 'Mia Member', 'member', true],
    [noa, 'Noa Member', 'member', true], [gus, 'Gus Guest', 'guest', true], [rex, 'Rex Removed', 'member', false]] as const) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'human', false)`, [id, `${id}@held.test`, name]);
    await q('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)', [org, id, role, active]);
  }
  await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Ada Agent', 'agent', true)`, [agentUser, `${agentUser}@held.test`]);
  await q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'member')`, [org, agentUser]);
  const defty = await ensureDeftyMembership(org);

  await space(openRoom, 'public', `open-${run}`, [owner, mia, defty]);
  await space(guestRoom, 'public', `guests-${run}`, [owner, mia, gus, defty]);
  await space(memberRoom, 'private', `members-${run}`, [owner, mia, defty]);
  await space(removedRoom, 'private', `removed-${run}`, [owner, rex, mia, defty]);
  await space(agentRoom, 'private', `agents-${run}`, [owner, agentUser, defty]);
  await space(secretRoom, 'private', `secret-${run}`, [owner, noa]);
  await space(secretTwin, 'private', `guests-${run}-secret`, [owner]);

  await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES
    ($1, $7, $8, $9, null, 99), ($2, $7, $10, $11, null, 99), ($3, $7, $12, $13, null, 99),
    ($4, $7, $14, $15, null, 99), ($5, $7, $16, $17, null, 99), ($6, $7, $16, $18, null, 99)`,
  [linked, unlinked, exactHidden, partOpen, twinA, twinB, org, `Linked ${run}`, P.linked, `Unlinked ${run}`, P.unlinked,
    `Launch ${run}`, `XH${run.slice(0, 3)}`.toUpperCase(), `Launch ${run} open`, `XO${run.slice(0, 3)}`.toUpperCase(),
    `Twin ${run}`, `TA${run.slice(0, 3)}`.toUpperCase(), `TB${run.slice(0, 3)}`.toUpperCase()]);
  // The guest sees the projects linked to their room; the agent is limited to one of them.
  for (const project of [linked, partOpen, twinB]) await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)', [project, guestRoom]);
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, max_daily_actions, daily_action_count, created_by, is_active, is_deleted, project_ids)
    VALUES (gen_random_uuid()::text, $1, $2, 'Ada Agent', $3, 'custom', 'test', 'standard', 50, 0, $4, true, false, $5::text[])`,
  [org, agentUser, `ada-${run}`, owner, [linked]]);

  await task('parent', linked, { assignee: mia, due: '2020-01-01' });
  await task('child', linked, { parent: 'parent' });
  await task('hiddenchild', linked, { parent: 'parent', restricted: [] });
  await task('quietparent', linked, { status: 'in_progress' });
  await task('quietchild', linked, { parent: 'quietparent' });
  await task('lonely', linked, { status: 'done', assignee: noa });
  await task('hiddenlonely', linked, { restricted: [] });
  await task('hiddenanchor', linked, { restricted: [mia] });
  await task('hiddenquiet', linked, { restricted: [], assignee: owner });
  await task('far', unlinked, { assignee: owner, status: 'in_review' });
  await task('launchtask', partOpen, { assignee: gus });
  // More than a page of tasks, the hidden ones first, in the middle or past its end.
  for (let n = 0; n < 24; n += 1) await task(`old${n}`, linked, { assignee: owner, title: `${n < 2 ? 'late' : 'page'}filler${run} ${n}`, ...(n < 2 ? { restricted: [] } : {}) });
  for (let n = 0; n < 30; n += 1) await task(`mine${n}`, linked, { assignee: owner, status: 'in_review', title: `bulk${run} ${n}`, ...(n % 7 === 3 ? { restricted: [mia] } : {}) });
  for (let n = 0; n < 24; n += 1) await task(`tail${n}`, linked, { title: `tail${run} ${n}`, ...(n === 1 ? { restricted: [] } : {}) });
  await relate('parent', 'lonely', 'blocks');
  await relate('hiddenlonely', 'parent', 'blocks');
  await relate('quietparent', 'lonely', 'relates_to');
  await relate('quietparent', 'far', 'relates_to');
  await relate('hiddenanchor', 'lonely', 'blocks');
  for (const key of ['parent', 'hiddenlonely', 'lonely', 'far']) await q(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value, created_at)
    VALUES (gen_random_uuid()::text, $1, $2, $3, 'updated', 'title', 'a', $4, $5)`, [org, taskIds.get(key), owner, `${key}value`, when()]);
  await q(`INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, 'Looks fine')`, [org, taskIds.get('parent'), mia]);

  for (let n = 0; n < 4; n += 1) await message(guestRoom, mia, `early ${word}talk ${n}`);
  await message(secretRoom, noa, `secret ${word}talk`);
  await message(guestRoom, noa, `noa wrote ${word}voice`);
  for (let n = 0; n < 3; n += 1) await message(guestRoom, mia, `later ${word}talk ${n}`);
  await message(memberRoom, owner, `members ${word}talk`);
  await message(secretTwin, owner, `twin ${word}talk`);
  await message(openRoom, owner, `calm ${word}calm`);
  await message(secretRoom, owner, `only ${word}hush`);

  for (const key of ['orgone', 'orgtwo', 'orgthree']) await page(key, 'org');
  await page('mineonly', 'user', { user: owner });
  await page('roompage', 'space', { space: guestRoom });
  await page('roomfriend', 'space', { space: guestRoom });
  await page('roomsecret', 'space', { space: secretRoom });
  await page('sourced', 'space', { space: guestRoom });
  await link('orgone', 'orgtwo'); await link('orgone', 'mineonly'); await link('orgtwo', 'orgthree');
  await link('roompage', 'roomfriend'); await link('roomfriend', 'orgone'); await link('roomsecret', 'orgthree');
  const [cited] = (await q('SELECT id FROM messages WHERE org_id = $1 AND space_id = $2 LIMIT 1', [org, guestRoom])).rows;
  await q(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id, excerpt) VALUES (gen_random_uuid()::text, $1, $2, 'message', $3, 'early')`,
    [org, pageIds.get('sourced'), cited.id]);

  await q(`INSERT INTO drives (id, org_id, name, kind, owner_user_id, created_by) VALUES ($1, $2, 'My drive', 'personal', $3, $3)`, [drive, org, owner]);
  await q(`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role, added_by) VALUES (gen_random_uuid()::text, $1, $2, 'user', $3, 'full', $3)`, [org, drive, owner]);
  const body = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', attrs: { id: `p-${run}` }, content: [{ type: 'text', text: `${word}doc` }] }] });
  await q(`INSERT INTO documents (id, org_id, drive_id, title, content_json, content_text, size_bytes, created_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
    [privateDoc, org, drive, `Private ${word}doc`, body, `${word}doc`, Buffer.byteLength(body), owner]);
  await q('ANALYZE tasks, messages, wiki_pages, wiki_links, projects, spaces, space_members');
  ready = true;
});

after(async () => {
  if (client) {
    for (const table of ['task_comments', 'task_activity', 'messages', 'wiki_citations', 'wiki_links', 'wiki_pages', 'documents', 'drive_members', 'drives']) {
      await q(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
    }
    await q('DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1)', [org]);
    await q('UPDATE tasks SET parent_task_id = NULL WHERE org_id = $1', [org]);
    await q('DELETE FROM tasks WHERE org_id = $1', [org]);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)', [org]);
    await q('DELETE FROM projects WHERE org_id = $1', [org]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [org]);
    for (const table of ['spaces', 'agent_employees', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
    await q('DELETE FROM orgs WHERE id = $1', [org]).catch(() => {});
    await q('DELETE FROM users WHERE id = ANY($1)', [[owner, mia, noa, gus, rex, agentUser]]).catch(() => {});
    await client.end();
  }
  await closeDb();
});

type Call = [tool: string, params: Record<string, unknown>];
function calls(): Call[] {
  const tasksOf = ['parent', 'quietparent', 'lonely', 'hiddenlonely', 'hiddenanchor', 'hiddenquiet', 'far'];
  return [
    ...[{ query: word }, { query: `pagefiller${run}` }, { query: `latefiller${run}` }, { query: `filler${run}` }, { query: `bulk${run}` }, { query: `tail${run}` }, { query: `nothing${run}` },
      { query: 'quietchild' }, { status: 'done' }, { status: 'in_progress' }, { priority: 'p2' }, { overdue: true }, { query: word, assignee_name: 'Mia Member' }, { assignee_name: 'Member' },
      { assignee_name: 'Nobody' }, { assignee_name: 'Gus Guest' }, { project_name: `Linked ${run}` }, { project_name: `Unlinked ${run}` }, { project_name: `Launch ${run}` },
      { project_name: `Twin ${run}` }, { project_name: `none ${run}` }, { project_name: `Launch ${run} open`, query: word }].map((p): Call => ['search_tasks', p]),
    ...[{}, { status: 'in_review' }, { status: 'done' }, { status: 'todo' }, { status: 'cancelled' }].map((p): Call => ['list_my_tasks', p]),
    ...tasksOf.flatMap((key): Call[] => [['get_task_detail', { task_identifier: taskIds.get(key)! }], ['get_task_dependencies', { task_identifier: taskIds.get(key)! }]]),
    ['get_task_detail', { task_identifier: `${P.linked}-1` }], ['get_task_detail', { task_identifier: `${P.linked}-999` }], ['get_task_dependencies', { task_identifier: 'none' }],
    ...[{ project_id: linked }, { project_id: unlinked }, { project_id: partOpen }, { project_id: twinA }, { project_id: twinB }, { project_identifier: P.linked },
      { project_identifier: P.unlinked }, { project_identifier: 'NONE' }, { project_name: `Launch ${run}` }, { project_name: `Twin ${run}` }, { project_name: `none ${run}` }, {},
    ].map((p): Call => ['get_project_progress', p]),
    ['list_projects', {}], ['list_projects', { include_archived: true }],
    ...[{ query: `${word}talk` }, { query: `${word}talk`, limit: 1 }, { query: `${word}talk`, limit: 2 }, { query: `${word}talk`, limit: 3 }, { query: `${word}talk`, limit: 5 },
      { query: `${word}talk`, limit: 50 }, { query: `${word}voice` }, { query: `${word}calm` }, { query: `${word}hush` }, { query: `nothing${run}` }, { query: '' },
      { space_name: `guests-${run}` }, { space_name: `guests-${run}`, query: `${word}talk`, limit: 2 }, { space_name: `guests` }, { space_name: `secret-${run}` }, { space_id: secretRoom },
      { space_id: guestRoom, limit: 3 }, { space_id: guestRoom }, { space_name: `none-${run}` }, { query: word, author_name: 'Mia Member' }, { query: word, author_name: 'Noa Member' },
      { query: word, author_name: 'Member' }, { query: word, author_name: 'Nobody' }, { query: word, author_name: 'Gus Guest' }, { space_name: `secret-${run}`, author_name: 'Noa' },
    ].map((p): Call => ['search_messages', p]),
    ...[{ query: `${word}page` }, { query: `${word}page`, limit: 1 }, { query: `${word}page`, limit: 10 }, { query: `orgtwoonly${run}` }, { query: `orgoneonly${run}` }, { query: `mineonlyonly${run}` },
      { query: `roompageonly${run}` }, { query: `nothing${run}` }, { query: 'x' }, { query: `${word}page`, scope: 'org', limit: 10 }, { query: `${word}page`, scope: 'user', limit: 10 },
      { query: `${word}page`, type: 'decision', limit: 10 }].map((p): Call => ['wiki_search', p]),
    ...[...pageIds.keys(), 'none'].map((key): Call => ['wiki_read', { slug: `${key}-${run}` }]),
    ['search_documents', { query: `${word}doc` }], ['search_documents', { query: `nothing${run}` }], ['read_document', { document_id: privateDoc }],
    ['list_drive', {}], ['search_notes', { query: `${word}doc` }], ['read_note', { note_id: privateDoc }], ['read_canvas', { space_name: `guests-${run}` }],
  ];
}

const rooms: Array<[name: string, room: string, asker: string]> = [
  ['a public room', openRoom, owner], ['a public room with a guest', guestRoom, owner], ['a public room with a guest, asked by a member', guestRoom, mia],
  ['a public room, asked by its guest', guestRoom, gus], ['a private room', memberRoom, owner], ['a private room, asked by a member', memberRoom, mia],
  ['a private room with a removed member', removedRoom, owner], ['a private room with a limited agent', agentRoom, owner], ['a room nobody is known to read', unknownRoom, owner],
];
const ask = (call: Call, asker: string, room: string, audience?: DeftyAudience) =>
  executeToolCall(call[0], structuredClone(call[1]), org, asker, room, undefined, undefined, audience);
/** The read as `person` alone: held to nobody else. */
const alone = async (call: Call, person: string, room: string) =>
  ask(call, person, room, { ...await deftyConversationAudience(org, room, person), shared: false });

for (const [name, room, asker] of rooms) {
  test(`${name}: what a read says it left out is what comparing the two reads says`, async (t) => {
    if (!url) return t.skip('DEFT_TEST_DATABASE_URL not set');
    assert.ok(ready);
    const wrong: string[] = [];
    for (const call of calls()) {
      const held = await ask(call, asker, room);
      const own = await alone(call, asker, room);
      if ((held.withheld ?? false) !== (JSON.stringify(own.result) !== JSON.stringify(held.result))) {
        wrong.push(`${call[0]} ${JSON.stringify(call[1])}: said ${held.withheld ?? false}`);
      }
      assert.deepEqual(Object.keys(held).filter((key) => !['result', 'citations', 'withheld', 'withheldDocuments', 'shown'].includes(key)), []);
    }
    assert.deepEqual(wrong, []);
  });
}

test('rows that sort equal: the same comparison, and hidden rows stay hidden', async (t) => {
  if (!url) return t.skip('DEFT_TEST_DATABASE_URL not set');
  const saved = (await q('SELECT id, updated_at::text AS at FROM tasks WHERE org_id = $1', [org])).rows;
  await q(`UPDATE tasks SET updated_at = now() - interval '9 days' WHERE org_id = $1 AND number % 3 <> 0`, [org]);
  try {
    const wrong: string[] = [];
    for (const call of calls().filter(([tool]) => tool === 'search_tasks' || tool === 'list_my_tasks')) {
      const held = await ask(call, owner, guestRoom);
      const own = await alone(call, owner, guestRoom);
      if ((held.withheld ?? false) !== (JSON.stringify(own.result) !== JSON.stringify(held.result))) wrong.push(JSON.stringify(call));
      if (Array.isArray(held.result)) for (const { id } of held.result) {
        assert.equal((await alone(['get_task_detail', { task_identifier: id }], mia, guestRoom)).result.id, id);
      }
    }
    assert.deepEqual(wrong, []);
  } finally {
    await q('UPDATE tasks SET updated_at = saved.at::timestamp FROM unnest($1::text[], $2::text[]) saved(id, at) WHERE tasks.id = saved.id',
      [saved.map((row) => row.id), saved.map((row) => row.at)]);
  }
});

test('every held tool is called, and the plain reads answer both yes and no', async (t) => {
  if (!url) return t.skip('DEFT_TEST_DATABASE_URL not set');
  const said = new Map<string, Set<boolean>>();
  for (const [, room, asker] of rooms) for (const call of calls()) {
    const seen = said.get(call[0]) ?? new Set();
    said.set(call[0], seen.add((await ask(call, asker, room)).withheld ?? false));
  }
  assert.deepEqual([...said.keys()].sort(), [...AUDIENCE_HELD_READS].sort());
  for (const tool of ['search_tasks', 'list_my_tasks', 'get_task_detail', 'get_task_dependencies', 'get_project_progress', 'list_projects', 'search_messages', 'wiki_search', 'wiki_read']) {
    assert.equal(said.get(tool)!.size, 2, tool);
  }
});

test('everything a held read shows, each reader can open alone', async (t) => {
  if (!url) return t.skip('DEFT_TEST_DATABASE_URL not set');
  const readers: Array<[string, string[]]> = [[openRoom, [mia, noa]], [guestRoom, [mia, gus]], [memberRoom, [mia]], [removedRoom, [mia]]];
  let checked = 0;
  for (const [room, people] of readers) for (const person of people) {
    const projectsSeen = new Set(((await alone(['list_projects', {}], person, room)).result as Array<{ id: string }>).map((p) => p.id));
    const opened = new Map<string, Promise<boolean>>();
    const opens = (key: string, call: Call) => {
      if (!opened.has(key)) opened.set(key, alone(call, person, room).then(({ result }) => !result.error));
      return opened.get(key)!;
    };
    for (const call of calls()) {
      const { result, citations } = await ask(call, owner, room);
      const shownTasks = [...citations.filter((c) => c.type === 'task').map((c) => c.id), ...(result.subtasks ?? []).map((c: { id: string }) => c.id)];
      for (const id of shownTasks) assert.ok(await opens(id, ['get_task_detail', { task_identifier: id }]), `${call[0]} task`);
      const shownPages = [...(result.pages ?? []), ...(result.pages ?? []).flatMap((p: any) => p.linked_pages), ...(call[0] === 'wiki_read' && !result.error ? [result, ...result.linked_pages, ...result.backlinks] : [])];
      for (const { slug } of shownPages) assert.ok(await opens(slug, ['wiki_read', { slug }]), `${call[0]} page`);
      if (call[0] === 'search_messages' && Array.isArray(result)) for (const row of result) {
        assert.ok(await opens(row.space_id, ['search_messages', { space_id: row.space_id }]), 'message room');
        assert.equal('author' in row || 'shown' in row || 'order' in row, false);
        if (person === gus) assert.notEqual(row.user_name, 'Noa Member');
      }
      if (call[0] === 'list_projects') for (const { id } of result) assert.ok(projectsSeen.has(id), 'project');
      for (const { id } of citations.filter((c) => c.type === 'project')) assert.ok(projectsSeen.has(id), 'progress project');
      checked += shownTasks.length + shownPages.length;
    }
  }
  assert.ok(checked > 100);
});

test('a room nobody is known to read is shown nothing', async (t) => {
  if (!url) return t.skip('DEFT_TEST_DATABASE_URL not set');
  for (const call of calls()) {
    const { result, citations } = await ask(call, owner, unknownRoom);
    assert.deepEqual(citations, [], call[0]);
    if (Array.isArray(result)) assert.deepEqual(result, [], call[0]);
  }
});

test('a list with a fixed order is read once, not once more to compare', async (t) => {
  if (!url) return t.skip('DEFT_TEST_DATABASE_URL not set');
  const query = pg.Client.prototype.query;
  let statements = 0;
  const count = async (work: () => Promise<unknown>) => {
    statements = 0; await work(); return statements;
  };
  const audience = await deftyConversationAudience(org, guestRoom, owner);
  pg.Client.prototype.query = function counted(this: pg.Client, ...args: unknown[]) {
    if (this !== client) statements += 1;
    return (query as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  try {
    for (const [call, extra] of [
      [['search_tasks', { query: `pagefiller${run}` }], 0], [['search_tasks', { query: `filler${run}` }], 0], [['search_tasks', { query: `tail${run}` }], 0],
      [['list_my_tasks', {}], 1], [['get_task_detail', { task_identifier: taskIds.get('parent')! }], 0],
      /* two projects share a name, so this one compares */ [['list_projects', {}], 2], [['search_messages', { query: `${word}talk`, limit: 2 }], 1],
      [['search_messages', { query: `${word}calm` }], 0],
    ] as Array<[Call, number]>) {
      const own = await count(() => ask(call, owner, guestRoom, { ...audience, shared: false }));
      const held = await count(() => ask(call, owner, guestRoom, audience));
      assert.ok(held <= own + extra, `${call[0]} ${JSON.stringify(call[1])}: ${held} statements, ${own} for the asker alone`);
    }
  } finally {
    pg.Client.prototype.query = query;
  }
});
