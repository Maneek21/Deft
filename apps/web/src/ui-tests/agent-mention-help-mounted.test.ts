import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
let browser: import('playwright').Browser;
let css: string, bundle: string;

before(async () => {
  css = await appStyles(['src/components/rich-composer.tsx', 'src/components/editor/native-mention-popup.tsx',
    'src/components/agent-mention-help.tsx']);
  const result = await build({
    stdin: { loader: 'tsx', resolveDir: web, contents: `
      import { createRoot } from 'react-dom/client';
      import { RichComposer } from '@/components/rich-composer';
      import { AuthContext } from '@/lib/auth-context';
      import { ChatContext } from '@/lib/chat-context';
      import { api } from '@/lib/api';
      import { nativeMentionsAvailable } from '@/lib/native-mentions';

      localStorage.setItem('deft-access-token', 'picker-test');
      api.get = async (url) => {
        if (url.endsWith('/capabilities')) return Response.json({ enabled: true });
        if (url.startsWith('/api/native-mentions/search?')) {
          await new Promise(resolve => window.finishSearch = resolve);
          return Response.json({ items: window.items });
        }
        return Response.json([]);
      };
      api.post = async () => Response.json({ items: window.items });
      window.addEventListener('deft-native-mention-capability', () => { window.ready = nativeMentionsAvailable(); });
      const orgMembers = [{ kind: 'human', role: 'owner', name: 'Dana' }, ...window.members];
      const root = createRoot(document.getElementById('root'));
      window.showMembers = (orgMembersLoaded) => root.render(
        <AuthContext.Provider value={{user: {role: window.role}}}>
          <ChatContext.Provider value={{orgMembers: orgMembersLoaded ? orgMembers : [], orgMembersLoaded}}>
            <div style={{paddingTop: 320}}>
              <RichComposer spaceId="room" placeholder="Message #general" draftKey={null}
                pendingFiles={[]} onSend={async (_, text) => { window.sent = text; }} />
            </div>
          </ChatContext.Provider>
        </AuthContext.Provider>);
      window.showMembers(window.loaded);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, define: { 'process.env.NODE_ENV': '"test"' },
    alias: { '@': path.join(web, 'src'), 'lucide-react': require.resolve('lucide-react') },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE });
});
after(async () => { await browser?.close(); });

async function open(t: TestContext, role: string, query: string, items: object[] = [], members: object[] = [], loaded = true) {
  const page = await browser.newPage({ viewport: { width: 820, height: 480 } });
  t.after(() => page.close());
  page.setDefaultTimeout(6000);
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://picker.test/chat');
  await page.evaluate(data => { Object.assign(window, data); }, { role, items, members, loaded });
  await page.addScriptTag({ content: bundle });
  await page.waitForFunction(() => (window as any).ready);
  await page.locator('.deft-editor').click();
  await page.keyboard.insertText('@' + query);
  const list = page.getByRole('listbox');
  const help = list.locator('[data-unbound-ai-guidance]');
  await page.waitForFunction(() => typeof (window as any).finishSearch === 'function');
  await list.waitFor();
  assert.equal(await help.count(), 0, 'no guidance while waiting for the search');
  await page.evaluate(() => (window as any).finishSearch());
  await list.getByText('Searching…').waitFor({ state: 'hidden' });
  return { page, list, help };
}

test('native setup help waits for members even when search finishes first', async t => {
  const { page, list, help } = await open(t, 'member', 'chatgpt', [], [], false);
  assert.equal(await help.count(), 0);
  assert.doesNotMatch(await list.innerText(), /isn't connected|Ask a workspace/);
  await page.evaluate(() => (window as any).showMembers(true));
  await help.getByText(/Ask Dana/).waitFor();
  const connected = await open(t, 'owner', 'claude', [
    { ref: { resource_type: 'person', resource_id: 'helper' }, group: 'Agents', state: 'available', label: 'Coding Buddy' },
  ], [{ name: 'Coding Buddy', kind: 'agent', agent_slug: 'claude' }], false);
  assert.equal(await connected.help.count(), 0);
  await connected.page.evaluate(() => (window as any).showMembers(true));
  await connected.list.getByRole('option').getByText('Coding Buddy').waitFor();
  assert.equal(await connected.help.count(), 0);
});

test('native chat shows setup links for an unbound handle and leaves Enter to send', async t => {
  const { page, list, help } = await open(t, 'admin', 'chat');
  assert.equal(await help.count(), 1);
  await page.keyboard.insertText('gpt');
  await list.getByText('Searching…').waitFor();
  assert.equal(await help.count(), 0, 'hide the previous help until the new search finishes');
  await page.evaluate(() => (window as any).finishSearch());
  await help.waitFor();
  assert.match(await list.innerText(), /@chatgpt isn't connected as a workspace agent yet/);
  assert.deepEqual(await help.locator('a').evaluateAll(links => links.map(a => a.getAttribute('href'))),
    ['/settings/mcp-access', '/settings/agent-employees/create']);
  assert.equal(await list.getByRole('option').count(), 0);
  for (const key of ['ArrowUp', 'ArrowDown']) {
    const free = await page.locator('.deft-editor').evaluate((editor, key) =>
      editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })), key);
    assert.ok(free, key + ' is left to the editor');
  }
  if (process.env.DEFT_PICKER_SCREENSHOT) await page.screenshot({ path: process.env.DEFT_PICKER_SCREENSHOT });
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).sent === '@chatgpt');
});

const task = (id: string, label: string) => ({ ref: { resource_type: 'task', resource_id: id }, group: 'Tasks', state: 'available', label });
test('other references keep their arrow and Enter behavior alongside the help', async t => {
  const { page, list, help } = await open(t, 'member', 'codex', [task('one', 'Codex'), task('two', 'Codex guide')]);
  assert.match(await list.innerText(), /Ask Dana/);
  assert.equal(await help.locator('a').count(), 1);
  await page.keyboard.press('ArrowDown');
  assert.equal(await list.locator('[aria-selected=true]').innerText(), 'Codex guide');
  await page.keyboard.press('Enter');
  await page.locator('.deft-editor').getByText('Codex guide').waitFor();
  assert.equal(await page.evaluate(() => (window as any).sent), undefined);
});

test('a guest gets only personal settings, even if a different agent matches the search', async t => {
  const { list, help } = await open(t, 'guest', 'claude', [
    { ref: { resource_type: 'person', resource_id: 'helper' }, group: 'Agents', state: 'available', label: 'Claude support' },
  ]);
  assert.match(await list.innerText(), /@claude isn't connected/);
  assert.equal(await help.locator('a').getAttribute('href'), '/settings/mcp-access');
});

test('an exact agent match or a workspace alias suppresses help even when access is restricted', async t => {
  const exact = await open(t, 'owner', 'claude', [
    { ref: { resource_type: 'person', resource_id: 'helper' }, group: 'Agents', state: 'available', label: 'Claude', ask_for_access: 'Ask Dana' },
  ]);
  assert.match(await exact.list.innerText(), /Ask Dana/);
  assert.equal(await exact.help.count(), 0);
  const alias = await open(t, 'owner', 'chatgpt', [], [{ name: 'Helper', kind: 'agent', agent_handle_aliases: ['ChatGPT'] }]);
  assert.equal(await alias.help.count(), 0);
});
