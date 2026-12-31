import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Socket } from 'socket.io-client';
import { PausedBanner, PausedBannerHost } from '../components/paused-banner';
import { api } from './api';
import { AuthContext } from './auth-context';
import {
  calmPausedRefusal,
  PAUSED_BANNER_TEXT,
  PAUSED_READ_MESSAGE,
  PAUSED_REFUSED_EVENT,
  PAUSED_WRITE_MESSAGE,
  parsePausedNotice,
} from './paused-notice';
import { prepareSocketForUse, stopIfPaused } from './socket';

const render = (props: Parameters<typeof PausedBanner>[0]) => renderToStaticMarkup(createElement(PausedBanner, props));

test('billing: the banner says payment is overdue, what still works and who can restore it', () => {
  const html = render({ notice: { reason: 'billing' } });
  assert.match(html, /role="region" aria-label="Workspace paused"/);
  assert.match(html, /This workspace is paused because a payment is overdue\. You can read messages, tasks and documents, but nothing can be changed, and AI, notifications and live updates are off\. The workspace owner can restore it by paying the outstanding invoice\./);
  assert.doesNotMatch(html, /You can read everything|restore\b(?! it)|<a\b/);
});

test('restore review: the banner says the workspace is being checked', () => {
  const html = render({ notice: { reason: 'restore_review' } });
  assert.match(html, /This workspace is being checked after a restore\. You can read messages, tasks and documents, but nothing can be changed yet\./);
  assert.doesNotMatch(html, /You can read everything|payment|invoice|<a\b/);
});

test('read only: the banner says the workspace is paused without naming payment', () => {
  const notice = parsePausedNotice({ reason: 'read_only' });
  assert.deepEqual(notice, { reason: 'read_only' });
  const html = render({ notice });
  assert.match(html, /data-paused-reason="read_only"/);
  assert.match(html, /This workspace is paused\. You can read messages, tasks and documents, but nothing can be changed, and AI, notifications and live updates are off\. An owner or admin of the workspace can tell you more\./);
  assert.doesNotMatch(html, /payment|invoice|billing|restore|<a\b/i);
});

test('emergency stop: the banner says outgoing activity is stopped, what still works and that scheduled items wait', () => {
  const html = render({ notice: { reason: 'emergency_stop' } });
  assert.match(html, /data-paused-reason="emergency_stop"/);
  assert.match(html, /Outgoing activity in this workspace is stopped while a problem is looked into\. You can still sign in and read messages and tasks, but nothing can be changed, and link previews, notifications and AI are off\. Scheduled messages and reminders wait until the stop is lifted\./);
  assert.doesNotMatch(html, /payment|invoice|restore|<a\b/);
});

test('not paused: no banner at all', () => {
  assert.equal(render({ notice: null }), '');
});

