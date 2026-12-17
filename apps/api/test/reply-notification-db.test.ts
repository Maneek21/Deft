/**
 * Text that outlives its message, part two.
 *
 *   - "X replied to your message": the notification's body is the reply's
 *     text. It names the reply, so
 *     deleting the reply removes the text from the notification list, the
 *     inbox, the outside-agent inbox tool and the needs-you list. A row
 *     written before that names no reply and returns no reply text at all.
 *   - Link previews are fetched after the response: a message deleted in the
 *     meantime gets no preview and the space is told nothing.
 *   - The newer mention check and the needs-you list agree with the space
 *     check on archived public spaces: readable by people in them only.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/reply-notification-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import { createServer } from 'node:http';
import { sql } from 'drizzle-orm';
import { notifications } from '@deft/db/schema';
import { Hono } from 'hono';
import pg from 'pg';
import { htmlToText } from '@deft/shared/rich-text';
import { closeDb, db } from '../src/lib/db.js';
import { syncNotificationToAttention, upsertAttentionItem, filterVisibleAttentionItems } from '../src/lib/attention.js';
import { setupSocket } from '../src/socket.js';
import { humanAttentionList, humanAttentionAcknowledge, humanAttentionSnooze, humanAttentionResolve, humanInboxList, humanInboxMarkRead, humanMessagePost, humanSendMessage, type HumanToolContext } from '../src/lib/mcp-tools/human.js';
import { handleNotificationAttentionSync } from '../src/workers/handlers/notification-attention-sync.js';
import { prepareDocumentSend } from '../src/lib/document-send.js';
import { handleBlockedAlert } from '../src/workers/handlers/blocked-alert.js';
import * as notificationDelivery from '../src/lib/notification-delivery.js';
const { emitVisibleNotification } = notificationDelivery;
import { nativeSourceAccessSql } from '../src/lib/native-mention-visibility.js';
import { withoutUnverifiableReplyText } from '../src/lib/reply-notification-text.js';
import { storeLinkPreviews } from '../src/routes/messages.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const ids = { alice: randomUUID(), bob: randomUUID(), carol: randomUUID() };
const S = { room: randomUUID(), pub: randomUUID() };
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let app: Hono | undefined;

async function call(actor: string, method: string, path: string, body?: unknown) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: orgId, email: `${actor}@example.test`, sid: `reply-${actor}`, role: 'member' } as any);
    await next();
  });
  hono.route('/', app!);
  const response = await hono.request(path, body === undefined
    ? { method }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await response.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: response.status, json, text };
}

const ctx = (user: string): HumanToolContext => ({
  org_id: orgId, user_id: user, role: 'member', scopes: ['read:messages', 'write:messages', 'read:workspace', 'write:workspace', 'read:wiki'], principal_kind: 'human',
} as HumanToolContext);
const toolText = (result: { content: Array<{ text: string }> }) => result.content.map((part) => part.text).join('\n');



/** The four places a notification's text can be read from, as text. */
async function places(actor: string): Promise<Record<string, string>> {
  const web = async (path: string) => { const r = await call(actor, 'GET', path); return `${r.status} ${r.text}`; };
  return {
    notifications: await web('/api/notifications'),
    inbox: await web('/api/inbox?include_read=1'),
    inbox_tool: toolText(await humanInboxList({ unread_only: false }, ctx(actor)) as any),
    needs_you: await web('/api/attention'),
    needs_you_tool: toolText(await humanAttentionList({}, ctx(actor)) as any),
  };
}

async function post(actor: string, space: string, content: string, parentId?: string): Promise<string> {
  const response = await call(actor, 'POST', `/api/messages/${space}`, parentId ? { content, parent_id: parentId } : { content });
  assert.equal(response.status, 201, response.text);
  return response.json.id as string;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Reply notifications', `reply-notifications-${orgId}`]);
  for (const [name, id] of Object.entries(ids)) {
    await q(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)`, [id, `${id}@example.test`, name]);
    await q(`INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')`, [randomUUID(), orgId, id]);
  }
  // `room` is private (Alice and Bob); `pub` is public (Bob only: Carol and Alice have not joined).
  for (const [id, type, members] of [[S.room, 'private', [ids.alice, ids.bob]], [S.pub, 'public', [ids.bob]]] as const) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, `${type}-${id}`, type, ids.bob]);
    for (const member of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, member]);
  }
  app = new Hono()
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes)
    .route('/api/tasks', (await import('../src/routes/tasks.js')).taskRoutes)
    .route('/api/notifications', (await import('../src/routes/notifications.js')).notificationRoutes)
    .route('/api/inbox', (await import('../src/routes/inbox.js')).inboxRoutes)
    .route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]).catch(() => undefined);
    for (const table of ['oauth_audit_events', 'task_comments', 'task_activity', 'attention_events', 'attention_items', 'notifications', 'agent_actions', 'agent_nudges', 'tasks', 'projects']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]).catch(() => undefined);
    }
    await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await client.query('UPDATE messages SET parent_id=NULL WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]).catch(() => undefined);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('Alice posts, Bob replies "secret", Bob deletes the reply: the text is gone from all four places', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ids.alice, S.room, 'Where shall we meet?');
  const reply = await post(ids.bob, S.room, 'CANARY-SECRET at the usual place', parent);

  // The notification names the reply, and opens it in its thread.
  const stored = await client!.query(`SELECT body, link, metadata FROM notifications WHERE org_id=$1 AND user_id=$2`, [orgId, ids.alice]);
  assert.equal(stored.rows.length, 1, JSON.stringify(stored.rows));
  assert.equal(stored.rows[0].metadata.message_id, reply);
  assert.equal(stored.rows[0].metadata.space_id, S.room);
  assert.equal(stored.rows[0].link, `/chat?space=${S.room}&message=${reply}&thread=${parent}`);

  const before = await places(ids.alice);
  for (const [place, text] of Object.entries(before)) assert.ok(text.includes('CANARY-SECRET'), `${place} should show the reply while it exists: ${text}`);

  const deleted = await call(ids.bob, 'DELETE', `/api/messages/${reply}`);
  assert.equal(deleted.status, 200, deleted.text);

  const afterDelete = await places(ids.alice);
  for (const [place, text] of Object.entries(afterDelete)) assert.ok(!text.includes('CANARY-SECRET'), `${place} still returns the deleted reply's text: ${text}`);
  // Nothing was rewritten: the row still holds the text, it is simply not returned.
  const kept = await client!.query(`SELECT body FROM notifications WHERE org_id=$1 AND user_id=$2`, [orgId, ids.alice]);
  assert.ok(kept.rows[0].body.includes('CANARY-SECRET'));
  // A second reply to the same thread shows up again in one needs-you entry.
  await post(ids.bob, S.room, 'CANARY-SECOND thought', parent);
  const again = await places(ids.alice);
  assert.ok(again.needs_you.includes('CANARY-SECOND') && !again.needs_you.includes('CANARY-SECRET'), again.needs_you);
});

