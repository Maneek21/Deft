import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attentionItems,
  DEFAULT_NOTIFICATION_PREFERENCES,
} from '@deft/db/schema';
import {
  emailNotificationPushStillCurrent,
  messagePushPayload,
  PUSH_HOURLY_CAP,
  PUSH_PAYLOAD_MAX_BYTES,
  alertMessageText,
  cutAlertText,
  PUSH_WAIT_MS,
  pushPreviewText,
  safeAttentionPushPayload,
  webPushPolicy,
} from '../src/lib/web-push.js';
import { storedMessagePreview } from '../src/lib/preview-cut.js';

type AttentionItem = typeof attentionItems.$inferSelect;

function item(overrides: Partial<AttentionItem> = {}): AttentionItem {
  const now = new Date('2026-07-20T12:00:00.000Z');
  return {
    id: 'attention-test', org_id: 'org-test', user_id: 'user-test', kind: 'mention',
    lane: 'needs_you', priority: 'normal', state: 'open_unseen', dedupe_key: 'test',
    source_type: 'message', source_id: 'message-test', source_event_id: 'event-test',
    title: 'Review requested', body: null, link: '/inbox', metadata: {}, due_at: null,
    urgent_at: null, snoozed_until: null, seen_at: null, acknowledged_at: null,
    resolved_at: null, resolution: null, last_event_at: now,
    event_count: 1, version: 1, created_at: now, updated_at: now,
    ...overrides,
  };
}

test('push categories and preference toggles are deterministic', async () => {
  assert.equal(webPushPolicy.pushCategory(item()), 'chat');
  assert.equal(webPushPolicy.pushCategory(item({ kind: 'approval', source_type: 'agent_action' })), 'approvals');
  assert.equal(webPushPolicy.pushCategory(item({ kind: 'task_assigned', source_type: 'task' })), 'tasks');
  assert.equal(webPushPolicy.pushCategory(item({ kind: 'reminder', source_type: 'calendar' })), 'calendar');
  assert.equal(webPushPolicy.pushCategory(item({ kind: 'agent_failure', source_type: 'agent' })), 'agents');
  assert.equal(webPushPolicy.pushCategory(item({ kind: 'document_mention', source_type: 'document' })), 'chat', 'a document mention, in the body or a comment');
  const email = item({ kind: 'email_new_message', source_type: 'email', title: 'New email', body: null,
    link: '/email?account=mailbox&message=mail-id', metadata: { account_id: 'mailbox', subject: 'private subject', from: 'private@example.test' } });
  assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.push.email, false);
  assert.equal(webPushPolicy.pushCategory(email), 'email');
  const legacyPreferences = structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
  legacyPreferences.push.enabled = true;
  delete (legacyPreferences.push as { email?: boolean }).email;
  assert.equal(webPushPolicy.preferenceAllows(email, legacyPreferences), false,
    'a legacy preference object without the new category must not opt in');
  const emailEnabled = structuredClone(DEFAULT_NOTIFICATION_PREFERENCES); emailEnabled.push.enabled = true; emailEnabled.push.email = true;
  assert.equal(webPushPolicy.preferenceAllows(email, emailEnabled), true);
  const payload = JSON.parse(safeAttentionPushPayload(email));
  assert.deepEqual(payload, { title: 'New email', body: 'Open Deft to review.', url: '/email?account=mailbox&message=mail-id',
    attention_id: 'attention-test', tag: 'deft-attention-attention-test' });
  assert.equal(JSON.stringify(payload).includes('private subject'), false);
  assert.equal(JSON.stringify(payload).includes('private@example.test'), false);
  assert.equal(await emailNotificationPushStillCurrent({ ...email, metadata: {} }), false,
    'an email push without exact event metadata cannot pass the delivery fence');

  const enabled = structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
  enabled.push.enabled = true;
  enabled.push.chat = true;
  assert.equal(webPushPolicy.preferenceAllows(item(), enabled), true);
  enabled.push.chat = false;
  assert.equal(webPushPolicy.preferenceAllows(item(), enabled), false);
});

