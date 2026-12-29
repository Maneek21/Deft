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
import { AppBottomSheet, AppDialog } from '@/components/overlay-primitives';
import { useLeaveQuestion } from '@/lib/use-leave-question';
localStorage.setItem('deft-access-token', 'mounted-test-token');
window.__setChanged = {};
function Screen({ name }) {
  const [changed, setChanged] = useState(false);
  const [leaving, setLeaving] = useState(null);
  // A new function each time, as a screen may give one.
  const letLeave = useLeaveQuestion(changed, (leave) => setLeaving(() => leave));
  useEffect(() => { window.__setChanged[name] = setChanged; }, [name]);
  return createElement('div', null, createElement('p', null, name + (changed ? ' not saved yet' : ' all saved')),
    leaving && createElement('div', { role: 'dialog', 'aria-label': 'Leave ' + name + ' without saving?' },
      createElement('button', { onClick: () => { letLeave(); setChanged(false); setLeaving(null); leaving(); } }, 'Leave'),
      createElement('button', { onClick: () => setLeaving(null) }, 'Stay')));
}
function Window() {
  const [open, setOpen] = useState(null);
  useEffect(() => { window.__openWindow = setOpen; }, []);
  if (open === 'other window') return createElement('div', { role: 'dialog', 'aria-modal': true }, createElement('input', { 'aria-label': 'Its field' }));
  const props = { open: open !== null, title: 'A window', onClose: () => setOpen(null) };
  return open && createElement(open === 'window' ? AppDialog : AppBottomSheet, { ...props, mobileOnly: open === 'sheet for phones' }, createElement('input', { 'aria-label': 'Its field' }));
}
createRoot(document.getElementById('root')).render(createElement('div', null, createElement(Screen, { name: 'Page' }), createElement(Screen, { name: 'Event' }), createElement(Window), createElement(CommandPalette)));`;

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

const onKnowledge = async (run: (on: { page: any; at: () => Promise<string>; input: any; question: (name?: string) => any; changed: (name: string, now: boolean) => Promise<void>; find: (words: string) => Promise<void> }) => Promise<void>) => {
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
    await page.getByText('Page all saved').waitFor();
    const input = page.getByPlaceholder('Search anything...');
    await run({ page, input,
      at: () => page.evaluate(() => location.pathname + location.search),
      question: (name = 'Page') => page.getByRole('dialog', { name: `Leave ${name} without saving?` }),
      changed: async (name, now) => {
        await page.evaluate(([one, value]: [string, boolean]) => (window as any).__setChanged[one](value), [name, now]);
        await page.getByText(`${name} ${now ? 'not saved yet' : 'all saved'}`).waitFor();
      },
      find: async (words) => {
        await page.evaluate(() => document.dispatchEvent(new Event('deft:open-command-palette')));
        await input.fill(words);
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
};

test('Quick Find asks before it leaves something that is not saved, by a click and by Enter', async () => {
  await onKnowledge(async ({ page, at, input, question: ask, changed, find }) => {
    const question = ask();
    await changed('Page', true);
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
    await page.getByText('Page all saved').waitFor();
    await find('press');
    await page.getByText('press-room').first().click();
    await page.waitForFunction(() => location.search === '?space=s-press');
    assert.equal(await question.count(), 0);
  });
});

test('with two things that are not saved Quick Find asks about each, the one opened last first', async () => {
  await onKnowledge(async ({ page, at, question, changed, find }) => {
    await changed('Page', true);
    await changed('Event', true);
    const goToCalendar = async () => {
      await find('/calendar');
      await page.getByText('Go to Calendar', { exact: true }).click();
    };
    await goToCalendar();
    await question('Event').getByRole('button', { name: 'Stay' }).click();
    assert.equal(await question().count(), 0);
    await goToCalendar();
    await question('Event').getByRole('button', { name: 'Leave' }).click();
    await question().getByRole('button', { name: 'Stay' }).click();
    assert.equal(await at(), '/knowledge');
    await page.getByText('Page not saved yet').waitFor();
    await goToCalendar();
    await question().getByRole('button', { name: 'Leave' }).click();
    await page.waitForFunction(() => location.pathname === '/calendar');
  });
});

test('what was typed on another screen while the question was open is asked about too', async () => {
  await onKnowledge(async ({ page, at, question, changed, find }) => {
    await changed('Page', true);
    await find('/calendar');
    await page.getByText('Go to Calendar', { exact: true }).click();
    await question().waitFor();
    await changed('Event', true);
    await question().getByRole('button', { name: 'Leave' }).click();
    await question('Event').waitFor();
    assert.equal(await at(), '/knowledge');
    await question('Event').getByRole('button', { name: 'Leave' }).click();
    await page.waitForFunction(() => location.pathname === '/calendar');
  });
});

test('Quick Find asks nothing when it goes to where the person is already', async () => {
  await onKnowledge(async ({ page, at, input, question, changed, find }) => {
    const goToRoom = async () => {
      await find('press');
      await page.getByText('press-room').first().click();
      await input.waitFor({ state: 'detached' });
    };
    await goToRoom();
    await page.waitForFunction(() => location.search === '?space=s-press');
    await changed('Page', true);
    await goToRoom();
    assert.equal(await question().count(), 0);
    assert.equal(await at(), '/chat?space=s-press');
    await page.getByText('Page not saved yet').waitFor();
  });
});

test('Ctrl+K opens Quick Find over a sheet, but not behind a window', async () => {
  await onKnowledge(async ({ page, input }) => {
    const field = page.getByLabel('Its field');
    for (const own of ['window', 'other window']) {
      await page.evaluate((next: string) => (window as any).__openWindow(next), own);
      // Both have such a field: the one of the window before may still be there for a moment.
      await page.getByRole('dialog', { name: 'A window' }).waitFor({ state: own === 'window' ? 'visible' : 'detached' });
      await field.focus();
      await page.keyboard.press('Control+k');
      await page.keyboard.type('press');
      assert.equal(await field.inputValue(), 'press', own);
      assert.equal(await input.count(), 0, own);
    }
    // A sheet lies below Quick Find, and one for phones is not seen here at all.
    for (const other of [null, 'sheet', 'sheet for phones']) {
      await page.evaluate((next: string | null) => (window as any).__openWindow(next), other);
      if (other === 'sheet') await field.waitFor(); else await field.waitFor({ state: 'hidden' });
      await page.keyboard.press('Control+k');
      await input.fill('press');
      await page.keyboard.press('Control+k');
      await input.waitFor({ state: 'detached' });
    }
  });
});