test('a reply notification written before the reply was named returns no reply text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(ids.alice, S.room, 'An older question');
  const live = await post(ids.bob, S.room, 'A live mention target');
  const insert = async (title: string, body: string, messageId: string) => {
    const [row] = await db.execute(sql`
      INSERT INTO notifications(id, org_id, user_id, type, title, body, link)
      VALUES (${randomUUID()}, ${orgId}, ${ids.alice}, 'mention', ${title}, ${body}, ${`/chat?space=${S.room}&message=${messageId}`})
      RETURNING *`).then((result: any) => result.rows ?? result);
    await syncNotificationToAttention({ ...row, created_at: new Date(row.created_at), updated_at: new Date(row.updated_at) } as any, { deliver: false });
  };
  // Shape of the rows written before this change: reply text in the body, the parent in the link, no metadata.
  await insert('bob replied to your message', 'CANARY-LEGACY reply text', parent);
  // An ordinary mention names the message its text comes from, and is unaffected.
  await insert('bob mentioned you', 'CANARY-MENTION text', live);

  const seen = await places(ids.alice);
  for (const [place, text] of Object.entries(seen)) {
    assert.ok(!text.includes('CANARY-LEGACY'), `${place} returns reply text that cannot be tied to a reply: ${text}`);
    assert.ok(text.includes('CANARY-MENTION'), `${place} should still show an ordinary mention: ${text}`);
  }
  // The notice itself stays, with its title and link.
  assert.ok(seen.notifications.includes('bob replied to your message'));
  assert.ok(seen.needs_you.includes('bob replied to your message'));

  // The helper only touches reply notices that name no reply.
  const row = { title: 'bob replied to your message', body: 'text', metadata: { message_id: 'm1' } };
  assert.equal(withoutUnverifiableReplyText(row), row);
  assert.equal(withoutUnverifiableReplyText({ title: 'bob replied to your message', body: 'text', metadata: null }).body, null);
  assert.equal(withoutUnverifiableReplyText({ title: 'bob mentioned you', body: 'text', metadata: null }).body, 'text');
});

test('a reply to a reply, from the web or an assistant, is stored under the thread\'s first message', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const root = await post(ids.alice, S.room, 'Where do we start?');
  const reply = await post(ids.bob, S.room, 'With the plan', root);
  const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
  const bob = ctx(ids.bob);
  const { tokenId } = await issuePersonalMcpToken({
    orgId, userId: ids.bob, createdBy: ids.bob, scopes: bob.scopes, name: 'Thread replies',
  });
  t.after(async () => { await client!.query('DELETE FROM mcp_tokens WHERE org_id=$1 AND id=$2', [orgId, tokenId]); });
  const connected = { ...bob, token_id: tokenId };
  const postArgs = { space_id: S.room, parent_id: reply, content: 'posted reply to a reply' };
  const sendArgs = { thread_id: reply, content: 'sent reply to a reply' };
  const effects = async () => (await client!.query(`SELECT
    (SELECT count(*) FROM messages WHERE org_id=$1) AS posts,
    (SELECT count(*) FROM job_queue WHERE org_id=$1) AS jobs,
    (SELECT count(*) FROM notifications WHERE org_id=$1) AS notices,
    (SELECT count(*) FROM oauth_audit_events WHERE org_id=$1) AS history`, [orgId])).rows;
  const before = await effects();
  for (const call of [() => humanMessagePost(postArgs, bob), () => humanSendMessage(sendArgs, bob)]) {
    assert.deepEqual(await call(), { isError: true, content: [{ type: 'text', text: 'FORBIDDEN: Invalid connection' }] });
    assert.deepEqual(await effects(), before);
  }
  const posted = {
    web: await post(ids.alice, S.room, 'web reply to a reply', reply),
    message_post: JSON.parse(toolText(await humanMessagePost(postArgs, connected))).id,
    send_message: JSON.parse(toolText(await humanSendMessage(sendArgs, connected))).id,
  };
  const { rows } = await client!.query('SELECT id, parent_id FROM messages WHERE id=ANY($1::text[])', [Object.values(posted)]);
  for (const [path, id] of Object.entries(posted)) assert.equal(rows.find((row) => row.id === id)?.parent_id, root, path);
  // People see them: the thread shows every reply.
  const thread = await call(ids.alice, 'GET', `/api/messages/${root}/thread`);
  assert.equal(thread.status, 200, thread.text);
  for (const id of [reply, ...Object.values(posted)]) assert.ok(thread.text.includes(id), thread.text);
  // A document an assistant sends to a thread named by one of its replies, or in answer to one.
  const draft = { filename: 'plan.md', mime_type: 'text/markdown', content: '# Plan', caption: 'The plan', source_message_id: reply };
  for (const target of [{ target: { thread_id: reply } }, {}]) {
    const prepared = await prepareDocumentSend({ input: { ...draft, ...target }, orgId, actorUserId: ids.bob });
    assert.equal(prepared.parent_id, root);
    assert.equal(prepared.thread_id, 'target' in target ? reply : undefined);
  }
});