test('quiet hours defer non-critical pushes across midnight', () => {
  const during = new Date('2026-07-20T23:30:00.000Z');
  const outside = new Date('2026-07-20T08:00:00.000Z');
  assert.equal(webPushPolicy.quietHoursDelay(outside, 'UTC', '22:00', '07:00'), 0);
  assert.equal(webPushPolicy.quietHoursDelay(during, 'UTC', '22:00', '07:00'), 7.5 * 60 * 60_000);
  assert.equal(webPushPolicy.baseDelay(item({ priority: 'critical' })), 0);
  assert.equal(webPushPolicy.baseDelay(item({ priority: 'high' })), PUSH_WAIT_MS);
  assert.equal(webPushPolicy.failureStatus(1), 'queued');
  assert.equal(webPushPolicy.failureStatus(3), 'queued');
  assert.equal(webPushPolicy.failureStatus(4), 'failed');
});

test('the stored Inbox text keeps mentions as tokens, to be named when read, and a cut never leaves half of anything', () => {
  const id = '3f2a9c1e-0000-4000-8000-000000000001';
  const token = `[[deft:person:${id}]]`;
  // As the chat composer stores a mention.
  const chip = `<span data-deft-ref-kind="person" data-deft-ref-id="${id}">@Person</span>`;
  assert.equal(storedMessagePreview(`<p>Hi ${chip} the numbers are in.</p>`), `Hi ${token} the numbers are in.`, 'plain text, the chip as its token');
  assert.equal(storedMessagePreview(`<p>${'a'.repeat(196)} ${chip} rest</p>`), `${'a'.repeat(196)}…`, 'a chip at the cut leaves no markup and no half token');
  assert.equal(storedMessagePreview(`${'a'.repeat(180)} @${token} after`), `${'a'.repeat(180)}…`, 'nor a bare "@"');
  assert.equal(storedMessagePreview('b'.repeat(250)), `${'b'.repeat(199)}…`, 'a longer text ends in "…", 200 characters in all');
  assert.equal(storedMessagePreview('b'.repeat(200)), 'b'.repeat(200), 'a text that fits is left as it is');
  assert.equal(storedMessagePreview(`${'c'.repeat(199)}🚀 tail`), `${'c'.repeat(199)}…`, 'never half of an emoji');
  assert.equal(storedMessagePreview(`${'c'.repeat(198)}🇺🇸 tail`), `${'c'.repeat(198)}…`, 'nor half of a flag');
  assert.equal(storedMessagePreview(`${'c'.repeat(198)}👩‍👩‍👧 tail`), `${'c'.repeat(198)}…`, 'nor half of a joined emoji');
});

// What a person typed, and the chat's HTML for it (read once, it is the typed text again).
const TYPED = 'use <br>, ask <Ann> & AT&T &lt;x&gt;';
const TYPED_HTML = 'use &lt;br&gt;, ask &lt;Ann&gt; &amp; AT&amp;T &amp;lt;x&amp;gt;';

test('the stored Inbox text is HTML, as a chat mention\'s is: read once it is what was typed, and a cut counts what is shown', async () => {
  const { htmlToText } = await import('@deft/shared/rich-text');
  const id = '3f2a9c1e-0000-4000-8000-000000000001';
  const token = `[[deft:person:${id}]]`;
  assert.equal(htmlToText(storedMessagePreview(`<p>${TYPED_HTML}</p>`)), TYPED, 'the Inbox reads the body as HTML, once');
  const many = htmlToText(storedMessagePreview(`<p>${'&lt;'.repeat(250)}</p>`));
  assert.equal(many, `${'<'.repeat(199)}…`, 'the cut counts characters as shown, not as stored');
  assert.equal(storedMessagePreview(`${'a'.repeat(199)}@${token} after`), `${'a'.repeat(199)}…`, 'a cut just before a token leaves no bare "@"');
  assert.equal(storedMessagePreview(`<p>Hi <span data-deft-ref-kind="person" data-deft-ref-id="${id}">@Person</p>`), `Hi ${token}`,
    'a chip never closed is a mention too, as the mention itself was counted');
});

