/**
 * A reply in a thread tells the people who replied there before, not only the
 * parent's author. Made-up people throughout.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/thread-reply-notifications-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { sendMessageAlerts } from '../src/lib/message-alerts.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const names = ['Ada', 'Ben', 'Cara', 'Dev', 'Eli', 'Fay', 'Gus', 'Hal', 'Mira', 'Bot'] as const;
const ids = Object.fromEntries(names.map((name) => [name, randomUUID()])) as Record<(typeof names)[number], string>;
const extra: string[] = Array.from({ length: 52 }, () => randomUUID());
const S = { general: randomUUID(), group: randomUUID(), crowd: randomUUID() };
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let app: Hono | undefined;

async function postWithoutSettling(actor: string, space: string, content: string, parentId?: string): Promise<string> {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: orgId, email: `${actor}@example.test`, sid: `thread-${actor}`, role: 'member' } as any);
    await next();
  });
  hono.route('/', app!);
  const response = await hono.request(`/api/messages/${space}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(parentId ? { content, parent_id: parentId } : { content }),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return JSON.parse(text).id as string;
}

async function post(actor: string, space: string, content: string, parentId?: string): Promise<string> {
  const id = await postWithoutSettling(actor, space, content, parentId);
  await settleMessageAlerts(orgId);
  return id;
}

/** Seeds a reply straight into the table, as if it was posted earlier. */
async function seedReply(user: string, space: string, parentId: string, minutesAgo: number, deleted = false): Promise<void> {
  await client!.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,is_deleted,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7, now() - ($8 || ' minutes')::interval)`,
  [randomUUID(), orgId, space, user, `earlier reply ${minutesAgo}`, parentId, deleted, String(minutesAgo)]);
}

async function noticesFor(replyId: string): Promise<Array<{ user_id: string; type: string; title: string; body: string; link: string; metadata: any }>> {
  const { rows } = await client!.query(`SELECT user_id, type, title, body, link, metadata FROM notifications
    WHERE org_id=$1 AND (metadata->>'message_id'=$2 OR link LIKE '%message=' || $2 || '%')`, [orgId, replyId]);
  return rows;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Thread replies', `thread-replies-${orgId}`]);
  const people: Array<[string, string]> = [...names.map((name) => [ids[name], name] as [string, string]), ...extra.map((id, i) => [id, `Crowd ${i}`] as [string, string])];
  for (const [id, name] of people) {
    const agent = id === ids.Bot;
    await q('INSERT INTO users(id,email,name,kind,is_agent,status_text) VALUES($1,$2,$3,$4,$5,$6)',
      [id, `${id}@example.test`, name, agent ? 'agent' : 'human', agent, id === ids.Eli ? 'Do Not Disturb' : null]);
    await q(`INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')`, [randomUUID(), orgId, id]);
  }
  const spaceRows: Array<[string, string, string[]]> = [
    [S.general, 'public', names.map((name) => ids[name])],
    [S.group, 'group_dm', [ids.Ada, ids.Ben, ids.Cara]],
    [S.crowd, 'public', [ids.Ada, ids.Cara, ...extra]],
  ];
  for (const [id, type, members] of spaceRows) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, `room-${id.slice(0, 8)}`, type, ids.Ada]);
    for (const member of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, member]);
  }
  app = new Hono().route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes);
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]).catch(() => undefined);
    for (const table of ['attention_events', 'attention_items', 'notifications']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]).catch(() => undefined);
    }
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('UPDATE messages SET parent_id=NULL WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [[...Object.values(ids), ...extra]]).catch(() => undefined);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('a thread reply tells earlier repliers, and only the people it should', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ids.Ada, S.general, 'Who can cover the Friday stand-up?');
  await post(ids.Ben, S.general, 'I can, if Cara takes Monday.', parent);
  // Earlier repliers who must hear nothing: an agent, a person on Do Not
  // Disturb, one who left the channel, one whose account was deactivated, and
  // one whose only reply was deleted. Mira replied too and is @mentioned below.
  await seedReply(ids.Bot, S.general, parent, 5);
  await seedReply(ids.Eli, S.general, parent, 5);
  await seedReply(ids.Fay, S.general, parent, 5);
  await seedReply(ids.Gus, S.general, parent, 5);
  await seedReply(ids.Hal, S.general, parent, 5, true);
  await seedReply(ids.Mira, S.general, parent, 5);
  await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [S.general, ids.Fay]);
  await client!.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, ids.Gus]);

  const reply = await post(ids.Cara, S.general, `Monday works. <@${ids.Mira}|Mira> can you check the room?`, parent);
  const notices = await noticesFor(reply);
  const byUser = (user: string) => notices.filter((notice) => notice.user_id === user);

  // Ben, an earlier replier, is told about Cara's reply.
  const [ben, ...moreBen] = byUser(ids.Ben);
  assert.ok(ben, `Ben should hear about the reply: ${JSON.stringify(notices)}`);
  assert.equal(moreBen.length, 0);
  assert.equal(ben.type, 'message');
  assert.equal(ben.title, `Cara replied in a thread in #room-${S.general.slice(0, 8)}`);
  assert.ok(ben.body.startsWith('Monday works.'), ben.body);
  assert.ok(ben.link.includes(`message=${reply}`) && ben.link.includes(`thread=${parent}`), ben.link);
  assert.equal(ben.metadata.attention_dedupe_key, `thread:${parent}`);
  assert.equal(ben.metadata.is_direct_message, false);

  // Nobody else gets a thread notice.
  for (const name of ['Cara', 'Dev', 'Bot', 'Eli', 'Fay', 'Gus', 'Hal'] as const) {
    assert.deepEqual(byUser(ids[name]), [], `${name} must not be notified`);
  }
  // Mira is @mentioned: one mention, no second notice.
  assert.deepEqual(byUser(ids.Mira).map((notice) => notice.type), ['mention']);
  // Ada, the parent's author, keeps the notice she had before; it opens the reply.
  const ada = byUser(ids.Ada);
  assert.equal(ada.length, 1, JSON.stringify(ada));
  assert.equal(ada[0]!.type, 'mention');
  assert.equal(ada[0]!.title, 'Cara replied to your message');
  assert.ok(ada[0]!.link.includes(`message=${reply}`) && ada[0]!.link.includes(`thread=${parent}`), ada[0]!.link);
  assert.equal(ada[0]!.metadata.attention_dedupe_key, `mention:${parent}`);
});