/** Room and thread notices reach the Inbox through a queued job; run those waiting, as the worker does. */
async function runInboxJobs() {
  const { rows } = await client!.query(`SELECT id, data FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync' AND status='pending' ORDER BY run_at, id`, [orgId]);
  for (const job of rows) {
    await handleNotificationAttentionSync({ id: job.id, name: 'notification-attention-sync', attempts: 0, data: job.data } as any);
    await client!.query(`UPDATE job_queue SET status='completed' WHERE id=$1`, [job.id]);
  }
}

/** Every notice `message` made, by recipient, its body read the way the Inbox reads it (as HTML, once). */
async function notices(message: string) {
  const { rows } = await client!.query(`SELECT n.user_id, n.title, n.body, ai.body AS item FROM notifications n
    LEFT JOIN attention_items ai ON ai.source_event_id = 'notification:' || n.id
    WHERE n.org_id=$1 AND (n.metadata->>'message_id'=$2 OR n.link LIKE '%message=' || $2 || '%') ORDER BY n.title`, [orgId, message]);
  return rows.map((row) => ({ to: row.user_id as string, title: row.title as string, body: htmlToText(row.body ?? ''), item: htmlToText(row.item ?? '') }));
}

async function withKeyword(user: string, keyword: string, run: () => Promise<void>) {
  await client!.query(`UPDATE users SET notification_preferences=$2 WHERE id=$1`, [user, { keywords: [keyword] }]);
  try { await run(); } finally { await client!.query(`UPDATE users SET notification_preferences='{}' WHERE id=$1`, [user]); }
}

test('every notice about a message shows what was typed, angle brackets included, and says when it was cut', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const typed = 'use <Button> & <br>, not a <div>';
  const html = (text: string) => `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`;
  const cut = `${'a'.repeat(199)}…`;
  const root = await post(ids.bob, S.room, 'A thread of Bob\'s');
  await post(ids.alice, S.room, 'Alice was here', root);
  const alicesRoot = await post(ids.alice, S.room, 'A thread of Alice\'s');
  for (const [text, shown] of [[typed, typed], ['a'.repeat(300), cut]] as const) {
    const told = {
      'a room notice': await post(ids.bob, S.room, html(text)),
      'a mention': await post(ids.bob, S.room, `<@${ids.alice}|alice> ${text === typed ? html(text) : html(text).slice(3)}`),
      'a reply to your message': await post(ids.bob, S.room, html(text), alicesRoot),
      'a reply in a thread you are in': await post(ids.bob, S.room, html(text), root),
    };
    await runInboxJobs();
    for (const [kind, message] of Object.entries(told)) {
      const seen = (await notices(message)).find((notice) => notice.to === ids.alice);
      const expected = kind !== 'a mention' ? shown : text === typed ? `@alice ${typed}` : `@alice ${'a'.repeat(192)}…`;
      assert.equal(seen?.body, expected, kind);
      assert.equal(seen?.item, expected, `${kind}: the needs-you item`);
    }
    await withKeyword(ids.alice, 'zebra', async () => {
      const seen = (await notices(await post(ids.bob, S.room, html(`zebra ${text}`)))).find((notice) => notice.to === ids.alice);
      assert.match(seen?.title ?? '', /said "zebra"/);
      assert.equal(seen?.body, text === typed ? `zebra ${typed}` : `zebra ${'a'.repeat(193)}…`);
    });
  }
});

