// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The Comments sheet's @ list at 390 px (browser re-check R9, fix F5), mounted in Chromium with the API
// mocked and a touch screen. The Comments panel sits in a scrolling sheet 390×844, as on a phone. The @ list
// stays inside the visible sheet: the part of the sheet inside the visual viewport, so an on-screen keyboard
// counts. It opens below a composer when there is room, above when there isn't. A tap on an option inserts the
// mention, and the posted body carries it. Chat's composer list keeps opening above (its default).
// Chromium lays the page out for real here, so the composer and the sheet are placed, not stubbed; only the
// visual viewport's height is overridden, to stand for a keyboard.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

// The Comments panel in a 390×844 scrolling sheet, with a spacer above it the test sizes to place a composer;
// or chat's list (MentionAutocomplete with its default placement) in a box near the top of the screen.
const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { CommentsPanel } from './src/components/documents/comments-panel';
import { MentionAutocomplete } from './src/components/mention-autocomplete';
const props = window.__props;
createRoot(document.getElementById('root')).render(props.chat ? (
  <div data-chat-box style={{ position: 'fixed', top: 100, left: 0, width: 390 }}>
    <div className="relative">
      <textarea aria-label="Message" rows={2} style={{ width: '100%' }} />
      <MentionAutocomplete query="Ol" onSelect={() => {}} onClose={() => {}} />
    </div>
  </div>
) : (
  <div data-sheet style={{ position: 'fixed', top: 0, left: 0, width: 390, height: 844, overflowY: 'auto' }}>
    <div data-spacer style={{ height: 0 }} />
    <CommentsPanel documentId="doc1" scope="org:viewer:session:0" role="comment" selfId="viewer" draft={props.draft}
      onDraftDone={() => {}} activeId={null} onActivate={() => {}} />
    <div style={{ height: 1200 }} />
  </div>
));`;

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/components/documents', 'src/components/mention-autocomplete.tsx', 'src/components/native-reference-chip.tsx']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

/** Three people "@Ol" matches: a list about 130 px tall. */
const PEOPLE = [
  { id: 'u-olive', name: 'Olive Owner', kind: 'human', avatar_url: null },
  { id: 'u-oliver', name: 'Oliver Odd', kind: 'human', avatar_url: null },
  { id: 'u-olga', name: 'Olga Ortiz', kind: 'human', avatar_url: null },
];
const at = new Date(Date.now() - 10 * 60_000).toISOString();
const THREAD = {
  id: 't1', block_id: 'b1', anchor: { from: 'AQ==', to: 'Ag==', quote: 'Ship the redesign' },
  body_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Can we ship Friday?' }] }] },
  author: { id: 'u-sam', name: 'Sam Lee' }, agent: null, replies: [], resolved_at: null, resolved_by: null, orphaned: false, created_at: at, updated_at: at,
};
const DRAFT = { block_id: 'b1', anchor: { from: 'AQ==', to: 'Ag==', quote: 'Ship the redesign' } };

type Rect = { top: number; bottom: number; left: number; right: number; height: number };

let browser: any;
test.before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
test.after(async () => { await browser?.close(); });

async function open(props: { draft?: unknown; threads?: unknown[]; chat?: boolean; people?: string[] }) {
  const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: false });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const posts: Array<{ path: string; body: any }> = [];
  const { js, css } = await bundle();
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/sheet') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (url.pathname === '/api/documents/doc1/comments' && method === 'GET') return send(200, props.threads ?? []);
    if (/^\/api\/documents\/doc1\/comments(\/[^/]+\/replies)?$/.test(url.pathname) && method === 'POST') {
      posts.push({ path: url.pathname, body: request.postDataJSON() });
      return send(201, { id: `new-${posts.length}` });
    }
    if (url.pathname === '/api/members' && method === 'GET') return send(200, props.people?.map((name) => ({ id: `u-${name}`, name, kind: 'human', avatar_url: null })) ?? PEOPLE);
    if (url.pathname === '/api/groups' && method === 'GET') return send(200, []);
    if (url.pathname === '/api/native-mentions/capabilities') return send(200, { enabled: false });
    if (url.pathname === '/api/native-mentions/resolve' && method === 'POST') return send(200, { items: [] });
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/sheet`);
  await tab.evaluate(({ access, p }: { access: string; p: unknown }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__props = p;
  }, { access: token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }), p: { draft: props.draft ?? null, chat: !!props.chat } });
  await tab.addScriptTag({ content: js });
  return { tab, errors, posts };
}

