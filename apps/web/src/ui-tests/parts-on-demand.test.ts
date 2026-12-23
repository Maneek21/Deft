/** Parts of the app fetched when first needed: what the first load leaves out, and what a person sees while a part is on its way or missing. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

const common = {
  bundle: true, write: false, platform: 'browser', format: 'esm', splitting: true, outdir: '/out', jsx: 'automatic', logLevel: 'silent',
  define: { 'process.env.NODE_ENV': '"test"' }, alias: { '@': path.join(web, 'src') }, absWorkingDir: web,
};

/** Every file a page's first load holds: what is imported, not what is fetched later. */
async function firstLoad(entry: string): Promise<string[]> {
  const { metafile } = await build({
    ...common, stdin: { resolveDir: web, contents: `export * from ${JSON.stringify(`./src/${entry}`)};` }, metafile: true, external: ['next/*', 'events', 'buffer', 'util', 'stream'],
  });
  const seen = new Set<string>(['<stdin>']);
  for (const file of seen) {
    for (const used of metafile.inputs[file]?.imports ?? []) if (!used.external && used.kind !== 'dynamic-import') seen.add(used.path);
  }
  return [...seen];
}

test('the shell of every signed-in page holds no text editor, call connection, approval card or Apps check', async () => {
  const files = await firstLoad('app/(app)/layout.tsx');
  assert.ok(files.some((file) => file.endsWith('components/huddle-ring-toast.tsx')), 'a ringing call shows at once');
  for (const part of ['/@tiptap/', '/prosemirror-', '/simple-peer/', 'components/huddle-overlay.tsx', 'components/notification-panel.tsx', 'components/agent-action-card.tsx', 'src/lib/apps.ts', 'packages/app-kit/']) {
    assert.deepEqual(files.filter((file) => file.includes(part)), [], part);
  }
});

let browser: any;
let files: Map<string, string>;
before(async () => {
  const result = await build({
    ...common,
    stdin: { resolveDir: web, sourcefile: 'page.tsx', loader: 'tsx', contents: `
      import { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { AuthContext } from './src/lib/auth-context';
      import { Toasts } from './src/components/toast';
      import { AppDialog } from './src/components/overlay-primitives';
      import { partOnDemand } from './src/lib/load-part';
      const Window = ({ onClose }) => <AppDialog open onClose={onClose} title="A part"><input aria-label="Name" /></AppDialog>;
      window.asked = 0;
      const fetchPart = () => { window.asked += 1; return new Promise((resolve, reject) => { window.arrive = () => resolve(Window); window.fail = () => reject(new Error('gone')); }); };
      const Dialog = partOnDemand(fetchPart);
      const Tab = partOnDemand(() => Promise.reject(new Error('gone')), <p>Loading the tab</p>);
      function Page() {
        const [open, setOpen] = useState(false);
        const [tab, setTab] = useState(false);
        return <><button onClick={() => setOpen(true)}>Open</button><button onClick={() => setTab(true)}>Tab</button>
          {open && <Dialog onClose={() => setOpen(false)} />}{tab && <Tab />}<Toasts /></>;
      }
      createRoot(document.getElementById('root')).render(<AuthContext.Provider value={{ user: { id: 'nadia' } }}><Page /></AuthContext.Provider>);` },
  });
  files = new Map(result.outputFiles.map((file: any) => [path.basename(file.path), file.text]));
  browser = await chromium.launch({ headless: true });
});
after(() => browser?.close());

async function open() {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.addInitScript('window.__name = (fn) => fn; window.process = { env: { NODE_ENV: "test" } };');
  await page.route('**/*', async (route: any) => {
    const name = path.basename(new URL(route.request().url()).pathname);
    if (!name) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body><div id="root"></div><script type="module" src="/stdin.js"></script>' });
    const body = files.get(name);
    return body ? route.fulfill({ contentType: 'text/javascript', body }) : route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://127.0.0.1/');
  await page.getByRole('button', { name: 'Open' }).waitFor();
  return { page };
}

test('a dialog on its way shows nothing; once there it takes the focus, and Escape gives it back', async () => {
  const { page } = await open();
  const button = page.getByRole('button', { name: 'Open' });
  await button.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).asked === 1);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.evaluate(() => (window as any).arrive());
  await page.getByRole('dialog', { name: 'A part' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.closest('[role=dialog]'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent === 'Open');
  // The second time it is there before the next frame is over.
  assert.equal(await page.evaluate(async () => {
    (document.activeElement as HTMLElement).click();
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
    return document.querySelectorAll('[role=dialog]').length;
  }), 1);
  assert.equal(await page.evaluate(() => (window as any).asked), 1);
  await page.close();
});

test('Escape while a dialog is on its way means it does not open', async () => {
  const { page } = await open();
  await page.getByRole('button', { name: 'Open' }).click();
  await page.waitForFunction(() => (window as any).asked === 1);
  await page.keyboard.press('Escape');
  await page.evaluate(async () => { (window as any).arrive(); await new Promise((resolve) => setTimeout(resolve, 50)); });
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.close();
});

test('a dialog that cannot be fetched says so once, offers to reload, and its button works again', async () => {
  const { page } = await open();
  const button = page.getByRole('button', { name: 'Open' });
  for (const asked of [1, 3]) {
    await button.click();
    await page.waitForFunction((n: number) => (window as any).asked === n, asked);
    await page.evaluate(() => (window as any).fail());
    await page.waitForFunction((n: number) => (window as any).asked === n, asked + 1);
    await page.evaluate(() => (window as any).fail());
    await page.getByRole('alert').getByText('reload the page').waitFor();
    assert.equal(await page.getByRole('alert').count(), 1);
  }
  await button.click();
  await page.waitForFunction(() => (window as any).asked === 5);
  await page.evaluate(() => (window as any).arrive());
  await page.getByRole('dialog', { name: 'A part' }).waitFor();
  await page.keyboard.press('Escape');
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Reload' }).click()]);
  await page.close();
});

test('a tab that cannot be fetched says so in its own place', async () => {
  const { page } = await open();
  await page.getByRole('button', { name: 'Tab', exact: true }).click();
  await page.getByText('Loading the tab').waitFor();
  await page.getByRole('alert').getByRole('button', { name: 'Reload' }).waitFor();
  assert.equal(await page.getByText('Loading the tab').count(), 0);
  await page.close();
});
