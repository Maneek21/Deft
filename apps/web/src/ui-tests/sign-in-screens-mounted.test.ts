import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { serverScopes } from './server-scopes';

// Two things a person does on the sign-in family of pages (170), in Chromium with the API answered by page.route:
// - L-121, the access page: the ready choice that is marked is always the one the ticked boxes are, and what
//   "Allow access" sends is what is ticked.
// - L-122, Settings → Profile: turning two-step verification on can be cancelled before anything is saved.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  // One router and one set of search params for the life of the page, as Next gives.
  'next/navigation': 'const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }; const params = new URLSearchParams(window.location.search); export const usePathname = () => window.location.pathname; export const useRouter = () => router; export const useSearchParams = () => params;',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const SESSION = { access: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a1' }), refresh: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a2' }) };

let browser: any;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function bundle(importLine: string, element: string): Promise<string> {
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
${importLine};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(${element})));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

type Seen = Array<{ method: string; path: string; body: any }>;

async function open(url: string, script: string, answer: (path: string, method: string) => { status?: number; body: unknown } | null) {
  const context = await browser.newContext();
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const seen: Seen = [];
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== 'http://127.0.0.1') return route.abort();
    if (target.pathname === new URL(url).pathname) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    seen.push({ method: request.method(), path: target.pathname, body: request.postData() ? JSON.parse(request.postData()) : null });
    const reply = target.pathname === '/api/auth/me'
      ? { body: { user: { id: 'user-a', name: 'Ada', email: 'ada@example.test', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } } }
      : answer(target.pathname, request.method());
    if (!reply) return route.abort();
    return route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) });
  });
  await tab.goto(url);
  await tab.evaluate(({ access, refresh }: { access: string; refresh: string }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', refresh);
  }, SESSION);
  await tab.addScriptTag({ content: script });
  return { tab, seen, close: () => context.close() };
}

const SERVER = serverScopes('REMOTE_MCP_AUTHORIZATION_SCOPES');
const DEFAULT_READ = serverScopes('REMOTE_MCP_DEFAULT_READ_SCOPES');

/** The access page, with the server's answer to "what does this app ask for". */
async function openAccess(answer: { scopes: string[]; available_scopes: string[]; mode?: 'deft-choice' | 'client-requested' } | null) {
  const page = path.join(web, 'src/app/oauth/authorize/page.tsx');
  const f = await open('http://127.0.0.1/oauth/authorize?client_id=c1', await bundle(`import Page from ${JSON.stringify(page)}`, 'Page'), (route, method) => {
    if (route === '/api/oauth/authorize/preview') {
      if (!answer) return { status: 400, body: { error_description: 'Unknown client' } };
      return { body: { issuer: 'http://127.0.0.1', client: { client_id: 'c1', client_name: 'Helper', client_uri: null, logo_uri: null }, resource: 'http://127.0.0.1/mcp', scopes: answer.scopes, available_scopes: answer.available_scopes, scope_selection_mode: answer.mode ?? 'deft-choice', profile: 'default' } };
    }
    // Stops the test here: an answer with a redirect would leave the page.
    if (route === '/api/oauth/authorize' && method === 'POST') return { status: 400, body: { error_description: 'stopped by the test' } };
    return null;
  });
  const readOnly = f.tab.getByRole('button', { name: 'Read only' });
  const full = f.tab.getByRole('button', { name: /^(Full workspace|Requested access)$/ });
  return {
    ...f,
    readOnly,
    full,
    marked: async () => [await readOnly.getAttribute('aria-pressed'), await full.getAttribute('aria-pressed')],
    box: (scope: string) => f.tab.getByRole('checkbox', { name: new RegExp(scope) }),
    // The drawn box stands for the hidden input, and the whole row with its words is the target.
    tick: (scope: string) => f.tab.locator('label').filter({ hasText: scope }).click(),
    ticked: () => f.tab.getByRole('checkbox').evaluateAll((boxes: Element[]) => boxes.filter((box) => (box as HTMLInputElement).checked).length),
  };
}

test('L-121: every permission has its own box, the marked choice follows them, and what is ticked is what is sent', async () => {
  const f = await openAccess({ scopes: DEFAULT_READ, available_scopes: SERVER });
  try {
    await f.readOnly.waitFor();
    assert.equal(await f.tab.getByRole('checkbox').count(), SERVER.length, 'as many boxes as permissions');
    // The server's first answer is not all the reads, so neither ready choice is the one.
    assert.deepEqual(await f.marked(), ['false', 'false']);
    await f.tab.getByText(`Your own choice: ${DEFAULT_READ.length} of ${SERVER.length}`).waitFor();

    await f.full.click();
    assert.deepEqual(await f.marked(), ['false', 'true']);
    assert.equal(await f.tab.getByText('Your own choice', { exact: false }).count(), 0);
    await f.tab.getByText('Run reviewed App actions as you').waitFor();

    const actions = SERVER.filter((scope) => !scope.startsWith('read:') && scope !== 'offline_access');
    assert.ok(actions.includes('invoke:apps'));
    for (const scope of actions) await f.tick(scope);
    assert.deepEqual(await f.marked(), ['true', 'false'], 'every action off is read only');
    await f.tab.getByText('Knowledge access').waitFor();

    await f.tab.getByRole('button', { name: 'Allow access' }).click();
    await f.tab.getByRole('alert').filter({ hasText: 'stopped by the test' }).waitFor();
    const sent = f.seen.find((call) => call.method === 'POST' && call.path === '/api/oauth/authorize');
    assert.deepEqual(sent?.body, { client_id: 'c1', scope: SERVER.filter((scope) => !actions.includes(scope)).join(' ') });
  } finally {
    await f.close();
  }
});