const rectOf = (locator: any): Promise<Rect> => locator.evaluate((el: Element) => {
  const r = el.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
});

/** Moves `field` so its top is at `y` in the sheet, with the sheet scrolled to its top. */
async function placeField(tab: any, field: any, y: number) {
  await tab.evaluate(() => { document.querySelector('[data-sheet]')!.scrollTop = 0; });
  const now = await rectOf(field);
  await tab.evaluate((height: number) => { (document.querySelector('[data-spacer]') as HTMLElement).style.height = `${height}px`; },
    Math.max(0, Math.round(y - now.top)));
  const placed = await rectOf(field);
  assert.ok(Math.abs(placed.top - y) <= 1, `the composer sits at y ${y} (is ${placed.top})`);
  return placed;
}

/** The @ list: the box holding the people's options. */
const list = (tab: any) => tab.getByRole('button', { name: 'Olive Owner' }).locator('xpath=..');

/** The sheet's visible part: the sheet inside the visual viewport. */
const visible = (tab: any): Promise<{ top: number; bottom: number }> => tab.evaluate(() => {
  const sheet = document.querySelector('[data-sheet]')!.getBoundingClientRect();
  const vv = window.visualViewport;
  const top = vv ? vv.offsetTop : 0;
  const bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
  return { top: Math.max(sheet.top, top), bottom: Math.min(sheet.bottom, bottom) };
});

function inside(rect: Rect, area: { top: number; bottom: number }, what: string) {
  assert.ok(rect.top >= area.top - 0.5 && rect.bottom <= area.bottom + 0.5,
    `${what}: the list (${rect.top}–${rect.bottom}) lies inside the visible sheet (${area.top}–${area.bottom})`);
}

/** Taps the centre of `locator` on the touch screen, where it is now (no scrolling it into view first). */
async function tapAt(tab: any, locator: any) {
  const r = await rectOf(locator);
  await tab.touchscreen.tap(Math.round((r.left + r.right) / 2), Math.round((r.top + r.bottom) / 2));
}

test('F5: a reply box near the bottom of the sheet (y 763 of 844) opens the @ list above it, inside the visible sheet; a tap posts the mention', async () => {
  const { tab, errors, posts } = await open({ threads: [THREAD] });
  try {
    await tab.getByRole('button', { name: 'Reply', exact: true }).click();
    const field = tab.getByRole('textbox', { name: 'Reply' });
    const box = await placeField(tab, field, 763);
    assert.ok(box.bottom > 800 && box.bottom <= 844, `the reply box sits at the bottom (${box.top}–${box.bottom})`);
    await field.focus();
    await tab.keyboard.type('Yes, @Ol');
    await tab.getByRole('button', { name: 'Olga Ortiz' }).waitFor();
    await tab.waitForTimeout(100);
    const shown = await rectOf(list(tab));
    assert.ok(shown.bottom <= box.top + 0.5, `the list opens above the box (list ${shown.top}–${shown.bottom}, box ${box.top})`);
    inside(shown, await visible(tab), 'bottom reply box');

    await tapAt(tab, tab.getByRole('button', { name: 'Olive Owner' }));
    assert.equal(await field.inputValue(), 'Yes, @Olive Owner ', 'the tap inserts the mention');
    await tab.keyboard.type('confirmed');
    await tab.locator('form').getByRole('button', { name: 'Reply', exact: true }).click();
    for (let i = 0; i < 50 && posts.length === 0; i++) await tab.waitForTimeout(100);
    assert.equal(posts.length, 1, 'one reply posted');
    assert.equal(posts[0]!.path, '/api/documents/doc1/comments/t1/replies');
    assert.deepEqual(posts[0]!.body.body_json, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'Yes, ' }, { type: 'nativeMention', attrs: { kind: 'person', id: 'u-olive' } }, { type: 'text', text: ' confirmed' },
      ] }],
    });
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});

