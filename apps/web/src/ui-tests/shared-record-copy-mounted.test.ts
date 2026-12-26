import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// "Copy generic reference" asks the server first. Safari allows a copy only during the press itself, so the clipboard
// has to be asked in the press and gets the text later. The stand-in clipboard here has that rule. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const GRANT = '11111111-1111-4111-8111-111111111111';

let browser: any, script: string;
before(async () => {
  const out = await build({
    stdin: {
      contents: `import { createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { CopyByHand } from ${JSON.stringify(path.join(web, 'src/components/copy-by-hand.tsx'))};
import { SharedPrivateResource } from ${JSON.stringify(path.join(web, 'src/components/apps/private-resource-sharing.tsx'))};
createRoot(document.getElementById('root')).render(createElement(Fragment, null, createElement(SharedPrivateResource, { grantId: '${GRANT}' }), createElement(CopyByHand)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src'), 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{ name: 'stubs', setup(b: any) {
      b.onResolve({ filter: /^(next\/link|@\/lib\/auth-context)$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({ loader: 'js', resolveDir: web, contents: args.path === 'next/link'
        ? "import { createElement } from 'react'; export default function Link({ children, ...rest }) { return createElement('a', rest, children); }"
        : "const auth = { user: { id: 'u1', role: 'member' }, sessionCacheScope: 'scope' }; export const useAuth = () => auth;" }));
    } }],
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function mount(citation: { status: number; body: unknown }, older: false | 'no item' | 'no write' = false) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  await tab.route('**/*', async (route: any) => {
    const at = new URL(route.request().url()).pathname;
    if (at === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (at.endsWith('/scope')) return json(200, { schema_version: 'deft.app_resource_access_scope.v1', grant_id: GRANT, label: 'Shared App record', field_keys: ['subject'], operations: ['cite'], expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    if (!at.endsWith('/citation')) return json(404, {});
    await new Promise((done) => setTimeout(done, 200));
    return json(citation.status, citation.body);
  });
  await tab.goto('http://127.0.0.1/page');
  // A string: the test runner adds a helper to named functions that the page does not have.
  await tab.evaluate(`{
    localStorage.setItem('deft-access-token', 'x.' + btoa(JSON.stringify({ id: 'u1', org_id: 'o1', sid: 's1', exp: 4102444800 })) + '.x');
    let pressed = false;
    // An older Firefox has no ClipboardItem, or no clipboard.write, and allows a copy for seconds after a press.
    const older = ${JSON.stringify(older)}; if (older === 'no item') delete window.ClipboardItem;
    addEventListener('click', () => { pressed = true; setTimeout(() => { pressed = false; }, 0); }, true);
    const allowed = () => { if (!pressed && !older) throw new DOMException('Not allowed', 'NotAllowedError'); };
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (text) => { allowed(); window.__copied = text; },
      write: older === 'no write' ? undefined : async ([item]) => { allowed(); window.__copied = await (await item.getType('text/plain')).text(); },
    } });
  }`);
  await tab.addScriptTag({ content: script });
  return tab;
}

for (const older of [false, 'no item', 'no write'] as const) test(`the reference is copied although the server answers after the press${older ? `, also in an older browser (${older})` : ''}`, async () => {
  const tab = await mount({ status: 200, body: { schema_version: 'deft.app_resource_access_citation.v1', grant_id: GRANT, href: `/private-app-resources/shared/${GRANT}` } }, older);
  await tab.getByRole('button', { name: 'Copy generic reference' }).click();
  await tab.getByText('Generic reference copied.').waitFor();
  assert.equal(await tab.evaluate(() => (window as any).__copied), `[Shared App record](/private-app-resources/shared/${GRANT})`);
  await tab.close();
});

for (const older of [false, 'no item'] as const) test(`a reference that comes after the record was left is neither copied nor shown (${older || 'refused in the press'})`, async () => {
  const tab = await mount({ status: 200, body: { schema_version: 'deft.app_resource_access_citation.v1', grant_id: GRANT, href: `/private-app-resources/shared/${GRANT}` } }, older);
  await tab.evaluate(`{
    window.tried = 0;
    document.execCommand = () => { window.tried += 1; return false; };
    const refused = () => { throw new DOMException('Not allowed', 'NotAllowedError'); };
    Object.assign(navigator.clipboard, {
      writeText: async () => { window.tried += 1; refused(); },
      write: async ([item]) => { await item.getType('text/plain'); await new Promise((done) => setTimeout(done, 200)); refused(); },
    });
  }`);
  await tab.getByRole('button', { name: 'Copy generic reference' }).click();
  await tab.waitForTimeout(older ? 50 : 250);
  // Another page of the browser is in front: the record is cleared.
  await tab.evaluate(`Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange'));`);
  await tab.waitForTimeout(700);
  assert.equal(await tab.evaluate('window.tried'), 0);
  assert.equal(await tab.getByRole('dialog').count(), 0);
  await tab.close();
});

test('a refused reference is said, and nothing is copied', async () => {
  const tab = await mount({ status: 404, body: { error: 'Shared access has ended.' } });
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.getByRole('button', { name: 'Copy generic reference' }).click();
  await tab.getByRole('alert').getByText('Shared access has ended.').waitFor();
  assert.equal(await tab.evaluate(() => (window as any).__copied), undefined);
  assert.deepEqual(errors, []);
  await tab.close();
});
