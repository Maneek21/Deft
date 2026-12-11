import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A mention's Inbox row says who and where (168 M1). The real app layout and
// the real /inbox page are mounted in Chromium, with the network, socket and
// auth boundaries replaced (test/mounted). The rows carry the titles the
// server now writes for a mention in a channel, a task, a task comment and a
// wiki page, and each is shown as written (the server tests check the titles
// themselves). When the tag is taken out of the message, the server stops
// listing that row: on the Inbox's next read (here, after an attention update
// for another change) the row leaves with no reload, and the others stay.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const PAGE_HTML = '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>';
const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  // Huddles' WebRTC peer (Node streams): never constructed here, and its Node built-ins don't bundle for the browser.
  'simple-peer': 'export default class Peer {}',
};

let bundled: string | null = null;
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const layout = path.join(web, 'src/app/(app)/layout.tsx');
  const inbox = path.join(web, 'src/app/(app)/inbox/page.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import AppLayout from ${JSON.stringify(layout)};
import InboxPage from ${JSON.stringify(inbox)};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: { dedupingInterval: 0 } },
  createElement(AppLayout, null, createElement(InboxPage))));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    logLevel: 'silent',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  bundled = result.outputFiles[0].text as string;
  return bundled;
}

const row = (id: string, title: string, link: string) => ({
  id, org_id: 'org-1', user_id: 'u-sam', kind: 'mention', lane: 'needs_you', priority: 'normal', state: 'open_unseen',
  source_type: 'native_mention', source_id: `delivery-${id}`, title, body: null, link,
  metadata: { native_mention_delivery_id: `delivery-${id}`, passive: true },
  last_event_at: '2026-12-11T09:00:00.000Z', event_count: 1, snoozed_until: null, created_at: '2026-12-11T09:00:00.000Z', approval: null,
});
const ROWS = [
  row('item-room', 'Ana Ortiz mentioned you in #launch', '/chat?space=space-launch&message=m-1'),
  row('item-task', 'Ana Ortiz mentioned you in DEF-12 Fix login', '/tasks?task=t-12&field=description'),
  row('item-comment', 'Ana Ortiz mentioned you in a comment on DEF-12', '/tasks?task=t-12&comment=c-1'),
  row('item-wiki', 'Ana Ortiz mentioned you in Onboarding', '/knowledge?slug=onboarding'),
];

/**
 * The fake server, in the page. `/api/attention` lists every row until the
 * test calls `__deftUntag()`, which takes the channel row out (the tag was
 * removed from its message).
 */
const SERVER = `(() => {
  window.__deftUntagged = false;
  window.__deftUntag = () => { window.__deftUntagged = true; };
  window.__deftAttentionReads = 0;
  const data = window.__deftTestData;
  return (method, bare) => {
    if (method !== 'GET') return { body: {} };
    if (bare === '/api/attention') {
      window.__deftAttentionReads += 1;
      const items = data.rows.filter((item) => !(window.__deftUntagged && item.id === 'item-room'));
      return { body: { session_scope: 'mounted-session', items, counts: { needs_you: { count: items.length, unseen: 0 }, updates: { count: 0, unseen: 0 } }, next_cursor: null } };
    }
    if (bare === '/api/members') return { body: [{ id: 'u-ana', name: 'Ana Ortiz', kind: 'human', avatar_url: null }, { id: 'u-sam', name: 'Sam Lee', kind: 'human', avatar_url: null }] };
    if (bare === '/api/auth/onboarding') return { body: { completed: true } };
    if (bare === '/api/notifications') return { body: { notifications: [], unread_count: 0 } };
    if (bare === '/api/inbox') return { body: { items: [], unread_count: 0 } };
    if (bare === '/api/work-intents') return { body: { intents: [] } };
    if (bare.startsWith('/api/')) return { body: [] };
    return undefined;
  };
})()`;

async function open(browser: any) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors: Error[] = [];
  page.on('pageerror', (error: Error) => errors.push(error));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: PAGE_HTML })
    : route.abort());
  await page.goto(`${ORIGIN}/inbox`);
  await page.evaluate((data: unknown) => { (window as any).__deftTestData = data; }, { rows: ROWS });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: await bundle() });
  return { page, errors };
}

let browser: any;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

test('mention rows say who and where; a row whose tag was removed leaves the open Inbox at once', async () => {
  const { page, errors } = await open(browser);
  try {
    for (const item of ROWS) await page.getByText(item.title, { exact: true }).waitFor();
    if (process.env.DEFT_MENTION_PLACE_SHOT) await page.screenshot({ path: process.env.DEFT_MENTION_PLACE_SHOT, fullPage: true });
    const body = await page.evaluate(() => document.body.innerText);
    assert.doesNotMatch(body, /mentioned you in (message|task|task comment|wiki page)\b/, 'no plain-word place is left');

    // The tag is taken out: the server drops the row and tells the page.
    const reads = await page.evaluate(() => (window as any).__deftAttentionReads as number);
    await page.evaluate(() => {
      (window as any).__deftUntag();
      (window as any).__deftDeliver('attention:updated', { id: 'item-room', state: 'open_unseen' });
    });
    await page.waitForFunction((n: number) => (window as any).__deftAttentionReads > n, reads);
    await page.getByText('Ana Ortiz mentioned you in #launch', { exact: true }).waitFor({ state: 'detached' });
    for (const item of ROWS.slice(1)) await page.getByText(item.title, { exact: true }).waitFor();
  } finally {
    await page.close();
  }
  assert.deepEqual(errors.map((error) => error.message), [], 'the page must not throw');
});
