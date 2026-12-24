/**
 * CI only (a browser). Nothing covers the message box (170): the real chat page, thread, call strip, huddle
 * invitation, install hint and alerts, placed as the (app) layout places them, with only the network, socket and
 * session replaced.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const HARNESS = `
import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ChatPage from '@/app/(app)/chat/page';
import { AppHeader } from '@/components/app-header';
import { api } from '@/lib/api';
import { ChatContext } from '@/lib/chat-context';
import { BottomNotices } from '@/components/bottom-notices';
import { HuddleOverlay } from '@/components/huddle-overlay';
import { HuddleRingToast } from '@/components/huddle-ring-toast';
import { IosInstallHint } from '@/components/ios-install-hint';
import { NotificationToasts, placementForTests } from '@/components/notification-toasts';
import { Toasts, useToast } from '@/components/toast';
import { SPACES } from './test/mounted/deft-chat-fixtures';

const noop = () => {};
window.__placement = placementForTests;
const none = new Map();
const endRing = () => window.__show({ ring: false });
function Page() {
  const [threadMessage, setThreadMessage] = useState(null);
  const [show, setShow] = useState({ call: false, expanded: false, muted: false, alerts: 0, ring: false, hint: false, people: 2, more: 0, burst: false, wordy: false });
  window.__show = (next) => setShow((now) => ({ ...now, ...next }));
  window.__toast = useToast();
  const chat = useMemo(() => ({
    spaces: SPACES, activeSpaceId: 's1', setActiveSpaceId: noop, syncActiveSpaceIdFromUrl: noop, presence: none, threadMessage, setThreadMessage,
    unreadCounts: none, mentionCounts: none, markSpaceRead: noop, refreshSpaces: noop, orgMembers: [], openDmWith: async () => false,
    startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false, huddleError: null,
    clearHuddleError: noop, activeHuddles: none }), [threadMessage]);
  // What the cards ask to be dismissed (by a press, or as their time runs out), in order; the stack here keeps them.
  const dismissed = (id: string) => { ((window as any).__dismissed ??= []).push(id); };
  const cards = [{ id: 'n1', title: 'Rahul mentioned you in #launch', body: 'Crate two is at the gate and the long version of this goes on', href: '/a', chat: true },
    { id: 'n2', title: 'A task was assigned to you', body: 'Book the van', href: '/b', chat: false },
    { id: 'n3', title: 'Mei Tan replied in #launch', body: 'The crates are on the van', href: '/c', chat: true }].slice(0, show.alerts);
  // A fourth, arriving last: newest first, as the layout's stack keeps them (lib/notification-toast.ts); the oldest is "+1 more".
  if (show.burst) cards.splice(0, cards.length, { id: 'b4', title: 'Rahul mentioned you in #launch (4)', body: 'Last one, then the van', href: '/d', chat: true },
    { id: 'b3', title: 'Rahul mentioned you in #launch (3)', body: 'And the badges', href: '/e', chat: true },
    { id: 'b2', title: 'Rahul mentioned you in #launch (2)', body: 'The press list too', href: '/f', chat: true });
  // Previews as long as a card shows (two lines).
  if (show.wordy) for (const card of cards) card.body = card.body + ', and then everything else that was said after it, which goes on well past the second line of the card';
  return (
    <ChatContext.Provider value={chat}>
      <div className="flex h-dvh overflow-hidden">
        {/* The app's sidebar, as a tablet and a laptop have it: the conversation starts right of it. */}
        {window.__sidebar && <aside data-test-sidebar="" className="w-[240px] flex-shrink-0" />}
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden">{window.__home
          ? <div id="scroller" className="h-full overflow-y-auto" style={{ paddingBottom: 'calc(64px + var(--bottom-clear, 0px))' }}>
              {Array.from({ length: 12 }, (_, i) => <button key={i} className="block w-full" style={{ height: 160 }}>{'Widget ' + (i + 1)}</button>)}
            </div>
          // The app's own bar above the page, as a phone or a small tablet has it.
          // With __tall, the page under it is taller than the screen: the conversation reaches below its bottom edge.
          : window.__appBar ? <div className="flex h-full flex-col"><AppHeader onMenuClick={noop} /><div className="min-h-0 flex-1">{window.__tall ? <div style={{ height: 1000 }}><ChatPage /></div> : <ChatPage />}</div></div>
          : <ChatPage />}</main>
        {show.call && <HuddleOverlay huddleId="h1" spaceId="s1" duration={show.people > 2 ? 3725 : 65} connection="connected" selfUserId="u-priya" cameraOn={false}
          participants={[{ user_id: 'u-priya', user_name: 'Priya Shah', muted: show.muted }, { user_id: 'u-rahul', user_name: 'Rahul Mehta', muted: false },
            ...Array.from({ length: show.people - 2 }, (_, i) => ({ user_id: 'u-more-' + i, user_name: 'Mei Tan', muted: false }))]}
          muted={show.muted} expanded={show.expanded} speakingMap={none} localVideo={null} remoteVideos={none} onToggleCamera={noop} onLeave={noop}
          onToggleMute={() => setShow((now) => ({ ...now, muted: !now.muted }))} onToggleExpanded={() => setShow((now) => ({ ...now, expanded: !now.expanded }))} />}
        <BottomNotices>
          {show.hint && <IosInstallHint />}
          {show.ring && <HuddleRingToast rings={[{ id: 'r1', huddle_id: 'h2', space_id: 's1', space_name: 'launch', created_by_name: 'Rahul Mehta', participants: [{}] }]} spaces={[{ id: 's1', type: 'public' }]} busy={false} onJoin={noop} onDismiss={endRing} />}
          <Toasts />
          <NotificationToasts stack={{ cards, more: show.burst ? 1 : show.more }} onOpen={noop} onDismiss={dismissed} onMore={noop} />
        </BottomNotices>
      </div>
    </ChatContext.Provider>
  );
}
localStorage.setItem('deft-access-token', 'mounted-test-token');
// The list of names keeps what it loads only for the same signed-in session.
const token = 'h.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 'test' })) + '.s';
api.getAccessToken = () => token;
createRoot(document.getElementById('root')).render(<Page />);
`;

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: HARNESS, resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife',
    jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL': '"true"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  css = await appStyles(['src/components', 'src/app/(app)/chat', 'src/lib/bottom-dock.ts', 'src/ui-tests/bottom-dock-mounted.test.ts']);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

type Shape = { width: number; height: number };
const SHAPES: Shape[] = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 390, height: 480 }];

async function open(shape: Shape, { thread = false, home = false, long = false, touch = false, motion = false, card = false, cardOn = 0, review = false, few = false, appBar = false, sidebar = false, count = 30, tall = false } = {}) {
  const phone = shape.width < 768;
  const context = await browser.newContext({
    viewport: shape, ...(phone ? { userAgent: IPHONE } : {}), ...(touch ? { isMobile: true, hasTouch: true } : {}), reducedMotion: motion ? 'no-preference' : 'reduce',
  });
  // tsx wraps named functions in this helper, also the ones sent to the page.
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${thread ? '&thread=t1' : ''}`);
  if (home) await page.evaluate(() => { (window as any).__home = true; });
  if (appBar) await page.evaluate(() => { (window as any).__appBar = true; });
  if (sidebar) await page.evaluate(() => { (window as any).__sidebar = true; });
  if (tall) await page.evaluate(() => { (window as any).__tall = true; });
  // Thirty messages (or `count`), and as many replies; somebody has reacted to the last of each. With `card`, a message (the last,
  // or number `cardOn`) waits on an approval: its card, with its main button, Dismiss and Details. With `review`, the
  // approval is one the server asks to be read whole first: its main button is Review, which opens the card.
  // With `few`, a conversation of one message and a thread of one reply.
  if (long || few) await page.evaluate(({ card, cardOn, review, few, count }: { card: boolean; cardOn: number; review: boolean; few: boolean; count: number }) => {
    const many = (kind: string) => Array.from({ length: count }, (_, i) => ({
      id: `${kind}-${i + 1}`, space_id: 's1', content: i === count - 1 ? `The last ${kind}` : `Line ${i + 1} of the ${kind}`, user_id: i % 2 ? 'u-rahul' : 'u-mei', user_name: i % 2 ? 'Rahul Mehta' : 'Mei Tan',
      user_avatar: null, is_deleted: false, edited_at: null, created_at: new Date(Date.UTC(2026, 9, 22, 11, i * 2)).toISOString(),
      reactions: i === count - 1 ? [{ emoji: '👍', count: 1, users: ['u-mei'] }] : [], reply_count: 0, latest_reply_at: null, file_ids: [],
    }));
    const root = { ...many('message')[0]!, id: 't1', content: 'Destination message from Priya', reply_count: few ? 1 : 30 };
    const pending = card ? [{ id: 'act-1', message_id: `message-${cardOn || count}`, action: 'create_task', params: { title: 'Pack the crates', description: 'For Friday.' },
      approval_status: 'pending', approval_tier: 'quick', created_at: new Date(Date.UTC(2026, 9, 22, 12, 0)).toISOString(), proposer: 'defty',
      review_level: review ? 'confirm' : 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null }] : [];
    (window as any).__sent = [];
    (window as any).__deftApiOverride = (method: string, path: string) => {
      if (method === 'GET' && path === '/api/messages/s1') return { body: { messages: few ? [root] : [root, ...many('message')] } };
      if (method === 'GET' && path === '/api/messages/t1/thread') return { body: { parent: root, replies: few ? many('reply').slice(-1) : many('reply') } };
      // Tests add approvals that arrive later to __pending.
      if (method === 'GET' && path === '/api/agent/actions/pending-by-space') return { body: (window as any).__pending };
      if (method === 'POST' && path.startsWith('/api/agent/actions/act-1/')) {
        (window as any).__sent.push(path);
        return { body: path.endsWith('/reject') ? { status: 'rejected', success: true } : { status: 'approved' } };
      }
      return undefined;
    };
    (window as any).__pending = pending;
  }, { card, cardOn, review, few, count });
  await page.addScriptTag({ content: js });
  if (!home) {
    await page.getByText('Destination message from Priya').first().waitFor({ state: 'attached', timeout: count > 100 ? 40_000 : 10_000 });
    if (thread) await page.getByText(long || few ? 'The last reply' : 'for the detail.').first().waitFor();
    await page.locator('.deft-editor').last().waitFor();
  }
  return { page, errors, close: () => context.close() };
}

const frames = (page: any) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))));

/** Below 640 px wide or 500 px high one card stands for every alert (components/notification-toasts.tsx). */
const oneCard = (page: any): Promise<boolean> => page.evaluate(() => matchMedia('(max-width: 639.98px), (max-height: 499.98px)').matches);

/**
 * Waits for the alerts that were raised to show. Where one card stands for two or more, it says "N new
 * notifications" here, as one of them is a task.
 */
async function alertsShown(page: any, alerts: number) {
  const text = await oneCard(page) && alerts > 1 ? `${alerts} new notifications`
    : ['Rahul mentioned you', 'A task was assigned to you', 'Mei Tan replied'][alerts - 1]!;
  await page.getByText(text).first().waitFor({ state: 'attached' });
}

/** Two lines typed into the message box on top: the thread's when one is open. */
async function draft(page: any) {
  const editor = page.locator('.deft-editor').last();
  await editor.click();
  await page.keyboard.type('The van is booked');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('and the crates are ready');
  await frames(page);
}

