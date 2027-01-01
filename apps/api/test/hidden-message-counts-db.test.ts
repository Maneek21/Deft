import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `hidden-cnt-${run}`;
const alice = `alice-${run}`;
const bob = `bob-${run}`;
const bot = `bot-${run}`;
const channel = `chan-${run}`;
const groupDm = `gdm-${run}`;
const dm = `dm-${run}`;
const bigRoom = `big-${run}`;

let client: pg.Client;
const seen: Array<{ text: string; values: unknown[] }> = [];
let recording = false;
const realQuery = pg.Client.prototype.query as (...args: any[]) => any;
pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
  const text: string = args[0]?.text ?? args[0];
  if (recording && this !== client && !text.startsWith('SET jit')) {
    seen.push({ text, values: args[0]?.values ?? (Array.isArray(args[1]) ? args[1] : []) });
  }
  return realQuery.apply(this, args);
} as typeof pg.Client.prototype.query;

const { closeDb } = await import('../src/lib/db.js');
// Catch up counts the messages itself where no AI is set up.
const { env } = await import('../src/lib/env.js');
env.ANTHROPIC_API_KEY = env.OPENAI_API_KEY = env.OPENROUTER_API_KEY = '';
delete process.env.OLLAMA_URL;
const { spaceRoutes } = await import('../src/routes/spaces.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { inboxRoutes } = await import('../src/routes/inbox.js');
const { messageRoutes } = await import('../src/routes/messages.js');
const { getReplyStats } = await import('../src/lib/announce-chat-message.js');
const { recapRoutes } = await import('../src/routes/recap.js');
const { humanAttentionDigest } = await import('../src/lib/mcp-tools/human/domains/triage.js');
const { fetchUnread } = await import('../src/lib/mcp-tools/messages.js');
const { notifyThreadRepliers } = await import('../src/lib/thread-reply-notifications.js');

async function get(userId: string, path: string, method = 'GET') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: userId, org_id: org, role: 'member', email: `${userId}@example.test`, sid: randomUUID() } as never);
    await next();
  });
  app.route('/api/spaces', recapRoutes);
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/dashboard', dashboardRoutes);
  app.route('/api/inbox', inboxRoutes);
  app.route('/api/messages', messageRoutes);
  seen.length = 0;
  recording = true;
  try {
    const res = await app.request(path, { method });
    assert.equal(res.status, 200, `${path} -> ${res.status}`);
    return await res.json() as any;
  } finally {
    recording = false;
  }
}

/** Rows of other tests, long gone, leave the index many times its size, and the planner then thinks it dear. */
const freshIndex = () => client.query('REINDEX INDEX message_counted_org_space_created_idx');

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await client.query(`INSERT INTO users(id,email,name,kind) VALUES
    ($1,$1||'@example.test','Alice','human'),
    ($2,$2||'@example.test','Bob','human'),
    ($3,$3||'@example.test','Bot','agent')`, [alice, bob, bot]);
  for (const u of [alice, bob, bot]) {
    await client.query("INSERT INTO org_members(id,org_id,user_id,role) VALUES(gen_random_uuid()::text,$1,$2,'member')", [org, u]);
  }
  await client.query(`INSERT INTO spaces(id,org_id,name,type,is_archived) VALUES
    ($1,$5,'general','public',false),
    ($2,$5,'trio','group_dm',false),
    ($3,$5,'dm-room','dm',false),
    ($4,$5,'archive-scale','public',false)`, [channel, groupDm, dm, bigRoom, org]);
  for (const s of [channel, groupDm, dm]) {
    for (const u of [alice, bob, bot]) {
      await client.query(
        "INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES(gen_random_uuid()::text,$1,$2,timestamp '2026-04-01 10:00:00')",
        [s, u],
      );
    }
  }
  await client.query(
    "INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES(gen_random_uuid()::text,$1,$2,timestamp '2026-01-01 00:00:00' + interval '3950 minutes')",
    [bigRoom, alice],
  );
  await client.query(
    "INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES(gen_random_uuid()::text,$1,$2,timestamp '2026-01-01 00:00:00')",
    [bigRoom, bob],
  );
});

