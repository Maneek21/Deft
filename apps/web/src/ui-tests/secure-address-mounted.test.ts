import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { previewModuleManifestJson } from '../lib/modules';
import { readableManifestError } from '../lib/app-upload-routing';
import { APP_TEMPLATES, buildAppTemplateManifest } from '../lib/app-templates';

// What needs crypto.subtle says in plain words that it needs https, on a page opened by a plain http address.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ID = '11111111-1111-4111-8111-111111111111', DIGEST = `sha256:${'a'.repeat(64)}`, SOON = new Date(Date.now() + 3_600_000).toISOString();
const CONTEXT = { schema_version: 'deft.private_state.adoption_context.v1', groups: [{ source_artifact_digest: DIGEST, source_app_version_id: ID, source_version: '1.0.0', count: 1,
  records: [{ record_id: ID, revision: 1, byte_length: 10, created_at: '2026-01-01T00:00:00.000Z', expires_at: SOON }] }] };

let browser: any, script = '';
before(async () => {
  const from = (file: string) => JSON.stringify(path.join(web, 'src/components/apps', file));
  const out = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
import { PrivateStateRecoveryGate } from ${from('private-state-recovery-gate.tsx')};
import { ExperienceConnectionSettings } from ${from('experience-connection-settings.tsx')};
const nothing = () => {};
const states = [{ key: 'notes', label: 'Notes' }], scope = {}, exposure = { exposure_id: '${ID}', exposure_epoch: 1, expires_at: '${SOON}' };
createRoot(document.getElementById('root')).render(window.which === 'gate'
  ? <PrivateStateRecoveryGate sessionId="s1" exposure={exposure} states={states} currentTarget="${DIGEST}" dismissalScope={scope} onContinue={nothing} />
  : <ExperienceConnectionSettings installationId="${ID}" experienceKey="main" appOwnedRecords={window.which === 'records' ? true : undefined} ensureAuthority={nothing} disabled={false} onBusy={nothing} onConnectionNavigation={nothing} />);`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src'), 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://deft.example.test"' },
    plugins: [{ name: 'person', setup(b: any) {
      b.onResolve({ filter: /^@\/lib\/auth-context$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: `const auth = { user: { id: '${ID}', role: 'admin' }, org: { id: '${ID}' }, sessionCacheScope: 'o1:u1:s1:x' }; export const useAuth = () => auth;` }));
    } }],
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function mount(which: string) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(8000);
  const asked = { context: 0 };
  await tab.route('**/*', (route: any) => {
    const at = new URL(route.request().url()).pathname;
    if (at === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (!at.endsWith('/adoption/context')) return json(404, {});
    asked.context += 1;
    return json(200, { exposure_id: ID, exposure_epoch: 1, output: CONTEXT });
  });
  await tab.goto('http://deft.example.test/page');
  await tab.evaluate(`window.which = ${JSON.stringify(which)};
    localStorage.setItem('deft-access-token', 'x.' + btoa(JSON.stringify({ id: 'u1', org_id: 'o1', sid: 's1', exp: 4102444800 })) + '.x');`);
  await tab.addScriptTag({ content: script });
  return { tab, asked };
}

test('the check of an app file says that it needs https', async () => {
  const source = JSON.stringify(buildAppTemplateManifest(APP_TEMPLATES[0]!, 'Boats'));
  await previewModuleManifestJson(source);
  const own = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: () => undefined } });
  try {
    const said = await previewModuleManifestJson(source).then(() => 'no error', (error) => readableManifestError(error, source));
    assert.equal(said, 'Checking an app file needs an https address. Open this workspace with https.');
  } finally { Object.defineProperty(globalThis, 'crypto', own); }
});

test('the account connections of an app say that they need https', async () => {
  // The setup screen, which does not know yet whether the app keeps records of its own, and an app that does.
  for (const which of ['connections', 'records']) {
    const { tab } = await mount(which);
    const said = 'Account connections need an https address. Open this workspace with https.';
    await tab.getByText(said).waitFor();
    await tab.waitForTimeout(500);
    const shown = (await tab.locator('#root').innerText()).split('\n').map((line: string) => line.trim()).filter(Boolean);
    assert.deepEqual(shown, [said, 'Manage connection & diagnostics', ...(which === 'records' ? ['Additional account connections could not be loaded.', 'Reload connections'] : [])]);
    await tab.close();
  }
});

test('the check of saved app data says that it needs https, and does not try again by itself', async () => {
  const { tab, asked } = await mount('gate');
  await tab.getByRole('alert').getByText('Saved app data needs an https address. Open this workspace with https.').waitFor();
  const before = asked.context;
  await tab.waitForTimeout(6000);
  assert.equal(asked.context, before);
});
