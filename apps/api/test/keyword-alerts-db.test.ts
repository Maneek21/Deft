/**
 * Keyword alerts (Settings → Profile → Keyword alerts), through the real
 * message route and database: a new channel message or thread reply holding
 * one of a member's saved keywords, as a whole word in any letter case, gives
 * that member one needs-you alert with the message's text, under the
 * notification policy (do-not-disturb, a muted room) and only for people in
 * the room. Never for their own message, never on top of a mention, never in
 * a direct message (which tells everyone in it already).
 *
 * Made-up people only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { setupSocket } from '../src/socket.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const people: string[] = [];
let client: pg.Client;
let routes: Hono;
let io: ReturnType<typeof setupSocket>;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const originalPreviews = env.PUSH_MESSAGE_PREVIEWS_ENABLED;
const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function person(name: string, keywords: string[] = [], options: { dnd?: boolean; legacyOnly?: boolean } = {}) {
  const id = randomUUID(); people.push(id);
  const preferences = options.legacyOnly ? {} : { keywords };
  await q(`INSERT INTO users(id,email,name,kind,is_agent,status_text,notification_preferences,notification_keywords)
    VALUES($1,$2,$3,'human',false,$4,$5,$6)`,
  [id, `${id}@example.test`, name, options.dnd ? 'Do Not Disturb' : null, preferences, options.legacyOnly ? keywords : null]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, id]);
  return id;
}
async function room(name: string, members: string[], type = 'public') {
  const id = randomUUID();
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, org, name, type, members[0]]);
  for (const user of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  return id;
}
async function post(actor: string, space: string, content: string, parent?: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `keyword-${actor}`, role: 'member' } as never);
    await next();
  });
  app.route('/api/messages', routes);
  const res = await app.request(`/api/messages/${space}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, ...(parent ? { parent_id: parent } : {}) }),
  });
  const data = await res.json() as { id: string };
  assert.equal(res.status, 201, JSON.stringify(data));
  await settleMessageAlerts(org);
  return data.id;
}
/** Every notification about message `id`, by recipient. */
async function told(id: string) {
  const rows = (await q(`SELECT user_id, type, title, body, link, metadata FROM notifications
    WHERE org_id=$1 AND (metadata->>'message_id'=$2 OR link LIKE '%' || $2 || '%')`, [org, id])).rows;
  return rows as Array<{ user_id: string; type: string; title: string; body: string | null; link: string; metadata: Record<string, unknown> }>;
}
async function keywordAlerts(id: string, user: string) {
  return (await told(id)).filter(row => row.user_id === user && row.metadata.keyword_alert === true);
}

let ana = '', ben = '', cara = '', dan = '', eve = '', finn = '', gus = '', hal = '', ivy = '';
let launchRoom = '';

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = true;
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Keyword alerts', `keyword-alerts-${org}`]);
  ana = await person('Ana Example');
  ben = await person('Ben Example', ['launch', 'go live']);
  cara = await person('Cara Example', ['launch']);
  dan = await person('Dan Example', ['launch'], { dnd: true });
  eve = await person('Eve Example', ['launch']);
  finn = await person('Finn Example', ['launch']);
  gus = await person('Gus Example', ['launch']);
  hal = await person('Hal Example', ['Launch'], { legacyOnly: true });
  ivy = await person('Ivy Example', ['Gus']);
  launchRoom = await room('launch-room', [ana, ben, cara, dan, finn, gus, hal, ivy]);
  await q('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', [launchRoom, cara]);
  await q("UPDATE space_members SET notification_level='mentions' WHERE space_id=$1 AND user_id=$2", [launchRoom, finn]);
  routes = (await import('../src/routes/messages.js')).messageRoutes;
  io = setupSocket(createServer());
});