after(async () => {
  if (skip) return;
  try {
    await client.query('DELETE FROM thread_reads WHERE user_id = ANY($1::text[])', [[alice, bob, bot]]);
    for (const table of ['attention_items', 'notifications', 'agent_employees']) await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
    await client.query('DELETE FROM messages WHERE org_id = $1', [org]);
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [org]);
    await client.query('DELETE FROM spaces WHERE org_id = $1', [org]);
    await client.query('DELETE FROM org_members WHERE org_id = $1', [org]);
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[alice, bob, bot]]);
    await client.query('DELETE FROM orgs WHERE id = $1', [org]);
  } finally {
    await client.end();
    await closeDb();
  }
});

test('sidebar, dashboard, inbox, and thread counts leave out hidden messages and keep all others', { skip }, async () => {
  const rootId = `root-${run}`;
  // Channel: 1 visible message (null metadata), 1 visible (hidden: false), 2 hidden tool_result rows, 1 root with hidden-only reply.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,metadata,created_at) VALUES
    ($1,$2,$3,$4,'Hello',NULL,NULL,timestamp '2026-04-01 10:01:00'),
    ($5,$2,$3,$4,'Visible explicit',NULL,'{"hidden":false}'::jsonb,timestamp '2026-04-01 10:02:00'),
    ($6,$2,$3,$7,'',NULL,'{"kind":"tool_result","hidden":true}'::jsonb,timestamp '2026-04-01 10:03:00'),
    ($8,$2,$3,$7,'',NULL,'{"hidden":true}'::jsonb,timestamp '2026-04-01 10:04:00'),
    ($9,$2,$3,$4,'Thread root',NULL,NULL,timestamp '2026-04-01 09:00:00'),
    ($10,$2,$3,$7,'',$9,'{"kind":"tool_result","hidden":true}'::jsonb,timestamp '2026-04-01 10:05:00')`, [
    `c1-${run}`, org, channel, bob,
    `c2-${run}`,
    `c3-${run}`, bot,
    `c4-${run}`,
    rootId,
    `cr1-${run}`,
  ]);

  // Group DM: ONLY hidden messages after read marker -> must not appear as unread anywhere.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at) VALUES
    ($1,$2,$3,$4,'','{"kind":"tool_result","hidden":true}'::jsonb,timestamp '2026-04-01 10:01:00'),
    ($5,$2,$3,$4,'','{"kind":"tool_result","hidden":true}'::jsonb,timestamp '2026-04-01 10:02:00')`, [
    `g1-${run}`, org, groupDm, bot,
    `g2-${run}`,
  ]);

  // DM: 1 visible message + 1 newer hidden message -> count is 1, preview is the visible message.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at) VALUES
    ($1,$2,$3,$4,'Real DM text',NULL,timestamp '2026-04-01 10:01:00'),
    ($5,$2,$3,$6,'','{"kind":"tool_result","hidden":true}'::jsonb,timestamp '2026-04-01 10:02:00')`, [
    `d1-${run}`, org, dm, bob,
    `d2-${run}`, bot,
  ]);

  // A delivery line of Deft is no unread message either, and a reply in a thread is not the chat's last message.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,metadata,created_at) VALUES
    ($1,$2,$3,$4,'Bot is not connected',NULL,'{"kind":"system_note"}'::jsonb,timestamp '2026-04-01 10:03:00'),
    ($5,$2,$3,$6,'A reply in a thread',$7,NULL,timestamp '2026-04-01 10:04:00'),
    ($8,$2,$9,$4,'Bot is not connected',NULL,'{"kind":"system_note"}'::jsonb,timestamp '2026-04-01 10:03:00')`, [
    `d3-${run}`, org, dm, bot, `d4-${run}`, bob, `d1-${run}`, `g3-${run}`, groupDm,
  ]);

  // 1. Sidebar unread counts (GET /api/spaces/unread)
  const badges = await get(alice, '/api/spaces/unread') as Array<{ space_id: string; unread: number }>;
  const badgeMap = new Map(badges.map((r) => [r.space_id, r.unread]));
  assert.equal(badgeMap.get(channel), 2, 'channel counts only the 2 visible unread messages');
  assert.equal(badgeMap.get(groupDm), undefined, 'group DM with only hidden messages has no unread badge');
  assert.equal(badgeMap.get(dm), 1, 'DM counts only the 1 visible unread message');

  // 2. Dashboard unread card (GET /api/dashboard)
  const dash = await get(alice, '/api/dashboard?tz=UTC');
  const dashMap = new Map((dash.unread_spaces as Array<any>).map((s) => [s.space_id, s]));
  assert.equal(dashMap.get(channel)?.unread_count, 2, 'dashboard channel unread_count leaves out hidden rows');
  assert.equal(dashMap.get(groupDm), undefined, 'dashboard omits group DM with only hidden messages');
  assert.equal(dashMap.get(dm)?.unread_count, 1, 'dashboard DM unread_count leaves out hidden rows');
  assert.equal(dashMap.get(dm)?.last_message, 'Real DM text', 'dashboard DM preview skips trailing hidden row');

  // 3. Inbox DM unread counts (GET /api/inbox?kind=dm_unread)
  const inbox = await get(alice, '/api/inbox?kind=dm_unread');
  assert.equal(seen.length, 1, 'one statement reads all conversations, their counts and previews');
  const dmItems = new Map((inbox.items as Array<any>).map((item) => [item.dm.space_id, item.dm]));
  assert.equal(dmItems.get(groupDm), undefined, 'inbox omits group DM with only hidden messages');
  assert.equal(dmItems.get(dm)?.unread_count, 1, 'inbox DM unread_count leaves out hidden rows');
  assert.equal(dmItems.get(dm)?.last_message_preview, 'Real DM text', 'inbox DM preview skips trailing hidden row');

  const extra = `g4-${run}`;
  try {
    await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,created_at)
      VALUES ($1,$2,$3,$4,'Group message',timestamp '2026-04-01 10:01:00.000001')`, [extra, org, groupDm, bob]);
    const both = await get(alice, '/api/inbox?kind=dm_unread');
    assert.equal(both.items.length, 2);
    assert.equal(seen.length, 1, 'another unread room does not add a preview query');
    await client.query(`UPDATE space_members SET last_read_at = timestamp '2026-04-01 10:01:00.000001'
      WHERE space_id = $1 AND user_id = $2`, [groupDm, alice]);
    const afterRead = await get(alice, '/api/inbox?kind=dm_unread');
    assert.deepEqual(afterRead.items.map((item: { id: string }) => item.id), [`dm:${dm}`]);
  } finally {
    await client.query(`UPDATE space_members SET last_read_at = timestamp '2026-04-01 10:00:00'
      WHERE space_id = $1 AND user_id = $2`, [groupDm, alice]);
    await client.query('DELETE FROM messages WHERE org_id = $1 AND id = $2', [org, extra]);
  }

  // 4. Thread reply count and unread thread replies
  const stats = await getReplyStats([rootId]);
  assert.equal(stats.get(rootId)?.reply_count ?? 0, 0, 'hidden thread reply is not counted in reply_count');
  const roomMessages = await get(alice, `/api/messages/${channel}`);
  const rootRow = (roomMessages.messages as Array<any>).find((m) => m.id === rootId);
  assert.ok(rootRow, 'thread root is listed');
  assert.equal(rootRow.reply_count, 0, 'room message list reply_count excludes hidden reply');
  assert.equal(rootRow.has_unread_thread_replies, false, 'hidden reply does not mark thread unread');

  // 5. Catch up (POST /api/spaces/:id/recap): with nothing new to read it goes back to the last messages.
  assert.equal((await get(alice, `/api/spaces/${channel}/recap`, 'POST')).message_count, 2, 'Catch up takes the 2 visible unread messages');
  assert.deepEqual(await get(alice, `/api/spaces/${groupDm}/recap`, 'POST'), { summary: 'No messages in this channel yet.', message_count: 0 });

  // 6. What a person's own connected app and an agent read as unread.
  const visible = [`c1-${run}`, `c2-${run}`, `d1-${run}`, `d4-${run}`];
  const answer = (result: { isError?: boolean; content: Array<{ type: string; text?: string }> }) => {
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content.find((item) => item.type === 'text')!.text!);
  };
  const appOfAlice = { org_id: org, user_id: alice, role: 'member', scopes: ['read:messages'] };
  const digest = answer(await humanAttentionDigest({ limit: 50 }, appOfAlice) as any);
  assert.deepEqual((digest.unread_messages as Array<{ id: string }>).map((row) => row.id).sort(), visible, 'the digest of a connected app');
  // Nothing new in the group: it shows the last messages instead, as the chat draws them.
  const quiet = answer(await humanAttentionDigest({ limit: 50, space_id: groupDm }, appOfAlice) as any);
  assert.deepEqual([quiet.unread_messages, quiet.recent_messages.messages.map((row: { id: string }) => row.id)], [[], [`g3-${run}`]]);
  const employee = `agent-${run}`;
  await client.query(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Bot',$1,'custom','','standard',true,true,'custom',$4)`, [employee, org, bot, alice]);
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at) VALUES
    ($1,$2,$3,$4,'','{"kind":"tool_result","hidden":true}'::jsonb,timestamp '2026-04-01 10:06:00')`, [`c5-${run}`, org, channel, alice]);
  const unread = answer(await fetchUnread({ caller_employee_slug: employee }, { org_id: org, employee_id: employee, employee_slug: employee, trust_level: 'standard' } as any) as any);
  const ids = JSON.stringify(unread);
  assert.ok(ids.includes(`c1-${run}`) && !ids.includes(`c5-${run}`), 'an agent reads the visible messages only');

  // 7. Who took a decision in a thread did not reply there.
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,metadata,created_at) VALUES
    ($1,$2,$3,$4,'',$5,'{"kind":"tool_result","hidden":true}'::jsonb,timestamp '2026-04-01 10:07:00'),
    ($6,$2,$3,$7,'A later reply',$5,NULL,timestamp '2026-04-01 10:08:00')`,
  [`cr2-${run}`, org, channel, alice, rootId, `cr3-${run}`, bot]);
  const notify = () => notifyThreadRepliers({
    orgId: org, spaceId: channel, space: { type: 'public', name: 'general' }, parentId: rootId, replyId: `cr3-${run}`,
    senderName: 'Bot', body: 'A later reply', excludeUserIds: [bot, bob], noticeId: (userId) => `notice-${userId}`,
  });
  await notify();
  assert.deepEqual((await client.query('SELECT user_id FROM notifications WHERE org_id = $1', [org])).rows, [], 'no notice of a later reply');

  // With a visible earlier reply instead, the same delivery must reach Alice.
  await client.query("UPDATE messages SET metadata = NULL, content = 'Earlier reply' WHERE org_id = $1 AND id = $2", [org, `cr2-${run}`]);
  await notify();
  assert.deepEqual((await client.query('SELECT user_id FROM notifications WHERE org_id = $1', [org])).rows, [{ user_id: alice }]);
  await client.query('DELETE FROM notifications WHERE org_id = $1', [org]);
});