test('a notice about a task comment shows the comment as it reads, not its markup', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const project = randomUUID(), task = randomUUID();
  await client!.query(`INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Comment notices','CMN',$3)`, [project, orgId, ids.alice]);
  await client!.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by) VALUES($1,$2,$3,1,'A task','in_progress',$4,$4)`, [task, orgId, project, ids.alice]);
  const comment = async (content: string) => {
    const before = new Set((await client!.query(`SELECT id FROM notifications WHERE org_id=$1`, [orgId])).rows.map((row) => row.id));
    const response = await call(ids.bob, 'POST', `/api/tasks/${task}/comments`, { content });
    assert.equal(response.status, 201, response.text);
    const { rows } = await client!.query(`SELECT id, title, body FROM notifications WHERE org_id=$1 AND user_id=$2 AND metadata->>'task_id'=$3`, [orgId, ids.alice, task]);
    return rows.filter((row) => !before.has(row.id));
  };
  // 190 characters of formatting before the words: cut as markup, the notice used to say almost nothing.
  const bold = '<strong></strong>'.repeat(11);
  const [notice, ...more] = await comment(`<p>${bold}Try &lt;Button&gt; &amp; <em>tell me</em></p>`);
  assert.equal(more.length, 0);
  assert.equal(notice.title, 'bob commented on CMN-1');
  assert.equal(htmlToText(notice.body), 'Try <Button> & tell me');
  const [long] = await comment(`<p>${'b'.repeat(300)}</p>`);
  assert.equal(htmlToText(long.body), `${'b'.repeat(199)}…`);
  const mention = (await comment('<p>@alice see &lt;div&gt;</p>')).find((row) => row.title === 'bob mentioned you in a comment on CMN-1');
  assert.equal(htmlToText(mention?.body ?? ''), '@alice see <div>');
});

test('editing a message refreshes the notices made for it, and only those', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const edit = async (message: string, content: string) => {
    const response = await call(ids.bob, 'PATCH', `/api/messages/${message}`, { content });
    assert.equal(response.status, 200, response.text);
  };
  const aliceSees = async (message: string) => {
    const seen = (await notices(message)).find((notice) => notice.to === ids.alice);
    assert.equal(seen?.item, seen?.body, 'the needs-you item and the notice agree');
    return seen?.body;
  };
  const count = async () => Number((await client!.query('SELECT count(*) FROM notifications WHERE org_id=$1', [orgId])).rows[0].count);

  const room = await post(ids.bob, S.room, '<p>Lunch at noon</p>');
  const other = await post(ids.bob, S.room, '<p>Untouched words</p>');
  const root = await post(ids.alice, S.room, '<p>Where is lunch?</p>');
  const reply = await post(ids.bob, S.room, '<p>At the cafe</p>', root);
  const mention = await post(ids.bob, S.room, `<@${ids.alice}|alice> bring the old plan`);
  await runInboxJobs();
  // Edited at once, before its notice has reached the Inbox.
  const quick = await post(ids.bob, S.room, '<p>Dinner at six</p>');
  await edit(quick, '<p>Dinner at eight</p>');
  // Someone who leaves in that moment gets none of the new words.
  await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [S.room, ids.alice]);
  try {
    await edit(quick, '<p>CANARY-LEFT-EARLY</p>');
  } finally {
    await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), S.room, ids.alice]);
  }
  await runInboxJobs();
  assert.equal(await aliceSees(quick), 'Dinner at eight');
  const told = await count();

  await edit(room, '<p>Lunch at &lt;one&gt;</p>');
  assert.equal(await aliceSees(room), 'Lunch at <one>');
  await edit(reply, '<p>At the bakery</p>');
  assert.equal(await aliceSees(reply), 'At the bakery');
  // As the edit box saves an ordinary mention.
  await edit(mention, `<p>&lt;@${ids.alice}|alice&gt; bring the new plan</p>`);
  assert.equal(await aliceSees(mention), '@alice bring the new plan');
  assert.equal(await aliceSees(other), 'Untouched words');

  // Untagged by an edit: Alice keeps what she was sent, and never gets the new words.
  await edit(mention, '<p>CANARY-UNTAGGED for someone else</p>');
  assert.equal(await aliceSees(mention), '@alice bring the new plan');

  // The thread's one item has moved on to a later reply: editing the first leaves the item alone.
  const later = await post(ids.bob, S.room, '<p>Or the park</p>', root);
  await runInboxJobs();
  await edit(reply, '<p>At the new bakery</p>');
  const item = await client!.query(`SELECT body FROM attention_items WHERE org_id=$1 AND user_id=$2 AND metadata->>'message_id'=$3`, [orgId, ids.alice, later]);
  assert.equal(htmlToText(item.rows[0]?.body ?? ''), 'Or the park');
  const first = await client!.query(`SELECT body FROM notifications WHERE org_id=$1 AND user_id=$2 AND metadata->>'message_id'=$3`, [orgId, ids.alice, reply]);
  assert.equal(htmlToText(first.rows[0]?.body ?? ''), 'At the new bakery');
  assert.equal(await count(), told + 1, 'an edit tells nobody again');

  // Someone who has left the room gets none of the new words.
  await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [S.room, ids.alice]);
  try {
    await edit(room, '<p>CANARY-LEFT</p>');
    const kept = await client!.query(`SELECT body FROM notifications WHERE org_id=$1 AND user_id=$2 AND metadata->>'message_id'=$3`, [orgId, ids.alice, room]);
    assert.equal(htmlToText(kept.rows[0]?.body ?? ''), 'Lunch at <one>');
  } finally {
    await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), S.room, ids.alice]);
  }
});

test('link previews are not stored or announced for a message deleted while they were fetched', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const sent: Array<[string, string]> = [];
  const io = { to: (room: string) => ({ emit: (event: string) => { sent.push([room, event]); return true; } }) };
  const previews = [{ url: 'https://example.test/a', title: 'CANARY-PREVIEW', description: null, image: null, favicon: null, siteName: null }];
  const live = await post(ids.bob, S.room, 'a message that stays');
  const gone = await post(ids.bob, S.room, 'a message that is deleted');
  assert.equal((await call(ids.bob, 'DELETE', `/api/messages/${gone}`)).status, 200);

  assert.equal(await storeLinkPreviews(io, S.room, live, previews), true);
  assert.equal(await storeLinkPreviews(io, S.room, gone, previews), false);
  assert.deepEqual(sent, [[`space:${S.room}`, 'message:link_previews']]);
  const rows = await client!.query('SELECT id, metadata FROM messages WHERE id=ANY($1::text[])', [[live, gone]]);
  const metadata = Object.fromEntries(rows.rows.map((row) => [row.id, row.metadata]));
  assert.equal(metadata[live].link_previews[0].title, 'CANARY-PREVIEW');
  assert.ok(!JSON.stringify(metadata[gone] ?? null).includes('CANARY-PREVIEW'));
});

test('an archived public space: the newer mention check and the needs-you list are for people in it only', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const message = await post(ids.bob, S.pub, 'CANARY-PUBLIC note');
  const mayRead = async (user: string) => {
    const result: any = await db.execute(sql`SELECT ${nativeSourceAccessSql(user, sql`'message'`, sql`${message}`, sql`${orgId}`)} AS ok`);
    return Boolean((result.rows ?? result)[0].ok);
  };
  for (const user of [ids.carol, ids.bob]) {
    await upsertAttentionItem({
      orgId, userId: user, kind: 'mention', lane: 'needs_you', priority: 'normal', dedupeKey: `archived-test:${user}`,
      sourceType: 'message', sourceId: message, sourceEventId: `archived-test:${user}`, title: 'A note for you', body: 'CANARY-PUBLIC note',
      link: `/chat?space=${S.pub}&message=${message}`,
    }, { deliver: false });
  }
  // Public and live: Carol has not joined, and may read it; Bob is in it.
  assert.deepEqual([await mayRead(ids.carol), await mayRead(ids.bob)], [true, true]);
  assert.ok((await places(ids.carol)).needs_you.includes('CANARY-PUBLIC'));

  await client!.query('UPDATE spaces SET is_archived=true WHERE id=$1', [S.pub]);
  assert.deepEqual([await mayRead(ids.carol), await mayRead(ids.bob)], [false, true]);
  const carol = await places(ids.carol);
  assert.ok(!carol.needs_you.includes('CANARY-PUBLIC') && !carol.needs_you_tool.includes('CANARY-PUBLIC'), carol.needs_you);
  assert.ok((await places(ids.bob)).needs_you.includes('CANARY-PUBLIC'));
});

test('blocked-alert attention copies lose their message excerpt after deletion or private-space exit', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const revoke of ['delete', 'leave']) {
    const message = await post(ids.bob, S.room, `CANARY-BLOCKED-${revoke.toUpperCase()}`);
    const result = await client!.query(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata)
      VALUES($1,$2,$3,'agent_suggestion','Blocked Team Member',$4,$5,$6) RETURNING *`,
    [randomUUID(), orgId, ids.alice, `CANARY-BLOCKED-${revoke.toUpperCase()}`, `/chat?space=${S.room}&message=${message}`, JSON.stringify({ task_id: randomUUID(), nudge_type: 'blocked' })]);
    await syncNotificationToAttention(result.rows[0], { deliver: false });
    assert.ok((await places(ids.alice)).needs_you.includes(`CANARY-BLOCKED-${revoke.toUpperCase()}`));
    try {
      if (revoke === 'delete') await call(ids.bob, 'DELETE', `/api/messages/${message}`);
      else await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [S.room, ids.alice]);
      for (const [place, text] of Object.entries(await places(ids.alice))) {
        assert.ok(!text.includes(`CANARY-BLOCKED-${revoke.toUpperCase()}`), `${place} leaks after ${revoke}: ${text}`);
      }
    } finally {
      if (revoke === 'leave') await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), S.room, ids.alice]);
    }
  }
});