test('F5: a composer near the top of the sheet opens the @ list below it, inside the visible sheet', async () => {
  const { tab, errors } = await open({ draft: DRAFT });
  try {
    const field = tab.getByRole('textbox', { name: 'Add a comment' });
    const box = await placeField(tab, field, 120);
    await field.focus();
    await tab.keyboard.type('@Ol');
    await tab.getByRole('button', { name: 'Olga Ortiz' }).waitFor();
    await tab.waitForTimeout(100);
    const shown = await rectOf(list(tab));
    assert.ok(shown.top >= box.bottom - 0.5, `the list opens below the box (list ${shown.top}, box bottom ${box.bottom})`);
    inside(shown, await visible(tab), 'top composer');
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});

test('F5: with an on-screen keyboard (the visual viewport 500 px tall), a composer at y 420 opens the @ list above it, above the keyboard', async () => {
  const { tab, errors } = await open({ draft: DRAFT });
  try {
    const field = tab.getByRole('textbox', { name: 'Add a comment' });
    const box = await placeField(tab, field, 420);
    // (A string, not a function: tsx would name the getter with a helper the page doesn't have.)
    await tab.evaluate(`(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: function () { return 500; } });
      window.visualViewport.dispatchEvent(new Event('resize'));
    })()`);
    await field.focus();
    await tab.keyboard.type('@Ol');
    await tab.getByRole('button', { name: 'Olga Ortiz' }).waitFor();
    await tab.waitForTimeout(100);
    const shown = await rectOf(list(tab));
    assert.ok(shown.bottom <= box.top + 0.5, `the list opens above the box (list ${shown.top}–${shown.bottom}, box ${box.top})`);
    inside(shown, await visible(tab), 'keyboard up');
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});

test('F5: chat\'s @ list keeps opening above its composer (the default), even near the top of the screen', async () => {
  const { tab, errors } = await open({ chat: true });
  try {
    await tab.getByRole('button', { name: 'Olga Ortiz' }).waitFor();
    await tab.waitForTimeout(100);
    const box = await rectOf(tab.getByRole('textbox', { name: 'Message' }));
    const shown = await rectOf(list(tab));
    assert.ok(shown.bottom <= box.top + 0.5, `chat's list opens above (list ${shown.top}–${shown.bottom}, box ${box.top})`);
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});

test('a comment finds names with other letters and signs, and its @ list stays closed once a name was picked or Escape pressed', async () => {
  const { tab, errors } = await open({ draft: DRAFT, people: ['José Braga', "Rhys O'Neil", 'Dr. Patel', 'Ann Lee', 'Ann Lee Marsh'] });
  try {
    const field = tab.getByRole('textbox', { name: 'Add a comment' });
    const option = (name: string) => tab.getByRole('button', { name, exact: true });
    const closed = async () => {
      await tab.waitForTimeout(150);
      assert.equal(await tab.locator('.deft-menu-item').count(), 0, await field.inputValue());
    };
    await field.focus();
    for (const [words, name] of [['José B', 'José Braga'], ["O'N", "Rhys O'Neil"], ['Dr. P', 'Dr. Patel'], ['Ann', 'Ann Lee']] as const) {
      await tab.keyboard.type(`@${words}`);
      await option(name).waitFor();
      await tab.keyboard.press('Enter');
      await option(name).waitFor({ state: 'detached' });
    }
    assert.equal(await field.inputValue(), "@José Braga @Rhys O'Neil @Dr. Patel @Ann Lee ");
    await tab.keyboard.type('M');
    await closed();
    await tab.keyboard.type(' @Ann');
    await option('Ann Lee').waitFor();
    await tab.keyboard.press('Escape');
    await tab.keyboard.type(' L');
    await closed();
    await tab.keyboard.press('Home');
    await tab.keyboard.type('Hi ');
    await tab.keyboard.press('End');
    await tab.keyboard.type('e');
    await closed();
    await tab.keyboard.type(' @Ann L');
    await option('Ann Lee Marsh').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});
