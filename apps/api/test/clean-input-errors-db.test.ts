import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

// Reject missing or unsafe explicit targets before loading runtime configuration or the application.
const required = 'Clean input errors test requires a matching disposable test database';
const intended = processTestDatabaseUrl();
assert.ok(intended, required);
assert.ok(!intended.includes('CHANGE_ME'), required);
const { safeTestDatabaseUrl } = await import('./fixtures/safe-test-database.js');
const connectionString = safeTestDatabaseUrl();
assert.equal(connectionString, intended, required);

const { default: pg } = await import('pg');
const { default: bcrypt } = await import('bcryptjs');
const { Hono } = await import('hono');
const { spaceRoutes } = await import('../src/routes/spaces.js');
const { dailyNoteRoutes } = await import('../src/routes/daily-notes.js');
const { projectRoutes } = await import('../src/routes/projects.js');
const { agentWebhookRoutes } = await import('../src/routes/agent-webhooks.js');
const { mcpServerRoutes } = await import('../src/routes/mcp-server.js');
const { appNativeRoutes } = await import('../src/routes/app-native.js');
const { humanProjectUpdate, humanNoteCreate, humanNoteUpdate } = await import('../src/lib/mcp-tools/human.js');
const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
const { wasReplayed } = await import('../src/lib/mcp-tools/human/idempotency.js');