test('inbox mark-read replays recheck the source after deletion and private-space exit', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
  const base = ctx(ids.alice);
  const { tokenId } = await issuePersonalMcpToken({
    orgId: orgId, userId: ids.alice, createdBy: ids.alice, name: 'Personal write contract', scopes: base.scopes,
  });
  const actor = { ...base, principal_kind: 'human' as const, token_id: tokenId };
  const refused = { isError: true, structuredContent: { code: 'VALIDATION_ERROR' },
    content: [{ type: 'text', text: 'VALIDATION_ERROR: idempotency_key is not accepted for this tool.' }] };
  t.after(async () => { await client!.query('DELETE FROM mcp_tokens WHERE org_id=$1 AND id=$2', [orgId, tokenId]); });
  for (const revoke of ['delete', 'leave']) {
    const parent = await post(ids.alice, S.room, 'Question for a retry');
    const reply = await post(ids.bob, S.room, 'CANARY-CACHED reply', parent);
    const { rows: [notice] } = await client!.query(`SELECT id FROM notifications WHERE org_id=$1 AND metadata->>'message_id'=$2`, [orgId, reply]);
    const args = { notification_id: notice.id, idempotency_key: randomUUID() };
    const snapshot = async () => (await client!.query('SELECT * FROM notifications WHERE org_id=$1 AND id=$2', [orgId, notice.id])).rows;
    const initial = await snapshot();
    assert.equal(initial[0].is_read, false);
    assert.deepEqual(await humanInboxMarkRead(args, actor), refused);
    assert.deepEqual(await snapshot(), initial);
    const first = await humanInboxMarkRead({ notification_id: notice.id }, actor);
    assert.equal(first.isError, false);
    assert.ok(toolText(first).includes('CANARY-CACHED'));
    assert.equal((await snapshot())[0].is_read, true);
    // Legacy results contained the full body without a target binding.
    await client!.query(`INSERT INTO oauth_audit_events (id, org_id, user_id, client_id, event, metadata)
      VALUES ($1,$2,$3,$4,'mcp_idempotency_result',$5::jsonb)`, [randomUUID(), orgId, ids.alice, 'personal-token:' + tokenId,
      JSON.stringify({ tool_name: 'inbox_mark_read', idempotency_key: args.idempotency_key,
        result: { content: [{ type: 'text', text: 'CANARY-CACHED legacy result' }] } })]);
    try {
      if (revoke === 'delete') await call(ids.bob, 'DELETE', `/api/messages/${reply}`);
      else await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [S.room, ids.alice]);
      const prior = await snapshot();
      const replay = await humanInboxMarkRead(args, actor);
      assert.deepEqual(replay, refused);
      assert.deepEqual(await humanInboxMarkRead({ notification_id: notice.id }, actor),
        { isError: true, content: [{ type: 'text', text: 'Notification not found' }] });
      assert.deepEqual(await snapshot(), prior);
      assert.equal(replay.isError, true);
      assert.ok(!toolText(replay as any).includes('CANARY-CACHED'));
    } finally {
      if (revoke === 'leave') await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), S.room, ids.alice]);
    }
  }
});

