/**
 * Which messages a read of a room's receipts asks about (lib/room-receipt-messages.ts, hooks/use-room-receipts.ts):
 * those on screen in the channel and its open thread. Older messages, an opened thread and what was missed while the
 * connection was down are asked about at once; one new message is not a read of its own. The real SpaceChat and chat
 * page, drawn in happy-dom.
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

test('a read that brings nothing leaves its messages to be asked about', () => {
  const key = `${PATH}?space_id=failed`;
  const first = holdReceiptMessages(key, ['a']);
  noteReceiptsAsked(key)();
  assert.equal(askedAboutReceipts(key), undefined, 'as if none had gone out');
  noteReceiptsAsked(key);
  first();
  const second = holdReceiptMessages(key, ['a', 'b']);
  const nothingCame = noteReceiptsAsked(key);
  assert.deepEqual([...askedAboutReceipts(key)!], ['a', 'b']);
  nothingCame();
  assert.deepEqual([...askedAboutReceipts(key)!], ['a']);
  const late = noteReceiptsAsked(key);
  noteReceiptsAsked(key);
  late();
  assert.deepEqual([...askedAboutReceipts(key)!], ['a', 'b'], 'a newer read stands');
  second();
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
import { navigateClient } from 'next/navigation';
import ChatPage from ${file('src/app/(app)/chat/page.tsx')};
setActiveSessionCacheScope('mounted-session');
globalThis.__go = (url) => navigateClient(url, 'push');
const spaces = [['c1', 'beacon-2-launch'], ['c2', 'garden']].map(([id, name]) => ({ id, name, type: 'channel', description: null, topic: null, is_default: false }));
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
  const receipts = [done('r-old', 'old'), done('r-two', 'two'), done('r-reply', 'reply'), done('r-elsewhere', 'elsewhere'), done('r-missed', 'missed'), done('r-garden', 'garden-one')];
  const reads: string[] = [];
  const server = { missed: false, failing: false, noHistory: false };
  const root = { ...said('two', 20), reply_count: 1 };
  const mounted = mount(code, url, {}, (_method, bare, full) => {
    if (bare === PATH) {
      reads.push(full);
      if (server.failing) return { status: 500, body: { error: 'no', code: 'INTERNAL_ERROR' } };
      const ids = idsIn(full);
      return { body: ids && knowsIds ? receipts.filter((receipt) => ids.includes(receipt.message_id)) : receipts };
    }
    if (server.noHistory && (bare === '/api/messages/c1' || bare === '/api/messages/two/thread')) return { status: 500, body: { error: 'no', code: 'INTERNAL_ERROR' } };
    if (bare === '/api/messages/c1') return { body: full.includes('cursor=') || full.includes('before=')
      ? { messages: [said('old', 5)], next_cursor: null } : { messages: [said('one', 10), root, ...(server.missed ? [said('missed', 45)] : [])], next_cursor: 'more' } };
    if (bare === '/api/messages/c2') return { body: { messages: [row('c2', 'garden-one', 'u-priya', 'Priya Shah', 'human', 12, 'Message garden-one')], next_cursor: null } };
    if (bare === '/api/messages/two/thread') return { body: { parent: root, replies: [said('reply', 25, 'two')] } };
    if (/^\/api\/spaces\/c\d\/members$/.test(bare) || bare === '/api/members') return { body: [human('u-priya', 'Priya Shah'), agent('u-scout', 'Scout')] };
    if (bare === '/api/spaces/c1') return { body: { id: 'c1', name: 'beacon-2-launch', type: 'channel' } };
    if (bare === '/api/spaces/c2') return { body: { id: 'c2', name: 'garden', type: 'channel' } };
    return undefined;
  });
  opened.push(mounted);
  const shows = (id: string) => mounted.document.querySelector(`[data-approval-place="${id}"]`) !== null;
  return { mounted, reads, shows, root, server };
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

test('a switch between rooms asks each room about its own messages, once a visit', async () => {
  const { mounted, reads, shows } = open('http://127.0.0.1/chat?space=c1');
  await until(mounted, () => shows('r-two'), 'the receipt in the first room');
  await pause(300);
  mounted.window.__go('/chat?space=c2');
  await until(mounted, () => shows('r-garden'), 'the receipt in the second room');
  await pause(300);
  mounted.window.__go('/chat?space=c1');
  await until(mounted, () => shows('r-two'), 'back in the first room');
  await pause(500);
  mounted.window.__go('/chat?space=c2');
  await until(mounted, () => shows('r-garden'), 'and in the second again');
  await pause(500);
  assert.deepEqual(reads.map((url) => [new URL(url, 'http://127.0.0.1').searchParams.get('space_id'), idsIn(url)!.sort()]),
    [['c1', ['one', 'two']], ['c2', ['garden-one']], ['c1', ['one', 'two']], ['c2', ['garden-one']]], 'one read each time it is joined');
});

test('one message missed while the connection was down is asked about when it is read', async () => {
  const { mounted, reads, shows, server } = open('http://127.0.0.1/chat?space=c1');
  await until(mounted, () => shows('r-two'), 'the receipt under its message');
  await pause(300);
  mounted.window.__deftDeliver('disconnect');
  server.missed = true;
  mounted.window.__deftDeliver('connect');
  await until(mounted, () => shows('r-missed'), 'the receipt of the missed message');
  assert.ok(shows('r-two'));
  assert.deepEqual(idsIn(reads.at(-1)!)!.sort(), ['missed', 'one', 'two']);
});

test('receipts that could not be read are asked for again when the thread of such a message opens', async () => {
  const { mounted, reads, shows, server, root } = open('http://127.0.0.1/chat?space=c1');
  await until(mounted, () => shows('r-two'), 'the receipt under its message');
  await pause(300);
  server.failing = true;
  mounted.window.__openThread(root);
  await until(mounted, () => reads.length === 2, 'the read of the thread');
  await pause(300);
  assert.equal(shows('r-reply'), false);
  server.failing = false;
  mounted.window.__openThread(null);
  await pause(300);
  mounted.window.__openThread(root);
  await until(mounted, () => shows('r-reply'), 'the receipt in the thread');
});

const retry = async (mounted: Mounted) => {
  const button = () => [...mounted.document.querySelectorAll('button')].find((one) => one.textContent === 'Retry');
  await until(mounted, () => button() !== undefined, 'Retry');
  (button() as unknown as { click(): void }).click();
};

test('a thread whose first read failed asks about its one reply after Retry', async () => {
  const { mounted, reads, shows, server, root } = open('http://127.0.0.1/chat?space=c1');
  await until(mounted, () => shows('r-two'), 'the receipt under its message');
  server.noHistory = true;
  mounted.window.__openThread(root);
  await until(mounted, () => mounted.document.body.textContent!.includes('Could not load replies.'), 'the failed thread');
  server.noHistory = false;
  await retry(mounted);
  await until(mounted, () => shows('r-reply'), 'the receipt in the thread');
  assert.deepEqual(idsIn(reads.at(-1)!)!.sort(), ['one', 'reply', 'two']);
});

test('a room whose first read failed asks about its history after Retry, also with a new message in it', async () => {
  const { mounted, shows, server } = open('http://127.0.0.1/chat?space=c1');
  server.noHistory = true;
  mounted.window.__go('/chat?space=c2');
  await until(mounted, () => shows('r-garden'), 'the receipt in the other room');
  mounted.window.__go('/chat?space=c1');
  await pause(300);
  mounted.window.__deftDeliver('message:new', said('one', 10));
  await pause(300);
  server.noHistory = false;
  await retry(mounted);
  await until(mounted, () => shows('r-two'), 'the receipt under its message');
});
