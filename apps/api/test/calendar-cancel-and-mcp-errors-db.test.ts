/**
 * Release 157 live check, FAIL 5 and 6:
 * - A native event that got a meeting-prep brief can be cancelled, over REST
 *   (`DELETE /api/events/:id`) and over MCP (`calendar_event_cancel`); its
 *   briefs go with it. Until now the brief's foreign key made the delete fail
 *   (REST 500, MCP "Failed query: delete from events ...").
 * - No database error text reaches an MCP client: a tool that throws one
 *   answers a neutral message with a reference id.
 * - A guest's MCP `search` with `read:modules` leaves apps out instead of
 *   throwing "Guests cannot access workspace apps".
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { eventRoutes } from '../src/routes/events.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { humanCalendarEventCancel, humanSearch, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const owner = randomUUID();
const guest = randomUUID();
const space = randomUUID();
const restEvent = randomUUID();
const mcpEvent = randomUUID();
const otherEvent = randomUUID();

const ownerCtx = (scopes: string[]): HumanToolContext => ({ org_id: org, user_id: owner, role: 'owner', scopes });

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Cancel Org', $2)`, [org, `cancel-${run}`]);
  for (const [id, role] of [[owner, 'owner'], [guest, 'guest']] as const) {
    await c.query(`INSERT INTO users (id, email, name, password_hash, timezone) VALUES ($1, $2, $3, 'hash', 'UTC')`, [id, `${id}@test.local`, `${role} ${run}`]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, id, role]);
  }
  const start = new Date(Date.now() + 25 * 60_000);
  for (const id of [restEvent, mcpEvent, otherEvent]) {
    await c.query(
      `INSERT INTO events (id, org_id, source, event_type, title, body, actor, timestamp, user_id, metadata)
       VALUES ($1, $2, 'native', 'calendar_event', $3, 'agenda', $4, $5::timestamp, $6,
         jsonb_build_object('start', $7::text, 'end', $8::text, 'status', 'confirmed', 'allDay', false, 'location', null, 'attendees', '[]'::jsonb))`,
      [id, org, `briefed ${run} ${id.slice(0, 4)}`, `${owner}@test.local`, start.toISOString().slice(0, 23), owner,
        start.toISOString(), new Date(start.getTime() + 30 * 60_000).toISOString()]);
    await c.query(`INSERT INTO meeting_briefs (id, org_id, user_id, event_id, brief_text) VALUES (gen_random_uuid()::text, $1, $2, $3, 'Prep notes')`, [org, owner, id]);
  }
  // The guest is in a room with a message that matches the search.
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`, [space, org, `room-${run}`, owner]);
  await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)`, [space, owner, guest]);
  await c.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [org, space, owner, `launchpad ${run} plan`]);
});

after(async () => {
  await c.query(`DELETE FROM meeting_briefs WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM events WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM messages WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id = $1`, [space]);
  await c.query(`DELETE FROM spaces WHERE id = $1`, [space]);
  await c.query(`DELETE FROM oauth_audit_events WHERE org_id = $1`, [org]).catch(() => undefined);
  await c.query(`DELETE FROM agent_mcp_call_audit WHERE org_id = $1`, [org]).catch(() => undefined);
  await c.query(`DELETE FROM mcp_tokens WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[owner, guest]]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

async function count(table: 'events' | 'meeting_briefs', column: string, id: string): Promise<number> {
  return Number((await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [id])).rows[0].n);
}

test('REST: the creator can cancel a native event that has a meeting-prep brief', async () => {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user', { id: owner, org_id: org, email: `${owner}@test.local`, role: 'owner' } as never);
    await next();
  });
  app.route('/api/events', eventRoutes);
  const res = await app.request(`/api/events/${restEvent}`, { method: 'DELETE' });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { deleted: true });
  assert.equal(await count('events', 'id', restEvent), 0);
  assert.equal(await count('meeting_briefs', 'event_id', restEvent), 0);
  assert.equal(await count('meeting_briefs', 'event_id', otherEvent), 1, 'another event keeps its brief');
});

test('MCP: calendar_event_cancel cancels a native event that has a meeting-prep brief', async () => {
  const result = await humanCalendarEventCancel({ event_id: mcpEvent }, ownerCtx(['read:calendar', 'write:calendar']));
  assert.notEqual(result.isError, true, result.content[0]?.text);
  assert.equal(JSON.parse(result.content[0]!.text).cancelled, true);
  assert.equal(await count('events', 'id', mcpEvent), 0);
  assert.equal(await count('meeting_briefs', 'event_id', mcpEvent), 0);
});

test('MCP: a tool that hits a database error answers no SQL text', async () => {
  const issued = await issuePersonalMcpToken({ orgId: org, userId: owner, name: 'errors', scopes: ['read:calendar', 'write:calendar', 'read:tasks', 'read:modules'], createdBy: owner });
  const app = new Hono();
  app.route('/api/mcp/v1', mcpServerV1Routes);
  // PostgreSQL text cannot hold a NUL character: the query fails in the database.
  const res = await app.request('/api/mcp/v1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.raw}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'calendar_event_cancel', arguments: { event_id: `bad\u0000${run}` } } }),
  });
  const text = await res.text();
  assert.doesNotMatch(text, /Failed query|delete from|"events"|params:/i, 'no SQL reaches the client');
  assert.match(text, /server error/i);

  // Tools that catch the database error and return it as their error result.
  for (const [name, args] of [
    ['task_query', { project_id: `bad\u0000${run}` }],
    ['module_record_search', { query: `bad\u0000${run}` }],
  ] as const) {
    const returned = await app.request('/api/mcp/v1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.raw}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    });
    const answer = await returned.text();
    assert.doesNotMatch(answer, /Failed query|select "|from "|params:/i, `${name}: no SQL reaches the client`);
  }
});

test('MCP: a guest\'s search with read:modules leaves apps out instead of failing', async () => {
  const result = await humanSearch({ query: `launchpad ${run}` }, {
    org_id: org, user_id: guest, role: 'guest', scopes: ['read:workspace', 'read:messages', 'read:modules'],
  });
  assert.notEqual(result.isError, true, result.content[0]?.text);
  const items = JSON.parse(result.content[0]!.text) as { results?: Array<{ type?: string }> } | Array<{ type?: string }>;
  const rows = Array.isArray(items) ? items : items.results ?? [];
  assert.equal(rows.some((row) => row.type === 'module_record'), false);
});
