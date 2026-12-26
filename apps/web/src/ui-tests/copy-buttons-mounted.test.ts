import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Copy buttons with and without the browser's clipboard, mounted in Chromium. A plain http address has none; the page
// at 127.0.0.1 has one. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const PLAIN = 'http://deft.example.test', LOCAL = 'http://127.0.0.1';

let browser: any, script = '';
before(async () => {
  const from = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const out = await build({
    stdin: {
      contents: `import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AgentBridgeSetup } from ${from('components/agent-bridge-setup.tsx')};
import { CopyByHand } from ${from('components/copy-by-hand.tsx')};
import { AppDialog, AppMenu } from ${from('components/overlay-primitives.tsx')};
import { copyOrShow } from ${from('lib/copy-text.ts')};
import { useRouter } from 'next/navigation';
function App() {
  const [button, setButton] = useState(true), [dialog, setDialog] = useState(false), [menu, setMenu] = useState(null);
  const router = useRouter();
  window.go = (to) => router.push(to);
  window.dropButton = () => setButton(false);
  return <>
    {button && <button onClick={async () => { window.said = await copyOrShow('first line\\nsecond line'); }}>Copy</button>}
    <button onClick={(event) => setMenu(event.currentTarget)}>Options</button>
    <AppMenu open={!!menu} onClose={() => setMenu(null)} anchorRef={{ current: menu }} ariaLabel="Options" items={[{ label: 'Copy link', onSelect: () => { void copyOrShow('the link'); } }]} />
    <button onClick={() => setDialog(true)}>Open</button>
    <AppDialog open={dialog} onClose={() => setDialog(false)} title="Receipt"><button onClick={() => { void copyOrShow('in a dialog'); }}>Copy receipt</button></AppDialog>
    <AgentBridgeSetup agent={{ name: 'Claude (Mei)', slug: 'claude-mei', kind: 'claude_code', mcpUrl: 'http://deft.example.test/api/mcp/v1', channelUrl: 'http://deft.example.test/api/agent-channel/v1' }} keys={{ mcp: 'made-up-mcp', channel: 'made-up-channel' }} file="bridge.tgz" />
    <textarea aria-label="Paste here" />
    <CopyByHand />
  </>;
}
createRoot(document.getElementById('root')).render(<App />);`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src'), '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'), 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(LOCAL) },
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
afterEach(async () => { for (const context of browser?.contexts() ?? []) await context.close(); });
after(async () => { await browser?.close(); });

async function mount(origin: string, refuse = false) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(8000);
  await tab.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await tab.goto(`${origin}/page`);
  if (refuse) await tab.evaluate(`document.execCommand = () => false; Object.defineProperty(navigator, 'clipboard', { value: undefined });`);
  await tab.evaluate(() => { (window as any).__deftLiveUser = true; });
  await tab.addScriptTag({ content: script });
  await tab.getByRole('button', { name: 'Copy', exact: true }).waitFor();
  return tab;
}
const pasted = async (tab: any) => {
  const field = tab.getByLabel('Paste here');
  await field.fill('');
  await field.press('Control+v');
  return field.inputValue();
};
const byHand = (tab: any) => tab.getByRole('dialog', { name: 'Couldn’t copy' });
const selected = (tab: any) => tab.evaluate(() => {
  const field = document.activeElement as HTMLTextAreaElement;
  return field.value.slice(field.selectionStart, field.selectionEnd);
});

for (const [origin, has] of [[PLAIN, false], [LOCAL, true]] as const) test(`a Copy button copies ${has ? 'with' : 'without'} the clipboard of the browser`, async () => {
  const tab = await mount(origin);
  assert.equal(await tab.evaluate(() => !!navigator.clipboard), has);
  if (has) await browser.contexts()[0].grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const button = tab.getByRole('button', { name: 'Copy', exact: true });
  await button.click();
  await tab.waitForFunction(() => (window as any).said === true);
  assert.ok(await button.evaluate((element: Element) => element === document.activeElement), 'focus stays on the button');
  assert.equal(await pasted(tab), 'first line\nsecond line');
  await tab.getByRole('button', { name: 'Open' }).click();
  await tab.getByRole('button', { name: 'Copy receipt' }).click();
  await tab.keyboard.press('Escape');
  assert.equal(await pasted(tab), 'in a dialog');
  await tab.getByRole('button', { name: 'Options' }).click();
  await tab.getByRole('menuitem', { name: 'Copy link' }).click();
  assert.equal(await pasted(tab), 'the link');
  assert.equal(await byHand(tab).count(), 0);
});

test('a clipboard that refuses falls back to the text field', async () => {
  const tab = await mount(LOCAL);
  await tab.evaluate(`navigator.clipboard.writeText = async () => { throw new Error('refused'); }`);
  await tab.getByRole('button', { name: 'Copy', exact: true }).click();
  await tab.waitForFunction(() => (window as any).said === true);
  assert.equal(await byHand(tab).count(), 0);
});

test('a copy the browser refuses says so and shows the text, selected', async () => {
  const tab = await mount(PLAIN, true);
  const button = tab.getByRole('button', { name: 'Copy', exact: true });
  await button.click();
  await byHand(tab).waitFor();
  await tab.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  assert.equal(await selected(tab), 'first line\nsecond line');
  await tab.keyboard.press('Escape');
  await byHand(tab).waitFor({ state: 'detached' });
  await tab.waitForFunction(() => document.activeElement?.textContent === 'Copy');

  // From a menu, which closes itself, and from a dialog, which stays.
  await tab.getByRole('button', { name: 'Options' }).click();
  await tab.getByRole('menuitem', { name: 'Copy link' }).click();
  await byHand(tab).waitFor();
  await tab.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  assert.equal(await selected(tab), 'the link');
  await byHand(tab).getByRole('button', { name: 'Close' }).click();
  await tab.getByRole('button', { name: 'Open' }).click();
  await tab.getByRole('button', { name: 'Copy receipt' }).click();
  await byHand(tab).waitFor();
  await tab.keyboard.press('Escape');
  await byHand(tab).waitFor({ state: 'detached' });
  assert.equal(await tab.getByRole('dialog', { name: 'Receipt' }).count(), 1);
});

test('the shown text goes with its page, its person and its button', async () => {
  const tab = await mount(PLAIN, true);
  for (const end of ["go('/other')", '__deftSignOut()', 'dropButton()']) {
    await tab.getByRole('button', { name: 'Copy', exact: true }).click();
    await byHand(tab).waitFor();
    await tab.evaluate(`window.${end}`);
    await byHand(tab).waitFor({ state: 'detached' });
  }
});

test('the setup code of an own agent is on the page, to select, and its button copies it', async () => {
  const tab = await mount(PLAIN);
  const field = tab.getByLabel('Setup code', { exact: true });
  const code = await field.inputValue();
  await field.focus();
  assert.equal(await selected(tab), code);
  await tab.getByRole('button', { name: 'Copy setup code' }).click();
  await tab.getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await pasted(tab), code);
});

test('every Copy button uses the shared helper', () => {
  const files = execFileSync('git', ['grep', '--untracked', '-lE', 'clipboard[?]?[.]writeText', '--', 'src'], { cwd: web, encoding: 'utf8' }).trim().split('\n');
  // The sheet copies cells with their formulas itself.
  assert.deepEqual(files.filter((file) => !/\.test\.tsx?$|\/sheets\/|sheet-clipboard/.test(file)), ['src/lib/copy-text.ts']);
});
