/**
 * Which messages a read of a room's receipts asks about (lib/room-receipt-messages.ts, hooks/use-room-receipts.ts):
 * those on screen in the channel and its open thread. Older messages and an opened thread are asked about at once; one
 * new message is not a read of its own. The real SpaceChat and chat page, drawn in happy-dom.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { askedAboutReceipts, holdReceiptMessages, messagesLoadedSince, noteReceiptsAsked, receiptMessageIds, receiptReadUrls } from '../lib/room-receipt-messages';
import { agent, at, bundle, file, human, mount, pause, row, until, type Mounted } from './settled-note-mount';

const PATH = '/api/agent/actions/settled-by-space';
const idsIn = (url: string) => new URL(url, 'http://127.0.0.1').searchParams.get('message_ids')?.split(',') ?? null;

test('a read names each message once, and the request an agent message names', () => {
  assert.deepEqual(receiptMessageIds([
    { id: 'a' }, { id: 'b', metadata: { agent_action_id: 'x', source_message_id: 'older' } }, { id: 'c', metadata: { source_message_id: 'not-an-action' } },
    { id: 'd', metadata: { agent_action_id: 'y', source_message_id: 'a' } }, { id: 'e', metadata: null }, { id: 'f', metadata: { agent_action_id: 'z', source_message_id: 7 } },
  ]), ['older', 'a', 'b', 'c', 'd', 'e', 'f']);
});

test('the channel and its thread are asked about together, in addresses of at most 150', () => {
  const key = `${PATH}?space_id=parts`;
  const many = (count: number) => Array.from({ length: count }, (_, n) => `m${n}`);
  assert.deepEqual(receiptReadUrls(key), [key], 'nobody says what is shown: the newest receipts of the room');
  const channel = holdReceiptMessages(key, ['a', 'b']);
  const thread = holdReceiptMessages(key, ['b', 'c,d']);
  assert.deepEqual(receiptReadUrls(key), [`${key}&message_ids=a,b,c%2Cd`]);
  noteReceiptsAsked(key);
  assert.deepEqual([...askedAboutReceipts(key)!], ['a', 'b', 'c,d']);
  thread();
  assert.deepEqual(receiptReadUrls(key), [`${key}&message_ids=a,b`]);
  channel();
  for (const [count, parts] of [[0, []], [150, [150]], [151, [150, 1]], [450, [150, 150, 150]]] as const) {
    const release = holdReceiptMessages(key, many(count));
    const urls = receiptReadUrls(key);
    assert.deepEqual(urls.map((url) => idsIn(url)!.length), parts, `${count}`);
    assert.deepEqual(urls.flatMap((url) => idsIn(url)!), many(count));
    release();
  }
  const longest = holdReceiptMessages(key, many(451));
  assert.deepEqual(receiptReadUrls(key), [key], 'a longer list asks as before');
  noteReceiptsAsked(key);
  assert.equal(askedAboutReceipts(key), null);
  longest();
});

test('only messages out of the history are asked about at once', () => {
  const shown = new Set(['b', 'c']);
  assert.equal(messagesLoadedSince(['b', 'c'], shown, shown), false, 'nothing new');
  assert.equal(messagesLoadedSince(['b', 'c', 'd'], shown, shown), false, 'one new message');
  assert.equal(messagesLoadedSince(['b', 'c', 'd', 'e'], new Set(['b', 'c', 'd']), shown), false, 'and then another');
  assert.equal(messagesLoadedSince(['a', 'b', 'c'], shown, shown), true, 'an older one');
  assert.equal(messagesLoadedSince(['b', 'c', 'd', 'e'], shown, shown), true, 'several at once, after a lost connection');
  assert.equal(messagesLoadedSince(['x'], shown, shown), true, 'another part of the history');
  assert.equal(messagesLoadedSince(['b', 'x'], null, shown), true, 'a list just opened');
  assert.equal(messagesLoadedSince(['b'], null, shown), false, 'a list just opened that the last read covers');
  assert.equal(messagesLoadedSince(['x'], null, undefined), false, 'the first read is still to go out');
  assert.equal(messagesLoadedSince(['x'], null, null), false, 'the last read asked about the whole room');
});

const PAGE_ENTRY = `
import { createElement, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { chatContext } from 'settled-session';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import ChatPage from ${file('src/app/(app)/chat/page.tsx')};
setActiveSessionCacheScope('mounted-session');
const spaces = [{ id: 'c1', name: 'beacon-2-launch', type: 'channel', description: null, topic: null, is_default: false }];
function Harness() {
  const [threadMessage, setThreadMessage] = useState(null);
  const [activeSpaceId, setActiveSpaceId] = useState('c1');
  globalThis.__openThread = setThreadMessage;
  const value = useMemo(() => chatContext(spaces, { activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId, threadMessage, setThreadMessage }),
    [activeSpaceId, threadMessage]);
  return createElement(ChatContext.Provider, { value }, createElement(ChatPage));
}
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() }, createElement(Harness)));
`;
let code = '';
before(async () => { code = await bundle(PAGE_ENTRY); });
const opened: Mounted[] = [];
after(async () => { for (const mounted of opened) await mounted.close(); });

const said = (id: string, minute: number, parent: string | null = null) => row('c1', id, 'u-priya', 'Priya Shah', 'human', minute, `Message ${id}`, null, parent);
const done = (id: string, messageId: string) => ({
  id, message_id: messageId, action: 'create_task', agent_employee_id: null, proposer: 'defty', params: { title: `Task ${id}` }, result: {},
  approval_status: 'approved', approval_tier: 'quick', created_at: at(30), executed_at: at(31), target: null,
  receipt: { approved_by_name: 'Nadia', ran_without_approval: false, executed_at: at(31), undone_at: null, undone_by_name: null, can_undo: false, undo_until: null, handed_to_name: null },
});

/** The chat page; `knowsIds` false answers as a server from before the ids. */
function open(url: string, knowsIds = true) {
  const receipts = [done('r-old', 'old'), done('r-two', 'two'), done('r-reply', 'reply'), done('r-elsewhere', 'elsewhere')];
  const reads: string[] = [];
  const root = { ...said('two', 20), reply_count: 1 };
  const mounted = mount(code, url, {}, (_method, bare, full) => {
    if (bare === PATH) {
      reads.push(full);
      const ids = idsIn(full);
      return { body: ids && knowsIds ? receipts.filter((receipt) => ids.includes(receipt.message_id)) : receipts };
    }
    if (bare === '/api/messages/c1') return { body: full.includes('cursor=') || full.includes('before=')
      ? { messages: [said('old', 5)], next_cursor: null } : { messages: [said('one', 10), root], next_cursor: 'more' } };
    if (bare === '/api/messages/two/thread') return { body: { parent: root, replies: [said('reply', 25, 'two')] } };
    if (bare === '/api/spaces/c1/members' || bare === '/api/members') return { body: [human('u-priya', 'Priya Shah'), agent('u-scout', 'Scout')] };
    if (bare === '/api/spaces/c1') return { body: { id: 'c1', name: 'beacon-2-launch', type: 'channel' } };
    return undefined;
  });
  opened.push(mounted);
  const shows = (id: string) => mounted.document.querySelector(`[data-approval-place="${id}"]`) !== null;
  return { mounted, reads, shows, root };
}

