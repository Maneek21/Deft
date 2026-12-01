/**
 * W2-FIX-006 (release 162): owners/admins read an agent's run text (channel
 * event details and errors, cooperative records, message run details) only
 * where they can read the room, task or turn it comes from. Entries with no
 * source keep their text for them.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const ids = { owner: randomUUID(), admin: randomUUID(), insider: randomUUID(), agent: randomUUID() };
const roles: Record<string, string> = { [ids.owner]: 'owner', [ids.admin]: 'admin', [ids.insider]: 'member', [ids.agent]: 'member' };
const employeeId = randomUUID();
const privateRoom = randomUUID(), publicRoom = randomUUID();
const privateMessage = randomUUID(), publicMessage = randomUUID();
const privateEvent = randomUUID(), publicEvent = randomUUID(), looseEvent = randomUUID();
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let routes: Hono | undefined;

async function asViewer(viewer: string, path: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: orgId, email: `${viewer}@example.test`, role: roles[viewer] } as any);
    await next();
  });
  hono.route('/api/agent-employees', routes!);
  const response = await hono.request(`/api/agent-employees${path}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Admin run text', `admin-run-text-${orgId}`]);
  for (const [name, id] of Object.entries(ids)) {
    const agent = name === 'agent';
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, name, agent ? 'agent' : 'human', agent]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, roles[id]]);
  }
  await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,runtime_kind,wake_mode,created_by)
    VALUES($1,$2,$3,'Runner',$4,'custom','test','standard',true,'custom_mcp','manual',$5)`, [employeeId, orgId, ids.agent, `runner-${employeeId.slice(0, 8)}`, ids.owner]);
  await q('UPDATE users SET agent_employee_id=$1 WHERE id=$2', [employeeId, ids.agent]);
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'private',$4),($5,$2,$6,'public',$4)`,
    [privateRoom, orgId, `private-${privateRoom}`, ids.insider, publicRoom, `public-${publicRoom}`]);
  for (const [room, user] of [[privateRoom, ids.insider], [privateRoom, ids.agent], [publicRoom, ids.insider], [publicRoom, ids.agent]]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  }
  for (const [id, room] of [[privateMessage, privateRoom], [publicMessage, publicRoom]]) {
    await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [id, orgId, room, ids.insider, '@Runner please']);
  }
  const event = (id: string, message: string | null, room: string | null, tag: string) => q(
    `INSERT INTO agent_channel_events(id,org_id,agent_employee_id,kind,source_kind,source_id,space_id,idempotency_key,status,work_outcome,outcome_detail,error,completed_at,outcome_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'completed','needs_human',$9,$10,now(),now())`,
    [id, orgId, employeeId, message ? 'message.created' : 'trigger.fired', message ? 'message' : null, message, room, `w2fix006:${id}`, `${tag}-DETAIL`, `${tag}-ERROR`]);
  await event(privateEvent, privateMessage, privateRoom, 'CANARY-PRIVATE-EVENT');
  await event(publicEvent, publicMessage, publicRoom, 'CANARY-PUBLIC-EVENT');
  await event(looseEvent, null, null, 'CANARY-LOOSE-EVENT');
  const record = (summary: string, metadata: unknown) => q(
    `INSERT INTO agent_cooperative_log(id,org_id,employee_id,kind,summary,metadata) VALUES($1,$2,$3,'decision',$4,$5)`,
    [randomUUID(), orgId, employeeId, summary, metadata === null ? null : JSON.stringify(metadata)]);
  await record('CANARY-PRIVATE-RECORD', { channel_event_id: privateEvent });
  await record('CANARY-PUBLIC-RECORD', { channel_event_id: publicEvent });
  await record('CANARY-LOOSE-RECORD', null);
  routes = (await import('../src/routes/agent-employees.js')).agentEmployeeRoutes;
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    for (const table of ['agent_cooperative_log', 'agent_channel_events', 'agent_session_turns', 'agent_mcp_call_audit', 'agent_actions', 'messages']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await client.query('UPDATE users SET agent_employee_id=NULL WHERE id=$1', [ids.agent]);
    await client.query('DELETE FROM agent_employees WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

const canaries = (body: string) => [...new Set(body.match(/CANARY-[A-Z-]+/g) ?? [])].sort();
const PUBLIC_AND_LOOSE = [
  'CANARY-LOOSE-EVENT-DETAIL', 'CANARY-LOOSE-EVENT-ERROR', 'CANARY-LOOSE-RECORD',
  'CANARY-PUBLIC-EVENT-DETAIL', 'CANARY-PUBLIC-EVENT-ERROR', 'CANARY-PUBLIC-RECORD',
];

for (const role of ['owner', 'admin'] as const) {
  test(`${role}: the activity feed withholds run text from a private room it is not in`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const found = canaries(await asViewer(ids[role], `/${employeeId}/activity`));
    for (const canary of found) assert.equal(canary.startsWith('CANARY-PRIVATE'), false, canary);
    assert.ok(found.includes('CANARY-PUBLIC-EVENT-DETAIL') && found.includes('CANARY-LOOSE-EVENT-ERROR'), JSON.stringify(found));
  });

  test(`${role}: the developer page withholds channel event and cooperative text from a private room it is not in`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const body = await asViewer(ids[role], `/${employeeId}/developer`);
    assert.deepEqual(canaries(body), PUBLIC_AND_LOOSE);
    assert.ok(body.includes(privateEvent), 'the private event is still listed (status, timing)');
  });

  test(`${role}: once in the private room it reads that text`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const membership = randomUUID();
    await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [membership, privateRoom, ids[role]]);
    try {
      const found = canaries(await asViewer(ids[role], `/${employeeId}/developer`));
      for (const canary of ['CANARY-PRIVATE-EVENT-DETAIL', 'CANARY-PRIVATE-EVENT-ERROR', 'CANARY-PRIVATE-RECORD']) assert.ok(found.includes(canary), canary);
    } finally {
      await client!.query('DELETE FROM space_members WHERE id=$1', [membership]);
    }
  });

  test(`${role}: message run details need a room it can read`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { agentRunDetailAudience } = await import('../src/lib/agent-message-run-details.js');
    const row = (space: string) => ({
      id: randomUUID(), user_id: ids.agent, space_id: space,
      metadata: { is_agent_reply: true, reply_to_message_id: randomUUID(), citations: [{ type: 'task', id: 'x', title: 'CANARY-CITATION' }] },
    });
    const hidden = row(privateRoom), shown = row(publicRoom);
    const audience = await agentRunDetailAudience({ id: ids[role], org_id: orgId, role }, [hidden, shown]);
    assert.equal(audience.has(hidden.id), false, 'no run details from a private room it is not in');
    assert.equal(audience.has(shown.id), true, 'run details from a room it can read');
  });
}

test('member reader of the private room keeps the event text, never cooperative text (unchanged)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const found = canaries(await asViewer(ids.insider, `/${employeeId}/activity`));
  assert.ok(found.includes('CANARY-PRIVATE-EVENT-DETAIL'));
  for (const canary of found) assert.equal(canary.endsWith('-RECORD'), false, canary);
});