const client = new pg.Client({ connectionString });
const outsider = randomUUID();
const org = randomUUID(), owner = `clean-owner-${randomUUID()}`, other = randomUUID(), third = randomUUID();
const key = randomUUID() + randomUUID();
const ctx: HumanToolContext = { org_id: org, user_id: owner, role: 'owner', scopes: ['read:workspace', 'write:workspace'] };
const app = new Hono();
app.use('*', async (c, next) => { c.set('user', { id: owner, org_id: org, role: 'owner' }); await next(); });
app.route('/spaces', spaceRoutes); app.route('/notes', dailyNoteRoutes); app.route('/projects', projectRoutes);
app.route('/webhooks', agentWebhookRoutes); app.route('/mcp', mcpServerRoutes); app.route('/native', appNativeRoutes);
const request = (path: string, data: unknown, method = 'POST') => app.request(path, {
  method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(data),
});
let writer: HumanToolContext;
let folder: string, note: string, project: string;
const task = randomUUID();
before(async () => {
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  for (const id of [owner, other, third]) {
    await client.query('INSERT INTO users(id,email,name) VALUES($1,$2,$1)', [id, `${id}@test.local`]);
    await client.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)", [randomUUID(), org, id]);
  }
  await client.query('INSERT INTO users(id,email,name) VALUES($1,$2,$1)', [outsider, `${outsider}@test.local`]);
  await client.query("INSERT INTO api_keys(id,org_id,name,key_hash,key_prefix,permissions,created_by,rate_limit_per_minute) VALUES($1,$2,'clean',$3,$4,ARRAY['read','write'],$5,1000)", [randomUUID(), org, await bcrypt.hash(key, 4), key.slice(0, 12), owner]);
  // Notes are documents on this stack (F15): the notes write routes answer
  // 410 NOTES_MOVED, so the folder is a legacy row written directly and the
  // note is created the way the note tools create one now, as a document.
  // Its document id is what humanNoteUpdate and the notes routes take.
  folder = randomUUID();
  await client.query("INSERT INTO note_folders(id,org_id,user_id,name) VALUES($1,$2,$3,'Folder')", [folder, org, owner]);
  const { tokenId } = await issuePersonalMcpToken({
    orgId: org, userId: owner, createdBy: owner, scopes: ctx.scopes, name: 'Clean input note fixture',
  });
  writer = { ...ctx, principal_kind: 'human', token_id: tokenId };
  await refusedNote(humanNoteCreate, { title: 'Note' }, ctx, forbidden);
  const created = await humanNoteCreate({ title: 'Note' }, writer);
  assert.equal(wasReplayed(created), false);
  assert.ok(!created.isError, created.content[0]?.text);
  note = JSON.parse(created.content[0]!.text).document_id;
  assert.ok(note);
  project = (await (await request('/projects', { name: 'Project', prefix: 'CLN' })).json()).id;
  await client.query("INSERT INTO tasks(id,org_id,project_id,number,title,created_by) VALUES($1,$2,$3,1,'Lookup target',$4)", [task, org, project, owner]);
});
after(async () => {
  try {
    await client.query('DELETE FROM mcp_tokens WHERE org_id=$1', [org]);
    // Remove action FK children before the actions they describe. Failed
    // auto-executed legacy calls create receipts as well as action rows.
    await client.query('DELETE FROM action_receipts WHERE action_id IN (SELECT id FROM agent_actions WHERE org_id=$1)', [org]);
    await client.query('DELETE FROM module_mutation_receipts WHERE agent_action_id IN (SELECT id FROM agent_actions WHERE org_id=$1)', [org]);
    await client.query('DELETE FROM agent_action_approvers WHERE action_id IN (SELECT id FROM agent_actions WHERE org_id=$1)', [org]);
    await client.query('DELETE FROM task_activity WHERE org_id=$1', [org]);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
    // The note tools create documents in the creator's My drive (F15). The
    // document side goes first, children before documents before drives, in
    // the drives fixture's order (test/fixtures/drives-fixture.ts).
    for (const table of ['attention_events','attention_items','notifications','audit_log','doc_favorites','note_document_map','drives_move_runs',
      'document_attachments','document_versions','document_shares','documents','doc_folders','drive_members','drives']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    }
    // Notes cascade to note_shares/note_versions. Tasks precede projects;
    // notes precede folders; webhooks and memberships precede users/org.
    for (const table of ['oauth_audit_events','agent_webhooks','agent_actions','api_keys','tasks','projects','notes','note_folders','spaces','org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    }
    await client.query('DELETE FROM users WHERE id=ANY($1)', [[owner, other, third, outsider]]);
    await client.query('DELETE FROM orgs WHERE id=$1', [org]);
  } finally {
    await client.end();
  }
});

async function snapshot() {
  const result: Record<string, number> = {};
  // Master's tables, then the document side, where a notes write lands on this stack (F15).
  for (const table of ['tasks','spaces','notes','note_folders','projects','agent_actions','agent_webhooks','oauth_audit_events',
    'documents','document_shares','doc_folders','drives','note_document_map']) {
    result[table] = Number((await client.query(`SELECT count(*) FROM ${table} WHERE org_id=$1`, [org])).rows[0].count);
  }
  result.shares = Number((await client.query('SELECT count(*) FROM note_shares WHERE note_id=$1', [note])).rows[0].count);
  return result;
}
async function rejects(path: string, data: unknown, method = 'POST') {
  const counts = await snapshot();
  const res = await request(path, data, method);
  assert.equal(res.status, 400, await res.clone().text());
  assert.equal((await res.json()).code, 'VALIDATION_ERROR');
  assert.deepEqual(await snapshot(), counts);
}
test('W1-PREP-001 duplicate group DM ids never partially create a room', async () => {
  const res = await request('/spaces', { name: 'Group', type: 'group_dm', user_ids: [other, third, other] });
  assert.equal(res.status, 201);
  const room = await res.json();
  assert.equal((await client.query('SELECT count(*) FROM space_members WHERE space_id=$1', [room.id])).rows[0].count, '3');
  const again = await request('/spaces', { name: 'Group', type: 'group_dm', user_ids: [third, other] });
  assert.equal(again.status, 200); assert.equal((await again.json()).id, room.id);
});
test('W1-API-006 NUL description is rejected before insert; multiline text stays valid', async () => {
  await rejects('/spaces', { name: 'Bad', description: 'bad\u0000text' });
  const res = await request('/spaces', { name: 'Good', description: 'line 1\nline 2' });
  assert.equal(res.status, 201);
});
// The drives stack's adaptation of #674: F15 (notes moved into documents)
// retired every notes write route, which answers 410 NOTES_MOVED and writes
// nothing, so it supersedes #674's W1-API-002, 008 and 009 validations, which
// lived in those routes' bodies. Each test sends master's invalid input and a
// valid one, and both must get the 410 with no write on either side.
async function retired(path: string, data: unknown, method = 'POST') {
  const counts = await snapshot();
  const res = await request(path, data, method);
  assert.equal(res.status, 410, await res.clone().text());
  assert.equal((await res.json()).code, 'NOTES_MOVED');
  assert.deepEqual(await snapshot(), counts);
}
test('W1-API-002 folder PATCH is a retired notes write: 410 NOTES_MOVED and no write, for an empty body and a valid one', async () => {
  const before = (await client.query('SELECT * FROM note_folders WHERE id=$1', [folder])).rows;
  await retired(`/notes/folders/${folder}`, {}, 'PATCH');
  await retired(`/notes/folders/${folder}`, { name: 'Renamed' }, 'PATCH');
  assert.deepEqual((await client.query('SELECT * FROM note_folders WHERE id=$1', [folder])).rows, before);
});
test('W1-API-008 note POST is a retired notes write: 410 NOTES_MOVED and no write, for an invalid body and a valid one', async () => {
  await retired('/notes', { title: true });
  await retired('/notes', { title: 'Note' });
});
test('W1-API-009 note share POST is a retired notes write: 410 NOTES_MOVED and no share, for an unsupported permission and a valid share', async () => {
  await retired(`/notes/${note}/shares`, { user_id: other, permission: 'admin' });
  await retired(`/notes/${note}/shares`, { user_id: other });
});
test('W1-API-007 lead accepts text ids, blank clears, invalid and nonmembers reject', async () => {
  for (const lead_id of [true, 'x'.repeat(10000), 'bad\u0000id', 'missing-member', outsider]) await rejects('/projects', { name: 'Bad', prefix: 'BAD', lead_id });
  for (const [prefix, lead_id, expected] of [['TXT', owner, owner], ['BLK', '  ', null]] as const) {
    const res = await request('/projects', { name: 'Good', prefix, lead_id });
    assert.equal(res.status, 201); assert.equal((await res.json()).lead_id, expected);
  }
});
test('W1-API-005 webhook control-character id is rejected before lookup', async () => {
  for (const agent_employee_id of ['bad\u0000id', true, 'x'.repeat(10000)]) await rejects('/webhooks', { agent_employee_id });
  assert.equal((await request('/webhooks', { agent_employee_id: 'missing-text-employee' })).status, 404);
});
test('W1-MCP-003/004 guard only read parameters that otherwise throw, with no writes', async () => {
  for (const [tool, field] of [['deft_get_task_detail', 'task_identifier'], ['deft_search_knowledge', 'query']]) {
    for (const value of [undefined, null, true, 42, [], {}]) {
      const counts = await snapshot();
      const res = await request('/mcp/call', { tool, params: { [field]: value } });
      assert.equal(res.status, 400, `${tool}: ${await res.clone().text()}`);
      const body = await res.json(); assert.equal(body.error.code, 'bad_request'); assert.match(body.error.message, new RegExp(field));
      assert.deepEqual(await snapshot(), counts);
    }
  }
  for (const task_identifier of [task, 'CLN-1', '']) {
    const counts = await snapshot();
    const res = await request('/mcp/call', { tool: 'deft_get_task_detail', params: { task_identifier } });
    assert.equal(res.status, 200, await res.clone().text());
    if (task_identifier) assert.match(JSON.stringify((await res.json()).result), /Lookup target/);
    assert.deepEqual(await snapshot(), counts);
  }
  for (const query of ['', ' ']) {
    const counts = await snapshot();
    const res = await request('/mcp/call', { tool: 'deft_search_knowledge', params: { query } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await snapshot(), counts);
  }
  const res = await request('/mcp/call', { tool: 'deft_get_team_workload', params: [] });
  assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'bad_request');
});

test('unchanged legacy read tools keep defaults, coercion and clean failures', async () => {
  const room = await (await request('/spaces', { name: 'Read target' })).json();
  for (const [tool, params] of [
    ['deft_search_tasks', {}], ['deft_search_tasks', { query: 42 }],
    ['deft_search_messages', {}], ['deft_search_messages', { query: false, space_id: room.id }],
    ['deft_wiki_search', {}], ['deft_wiki_search', { query: 42 }],
    ['deft_wiki_read', {}], ['deft_wiki_read', { slug: 42 }],
    ['deft_get_project_progress', {}], ['deft_get_team_workload', {}],
  ] as const) {
    const counts = await snapshot();
    const res = await request('/mcp/call', { tool, params });
    assert.equal(res.status, 200, `${tool}: ${await res.clone().text()}`);
    assert.deepEqual(await snapshot(), counts);
  }
});

test('legacy MCP keeps handler-supported project and resolved target aliases', async () => {
  for (const params of [{ project_id: project }, { project_identifier: 'CLN' }]) {
    const counts = await snapshot();
    const res = await request('/mcp/call', { tool: 'deft_get_project_progress', params });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).result.project_name, 'Project');
    assert.deepEqual(await snapshot(), counts);
  }
  const room = await (await request('/spaces', { name: 'Knowledge target' })).json();
  for (const [tool, params] of [
    ['deft_create_task', { title: 'Resolved project target', resolved_project_id: project }],
    ['deft_add_knowledge', { title: 'Resolved room target', type: 'note', resolved_space_id: room.id }],
  ] as const) {
    const before = await snapshot();
    const res = await request('/mcp/call', { tool, params });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json(); assert.equal(body.status, 'pending_approval');
    const action = (await client.query('SELECT params FROM agent_actions WHERE id=$1 AND org_id=$2', [body.action_id, org])).rows[0];
    assert.deepEqual(action.params, params, 'resolved targets forwarded intact');
    assert.deepEqual(await snapshot(), { ...before, agent_actions: before.agent_actions + 1 });
  }
  // These auto handlers already catch failures. Preserve that HTTP 200
  // path, including its action record, rather than adding new validation.
  for (const tool of ['deft_update_task_status', 'deft_assign_task']) {
    const counts = await snapshot();
    const res = await request('/mcp/call', { tool, params: { resolved_task_id: 'resolved-task' } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).result.success, false);
    assert.deepEqual(await snapshot(), { ...counts, agent_actions: counts.agent_actions + 1 });
  }
  // Missing model-advertised fields on approval tools still queue unchanged.
  for (const tool of ['deft_create_task', 'deft_post_message', 'deft_add_knowledge', 'deft_wiki_write']) {
    const counts = await snapshot();
    const res = await request('/mcp/call', { tool, params: {} });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).status, 'pending_approval');
    assert.deepEqual(await snapshot(), { ...counts, agent_actions: counts.agent_actions + 1 });
  }
});