test('the unread count of a room with 4,000 messages reads what is new, not what was read', { skip }, async (t) => {
  // As in a real workspace the room's messages lie between those of other rooms.
  await client.query(`INSERT INTO spaces(id,org_id,name,type,is_archived)
    SELECT $1 || '-' || n, $2, 'neighbour ' || n, 'public', false FROM generate_series(0, 6) n`, [`next-${run}`, org]);
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at)
    SELECT $1 || '-' || n || room.mark, $2, room.id, $4,
      CASE WHEN n > 3990 THEN '' ELSE 'msg ' || n END,
      CASE WHEN n > 3990 THEN '{"kind":"tool_result","hidden":true}'::jsonb ELSE NULL END,
      timestamp '2026-01-01 00:00:00' + n * interval '1 minute'
    FROM generate_series(1, 4000) n, LATERAL (VALUES ($3::text, ''), ($5::text || '-' || (n % 7), '-next')) room(id, mark)
    ORDER BY n`, [`m-${run}`, org, bigRoom, bob, `next-${run}`]);
  await freshIndex();
  for (const table of ['messages', 'spaces', 'space_members']) await client.query(`ANALYZE ${table}`);

  const badges = await get(alice, '/api/spaces/unread') as Array<{ space_id: string; unread: number }>;
  assert.equal(badges.find((r) => r.space_id === bigRoom)?.unread, 40, '40 visible unread messages, without the 10 hidden ones');

  type Plan = { 'Node Type': string; 'Relation Name'?: string; 'Actual Loops': number; Plans?: Plan[]; [key: string]: unknown };
  const stmt = seen[0]!;
  const explain = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${stmt.text}`, stmt.values);
  const root = explain.rows[0]['QUERY PLAN'][0].Plan as Plan;
  t.diagnostic(JSON.stringify(root));
  const reads: Plan[] = [];
  const walk = (node: Plan) => { if (node['Relation Name'] === 'messages') reads.push(node); node.Plans?.forEach(walk); };
  walk(root);
  assert.ok(reads.length > 0, 'the plan reads messages');
  assert.deepEqual(reads.filter((node) => node['Node Type'] === 'Seq Scan'), [], 'the table is not read from end to end');
  const rows = reads.reduce((sum, node) => sum + node['Actual Loops']
    * (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0) + Number(node['Rows Removed by Index Recheck'] ?? 0)), 0);
  assert.ok(rows < 400, `50 of the room's 4,000 messages are new; the count looked at ${rows}`);
});