test('every reader names mentions into the body as HTML, and the body is at most 200 characters as shown, cut on whole characters', async () => {
  const { htmlToText } = await import('@deft/shared/rich-text');
  const { withMentionNames } = await import('../src/lib/mention-preview-text.js');
  const ids = Array.from({ length: 3 }, (_, n) => `3f2a9c1e-0000-4000-8000-00000000000${n + 1}`);
  const chip = (id: string) => `<span data-deft-ref-kind="person" data-deft-ref-id="${id}">@Person</span>`;
  const named = (label: string) => (async (_reader: unknown, refs: Array<{ resource_type: string; resource_id: string }>) =>
    refs.map(ref => ({ ref, state: 'available' as const, label }))) as never;
  const shown = async (content: string, label: string) => {
    const [row] = await withMentionNames([{ org_id: 'org-test', user_id: 'user-test', type: 'mention', body: storedMessagePreview(content) }], named(label));
    return htmlToText(row!.body ?? '');
  };
  assert.equal(await shown(`<p>${chip(ids[0]!)} ${TYPED_HTML}</p>`, '<Sam>'), `@<Sam> ${TYPED}`, 'a name and the text each read once');
  assert.equal(await shown(`<p>${chip(ids[0]!)} &amp; ${chip(ids[1]!)}</p>`, 'A&B'), '@A&B & @A&B');
  const long = await shown(`<p>${chip(ids[0]!)} ${chip(ids[1]!)} ${'y'.repeat(150)}</p>`, 'A'.repeat(80));
  assert.ok(long.length <= 200, `${long.length} characters shown`);
  assert.equal(long, `@${'A'.repeat(80)} @${'A'.repeat(80)} ${'y'.repeat(200 - 164 - 1)}…`);
  const nameAtCut = await shown(`<p>${'z'.repeat(60)} ${chip(ids[0]!)} ${chip(ids[1]!)} end</p>`, 'B'.repeat(120));
  assert.equal(nameAtCut, `${'z'.repeat(60)} @${'B'.repeat(120)}…`, 'a name that would cross the cut is left out whole: no bare "@"');
  const amps = await shown(`<p>${chip(ids[0]!)} ${'&amp;'.repeat(195)}</p>`, 'C'.repeat(60));
  assert.equal(amps, `@${'C'.repeat(60)} ${'&'.repeat(200 - 62 - 1)}…`, 'never half of an entity');
  for (const [mark, what] of [['🇫🇷', 'a flag'], ['👨‍👩‍👧', 'a joined emoji'], ['1️⃣', 'a keycap']] as const) {
    const text = await shown(`<p>${chip(ids[0]!)} ${mark.repeat(150)}</p>`, 'D'.repeat(61));
    assert.ok(text.length <= 200, `${what}: ${text.length}`);
    assert.match(text.slice(63, -1), new RegExp(`^(?:${mark})+$`, 'u'), `never half of ${what}`);
    assert.equal(text.endsWith('…'), true);
  }
});

test('an alert reads the typed text once, and after many mentions it never splits a flag, a joined emoji or a keycap', async () => {
  const ids = Array.from({ length: 9 }, (_, n) => `3f2a9c1e-0000-4000-8000-00000000000${n + 1}`);
  const chip = (id: string) => `<span data-deft-ref-kind="person" data-deft-ref-id="${id}">@Person</span>`;
  const label = (name: string) => (async (_reader: unknown, refs: Array<{ resource_type: string; resource_id: string }>) =>
    refs.map(ref => ({ ref, state: 'available' as const, label: name }))) as never;
  const reader = { orgId: 'org-test', userId: 'user-test' };
  assert.equal(await alertMessageText(reader, `<p>${chip(ids[0]!)} ${TYPED_HTML}</p>`, label('<Sam>')), `@<Sam> ${TYPED}`, 'plain text: exactly as typed');
  const chips = ids.map(chip).join(' ');
  const flags = await alertMessageText(reader, `<p>${chips} ${'🇫🇷'.repeat(40)}</p>`, label('Ann'));
  assert.equal((flags.match(/[\u{1F1E6}-\u{1F1FF}]/gu) ?? []).length % 2, 0, flags);
  const family = await alertMessageText(reader, `<p>${chips} ${'👨‍👩‍👧'.repeat(20)}</p>`, label('Ann'));
  assert.match(family.replace(/…$/, '').split(' ').at(-1)!, /^(?:👨‍👩‍👧)*$/u, family);
  const keycaps = await alertMessageText(reader, `<p>${chips} x${'1️⃣'.repeat(60)}</p>`, label('Ann'));
  assert.match(keycaps.replace(/…$/, '').split(' ').at(-1)!, /^x(?:1️⃣)*$/u, keycaps);
});

