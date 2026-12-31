/**
 * What one posted message costs in database statements, in a room of 25 people
 * with 5 of them online: a plain message, a reply that mentions someone, and
 * an agent's reply with run details. The statements the sender waits for are
 * counted apart from those of the jobs the post queued.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/speed-posting-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
const room = randomUUID();
const agent = randomUUID();
const people = Array.from({ length: 25 }, () => randomUUID());
const roleOf = (index: number) => index === 1 ? 'owner' : index === 2 ? 'admin' : index === 4 ? 'guest' : 'member';
const [sender = '', ...others] = people;
const online = people.slice(1, 6);
let client: pg.Client;
let messagesRoute: Hono;
let io: import('socket.io').Server | undefined;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

type Counted = { statements: number; texts: string[] };
async function counting(run: () => Promise<unknown>): Promise<Counted> {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  const texts: string[] = [];
  proto.query = function (this: unknown, ...args: unknown[]) {
    if (this !== client) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? '';
      if (text !== 'SET jit = off') texts.push(text);
    }
    return original.apply(this, args);
  };
  try { await run(); } finally { proto.query = original; }
  return { statements: texts.length, texts };
}

async function post(actor: string, content: string, parentId?: string): Promise<string> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `posting-${actor}`, role: 'member' } as never);
    await next();
  });
  app.route('/api/messages', messagesRoute);
  const response = await app.request(`/api/messages/${room}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parentId ? { content, parent_id: parentId } : { content }),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return JSON.parse(text).id as string;
}

/** Runs what the posts queued to tell people, as the worker does. */
async function runJobs() {
  const { _processDequeuedJobForTest } = await import('../src/workers/index.js');
  const { dequeueJob, QUEUE_NAMES } = await import('../src/lib/queues.js');
  for (const jobName of ['message-alerts', 'notification-attention-sync']) {
    for (;;) {
      const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId: org, jobName });
      if (!job) break;
      await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
    }
  }
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Posting', `posting-${org}`]);
  for (const [index, id] of [...people, agent].entries()) {
    const kind = id === agent ? 'agent' : 'human';
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, `Person ${index}`, kind, kind === 'agent']);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), org, id, roleOf(index)]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'yard','public',$3)", [room, org, sender]);
  for (const id of people) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, id]);
  messagesRoute = (await import('../src/routes/messages.js')).messageRoutes as unknown as Hono;
  io = (await import('../src/socket.js')).setupSocket(createServer()) as never;
});

after(async () => {
  if (client) {
    await q('DELETE FROM job_queue WHERE org_id=$1 OR data->>\'orgId\'=$1', [org]);
    for (const table of ['message_observations', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM messages WHERE org_id=$1', [org]);
    await q('DELETE FROM space_members WHERE space_id=$1', [room]);
    for (const table of ['spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[...people, agent]]);
    await client.end();
  }
  await io?.close();
  await closeDb();
});

test('statements for one message in a room of 25 with 5 online', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(sender, 'warm up');
  await post(others[4]!, 'an earlier reply', parent);
  await runJobs();

  const cost: Record<string, number> = {};
  const texts: Record<string, string[]> = {};
  const measure = async (name: string, run: () => Promise<unknown>) => {
    const counted = await counting(run);
    cost[name] = counted.statements;
    t.diagnostic(`${name}: ${counted.statements} statements`);
    texts[name] = counted.texts;
    if (process.env.DEFT_SHOW_STATEMENTS) for (const text of counted.texts) console.log(`  ${name} | ${text.replace(/\s+/g, ' ').slice(0, 170)}`);
  };
  await measure('a message, answered', () => post(sender, 'the crates are here'));
  await measure('a message, its jobs', runJobs);
  await measure('a reply with a mention, answered', () => post(others[0]!, `thanks <@${others[1]}|Person 2>`, parent));
  await measure('a reply with a mention, its jobs', runJobs);

  const { emitMessageToSpaceViewers } = await import('../src/lib/agent-message-run-details.js');
  const reply = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content,metadata) VALUES($1,$2,$3,$4,$5,$6)', [reply, org, room, agent, 'Here it is.', JSON.stringify({
    is_agent_reply: true, reply_to_message_id: parent,
    agent_blocks: [{ type: 'text', text: 'Here it is.' }, { type: 'tool_use', id: 'toolu_1', name: 'wiki_read', input: { slug: 'crates' } }],
  })]);
  const { rows: [stored] } = await q('SELECT * FROM messages WHERE id=$1', [reply]);
  const sockets = online.map((id) => ({ rooms: new Set([`org-user:${org}:${id}`]), emit: () => true }));
  const emitter = { to: () => ({ emit: () => true }), in: () => ({ fetchSockets: async () => sockets }) };
  await measure('an agent reply to 5 people', () => emitMessageToSpaceViewers(emitter as never, { orgId: org, spaceId: room, event: 'message:new', message: stored }));
  t.diagnostic(JSON.stringify(cost));

  // The sender waits for no notice, and what they wait for does not grow with the people to tell.
  for (const name of ['a message, answered', 'a reply with a mention, answered']) {
    assert.deepEqual(texts[name]!.filter((text) => /"notifications"|"attention_/.test(text)), [], name);
  }

  // The Inbox entries of a message are checked for everyone in one statement, however many people it tells, after one
  // short read of what they name, so that statement holds no check of a page, a mention, a document or a task.
  const entryReads = texts['a message, its jobs']!.filter((text) => /^select .* from "attention_items"/s.test(text));
  assert.deepEqual(entryReads.map((text) => text.startsWith('select distinct ') ? 'what they name' : 'who may see them'), ['what they name', 'who may see them']);
  assert.doesNotMatch(entryReads[1]!, /wiki_pages|native_mention_deliveries|document_shares|jsonb_each_text/);

  // The unread signal (unread-signal.ts) reads the room's members once, however many they are.
  for (const name of ['a message, answered', 'an agent reply to 5 people']) {
    assert.equal(texts[name]!.filter((text) => /from "space_members" inner join "spaces" .*inner join "org_members" .*inner join "users"/s.test(text)).length, 1, name);
  }
  // An agent's reply: that read, the message twice, the members once, then at most two statements for each of the four roles online.
  assert.ok(cost['an agent reply to 5 people']! <= 1 + 3 + 2 * 4, String(cost['an agent reply to 5 people']));

  // The room is read once: archived, sealed for private context or not. Its row is then held once for the insert, and
  // that statement answers again whether it is archived.
  const roomReads = texts['a message, answered']!.filter((text) => /select "is_archived"/.test(text));
  assert.deepEqual(roomReads.map((text) => (/ for update$/.test(text.trim()) ? 'held' : 'read')), ['read', 'held']);
  // One seal question with that read, one in the wake decision Defty shares with the MCP tools.
  assert.equal(texts['a message, answered']!.filter((text) => /app_private_defty_seals/.test(text)).length, 2);
});

