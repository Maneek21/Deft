/**
 * Which arriving notifications pop up in the app, what the pop-up says and opens, and how the stack keeps to three
 * cards (lib/notification-toast.ts). Made-up people and rooms only.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addNotificationToast,
  dismissNotificationToast,
  EMPTY_NOTIFICATION_TOASTS,
  NOTIFICATION_TOAST_MAX,
  NOTIFICATION_TOAST_PHONE_BELOW,
  NOTIFICATION_TOAST_SHORT_BELOW,
  NOTIFICATION_TOAST_SUMMARY_ID,
  notificationToastFor,
  phoneNotificationToast,
  notificationToastHref,
  rememberRecent,
  type NotificationToastContext,
} from './notification-toast';

const me = 'user-lee';
const context = (patch: Partial<NotificationToastContext> = {}): NotificationToastContext => ({
  userId: me, doNotDisturb: false, ownMessageIds: new Set(), visible: true, openRoomId: null, ...patch,
});
const mention = {
  id: 'n1', user_id: me, type: 'mention', title: 'Ana Example mentioned you in #yard',
  body: 'the   yard\ngate is fixed', link: '/chat?space=room-yard&message=m1',
  metadata: { message_id: 'm1', space_id: 'room-yard' },
};

test('a notification for this person pops up with its title, its text on one line, and its own link', () => {
  assert.deepEqual(notificationToastFor(mention, context()), {
    id: 'n1', title: 'Ana Example mentioned you in #yard', body: 'the yard gate is fixed', href: '/chat?space=room-yard&message=m1', chat: true,
  });
  const reminder = { id: 'n2', user_id: me, type: 'reminder', title: 'Reminder: crates at noon', body: null, link: '/inbox?lane=needs_you', metadata: { reminder_id: 'r1' } };
  assert.deepEqual(notificationToastFor(reminder, context()), { id: 'n2', title: 'Reminder: crates at noon', body: null, href: '/inbox?lane=needs_you', chat: false });
  const task = { id: 'n3', user_id: me, type: 'task_assigned', title: 'Ana Example assigned you YRD-4', body: 'Fix the gate', link: '/tasks?task=YRD-4', metadata: { task_id: 't4' } };
  assert.equal(notificationToastFor(task, context())?.href, '/tasks?task=YRD-4');
});

test('Do Not Disturb holds the pop-up, as it holds the browser alert; a critical notification still shows', () => {
  assert.equal(notificationToastFor(mention, context({ doNotDisturb: true })), null);
  for (const key of ['attention_priority', 'priority', 'urgency']) {
    const critical = { ...mention, metadata: { ...mention.metadata, [key]: ' critical ' } };
    assert.equal(notificationToastFor(critical, context({ doNotDisturb: true }))?.id, 'n1', `${key}: critical`);
  }
  const high = { ...mention, metadata: { ...mention.metadata, attention_priority: 'high' } };
  assert.equal(notificationToastFor(high, context({ doNotDisturb: true })), null, 'high is not critical');
  // The first priority key with a value decides, as on the server.
  const first = { ...mention, metadata: { ...mention.metadata, attention_priority: 'normal', priority: 'critical' } };
  assert.equal(notificationToastFor(first, context({ doNotDisturb: true })), null);
});

test('never for this person\'s own message, someone else\'s notification, a huddle (it has its own pop-up), or a hidden tab', () => {
  assert.equal(notificationToastFor(mention, context({ ownMessageIds: new Set(['m1']) })), null, 'own message');
  assert.equal(notificationToastFor({ ...mention, user_id: 'user-ana' }, context()), null, 'not this person\'s');
  assert.equal(notificationToastFor(mention, context({ userId: null })), null, 'nobody signed in');
  assert.equal(notificationToastFor({ ...mention, type: 'huddle_started' }, context()), null, 'huddle');
  assert.equal(notificationToastFor(mention, context({ visible: false })), null, 'hidden tab');
});

test('not for a message in the room open on screen, but a thread reply there still shows', () => {
  assert.equal(notificationToastFor(mention, context({ openRoomId: 'room-yard' })), null, 'the message is on screen');
  assert.equal(notificationToastFor(mention, context({ openRoomId: 'room-dock' }))?.id, 'n1', 'another room');
  const reply = { ...mention, id: 'n5', link: '/chat?space=room-yard&message=m0', metadata: { message_id: 'm9', space_id: 'room-yard' } };
  assert.equal(notificationToastFor(reply, context({ openRoomId: 'room-yard' }))?.id, 'n5', 'a reply opens its thread, not on screen');
});

test('a plain chat mention names its message only in its link; a native mention in its source: both guards read them', () => {
  // routes/messages.ts: a <@id|Name> mention has no metadata; its link opens the message.
  const plain = { id: 'n6', user_id: me, type: 'mention', title: 'Ana Example mentioned you', body: 'hi', link: '/chat?space=room-yard&message=m6', metadata: null };
  assert.equal(notificationToastFor(plain, context({ ownMessageIds: new Set(['m6']) })), null, 'own message, from the link');
  assert.equal(notificationToastFor(plain, context())?.id, 'n6');
  // A link alone cannot tell a reply from a message in the room: only a message seen arriving at the top level of the
  // room on screen is hidden. Not seen arrive (a reply, or before this page loaded): it still pops up.
  assert.equal(notificationToastFor(plain, context({ openRoomId: 'room-yard' }))?.id, 'n6');
  assert.equal(notificationToastFor(plain, context({ openRoomId: 'room-yard', topLevelMessageIds: new Set(['m6']) })), null, 'a plain mention in the open room');
  assert.equal(notificationToastFor(plain, context({ openRoomId: 'room-dock', topLevelMessageIds: new Set(['m6']) }))?.id, 'n6', 'in another room it pops up');
  assert.equal(notificationToastFor(plain, context({ topLevelMessageIds: new Set(['m6']) }))?.id, 'n6', 'no room open: it pops up');
  const inThread = { ...plain, id: 'n6t', link: '/chat?space=room-yard&message=m6&thread=m0' };
  assert.equal(notificationToastFor(inThread, context({ openRoomId: 'room-yard', topLevelMessageIds: new Set(['m6']) }))?.id, 'n6t', 'a thread link still pops up');
  const reminder = { id: 'n6r', user_id: me, type: 'reminder', title: 'Reminder: crates', body: null, link: '/chat?space=room-yard&message=m6', metadata: null };
  assert.equal(notificationToastFor(reminder, context({ openRoomId: 'room-yard', topLevelMessageIds: new Set(['m6']) }))?.id, 'n6r', 'a reminder on that message still pops up');
  // lib/native-mentions.ts: the notice names its source.
  const native = {
    id: 'delivery-7', user_id: me, type: 'mention', title: 'Ana Example mentioned you in #yard', body: 'hi',
    link: '/chat?space=room-yard&message=m7', metadata: { native_mention_delivery_id: 'delivery-7', native_mention_source: { kind: 'message', id: 'm7' } },
  };
  assert.equal(notificationToastFor(native, context({ ownMessageIds: new Set(['m7']) })), null, 'own message, from the source');
  assert.equal(notificationToastFor(native, context({ openRoomId: 'room-yard' })), null, 'the message is on screen (room from the link)');
  assert.equal(notificationToastFor(native, context({ openRoomId: 'room-dock' }))?.id, 'delivery-7');
  // lib/native-mentions.ts: a reply's link opens the reply in its thread.
  const nativeReply = { ...native, id: 'delivery-8', link: '/chat?space=room-yard&message=m8&thread=m0', metadata: { native_mention_source: { kind: 'message', id: 'm8' } } };
  assert.equal(notificationToastFor(nativeReply, context({ openRoomId: 'room-yard' }))?.id, 'delivery-8', 'a reply opens its thread');
  const task = { ...native, id: 'delivery-9', link: '/tasks?task=YRD-4', metadata: { native_mention_source: { kind: 'task', id: 'm9' } } };
  assert.equal(notificationToastFor(task, context({ ownMessageIds: new Set(['m9']) }))?.id, 'delivery-9', 'a task id is no message id');
});

test('the text is the notice\'s body as text: tags gone, entities read, as the Inbox shows it', () => {
  const html = { ...mention, body: '<p>hey &amp; <strong>you</strong>,</p><p>Q&amp;A at 3 &lt;dock&gt;</p>' };
  assert.equal(notificationToastFor(html, context())!.body, 'hey & you, Q&A at 3 <dock>');
  assert.equal(notificationToastFor({ ...mention, body: '<p> </p>' }, context())!.body, null, 'an empty paragraph is no text');
  const prep = { ...mention, body: '**Press day**\n\n**Open tasks**\n- BCN-3 Book the crane is `todo`\n- 2 * 3 stays' };
  assert.equal(notificationToastFor(prep, context())!.body, 'Press day Open tasks BCN-3 Book the crane is todo 2 * 3 stays', 'the marks of a meeting brief are not read out');
});

test('markup in a notice is text: what was typed as a tag reads as the tag, and a stored tag is not shown', () => {
  const typed = { ...mention, title: 'Ana <b>Example</b> mentioned you',
    body: '<p>&lt;img src=x onerror=alert(1)&gt; is &lt;b&gt;bold&lt;/b&gt;</p><script>alert(2)</script><img src=x onerror=alert(3)>' };
  const toast = notificationToastFor(typed, context())!;
  assert.equal(toast.title, 'Ana <b>Example</b> mentioned you', 'a title is plain text, shown as it is');
  assert.equal(toast.body, '<img src=x onerror=alert(1)> is <b>bold</b>', 'typed markup is literal text; stored tags and a script are dropped');
});

test('a muted room is the server\'s to decide: whatever notification it sends pops up, with no mute rule here', () => {
  // routes/messages.ts and native-mentions.ts: in a muted room a direct native @tag still makes a notification
  // (directTag, as the browser alert), and @all / @here / @channel make none. Both are tested through the server in
  // api test/notification-toast-muted-room-db.test.ts; here nothing about the room can hold one back.
  const tag = { id: 'delivery-muted', user_id: me, type: 'mention', title: 'Ana Example mentioned you in #muted', body: 'hi',
    link: '/chat?space=room-muted&message=m20', metadata: { native_mention_source: { kind: 'message', id: 'm20' } } };
  assert.equal(notificationToastFor(tag, context())?.id, 'delivery-muted');
});

test('a thread reply in the room on screen still pops up: the room list does not show replies', () => {
  // lib/thread-reply-notifications.ts: the reply's id in metadata, and a link that opens it in its thread.
  const others = { ...mention, id: 'n10', link: '/chat?space=room-yard&message=r1&thread=m1', metadata: { message_id: 'r1', space_id: 'room-yard' } };
  assert.equal(notificationToastFor(others, context({ openRoomId: 'room-yard' }))?.id, 'n10');
  // routes/messages.ts: the parent's author is told with the reply's id in metadata and a link to the parent.
  const author = { ...mention, id: 'n11', link: '/chat?space=room-yard&message=m1', metadata: { message_id: 'r1', space_id: 'room-yard' } };
  assert.equal(notificationToastFor(author, context({ openRoomId: 'room-yard' }))?.id, 'n11');
});

test('a reminder on a message this person sent still pops up: it is not their action now', () => {
  const reminder = { id: 'n12', user_id: me, type: 'reminder', title: 'Reminder: check the gate', body: null,
    link: '/chat?space=room-yard&message=m1', metadata: { reminder_id: 'r1' } };
  assert.equal(notificationToastFor(reminder, context({ ownMessageIds: new Set(['m1']) }))?.id, 'n12');
});

test('a notification with no id or title, or not an object, makes no pop-up; long text is cut', () => {
  for (const value of [null, undefined, 'n1', 7, {}, { ...mention, id: '' }, { ...mention, title: '   ' }, { ...mention, id: 4 }]) {
    assert.equal(notificationToastFor(value, context()), null, JSON.stringify(value));
  }
  const long = notificationToastFor({ ...mention, title: 'T'.repeat(300), body: 'b '.repeat(300) }, context())!;
  assert(long.title.length <= 120 && long.title.endsWith('…'));
  assert(long.body!.length <= 160 && long.body!.endsWith('…'));
  assert.equal(notificationToastFor({ ...mention, body: ' \n ' }, context())!.body, null, 'blank text is no text');
});

test('the pop-up opens only an in-app path; anything else opens the Inbox', () => {
  assert.equal(notificationToastHref('/tasks?task=YRD-4#c2'), '/tasks?task=YRD-4#c2');
  for (const link of ['https://outside.test/x', '//outside.test/x', '/\\outside.test/x', 'javascript:alert(1)', '', null, undefined, 3, 'tasks']) {
    assert.equal(notificationToastHref(link), '/inbox', String(link));
  }
});

test('at most three cards, newest first; more collapse into "+N more", which clears once the stack is empty', () => {
  assert.equal(NOTIFICATION_TOAST_MAX, 3);
  let stack = EMPTY_NOTIFICATION_TOASTS;
  for (const id of ['a', 'b', 'c', 'd', 'e']) stack = addNotificationToast(stack, { id, title: id, body: null, href: '/inbox' });
  assert.deepEqual(stack.cards.map((card) => card.id), ['e', 'd', 'c']);
  assert.equal(stack.more, 2);
  assert.equal(addNotificationToast(stack, { id: 'd', title: 'd', body: null, href: '/inbox' }), stack, 'the same notification twice is one card');
  stack = dismissNotificationToast(stack, 'd');
  assert.deepEqual(stack.cards.map((card) => card.id), ['e', 'c']);
  assert.equal(stack.more, 2, 'the hidden ones are still counted while cards remain');
  assert.equal(dismissNotificationToast(stack, 'zz'), stack, 'an unknown card changes nothing');
  stack = dismissNotificationToast(dismissNotificationToast(stack, 'e'), 'c');
  assert.deepEqual(stack, EMPTY_NOTIFICATION_TOASTS);
});

test('recent ids are remembered, the oldest forgotten past the limit', () => {
  const seen = new Set<string>();
  for (let index = 0; index < 205; index++) rememberRecent(seen, `m${index}`, 200);
  assert.equal(seen.size, 200);
  assert(!seen.has('m0') && seen.has('m204'));
  rememberRecent(seen, '', 200);
  rememberRecent(seen, undefined, 200);
  assert.equal(seen.size, 200);
});

test('on a phone (below 640 px wide or 500 px high) at most one card: one arrival as itself, more collapsed into one "N new messages" card', () => {
  assert.equal(NOTIFICATION_TOAST_PHONE_BELOW, 640);
  assert.equal(NOTIFICATION_TOAST_SHORT_BELOW, 500);
  const card = (id: string) => ({ id, title: `Ana Example in #yard (${id})`, body: 'Crates at the gate', href: `/chat?space=room-yard&message=${id}`, chat: true });
  assert.equal(phoneNotificationToast(EMPTY_NOTIFICATION_TOASTS), null, 'nothing arrived: nothing shows');
  let stack = addNotificationToast(EMPTY_NOTIFICATION_TOASTS, card('a'));
  assert.deepEqual(phoneNotificationToast(stack), card('a'), 'one arrival is its own card, opening its own link');
  stack = addNotificationToast(stack, card('b'));
  assert.deepEqual(phoneNotificationToast(stack), { id: NOTIFICATION_TOAST_SUMMARY_ID, title: '2 new messages', body: null, href: '/inbox', chat: true },
    'two arrivals are one card that says how many and opens the Inbox');
  for (const id of ['c', 'd', 'e']) stack = addNotificationToast(stack, card(id));
  assert.equal(stack.cards.length + stack.more, 5);
  assert.equal(phoneNotificationToast(stack)?.title, '5 new messages', 'the ones past three still count');
  // The stack itself is untouched: a wider screen still shows its three cards and "+2 more".
  assert.deepEqual(stack.cards.map((one) => one.id), ['e', 'd', 'c']);
  assert.equal(stack.more, 2);
  // Back to one card left, with none hidden: that card again.
  const one = dismissNotificationToast(dismissNotificationToast(addNotificationToast(addNotificationToast(EMPTY_NOTIFICATION_TOASTS, card('x')), card('y')), 'y'), 'zz');
  assert.deepEqual(phoneNotificationToast(one), card('x'));
});

test('on a phone too, no pop-up for a message in the conversation already open; one from another channel still shows', () => {
  const dm = {
    id: 'n20', user_id: me, type: 'message', title: 'Forge sent you a message', body: 'Here is the checklist',
    link: '/chat?space=dm-forge&message=m20', metadata: { message_id: 'm20', space_id: 'dm-forge' },
  };
  assert.equal(notificationToastFor(dm, context({ openRoomId: 'dm-forge' })), null, 'the open conversation already shows it');
  const other = { ...mention, id: 'n21', link: '/chat?space=room-close&message=m21', metadata: { message_id: 'm21', space_id: 'room-close' } };
  assert.equal(notificationToastFor(other, context({ openRoomId: 'dm-forge' }))?.id, 'n21', 'another channel pops up');
  let stack = EMPTY_NOTIFICATION_TOASTS;
  for (const value of [dm, other, { ...other, id: 'n22', metadata: { message_id: 'm22', space_id: 'room-close' }, link: '/chat?space=room-close&message=m22' }]) {
    const toast = notificationToastFor(value, context({ openRoomId: 'dm-forge' }));
    if (toast) stack = addNotificationToast(stack, toast);
  }
  assert.equal(phoneNotificationToast(stack)?.title, '2 new messages', 'only the other channel\u2019s two are counted');
});

test('on a phone the summary says "messages" only when every arrival is a chat message, else "notifications"', () => {
  const message = (id: string) => ({ id, title: `Ana Example mentioned you (${id})`, body: null, href: '/inbox', chat: true });
  const task = (id: string) => ({ id, title: `Ana Example assigned you YRD-${id}`, body: null, href: '/tasks', chat: false });
  const of = (...cards: Array<{ id: string; title: string; body: null; href: string; chat: boolean }>) => cards.reduce(addNotificationToast, EMPTY_NOTIFICATION_TOASTS);
  assert.equal(phoneNotificationToast(of(message('a'), message('b')))?.title, '2 new messages');
  assert.equal(phoneNotificationToast(of(message('a'), task('1')))?.title, '2 new notifications', 'a task is not a message');
  // An approval, an alert or a reminder carries no chat flag at all: also not a message.
  assert.equal(phoneNotificationToast(of(message('a'), { id: 'r', title: 'Reminder', body: null, href: '/inbox' } as never))?.title, '2 new notifications');
  // A task that has gone into "+N more" still counts, also after a card on screen is closed.
  let stack = of(task('1'), message('a'), message('b'), message('c'));
  assert.deepEqual(stack.cards.map((card) => card.id), ['c', 'b', 'a']);
  assert.equal(phoneNotificationToast(stack)?.title, '4 new notifications');
  stack = dismissNotificationToast(stack, 'a');
  assert.equal(phoneNotificationToast(stack)?.title, '3 new notifications');
  // Messages only past three: still messages.
  assert.equal(phoneNotificationToast(of(message('a'), message('b'), message('c'), message('d')))?.title, '4 new messages');
});

test('a plain notification preserves the instruction including its type arguments', () => {
  const body = 'Read Map<number> aloud. Verify 3 < 5. 🎤';
  assert.equal(notificationToastFor({ ...mention, body }, context())?.body, body);
});
