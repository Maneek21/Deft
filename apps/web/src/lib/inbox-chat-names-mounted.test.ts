import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The Inbox's chat names after a chat is lost (Connected Docs B4 fix round 2,
// ruling 14). The real app layout and the real /inbox page are mounted in
// Chromium, with the network, socket and auth boundaries replaced
// (test/mounted): a "Shared with you" row names its chat from the reader's
// own chat list. When the layout's access-loss handler hears that the reader
// lost the chat, the row reads "a chat" at once, with no reload, and a chat
// list read that started before the loss and answers after it doesn't bring
// the name back.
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

const ROW = {
  id: 'item-1', org_id: 'org-1', user_id: 'u-priya', kind: 'document_shared', lane: 'updates', priority: 'normal', state: 'open_seen',
  source_type: 'document', source_id: 'doc-1', title: 'Document shared with you: Board deck', body: 'This document was shared with a chat you are in.',
  link: '/d/doc-1',
  metadata: {
    subtype: 'document_share', document_id: 'doc-1', document_title: 'Board deck', shared_by: 'u-sam', role: 'view', shared_via: 'space',
    shared_via_space_id: 'space-design',
  },
  last_event_at: '2026-12-05T00:00:00.000Z', event_count: 1, snoozed_until: null, created_at: '2026-12-05T00:00:00.000Z', approval: null,
};
const DESIGN = { id: 'space-design', name: 'design', type: 'private', description: null, topic: null, is_default: false, is_archived: false };

/**
 * The fake server, in the page. `/api/spaces` lists #design until the test
 * calls `__deftLoseDesign()`. While `__deftHoldSpaces` is set, each spaces
 * read answers with the list as it was when the read started, but only once
 * the test calls `__deftReleaseSpaces()`.
 */
const SERVER = `(() => {
  window.__deftDesignListed = true;
  window.__deftHeld = [];
  window.__deftHoldSpaces = false;
  window.__deftSpacesReads = 0;
  window.__deftLoseDesign = () => { window.__deftDesignListed = false; };
  window.__deftReleaseSpaces = () => { const held = window.__deftHeld.splice(0); for (const release of held) release(); return held.length; };
  const data = window.__deftTestData;
  return (method, bare) => {
    if (method !== 'GET') return { body: {} };
    if (bare === '/api/spaces') {
      window.__deftSpacesReads += 1;
      const answer = { body: window.__deftDesignListed ? [data.design] : [] };
      if (!window.__deftHoldSpaces) return answer;
      return new Promise((resolve) => { window.__deftHeld.push(() => resolve(answer)); });
    }
    if (bare === '/api/attention') return { body: { session_scope: 'mounted-session', items: [data.row], counts: { needs_you: { count: 0, unseen: 0 }, updates: { count: 1, unseen: 0 } }, next_cursor: null } };
    if (bare === '/api/members') return { body: [{ id: 'u-sam', name: 'Sam Lee', kind: 'human', avatar_url: null }, { id: 'u-priya', name: 'Priya Shah', kind: 'human', avatar_url: null }] };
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
  await page.goto(`${ORIGIN}/inbox?lane=updates`);
  await page.evaluate((data: unknown) => { (window as any).__deftTestData = data; }, { row: ROW, design: DESIGN });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: await bundle() });
  return { page, errors };
}

const rowText = (page: any) => page.evaluate(() => document.body.innerText);

let browser: any;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

test('a lost chat leaves the Inbox\'s chat names at once, and a list read from before the loss doesn\'t bring it back', async () => {
  const { page, errors } = await open(browser);
  try {
    // 1. The row names the chat from the reader's chat list.
    await page.getByText('Sam Lee shared Board deck with #design').waitFor();

    // A chat list read starts before the loss and is held: SWR revalidates on reconnect.
    const before = await page.evaluate(() => (window as any).__deftSpacesReads as number);
    await page.evaluate(() => { (window as any).__deftHoldSpaces = true; window.dispatchEvent(new Event('online')); });
    await page.waitForFunction((n: number) => (window as any).__deftSpacesReads > n && (window as any).__deftHeld.length > 0, before);

    // 2. The reader loses the chat: the server stops listing it, and the access-lost event arrives.
    await page.evaluate(() => {
      (window as any).__deftLoseDesign();
      (window as any).__deftDeliver('space:access_lost', { space_id: 'space-design' });
    });

    // 3. The row reads "a chat", with no reload.
    await page.getByText('Sam Lee shared Board deck with a chat', { exact: true }).waitFor();
    assert.doesNotMatch(await rowText(page), /#design/);

    // 4. The reads held from before the loss answer now, still listing #design: the name stays gone.
    const released = await page.evaluate(() => (window as any).__deftReleaseSpaces() as number);
    assert.ok(released > 0, 'a read from before the loss was held');
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    await page.evaluate(() => { (window as any).__deftHoldSpaces = false; });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
    const after = await rowText(page);
    assert.match(after, /Sam Lee shared Board deck with a chat/);
    assert.doesNotMatch(after, /#design/);
  } finally {
    await page.close();
  }
  assert.deepEqual(errors.map((error) => error.message), [], 'the page must not throw');
});