after(async () => {
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = originalPreviews;
  if (client && !unavailable) {
    await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id=$1)', [org]).catch(() => undefined);
    for (const table of ['job_queue', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'native_reference_states']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
    }
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
    await q('UPDATE messages SET parent_id=NULL WHERE org_id=$1', [org]);
    await q('DELETE FROM messages WHERE org_id=$1', [org]);
    await q('DELETE FROM spaces WHERE org_id=$1', [org]);
    await q('DELETE FROM org_members WHERE org_id=$1', [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [people]);
  }
  io?.close();
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('a channel message holding a saved keyword gives that member one needs-you alert with the text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ana, launchRoom, 'The Launch is on Friday at 9.');
  const alerts = await keywordAlerts(id, ben);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.type, 'mention');
  assert.equal(alerts[0]!.title, 'Ana Example said "launch" in #launch-room');
  assert.equal(alerts[0]!.body, 'The Launch is on Friday at 9.');
  assert.equal((await told(id)).filter(row => row.user_id === ben).length, 1, 'one alert for the message, not a room notice too');
  const [item] = (await q(`SELECT * FROM attention_items WHERE org_id=$1 AND user_id=$2 AND source_type='message' AND source_id=$3`, [org, ben, id])).rows;
  assert(item, 'it is in Ben\'s Inbox');
  assert.equal(item.lane, 'needs_you');
  assert.equal(item.kind, 'mention');
  const { attentionPushPayload } = await import('../src/lib/web-push.js');
  const { db } = await import('../src/lib/db.js');
  const { attentionItems } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(attentionItems).where(eq(attentionItems.id, item.id));
  const alert = JSON.parse(await attentionPushPayload(row!)) as { title: string; body: string };
  assert.deepEqual({ title: alert.title, body: alert.body }, { title: 'Ana Example in #launch-room', body: 'The Launch is on Friday at 9.' });
  await q("UPDATE users SET notification_preferences = notification_preferences || '{\"push\":{\"enabled\":true,\"chat\":true,\"message_previews\":false}}'::jsonb WHERE id=$1", [ben]);
  try {
    assert.equal((JSON.parse(await attentionPushPayload(row!)) as { body: string }).body, 'New message', 'the alert text follows Ben\'s own setting');
  } finally {
    await q("UPDATE users SET notification_preferences = notification_preferences - 'push' WHERE id=$1", [ben]);
  }
});

test('whole words or phrases only, any letter case', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.equal((await keywordAlerts(await post(ana, launchRoom, 'We are relaunching the prelaunch site.'), ben)).length, 0, 'not inside a longer word');
  assert.equal((await keywordAlerts(await post(ana, launchRoom, 'LAUNCH!'), ben)).length, 1);
  assert.equal((await keywordAlerts(await post(ana, launchRoom, 'We **go\n live** at noon'), ben)).length, 1, 'a phrase across spaces and markup');
  assert.equal((await keywordAlerts(await post(ana, launchRoom, 'golive is a typo'), ben)).length, 0);
  assert.equal((await keywordAlerts(await post(ana, launchRoom, 'Launch, then go live.'), ben)).length, 1, 'two keywords, still one alert');
});

test('keywords saved only in the older field count too', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.equal((await keywordAlerts(await post(ana, launchRoom, 'launch day'), hal)).length, 1);
});

test('never for your own message, and the notification policy still decides', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ben, launchRoom, 'launch checklist is done');
  assert.equal((await keywordAlerts(id, ben)).length, 0, 'not for his own message');
  const other = await post(ana, launchRoom, 'launch moved to Monday');
  assert.equal((await keywordAlerts(other, cara)).length, 0, 'a muted room tells nothing');
  assert.equal((await told(other)).filter(row => row.user_id === cara).length, 0);
  // As with a tag (do-not-disturb.ts): Do Not Disturb still puts it in the Inbox; only the browser alert is held.
  assert.equal((await keywordAlerts(other, dan)).length, 1, 'do not disturb still gets the Inbox item');
  // This message's item only: Dan matches the earlier tests' messages too.
  assert.equal((await q("SELECT 1 FROM attention_items WHERE org_id=$1 AND user_id=$2 AND lane='needs_you' AND source_type='message' AND source_id=$3",
    [org, dan, other])).rowCount, 1);
  assert.equal((await keywordAlerts(other, finn)).length, 1, 'a room set to mentions only still tells keywords, as it tells mentions');
});