test('delayed attention projection and revoked-source transitions emit no private or deleted body', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const server = createServer();
  const io = setupSocket(server);
  const emitted: Array<{ event: string; body: string }> = [];
  const stub = mock.method(io, 'to', () => ({ emit: (event: string, row: unknown) => { emitted.push({ event, body: JSON.stringify(row) }); } }) as any);
  try {
    const message = await post(ids.bob, S.room, 'A source that will disappear');
    const item = await upsertAttentionItem({ orgId, userId: ids.alice, kind: 'mention', lane: 'needs_you', priority: 'normal',
      dedupeKey: randomUUID(), sourceType: 'message', sourceId: message, sourceEventId: randomUUID(), title: 'Mention', body: 'CANARY-EMISSION',
    }, { deliver: false });
    assert.ok(emitted.some(row => row.body.includes('CANARY-EMISSION')));
    emitted.length = 0;
    await call(ids.bob, 'DELETE', `/api/messages/${message}`);
    await filterVisibleAttentionItems(ids.alice, [item!]);
    const { rows: [notice] } = await client!.query(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link)
      VALUES($1,$2,$3,'mention','Delayed mention','CANARY-DELAYED',$4) RETURNING *`,
    [randomUUID(), orgId, ids.alice, `/chat?space=${S.room}&message=${message}`]);
    await syncNotificationToAttention(notice, { deliver: false });
    assert.ok(!emitted.some(row => row.body.includes('CANARY-EMISSION') || row.body.includes('CANARY-DELAYED')), JSON.stringify(emitted));
  } finally {
    stub.mock.restore();
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
});

test('Attention retries reload the reused thread item instead of a deleted reply snapshot', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
  const base = ctx(ids.alice);
  const { tokenId } = await issuePersonalMcpToken({
    orgId: orgId, userId: ids.alice, createdBy: ids.alice, name: 'Personal write contract', scopes: base.scopes,
  });
  const actor = { ...base, principal_kind: 'human' as const, token_id: tokenId };
  const refused = { isError: true, structuredContent: { code: 'VALIDATION_ERROR' },
    content: [{ type: 'text', text: 'VALIDATION_ERROR: idempotency_key is not accepted for this tool.' }] };
  t.after(async () => { await client!.query('DELETE FROM mcp_tokens WHERE org_id=$1 AND id=$2', [orgId, tokenId]); });
  const { humanAttentionGet } = await import('../src/lib/mcp-tools/human.js');
  for (const [transition, tool_name, expected] of [
    [humanAttentionAcknowledge, 'attention_acknowledge', 'acknowledged'],
    [humanAttentionSnooze, 'attention_snooze', 'snoozed'],
    [humanAttentionResolve, 'attention_resolve', 'resolved'],
  ] as const) {
    const parent = await post(ids.alice, S.room, 'Attention retry parent');
    const reply = await post(ids.bob, S.room, 'CANARY-ATTENTION-DELETED', parent);
    const { rows: [item] } = await client!.query(`SELECT id FROM attention_items WHERE org_id=$1 AND metadata->>'message_id'=$2`, [orgId, reply]);
    const args = { attention_id: item.id, idempotency_key: randomUUID(), until: new Date(Date.now() + 86400000).toISOString() };
    const snapshot = async () => (await client!.query(
      `SELECT a.*, (SELECT count(*) FROM attention_events WHERE attention_item_id=a.id) AS events
       FROM attention_items a WHERE org_id=$1 AND id=$2`, [orgId, item.id])).rows;
    const initial = await snapshot();
    assert.deepEqual(await transition(args, actor), refused);
    assert.deepEqual(await snapshot(), initial);
    const first = await transition({ attention_id: item.id, until: args.until }, actor);
    assert.equal(first.isError, false);
    assert.ok(toolText(first).includes('CANARY-ATTENTION-DELETED'));
    assert.equal(JSON.parse(toolText(first)).item.state, expected);
    await client!.query(`INSERT INTO oauth_audit_events (id, org_id, user_id, client_id, event, metadata)
      VALUES ($1,$2,$3,$4,'mcp_idempotency_result',$5::jsonb)`, [randomUUID(), orgId, ids.alice, 'personal-token:' + tokenId,
      JSON.stringify({ tool_name, idempotency_key: args.idempotency_key, bind: item.id, result: first })]);
    await call(ids.bob, 'DELETE', `/api/messages/${reply}`);
    await post(ids.bob, S.room, 'CANARY-ATTENTION-CURRENT', parent);
    const current = await snapshot();
    assert.equal(current[0].state, 'open_unseen');
    const replay = await transition(args, actor);
    assert.deepEqual(replay, refused);
    assert.ok(!toolText(replay).includes('CANARY-ATTENTION-DELETED'));
    assert.deepEqual(await snapshot(), current);
    const read = await humanAttentionGet({ attention_id: item.id }, actor);
    assert.ok(!read.isError, toolText(read));
    assert.ok(!toolText(read).includes('CANARY-ATTENTION-DELETED'));
    assert.ok(toolText(read).includes('CANARY-ATTENTION-CURRENT'));
    assert.equal(JSON.parse(toolText(read)).id, item.id);
    assert.equal(JSON.parse(toolText(read)).state, 'open_unseen', 'a retry must not reapply the old transition to the new reply');
  }
});

test('queued blocked alerts never deliver deleted text and quote the live source rather than the queue snapshot', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const project = randomUUID(), task = randomUUID();
  await client!.query(`INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Blocked alerts','BLA',$3)`, [project, orgId, ids.alice]);
  await client!.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,assignee_id,created_by) VALUES($1,$2,$3,1,'Blocked task','in_progress',$4,$5)`, [task, orgId, project, ids.bob, ids.alice]);
  const io = setupSocket(createServer());
  const emitted: string[] = [];
  const stub = mock.method(io, 'to', () => ({ emit: (_event: string, row: unknown) => { emitted.push(JSON.stringify(row)); } }) as any);
  try {
    for (const deleted of [true, false]) {
      await client!.query('DELETE FROM agent_nudges WHERE org_id=$1', [orgId]);
      const message = await post(ids.bob, S.room, 'CANARY-LIVE-BLOCKER');
      if (deleted) await call(ids.bob, 'DELETE', `/api/messages/${message}`);
      emitted.length = 0;
      await handleBlockedAlert({ id: randomUUID(), name: 'blocked-alert', attempts: 0,
        data: { orgId, userId: ids.bob, spaceId: S.room, messageId: message, content: 'CANARY-QUEUED-BLOCKER' } });
      assert.ok(!emitted.join('\n').includes('CANARY-QUEUED-BLOCKER'));
      assert.equal(emitted.some(text => text.includes('CANARY-LIVE-BLOCKER')), !deleted);
    }
  } finally {
    stub.mock.restore();
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
});

test('MCP message-write retries cannot return cached deleted message text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const send of [humanMessagePost, humanSendMessage]) {
    const args = { space_id: S.room, content: 'CANARY-MCP-DELETED', idempotency_key: randomUUID() };
    const first = await send(args, ctx(ids.bob));
    assert.ok(!first.isError, toolText(first as any));
    const message = JSON.parse(toolText(first as any)).id;
    await client!.query(`UPDATE oauth_audit_events SET metadata=jsonb_set(metadata,'{result}',$3::jsonb)
      WHERE org_id=$1 AND metadata->>'idempotency_key'=$2`, [orgId, args.idempotency_key, JSON.stringify(first)]);
    assert.equal((await call(ids.bob, 'DELETE', `/api/messages/${message}`)).status, 200);
    const replay = await send(args, ctx(ids.bob));
    assert.ok(!toolText(replay as any).includes('CANARY-MCP-DELETED'));
    const count = await client!.query('SELECT count(*)::int AS n FROM messages WHERE id=$1', [message]);
    assert.equal(count.rows[0].n, 1, 'the retry did not create a replacement message');
  }
});

test('legacy socket delivery rechecks a notification source after it was created', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const message = await post(ids.bob, S.room, 'Socket source');
  const { rows: [notice] } = await client!.query(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link)
    VALUES($1,$2,$3,'agent_suggestion','Blocked Team Member','CANARY-FINAL-SOCKET',$4) RETURNING *`,
  [randomUUID(), orgId, ids.alice, `/chat?space=${S.room}&message=${message}`]);
  const io = setupSocket(createServer());
  const emitted: string[] = [];
  const stub = mock.method(io, 'to', () => ({ emit: (_event: string, row: unknown) => { emitted.push(JSON.stringify(row)); } }) as any);
  try {
    assert.equal(await emitVisibleNotification(notice), true);
    assert.ok(emitted.join('\n').includes('CANARY-FINAL-SOCKET'));
    emitted.length = 0;
    await call(ids.bob, 'DELETE', `/api/messages/${message}`);
    assert.equal(await emitVisibleNotification(notice), false);
    assert.ok(!emitted.join('\n').includes('CANARY-FINAL-SOCKET'));
  } finally {
    stub.mock.restore();
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
});