test('counting unread messages opens the details of none of them', { skip }, async (t) => {
  // Answers of an agent carry their steps with them: too long to lie in the row itself.
  const room = `long-${run}`;
  await client.query("INSERT INTO spaces(id,org_id,name,type,is_archived) VALUES($1,$2,'long answers','dm',false)", [room, org]);
  await client.query("INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES(gen_random_uuid()::text,$1,$2,timestamp '2026-02-01')", [room, alice]);
  await client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,metadata,created_at)
    SELECT $1 || '-' || n, $2, $1, $3, 'Answer ' || n, jsonb_build_object('is_agent_reply', true, 'agent_blocks',
      (SELECT string_agg(md5(n || '-' || part), '') FROM generate_series(1, 250) part)), timestamp '2026-02-02' + n * interval '1 minute'
    FROM generate_series(1, 300) n`, [room, org, bot]);
  await freshIndex();
  await client.query('ANALYZE messages');
  const counts: Array<[string, string, (text: string) => boolean, (answer: any) => number | undefined]> = [
    ['the sidebar', '/api/spaces/unread', (text) => text.includes('unread_count'), (answer) => answer.find((row: any) => row.space_id === room)?.unread],
    ['Home', '/api/dashboard?tz=UTC', (text) => text.includes('unread_count'), (answer) => answer.unread_spaces.find((row: any) => row.space_id === room)?.unread_count],
    ['the Inbox', '/api/inbox?kind=dm_unread', (text) => text.includes('MAX(') && text.includes('"messages"'), (answer) => answer.items.find((item: any) => item.dm.space_id === room)?.dm.unread_count],
  ];
  // As a statement is planned that has been used often: without the values it is called with.
  const literal = (value: unknown) => client.escapeLiteral(Array.isArray(value) ? `{${value.map((item) => JSON.stringify(item)).join(',')}}` : String(value));
  await client.query('SET plan_cache_mode = force_generic_plan');
  for (const [place, path, isCount, counted] of counts) {
    assert.equal(counted(await get(alice, path)), 300, `${place} counts the 300 answers`);
    const statements = seen.filter(({ text }) => isCount(text));
    assert.ok(statements.length > 0, `${place} counts`);
    let pages = 0;
    for (const { text, values } of statements) {
      await client.query({ text: `PREPARE counting AS ${text}` });
      const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE counting(${values.map(literal).join(', ')})`);
      await client.query('DEALLOCATE counting');
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      pages += plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    }
    t.diagnostic(`${place}: ${pages} pages`);
    // A page for each message at the worst, and some for the way there; opening one answer's details takes three more.
    assert.ok(pages < 600, `${place} read ${pages} pages to count 300 messages`);
  }
  await client.query('RESET plan_cache_mode');
});