for (const knowsIds of [true, false]) {
  test(`a room asks about the messages it shows, then about older ones as they load${knowsIds ? '' : ' (an older server)'}`, async () => {
    const { mounted, reads, shows } = open('http://127.0.0.1/chat?space=c1', knowsIds);
    await until(mounted, () => shows('r-two'), 'the receipt under its message');
    await pause(300);
    assert.deepEqual(reads.map((url) => idsIn(url)!.sort()), [['one', 'two']], 'one read, about what is shown');
    assert.equal(shows('r-old'), false);

    mounted.window.__deftDeliver('message:new', said('new', 40));
    await until(mounted, () => mounted.document.querySelector('[data-message-id="new"]') !== null, 'the new message');
    await pause(300);
    assert.equal(reads.length, 1, 'a new message is no read of its own');

    const earlier = [...mounted.document.querySelectorAll('button')].find((button) => button.textContent === 'Load earlier messages');
    assert.ok(earlier, 'there is more history');
    (earlier as { click(): void }).click();
    await until(mounted, () => shows('r-old'), 'the receipt of the older message');
    await pause(300);
    assert.deepEqual(reads.slice(1).map((url) => idsIn(url)!.sort()), [['new', 'old', 'one', 'two']], 'one more read, about all of them');
    assert.ok(shows('r-two'), 'the receipts there were stay');
  });
}

test('an opened thread is asked about with the channel, and its receipt shows', async () => {
  const { mounted, reads, shows, root } = open('http://127.0.0.1/chat?space=c1');
  await until(mounted, () => shows('r-two'), 'the receipt in the channel');
  await pause(300);
  assert.equal(reads.length, 1);
  mounted.window.__openThread(root);
  await until(mounted, () => shows('r-reply'), 'the receipt in the thread');
  await pause(300);
  assert.deepEqual(reads.slice(1).map((url) => idsIn(url)!.sort()), [['one', 'reply', 'two']]);
  assert.ok(shows('r-two'));
});
