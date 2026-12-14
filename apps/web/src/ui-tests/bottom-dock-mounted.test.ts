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
function Page() {
  const [threadMessage, setThreadMessage] = useState(null);
  const [show, setShow] = useState({ call: false, expanded: false, muted: false, alerts: 0, ring: false, hint: false, error: false });
  window.__show = (next) => setShow((now) => ({ ...now, ...next }));
  window.__toast = useToast();
  const chat = useMemo(() => ({
    spaces: SPACES, activeSpaceId: 's1', setActiveSpaceId: noop, syncActiveSpaceIdFromUrl: noop, presence: none, threadMessage, setThreadMessage,
    unreadCounts: none, mentionCounts: none, markSpaceRead: noop, refreshSpaces: noop, orgMembers: [], openDmWith: async () => false,
    startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false, huddleError: null,
    clearHuddleError: noop, activeHuddles: none }), [threadMessage]);
  const cards = [{ id: 'n1', title: 'Rahul mentioned you in #launch', body: 'Crate two is at the gate and the long version of this goes on', href: '/a' },
    { id: 'n2', title: 'A task was assigned to you', body: 'Book the van', href: '/b' }].slice(0, show.alerts);
  return (
    <ChatContext.Provider value={chat}>
      <div className="flex h-dvh overflow-hidden">
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden">{window.__home
          ? <div id="scroller" className="h-full overflow-y-auto" style={{ paddingBottom: 'calc(64px + var(--bottom-clear, 0px))' }}>
              {Array.from({ length: 12 }, (_, i) => <button key={i} className="block w-full" style={{ height: 160 }}>{'Widget ' + (i + 1)}</button>)}
            </div>
          : <ChatPage />}</main>
        {show.call && <HuddleOverlay huddleId="h1" spaceId="s1" duration={65} connection="connected" selfUserId="u-priya" cameraOn={false}
          participants={[{ user_id: 'u-priya', user_name: 'Priya Shah', muted: show.muted }, { user_id: 'u-rahul', user_name: 'Rahul Mehta', muted: false }]}
          muted={show.muted} expanded={show.expanded} speakingMap={none} localVideo={null} remoteVideos={none} onToggleCamera={noop} onLeave={noop}
          onToggleMute={() => setShow((now) => ({ ...now, muted: !now.muted }))} onToggleExpanded={() => setShow((now) => ({ ...now, expanded: !now.expanded }))} />}
        <BottomNotices>
          {show.hint && <IosInstallHint />}
          {show.ring && <HuddleRingToast rings={[{ id: 'r1', huddle_id: 'h2', space_id: 's1', space_name: 'launch', created_by_name: 'Rahul Mehta', participants: [{}] }]} busy={false} onJoin={noop} onDismiss={noop} />}
          {show.error && <div id="shortcut-error" role="alert" className="pointer-events-auto flex-shrink-0 rounded-xl p-3 text-[12px]" style={{ border: '1px solid' }}>The document could not be made.</div>}
          <Toasts />
          <NotificationToasts stack={{ cards, more: 0 }} onOpen={noop} onDismiss={noop} onMore={noop} />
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
  css = await appStyles(['src/components', 'src/app/(app)/chat', 'src/ui-tests/bottom-dock-mounted.test.ts']);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

type Shape = { width: number; height: number };
const SHAPES: Shape[] = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 390, height: 480 }];

