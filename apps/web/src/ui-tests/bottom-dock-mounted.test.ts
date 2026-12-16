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
import { NotificationToasts } from '@/components/notification-toasts';
import { Toasts, useToast } from '@/components/toast';
import { SPACES } from './test/mounted/deft-chat-fixtures';

const noop = () => {};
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
          : window.__appBar ? <div className="flex h-full flex-col"><AppHeader onMenuClick={noop} /><div className="min-h-0 flex-1"><ChatPage /></div></div>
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
          <NotificationToasts stack={{ cards, more: show.burst ? 1 : show.more }} onOpen={noop} onDismiss={noop} onMore={noop} />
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

async function open(shape: Shape, { thread = false, home = false, long = false, touch = false, motion = false, card = false, cardOn = 30, review = false, few = false, appBar = false, sidebar = false } = {}) {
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
  // Thirty messages, and as many replies; somebody has reacted to the last of each. With `card`, a message (the last,
  // or number `cardOn`) waits on an approval: its card, with its main button, Dismiss and Details. With `review`, the
  // approval is one the server asks to be read whole first: its main button is Review, which opens the card.
  // With `few`, a conversation of one message and a thread of one reply.
  if (long || few) await page.evaluate(({ card, cardOn, review, few }: { card: boolean; cardOn: number; review: boolean; few: boolean }) => {
    const many = (kind: string) => Array.from({ length: 30 }, (_, i) => ({
      id: `${kind}-${i + 1}`, space_id: 's1', content: i === 29 ? `The last ${kind}` : `Line ${i + 1} of the ${kind}`, user_id: i % 2 ? 'u-rahul' : 'u-mei', user_name: i % 2 ? 'Rahul Mehta' : 'Mei Tan',
      user_avatar: null, is_deleted: false, edited_at: null, created_at: new Date(Date.UTC(2026, 9, 22, 11, i * 2)).toISOString(),
      reactions: i === 29 ? [{ emoji: '👍', count: 1, users: ['u-mei'] }] : [], reply_count: 0, latest_reply_at: null, file_ids: [],
    }));
    const root = { ...many('message')[0]!, id: 't1', content: 'Destination message from Priya', reply_count: few ? 1 : 30 };
    const pending = card ? [{ id: 'act-1', message_id: `message-${cardOn}`, action: 'create_task', params: { title: 'Pack the crates', description: 'For Friday.' },
      approval_status: 'pending', approval_tier: 'quick', created_at: new Date(Date.UTC(2026, 9, 22, 12, 0)).toISOString(), proposer: 'defty',
      review_level: review ? 'confirm' : 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null }] : [];
    (window as any).__sent = [];
    (window as any).__deftApiOverride = (method: string, path: string) => {
      if (method === 'GET' && path === '/api/messages/s1') return { body: { messages: few ? [root] : [root, ...many('message')] } };
      if (method === 'GET' && path === '/api/messages/t1/thread') return { body: { parent: root, replies: few ? many('reply').slice(-1) : many('reply') } };
      if (method === 'GET' && path === '/api/agent/actions/pending-by-space') return { body: pending };
      if (method === 'POST' && path.startsWith('/api/agent/actions/act-1/')) {
        (window as any).__sent.push(path);
        return { body: path.endsWith('/reject') ? { status: 'rejected', success: true } : { status: 'approved' } };
      }
      return undefined;
    };
  }, { card, cardOn, review, few });
  await page.addScriptTag({ content: js });
  if (!home) {
    await page.getByText('Destination message from Priya').first().waitFor({ state: 'attached' });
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
      try { await pill.waitFor(); } catch (error) {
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
      if (touch) assert.ok(pillNow.height >= 44, `44 px under a finger: ${pillNow.height}`);
      for (const button of buttons) assert.equal(cross(pillNow, button), false, `the pill over ${button.name}: ${JSON.stringify({ pillNow, button })}`);
      await pill.click();
      await atEndOf(f.page, 'The last message');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}