test('Attention delivery and filtering reject an older snapshot after its thread id is reused', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const oldSource = await post(ids.bob, S.room, 'CANARY-OLD-ATTENTION');
  const newSource = await post(ids.bob, S.room, 'Current Attention source');
  const effects: Array<() => Promise<void>> = [];
  const draft = { orgId, userId: ids.alice, kind: 'mention', lane: 'needs_you' as const, priority: 'normal' as const,
    dedupeKey: randomUUID(), sourceType: 'message', sourceId: oldSource, sourceEventId: randomUUID(),
    title: 'Reply', body: 'CANARY-OLD-ATTENTION' };
  const stale = await upsertAttentionItem(draft, { deliver: false, afterCommit: effect => effects.push(effect) });
  await call(ids.bob, 'DELETE', `/api/messages/${oldSource}`);
  const current = await upsertAttentionItem({ ...draft, sourceId: newSource, sourceEventId: randomUUID(), body: 'Current Attention body' }, { deliver: false });
  assert.equal(stale!.id, current!.id);
  const io = setupSocket(createServer());
  const emitted: string[] = [];
  const stub = mock.method(io, 'to', () => ({ emit: (_event: string, row: unknown) => { emitted.push(JSON.stringify(row)); } }) as any);
  try {
    for (const effect of effects) await effect();
    const filtered = await filterVisibleAttentionItems(ids.alice, [stale!]);
    assert.deepEqual({ leaked: emitted.some(text => text.includes('CANARY-OLD-ATTENTION')), staleRows: filtered.length },
      { leaked: false, staleRows: 0 });
    assert.equal((await filterVisibleAttentionItems(ids.alice, [current!])).length, 1, 'rejecting a stale snapshot must not resolve its replacement');
  } finally {
    stub.mock.restore();
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
});