test('a visible paused page checks quietly and offers a reload to the same person in the same workspace', async t => {
  const require = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url));
  const { Window } = require('happy-dom') as { Window: new () => Window & typeof globalThis };
  const win = new Window();
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const reload = t.mock.method(win.location, 'reload', () => {});
  const refreshUser = t.mock.fn(async () => {});
  let status = 503;
  const check = t.mock.method(api, 'fetch', async (path: string) => {
    assert.equal(path, '/api/auth/me');
    if (!status) throw new Error('Offline');
    return Response.json({ user: { id: 'a' }, org: { id: 'one' } }, { status });
  });
  const show = (paused: boolean, user = 'a', org = 'one') => act(async () => {
    const value = { paused: paused ? { reason: 'billing' } : null, user: user ? { id: user } : null, org: org ? { id: org } : null, refreshUser };
    root.render(createElement(AuthContext.Provider, { value: value as never }, createElement(PausedBannerHost)));
  });
  const visible = (yes: boolean) => act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: yes ? 'visible' : 'hidden' });
    document.dispatchEvent(new win.Event('visibilitychange'));
  });
  const tick = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
  try {
    await show(true);
    await tick(50_000);
    assert.equal(check.mock.callCount(), 0);
    await tick(20_000);
    assert.equal(check.mock.callCount(), 1);
    await visible(false);
    await tick(150_000);
    assert.equal(check.mock.callCount(), 1);
    status = 0;
    await visible(true);
    assert.equal(check.mock.callCount(), 2);
    await visible(false);
    await visible(true);
    assert.equal(check.mock.callCount(), 2);
    assert.equal(refreshUser.mock.callCount(), 0);
    assert.match(document.body.textContent!, /payment is overdue/);
    status = 200;
    await tick(70_000);
    assert.equal(refreshUser.mock.callCount(), 1);
    await show(false);
    await show(false);
    assert.match(document.querySelector('[role=status]')!.textContent!, /This workspace is open again\. Send or copy what you have typed, then reload the page\./);
    assert.equal(reload.mock.callCount(), 0);
    const button = document.querySelector('button')!;
    assert.equal(button.textContent, 'Reload');
    button.click();
    assert.equal(reload.mock.callCount(), 1);
    await show(true);
    assert.match(document.body.textContent!, /payment is overdue/);
    assert.equal(document.querySelector('button'), null);
    for (const [user, org] of [['b', 'one'], ['a', 'two'], ['', '']] as const) {
      await show(true);
      await show(false, user, org);
      assert.equal(document.body.textContent, '');
      await show(false);
      assert.equal(document.body.textContent, '');
    }
  } finally {
    await act(async () => root.unmount());
    win.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('absent means not paused; an unknown reason still shows the neutral notice', () => {
  assert.equal(parsePausedNotice(undefined), null);
  assert.equal(parsePausedNotice(null), null);
  assert.deepEqual(parsePausedNotice({ reason: 'billing' }), { reason: 'billing' });
  assert.deepEqual(parsePausedNotice({ reason: 'restore_review' }), { reason: 'restore_review' });
  assert.deepEqual(parsePausedNotice({ reason: 'emergency_stop' }), { reason: 'emergency_stop' });
  assert.deepEqual(parsePausedNotice({ reason: 'read_only' }), { reason: 'read_only' });
  assert.deepEqual(parsePausedNotice({ reason: 'something-new' }), { reason: 'restore_review' });
  assert.equal(PAUSED_BANNER_TEXT.billing.includes('http'), false);
});

function withWindowEvents(run: (events: string[]) => Promise<void>) {
  const target = new EventTarget();
  const events: string[] = [];
  target.addEventListener(PAUSED_REFUSED_EVENT, (event) => events.push(event.type));
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = target;
  return run(events).finally(() => { (globalThis as { window?: unknown }).window = previous; });
}

test('a 503 PAUSED write is reported and its body replaced by the calm message', () => withWindowEvents(async (events) => {
  const refused = new Response(JSON.stringify({ error: 'This Deft install started paused: …DEFT_PAUSED_START', code: 'PAUSED' }), { status: 503 });
  const calmed = await calmPausedRefusal(refused, 'post');
  assert.equal(calmed.status, 503);
  assert.deepEqual(await calmed.json(), { error: PAUSED_WRITE_MESSAGE, code: 'PAUSED' });
  assert.deepEqual(events, [PAUSED_REFUSED_EVENT]);
}));

test('a 503 PAUSED read gets the read wording', () => withWindowEvents(async (events) => {
  const calmed = await calmPausedRefusal(new Response(JSON.stringify({ code: 'PAUSED', error: 'x' }), { status: 503 }), 'GET');
  assert.deepEqual(await calmed.json(), { error: PAUSED_READ_MESSAGE, code: 'PAUSED' });
  assert.deepEqual(events, [PAUSED_REFUSED_EVENT]);
}));

test('every other response passes through untouched', () => withWindowEvents(async (events) => {
  for (const response of [
    new Response('{"ok":true}', { status: 200 }),
    new Response(JSON.stringify({ code: 'DATABASE_UNAVAILABLE', error: 'Database unavailable' }), { status: 503 }),
    new Response('not json', { status: 503 }),
  ]) {
    assert.equal(await calmPausedRefusal(response, 'POST'), response);
  }
  assert.deepEqual(events, []);
}));

test('realtime refused as PAUSED stops reconnecting and later uses do not restart it', () => withWindowEvents(async (events) => {
  let disconnects = 0;
  let connects = 0;
  const socket = {
    active: false,
    auth: {},
    connect() { connects += 1; return socket; },
    disconnect() { disconnects += 1; return socket; },
  } as unknown as Socket;
  assert.equal(stopIfPaused(socket, 'Invalid token'), false);
  assert.equal(disconnects, 0);
  assert.equal(stopIfPaused(socket, 'PAUSED'), true);
  assert.equal(disconnects, 1);
  assert.deepEqual(events, [PAUSED_REFUSED_EVENT]);
  prepareSocketForUse(socket, 'fresh');
  assert.equal(connects, 0);
}));

test('shared refusal helpers surface the paused reason for Knowledge and chat reactions', async () => {
  const { refusalWords } = await import('../components/wiki-marks');
  const { tryChatWrite } = await import('./chat-write');
  const paused = () => new Response(JSON.stringify({ code: 'PAUSED', error: PAUSED_WRITE_MESSAGE }), { status: 503 });
  assert.equal(await refusalWords(paused(), 'Page could not be saved. Your edit is still open.'), PAUSED_WRITE_MESSAGE);
  assert.equal(await refusalWords(new Response(JSON.stringify({ code: 'INTERNAL_ERROR', error: 'boom' }), { status: 500 }), 'Fallback'), 'Fallback');
  assert.deepEqual(await tryChatWrite(async () => paused()), { done: false, said: PAUSED_WRITE_MESSAGE, paused: true });
});

test('XMLHttpRequest upload refusals and the invite page use plain paused wording', () => withWindowEvents(async (events) => {
  const { calmPausedBody, PAUSED_INVITE_MESSAGE } = await import('./paused-notice');
  const raw = { code: 'PAUSED', error: 'This Deft install started paused: DEFT_PAUSED_START' };
  assert.deepEqual(calmPausedBody(503, raw, 'POST'), { error: PAUSED_WRITE_MESSAGE, code: 'PAUSED' });
  assert.deepEqual(events, [PAUSED_REFUSED_EVENT]);
  assert.equal(calmPausedBody(500, raw, 'POST'), raw);
  assert.match(PAUSED_INVITE_MESSAGE, /read-only/i);
  assert.doesNotMatch(PAUSED_INVITE_MESSAGE, /DEFT_PAUSED_START|could not be reached/i);
}));
