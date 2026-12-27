import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// Quick Find leaves the screen like a link does: while something on it is not saved, the person is asked first
// (lib/use-leave-question.ts). The real palette beside a screen that asks, in Chromium.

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
import { createElement, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CommandPalette } from '@/components/command-palette';
import { useLeaveQuestion } from '@/lib/use-leave-question';
localStorage.setItem('deft-access-token', 'mounted-test-token');
function Screen() {
  const [changed, setChanged] = useState(false);
  const [leaving, setLeaving] = useState(null);
  const letLeave = useLeaveQuestion(changed, useCallback((leave) => setLeaving(() => leave), []));
  useEffect(() => { window.__setChanged = setChanged; }, []);
  return createElement('div', null, createElement('p', null, changed ? 'Not saved yet' : 'All saved'),
    leaving && createElement('div', { role: 'dialog', 'aria-label': 'Leave without saving?' },
      createElement('button', { onClick: () => { letLeave(); setLeaving(null); leaving(); } }, 'Leave'),
      createElement('button', { onClick: () => setLeaving(null) }, 'Stay')));
}
createRoot(document.getElementById('root')).render(createElement('div', null, createElement(Screen), createElement(CommandPalette)));`;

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

const SERVER = `(() => (method, bare) => {
  if (method === 'POST' && bare === '/api/documents') return { status: 201, body: { id: 'd-new', title: '' } };
  if (method === 'GET' && bare === '/api/search') {
    return { body: { spaces: [{ id: 's-press', name: 'press-room', type: 'public' }], tasks: [], people: [], messages: [], tags: [], modules: [], wiki: [], documents: [], decisions: [] } };
  }
  return bare.startsWith('/api/') ? { body: [] } : undefined;
})()`;

test('Quick Find asks before it leaves something that is not saved, by a click and by Enter', async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    const { js, css } = await bundle();
    await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`)
      ? route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div></body></html>` })
      : route.abort()));
    await page.goto(`${ORIGIN}/knowledge`);
    await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
    await page.addScriptTag({ content: js });
    await page.getByText('All saved').waitFor();
    const at = () => page.evaluate(() => location.pathname + location.search);
    const input = page.getByPlaceholder('Search anything...');
    const question = page.getByRole('dialog', { name: 'Leave without saving?' });
    const changed = (now: boolean) => page.evaluate((value: boolean) => (window as any).__setChanged(value), now);
    const find = async (words: string) => {
      await page.evaluate(() => document.dispatchEvent(new Event('deft:open-command-palette')));
      await input.fill(words);
    };

    await changed(true);
    for (const how of ['click', 'Enter'] as const) {
      await find('press');
      const room = page.getByText('press-room').first();
      await room.waitFor();
      if (how === 'click') await room.click(); else await page.keyboard.press('Enter');
      await question.waitFor();
      await input.waitFor({ state: 'detached' });
      assert.equal(await at(), '/knowledge', how);
      await question.getByRole('button', { name: 'Stay' }).click();
      assert.equal(await at(), '/knowledge');
    }
    // A command that goes somewhere asks too. After the yes it goes where it was going.
    await find('/calendar');
    await page.getByText('Go to Calendar', { exact: true }).click();
    await question.getByRole('button', { name: 'Leave' }).click();
    await page.waitForFunction(() => location.pathname === '/calendar');

    // With nothing to lose nobody is asked.
    await changed(false);
    await page.getByText('All saved').waitFor();
    await find('press');
    await page.getByText('press-room').first().click();
    await page.waitForFunction(() => location.search === '?space=s-press');
    assert.equal(await question.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