test('legacy notification fan-out uses one current-authority read for all recipients', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const source = await post(ids.bob, S.room, 'Fanout source');
  const notices = [];
  for (const recipient of [ids.alice, ids.carol]) {
    const { rows: [notice] } = await client!.query(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata)
      VALUES($1,$2,$3,'message','Fanout','CANARY-FANOUT',$4) RETURNING *`,
    [randomUUID(), orgId, recipient, JSON.stringify({ message_id: source, space_id: S.room })]);
    notices.push(notice);
  }
  const io = setupSocket(createServer());
  const emitted: string[] = [];
  const stub = mock.method(io, 'to', () => ({ emit: (_event: string, row: unknown) => { emitted.push(JSON.stringify(row)); } }) as any);
  const select = db.select.bind(db);
  const reads = mock.method(db, 'select', select);
  try {
    const emitBatch = (notificationDelivery as any).emitVisibleNotifications;
    assert.equal(typeof emitBatch, 'function', 'fanout needs a shared batched visibility check');
    assert.equal(await emitBatch(notices), 1);
    assert.equal(reads.mock.callCount(), 1, 'authorization round trips must not grow with recipient count');
    assert.ok(emitted[0]?.includes(ids.alice));
    assert.ok(!emitted.join('\n').includes(ids.carol), 'a batch must authorize each recipient separately');
  } finally {
    reads.mock.restore(); stub.mock.restore();
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
});

test('notification mark-read reauthorizes the row returned after a concurrent source delete', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const source = await post(ids.bob, S.room, 'CANARY-MARK-READ-DELETED');
  const { rows: [notice] } = await client!.query(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata)
    VALUES($1,$2,$3,'mention','Reply','CANARY-MARK-READ-DELETED',$4) RETURNING *`,
  [randomUUID(), orgId, ids.alice, JSON.stringify({ message_id: source, space_id: S.room })]);
  const update = db.update.bind(db);
  const stub = mock.method(db, 'update', ((table: any) => {
    const builder = update(table);
    if (table === notifications) {
      const set = builder.set.bind(builder);
      builder.set = ((values: any) => {
        const query = set(values), returning = query.returning.bind(query);
        query.returning = (async (...args: any[]) => {
          await client!.query('UPDATE messages SET is_deleted=true WHERE id=$1', [source]);
          return returning(...args as []);
        }) as any;
        return query;
      }) as any;
    }
    return builder;
  }) as typeof db.update);
  try {
    const response = await call(ids.alice, 'PATCH', `/api/notifications/${notice.id}/read`);
    assert.equal(response.status, 404, response.text);
    assert.ok(!response.text.includes('CANARY-MARK-READ-DELETED'));
  } finally { stub.mock.restore(); }
});

test('notification and inbox lists drop a row whose source is deleted while the list is built', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const path of ['/api/notifications', '/api/inbox?kind=mention']) {
    const canary = 'CANARY-LIST-STALE-' + randomUUID();
    const source = await post(ids.bob, S.room, canary);
    await client!.query(`INSERT INTO notifications(id,org_id,user_id,type,title,body,metadata)
      VALUES($1,$2,$3,'mention','Mention',$4,$5)`,
    [randomUUID(), orgId, ids.alice, canary, JSON.stringify({ message_id: source, space_id: S.room })]);
    const select = db.select.bind(db);
    let deleted = false;
    // Delete the source when the route runs its unread count, after the list query.
    const stub = mock.method(db, 'select', ((fields?: any) => {
      if (!deleted && fields && 'count' in fields) {
        deleted = true;
        return { from: (table: any) => ({ where: async (...args: any[]) => {
          await client!.query('UPDATE messages SET is_deleted=true WHERE id=$1', [source]);
          return (select(fields) as any).from(table).where(...args);
        } }) } as any;
      }
      return select(fields);
    }) as typeof db.select);
    try {
      const response = await call(ids.alice, 'GET', path);
      assert.equal(response.status, 200, response.text);
      assert.ok(deleted, 'the count query ran after the list query on ' + path);
      assert.ok(!response.text.includes(canary), path + ' must not return the deleted source text');
    } finally { stub.mock.restore(); }
  }
});
