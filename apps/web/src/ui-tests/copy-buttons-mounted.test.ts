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
import { CopyOnce } from ${from('components/copy-once.tsx')};
import { CopyByHand } from ${from('components/copy-by-hand.tsx')};
import { AppDialog, AppMenu } from ${from('components/overlay-primitives.tsx')};
import { copyOrShow, dropCopyByHand } from ${from('lib/copy-text.ts')};
import { clearSessionLocalData } from ${from('lib/session-local-data.ts')};
import { useRouter } from 'next/navigation';
function App() {
  const [button, setButton] = useState(true), [sheet, setSheet] = useState(true), [connected, setConnected] = useState(true), [secret, setSecret] = useState(false), [dialog, setDialog] = useState(false), [menu, setMenu] = useState(null);
  const router = useRouter();
  window.copy = copyOrShow;
  window.openSheet = () => setSheet(true);
  window.showSecret = () => setSecret(true);
  window.go = (to) => router.push(to);
  window.dropButton = () => setButton(false);
  window.dropAccess = dropCopyByHand;
  window.endSession = clearSessionLocalData;
  // As lib/auth-context.tsx does while the connection is interrupted: nothing of the app is on the screen.
  window.setConnected = setConnected;
  if (!connected) return <p>Reconnecting to Deft</p>;
  // The button goes in the moment the text is shown, and nothing else on the page changes after that.
  window.dropAtOnce = () => { window.MutationObserver = class { observe() { [...document.querySelectorAll('button')].find((one) => one.textContent === 'Copy')?.remove(); } disconnect() {} }; };
  return <>
    {button && <button onClick={async () => { window.said = await copyOrShow('first line\\nsecond line'); }}>Copy</button>}
    {button && <button onMouseDown={(event) => event.preventDefault()} onClick={() => { void copyOrShow('without focus'); }}>Copy unfocused</button>}
    {sheet && <button data-closes-itself="" onClick={() => { void copyOrShow('from a sheet'); setSheet(false); }}>Copy and close</button>}
    {sheet && <button onClick={() => { void copyOrShow('given up'); setSheet(false); }}>Copy and go</button>}
    {secret && <CopyOnce label="Secret" value="made-up-secret" />}
    <input aria-label="Word" defaultValue="one two three" /><p id="words">Some words to select</p>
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
/** Presses what copies `text`, and waits until the browser's clipboard has it: it writes a moment after the press. */
const copies = async (tab: any, button: any, text: string) => {
  await button.click();
  if (await tab.evaluate(() => !!navigator.clipboard)) await tab.waitForFunction(async (wanted: string) => await navigator.clipboard.readText() === wanted, text);
};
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
  await copies(tab, tab.getByRole('button', { name: 'Copy receipt' }), 'in a dialog');
  await tab.keyboard.press('Escape');
  assert.equal(await pasted(tab), 'in a dialog');
  await tab.getByRole('button', { name: 'Options' }).click();
  await copies(tab, tab.getByRole('menuitem', { name: 'Copy link' }), 'the link');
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

/** What ends the place that a text was copied from while its button, or the menu it was chosen in, may stay. */
const ENDS = ["go('/page?space=room-b')", "go('/page?task=FEST-4')", "go('/page?slug=paper')", 'endSession()', 'dropAccess()', 'setConnected(false)'];
const copyLink = async (tab: any) => {
  await tab.getByRole('button', { name: 'Options' }).click();
  await tab.getByRole('menuitem', { name: 'Copy link' }).click();
};

test('the shown text goes with the room, task or page of the address, the access to it, the session, and the connection', async () => {
  const tab = await mount(PLAIN, true);
  for (const end of ENDS) {
    await copyLink(tab);
    await byHand(tab).waitFor();
    await tab.evaluate(`window.${end}`);
    await byHand(tab).waitFor({ state: 'detached' });
  }
  await tab.evaluate('window.setConnected(true)');
  await tab.getByRole('button', { name: 'Options' }).waitFor();
  await settled(tab);
  assert.equal(await byHand(tab).count(), 0, 'nor does it come back');
  // Something else in the address is no other place.
  await copyLink(tab);
  await byHand(tab).waitFor();
  await tab.evaluate("window.go('/page?slug=paper&view=board')");
  await settled(tab);
  assert.equal(await byHand(tab).count(), 1);
});

test('the shown text goes also when its button went before anything watched it', async () => {
  const tab = await mount(PLAIN, true);
  await tab.evaluate('window.dropAtOnce()');
  await tab.getByRole('button', { name: 'Copy', exact: true }).click();
  await tab.getByRole('button', { name: 'Copy', exact: true }).waitFor({ state: 'detached' });
  await settled(tab);
  assert.equal(await byHand(tab).count(), 0);
});

/** The browser answers a copy only when the test lets it: `window.refuse()` or `window.allow()`. */
const late = (tab: any) => tab.evaluate(`document.execCommand = () => false; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
  writeText: () => new Promise((resolve, reject) => { window.asked = (window.asked ?? 0) + 1; window.allow = resolve; window.refuse = () => reject(new Error('refused')); }) } });`);
const settled = (tab: any) => tab.evaluate(() => new Promise<void>((resolve) => { setTimeout(() => requestAnimationFrame(() => resolve()), 50); }));

test('a late refusal shows the text only while its page, its person and its button are there', async () => {
  for (const end of ["go('/other')", '__deftSignOut()', 'dropButton()']) {
    const tab = await mount(PLAIN);
    await late(tab);
    await tab.getByRole('button', { name: 'Copy', exact: true }).click();
    await tab.evaluate(`window.${end}`);
    await settled(tab);
    await tab.evaluate('window.refuse()');
    await settled(tab);
    assert.equal(await byHand(tab).count(), 0, end);
    await tab.close();
  }
  for (const end of ENDS) {
    const tab = await mount(PLAIN);
    await late(tab);
    await copyLink(tab);
    await tab.evaluate(`window.${end}`);
    await settled(tab);
    await tab.evaluate('window.refuse()');
    await settled(tab);
    assert.equal(await byHand(tab).count(), 0, end);
    await tab.close();
  }
  const tab = await mount(PLAIN);
  await late(tab);
  // Closed with the press, and not one that says so of itself: given up.
  await tab.getByRole('button', { name: 'Copy and go' }).click();
  await tab.getByRole('button', { name: 'Copy and go' }).waitFor({ state: 'detached' });
  await tab.evaluate('window.refuse()');
  await settled(tab);
  assert.equal(await byHand(tab).count(), 0);
  await tab.evaluate('window.openSheet()');
  // A chosen item is gone by then, in a menu or in a sheet that closes with it.
  for (const [open, name, text] of [['Options', 'Copy link', 'the link'], [null, 'Copy and close', 'from a sheet'], [null, 'Copy', 'first line\nsecond line']] as const) {
    if (open) await tab.getByRole('button', { name: open }).click();
    const item = tab.getByRole(open ? 'menuitem' : 'button', { name, exact: true });
    await item.click();
    if (name !== 'Copy') await item.waitFor({ state: 'detached' });
    await settled(tab);
    await tab.evaluate('window.refuse()');
    await byHand(tab).waitFor();
    assert.equal(await byHand(tab).getByLabel('Text to copy').inputValue(), text);
    await tab.keyboard.press('Escape');
    await byHand(tab).waitFor({ state: 'detached' });
  }
});

test('the text belongs to the pressed button, also one that takes no focus, pressed with the mouse or the keyboard', async () => {
  for (const press of ['mouse', 'keyboard']) {
    const tab = await mount(PLAIN, true);
    await tab.getByLabel('Paste here').focus();
    const button = tab.getByRole('button', { name: press === 'mouse' ? 'Copy unfocused' : 'Copy', exact: true });
    if (press === 'mouse') await button.click(); else await button.press('Enter');
    await byHand(tab).waitFor();
    await tab.evaluate('window.dropButton()');
    await byHand(tab).waitFor({ state: 'detached' });
    await tab.close();
  }
});

test('a secret that was copied once is masked for good, and its button copies nothing more', async () => {
  const tab = await mount(PLAIN);
  await late(tab);
  await tab.evaluate('window.showSecret()');
  const button = tab.locator('label:text-is("Secret") + div button');
  await button.click();
  await button.click({ force: true });
  assert.equal(await tab.evaluate('window.asked'), 1, 'one copy at a time');
  await tab.evaluate('window.allow()');
  await tab.getByRole('button', { name: 'Copied' }).waitFor();
  // Longer than a Copy button elsewhere takes to offer itself again.
  await tab.waitForTimeout(2300);
  await button.click({ force: true });
  await settled(tab);
  assert.equal(await tab.evaluate('window.asked'), 1);
  assert.equal(await tab.getByRole('button', { name: 'Copied' }).isDisabled(), true);
  assert.equal(await tab.evaluate(() => [...document.querySelectorAll('input, textarea')].some((field) => (field as HTMLInputElement).value.includes('made-up-secret'))), false);
});

test('a copy through a text field takes all of it, and gives back the focus and what was selected', async () => {
  const tab = await mount(PLAIN);
  await tab.evaluate(`document.execCommand = () => {
    const field = document.activeElement;
    window.field = { size: getComputedStyle(field).fontSize, text: field.value.slice(field.selectionStart, field.selectionEnd), scrolled: scrollY };
    return true;
  }; document.body.style.paddingTop = '3000px'; scrollTo(0, 2500);`);
  const top = await tab.evaluate(() => scrollY);
  const word = tab.getByLabel('Word');
  await word.evaluate((field: HTMLInputElement) => { field.focus({ preventScroll: true }); field.setSelectionRange(4, 7, 'backward'); });
  await tab.evaluate(`window.copy('all\\nof it')`);
  assert.deepEqual(await tab.evaluate('window.field'), { size: '16px', text: 'all\nof it', scrolled: top });
  assert.deepEqual(await word.evaluate((field: HTMLInputElement) => [document.activeElement === field, field.selectionStart, field.selectionEnd, field.selectionDirection]), [true, 4, 7, 'backward']);
  assert.equal(await tab.evaluate(() => scrollY), top);
  // Words of the page.
  await tab.evaluate(() => {
    (document.activeElement as HTMLElement).blur();
    const words = document.getElementById('words')!.firstChild!;
    getSelection()!.setBaseAndExtent(words, 10, words, 5);
  });
  await tab.evaluate(`window.copy('again')`);
  assert.deepEqual(await tab.evaluate(() => [String(getSelection()), getSelection()!.anchorOffset, getSelection()!.focusOffset]), ['words', 10, 5]);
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
  const files = execFileSync('git', ['grep', '--untracked', '-lE', 'clipboard[?]?[.]write', '--', 'src'], { cwd: web, encoding: 'utf8' }).trim().split('\n');
  // The sheet copies cells with their formulas itself. A shared record asks for its reference first, and then uses the helper.
  assert.deepEqual(files.filter((file) => !/\.test\.tsx?$|\/sheets\/|sheet-clipboard/.test(file)), ['src/components/apps/private-resource-sharing.tsx', 'src/lib/copy-text.ts']);
});