test('a room that holds a message can never be sealed, so posting asks before it saves', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const conversation = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Private','agent_conversation',$3)", [conversation, org, sender]);
  try {
    for (const id of [sender, agent]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), conversation, id]);
    await q("INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'hello')", [randomUUID(), org, conversation, sender]);
    await assert.rejects(
      q('INSERT INTO app_private_defty_seals(id,org_id,space_id,owner_user_id,defty_user_id) VALUES($1,$2,$3,$4,$5)', [randomUUID(), org, conversation, sender, agent]),
      /requires an empty exact participant Space/);
  } finally {
    await q('DELETE FROM messages WHERE space_id=$1', [conversation]);
    await q('DELETE FROM space_members WHERE space_id=$1', [conversation]);
    await q('DELETE FROM spaces WHERE id=$1', [conversation]);
  }
});

test('a sealed room and an archived one refuse a message before it is saved', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { ensureDeftyMembership, ensureDeftyEmployeeRow } = await import('../src/lib/ensure-defty-membership.js');
  const defty = await ensureDeftyMembership(org);
  await ensureDeftyEmployeeRow(org);
  const sealed = randomUUID(), archived = randomUUID();
  const refused = async (space: string) => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user', { id: people[1], org_id: org, email: 'x@example.test', role: 'owner' } as never); await next(); });
    app.route('/api/messages', messagesRoute);
    const response = await app.request(`/api/messages/${space}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'hello' }),
    });
    const { rows } = await q('SELECT count(*)::int AS n FROM messages WHERE space_id=$1', [space]);
    return { status: response.status, code: ((await response.json()) as { code: string }).code, saved: rows[0].n };
  };
  try {
    for (const id of [sealed, archived]) {
      await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Private','agent_conversation',$3)", [id, org, people[1]]);
      for (const member of [people[1], defty]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, member]);
    }
    await q('INSERT INTO app_private_defty_seals(id,org_id,space_id,owner_user_id,defty_user_id) VALUES($1,$2,$3,$4,$5)', [randomUUID(), org, sealed, people[1], defty]);
    await q('UPDATE spaces SET is_archived=true WHERE id=$1', [archived]);
    assert.deepEqual(await refused(sealed), { status: 409, code: 'PRIVATE_CONTEXT_REQUIRED', saved: 0 });
    assert.deepEqual(await refused(archived), { status: 409, code: 'SPACE_ARCHIVED', saved: 0 });
  } finally {
    // A seal is permanent; only a session without triggers can clear the fixture.
    await q('SET session_replication_role = replica');
    await q('DELETE FROM app_private_defty_seals WHERE org_id=$1', [org]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [[sealed, archived]]);
    await q('DELETE FROM spaces WHERE id=ANY($1::text[])', [[sealed, archived]]);
    await q('DELETE FROM agent_employees WHERE org_id=$1', [org]);
    await q('DELETE FROM org_members WHERE org_id=$1 AND user_id=$2', [org, defty]);
    await q('SET session_replication_role = origin');
  }
});