test('alert text names every mention for its reader and is cut as shown: never a bare "@", half a name, or text read as HTML twice', async () => {
  const id = '3f2a9c1e-0000-4000-8000-000000000001';
  const token = `[[deft:person:${id}]]`;
  const chip = `<span data-deft-ref-kind="person" data-deft-ref-id="${id}">@Person</span>`;
  const reader = { orgId: 'org-test', userId: 'user-test' };
  const named = (label: string) => (async (_reader: unknown, refs: Array<{ resource_type: string; resource_id: string }>) =>
    refs.map(ref => ({ ref, state: 'available' as const, label }))) as never;
  const nobody = (async () => []) as never;
  const body = async (content: string, resolve: never = named('Sam')) => (JSON.parse(messagePushPayload(item(), {
    senderName: 'Jordan', spaceName: null, content, text: await alertMessageText(reader, content, resolve),
  })!) as { body: string }).body;
  assert.equal(await body(`<p>Hi ${chip} the numbers are in.</p>`), 'Hi @Sam the numbers are in.', 'a chip reads as the name');
  assert.equal(await body(`${token} the numbers are in.`), '@Sam the numbers are in.', 'a token reads as the name');
  assert.equal(await body(`<@${id}|Sam> ping`), '@Sam ping', 'an older mention reads as its name');
  assert.equal(await body(`@${token}`), '@Sam', 'a message that is only a mention alerts with the name');
  assert.equal(await body(`<p>${'x'.repeat(97)} ${chip} tail tail tail</p>`), `${'x'.repeat(97)}…`, 'a name at the cut is left out, never a bare "@"');
  assert.equal(await body(`<p>${'x'.repeat(85)} ${chip} tail tail tail</p>`, named('Alexandra Smithson')), `${'x'.repeat(85)}…`, 'nor half a name');
  assert.equal(await body('<p>if x&lt;y and z&gt;w then use &amp;lt;br&amp;gt;</p>', nobody), 'if x<y and z>w then use &lt;br&gt;', 'HTML is read once');
  assert.equal(await body(`<p>Hi ${chip} please</p>`, named('<Ann>')), 'Hi @<Ann> please', 'a name is shown as it is');
  assert.equal(await body(`<p>Hi ${chip} please</p>`, named('__')), 'Hi @__ please', 'markdown is taken out before names go in');
  assert.equal(await body(`${'c'.repeat(98)}🇺🇸 tail`, nobody), `${'c'.repeat(98)}…`, 'never half of a flag');
  assert.equal(cutAlertText(`${'c'.repeat(98)}🇺🇸 tail`, 100), `${'c'.repeat(98)}…`, 'the alert cut keeps whole characters too');
  const alert = `${'c'.repeat(90)} ${token} tail`;
  assert.equal(cutAlertText(alert, 100), `${'c'.repeat(90)}…`, 'the alert cut stops before a token');
  assert.equal(Array.from(cutAlertText('f'.repeat(150), 100)).length, 100, 'otherwise the alert cut is as before');
});

test('every alert that waits waits the same 10 seconds; the immediate ones stay immediate', () => {
  assert.equal(PUSH_WAIT_MS, 10_000);
  const waits = [
    item({ kind: 'mention' }),
    item({ kind: 'mention', priority: 'high' }),
    item({ kind: 'approval', source_type: 'agent_action' }),
    item({ kind: 'task_assigned', source_type: 'task' }),
    item({ kind: 'agent_failure', source_type: 'agent' }),
    // Approved: a high-priority reminder waits like any high-priority alert.
    item({ kind: 'reminder', priority: 'high', source_type: 'calendar' }),
    item({ kind: 'message', lane: 'updates' }),
  ];
  for (const waiting of waits) assert.equal(webPushPolicy.baseDelay(waiting), 10_000, `${waiting.kind}/${waiting.priority}`);
  for (const now of [
    item({ priority: 'critical' }),
    item({ kind: 'approval', priority: 'critical', source_type: 'agent_action' }),
    item({ kind: 'reminder', source_type: 'calendar' }),
    item({ kind: 'huddle_started', source_type: 'space' }),
  ]) assert.equal(webPushPolicy.baseDelay(now), 0, `${now.kind}/${now.priority}`);
});