test('a thread reply in a group conversation is worded as a direct message', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ids.Ada, S.group, 'Lunch on Thursday?');
  await post(ids.Ben, S.group, 'Yes please.', parent);
  const reply = await post(ids.Cara, S.group, 'Count me in.', parent);
  const notices = (await noticesFor(reply)).filter((notice) => notice.type === 'message');
  assert.deepEqual(notices.map((notice) => notice.user_id), [ids.Ben]);
  assert.equal(notices[0]!.title, 'Cara replied in a thread in your direct message');
  assert.equal(notices[0]!.metadata.is_direct_message, true);
});

test('with more than 50 earlier repliers, the 50 most recent are told', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ids.Ada, S.crowd, 'Sign up for the site visit here.');
  // extra[0] replied longest ago, extra[51] most recently.
  for (const [index, user] of extra.entries()) await seedReply(user, S.crowd, parent, 200 - index);
  const reply = await post(ids.Cara, S.crowd, 'Bus leaves at 8.', parent);
  const told = (await noticesFor(reply)).filter((notice) => notice.type === 'message').map((notice) => notice.user_id).sort();
  assert.equal(told.length, 50);
  assert.deepEqual(told, extra.slice(2).sort());
});

test('a delayed thread reply notifies only people who replied strictly before it, not later repliers', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ids.Ada, S.general, 'Delayed delivery thread root');
  // Ben replies before Cara's held-back reply.
  await post(ids.Ben, S.general, 'Earlier reply from Ben', parent);
  // Cara posts while message-alerts delivery is held back; Dev replies strictly afterwards.
  const heldReply = await postWithoutSettling(ids.Cara, S.general, 'Held-back reply from Cara', parent);
  const laterReply = await postWithoutSettling(ids.Dev, S.general, 'Later reply from Dev', parent);

  await settleMessageAlerts(orgId);

  const heldThreadNotices = (await noticesFor(heldReply)).filter((n) => n.type === 'message');
  assert.deepEqual(heldThreadNotices.map((n) => n.user_id), [ids.Ben], 'Dev replied after Cara and must not be notified for Cara');
  const heldParentNotices = (await noticesFor(heldReply)).filter((n) => n.user_id === ids.Ada);
  assert.deepEqual(heldParentNotices.map((n) => n.type), ['mention']);

  // Re-running delivery for the same reply must stay deduplicated.
  await sendMessageAlerts({ orgId, spaceId: S.general, messageId: heldReply, mentionedUserIds: [], nativeRecipientIds: [] });
  assert.equal((await noticesFor(heldReply)).filter((n) => n.user_id === ids.Ben).length, 1);

  // Dev's later reply still notifies both Ben and Cara who replied before Dev.
  const laterThreadNotices = (await noticesFor(laterReply)).filter((n) => n.type === 'message');
  assert.deepEqual(laterThreadNotices.map((n) => n.user_id).sort(), [ids.Ben, ids.Cara].sort());

  // 50-participant limit: a reply posted AFTER the held-back reply must not promote an older participant into the top 50.
  const crowdParent = await post(ids.Ada, S.crowd, 'Crowd delayed thread root');
  for (const [index, user] of extra.entries()) await seedReply(user, S.crowd, crowdParent, 200 - index);
  const heldCrowdReply = await postWithoutSettling(ids.Cara, S.crowd, 'Held-back crowd reply', crowdParent);
  await postWithoutSettling(extra[0]!, S.crowd, 'Later follow-up from oldest participant', crowdParent);
  await settleMessageAlerts(orgId);

  const toldCrowd = (await noticesFor(heldCrowdReply)).filter((n) => n.type === 'message').map((n) => n.user_id).sort();
  assert.equal(toldCrowd.length, 50);
  assert.deepEqual(toldCrowd, extra.slice(2).sort(), 'later reply must not inflate max(created_at) for an earlier held-back notice');
});