test('only people in the room: someone outside a public room hears nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ana, launchRoom, 'launch notes are pinned');
  assert.equal((await told(id)).filter(row => row.user_id === eve).length, 0);
  const secret = await room('secret-room', [ana, ben], 'private');
  const inside = await post(ana, secret, 'launch budget');
  assert.equal((await keywordAlerts(inside, ben)).length, 1, 'a private room member is told');
  assert.equal((await keywordAlerts(inside, gus)).length, 0, 'a non-member of a private room is not');
});

test('a mention already tells the person: no keyword alert on top', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ana, launchRoom, `<@${gus}|Gus Example> launch review?`);
  const forGus = (await told(id)).filter(row => row.user_id === gus);
  assert.equal(forGus.length, 1);
  assert.equal(forGus[0]!.metadata.keyword_alert, undefined, 'the mention, not a keyword alert');
});

test('a direct message tells its people already: no keyword alert there', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const dm = await room('ana-ben', [ana, ben], 'dm');
  const id = await post(ana, dm, 'launch plan attached');
  assert.equal((await keywordAlerts(id, ben)).length, 0);
  assert.equal((await told(id)).filter(row => row.user_id === ben).length, 1, 'just the direct message notice');
});

test('a thread reply alerts too, and the parent\'s author keeps only their reply notice', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ana, launchRoom, 'Release plan');
  const reply = await post(gus, launchRoom, 'launch slips a day', parent);
  const alerts = await keywordAlerts(reply, ben);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.link, `/chat?space=${launchRoom}&message=${reply}&thread=${parent}`);
  const bensParent = await post(ben, launchRoom, 'Go-live checklist');
  const answer = await post(ana, launchRoom, 'launch is green', bensParent);
  const forBen = (await told(answer)).filter(row => row.user_id === ben);
  assert.equal(forBen.length, 1, 'one notice');
  assert.equal(forBen[0]!.metadata.keyword_alert, undefined, 'the reply notice');
});

test('a name in a mention is not a keyword: only words someone wrote count', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const tagged of [
    `<@${gus}|Gus Example> can you check?`,
    `<p><span data-mention-uuid="${gus}">@Gus Example</span> can you check?</p>`,
    `<p><span data-deft-ref-kind="person" data-deft-ref-id="${gus}">@Person</span> can you check?</p>`,
  ]) {
    assert.equal((await keywordAlerts(await post(ana, launchRoom, tagged), ivy)).length, 0, tagged);
  }
  assert.equal((await keywordAlerts(await post(ana, launchRoom, 'ask Gus about it'), ivy)).length, 1, 'the word itself still counts');
});

test('someone in the thread gets the keyword alert alone, not a thread notice too', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ana, launchRoom, 'Plan B');
  await post(ben, launchRoom, 'following along', parent);
  const answer = await post(ana, launchRoom, 'launch moves to Tuesday', parent);
  const forBen = (await told(answer)).filter(row => row.user_id === ben);
  assert.equal(forBen.length, 1, JSON.stringify(forBen.map(row => row.metadata)));
  assert.equal(forBen[0]!.metadata.keyword_alert, true);
});

test('nobody is told who has left, is switched off, or cleared their keywords', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [org, gus]);
  try {
    assert.equal((await keywordAlerts(await post(ana, launchRoom, 'launch at noon'), gus)).length, 0, 'not a deactivated member');
  } finally { await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [org, gus]); }
  await q(`UPDATE users SET notification_preferences = notification_preferences || '{"channels":{"chat":false}}'::jsonb WHERE id=$1`, [gus]);
  try {
    assert.equal((await keywordAlerts(await post(ana, launchRoom, 'launch at one'), gus)).length, 0, 'not with chat alerts off');
  } finally { await q("UPDATE users SET notification_preferences = notification_preferences - 'channels' WHERE id=$1", [gus]); }
  await q(`UPDATE users SET notification_preferences = '{"keywords":[]}'::jsonb WHERE id=$1`, [hal]);
  try {
    assert.equal((await keywordAlerts(await post(ana, launchRoom, 'launch at two'), hal)).length, 0, 'an emptied list overrides the older field');
  } finally { await q("UPDATE users SET notification_preferences = '{}'::jsonb WHERE id=$1", [hal]); }
});

