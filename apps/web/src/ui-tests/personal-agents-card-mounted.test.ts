import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// The card for a person's own Claude and Codex, and the switch of the workspace, mounted in Chromium with the network
// replaced. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

let browser: any;
let script = '';
before(async () => {
  const from = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const out = await build({
    stdin: {
      contents: `import { createElement, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatContext } from ${from('lib/chat-context.tsx')};
import { PersonalAgentsCard } from ${from('components/personal-agents-card.tsx')};
import { PersonalAgentsSwitch } from ${from('components/personal-agents-switch.tsx')};
function App() {
  const chat = useContext(ChatContext);
  return createElement(ChatContext.Provider, { value: { ...chat, openDmWith: async (id) => { window.dm = id; return true; } } },
    createElement(window.which === 'switch' ? PersonalAgentsSwitch : PersonalAgentsCard));
}
createRoot(document.getElementById('root')).render(createElement(App));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src'), 'lucide-react': require.resolve('lucide-react') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"', 'process.env.NEXT_PUBLIC_AGENT_BRIDGE_FILE': '"bridge.tgz"' },
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
afterEach(async () => { for (const context of browser?.contexts() ?? []) await context.close(); });
after(async () => { await browser?.close(); });

const claude = (over: object = {}) => ({
  id: 'a1', user_id: 'u1', name: 'Claude (Mei)', slug: 'claude-mei', program: 'claude', is_active: true, paused_by_admin: false,
  status: { state: 'setup_required', title: 'Claude (Mei) is not connected', detail: 'Follow the setup steps.' }, daily_action_count: 0, max_daily_actions: 50, ...over,
});
const ready = { state: 'ready', title: 'Claude (Mei) is connected', detail: '' };
const view = (over: object = {}) => ({
  enabled: true, can_connect: true, can_change_setting: false, programs: [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }],
  agents: [], mcp_url: 'http://127.0.0.1/api/mcp/v1', channel_url: 'http://127.0.0.1/api/agent-channel/v1', ...over,
});

type Server = { view: any; list?: number; calls: Array<[string, string, unknown]>; answer?: (method: string, path: string) => { status: number; body: unknown } | undefined };
async function mount(server: Server, which = 'card') {
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
  tab.setDefaultTimeout(8000);
  await tab.route('**/*', async (route: any) => {
    const { pathname } = new URL(route.request().url()), method = route.request().method();
    if (pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (method !== 'GET') server.calls.push([method, pathname, route.request().postDataJSON()]);
    const said = server.answer?.(method, pathname) ?? { status: server.list ?? 200, body: method === 'GET' ? server.view : {} };
    return route.fulfill({ status: said.status, contentType: 'application/json', body: JSON.stringify(said.body) });
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate((name: string) => { (window as any).which = name; }, which);
  await tab.addScriptTag({ content: script });
  return tab;
}

test('connect gives a code and a command, moves the keyboard to the code, and offers a hello once it runs', async () => {
  const server: Server = { view: view(), calls: [] };
  server.answer = (method, pathname) => {
    if (method !== 'POST' || pathname !== '/api/personal-agents') return undefined;
    server.view = view({ agents: [claude()] });
    return { status: 201, body: { agent: claude(), keys: { mcp: 'm', channel: 'c' } } };
  };
  const tab = await mount(server);
  await tab.getByRole('button', { name: 'Connect Claude' }).click();
  const copy = tab.getByRole('button', { name: 'Copy setup code' });
  await copy.waitFor();
  await tab.waitForFunction(() => document.activeElement?.textContent?.includes('Copy setup code'));
  assert.deepEqual(server.calls, [['POST', '/api/personal-agents', { program: 'claude' }]]);
  assert.match(await tab.locator('code').first().innerText(), /bridge\.tgz --claude-code --agent claude-mei@127\.0\.0\.1$/);
  assert.equal(await tab.getByRole('button', { name: 'Say hello' }).count(), 0);
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= 390));
  server.view = view({ agents: [claude({ status: ready })] });
  await tab.getByRole('button', { name: 'Say hello' }).click();
  assert.equal(await tab.evaluate(() => (window as any).dm), 'u1');
});

test('its owner removes it after a question; an admin’s pause leaves nothing to press', async () => {
  const server: Server = { view: view({ agents: [claude({ status: ready })] }), calls: [] };
  const tab = await mount(server);
  await tab.getByRole('button', { name: 'Remove Claude' }).click();
  assert.equal(server.calls.length, 0);
  await tab.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await tab.waitForFunction(() => !document.querySelector('[role=dialog]'));
  assert.deepEqual(server.calls.map(([method, pathname]) => [method, pathname]), [['DELETE', '/api/agent-employees/a1']]);

  const paused = await mount({ view: view({ agents: [claude({ is_active: false, paused_by_admin: true, status: { state: 'paused', title: '', detail: '' } })] }), calls: [] });
  await paused.getByText('An owner or admin paused it. Ask them to resume it.').waitFor();
  assert.equal(await paused.getByRole('button', { name: /Resume|Remove|Say hello/ }).count(), 0);
});

test('off, a guest, a failed read and a refusal each say so', async () => {
  const off = await mount({ view: view({ enabled: false }), calls: [] });
  await off.getByText('Personal agents are off in this workspace. An owner or admin can turn them on.').waitFor();
  assert.equal(await off.getByRole('button').count(), 0);

  const guest = await mount({ view: view({ can_connect: false }), calls: [] });
  await guest.waitForFunction(() => !document.getElementById('root')!.textContent);

  const server: Server = { view: view(), list: 500, calls: [] };
  const failed = await mount(server);
  await failed.getByText('Could not load your own Claude and Codex.').waitFor();
  server.list = 200;
  await failed.getByRole('button', { name: 'Try again' }).click();
  server.answer = (method) => (method === 'POST' ? { status: 409, body: { error: 'You have already connected your Codex.' } } : undefined);
  await failed.getByRole('button', { name: 'Connect Codex' }).click();
  await failed.getByRole('alert').filter({ hasText: 'You have already connected your Codex.' }).waitFor();
});

test('the switch asks before off, not before on', async () => {
  const server: Server = { view: { enabled: true }, calls: [] };
  const tab = await mount(server, 'switch');
  const control = tab.getByRole('switch', { name: 'Personal agents' });
  await control.click();
  assert.equal(server.calls.length, 0);
  await tab.getByRole('button', { name: 'Turn off' }).click();
  await tab.waitForFunction(() => document.querySelector('[role=switch]')?.getAttribute('aria-checked') === 'false');
  await control.click();
  await tab.waitForFunction(() => document.querySelector('[role=switch]')?.getAttribute('aria-checked') === 'true');
  assert.deepEqual(server.calls, [['PUT', '/api/personal-agents/setting', { enabled: false }], ['PUT', '/api/personal-agents/setting', { enabled: true }]]);
});

test('when old requests could not all be cancelled the switch stays off and says to try again', async () => {
  const words = 'Personal agents are still off: their old requests could not all be cancelled. Try again.';
  const server: Server = { view: { enabled: false }, calls: [], answer: (method) => (method === 'PUT' ? { status: 503, body: { error: words, code: 'TRY_AGAIN' } } : undefined) };
  const tab = await mount(server, 'switch');
  const control = tab.getByRole('switch', { name: 'Personal agents' });
  await control.click();
  await tab.getByRole('alert').filter({ hasText: words }).waitFor();
  assert.equal(await control.getAttribute('aria-checked'), 'false');
  server.answer = undefined;
  await control.click();
  await tab.waitForFunction(() => document.querySelector('[role=switch]')?.getAttribute('aria-checked') === 'true');
  assert.equal(await tab.getByRole('alert').count(), 0);
});

test('when somebody switched them off meanwhile the switch shows off and says so', async () => {
  const words = 'Personal agents were switched off meanwhile, so they stay off.';
  const tab = await mount({ view: { enabled: false }, calls: [], answer: (method) => (method === 'PUT' ? { status: 409, body: { error: words, code: 'SWITCHED_OFF' } } : undefined) }, 'switch');
  const control = tab.getByRole('switch', { name: 'Personal agents' });
  await control.click();
  await tab.getByRole('alert').filter({ hasText: words }).waitFor();
  assert.deepEqual([await control.getAttribute('aria-checked'), await control.isEnabled()], ['false', true]);
});

test('a long name without a space wraps inside the card on a phone', async () => {
  const name = `Claude (${'W'.repeat(60)})`;
  const tab = await mount({ view: view({ agents: [claude({ name, status: { ...ready, title: `${name} is connected` } })] }), calls: [] });
  await tab.addStyleTag({ content: await appStyles(['src/components/personal-agents-card.tsx', 'src/components/agent-bridge-setup.tsx']) });
  await tab.getByRole('button', { name: 'Say hello' }).waitFor();
  assert.deepEqual(await tab.evaluate(() => {
    const card = document.querySelector('[data-personal-agents]')!;
    const edge = card.getBoundingClientRect().right;
    return [...card.querySelectorAll('p, span')].filter((each) => {
      const text = document.createRange();
      text.selectNodeContents(each);
      return text.getBoundingClientRect().right > edge;
    }).map((each) => each.textContent);
  }), []);
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= 390));
});