test('a delayed thread reply breaks same-timestamp ties by message id and preserves microsecond order', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const tieSpace = randomUUID();
  const early = '2026-06-01T11:00:00.000000Z';
  const tieAt = '2026-06-01T12:00:00.123456Z';
  const beforeMicro = '2026-06-01T12:00:00.123455Z';
  const afterMicro = '2026-06-01T12:00:00.123457Z';
  const tieMembers = [ids.Ada, ids.Ben, ids.Cara, ids.Dev, ids.Mira, ids.Hal];
  await client!.query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)',
    [tieSpace, orgId, `tie-${tieSpace.slice(0, 8)}`, 'public', ids.Ada]);
  for (const member of tieMembers) {
    await client!.query('INSERT INTO space_members(id,space_id,user_id,joined_at) VALUES($1,$2,$3,$4)',
      [randomUUID(), tieSpace, member, early]);
  }
  const parentId = randomUUID();
  await client!.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at)
    VALUES($1,$2,$3,$4,'Tie root',NULL,$5)`, [parentId, orgId, tieSpace, ids.Ada, early]);

  const tail = randomUUID().slice(24);
  const idEarlierTie = `11111111-1111-4111-8111-${tail}`;
  const idTarget = `22222222-2222-4222-8222-${tail}`;
  const idLaterTie = `33333333-3333-4333-8333-${tail}`;
  // Reversed ids across 1-microsecond boundaries prove created_at takes precedence without millisecond truncation.
  const idMicroBefore = `99999999-9999-4999-8999-${tail}`;
  const idMicroAfter = `00000000-0000-4000-8000-${tail}`;

  await client!.query(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at) VALUES
    ($1,$6,$7,$8,'Tie before',$13,$14),
    ($2,$6,$7,$9,'Target reply',$13,$14),
    ($3,$6,$7,$10,'Tie after',$13,$14),
    ($4,$6,$7,$11,'Micro before',$13,$15),
    ($5,$6,$7,$12,'Micro after',$13,$16)`,
  [idEarlierTie, idTarget, idLaterTie, idMicroBefore, idMicroAfter,
    orgId, tieSpace, ids.Ben, ids.Cara, ids.Dev, ids.Mira, ids.Hal,
    parentId, tieAt, beforeMicro, afterMicro]);

  await sendMessageAlerts({ orgId, spaceId: tieSpace, messageId: idTarget, mentionedUserIds: [], nativeRecipientIds: [] });

  const threadTold = (await noticesFor(idTarget)).filter((n) => n.type === 'message').map((n) => n.user_id).sort();
  assert.deepEqual(threadTold, [ids.Ben, ids.Mira].sort(), 'only strictly earlier (created_at, id) repliers may be notified');
  const parentTold = (await noticesFor(idTarget)).filter((n) => n.user_id === ids.Ada).map((n) => n.type);
  assert.deepEqual(parentTold, ['mention']);
});
