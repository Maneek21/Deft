import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';

// Sign-in before hydration, in a browser. The real Providers and the real
// sign-in page are rendered on the server (react-dom/server), served as HTML,
// and filled while the client chunk is held back, the way a browser's autofill
// or a fast typist meets a page that is still loading. Then the chunk is let
// through, React hydrates, and what was filled must still be there and be sent.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const { renderToString } = require('react-dom/server');

const ORIGIN = 'http://127.0.0.1';
const EMAIL = 'owner@example.test';
// A distinctive value, so any copy of it anywhere is easy to find.
const PASSWORD = 'linen-autofill-Qz7-secret';
const NEXT_STUBS: Record<string, string> = {
  'next/navigation': "export const usePathname = () => '/login'; export const useParams = () => ({}); export const useSearchParams = () => new URLSearchParams(); export const useRouter = () => ({ push(to) { (window.__pushed ||= []).push(to); }, replace(to) { (window.__pushed ||= []).push(to); }, refresh() {}, back() {}, prefetch() {} });",
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const TREE = `import { createElement } from 'react';
import { Providers } from './src/app/providers';
import LoginPage from './src/app/login/page';
export const tree = () => createElement(Providers, null, createElement(LoginPage));`;

function jwt(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

async function bundle(contents: string, server: boolean): Promise<string> {
  const out = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: server ? 'node' : 'browser',
    format: server ? 'cjs' : 'iife',
    // The server render uses the same React as react-dom/server above.
    external: server ? ['react', 'react/*', 'react-dom', 'react-dom/*'] : [],
    banner: server ? undefined : { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return out.outputFiles[0].text;
}

let browser: any;
let html = '';
let client = '';

before(async () => {
  const serverCode = await bundle(TREE, true);
  const mod: { exports: any } = { exports: {} };
  new Function('require', 'module', 'exports', serverCode)(require, mod, mod.exports);
  const markup = renderToString(mod.exports.tree());
  html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><script src="/_next/static/chunks/app.js" async></script></head><body><div id="root">${markup}</div></body></html>`;
  client = await bundle(`${TREE}\nimport { hydrateRoot } from 'react-dom/client';\nhydrateRoot(document.getElementById('root'), tree());`, false);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});

after(async () => { await browser?.close(); });

type Seen = { method: string; url: string; headers: Record<string, string>; body: string | null };

/** Opens /login with the client chunk held back until `release` is called. */
async function open() {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const seen: Seen[] = [];
  const consoleText: string[] = [];
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  tab.on('console', (message: any) => consoleText.push(message.text()));
  tab.on('pageerror', (error: any) => consoleText.push(String(error?.stack ?? error)));
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    seen.push({ method: request.method(), url: request.url(), headers: request.headers(), body: request.postData() });
    const target = new URL(request.url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (target.origin !== ORIGIN) return route.abort();
    if (target.pathname === '/login') return route.fulfill({ contentType: 'text/html', body: html });
    if (target.pathname.startsWith('/_next/static/chunks/')) {
      await held;
      return route.fulfill({ contentType: 'text/javascript', body: client });
    }
    if (target.pathname === '/api/auth/login') {
      const claims = { id: 'u1', org_id: 'org1', sid: 's1', jti: 'j1' };
      return json({ accessToken: jwt(claims), refreshToken: jwt({ ...claims, jti: 'j2' }) });
    }
    if (target.pathname === '/api/auth/me') {
      return json({ user: { id: 'u1', name: 'Owner', email: EMAIL, timezone: 'UTC', role: 'owner' }, org: { id: 'org1', name: 'Org', slug: 'org' } });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  return { tab, seen, consoleText, release };
}

async function hydrate(f: Awaited<ReturnType<typeof open>>) {
  assert.equal(await f.tab.locator('html[data-deft-browser-features]').count(), 0, 'the page was filled before React hydrated');
  f.release();
  await f.tab.locator('html[data-deft-browser-features]').waitFor({ state: 'attached' });
  // AuthProvider's mount effect re-renders the page right after hydration.
  await f.tab.waitForTimeout(250);
  const recoverable = f.consoleText.filter((line) => /hydrat|did not match|didn't match/i.test(line));
  assert.deepEqual(recoverable, [], 'the server markup hydrates without a mismatch');
}

function loginPosts(seen: Seen[]): Seen[] {
  return seen.filter((s) => s.method === 'POST' && new URL(s.url).pathname === '/api/auth/login');
}

test('sign-in keeps what was typed before hydration and sends it', async () => {
  const f = await open();
  try {
    await f.tab.locator('#login-email').fill(EMAIL);
    await f.tab.locator('#login-password').fill(PASSWORD);
    await hydrate(f);

    assert.equal(await f.tab.locator('#login-email').inputValue(), EMAIL, 'the email survives hydration');
    // Compared, never printed.
    assert.ok(await f.tab.locator('#login-password').inputValue() === PASSWORD, 'the password survives hydration');

    const posted = f.tab.waitForRequest((r: any) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login', { timeout: 4000 });
    await f.tab.getByRole('button', { name: 'Sign in' }).click();
    const request = await posted;
    const body = JSON.parse(request.postData() ?? '{}');
    assert.equal(body.email, EMAIL);
    assert.ok(body.password === PASSWORD, 'the password filled before hydration is the one sent');
    await f.tab.waitForFunction(() => ((window as any).__pushed ?? []).includes('/dashboard'));
  } finally {
    await f.tab.close();
  }
});

test('a password autofilled before hydration goes only into the sign-in request', async () => {
  const f = await open();
  try {
    // What a browser's autofill does: sets the value and fires input and change.
    await f.tab.evaluate(({ email, password }: { email: string; password: string }) => {
      for (const [id, value] of [['login-email', email], ['login-password', password]]) {
        const input = document.getElementById(id) as HTMLInputElement;
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }, { email: EMAIL, password: PASSWORD });
    await hydrate(f);
    await f.tab.getByRole('button', { name: 'Sign in' }).click();
    await f.tab.waitForFunction(() => ((window as any).__pushed ?? []).includes('/dashboard'));

    const encoded = [PASSWORD, encodeURIComponent(PASSWORD)];
    const holds = (text: string | null | undefined) => typeof text === 'string' && encoded.some((p) => text.includes(p));

    const posts = loginPosts(f.seen);
    assert.equal(posts.length, 1, 'exactly one sign-in request');
    assert.ok(JSON.parse(posts[0].body ?? '{}').password === PASSWORD, 'the sign-in request carries the autofilled password');

    // Not in any URL, query string, header, or any other request's body.
    const leakingRequests = f.seen
      .filter((s) => holds(s.url) || Object.values(s.headers).some(holds) || (s !== posts[0] && holds(s.body)))
      .map((s) => `${s.method} ${new URL(s.url).pathname}`);
    assert.deepEqual(leakingRequests, [], 'no URL, header or other request carries the password');
    assert.equal(holds(f.tab.url()), false, 'the address bar does not carry the password');

    // Not in console output (or page errors).
    assert.equal(f.consoleText.filter(holds).length, 0, 'nothing logged holds the password');

    // Not in local or session storage.
    const stored: string[] = await f.tab.evaluate(() => {
      const out: string[] = [];
      for (const store of [localStorage, sessionStorage]) {
        for (let i = 0; i < store.length; i += 1) {
          const key = store.key(i) ?? '';
          out.push(key, store.getItem(key) ?? '');
        }
      }
      return out;
    });
    assert.equal(stored.filter(holds).length, 0, 'no stored entry holds the password');

    // Not in any attribute, on the field or anywhere else in the page.
    const attributes: string[] = await f.tab.evaluate(() => Array.from(document.querySelectorAll('*'))
      .flatMap((el) => Array.from(el.attributes).map((a) => `${a.name}=${a.value}`)));
    assert.equal(attributes.filter(holds).length, 0, 'no attribute holds the password');
    assert.equal(holds(await f.tab.evaluate(() => document.documentElement.outerHTML)), false, 'the page markup does not hold the password');
  } finally {
    await f.tab.close();
  }
});

test('the smoke scripts wait for hydration, and a failed sign-in is reported without any field value', async () => {
  // Loaded by path: a plain .mjs the browser smoke scripts share.
  const helper = await import(pathToFileURL(path.join(web, '../../scripts/lib/browser-sign-in.mjs')).href);
  const f = await open();
  const printed: string[] = [];
  const consoleError = console.error;
  const shot = path.join(tmpdir(), `deft-sign-in-failure-${process.pid}.png`);
  try {
    await f.tab.locator('#login-password').fill(PASSWORD);
    console.error = (...parts: unknown[]) => { printed.push(parts.map(String).join(' ')); };
    const facts = await helper.reportSignInFailure(f.tab, shot);
    console.error = consoleError;
    assert.deepEqual(facts, { path: '/login', hydrated: false, form_found: true, form_valid: false, empty_fields: ['login-email'] });
    assert.equal(printed.length, 1);
    assert.match(printed[0], /^\[sign-in\] failed: \{.*"form_valid":false.*"empty_fields":\["login-email"\]/);
    assert.equal(printed[0].includes(PASSWORD), false, 'the report never holds the password');
    assert.ok((await stat(shot)).size > 0, 'a screenshot is saved');

    // The wait resolves only once React has hydrated.
    let settled = false;
    const waiting = helper.waitForHydration(f.tab, 6000).then(() => { settled = true; });
    await f.tab.waitForTimeout(200);
    assert.equal(settled, false, 'still waiting while the client chunk is held back');
    f.release();
    await waiting;
    assert.equal(await f.tab.locator('html[data-deft-browser-features]').count(), 1);
  } finally {
    console.error = consoleError;
    await rm(shot, { force: true });
    await f.tab.close();
  }
});