test('L-121: running App actions is an action, with its own box, apart from reading Apps', async () => {
  const both = ['read:apps', 'invoke:apps'];
  const f = await openAccess({ scopes: both, available_scopes: both, mode: 'client-requested' });
  try {
    await f.readOnly.waitFor();
    assert.equal(await f.tab.getByRole('checkbox').count(), 2);
    assert.deepEqual(await f.marked(), ['false', 'true']);
    await f.tab.getByText('Workspace helper access').waitFor();

    await f.readOnly.click();
    assert.deepEqual(await f.marked(), ['true', 'false']);
    assert.equal(await f.box('invoke:apps').isChecked(), false);
    assert.equal(await f.ticked(), 1);
    await f.tab.getByText('Knowledge access').waitFor();
    await f.tab.getByRole('listitem').filter({ hasText: 'Cannot: Run App actions' }).waitFor();

    // A partial choice of its own.
    await f.tick('read:apps');
    await f.tick('invoke:apps');
    assert.deepEqual(await f.marked(), ['false', 'false']);
    await f.tab.getByText('Your own choice: 1 of 2').waitFor();
    await f.tab.getByText('Workspace helper access').waitFor();
  } finally {
    await f.close();
  }
});

test('a permission the page has no words for still has a box, and counts as an action', async () => {
  const f = await openAccess({ scopes: ['read:tasks'], available_scopes: ['read:tasks', 'admin:later'], mode: 'client-requested' });
  try {
    await f.readOnly.waitFor();
    await f.tick('admin:later');
    await f.tab.getByText('Workspace helper access').waitFor();
    await f.tab.getByRole('listitem').filter({ hasText: 'admin:later' }).waitFor();
  } finally {
    await f.close();
  }
});

test('a refused request shows the title, the reason and a way back, and nothing about access', async () => {
  const f = await openAccess(null);
  try {
    await f.tab.getByRole('alert').filter({ hasText: 'Unknown client' }).waitFor();
    assert.equal(await f.tab.getByRole('heading', { name: 'Connect Deft to this AI app?' }).count(), 1);
    assert.equal(await f.tab.getByRole('button', { name: 'Back to Deft' }).count(), 1);
    assert.equal(await f.tab.getByText(/Knowledge access|read-only|connector acts/).count(), 0);
  } finally {
    await f.close();
  }
});

test('L-122: optional two-step setup can be cancelled before anything is saved', async () => {
  const settings = path.join(web, 'src/components/two-step-settings.tsx');
  const f = await open('http://127.0.0.1/settings/profile', await bundle(`import { TwoStepSettings } from ${JSON.stringify(settings)}`, 'TwoStepSettings'), (route) => {
    if (route === '/api/auth/two-step') return { body: { enabled: false, confirmed_at: null, recovery_codes_remaining: 0, required: false, can_disable: false } };
    if (route === '/api/auth/two-step/enrol/start') return { body: { secret: 'JBSWY3DPEHPK3PXP', otpauth_url: 'otpauth://totp/Deft:a@example.test' } };
    return null;
  });
  try {
    const setUp = f.tab.getByRole('button', { name: 'Set up two-step verification' });
    const cancel = f.tab.getByRole('button', { name: 'Cancel' });

    // Before the password.
    await setUp.click();
    await f.tab.getByLabel('Current password').waitFor();
    await cancel.click();
    await f.tab.getByText('Off. When it is on', { exact: false }).waitFor();

    // And with the QR code on screen, before the first code.
    await setUp.click();
    await f.tab.getByLabel('Current password').fill('a-password');
    await setUp.click();
    await f.tab.getByLabel('Code from the app').waitFor();
    await cancel.click();
    await f.tab.getByText('Off. When it is on', { exact: false }).waitFor();
    assert.equal(await f.tab.getByTestId('two-step-secret').count(), 0, 'the key is gone from the page');
    assert.ok(!f.seen.some((call) => call.path === '/api/auth/two-step/enrol/confirm'), 'nothing was turned on');
  } finally {
    await f.close();
  }
});

test('L-122: required setup has no Cancel', async () => {
  const settings = path.join(web, 'src/components/two-step-settings.tsx');
  const f = await open('http://127.0.0.1/settings/profile', await bundle(`import { TwoStepSettings } from ${JSON.stringify(settings)}`, 'TwoStepSettings'), (route) => (
    route === '/api/auth/two-step' ? { body: { enabled: false, confirmed_at: null, recovery_codes_remaining: 0, required: true, can_disable: false } } : null
  ));
  try {
    await f.tab.getByRole('button', { name: 'Set up two-step verification' }).click();
    await f.tab.getByLabel('Current password').waitFor();
    assert.equal(await f.tab.getByRole('button', { name: 'Cancel' }).count(), 0);
  } finally {
    await f.close();
  }
});