test('critical, high-priority and approval alerts are never dropped for the hourly cap; the rest are', () => {
  assert.equal(PUSH_HOURLY_CAP, 8);
  for (const never of [
    item({ priority: 'critical' }),
    item({ kind: 'mention', priority: 'high' }),
    item({ kind: 'blocked', priority: 'high', source_type: 'task' }),
    item({ kind: 'approval', source_type: 'agent_action' }),
    item({ kind: 'approval', source_type: 'notification' }),
  ]) assert.equal(webPushPolicy.skipsHourlyCap(never), true, `${never.kind}/${never.priority}`);
  for (const capped of [
    item({ kind: 'mention' }),
    item({ kind: 'task_assigned', source_type: 'task' }),
    item({ kind: 'agent_failure', source_type: 'agent' }),
    item({ kind: 'reminder', source_type: 'calendar' }),
  ]) assert.equal(webPushPolicy.skipsHourlyCap(capped), false, `${capped.kind}/${capped.priority}`);
});

test('message previews strip markup and cut long text', () => {
  assert.equal(pushPreviewText('<p>Hello <strong>team</strong>, see <a href="https://x.test">the doc</a></p>'), 'Hello team, see the doc');
  assert.equal(pushPreviewText('## Ship **today** with `pnpm` and [notes](https://x.test)'), 'Ship today with pnpm and notes');
  assert.equal(pushPreviewText('Ask [[deft:person:abc123]] about it'), 'Ask about it');
  const long = JSON.parse(messagePushPayload(item(), { senderName: 'Alice', spaceName: null, content: 'x'.repeat(500) })!);
  assert.equal(Array.from(long.body).length, 100);
  assert.ok(long.body.endsWith('…'));
  const emoji = JSON.parse(messagePushPayload(item(), { senderName: 'Alice', spaceName: null, content: '🚀'.repeat(300) })!);
  assert.equal(Array.from(emoji.body).length, 100, 'cut by characters, never inside one');
});

test('message payloads stay within the push size limit', () => {
  const worst = messagePushPayload(item({ link: `/chat?space=${'s'.repeat(40)}&message=${'m'.repeat(40)}` }), {
    senderName: '名'.repeat(500), spaceName: '空'.repeat(500), content: '😀'.repeat(5000),
  });
  assert.ok(worst);
  assert.ok(Buffer.byteLength(worst!, 'utf8') <= PUSH_PAYLOAD_MAX_BYTES);
  const parsed = JSON.parse(worst!);
  assert.ok(Array.from(parsed.title).length <= 125);
  assert.equal(messagePushPayload(item(), { senderName: 'Alice', spaceName: null, content: '<p></p>' }), null,
    'an empty preview falls back to the generic payload');
  assert.equal(messagePushPayload(item({ link: `/x?${'a'.repeat(4000)}` }), { senderName: 'Alice', spaceName: null, content: 'hi' }), null,
    'an oversized payload falls back to the generic payload');
});

test('each call has a tag of its own, the one the open page rings under', () => {
  const tag = (metadata: Record<string, unknown>, kind = 'huddle_started') => JSON.parse(safeAttentionPushPayload(item({ kind, source_type: 'space', metadata }))).tag;
  assert.equal(tag({ huddle_id: 'h1' }), 'huddle-h1');
  assert.equal(tag({ huddle_id: 'h2' }), 'huddle-h2');
  assert.equal(tag({}), 'deft-attention-attention-test');
  assert.equal(tag({ huddle_id: 'h1' }, 'mention'), 'deft-attention-attention-test');
});
