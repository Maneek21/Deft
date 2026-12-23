import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// The command palette's Files group. The real CommandPalette is mounted in
// Chromium with the network, socket, auth and router boundaries replaced
// (test/mounted), and answers from a fake server in the page.
//
// Run: pnpm --filter @deft/web exec tsx --test src/lib/command-palette-files-filters-mounted.test.ts

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const HARNESS = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { CommandPalette } from '@/components/command-palette';
localStorage.setItem('deft-access-token', 'mounted-test-token');
createRoot(document.getElementById('root')).render(createElement(CommandPalette));`;

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const result = await build({
    stdin: { contents: HARNESS, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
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
  const css = await appStyles(['src/components/command-palette.tsx']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

/** The fake server, in the page: every search finds one decision and two files. */
const SERVER = `(() => {
  const none = { spaces: [], tasks: [], people: [], messages: [], tags: [], modules: [], wiki: [], documents: [], decisions: [], files: [] };
  return (method, bare, full) => {
    if (method !== 'GET') return { body: {} };
    if (bare === '/api/search') return { body: { ...none, messages_next_cursor: null,
      decisions: [{ id: 'd1', title: 'Lease decision', summary: null, slug: 'lease', source_id: 'd1' }],
      files: [
        { id: 'f1', name: 'Lease.pdf', mime_type: 'application/pdf', url: '/f/f1', folder_name: 'Contracts', drive: { name: 'Workspace', kind: 'open', is_mine: false, owner_name: null } },
        { id: 'f2', name: 'Old lease.png', mime_type: 'image/png', url: '/f/f2', folder_name: 'From the room', drive: null },
      ] } };
    return bare.startsWith('/api/') ? { body: [] } : undefined;
  };
})()`;

let browser: any;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

async function openPalette() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const { js, css } = await bundle();
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div></body></html>`;
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: html })
    : route.abort());
  await page.goto(`${ORIGIN}/dashboard`);
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount !== undefined);
  await page.evaluate(() => document.dispatchEvent(new Event('deft:open-command-palette')));
  const input = page.getByPlaceholder('Search anything...');
  await input.waitFor();
  return { page, errors, input };
}

test('files are listed after the other groups, with where they are, and open their page', async () => {
  const { page, errors, input } = await openPalette();
  try {
    await input.fill('lease');
    await page.getByText('Lease.pdf', { exact: true }).waitFor();
    const rows: string[] = await page.locator('[data-index]').allTextContents();
    assert.deepEqual(rows, ['Lease decision', 'Lease.pdfWorkspace · Contracts', 'Old lease.pngFrom the room']);
    await input.press('ArrowDown');
    await input.press('ArrowDown');
    await input.press('Enter');
    await page.waitForFunction(() => window.location.pathname === '/f/f2');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