async function open(shape: Shape, { thread = false, home = false } = {}) {
  const phone = shape.width < 768;
  const context = await browser.newContext({ viewport: shape, ...(phone ? { userAgent: IPHONE } : {}), reducedMotion: 'reduce' });
  // tsx wraps named functions in this helper, also the ones sent to the page.
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${thread ? '&thread=t1' : ''}`);
  if (home) await page.evaluate(() => { (window as any).__home = true; });
  await page.addScriptTag({ content: js });
  if (!home) {
    await page.getByText('Destination message from Priya').first().waitFor({ state: 'attached' });
    if (thread) await page.getByText('for the detail.').first().waitFor();
    await page.locator('.deft-editor').last().waitFor();
  }
  return { page, errors, close: () => context.close() };
}

const frames = (page: any) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))));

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
  const leaves = [...document.querySelectorAll('#deft-bottom-notices [data-notification-toast], #deft-bottom-notices [data-toast], #deft-bottom-notices [role="status"], #shortcut-error')]
    .filter(visible).map((element) => {
      const r = rect(element);
      // Only what the scrolling column shows.
      return { ...r, top: Math.max(r.top, column.top), bottom: Math.min(r.bottom, column.bottom), name: element.textContent!.slice(0, 40) };
    }).filter((r) => r.bottom > r.top);
  const call = [...document.querySelectorAll('[data-huddle-view]')].filter(visible).map((element) => ({ ...rect(element), name: element.getAttribute('data-huddle-view')! }));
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
  return { leaves, call, boxes, height: window.innerHeight, width: window.innerWidth };
});
type Box = { left: number; right: number; top: number; bottom: number };
const cross = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

function nothingCovered(seen: any, at: string) {
  assert.ok(seen.boxes.length > 0, `${at}: a message box`);
  for (const box of seen.boxes) {
    assert.equal(box.send, true, `${at}: Send can be pressed`);
    for (const over of [...seen.leaves, ...seen.call]) assert.equal(cross(over, box), false, `${at}: "${over.name}" over the message box: ${JSON.stringify({ over, box })}`);
  }
  const all = [...seen.leaves, ...seen.call];
  for (const [index, one] of all.entries()) {
    assert.ok(one.left >= 0 && one.right <= seen.width && one.top >= 0 && one.bottom <= seen.height, `${at}: "${one.name}" is on the screen: ${JSON.stringify(one)}`);
    for (const other of all.slice(index + 1)) assert.equal(cross(one, other), false, `${at}: "${one.name}" and "${other.name}" overlap`);
  }
}

for (const shape of SHAPES) {
  for (const thread of [false, true]) {
    test(`${shape.width}×${shape.height}, ${thread ? 'a thread' : 'a channel'}: a call, two alerts, the hint and an error keep off a two-line draft`, async () => {
      const f = await open(shape, { thread });
      try {
        await draft(f.page);
        await f.page.evaluate(() => { (window as any).__show({ call: true, hint: true, error: true, alerts: 2 }); });
        await f.page.getByText('A task was assigned to you').waitFor({ state: 'attached' });
        await frames(f.page);
        const seen = await look(f.page);
        assert.equal(seen.call.length, 1, 'one call strip');
        if (shape.height > 800) {
          const names = seen.leaves.map((leaf: any) => leaf.name).join('|');
          for (const part of [/Rahul mentioned you/, /A task was assigned/, /could not be made/, ...(shape.width < 768 ? [/Home Screen/] : [])]) assert.match(names, part, 'all of them show');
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
      const places = () => f.page.evaluate(() => [...document.querySelectorAll('.message-content, .deft-editor')].map((element) => element.getBoundingClientRect().top));
      const start = await places();
      assert.ok(start.length >= 2);
      for (const step of [{ alerts: 1 }, { alerts: 2 }, { ring: true }, { call: true }, { ring: false }, { alerts: 0 }, { call: false }]) {
        await f.page.evaluate((next: object) => (window as any).__show(next), step);
        await frames(f.page);
        assert.deepEqual(await places(), start, JSON.stringify(step));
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
      for (const leaf of seen.leaves) assert.equal(cross(leaf, call), false, `"${leaf.name}" over the open call`);
      if (!phone) nothingCovered(seen, 'the open call');
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });

  test(`${shape.width}×${shape.height}: on a page without a message box they stay in the corner, and its last item can be reached`, async () => {
    const f = await open(shape, { home: true });
    try {
      await f.page.getByRole('button', { name: 'Widget 1', exact: true }).waitFor();
      await f.page.evaluate(() => (window as any).__show({ hint: true, alerts: 2 }));
      await f.page.getByText('A task was assigned to you').waitFor({ state: 'attached' });
      await frames(f.page);
      const seen = await look(f.page);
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
    for (const over of [...seen.leaves, ...seen.call]) assert.equal(cross(over, menu), false, `"${over.name}" over the names`);
    await list.getByText('Rahul Mehta').click();
    await list.waitFor({ state: 'detached' });
    await frames(f.page);
    nothingCovered(await look(f.page), 'after choosing');
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test('the keyboard of a phone that does not resize the page: alerts stand above it', async () => {
  const f = await open({ width: 390, height: 844 }, { home: true });
  try {
    await f.page.evaluate(() => (window as any).__show({ alerts: 1 }));
    await f.page.getByText('Rahul mentioned you').waitFor();
    await f.page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 500 });
      window.visualViewport!.dispatchEvent(new Event('resize'));
    });
    await frames(f.page);
    const { leaves } = await look(f.page);
    assert.ok(leaves.length > 0 && leaves.every((leaf: Box) => leaf.bottom <= 500 && leaf.top >= 0), JSON.stringify(leaves));
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});
