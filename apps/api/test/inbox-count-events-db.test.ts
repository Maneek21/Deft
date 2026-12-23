/**
 * How often an open tab reads the Needs-you count, from what the server really
 * sends: messages go through the message route, their queued Inbox projection
 * and the socket emit, and each event is judged by the web app's own rule
 * (use-inbox-count.ts, canChangeNeedsYou).
 *
 * - An ordinary room message sends every member a notice and an Updates item,
 *   and no tab reads the count for them. The count did not change either.
 * - A direct message, an @tag, an @all and a new approval still have it read.
 *
 * Made-up people only. Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/inbox-count-events-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test, { after, before } from 'node:test';
import vm from 'node:vm';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import ts from 'typescript';
import { agentActions } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { syncApprovalToAttention } from '../src/lib/attention.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
const people: string[] = [];
let client: pg.Client | undefined;
let seeded = false;
let messages: Hono;
let attention: Hono;
let io: ReturnType<typeof setupSocket> | undefined;
let sender = '';
let readers: string[] = [];
let room = '';
let direct = '';
const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
const q = (text: string, values: unknown[] = []) => client!.query(text, values);

/** The web app's rule, from its own file. */
const canChangeNeedsYou = (() => {
  const source = readFileSync(new URL('../../web/src/hooks/use-inbox-count.ts', import.meta.url), 'utf8');
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: () => ({}) });
  return exports.canChangeNeedsYou as (event: string, payload: unknown) => boolean;
})();

const COUNT_EVENTS = ['notification:new', 'attention:new', 'attention:updated'];

function as(actor: string, path: string, routes: Hono) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `count-events-${actor}`, role: 'member' } as never);
    await next();
  });
  app.route(path, routes);
  return app;
}

async function post(space: string, content: string) {
  const response = await as(sender, '/api/messages', messages).request(`/api/messages/${space}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }),
  });
  assert.equal(response.status, 201, await response.clone().text());
}

const handled = new Set<string>();
/** Runs the queued jobs that tell people about a message, once each, as the worker does. */
async function runJobs() {
  const { handleNotificationAttentionSync } = await import('../src/workers/handlers/notification-attention-sync.js');
  const { handleNativeMentionPublication, deliverNativeMention } = await import('../src/lib/native-mentions.js');
  const { handleMessageAlerts } = await import('../src/workers/handlers/message-alerts.js');
  for (const name of ['message-alerts', 'native-mention-publish', 'native-mention-deliver', 'notification-attention-sync']) {
    const { rows } = await q('SELECT id, data FROM job_queue WHERE org_id=$1 AND name=$2 ORDER BY created_at, id', [org, name]);
    for (const job of rows) {
      if (handled.has(job.id)) continue;
      handled.add(job.id);
      if (name === 'message-alerts') await handleMessageAlerts({ data: job.data, attempts: 1 } as never);
      else if (name === 'native-mention-publish') await handleNativeMentionPublication(job.data);
      else if (name === 'native-mention-deliver') await deliverNativeMention(job.data.orgId, job.data.deliveryId);
      else await handleNotificationAttentionSync({ data: job.data } as never);
    }
  }
}

const needsYou = async (reader: string) => {
  const response = await as(reader, '/api/attention', attention).request('/api/attention?lane=needs_you&limit=1');
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { counts: { needs_you: { count: number; unseen: number } } }).counts.needs_you;
};

/** What each reader was sent while `run` ran, and whether a tab of theirs reads the count for any of it. */
async function during(run: () => Promise<unknown>) {
  emitted.length = 0;
  await run();
  await runJobs();
  return new Map(readers.map((reader) => {
    const sent = emitted.filter((one) => one.room === `org-user:${org}:${reader}` && COUNT_EVENTS.includes(one.event));
    return [reader, { events: sent.map((one) => one.event).sort(), reads: sent.some((one) => canChangeNeedsYou(one.event, one.payload)) }];
  }));
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Count events', `count-events-${org}`]);
  seeded = true;
  for (const name of ['Ana Example', 'Mo Example', 'Sam Example', 'Lee Example']) {
    const id = randomUUID(); people.push(id);
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, id]);
  }
  [sender = '', ...readers] = people;
  room = randomUUID(); direct = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'yard','public',$3)", [room, org, sender]);
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'dm','dm',$3)", [direct, org, sender]);
  for (const id of people) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, id]);
  for (const id of people.slice(0, 2)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), direct, id]);
  messages = (await import('../src/routes/messages.js')).messageRoutes;
  attention = (await import('../src/routes/attention.js')).attentionRoutes;
  io = setupSocket(createServer());
  // Records what each person is sent; emitToUser (socket.ts) sends through this same server.
  const to = io.to.bind(io);
  (io as unknown as { to: unknown }).to = (target: string | string[]) => {
    const operator = to(target);
    const emit = operator.emit.bind(operator) as unknown as (event: string, ...args: unknown[]) => boolean;
    (operator as unknown as { emit: unknown }).emit = (event: string, ...args: unknown[]) => {
      // As the tab gets it: through JSON.
      emitted.push({ room: String(target), event, payload: args[0] === undefined ? undefined : JSON.parse(JSON.stringify(args[0])) });
      return emit(event, ...args);
    };
    return operator;
  };
});

after(async () => {
  try {
    if (seeded) {
      await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id=$1)', [org]).catch(() => undefined);
      for (const table of ['job_queue', 'attention_deliveries', 'attention_events', 'attention_items', 'agent_action_approvers', 'agent_actions',
        'notifications', 'native_mention_deliveries', 'native_reference_states']) {
        await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
      }
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
      for (const table of ['messages', 'spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
      await q('DELETE FROM orgs WHERE id=$1', [org]);
      await q('DELETE FROM users WHERE id=ANY($1::text[])', [people]);
    }
  } finally {
    io?.close();
    await client?.end().catch(() => undefined);
    await closeDb();
  }
});

test('an ordinary room message reaches every member and has no tab read the count, which it did not change', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const before = await Promise.all(readers.map(needsYou));
  const sent = await during(() => post(room, 'the crates are in'));
  for (const reader of readers) {
    assert.deepEqual(sent.get(reader), { events: ['attention:new', 'notification:new'], reads: false });
  }
  assert.deepEqual(await Promise.all(readers.map(needsYou)), before);
});

test('a direct message, an @tag, an @all and a new approval each still have the count read, and each changed it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const [mo = ''] = readers;
  const approve = async () => {
    const id = randomUUID();
    await q(`INSERT INTO agent_actions(id,org_id,user_id,action,params,approval_tier,approval_status,source)
      VALUES($1,$2,$3,'create_task','{"title":"Count crates"}'::jsonb,'quick','pending','mention')`, [id, org, mo]);
    const [action] = await db.select().from(agentActions).where(eq(agentActions.id, id));
    await syncApprovalToAttention(action!);
  };
  const flag = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    for (const [name, run] of [
      ['a direct message', () => post(direct, 'are you there?')],
      ['an @tag', () => post(room, `[[deft:person:${mo}]] the gate code changed`)],
      ['an @all', () => post(room, '@all the yard closes early')],
      ['a new approval', approve],
    ] as Array<[string, () => Promise<unknown>]>) {
      const before = await needsYou(mo);
      const sent = await during(run);
      assert.equal(sent.get(mo)!.reads, true, `${name}: ${JSON.stringify(sent.get(mo))}`);
      assert.deepEqual(await needsYou(mo), { count: before.count + 1, unseen: before.unseen + 1 }, name);
    }
  } finally {
    if (flag === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flag;
  }
});