const forbidden = { code: 'FORBIDDEN', error: 'This connection cannot perform the requested action.' };

async function noteState() {
  const tables = ['notes', 'documents', 'document_versions', 'document_shares', 'drives', 'drive_members',
    'doc_folders', 'doc_favorites', 'document_suggestions', 'document_comments', 'agent_actions', 'action_receipts',
    'job_queue', 'notifications', 'attention_items', 'native_create_requests', 'oauth_audit_events'];
  const selects = tables.map(table =>
    `SELECT '${table}' AS source, to_jsonb(t) AS data FROM ${table} t WHERE org_id = $1`);
  return (await client.query(selects.join(' UNION ALL ') + ' ORDER BY source, data', [org])).rows;
}

async function refusedNote(
  call: typeof humanNoteCreate, input: Record<string, unknown>, actor: HumanToolContext, expected: typeof forbidden,
) {
  const before = await noteState();
  const result = await call(input, actor);
  assert.deepEqual(result, { isError: true, content: [{ type: 'text', text: JSON.stringify(expected) }] });
  assert.equal(wasReplayed(result), false);
  assert.deepEqual(await noteState(), before);
}

test('W1-MCP-010 rejects invalid project names and note titles without writes', async () => {
  for (const name of ['', true, 42, null]) {
    const before = (await client.query('SELECT name FROM projects WHERE id=$1', [project])).rows;
    assert.equal((await humanProjectUpdate({ project_id: project, name }, ctx)).isError, true);
    assert.deepEqual((await client.query('SELECT name FROM projects WHERE id=$1', [project])).rows, before);
  }
  const invalid = { code: 'VALIDATION_ERROR', error: 'Check the title, icon, pin, content and visibility.' };
  for (const title of [true, 42, null]) {
    const counts = await snapshot();
    await refusedNote(humanNoteCreate, { title }, ctx, forbidden);
    await refusedNote(humanNoteCreate, { title }, writer, invalid);
    await refusedNote(humanNoteUpdate, { note_id: note, title }, ctx, forbidden);
    await refusedNote(humanNoteUpdate, { note_id: note, title }, writer, invalid);
    assert.deepEqual(await snapshot(), counts);
    // The note is a document on this stack (F15): its title lives there.
    assert.equal((await client.query('SELECT title FROM documents WHERE id=$1 AND org_id=$2', [note, org])).rows[0].title, 'Note');
  }
  assert.ok(!(await humanProjectUpdate({ project_id: project, name: 'Renamed' }, ctx)).isError);
  const valid = { title: 'Valid title' };
  await refusedNote(humanNoteCreate, valid, ctx, forbidden);
  const created = await humanNoteCreate(valid, writer);
  assert.ok(!created.isError);
  assert.equal(wasReplayed(created), false);
  assert.equal(JSON.parse(created.content[0]!.text).note.title, valid.title);
  const empty = { note_id: note, title: '' };
  await refusedNote(humanNoteUpdate, empty, ctx, forbidden);
  const updated = await humanNoteUpdate(empty, writer);
  assert.ok(!updated.isError);
  assert.equal(wasReplayed(updated), false);
  assert.equal((await client.query('SELECT title FROM documents WHERE id=$1 AND org_id=$2', [note, org])).rows[0].title, '');
});
test('W2-FIX-001 disabled Native Calendar is 404 with the same error code', async () => {
  const original = process.env.DEFT_APP_NATIVE_CALENDAR_ENABLED;
  try {
    process.env.DEFT_APP_NATIVE_CALENDAR_ENABLED = 'false';
    const counts = await snapshot();
    const res = await app.request('/native/app/anything/context');
    assert.equal(res.status, 404); assert.equal((await res.json()).code, 'APP_FEATURE_DISABLED');
    assert.deepEqual(await snapshot(), counts);
  } finally {
    if (original === undefined) delete process.env.DEFT_APP_NATIVE_CALENDAR_ENABLED;
    else process.env.DEFT_APP_NATIVE_CALENDAR_ENABLED = original;
  }
});