test('words in scripts with vowel signs, and accents however they are typed', async () => {
  const { matchedKeyword } = await import('../src/lib/keyword-alerts.js');
  assert.equal(matchedKeyword('किताब पढ़ो', ['क']), null, 'a letter is not a word inside a longer one');
  assert.equal(matchedKeyword('किताब पढ़ो', ['पढ़']), null);
  assert.equal(matchedKeyword('मेरी किताब यहाँ है', ['किताब']), 'किताब');
  assert.equal(matchedKeyword('meet at the café', ['café']), 'café', 'a composed keyword, decomposed text');
  assert.equal(matchedKeyword('meet at the café', ['café']), 'café', 'and the other way');
});

test('a group handle is a mention: its name is no keyword', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const jo = await person('Jo Example', ['design']);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), launchRoom, jo]);
  const group = randomUUID();
  await q('INSERT INTO user_groups(id,org_id,name,handle,created_by) VALUES($1,$2,$3,$4,$5)', [group, org, 'Design', 'design', ana]);
  await q('INSERT INTO user_group_members(id,group_id,user_id) VALUES($1,$2,$3)', [randomUUID(), group, gus]);
  try {
    const id = await post(ana, launchRoom, '@design can you review the banner?');
    assert.equal((await told(id)).filter(row => row.user_id === gus && row.title.endsWith('mentioned you')).length, 1, 'the group is tagged');
    assert.equal((await keywordAlerts(id, jo)).length, 0, 'the handle is who was tagged, not a word anyone wrote');
    assert.equal((await keywordAlerts(await post(ana, launchRoom, 'the design review is at 3'), jo)).length, 1, 'the word itself still counts');
  } finally {
    await q('DELETE FROM user_group_members WHERE group_id=$1', [group]);
    await q('DELETE FROM user_groups WHERE id=$1', [group]);
  }
});

test('the Inbox item carries the message\'s text, not its markup', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ana, launchRoom, `<p>Draft is in <a href="/docs/${'x'.repeat(170)}">the folder</a>. The launch is Friday.</p>`);
  const [alert] = await keywordAlerts(id, ben);
  assert(alert, 'Ben is told');
  assert.doesNotMatch(alert.body ?? '', /<|href=/, 'no markup in the Inbox text');
  assert.match(alert.body ?? '', /The launch is Friday/);
});

test('keyword previews escape literal < and & after cutting the text at 200 without splitting an emoji', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const prefix = 'launch if 2 < 3 & ready ';
  for (const length of [199, 200]) {
    const text = prefix.padEnd(length, 'x');
    const id = await post(ana, launchRoom, `${text}🚀 later`);
    const [alert] = await keywordAlerts(id, ben);
    assert.equal(alert?.body, 'launch if 2 &lt; 3 &amp; ready ' + 'x'.repeat(199 - prefix.length) + '…');
  }
});

test('@here and @all do not match saved keywords, but the same words in prose do', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const lee = await person('Lee Example', ['here', 'all']);
  const space = await room('announcements', [ana, lee]);
  for (const word of ['here', 'all']) {
    assert.equal((await keywordAlerts(await post(ana, space, `@${word} please read`), lee)).length, 0);
    assert.equal((await keywordAlerts(await post(ana, space, `please read ${word}`), lee)).length, 1);
  }
});

test('a text presentation selector (U+FE0E) still matches a saved emoji keyword', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const kai = await person('Kai Example', ['❤']);
  const space = await room('feedback', [ana, kai]);
  const id = await post(ana, space, 'love ❤\uFE0E it');
  assert.equal((await keywordAlerts(id, kai)).length, 1);
});

test('emoji presentation does not hide a keyword, and a long run of broken mentions is searched quickly', async () => {
  const { matchedKeyword, keywordSearchText } = await import('../src/lib/keyword-alerts.js');
  assert.equal(matchedKeyword('love ❤️ it', ['❤']), '❤');
  assert.equal(matchedKeyword('love ❤ it', ['❤️']), '❤️');
  for (const broken of ['&lt;@a|'.repeat(14_000), '<@a|'.repeat(25_000), '<span data-mention-uuid="a">'.repeat(4_000)]) {
    const started = performance.now();
    keywordSearchText(broken);
    assert(performance.now() - started < 250, `${Math.round(performance.now() - started)} ms for ${broken.slice(0, 12)}…`);
  }
});