/** What pops up and what it must keep off, as the page draws them. */
const look = (page: any) => page.evaluate(() => {
  const rect = (element: Element) => { const { left, right, top, bottom } = element.getBoundingClientRect(); return { left, right, top, bottom }; };
  const visible = (element: Element) => { const r = element.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const column = rect(document.getElementById('deft-bottom-notices')!);
  // Scrolled, the column is cut off above the message box.
  column.bottom -= Number(/inset\(0px 0px (\d+)px/.exec(getComputedStyle(document.getElementById('deft-bottom-notices')!).clipPath)?.[1] ?? 0);
  const leaves = [...document.querySelectorAll('#deft-bottom-notices [data-notification-toast], #deft-bottom-notices [data-toast], #deft-bottom-notices [role="status"]')]
    .filter(visible).map((element) => {
      const r = rect(element);
      // Only what the scrolling column shows.
      return { ...r, top: Math.max(r.top, column.top), bottom: Math.min(r.bottom, column.bottom), name: element.textContent!.slice(0, 40) };
    }).filter((r) => r.bottom > r.top);
  const call = [...document.querySelectorAll('[data-huddle-view]')].filter(visible).map((element) => ({ ...rect(element), name: element.getAttribute('data-huddle-view')! }));
  // The cards that stand under a conversation's header, outside the column: measured apart.
  const tops = [...document.querySelectorAll('[data-notification-toasts-top] [data-notification-toast]')].filter(visible)
    .map((element) => ({ ...rect(element), name: element.textContent!.slice(0, 40) }));
  // The notification cards and "+N more" that stand in the column, in the corner.
  const corner = [...document.querySelectorAll('#deft-bottom-notices [aria-label="Notifications"] > *')].filter(visible)
    .map((element) => ({ ...rect(element), name: element.textContent!.slice(0, 40) }));
  // Where the notification cards are, under a header or in the corner.
  const cards = '[data-notification-toasts-top], #deft-bottom-notices [aria-label="Notifications"]';
  // Every control on the screen that is not part of a notice, and whether a press at its middle reaches it. Only what
  // is drawn: a message's buttons that show only under the pointer are not there to cover.
  const notices = '#deft-bottom-notices, [data-notification-toasts-top], [data-huddle-view]';
  const drawn = (element: Element) => typeof element.checkVisibility !== 'function' || element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const controls = [...document.querySelectorAll('button, a[href], input, textarea, [role="button"], .deft-editor')]
    .filter((element) => visible(element) && drawn(element) && !element.closest(notices)).map((element) => {
      // Only what its list shows: a control scrolled half out of sight is cut off at the list's edge.
      const r = rect(element);
      const list = element.parentElement?.closest('.overflow-y-auto, .overflow-auto');
      if (list) { const l = rect(list); r.top = Math.max(r.top, l.top); r.bottom = Math.min(r.bottom, l.bottom); }
      const x = (r.left + r.right) / 2;
      const y = (r.top + r.bottom) / 2;
      const onScreen = x >= 0 && x < window.innerWidth && y >= 0 && y < window.innerHeight;
      const hit = onScreen ? document.elementFromPoint(x, y) : null;
      // What a press there would reach if the cards were not there: a control another layer hides (a channel under
      // its open thread on a phone) is not one the cards could cover.
      const beneath = onScreen ? document.elementsFromPoint(x, y).find((one) => !one.closest(cards)) : null;
      const free = Boolean(beneath && (element.contains(beneath) || beneath.contains(element)));
      return { ...r, onScreen, free, pressed: Boolean(hit && (element.contains(hit) || hit.contains(element))), under: Boolean(hit?.closest(cards)),
        name: element.getAttribute('aria-label') ?? element.getAttribute('title') ?? element.textContent!.trim().slice(0, 30) };
    }).filter((control) => control.bottom > control.top && control.free);
  // The header of the conversation the cards stand in (on a phone a thread lies over its channel, header and all).
  const region = document.querySelector('[data-notification-toasts-top]:not(:empty)');
  const header = [...document.querySelectorAll('[data-room-header] button')].filter(visible).map((element) => {
    const r = rect(element);
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return { name: element.getAttribute('aria-label') ?? element.getAttribute('title') ?? element.textContent!.trim().slice(0, 30),
      own: Boolean(region && element.closest('[data-room-header]')!.parentElement!.contains(region)),
      pressed: Boolean(hit && element.contains(hit)), under: Boolean(hit?.closest(cards)), ...r };
  });
  const phone = window.innerWidth < 768;
  const editors = [...document.querySelectorAll('.deft-editor')].filter(visible);
  // On a phone the thread lies over the channel.
  const boxes = (phone ? editors.slice(-1) : editors).map((editor) => {
    const box = editor.closest('.flex-shrink-0.relative')!;
    const send = [...box.querySelectorAll('button[aria-label^="Send message"]')].find(visible)!;
    const s = rect(send);
    const hit = document.elementFromPoint((s.left + s.right) / 2, (s.top + s.bottom) / 2);
    return { ...rect(box), send: send.contains(hit) };
  });
  // How tall the room under each header is: nothing there while the cards stand in the corner.
  const bands = [...document.querySelectorAll('[data-notice-slot]')].map((slot) => slot.getBoundingClientRect().height);
  return { leaves, tops, corner, controls, header, call, boxes, bands, height: window.innerHeight, width: window.innerWidth };
});
/** The notification cards that are up, wherever they stand: under a conversation's header, or in the corner. */
const cardsUp = (seen: any) => [...seen.tops, ...seen.corner.filter((one: any) => !/^\+\d+ more/.test(one.name))];

type Box = { left: number; right: number; top: number; bottom: number };
const cross = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

function nothingCovered(seen: any, at: string) {
  assert.ok(seen.boxes.length > 0, `${at}: a message box`);
  for (const box of seen.boxes) {
    assert.equal(box.send, true, `${at}: Send can be pressed`);
    assert.ok(box.top >= 0 && box.bottom <= seen.height + 0.5, `${at}: the message box is whole on the screen: ${JSON.stringify(box)}`);
    for (const over of [...seen.leaves, ...seen.tops, ...seen.call]) assert.equal(cross(over, box), false, `${at}: "${over.name}" over the message box: ${JSON.stringify({ over, box })}`);
  }
  const all = [...seen.leaves, ...seen.tops, ...seen.call];
  for (const [index, one] of all.entries()) {
    assert.ok(one.left >= 0 && one.right <= seen.width && one.top >= 0 && one.bottom <= seen.height, `${at}: "${one.name}" is on the screen: ${JSON.stringify(one)}`);
    for (const other of all.slice(index + 1)) assert.equal(cross(one, other), false, `${at}: "${one.name}" and "${other.name}" overlap`);
  }
  topCoversNothing(seen, at);
}

/** The phone's card in a conversation lies over no control at all: the conversation's header buttons and everything else. */
function topCoversNothing(seen: any, at: string) {
  for (const button of seen.header) {
    assert.equal(button.under, false, `${at}: the header's "${button.name}" is under a notification card`);
    for (const top of seen.tops) assert.equal(cross(top, button), false, `${at}: "${top.name}" over the header's "${button.name}"`);
    if (button.own) assert.equal(button.pressed, true, `${at}: the header's "${button.name}" can be pressed`);
  }
  for (const control of seen.controls) {
    assert.equal(control.under, false, `${at}: "${control.name}" is under a notification card: ${JSON.stringify(control)}`);
    for (const top of [...seen.tops, ...seen.corner]) assert.equal(cross(top, control), false, `${at}: "${top.name}" over "${control.name}": ${JSON.stringify({ top, control })}`);
  }
}

for (const shape of SHAPES) {
  for (const thread of [false, true]) {
    test(`${shape.width}×${shape.height}, ${thread ? 'a thread' : 'a channel'}: a call, two alerts, the hint and an error keep off a two-line draft`, async () => {
      const f = await open(shape, { thread });
      try {
        await draft(f.page);
        await f.page.evaluate(() => {
          (window as any).__show({ call: true, hint: true, alerts: 2 });
          (window as any).__toast({ message: 'The document could not be made.', tone: 'error' });
        });
        await alertsShown(f.page, 2);
        await frames(f.page);
        const seen = await look(f.page);
        assert.equal(seen.call.length, 1, 'one call strip');
        // Under the conversation's header, or in the corner where they cover nothing of it: on a phone as one card.
        assert.deepEqual(cardsUp(seen).map((top: any) => top.name.slice(0, 19)).sort(), shape.width < 640 ? ['2 new notifications'] : ['A task was assigned', 'Rahul mentioned you'], 'the alerts');
        if (shape.height > 800) {
          const names = [...seen.leaves, ...seen.tops].map((leaf: any) => leaf.name).join('|');
          const alerts = shape.width < 640 ? [/2 new notifications/] : [/Rahul mentioned you/, /A task was assigned/];
          for (const part of [...alerts, /could not be made/, ...(shape.width < 768 ? [/Home Screen/] : [])]) assert.match(names, part, 'all of them show');
        }
        nothingCovered(seen, 'draft');
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    });
  }

  test(`${shape.width}×${shape.height}: an alert, an invitation and a message come and go without moving the conversation or the message box`, async () => {
    const f = await open(shape);
    try {
      await draft(f.page);
      // Where each stands in its list. On a phone the alert takes its own room under the header, and the list scrolls
      // by as much: so the place in the list is measured from the list's own top, which moves down with it.
      const places = () => f.page.evaluate(() => [...document.querySelectorAll('.message-content, .deft-editor')].map((element) => {
        const list = element.closest('.overflow-y-auto:has(.deft-call-room)');
        return Math.round(element.getBoundingClientRect().top + (list ? list.scrollTop - list.getBoundingClientRect().top : 0));
      }));
      // Where each stands on the screen.
      const seenAt = () => f.page.evaluate(() => [...document.querySelectorAll('.message-content, .deft-editor')].map((element) => Math.round(element.getBoundingClientRect().top)));
      const start = await places();
      assert.ok(start.length >= 2);
      let reading = await seenAt();
      for (const step of [{ alerts: 1 }, { alerts: 2 }, { ring: true }, { call: true }, { ring: false }, { alerts: 0 }, { call: false }]) {
        await f.page.evaluate((next: object) => (window as any).__show(next), step);
        await frames(f.page);
        assert.deepEqual(await places(), start, JSON.stringify(step));
        // Only the call may move it: a conversation that stood at its end goes up off the strip.
        if (!('call' in step)) assert.deepEqual(await seenAt(), reading, `on the screen: ${JSON.stringify(step)}`);
        const alerts = 'alerts' in step ? step.alerts ?? 0 : 0;
        if (alerts > 0) assert.equal(cardsUp(await look(f.page)).length, shape.width < 640 ? 1 : alerts, `the alerts show: ${JSON.stringify(step)}`);
        reading = await seenAt();
        if ('ring' in step) await f.page.waitForTimeout(250);
        nothingCovered(await look(f.page), JSON.stringify(step));
      }
      await f.page.evaluate(() => (window as any).__toast({ message: 'Post undone' }));
      await f.page.getByText('Post undone').waitFor();
      assert.deepEqual(await places(), start, 'a message');
      nothingCovered(await look(f.page), 'a message');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test(`${shape.width}×${shape.height}: the strip keeps its controls, and opens`, async () => {
    const f = await open(shape);
    try {
      // With nothing written, a phone's message box has a microphone where Send is.
      await draft(f.page);
      await f.page.evaluate(() => (window as any).__show({ call: true, alerts: 1 }));
      const phone = shape.width < 768;
      const strip = f.page.locator(`[data-huddle-view="compact-${phone ? 'phone' : 'laptop'}"]`);
      const names = phone ? ['Open huddle in launch', 'Mute', 'Leave huddle'] : ['Mute huddle microphone', 'Turn camera on', 'Expand huddle', 'Leave huddle'];
      for (const name of names) await strip.getByRole('button', { name, exact: true }).click({ trial: true });
      await strip.getByRole('button', { name: names.find((name) => name.startsWith('Mute'))!, exact: true }).click();
      await strip.getByRole('button', { name: phone ? 'Unmute' : 'Unmute huddle microphone', exact: true }).waitFor();
      await strip.getByRole('button', { name: phone ? 'Open huddle in launch' : 'Expand huddle', exact: true }).click();
      const opened = f.page.locator(`[data-huddle-view="${phone ? 'sheet-phone' : 'panel-laptop'}"]`);
      await opened.getByRole('button', { name: 'Turn camera on', exact: true }).waitFor();
      await f.page.waitForTimeout(300);
      const seen = await look(f.page);
      const call = seen.call.find((view: any) => view.name === (phone ? 'sheet-phone' : 'panel-laptop'));
      for (const leaf of [...seen.leaves, ...seen.tops]) assert.equal(cross(leaf, call), false, `"${leaf.name}" over the open call`);
      if (!phone) nothingCovered(seen, 'the open call');
      if (shape.width < 640) {
        // Over the open call sheet nothing pops up: the alert waits, and shows once the sheet is closed.
        assert.deepEqual(cardsUp(seen), [], 'no card over the open call sheet');
        assert.equal(await f.page.getByText('Rahul mentioned you').count(), 0, 'the alert waits');
        await f.page.waitForTimeout(7_000);
        await opened.getByRole('button', { name: 'Minimize huddle', exact: true }).click();
        await f.page.getByText('Rahul mentioned you').waitFor();
        await frames(f.page);
        const after = await look(f.page);
        assert.equal(cardsUp(after).length, 1, 'shown once the sheet is closed, its full time still to come');
        nothingCovered(after, 'after the open call');
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test(`${shape.width}×${shape.height}: on a page without a message box they stay in the corner, and its last item can be reached`, async () => {
    const f = await open(shape, { home: true });
    try {
      await f.page.getByRole('button', { name: 'Widget 1', exact: true }).waitFor();
      await f.page.evaluate(() => (window as any).__show({ hint: true, alerts: 2 }));
      await alertsShown(f.page, 2);
      await frames(f.page);
      const seen = await look(f.page);
      // Away from a conversation the phone's one card stands in the column too.
      assert.deepEqual(seen.tops, [], 'no card at the top of a page without a conversation');
      if (shape.width < 640) assert.match(seen.leaves.map((leaf: any) => leaf.name).join('|'), /2 new notifications/);
      const lowest = Math.max(...seen.leaves.map((leaf: Box) => leaf.bottom));
      assert.ok(Math.abs(shape.height - 16 - lowest) <= 1, `16px from the bottom: ${lowest}`);
      await f.page.evaluate(() => { const scroller = document.getElementById('scroller')!; scroller.scrollTop = scroller.scrollHeight; });
      await frames(f.page);
      const last = await f.page.getByRole('button', { name: 'Widget 12', exact: true }).evaluate((element: Element) => {
        const r = element.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      for (const leaf of seen.leaves) assert.equal(cross(leaf, last), false, `"${leaf.name}" over the last widget`);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

test('390×844: the list of names opened from the message box is kept clear too', async () => {
  const f = await open({ width: 390, height: 844 });
  try {
    await f.page.evaluate(() => (window as any).__show({ call: true, alerts: 1 }));
    await f.page.locator('.deft-editor').last().click();
    await f.page.keyboard.type('@Ra');
    const list = f.page.locator('[data-dock-popup]');
    await list.getByText('Rahul Mehta').waitFor();
    await frames(f.page);
    const menu = await list.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    const seen = await look(f.page);
    for (const over of [...seen.leaves, ...seen.tops, ...seen.call]) assert.equal(cross(over, menu), false, `"${over.name}" over the names`);
    await list.getByText('Rahul Mehta').click();
    await list.waitFor({ state: 'detached' });
    await frames(f.page);
    nothingCovered(await look(f.page), 'after choosing');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test('1440×900: every choice of the schedule menu can be pressed during a call', async () => {
  const f = await open({ width: 1440, height: 900 });
  try {
    await draft(f.page);
    await f.page.evaluate(() => (window as any).__show({ call: true, alerts: 2 }));
    await f.page.getByTitle('Schedule send').click();
    for (const name of ['In 30 minutes', 'In 1 hour', 'In 3 hours', 'Tomorrow 9:00 AM', 'View scheduled messages']) await f.page.getByRole('button', { name, exact: true }).click({ trial: true });
    const menu = await f.page.getByText('Schedule for', { exact: true }).evaluate((element: Element) => {
      const r = element.parentElement!.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    const seen = await look(f.page);
    for (const over of [...seen.leaves, ...seen.tops, ...seen.call]) assert.equal(cross(over, menu), false, `"${over.name}" over the schedule menu`);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

for (const shape of SHAPES.slice(0, 2)) {
  for (const thread of [false, true]) {
    test(`${shape.width}×${shape.height}, ${thread ? 'a thread' : 'a channel'}: during a call the last message and its buttons can be pressed`, async () => {
      const f = await open(shape, { thread, long: true });
      try {
        const said = f.page.getByText(thread ? 'The last reply' : 'The last message').last();
        const atEnd = () => f.page.waitForFunction((words: string) => {
          const found = [...document.querySelectorAll('.deft-call-room')].map((room) => room.closest('.overflow-y-auto')!).find((list) => list.textContent!.includes(words));
          return found && found.scrollHeight - found.scrollTop - found.clientHeight <= 2;
        }, thread ? 'The last reply' : 'The last message');
        await atEnd();
        await f.page.evaluate(() => (window as any).__show({ call: true }));
        await f.page.locator('[data-huddle-view^="compact-"]:visible').waitFor();
        await frames(f.page);
        await atEnd();
        // Where they stand, without scrolling to them.
        const free = (element: Element) => { const r = element.getBoundingClientRect(); return element.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)); };
        assert.equal(await said.evaluate(free), true, 'the message');
        assert.equal(await f.page.getByRole('button').filter({ hasText: '👍' }).last().evaluate(free), true, 'its reaction');
        if (shape.width >= 768 && !thread) {
          await said.hover();
          assert.equal(await f.page.getByTitle('Reply', { exact: true }).last().evaluate(free), true, 'Reply');
        }
        await f.page.evaluate(() => (window as any).__show({ call: false }));
        await frames(f.page);
        assert.equal(await f.page.locator('.deft-call-room').last().evaluate((room: Element) => room.getBoundingClientRect().height), 0, 'no room is left after the call');
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    });
  }
}

test('390×844: "is typing" in a channel is kept clear too', async () => {
  const f = await open({ width: 390, height: 844 });
  try {
    await draft(f.page);
    await f.page.evaluate(() => {
      (window as any).__show({ call: true, alerts: 1 });
      (window as any).__deftDeliver('typing:start', { space_id: 's1', user_id: 'u-rahul', user_name: 'Rahul Mehta' });
    });
    const line = f.page.getByText('is typing...');
    await line.waitFor();
    await frames(f.page);
    const typing = await line.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    const seen = await look(f.page);
    for (const over of [...seen.leaves, ...seen.tops, ...seen.call]) assert.equal(cross(over, typing), false, `"${over.name}" over "is typing"`);
    nothingCovered(seen, 'while somebody types');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

for (const shape of SHAPES.slice(0, 2)) {
  test(`${shape.width}×${shape.height}: "Defty is reading" in a thread is kept clear too`, async () => {
    const f = await open(shape, { thread: true });
    try {
      await draft(f.page);
      await f.page.evaluate(() => {
        (window as any).__show({ call: true, alerts: 1 });
        (window as any).__deftDeliver('agent:working', { space_id: 's1', thread_id: 't1', agent_user_id: 'u-defty', agent_name: 'Defty', state: 'started', label: 'reading' });
      });
      // The channel says it as well; the thread's is the later one.
      const line = f.page.getByRole('status').filter({ hasText: 'is reading the conversation' }).last();
      await line.waitFor();
      await frames(f.page);
      const reading = await line.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
      const seen = await look(f.page);
      assert.ok(reading.left >= seen.boxes.at(-1).left - 24 && reading.bottom <= seen.boxes.at(-1).top + 1, 'it stands on the thread\'s message box');
      for (const over of [...seen.leaves, ...seen.tops, ...seen.call]) assert.equal(cross(over, reading), false, `"${over.name}" over "Defty is reading": ${JSON.stringify({ over, reading })}`);
      nothingCovered(seen, 'while Defty reads');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

// The thread stands beside the channel at 1100px and over it at 1024px: the channel's message box keeps clear of it either way (components/side-panel-place.tsx).
for (const width of [1100, 1024]) test(`${width}×768 by touch: the call strip, wider than the thread, keeps off a tall draft in the channel beside it`, async () => {
  const f = await open({ width, height: 768 }, { thread: true, touch: true });
  try {
    await f.page.locator('.deft-editor').first().click();
    for (let line = 1; line <= 6; line++) {
      await f.page.keyboard.type(`Line ${line}`);
      await f.page.keyboard.press('Shift+Enter');
    }
    await f.page.evaluate(() => (window as any).__show({ call: true, alerts: 1 }));
    await f.page.getByText('Rahul mentioned you').waitFor();
    await frames(f.page);
    const seen = await look(f.page);
    assert.equal(seen.boxes.length, 2, 'the channel and the thread side by side');
    const [channel, thread] = seen.boxes;
    assert.ok(channel.right <= thread.left + 0.5, `beside each other: ${JSON.stringify(seen.boxes)}`);
    assert.ok(channel.top < thread.top - 40, `the channel's draft is the taller one: ${JSON.stringify(seen.boxes)}`);
    assert.ok(seen.call.length === 1 && seen.call[0].left < channel.right, `the strip reaches into the channel: ${JSON.stringify(seen.call)}`);
    nothingCovered(seen, 'unequal drafts');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test('1440×900: "is typing" is kept clear after a look at the Docs tab, where the call began', async () => {
  const f = await open({ width: 1440, height: 900 });
  try {
    await f.page.getByRole('tab', { name: 'Docs' }).click();
    await f.page.evaluate(() => (window as any).__show({ call: true }));
    await frames(f.page);
    await f.page.getByRole('tab', { name: 'Chat' }).click();
    await f.page.locator('.deft-editor').last().waitFor();
    await frames(f.page);
    await f.page.evaluate(() => (window as any).__deftDeliver('typing:start', { space_id: 's1', user_id: 'u-rahul', user_name: 'Rahul Mehta' }));
    const line = f.page.getByText('is typing...');
    await line.waitFor();
    await frames(f.page);
    const typing = await line.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    const { call } = await look(f.page);
    assert.equal(call.length, 1);
    assert.equal(cross(call[0], typing), false, JSON.stringify({ strip: call[0], typing }));
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

for (const shape of SHAPES.slice(0, 2)) {
  test(`${shape.width}×${shape.height}: no card's shadow is cut into a box`, async () => {
    const f = await open(shape, { home: true });
    try {
      // A message is only shown once the page is there.
      await f.page.getByRole('button', { name: 'Widget 1', exact: true }).waitFor();
      await f.page.evaluate(() => { (window as any).__show({ ring: true, alerts: 2, hint: true }); (window as any).__toast({ message: 'The document could not be made.', tone: 'error' }); });
      for (const text of ['started a huddle', 'The document could not be made.']) await f.page.getByText(text).waitFor();
      await alertsShown(f.page, 2);
      await frames(f.page);
      const cards = await f.page.evaluate(() => {
        const column = document.getElementById('deft-bottom-notices')!.getBoundingClientRect();
        return [...document.querySelectorAll('#deft-bottom-notices [data-notice-first], #deft-bottom-notices [data-toast], #deft-bottom-notices [data-notification-toast], #deft-bottom-notices [role="status"]')]
          .filter((card) => card.getBoundingClientRect().height > 0).map((card) => {
            const r = card.getBoundingClientRect();
            // The widest of them: a class lists empty ones first.
            const [, , y, blur] = [...getComputedStyle(card).boxShadow.matchAll(/(-?\d+)px (-?\d+)px (\d+)px/g)].map((part) => part.map(Number)).sort((a, b) => b[3]! - a[3]!)[0]!;
            return {
              name: card.textContent!.slice(0, 30), shadow: getComputedStyle(card).boxShadow,
              // What is missing on each side; past the screen's edge there is nothing to see.
              missing: [blur! - y! - (r.top - column.top), blur! + y! - (column.bottom - r.bottom), Math.min(blur!, r.left) - (r.left - column.left), Math.min(blur!, innerWidth - r.right) - (column.right - r.right)].filter((less) => less > 0.5),
            };
          });
      });
      // On the phone the two alerts are one card, and the iPhone hint is there; elsewhere the two alerts.
      assert.equal(cards.length, 4, JSON.stringify(cards.map((card: { name: string }) => card.name)));
      for (const card of cards) {
        assert.match(card.shadow, /0px 10px 30px/, `${card.name}: the shared shadow`);
        assert.deepEqual(card.missing, [], `${card.name}: room for it`);
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

for (const touch of [false, true]) {
  test(`1024×768${touch ? ' by touch' : ''}: the open call stands on the strip, and the strip says the time and how many`, async () => {
    const f = await open({ width: 1024, height: 768 }, { touch });
    try {
      await f.page.evaluate(() => (window as any).__show({ call: true, people: 5, expanded: true }));
      await f.page.locator('[data-huddle-view="panel-laptop"]').waitFor();
      await frames(f.page);
      const seen = await f.page.evaluate(() => {
        const strip = document.querySelector('[data-huddle-view="compact-laptop"]')!;
        const status = strip.querySelector('[role="status"]')!;
        return {
          gap: strip.getBoundingClientRect().top - document.querySelector('[data-huddle-view="panel-laptop"]')!.getBoundingClientRect().bottom,
          said: status.textContent, cut: status.scrollWidth > status.clientWidth,
        };
      });
      assert.ok(Math.abs(seen.gap - 8) <= 1, `8px between them: ${seen.gap}`);
      assert.match(seen.said!, /62:05 · 5 people/);
      assert.equal(seen.cut, false, 'all of it can be read');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

test('390×480: an invitation that arrives in a full column is seen, unless somebody is on another notice: then once they leave it', async () => {
  const f = await open({ width: 390, height: 480 });
  try {
    await draft(f.page);
    await f.page.evaluate(() => {
      (window as any).__show({ alerts: 2 });
      for (const which of ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']) (window as any).__toast({ message: `The ${which} thing failed`, tone: 'error' });
    });
    await f.page.getByText('The sixth thing failed').waitFor();
    await frames(f.page);
    const ring = () => f.page.evaluate(() => {
      const column = document.getElementById('deft-bottom-notices')!;
      const view = column.getBoundingClientRect();
      const card = column.querySelector('[aria-label="Huddle invitations"]')!.getBoundingClientRect();
      return { full: column.scrollHeight > column.clientHeight, seen: card.top >= view.top - 1 && card.bottom <= view.bottom + 1 };
    });
    await f.page.evaluate(() => (window as any).__show({ ring: true }));
    await frames(f.page);
    assert.deepEqual(await ring(), { full: true, seen: true });

    await f.page.evaluate(() => (window as any).__show({ ring: false }));
    // On a phone the two alerts are one card under the header, outside the column: what somebody is on here is an error in it.
    await alertsShown(f.page, 2);
    assert.equal(cardsUp(await look(f.page)).length, 1, "the phone's card is up");
    const card = f.page.locator('#deft-bottom-notices [data-toast]').filter({ hasText: 'The third thing failed' });
    const close = card.getByRole('button', { name: 'Dismiss message' });
    await close.focus();
    await frames(f.page);
    const place = () => card.evaluate((element: Element) => Math.round(element.getBoundingClientRect().top));
    const before = await place();
    await f.page.evaluate(() => (window as any).__show({ ring: true }));
    await frames(f.page);
    assert.ok(Math.abs(await place() - before) <= 1, 'the one in use stays where it is');
    assert.equal((await ring()).seen, false);
    // Longer than an invitation lasts, and something else arrives meanwhile.
    await f.page.evaluate(() => (window as any).__toast({ message: 'The seventh thing is done' }));
    await f.page.getByText('The seventh thing is done').waitFor({ state: 'attached' });
    await f.page.waitForTimeout(16_000);
    assert.ok(Math.abs(await place() - before) <= 1, 'still where it is');
    assert.equal(await f.page.getByText('The seventh thing is done').count(), 0, 'what arrived last has gone again by itself');
    await close.evaluate((element: HTMLElement) => element.blur());
    await f.page.waitForTimeout(100);
    assert.equal((await ring()).seen, true, 'shown afterwards');
    const join = f.page.getByRole('button', { name: 'Join', exact: true });
    const reachable = () => join.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return element.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)); });
    assert.equal(await reachable(), true, 'Join can be pressed');
    // Two more alerts arrive: the phone's card is up again, and Join stays where it can be pressed, the column under the card.
    await f.page.evaluate(() => (window as any).__show({ alerts: 0 }));
    await frames(f.page);
    await f.page.evaluate(() => (window as any).__show({ alerts: 2 }));
    await alertsShown(f.page, 2);
    await frames(f.page);
    const seen = await look(f.page);
    assert.equal(cardsUp(seen).length, 1, "the phone's card is up");
    assert.equal(await reachable(), true, 'Join can be pressed with the card up');
    assert.equal((await ring()).seen, true, 'the invitation is still seen');
    nothingCovered(seen, 'a full column, an invitation and the card');
    await f.page.evaluate(() => (window as any).__toast({ message: 'The eighth thing failed', tone: 'error' }));
    await frames(f.page);
    assert.equal(await reachable(), true, 'nothing that arrives later goes before it');
    await join.waitFor({ state: 'detached', timeout: 17_000 });
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

for (const shape of [{ width: 1024, height: 768 }, { width: 390, height: 844 }]) {
  test(`${shape.width}×${shape.height} by touch: the strip's buttons and every close button are 44px`, async () => {
    const f = await open(shape, { touch: true });
    try {
      await f.page.evaluate(() => {
        (window as any).__show({ call: true, alerts: 1, more: 2, hint: true });
        (window as any).__toast({ message: 'The document could not be made.', tone: 'error' });
      });
      await f.page.getByText('The document could not be made.').waitFor();
      await f.page.getByText(shape.width < 640 ? '3 new messages' : 'Rahul mentioned you').waitFor();
      await frames(f.page);
      const seen = await f.page.evaluate(() => {
        const visible = (element: Element) => element.getBoundingClientRect().width > 0;
        const strip = [...document.querySelectorAll('[data-huddle-view^="compact-"]')].find(visible)!;
        return {
          fits: strip.getBoundingClientRect().left >= 0 && strip.getBoundingClientRect().right <= innerWidth && strip.firstElementChild!.scrollWidth <= strip.firstElementChild!.clientWidth,
          buttons: [...strip.querySelectorAll('button'), ...document.querySelectorAll('#deft-bottom-notices button[aria-label^="Dismiss"], #deft-bottom-notices [aria-label="Notifications"] button, [data-notification-toasts-top] button')].filter(visible).map((button) => {
            const r = button.getBoundingClientRect();
            return { name: button.getAttribute('aria-label') ?? button.textContent!, width: r.width, height: r.height };
          }),
        };
      });
      assert.equal(seen.fits, true, 'the strip fits');
      assert.ok(seen.buttons.length >= 7, JSON.stringify(seen.buttons));
      if (shape.width < 640) {
        // On a phone the alert and the two more are one card: it opens the Inbox, and closes them all.
        const summary = seen.buttons.filter((button: { name: string }) => /^3 new messages/.test(button.name) || button.name === 'Dismiss notification');
        assert.equal(summary.length, 2, JSON.stringify(seen.buttons));
        assert.ok(!seen.buttons.some((button: { name: string }) => button.name === '+2 more'), JSON.stringify(seen.buttons));
      } else assert.ok(seen.buttons.some((button: { name: string }) => button.name === '+2 more'), JSON.stringify(seen.buttons));
      for (const button of seen.buttons) assert.ok(button.width >= 44 && button.height >= 44, JSON.stringify(button));
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

test('with reduced motion the call and an invitation neither slide nor pulse', async () => {
  for (const motion of [true, false]) {
    for (const shape of SHAPES.slice(0, 2)) {
      const f = await open(shape, { home: true, motion });
      try {
        await f.page.evaluate(() => (window as any).__show({ call: true, expanded: true, ring: true }));
        await f.page.getByText('started a huddle in').waitFor();
        const names: string[] = await f.page.evaluate(() => [...new Set([...document.querySelectorAll('[data-huddle-view], [data-huddle-view] *, [aria-label="Huddle invitations"] *')]
          .filter((element) => element.getBoundingClientRect().width > 0).map((element) => getComputedStyle(element).animationName).filter((name) => name !== 'none'))].sort());
        assert.deepEqual(names, motion ? ['huddleSlideUp', 'ping', 'ringSlideIn'] : [], `${shape.width}px, motion ${motion}`);
      } finally { await f.close(); }
    }
  }
});

for (const home of [true, false]) {
  test(`the keyboard of a phone that does not resize the page, ${home ? 'on a page' : 'in a conversation'}: what is up stands where it is seen, and a card out of sight waits with its time`, async () => {
    // In a conversation at its end, so the cards take their room under its header.
    const f = await open({ width: 390, height: 844 }, { home, long: !home });
    try {
      if (!home) await f.page.getByText('The last message').last().waitFor();
      await f.page.evaluate(() => (window as any).__show({ alerts: 2 }));
      await alertsShown(f.page, 2);
      await frames(f.page);
      if (!home) assert.equal((await look(f.page)).tops.length, 1, 'the card under the header');
      // The keyboard takes the bottom of the screen and the page has been scrolled up under it by 120px.
      const keyboard = (up: boolean) => f.page.evaluate((on: boolean) => {
        const view = window.visualViewport as any;
        if (on) {
          Object.defineProperty(view, 'height', { configurable: true, get: () => 500 });
          Object.defineProperty(view, 'offsetTop', { configurable: true, get: () => 120 });
        } else { delete view.height; delete view.offsetTop; }
        view.dispatchEvent(new Event('resize'));
      }, up);
      await keyboard(true);
      await f.page.evaluate(() => (window as any).__toast({ message: 'The document could not be made.', tone: 'error' }));
      await f.page.getByText('The document could not be made.').waitFor();
      await frames(f.page);
      const seen = await look(f.page);
      // What is seen: from 120px to 620px of the page. Everything up stands in it, under a header or in the column.
      const up = [...seen.leaves, ...seen.tops];
      assert.ok(seen.leaves.some((leaf: any) => /could not be made/.test(leaf.name)), `the error is up: ${JSON.stringify(seen.leaves)}`);
      for (const one of up) assert.ok(one.bottom <= 620 && one.top >= 120, `"${one.name}" is where it is seen: ${JSON.stringify(one)}`);
      for (const top of seen.tops) for (const leaf of seen.leaves) assert.equal(cross(top, leaf), false, `"${leaf.name}" over the card`);
      if (home) {
        assert.deepEqual(seen.tops, []);
        assert.ok(seen.leaves.some((leaf: any) => /2 new notifications/.test(leaf.name)), 'the card stands above the keyboard');
      } else {
        // The room under the header is above what is seen: the card waits there, its time not going.
        assert.deepEqual(cardsUp(seen), [], `the card waits out of sight: ${JSON.stringify(cardsUp(seen))}`);
        topCoversNothing(seen, 'with the keyboard up');
        await f.page.waitForTimeout(7_000);
        await keyboard(false);
        await f.page.getByText('2 new notifications').waitFor();
        await frames(f.page);
        assert.equal((await look(f.page)).tops.length, 1, 'shown once the keyboard is down');
        // Its full time: still up, and not going, 5 s later.
        await f.page.waitForTimeout(5_000);
        assert.equal(await f.page.locator('[data-notification-toasts-top] [data-notification-toast]').evaluate((card: HTMLElement) => card.inert), false, 'its time was not spent out of sight');
        nothingCovered(await look(f.page), 'after the keyboard');
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

// A tablet: three alerts arrive in an open conversation that stands at its end. They take their own room under its
// header: the last message, its reaction (where an approval card's buttons would be) and the message box stay pressable.
for (const touch of [true, false]) test(`820×1180${touch ? ' by touch' : ''}, a tablet: three alerts keep off the last message, its buttons and the message box`, async () => {
  const f = await open({ width: 820, height: 1180 }, { long: true, touch });
  try {
    const atEnd = () => f.page.waitForFunction(() => {
      const found = [...document.querySelectorAll('.deft-call-room')].map((room) => room.closest('.overflow-y-auto')!).find((list) => list.textContent!.includes('The last message'));
      return found && found.scrollHeight - found.scrollTop - found.clientHeight <= 2;
    });
    await atEnd();
    await draft(f.page);
    await f.page.evaluate(() => (window as any).__show({ alerts: 3 }));
    await alertsShown(f.page, 3);
    await frames(f.page);
    await atEnd();
    const seen = await look(f.page);
    assert.equal(cardsUp(seen).length, 3, `three cards: ${JSON.stringify(seen.tops)}`);
    const free = (element: Element) => { const r = element.getBoundingClientRect(); return element.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)); };
    assert.equal(await f.page.getByText('The last message').last().evaluate(free), true, 'the last message');
    assert.equal(await f.page.getByRole('button').filter({ hasText: '👍' }).last().evaluate(free), true, 'its reaction');
    nothingCovered(seen, 'a tablet');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// A phone on its side is wider than 640px but under 500px high: one card for the alerts, under the conversation's
// header. The last message and its reaction (where an approval card's buttons would be) must be pressable with it up.
test('844×390 by touch, a phone on its side: two alerts keep off the last message and its buttons', async () => {
  const f = await open({ width: 844, height: 390 }, { long: true, touch: true });
  try {
    await f.page.waitForFunction(() => {
      const found = [...document.querySelectorAll('.deft-call-room')].map((room) => room.closest('.overflow-y-auto')!).find((list) => list.textContent!.includes('The last message'));
      return found && found.scrollHeight - found.scrollTop - found.clientHeight <= 2;
    });
    await f.page.evaluate(() => (window as any).__show({ alerts: 2 }));
    await alertsShown(f.page, 2);
    await frames(f.page);
    const free = (element: Element) => { const r = element.getBoundingClientRect(); return element.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)); };
    assert.equal(await f.page.getByText('The last message').last().evaluate(free), true, 'the last message');
    assert.equal(await f.page.getByRole('button').filter({ hasText: '👍' }).last().evaluate(free), true, 'its reaction');
    const seen = await look(f.page);
    assert.deepEqual(cardsUp(seen).map((top: any) => top.name.slice(0, 19)), ['2 new notifications'], 'one card');
    // The message's words, where they are drawn (not the full-width row that holds them): what a person reads.
    const said = await f.page.getByText('The last message').last().evaluate((element: Element) => { const range = document.createRange(); range.selectNodeContents(element); const r = range.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    for (const over of [...seen.leaves, ...seen.tops]) assert.equal(cross(over, said), false, `"${over.name}" over the last message: ${JSON.stringify({ over, said })}`);
    nothingCovered(seen, 'on its side');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// A burst (a later QA pass): four channel messages within 3 s while a person looks at an approval card at the foot of
// the chat. Three cards and "+1 more" stood over the whole card, so its buttons could not be pressed. Now the notices
// take their room under the header: the card's main button, Dismiss and Details each take a press at their middle
// (elementFromPoint finds the button, and Playwright's own click lands on it), and nothing of the notices (a card,
// "+1 more", or a phone's one card) lies over the approval card or the message box.
for (const shape of [{ width: 390, height: 844 }, { width: 820, height: 1024 }]) {
  for (const press of ['main', 'Dismiss', 'Review'] as const) {
    test(`${shape.width}×${shape.height}: four messages in 3 s leave the approval card's buttons and the message box clear (then ${press === 'main' ? 'its main button' : press} is pressed)`, async () => {
      // With Review the card's main button opens it whole, to be read before anything is sent (I).
      const f = await open(shape, { long: true, card: true, touch: shape.width < 640, review: press === 'Review' });
      try {
        const approval = f.page.locator('section[data-approval-card]').last();
        await approval.waitFor();
        await f.page.waitForFunction(() => {
          const found = [...document.querySelectorAll('.deft-call-room')].map((room) => room.closest('.overflow-y-auto')!).find((list) => list.textContent!.includes('The last message'));
          return found && found.scrollHeight - found.scrollTop - found.clientHeight <= 2;
        });
        await approval.evaluate((element: Element) => element.scrollIntoView({ block: 'end' }));
        await frames(f.page);
        // Four arrivals within 3 s.
        for (const step of [{ alerts: 1 }, { alerts: 2 }, { alerts: 3 }, { burst: true }]) {
          await f.page.evaluate((next: object) => (window as any).__show(next), step);
          await f.page.waitForTimeout(700);
        }
        await f.page.getByText(shape.width < 640 ? '4 new messages' : '+1 more').first().waitFor();
        await frames(f.page);
        const buttons = {
          main: approval.locator('button.deft-btn-primary').first(),
          Dismiss: approval.getByRole('button', { name: 'Dismiss', exact: true }),
          Details: approval.getByRole('button', { name: 'Details', exact: true }),
        };
        if (press === 'Review') assert.equal(await approval.getByRole('button', { name: 'Review', exact: true }).count(), 1, 'the main button is Review, by its accessible name');
        // Each one: a press at its middle reaches it.
        const atMiddle = (element: Element) => {
          const r = element.getBoundingClientRect();
          const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
          return { reached: Boolean(hit && element.contains(hit)), top: r.top, bottom: r.bottom };
        };
        for (const [name, button] of Object.entries(buttons)) {
          const seen = await button.evaluate(atMiddle);
          assert.equal(seen.reached, true, `${name}: a press at its middle reaches it ${JSON.stringify(seen)}`);
        }
        // Nothing of the notices over the approval card, nor over the message box.
        const notices = await f.page.evaluate(() => [...document.querySelectorAll('[data-notification-toasts-top], #deft-bottom-notices [data-notification-toast], #deft-bottom-notices [aria-label="Notifications"] > button')]
          .map((element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, name: element.textContent!.slice(0, 30) }; })
          .filter((r) => r.bottom > r.top));
        const area = await approval.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
        assert.ok(notices.length > 0, 'the notices are up');
        for (const one of notices) assert.equal(cross(one, area), false, `"${one.name}" over the approval card: ${JSON.stringify({ one, area })}`);
        const seen = await look(f.page);
        assert.equal(seen.tops.length, shape.width < 640 ? 1 : 3, `${shape.width < 640 ? 'one card' : 'three cards'} under the header`);
        if (shape.width >= 640) assert.equal(await f.page.locator('[data-notification-toasts-top]').getByRole('button', { name: '+1 more' }).count(), 1, '"+1 more" under the header too');
        nothingCovered(seen, 'the burst');
        // Real presses: Details opens the card's details; then the main button, or Dismiss, sends its answer.
        await f.page.evaluate(() => { (window as any).__clicks = []; });
        for (const [name, button] of Object.entries(buttons)) await button.evaluate((element: Element, n: string) => element.addEventListener('click', () => (window as any).__clicks.push(n)), name);
        await buttons.Details.click();
        await buttons.Details.click();
        await buttons[press === 'Review' ? 'main' : press].click();
        assert.deepEqual(await f.page.evaluate(() => (window as any).__clicks), ['Details', 'Details', press === 'Review' ? 'main' : press], 'each press landed on its button');
        if (press === 'Review') {
          // Review sends nothing: it opens the card whole, while the burst is still up.
          await f.page.waitForFunction(() => ![...document.querySelectorAll('section[data-approval-card] button')].some((button) => button.textContent!.trim() === 'Review'));
          assert.ok(cardsUp(await look(f.page)).length > 0, 'the burst is still up');
          assert.notEqual((await buttons.main.textContent())!.trim(), 'Review', 'the card is open whole: its main button is now the one that sends');
          await f.page.waitForTimeout(300);
          assert.deepEqual(await f.page.evaluate(() => (window as any).__sent), [], 'Review sent nothing');
        } else await f.page.waitForFunction((end: string) => (window as any).__sent.some((sent: string) => sent.endsWith(end)), press === 'Dismiss' ? '/reject' : '/approve');
        assert.deepEqual(f.errors, []);
      } finally { await f.close(); }
    });
  }
}

// ── Round 3 ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The list that holds `words`, at its end. */
const atEndOf = (page: any, words: string) => page.waitForFunction((said: string) => {
  const found = [...document.querySelectorAll('.deft-call-room')].map((room) => room.closest('.overflow-y-auto')!).find((list) => list.textContent!.includes(said));
  return found && found.scrollHeight - found.scrollTop - found.clientHeight <= 2;
}, words);

/** Four arrivals within 3 s; then the burst is up (one card that says so, or three and "+1 more"). */
async function burst(page: any, { wait = true } = {}) {
  for (const step of [{ alerts: 1 }, { alerts: 2 }, { alerts: 3 }, { burst: true }]) {
    await page.evaluate((next: object) => (window as any).__show(next), step);
    await page.waitForTimeout(700);
  }
  if (wait) await page.getByText(/^(4 new messages|\+1 more)$/).first().waitFor();
  await frames(page);
}

/** Whether a press at the middle of each of the approval card's buttons reaches it. */
const cardButtons = (page: any) => page.locator('section[data-approval-card]').last().evaluate((card: Element) => [...card.querySelectorAll('button')]
  .filter((button) => button.getBoundingClientRect().height > 0).map((button) => {
    const r = button.getBoundingClientRect();
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return { name: button.textContent!.trim(), reached: Boolean(hit && button.contains(hit)), top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) };
  }));

/** The scroll position of the list that holds `words`. */
const scrollOf = (page: any, words: string) => page.evaluate((said: string) => [...document.querySelectorAll('.overflow-y-auto')].find((list) => list.querySelector('.deft-call-room') && list.textContent!.includes(said))!.scrollTop, words);

// A: where the corner column covers nothing of the conversation, the cards stand there, as before: on a laptop at
// 1440×900 the corner is far right of the messages and the approval card. No band opens under the header, and the
// list does not scroll.
test('A, 1440×900: a burst stands in the corner when it covers nothing there: no band under the header, and the list does not move', async () => {
  const f = await open({ width: 1440, height: 900 }, { long: true, card: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    await approval.evaluate((element: Element) => element.scrollIntoView({ block: 'end' }));
    await frames(f.page);
    const before = await scrollOf(f.page, 'The last message');
    await burst(f.page);
    const seen = await look(f.page);
    assert.deepEqual(seen.tops, [], 'nothing under the header');
    assert.deepEqual(seen.bands, seen.bands.map(() => 0), `no band under any header: ${JSON.stringify(seen.bands)}`);
    assert.equal(seen.corner.length, 4, `three cards and "+1 more" in the corner: ${JSON.stringify(seen.corner.map((one: any) => one.name))}`);
    assert.equal(await scrollOf(f.page, 'The last message'), before, 'the list has not scrolled');
    for (const button of await cardButtons(f.page)) assert.equal(button.reached, true, `${button.name} takes a press: ${JSON.stringify(button)}`);
    nothingCovered(seen, 'the corner at 1440');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// A: at 900×1024 the corner column (the right 360 px) would stand over the right of the approval card at the foot of
// the conversation (its words, what would be posted): the cards take their room under the header there instead.
test('A, 900×1024: where the corner column would cross the approval card, the burst stands under the header', async () => {
  const f = await open({ width: 900, height: 1024 }, { long: true, card: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    await approval.evaluate((element: Element) => element.scrollIntoView({ block: 'end' }));
    await frames(f.page);
    const area = await approval.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    await burst(f.page);
    const seen = await look(f.page);
    assert.equal(seen.tops.length, 3, `three cards under the header (the card stands ${JSON.stringify(area)}): ${JSON.stringify(seen.corner.map((one: any) => one.name))}`);
    assert.deepEqual(seen.corner, [], 'nothing in the corner');
    for (const button of await cardButtons(f.page)) assert.equal(button.reached, true, `${button.name} takes a press: ${JSON.stringify(button)}`);
    nothingCovered(seen, 'under the header at 900');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// B: a small screen (700×500) with the app's own bar, a three-line draft and long previews. Three cards and "+1 more"
// under the header would take more than the screen has, and push the message box out of the bottom. Only as many as
// leave the conversation room show: here one card that says how many, or none until there is room. The message box,
// Send and the approval card's buttons stay whole, also as the screen turns (500×700, back to 700×500, and again).
test('B, 700×500 with the app bar and a three-line draft: a burst never pushes the message box, Send or the card\'s buttons off the screen, also as it turns', async () => {
  const f = await open({ width: 700, height: 500 }, { long: true, card: true, appBar: true, touch: true });
  try {
    await f.page.locator('[data-app-bar]').waitFor();
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await draft(f.page);
    await f.page.keyboard.press('Shift+Enter');
    await f.page.keyboard.type('and the badges are at the desk');
    await f.page.evaluate(() => (window as any).__show({ wordy: true }));
    await approval.evaluate((element: Element) => element.scrollIntoView({ block: 'end' }));
    await frames(f.page);
    await burst(f.page, { wait: false });
    await f.page.waitForTimeout(300);
    for (const size of [{ width: 700, height: 500 }, { width: 500, height: 700 }, { width: 700, height: 500 }, { width: 500, height: 700 }]) {
      await f.page.setViewportSize(size);
      await f.page.waitForTimeout(300);
      await frames(f.page);
      const at = `${size.width}×${size.height}`;
      const seen = await look(f.page);
      const where = await f.page.evaluate(() => { const box = (e: Element | null) => { if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)]; }; return { bar: box(document.querySelector('[data-app-bar]')), header: box(document.querySelector('[data-room-header]')), card: box([...document.querySelectorAll('section[data-approval-card]')].pop() ?? null), composer: box(document.querySelector('[contenteditable="true"]')), corner: [...document.querySelectorAll('#deft-bottom-notices [aria-label="Notifications"] > *')].map(box), slot: box(document.querySelector('[data-notification-toasts-top]')) }; });
      assert.ok(cardsUp(seen).length <= 1, `${at}: one card at most: ${JSON.stringify(cardsUp(seen).map((one: any) => one.name))} ${JSON.stringify(where)}`);
      nothingCovered(seen, at);
      // The card can be taller than what the list shows of it here: each button, scrolled into view, takes a press.
      const names: string[] = await approval.evaluate((card: Element) => [...card.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().height > 0).map((b) => b.textContent!.trim()));
      assert.ok(names.length >= 3, JSON.stringify(names));
      for (const name of names) {
        await approval.evaluate((card: Element, said: string) => [...card.querySelectorAll('button')].find((b) => b.textContent!.trim() === said)!.scrollIntoView({ block: 'nearest' }), name);
        await frames(f.page);
        const button = (await cardButtons(f.page)).find((one: any) => one.name === name);
        const hit = await f.page.evaluate((b: any) => { const e = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2); return e ? e.outerHTML.slice(0, 120) : null; }, button);
        assert.equal(button.reached, true, `${at}: ${name} takes a press: ${JSON.stringify({ button, hit })}`);
        nothingCovered(await look(f.page), `${at}, ${name} in view`);
      }
    }
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// C: between 640 and 767 px wide the call opens as the phone's sheet too. While it is up nothing shows over it or
// beside it, and no card's time goes; after Minimize the alert shows with its full time.
test('C, 700×800: while the open call sheet is up nothing shows, and after Minimize the alert has its full time', async () => {
  const f = await open({ width: 700, height: 800 });
  try {
    await f.page.evaluate(() => (window as any).__show({ call: true, expanded: true }));
    const sheet = f.page.locator('[data-huddle-view="sheet-phone"]');
    await sheet.waitFor();
    await f.page.evaluate(() => (window as any).__show({ alerts: 1 }));
    await frames(f.page);
    assert.deepEqual(cardsUp(await look(f.page)), [], 'nothing over the sheet');
    await f.page.waitForTimeout(7_000);
    assert.equal(await f.page.getByText('Rahul mentioned you').count(), 0, 'the alert waits');
    await sheet.getByRole('button', { name: 'Minimize huddle', exact: true }).click();
    await f.page.getByText('Rahul mentioned you').first().waitFor();
    await f.page.waitForTimeout(5_000);
    const card = f.page.locator('[data-notification-toast]').first();
    assert.equal(await card.evaluate((element: HTMLElement) => element.inert), false, 'its time was not spent under the sheet');
    nothingCovered(await look(f.page), 'after the sheet');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// E: somebody has scrolled back to an older approval card, its Dismiss the first row they see. A burst takes its room
// under the header: the list must not scroll that row up under its top edge. The same Dismiss takes a press at its
// middle before and after.
test('E, 390×844: an older card\'s Dismiss at the top of what shows still takes a press when a burst takes its room', async () => {
  const f = await open({ width: 390, height: 844 }, { long: true, card: true, cardOn: 20, touch: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    const dismiss = approval.getByRole('button', { name: 'Dismiss', exact: true });
    // Dismiss is the first row in view: the list scrolled so it stands 4 px under the list's top edge.
    await dismiss.evaluate((button: Element) => {
      const list = button.closest('.overflow-y-auto')! as HTMLElement;
      list.scrollTop += button.getBoundingClientRect().top - list.getBoundingClientRect().top - 4;
    });
    await frames(f.page);
    const reached = () => dismiss.evaluate((button: Element) => {
      const r = button.getBoundingClientRect();
      const list = button.closest('.overflow-y-auto')!.getBoundingClientRect();
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      return { reached: Boolean(hit && button.contains(hit)), whole: r.top >= list.top - 0.5 && r.bottom <= list.bottom + 0.5, top: r.top, listTop: list.top };
    });
    const before = await reached();
    assert.deepEqual([before.reached, before.whole], [true, true], `before: ${JSON.stringify(before)}`);
    await burst(f.page);
    assert.equal((await look(f.page)).tops.length, 1, 'the card under the header');
    const after = await reached();
    assert.deepEqual([after.reached, after.whole], [true, true], `after the burst, the same Dismiss: ${JSON.stringify(after)}`);
    nothingCovered(await look(f.page), 'the older card');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// F: a conversation of one message, and a thread of one reply. A burst must not leave it looking empty: wherever the
// cards stand, the message stays in view, whole, nothing of the notices over it, and it and its buttons take a press.
// (The list makes room for cards under the header by scrolling as far as what it holds allows, and keeps its last
// row in view; a short conversation leaves the corner free, so the cards stand there.)
for (const thread of [false, true]) test(`F, 390×844, ${thread ? 'a thread of one reply' : 'a conversation of one message'}: a burst leaves the message in view`, async () => {
  const f = await open({ width: 390, height: 844 }, { few: true, thread, touch: true });
  try {
    const said = thread ? 'The last reply' : 'Destination message from Priya';
    await f.page.getByText(said).last().waitFor();
    await frames(f.page);
    const inView = () => f.page.getByText(said).last().evaluate((element: Element) => {
      const r = element.getBoundingClientRect();
      const list = element.closest('.overflow-y-auto')!.getBoundingClientRect();
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      return { whole: r.top >= list.top - 0.5 && r.bottom <= list.bottom + 0.5, reached: Boolean(hit && element.contains(hit)), top: r.top, listTop: list.top };
    });
    assert.deepEqual(Object.values(await inView()).slice(0, 2), [true, true], 'before');
    await burst(f.page);
    const after = await inView();
    assert.deepEqual([after.whole, after.reached], [true, true], `the message is in view, whole, and takes a press: ${JSON.stringify(after)}`);
    const seen = await look(f.page);
    const words = await f.page.getByText(said).last().evaluate((element: Element) => { const range = document.createRange(); range.selectNodeContents(element); const r = range.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    for (const over of cardsUp(seen)) assert.equal(cross(over, words), false, `"${over.name}" over the message: ${JSON.stringify({ over, words })}`);
    nothingCovered(seen, 'a short conversation');
    if (thread) {
      const reaction = f.page.getByRole('button').filter({ hasText: '👍' }).last();
      assert.equal(await reaction.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return element.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)); }), true, 'its reaction takes a press');
    }
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// F2: a reply can be half a pixel high (one with a file card is). The browser rounds how far a list scrolls, so at the
// end of such a list the place and the content differ by a part of a pixel. Making room for a card must not answer that
// with more room, and the list's end with more scrolling, on and on: the replies left the panel by themselves (171).
for (const shape of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) test(`F2, ${shape.width}×${shape.height}: a thread with a half-pixel reply stays where it is while cards come and go`, async () => {
  const f = await open(shape, { long: true, thread: true });
  try {
    await f.page.addStyleTag({ content: '[data-thread-reply="reply-12"] { padding-bottom: 0.5px; }' });
    await frames(f.page);
    const list = () => f.page.getByText('The last reply').last().evaluate((element: Element) => {
      const box = element.closest('.overflow-y-auto') as HTMLElement;
      const said = element.getBoundingClientRect();
      const shown = box.getBoundingClientRect();
      return { inView: said.top >= shown.top - 0.5 && said.bottom <= shown.bottom + 0.5, high: box.firstElementChild!.getBoundingClientRect().height % 1, room: parseFloat(getComputedStyle(box).paddingBottom) || 0, bottom: said.bottom };
    });
    // Room made for one frame is enough for the list to be scrolled into it, and then it stays: count that as well.
    await f.page.getByText('The last reply').last().evaluate((element: Element) => {
      const box = element.closest('.overflow-y-auto') as HTMLElement;
      (window as any).__most = 0;
      new MutationObserver(() => { (window as any).__most = Math.max((window as any).__most, parseFloat(box.style.paddingBottom) || 0); }).observe(box, { attributes: true, attributeFilter: ['style'] });
    });
    const before = await list();
    assert.ok(before.inView && before.high > 0.1 && before.high < 0.9, `at its end, with a part of a pixel: ${JSON.stringify(before)}`);
    for (let round = 1; round <= 3; round++) {
      await f.page.evaluate(() => (window as any).__show({ alerts: 1 }));
      await f.page.locator('[data-notification-toasts-top] [data-notification-toast]').waitFor();
      for (let i = 0; i < 20; i++) await frames(f.page);
      const during = await list();
      assert.ok(during.inView && during.room <= 1 && Math.abs(during.bottom - before.bottom) <= 1, `card ${round} up: ${JSON.stringify({ before, during })}`);
      await f.page.evaluate(() => (window as any).__show({ alerts: 0 }));
      await f.page.locator('[data-notification-toasts-top] [data-notification-toast]').waitFor({ state: 'detached' });
      for (let i = 0; i < 10; i++) await frames(f.page);
      const after = await list();
      assert.ok(after.inView && after.room <= 1 && Math.abs(after.bottom - before.bottom) <= 1, `card ${round} gone: ${JSON.stringify({ before, after })}`);
    }
    assert.equal(await f.page.evaluate(() => (window as any).__most), 0, 'the list is long enough by itself: no room was made at any time');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// G: a dialog (or the search, or the phone's menu) opened over the header while a card stands under it changes
// nothing: the same card stays (not drawn again, so not announced again, and focus in it would stay), its time goes on.
test('G, 390×844: a dialog over the header leaves the card as it is: the same card, its time going on, nothing announced again', async () => {
  const f = await open({ width: 390, height: 844 }, { long: true });
  try {
    await atEndOf(f.page, 'The last message');
    await f.page.evaluate(() => (window as any).__show({ alerts: 1 }));
    await f.page.locator('[data-notification-toasts-top] [data-notification-toast]').waitFor();
    const started = Date.now();
    await f.page.evaluate(() => {
      (window as any).__card = document.querySelector('[data-notification-toasts-top] [data-notification-toast]');
      (window as any).__added = 0;
      new MutationObserver((records) => {
        for (const record of records) for (const node of record.addedNodes) if (node instanceof Element && node.matches('[data-notification-toast], [data-notification-toast] *')) (window as any).__added += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
    await f.page.waitForTimeout(2_500);
    await f.page.evaluate(() => {
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.className = 'deft-scrim';
      dialog.style.cssText = 'position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.4)';
      dialog.id = 'test-dialog';
      document.body.appendChild(dialog);
    });
    await f.page.waitForTimeout(500);
    const same = () => f.page.evaluate(() => (window as any).__card.isConnected && document.querySelector('[data-notification-toast]') === (window as any).__card);
    assert.equal(await same(), true, 'the same card, where it was');
    // It arrived about 6 s before this: had it started again under the dialog, it would still have 3.5 s to go.
    await f.page.waitForTimeout(Math.max(0, 6_400 - (Date.now() - started)));
    assert.equal(await f.page.evaluate(() => (window as any).__card.inert), true, 'its time went on: it is going');
    await f.page.evaluate(() => document.getElementById('test-dialog')!.remove());
    await f.page.waitForTimeout(300);
    assert.equal(await same(), true, 'and the same card after the dialog');
    assert.equal(await f.page.evaluate(() => (window as any).__added), 0, 'no card was drawn again');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// J: "Jump to latest" sticks to the bottom of the list. Scrolled so a card's buttons are at its height, it stood over
// Dismiss (half of it, on a phone). Now it stands clear of the card's buttons, and is itself reachable.
for (const shape of [{ width: 390, height: 844 }, { width: 820, height: 1024 }]) {
  test(`J, ${shape.width}×${shape.height}: "Jump to latest" stands clear of a card's buttons scrolled under it`, async () => {
    const touch = shape.width < 640;
    // The card a few messages up, so the list goes on below it and the pill stays while its buttons are at its height.
    const f = await open(shape, { long: true, card: true, cardOn: 26, touch, sidebar: shape.width >= 768 });
    try {
      const approval = f.page.locator('section[data-approval-card]').last();
      await approval.waitFor();
      await atEndOf(f.page, 'The last message');
      // Up a little, so the pill shows; then Dismiss at the pill's height.
      await approval.evaluate((card: Element) => { const list = card.closest('.overflow-y-auto')! as HTMLElement; list.scrollTop -= 500; });
      const pill = f.page.getByRole('button', { name: '↓ Jump to latest' });
      try { await pill.waitFor(); } catch {
        throw new Error(`no pill: ${JSON.stringify(await approval.evaluate((card: Element) => { const list = card.closest('.overflow-y-auto')! as HTMLElement; return { cls: list.className, top: list.scrollTop, height: list.scrollHeight, client: list.clientHeight, pills: [...document.querySelectorAll('button')].filter((b) => /Jump/.test(b.textContent!)).map((b) => b.outerHTML.slice(0, 200)) }; }))}`);
      }
      const dismiss = approval.getByRole('button', { name: 'Dismiss', exact: true });
      // The pill's own place, before anything is under it.
      const pillAt = await pill.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; });
      await dismiss.evaluate((button: Element, at: { top: number; bottom: number }) => {
        const list = button.closest('.overflow-y-auto')! as HTMLElement;
        const r = button.getBoundingClientRect();
        list.scrollTop += (r.top + r.bottom) / 2 - (at.top + at.bottom) / 2;
      }, pillAt);
      await frames(f.page);
      await f.page.waitForTimeout(100);
      await frames(f.page);
      const buttons = await cardButtons(f.page);
      const under = buttons.find((button: any) => button.name === 'Dismiss')!;
      assert.ok(Math.min(under.right, pillAt.right) - Math.max(under.left, pillAt.left) > 0.5, `Dismiss is where the pill stands: ${JSON.stringify({ under, pillAt })}`);
      for (const button of buttons) assert.equal(button.reached, true, `${button.name} takes a press: ${JSON.stringify(button)}`);
      const pillNow = await pill.evaluate((element: Element) => {
        const r = element.getBoundingClientRect();
        const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, reached: Boolean(hit && element.contains(hit)) };
      });
      assert.equal(pillNow.reached, true, 'the pill takes a press');
      // Under a finger it shows 32 px and takes 44 by 44, as the other pills do.
      if (touch) assert.equal(Math.round(pillNow.height), 32, `a slim pill under a finger: ${pillNow.height}`);
      if (touch) assert.ok(await takes44(pill), 'the pill takes a tap over 44 by 44');
      for (const button of buttons) assert.equal(cross(pillNow, button), false, `the pill over ${button.name}: ${JSON.stringify({ pillNow, button })}`);
      await pill.click();
      await atEndOf(f.page, 'The last message');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

// J2 (170): under a finger the pill shows 32 px and takes a tap over 44, and the card's buttons do too. The room it
// keeps is between those tap areas, not between the painted boxes: whatever stands just above or just below it, a tap
// in the 6 px band round the pill reaches the pill, and a tap on a button's edge reaches that button.
for (const shape of [{ width: 390, height: 844 }, { width: 820, height: 1024 }]) {
  test(`J2, ${shape.width}×${shape.height}, touch: the pill's tap area and a card button's never share a tap`, async () => {
    const f = await open(shape, { long: true, card: true, cardOn: 26, touch: true, sidebar: shape.width >= 768 });
    try {
      const approval = f.page.locator('section[data-approval-card]').last();
      await approval.waitFor();
      await atEndOf(f.page, 'The last message');
      await approval.evaluate((card: Element) => { const list = card.closest('.overflow-y-auto')! as HTMLElement; list.scrollTop -= 500; });
      const pill = f.page.getByRole('button', { name: '↓ Jump to latest' });
      await pill.waitFor();
      const pillBox = () => pill.evaluate((element: Element) => { const r = element.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; });
      const start = await pillBox();
      assert.equal(Math.round(start.bottom - start.top), 32, 'a slim pill');
      const dismiss = approval.getByRole('button', { name: 'Dismiss', exact: true });
      // Dismiss just above the pill's place, just below it, and across it.
      for (const [where, offset] of [['above', -2], ['below', 2], ['across', null]] as const) {
        // Back to the end, and up again, so each place is reached from the same start.
        await approval.evaluate((card: Element) => { const list = card.closest('.overflow-y-auto')! as HTMLElement; list.scrollTop = list.scrollHeight; });
        await atEndOf(f.page, 'The last message');
        await approval.evaluate((card: Element) => { const list = card.closest('.overflow-y-auto')! as HTMLElement; list.scrollTop -= 500; });
        await pill.waitFor();
        await dismiss.evaluate((button: Element, at: { pill: { top: number; bottom: number }; offset: number | null }) => {
          const list = button.closest('.overflow-y-auto')! as HTMLElement;
          const r = button.getBoundingClientRect();
          const want = at.offset === null ? (at.pill.top + at.pill.bottom) / 2 - r.height / 2 : at.offset < 0 ? at.pill.top + at.offset - r.height : at.pill.bottom + at.offset;
          list.scrollTop += r.top - want;
        }, { pill: start, offset });
        await frames(f.page);
        await f.page.waitForTimeout(150);
        await frames(f.page);
        const faults = await pill.evaluate((element: HTMLElement) => {
          const card = [...document.querySelectorAll('section[data-approval-card]')].at(-1)!;
          const tap = (r: DOMRect) => ({ left: r.left - Math.max(0, 44 - r.width) / 2, right: r.right + Math.max(0, 44 - r.width) / 2, top: r.top - Math.max(0, 44 - r.height) / 2, bottom: r.bottom + Math.max(0, 44 - r.height) / 2 });
          const box = element.getBoundingClientRect();
          const mine = tap(box);
          const found: string[] = [];
          for (const button of card.querySelectorAll('button')) {
            const r = button.getBoundingClientRect();
            if (!r.height) continue;
            const theirs = tap(r);
            if (mine.left < theirs.right - 0.5 && theirs.left < mine.right - 0.5 && mine.top < theirs.bottom - 0.5 && theirs.top < mine.bottom - 0.5) found.push(`the pill and ${button.textContent} share tap area (${Math.round(mine.top)}-${Math.round(mine.bottom)} / ${Math.round(theirs.top)}-${Math.round(theirs.bottom)})`);
            for (const y of [r.top + 1, r.bottom - 1]) {
              const hit = document.elementFromPoint((r.left + r.right) / 2, y);
              if (y > 0 && y < innerHeight && hit && !button.contains(hit) && element.contains(hit)) found.push(`a tap on the edge of ${button.textContent} reaches the pill`);
            }
          }
          const x = (box.left + box.right) / 2;
          for (const y of [box.top - 5, box.top - 1, box.bottom + 1, box.bottom + 5]) {
            const hit = document.elementFromPoint(x, y);
            if (!hit || !element.contains(hit)) found.push(`a tap ${Math.round(y - box.top)} px from the pill's top reaches ${(hit?.textContent || hit?.tagName || 'nothing').slice(0, 24)}`);
          }
          return found;
        });
        assert.deepEqual(faults, [], `Dismiss ${where} the pill's place`);
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

// ── Round 4 ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A message from Defty arriving now; with `card`, the approval card that goes with it (the room's list is read again). */
const arrives = (page: any, id: string, { card = false, words = 'Here it is: the task for the hall' } = {}) => page.evaluate(({ id, card, words }: { id: string; card: boolean; words: string }) => {
  const w = window as any;
  w.__arrived = (w.__arrived ?? 0) + 1;
  const at = new Date(Date.UTC(2026, 9, 22, 12, 30, w.__arrived)).toISOString();
  if (card) w.__pending = [...w.__pending, { id: `act-${id}`, message_id: id, action: 'create_task', params: { title: 'Book the hall', description: 'For the launch.' },
    approval_status: 'pending', approval_tier: 'quick', created_at: at, proposer: 'defty', review_level: 'card', connected_tool: false, content_withheld: false,
    content_redacted: false, target: null }];
  w.__deftDeliver('message:new', { id, space_id: 's1', content: words, user_id: 'u-defty', user_name: 'Defty', user_avatar: null, is_deleted: false,
    edited_at: null, created_at: at, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
  if (card) w.__deftDeliver('attention:new', { source_type: 'agent_action' });
}, { id, card, words });

/**
 * A short conversation grown, a message at a time, until its last message stands just above where the corner's cards
 * would stand (`gap` px or less above them), not under them: the burst then stands in the corner, and what arrives
 * next lands under it.
 */
const fillTo = (page: any, gap: number) => page.evaluate(async (most: number) => {
  const w = window as any;
  const phone = matchMedia('(max-width: 639.98px), (max-height: 499.98px)').matches;
  const zone = () => w.__placement.cornerZone(phone ? w.__placement.CARD_MOST : w.__placement.STACK_NEEDS - 16);
  const last = () => [...document.querySelectorAll('[data-message-id]')].pop()!.getBoundingClientRect().bottom;
  let added = 0;
  while (added < 40 && zone().top - last() > most) {
    added += 1;
    w.__deftDeliver('message:new', { id: `fill-${added}`, space_id: 's1', content: `Filler line ${added} of the plan`, user_id: added % 2 ? 'u-rahul' : 'u-mei',
      user_name: added % 2 ? 'Rahul Mehta' : 'Mei Tan', user_avatar: null, is_deleted: false, edited_at: null,
      created_at: new Date(Date.UTC(2026, 9, 22, 12, 0, added)).toISOString(), reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }
  return { added, gap: zone().top - last() };
}, gap);

/**
 * Records, page-side, when each notification card first shows and when it starts to go (its time up), by its title;
 * when cards first stand under a header; and when an approval card first shows.
 */
const clock = (page: any) => page.evaluate(() => {
  const w = window as any;
  w.__shown = {}; w.__going = {}; w.__underAt = null; w.__cardAt = null;
  const title = (card: Element) => card.querySelector('[data-toast-title]')?.textContent ?? '';
  const scan = () => {
    const now = performance.now();
    for (const card of document.querySelectorAll('[data-notification-toast]')) {
      const name = title(card);
      if (!(name in w.__shown)) w.__shown[name] = now;
      if ((card as HTMLElement).inert && !(name in w.__going)) w.__going[name] = now;
    }
    if (w.__underAt === null && document.querySelector('[data-notification-toasts-top] [data-notification-toast]')) w.__underAt = now;
    if (w.__cardAt === null && document.querySelector('section[data-approval-card]')) w.__cardAt = now;
  };
  // A card's title can change in place (the phone's "N new messages"): text changes count too.
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['inert'] });
  scan();
});

/** The list of the open conversation. */
const theList = 'document.querySelector(".deft-call-room").closest(".overflow-y-auto")';

// A: a short conversation; a burst stands in the corner (it covers nothing there). Then Defty's reply arrives with an
// approval card (on a phone, the next message), under the corner. Within one look (200 ms) the cards move under the
// header, once: the card's buttons take a press at their middle, the cards keep their time (no new 6 s), and they
// stay there when the list scrolls.
for (const shape of [{ width: 820, height: 1024 }, { width: 390, height: 844 }]) {
  const phone = shape.width < 640;
  test(`A4, ${shape.width}×${shape.height}: ${phone ? 'a new message' : 'an approval card'} arriving under the corner's cards moves them under the header, once, with their time`, async () => {
    const f = await open(shape, { few: true, touch: phone, sidebar: !phone });
    const t0 = Date.now();
    const lap = (what: string) => console.log(`A4 ${shape.width}: ${what} at ${Date.now() - t0} ms`);
    try {
      await f.page.getByText('Destination message from Priya').last().waitFor();
      const filled = await fillTo(f.page, phone ? 40 : 60);
      lap(`filled ${JSON.stringify(filled)}`);
      await frames(f.page);
      await clock(f.page);
      await burst(f.page);
      let seen = await look(f.page);
      assert.deepEqual(seen.tops, [], `the burst stands in the corner first (filled ${JSON.stringify(filled)})`);
      assert.ok(cardsUp(seen).length > 0, 'cards are up');
      lap('burst up');
      const title = phone ? '4 new messages' : 'Rahul mentioned you in #launch (4)';
      const words = phone ? 'And one more thing about the crates before Friday' : 'Here it is: the task for the hall';
      await arrives(f.page, 'late-1', { card: !phone, words });
      if (!phone) await f.page.locator('section[data-approval-card]').waitFor();
      else await f.page.getByText(words).waitFor();
      await f.page.waitForFunction(() => (window as any).__underAt !== null, undefined, { timeout: 2_000 });
      const timing = await f.page.evaluate(() => { const w = window as any; return { under: w.__underAt, card: w.__cardAt }; });
      lap('moved');
      await frames(f.page);
      seen = await look(f.page);
      assert.deepEqual(seen.corner, [], 'nothing left in the corner');
      assert.equal(seen.tops.length, phone ? 1 : 3, 'the cards under the header');
      if (!phone) {
        // Within one look of the card showing (200 ms, and a frame or two).
        assert.ok(timing.under - timing.card <= 300, `moved ${Math.round(timing.under - timing.card)} ms after the card showed`);
        for (const button of await cardButtons(f.page)) assert.equal(button.reached, true, `${button.name} takes a press: ${JSON.stringify(button)}`);
      } else {
        const reached = await f.page.getByText(words).last().evaluate((element: Element) => {
          const r = element.getBoundingClientRect();
          return Boolean(element.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)));
        });
        assert.equal(reached, true, 'the new message takes a press at its middle');
      }
      nothingCovered(seen, 'after the move');
      // Scrolled away within the burst: they stay under the header.
      await f.page.evaluate(`${theList}.scrollTop = 0`);
      await f.page.waitForTimeout(400);
      seen = await look(f.page);
      assert.deepEqual([seen.tops.length, seen.corner.length], [phone ? 1 : 3, 0], 'still under the header after a scroll');
      // Its time: it goes 6 s after it first showed, not 6 s after the move.
      await f.page.waitForFunction((name: string) => name in (window as any).__going, title, { timeout: 9_000 });
      const lived = await f.page.evaluate((name: string) => { const w = window as any; return { shown: w.__shown[name], going: w.__going[name], moved: w.__underAt }; }, title);
      assert.ok(Math.abs(lived.going - lived.shown - 6_000) <= 100, `"${title}" went ${Math.round(lived.going - lived.shown)} ms after it showed (moved at ${Math.round(lived.moved - lived.shown)} ms)`);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

// A: what arrives above the corner's cards (a short conversation's next message, high on the screen) moves nothing.
test('A4, 820×1024: a message that arrives clear of the corner\'s cards leaves them in the corner', async () => {
  const f = await open({ width: 820, height: 1024 }, { few: true, sidebar: true });
  try {
    await f.page.getByText('Destination message from Priya').last().waitFor();
    await clock(f.page);
    await burst(f.page);
    assert.deepEqual((await look(f.page)).tops, [], 'in the corner');
    await arrives(f.page, 'late-2', { words: 'Thanks, all good' });
    await f.page.getByText('Thanks, all good').waitFor();
    await f.page.waitForTimeout(600);
    const seen = await look(f.page);
    assert.deepEqual(seen.tops, [], 'still in the corner');
    assert.equal(seen.corner.length, 4, 'three cards and "+1 more"');
    assert.equal(await f.page.evaluate(() => (window as any).__underAt), null, 'never under the header');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// The overlap check of the old corner stack, walking everything (59d08fe86), to compare answers with.
const fullWalk = (page: any) => page.evaluate(() => {
  const P = (window as any).__placement;
  const zone = P.cornerZone(P.STACK_NEEDS - 16);
  const crosses = (a: any, b: any) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
  const floating = '#deft-bottom-notices, [data-notification-toasts-top], [data-huddle-view]';
  return P.roomSlots().map((slot: HTMLElement) => {
    const column = slot.parentElement!;
    if (!crosses(column.getBoundingClientRect(), zone)) return false;
    const list = [...column.querySelectorAll('.overflow-y-auto')].find((one) => one.querySelector('.deft-call-room')) ?? null;
    const shown = list?.getBoundingClientRect();
    const seen = (element: Element, box: any) => {
      if (!list || !shown || !list.contains(element)) return box;
      const top = Math.max(box.top, shown.top);
      const bottom = Math.min(box.bottom, shown.bottom);
      return bottom > top ? { left: box.left, right: box.right, top, bottom } : null;
    };
    const drawn = (element: Element) => element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    for (const element of column.querySelectorAll('section[data-approval-card], button, a[href], input, textarea, select, [role="button"], [contenteditable="true"], img, video')) {
      if (element.closest(floating)) continue;
      const box = seen(element, element.getBoundingClientRect());
      if (box && crosses(box, zone) && drawn(element)) return true;
    }
    const words = document.createTreeWalker(column, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
    const range = document.createRange();
    for (let node = words.nextNode(); node; node = words.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest(floating) || !crosses(parent.getBoundingClientRect(), zone) || !drawn(parent)) continue;
      range.selectNodeContents(node);
      for (const line of range.getClientRects()) { const box = seen(parent, line); if (box && crosses(box, zone)) return true; }
    }
    return false;
  });
});

/** One overlap check as usePlacement runs it, counting every box it reads (getBoundingClientRect and getClientRects). */
const countedCheck = (page: any) => page.evaluate(() => {
  const P = (window as any).__placement;
  const zone = P.cornerZone(P.STACK_NEEDS - 16);
  const slots = P.roomSlots();
  let reads = 0;
  const spy = (proto: any, name: string) => { const own = proto[name]; proto[name] = function counted(this: unknown, ...args: unknown[]) { reads += 1; return own.apply(this, args); }; return () => { proto[name] = own; }; };
  const undo = [spy(Element.prototype, 'getBoundingClientRect'), spy(Element.prototype, 'getClientRects'), spy(Range.prototype, 'getBoundingClientRect'), spy(Range.prototype, 'getClientRects')];
  try { return { answers: slots.map((slot: HTMLElement) => P.crossesContent(slot, zone)), reads }; } finally { for (const restore of undo) restore(); }
});

/** The most boxes one overlap check may read, whatever the conversation's length. */
const READS_MOST = 150;

// B: in a conversation of 500 messages, one overlap check reads at most READS_MOST boxes, at its end (where the
// corner covers the messages) and in its middle on a laptop (where it covers nothing, the costliest answer), and
// gives the answer the full walk gives.
for (const [shape, where] of [[{ width: 820, height: 1024 }, 'end'], [{ width: 1440, height: 900 }, 'middle']] as const) {
  test(`B4, ${shape.width}×${shape.height}, 500 messages, at the ${where}: one overlap check reads at most ${READS_MOST} boxes and answers as the full walk does`, async () => {
    const f = await open(shape, { long: true, count: 500, card: true, cardOn: where === 'end' ? 0 : 250 });
    try {
      await atEndOf(f.page, 'The last message');
      if (where === 'middle') await f.page.evaluate(`${theList}.scrollTop = ${theList}.scrollHeight / 2`);
      await frames(f.page);
      const counted = await countedCheck(f.page);
      const full = await fullWalk(f.page);
      console.log(`B4 ${shape.width}×${shape.height} at the ${where}: ${counted.reads} boxes read, answers ${JSON.stringify(counted.answers)}`);
      assert.deepEqual(counted.answers, full, 'the same answer as the full walk');
      assert.deepEqual(counted.answers, [where === 'end'], where === 'end' ? 'the corner covers the messages' : 'the corner covers nothing');
      assert.ok(counted.reads <= READS_MOST, `${counted.reads} boxes read`);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

// B: the answers of round 3's A cases, as the full walk gives them: the laptop's corner covers nothing, and at 900 px
// the corner crosses the approval card.
for (const shape of [{ width: 1440, height: 900 }, { width: 900, height: 1024 }]) {
  test(`B4, ${shape.width}×${shape.height}: the overlap check answers as the full walk does`, async () => {
    const f = await open(shape, { long: true, card: true });
    try {
      const approval = f.page.locator('section[data-approval-card]').last();
      await approval.waitFor();
      await atEndOf(f.page, 'The last message');
      await approval.evaluate((element: Element) => element.scrollIntoView({ block: 'end' }));
      await frames(f.page);
      const counted = await countedCheck(f.page);
      assert.deepEqual(counted.answers, await fullWalk(f.page));
      assert.deepEqual(counted.answers, [shape.width === 900]);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

/** Where the pill is, whether it is drawn, and whether a press at its middle reaches it; null when it is not there. */
const pillState = (page: any) => page.evaluate(() => {
  const pill = [...document.querySelectorAll('button')].find((one) => one.textContent!.includes('Jump to latest'));
  if (!pill) return null;
  const r = pill.getBoundingClientRect();
  const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
  return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, shown: getComputedStyle(pill).visibility !== 'hidden', reached: Boolean(hit && pill.contains(hit)) };
});
/** Every list's scroll position, to show nothing scrolled. */
const scrolls = (page: any) => page.evaluate(() => [...document.querySelectorAll('.overflow-y-auto')].map((list) => list.scrollTop));

// C: Details opens on the card without a scroll; what it shows stands above the card's buttons, which move down to
// where the pill stands. The pill stands clear of them again, and a press at the middle of Dismiss and of Details
// reaches each.
test('C4, 820×1024: Details opening under the pill, with no scroll, moves the pill clear of the card\'s buttons', async () => {
  const f = await open({ width: 820, height: 1024 }, { long: true, card: true, cardOn: 26, sidebar: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    await f.page.evaluate(`${theList}.scrollTop -= 500`);
    await f.page.getByRole('button', { name: '↓ Jump to latest' }).waitFor();
    // How far Details moves the buttons down: opened and closed again, the card in the middle of the list.
    const details = approval.getByRole('button', { name: 'Details', exact: true });
    // Measured from the card's top: the list may hold its end in place as the card grows.
    const dismissTop = () => approval.evaluate((card: Element) => [...card.querySelectorAll('button')].find((b) => b.textContent!.trim() === 'Dismiss')!.getBoundingClientRect().top - card.getBoundingClientRect().top);
    await frames(f.page);
    const closed = await dismissTop();
    await details.evaluate((button: HTMLElement) => button.click());
    await frames(f.page);
    const shift = (await dismissTop()) - closed;
    await details.evaluate((button: HTMLElement) => button.click());
    await frames(f.page);
    assert.ok(shift > 40, `Details moves the buttons down by more than they are tall: ${shift}`);
    // The card's buttons above the pill, clear of it, where Details will bring them onto it.
    const at = (await pillState(f.page))!;
    await approval.getByRole('button', { name: 'Dismiss', exact: true }).evaluate((button: Element, to: number) => {
      (button.closest('.overflow-y-auto') as HTMLElement).scrollTop += button.getBoundingClientRect().top - to;
    }, at.top + 4 - shift);
    await frames(f.page);
    for (const button of await cardButtons(f.page)) assert.equal(button.reached, true, `before: ${button.name} takes a press`);
    const before = await scrolls(f.page);
    await approval.getByRole('button', { name: 'Details', exact: true }).evaluate((button: HTMLElement) => button.click());
    await frames(f.page);
    await frames(f.page);
    assert.deepEqual(await scrolls(f.page), before, 'nothing scrolled');
    const buttons = await cardButtons(f.page);
    const dismiss = buttons.find((one: any) => one.name === 'Dismiss')!;
    // What makes this test count: unmoved, the pill would now stand on the card's buttons.
    assert.ok(cross(at, dismiss), `the buttons moved down to where the pill stood: ${JSON.stringify({ dismiss, at })}`);
    for (const name of ['Dismiss', 'Details']) {
      const button = buttons.find((one: any) => one.name === name)!;
      assert.equal(button.reached, true, `after: ${name} takes a press: ${JSON.stringify({ button, pill: await pillState(f.page) })}`);
    }
    const now = await pillState(f.page);
    if (now?.shown) for (const button of buttons) assert.equal(cross(now, button), false, `the pill over ${button.name}`);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// L: reading older messages, Dismiss stands about a call strip's height above the pill. A call's strip arrives (as when
// a call is minimized to it) with no scroll: the pill rises by the strip's room (--call-room). It stands clear of the card's buttons, which
// take a press at their middle before and after.
test('L4, 820×1024: a call strip arriving, with no scroll, does not bring the pill over the card\'s buttons', async () => {
  const f = await open({ width: 820, height: 1024 }, { long: true, card: true, cardOn: 26, sidebar: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    await f.page.evaluate(`${theList}.scrollTop -= 500`);
    await f.page.getByRole('button', { name: '↓ Jump to latest' }).waitFor();
    const room = () => f.page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--call-room')) || 0);
    const roomBefore = await room();
    const at = (await pillState(f.page))!;
    await approval.getByRole('button', { name: 'Dismiss', exact: true }).evaluate((button: Element, pillTop: number) => {
      (button.closest('.overflow-y-auto') as HTMLElement).scrollTop += button.getBoundingClientRect().bottom - (pillTop - 40);
    }, at.top);
    await frames(f.page);
    for (const button of await cardButtons(f.page)) assert.equal(button.reached, true, `before: ${button.name} takes a press`);
    const before = await scrolls(f.page);
    await f.page.evaluate(() => (window as any).__show({ call: true }));
    await f.page.waitForFunction((was: number) => (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--call-room')) || 0) > was + 20, roomBefore);
    await frames(f.page);
    await frames(f.page);
    assert.deepEqual(await scrolls(f.page), before, 'nothing scrolled');
    const buttons = await cardButtons(f.page);
    const dismiss = buttons.find((one: any) => one.name === 'Dismiss')!;
    const rise = (await room()) - roomBefore;
    // What makes this test count: unmoved, the pill would now stand on Dismiss.
    assert.ok(cross({ ...at, top: at.top - rise, bottom: at.bottom - rise }, dismiss), `unmoved, the pill would stand on Dismiss: ${JSON.stringify({ at, rise, dismiss })}`);
    for (const name of ['Dismiss', 'Details']) {
      const button = buttons.find((one: any) => one.name === name)!;
      assert.equal(button.reached, true, `after: ${name} takes a press: ${JSON.stringify({ button, pill: await pillState(f.page) })}`);
    }
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// D: at 700×500 with the app bar, by touch (44 px buttons and pill), a 198 px card in a list that shows less than
// that. Below 768 px the pill stands at the list's right and the card's buttons at its left, so a 240 px column at the
// left narrows the conversation until Details stands under the pill; a call's strip at the list's end raises the pill. Wherever the card is scrolled, the pill stands
// whole in the list (8 px under its top at the highest), never on a card button (it hides instead where even its
// highest would be on one), and is back once a scroll clears the way.
test('D4, 700×500: the pill never leaves the list, never stands on a card button, and is back after a scroll', async () => {
  const f = await open({ width: 700, height: 500 }, { long: true, card: true, cardOn: 26, appBar: true, touch: true, sidebar: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    // A tall draft and a call's strip: the list shows less than the card, and the pill stands higher in it.
    await tallDraft(f.page, 7);
    await f.page.evaluate(() => (window as any).__show({ call: true }));
    await f.page.waitForFunction(() => (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--call-room')) || 0) > 20);
    await f.page.evaluate(`${theList}.scrollTop -= 400`);
    await f.page.getByRole('button', { name: '↓ Jump to latest' }).waitFor();
    const list = await f.page.evaluate(`(() => { const r = ${theList}.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()`) as { top: number; bottom: number };
    let hidden = 0;
    let shown = 0;
    // The card from just below the list's bottom up past its top, 12 px at a time.
    await approval.evaluate((card: Element) => { const l = card.closest('.overflow-y-auto') as HTMLElement; l.scrollTop += card.getBoundingClientRect().top - l.getBoundingClientRect().bottom; });
    let under = 0;
    let hiddenAt = 0;
    for (let step = 0; step < 40; step += 1) {
      await f.page.evaluate(`${theList}.scrollTop += 12`);
      await frames(f.page);
      const pill = await pillState(f.page);
      if (!pill) continue;
      // What makes this test count: Details stands across the pill's column.
      if ((await cardButtons(f.page)).some((button: any) => Math.min(button.right, pill.right) - Math.max(button.left, pill.left) > 0.5)) under += 1;
      if (!pill.shown) { hidden += 1; hiddenAt = await f.page.evaluate(`${theList}.scrollTop`) as number; continue; }
      shown += 1;
      assert.ok(pill.top >= list.top + 7.5 && pill.bottom <= list.bottom + 0.5, `step ${step}: the pill stands in the list: ${JSON.stringify({ pill, list })}`);
      assert.equal(pill.reached, true, `step ${step}: the pill takes a press`);
      for (const button of await cardButtons(f.page)) assert.equal(cross(pill, button), false, `step ${step}: the pill over ${button.name}: ${JSON.stringify({ pill, button })}`);
    }
    assert.ok(under > 0, 'a card button stands across the pill\'s column');
    assert.ok(hidden > 0 && shown > 0, `it hides where it cannot clear the card, and shows elsewhere (hidden ${hidden}, shown ${shown})`);
    // Back where it hid, then a scroll that takes the card down out of the way: the pill is back.
    await f.page.evaluate(`${theList}.scrollTop = ${hiddenAt}`);
    await frames(f.page);
    assert.equal((await pillState(f.page))?.shown, false, 'hidden where it cannot clear the card');
    await f.page.evaluate(`${theList}.scrollTop -= 160`);
    await frames(f.page);
    const back = await pillState(f.page);
    assert.ok(back && back.shown && back.reached, `the pill is back: ${JSON.stringify(back)}`);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

/** A tablet's keyboard: the page keeps its size; what can be seen is `height` px from `top`. Null: the keyboard closes. */
const keyboardTo = (page: any, view: { top: number; height: number } | null) => page.evaluate((to: { top: number; height: number } | null) => {
  const v = window.visualViewport as any;
  if (to) {
    Object.defineProperty(v, 'height', { configurable: true, get: () => to.height });
    Object.defineProperty(v, 'offsetTop', { configurable: true, get: () => to.top });
  } else { delete v.height; delete v.offsetTop; }
  v.dispatchEvent(new Event('resize'));
}, view);

// E: a touch tablet's keyboard shrinks what can be seen, not the page. Three cards stand under the header, then the
// keyboard opens: what can be seen has no room for three, so one card stands for them (or none, until there is).
test('E4, 820×1180 by touch: a keyboard that leaves 500 px in sight drops the stack under the header to one card', async () => {
  const f = await open({ width: 820, height: 1180 }, { long: true, touch: true, card: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    await approval.evaluate((element: Element) => element.scrollIntoView({ block: 'end' }));
    await burst(f.page);
    assert.equal((await look(f.page)).tops.length, 3, 'three cards under the header (the corner would cross the approval card)');
    await keyboardTo(f.page, { top: 0, height: 500 });
    await f.page.waitForTimeout(300);
    await frames(f.page);
    const seen = await look(f.page);
    assert.ok(seen.tops.length <= 1, `one card at most: ${JSON.stringify(seen.tops.map((one: any) => one.name))}`);
    for (const one of seen.tops) assert.ok(one.bottom <= 500, `"${one.name}" in sight: ${JSON.stringify(one)}`);
    await keyboardTo(f.page, null);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// J: a wide burst arrives while a keyboard leaves only 250 px in sight, for 7 s. No card stands with any part of it
// out of sight (no time runs where it cannot be seen); once the keyboard closes, the cards show with their full time.
test('J4, 700×800: a burst with 250 px in sight for 7 s: no card stands partly out of sight, and after the keyboard all have their full time', async () => {
  const f = await open({ width: 700, height: 800 }, { long: true });
  try {
    await atEndOf(f.page, 'The last message');
    await keyboardTo(f.page, { top: 0, height: 250 });
    await burst(f.page, { wait: false });
    for (let sample = 0; sample < 14; sample += 1) {
      for (const one of cardsUp(await look(f.page))) assert.ok(one.top >= -0.5 && one.bottom <= 250.5, `sample ${sample}: "${one.name}" partly out of sight: ${JSON.stringify(one)}`);
      await f.page.waitForTimeout(500);
    }
    await keyboardTo(f.page, null);
    await f.page.getByText('+1 more').first().waitFor();
    await frames(f.page);
    assert.equal(cardsUp(await look(f.page)).length, 3, 'the three cards show');
    await f.page.waitForTimeout(5_000);
    assert.deepEqual(await f.page.evaluate(() => [...document.querySelectorAll('[data-notification-toast]')].map((card) => (card as HTMLElement).inert)), [false, false, false], 'all with their full time');
    nothingCovered(await look(f.page), 'after the keyboard');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// F: the conversation reaches below the bottom of the screen (the page under the app bar is 1000 px tall in a 540 px
// window; the page at its top, the approval card brought into sight at the screen's bottom, so the corner would cross
// it). Its whole height would leave room for three cards; what can be seen of it leaves room for one.
test('F4, 700×540 with the app bar, a conversation taller than the screen: the stack drops to one card', async () => {
  const f = await open({ width: 700, height: 540 }, { long: true, appBar: true, tall: true, card: true });
  try {
    await f.page.locator('[data-app-bar]').waitFor();
    await atEndOf(f.page, 'The last message');
    // The page at its top (bringing the last message into view scrolled it too), and the approval card in sight at the
    // bottom of the screen, where the corner's cards would stand over it.
    const column = await f.page.locator('section[data-approval-card]').last().evaluate((card: Element) => {
      const slot = document.querySelector('[data-notice-slot]')!.parentElement!;
      for (let up: Element | null = slot.parentElement; up; up = up.parentElement) up.scrollTop = 0;
      const list = card.closest('.overflow-y-auto') as HTMLElement;
      list.scrollTop += card.getBoundingClientRect().bottom - (innerHeight - 10);
      const r = slot.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, card: card.getBoundingClientRect().bottom };
    });
    assert.ok(column.bottom > 540 && column.top >= 0 && column.top < 100, `the conversation starts under the app bar and reaches below the screen: ${JSON.stringify(column)}`);
    await frames(f.page);
    await burst(f.page, { wait: false });
    await f.page.waitForTimeout(300);
    await frames(f.page);
    const seen = await look(f.page);
    console.log(`F4: ${seen.tops.length} under the header, ${seen.corner.length} in the corner: ${JSON.stringify([...seen.tops, ...seen.corner].map((one: any) => [one.name.slice(0, 20), Math.round(one.top), Math.round(one.bottom)]))}`);
    // What makes this test count: the cards stand under the header (the corner would cross the card), as one.
    assert.equal(seen.tops.length, 1, `one card under the header: ${JSON.stringify(cardsUp(seen).map((one: any) => one.name))}`);
    assert.ok(cardsUp(seen).length <= 1, `one card at most: ${JSON.stringify(cardsUp(seen).map((one: any) => one.name))}`);
    for (const one of cardsUp(seen)) assert.ok(one.bottom <= 540, `"${one.name}" on the screen`);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

/** A draft of `lines` lines in the message box. */
async function tallDraft(page: any, lines: number) {
  await page.locator('.deft-editor').last().click();
  for (let line = 1; line <= lines; line += 1) {
    await page.keyboard.type(`Line ${line} of the note for the crew`);
    if (line < lines) await page.keyboard.press('Shift+Enter');
  }
  await frames(page);
}

// I: at 700×500 with the app bar and short previews, the room under the header counts the message box (inside a
// wrapper with no box of its own) and the call's room: the message box and Send stay whole on the screen with a tall
// draft (a) before the burst, (b) growing during it, (c) with a call strip arriving during it, and (d) as it turns.
for (const kind of ['a tall draft first', 'the draft grows during the burst', 'a call strip arrives during the burst', 'turning, with a tall draft'] as const) {
  test(`I4, 700×500 with the app bar, short previews: ${kind}: the message box and Send stay whole`, async () => {
    const f = await open({ width: 700, height: 500 }, { long: true, appBar: true });
    try {
      await f.page.locator('[data-app-bar]').waitFor();
      await atEndOf(f.page, 'The last message');
      await tallDraft(f.page, kind === 'the draft grows during the burst' ? 1 : 8);
      await burst(f.page, { wait: false });
      await f.page.waitForTimeout(300);
      await frames(f.page);
      nothingCovered(await look(f.page), `${kind}, the burst`);
      if (kind === 'the draft grows during the burst') {
        for (let line = 2; line <= 8; line += 1) {
          await f.page.keyboard.press('Shift+Enter');
          await f.page.keyboard.type(`Line ${line} of the note for the crew`);
          await frames(f.page);
          await frames(f.page);
          nothingCovered(await look(f.page), `line ${line}`);
        }
      }
      if (kind === 'a call strip arrives during the burst') {
        await f.page.evaluate(() => (window as any).__show({ call: true }));
        await f.page.waitForTimeout(300);
        await frames(f.page);
        nothingCovered(await look(f.page), 'with the call strip');
      }
      if (kind === 'turning, with a tall draft') {
        for (const size of [{ width: 500, height: 700 }, { width: 700, height: 500 }, { width: 500, height: 700 }]) {
          await f.page.setViewportSize(size);
          await f.page.waitForTimeout(300);
          await frames(f.page);
          nothingCovered(await look(f.page), `${size.width}×${size.height}`);
        }
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}

/** A dialog over the whole page (its scrim over the conversation's header too). */
const dialogOpen = (page: any) => page.evaluate(() => {
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.className = 'deft-scrim';
  dialog.style.cssText = 'position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.4)';
  dialog.id = 'test-dialog';
  document.body.appendChild(dialog);
});
const dialogClose = (page: any) => page.evaluate(() => document.getElementById('test-dialog')!.remove());

// K (a): a dialog over the header of a busy chat when a burst arrives: no conversation can be seen to take the cards,
// so they stand in the corner. When the dialog closes the corner is looked at again: it lies over the conversation,
// so the cards move under its header, once. Nothing then covers Dismiss, Details or Send.
test('K4, 820×1024: a dialog open when a burst arrives, then closed: the cards move clear of the card\'s buttons and Send', async () => {
  const f = await open({ width: 820, height: 1024 }, { long: true, card: true, sidebar: true });
  try {
    const approval = f.page.locator('section[data-approval-card]').last();
    await approval.waitFor();
    await atEndOf(f.page, 'The last message');
    await approval.evaluate((element: Element) => element.scrollIntoView({ block: 'end' }));
    await dialogOpen(f.page);
    await burst(f.page);
    assert.deepEqual((await look(f.page)).tops, [], 'with the dialog up, the cards stand in the corner');
    await dialogClose(f.page);
    await f.page.waitForTimeout(400);
    await frames(f.page);
    const seen = await look(f.page);
    assert.equal(seen.tops.length, 3, 'under the header after the dialog');
    for (const button of await cardButtons(f.page)) assert.equal(button.reached, true, `${button.name} takes a press: ${JSON.stringify(button)}`);
    nothingCovered(seen, 'after the dialog');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

// K (b): the other order at 820: a burst under the header of a busy chat, then a dialog opens over it and closes. The
// cards stay in the same place, the same nodes (not drawn again), their time going on.
test('K4, 820×1024: a burst under the header, then a dialog opens and closes: the same cards in the same place', async () => {
  const f = await open({ width: 820, height: 1024 }, { long: true, card: true, sidebar: true });
  try {
    await f.page.locator('section[data-approval-card]').last().waitFor();
    await atEndOf(f.page, 'The last message');
    await burst(f.page);
    assert.equal((await look(f.page)).tops.length, 3, 'under the header');
    await f.page.evaluate(() => {
      const w = window as any;
      w.__cards = [...document.querySelectorAll('[data-notification-toasts-top] [data-notification-toast]')];
      w.__added = 0;
      new MutationObserver((records) => {
        for (const record of records) for (const node of record.addedNodes) if (node instanceof Element && node.matches('[data-notification-toast], [data-notification-toast] *')) w.__added += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
    await dialogOpen(f.page);
    await f.page.waitForTimeout(500);
    await dialogClose(f.page);
    await f.page.waitForTimeout(500);
    const same = await f.page.evaluate(() => {
      const w = window as any;
      const now = [...document.querySelectorAll('[data-notification-toasts-top] [data-notification-toast]')];
      return { same: now.length === w.__cards.length && now.every((card, index) => card === w.__cards[index]), added: w.__added };
    });
    assert.deepEqual(same, { same: true, added: 0 }, 'the same cards, none drawn again');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

/** The titles of the notification cards that are up (drawn and not going), and the one the keyboard is on, if any. */
const notices = (page: any) => page.evaluate(() => {
  const up = [...document.querySelectorAll<HTMLElement>('[data-notification-toast]')].filter((card) => !card.inert && card.getBoundingClientRect().height > 0);
  const title = (card: Element) => card.querySelector('[data-toast-title]')?.textContent ?? '';
  const active = document.activeElement;
  const holder = active?.closest('[data-notification-toast]');
  return { titles: up.map(title), focused: holder ? title(holder) : null, on: active?.getAttribute('aria-label') ?? active?.tagName ?? null };
});

// M (round 5): the keyboard on a corner card's Dismiss when content arrives under the corner. The cards stay where they
// are while it is there (moving them would draw them again elsewhere and drop the focus): past the cards' 6 s that
// card is still up, still focused, and Enter dismisses it and only it. Once the focus leaves the cards, within one look
// (200 ms), a press at the middle of what arrived reaches it.
for (const shape of [{ width: 820, height: 1024 }, { width: 390, height: 844 }]) {
  const phone = shape.width < 640;
  test(`M${phone ? 2 : 1}, ${shape.width}×${shape.height}: the keyboard on a corner card's Dismiss keeps it through ${phone ? 'a new message' : 'an approval card'} arriving under it; Enter dismisses only it, then what arrived takes a press`, async () => {
    const f = await open(shape, { few: true, touch: phone, sidebar: !phone });
    try {
      await f.page.getByText('Destination message from Priya').last().waitFor();
      const filled = await fillTo(f.page, phone ? 40 : 60);
      await frames(f.page);
      await clock(f.page);
      await burst(f.page);
      assert.deepEqual((await look(f.page)).tops, [], `the burst stands in the corner first (filled ${JSON.stringify(filled)})`);
      // The keyboard on one card's Dismiss (on a phone, the one card that stands for all).
      const chosen = phone ? '4 new messages' : 'Rahul mentioned you in #launch (3)';
      const card = f.page.locator('#deft-bottom-notices [data-notification-toast]').filter({ hasText: chosen });
      await card.getByRole('button', { name: 'Dismiss notification' }).focus();
      assert.equal((await notices(f.page)).focused, chosen, 'the keyboard on the chosen card');
      const words = phone ? 'And one more thing about the crates before Friday' : 'Here it is: the task for the hall';
      await arrives(f.page, 'late-m', { card: !phone, words });
      if (!phone) await f.page.locator('section[data-approval-card]').waitFor();
      else await f.page.getByText(words).waitFor();
      // Past the cards' time.
      await f.page.waitForTimeout(6_800);
      const before = await notices(f.page);
      assert.ok(before.titles.includes(chosen), `"${chosen}" still up after 6.8 s: ${JSON.stringify(before)}`);
      assert.deepEqual([before.focused, before.on], [chosen, 'Dismiss notification'], 'the keyboard still on its Dismiss');
      // Enter dismisses that notice, and only it (this harness keeps the cards in its stack: what is asked is recorded).
      // On a phone the one card stands for all of the burst's cards, and dismisses them all.
      const asked = () => f.page.evaluate(() => [...((window as any).__dismissed ?? [])]);
      const already = await asked();
      await f.page.keyboard.press('Enter');
      await f.page.waitForTimeout(400);
      assert.deepEqual((await asked()).slice(already.length), phone ? ['b4', 'b3', 'b2'] : ['b3'], `Enter dismisses "${chosen}" only (asked before: ${JSON.stringify(already)})`);
      // The focus leaves the cards (to nothing, if it is still on one); within one look what arrived takes a press.
      await f.page.evaluate(() => { const active = document.activeElement as HTMLElement | null; if (active?.closest('#deft-bottom-notices')) active.blur(); });
      await f.page.waitForTimeout(250);
      if (!phone) {
        const buttons = await cardButtons(f.page);
        assert.ok(buttons.length >= 3, JSON.stringify(buttons));
        for (const button of buttons) assert.equal(button.reached, true, `${button.name} takes a press: ${JSON.stringify({ button, seen: await look(f.page) })}`);
      } else {
        const reached = await f.page.getByText(words).last().evaluate((element: Element) => {
          const r = element.getBoundingClientRect();
          return Boolean(element.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)));
        });
        assert.equal(reached, true, 'the new message takes a press at its middle');
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}
