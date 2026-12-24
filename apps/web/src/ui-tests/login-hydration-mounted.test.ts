import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { DEFT_APP_MARK_SCRIPT } from '@/lib/deft-app-bridge';
import { appStyles } from '../../test/mounted/app-styles';

// Sign-in before hydration, in a browser. The real Providers and the real
// sign-in page are rendered on the server (react-dom/server), served as HTML,
// and filled while the client chunk is held back, the way a browser's autofill
// or a fast typist meets a page that is still loading. Then the chunk is let
// through, React hydrates, and what was filled must still be there and be sent.
//
// Every check on captured text (field values, URLs, bodies, console lines, the
// failure report) asserts a boolean or a count, so a failure never prints it.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const { renderToString } = require('react-dom/server');

const ORIGIN = 'http://127.0.0.1';
const EMAIL = 'owner@example.test';
// A distinctive synthetic value with a space and reserved characters, so each
// encoding of it differs and any copy of it anywhere is easy to find.
const PASSWORD = 'linen autofill+Qz7&"secret%';
const LEAK_FORMS = [
  PASSWORD,
  encodeURIComponent(PASSWORD),
  new URLSearchParams({ p: PASSWORD }).toString().slice(2), // form encoding: '+' for a space
  Buffer.from(PASSWORD).toString('base64'),
  Buffer.from(PASSWORD).toString('base64url'),
  JSON.stringify(PASSWORD).slice(1, -1), // a JSON copy: the quote becomes \"
];
const holds = (text: string | null | undefined): boolean => typeof text === 'string' && LEAK_FORMS.some((form) => text.includes(form));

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
let css = '';

before(async () => {
  const serverCode = await bundle(TREE, true);
  const mod: { exports: any } = { exports: {} };
  new Function('require', 'module', 'exports', serverCode)(require, mod, mod.exports);
  const markup = renderToString(mod.exports.tree());
  css = await appStyles(['src/app/login/page.tsx', 'src/components/auth-screen.tsx']);
  // The mark script and the styles stand where the root layout has them (checked below).
  html = `<!DOCTYPE html><html lang="en"><head><script>${DEFT_APP_MARK_SCRIPT}</script><style>${css}</style><meta charset="utf-8"><script src="/_next/static/chunks/app.js" async></script></head><body><div id="root">${markup}</div></body></html>`;
  client = await bundle(`${TREE}\nimport { hydrateRoot } from 'react-dom/client';\nhydrateRoot(document.getElementById('root'), tree());`, false);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});

after(async () => { await browser?.close(); });

type Seen = { method: string; url: string; headers: Record<string, string>; body: string | null };

/**
 * Opens /login with the client chunk held back until `release` is called.
 * `rejectFirstLogin` answers the first sign-in with 401, the next with a session.
 */
async function open(rejectFirstLogin = false, bridge?: { version: number }) {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const seen: Seen[] = [];
  const consoleText: string[] = [];
  let logins = 0;
  const tab = await browser.newPage();
  // What the phone app does: `window.deftApp` is there before the page's first line.
  if (bridge) await tab.addInitScript(`window.deftApp = { version: ${bridge.version}, platform: 'ios', call: async () => ({}) };`);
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
      logins += 1;
      if (rejectFirstLogin && logins === 1) return json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' }, 401);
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

type Opened = Awaited<ReturnType<typeof open>>;

async function hydrate(f: Opened) {
  assert.equal(await f.tab.locator('html[data-deft-browser-features]').count(), 0, 'the page was filled before React hydrated');
  f.release();
  await f.tab.locator('html[data-deft-browser-features]').waitFor({ state: 'attached' });
  // AuthProvider's mount effect re-renders the page right after hydration.
  await f.tab.waitForTimeout(250);
  const mismatches = f.consoleText.filter((line) => /hydrat|did not match|didn't match/i.test(line)).length;
  assert.equal(mismatches, 0, 'the server markup hydrates without a mismatch');
}

const isLoginPost = (s: Seen) => s.method === 'POST' && new URL(s.url).pathname === '/api/auth/login';
const carriesPassword = (s: Seen) => JSON.parse(s.body ?? '{}').password === PASSWORD;

/** How many attributes in the page, and whether its markup, hold the password. */
async function markupLeaks(tab: any): Promise<{ attributes: number; markup: boolean }> {
  const attributes: string[] = await tab.evaluate(() => Array.from(document.querySelectorAll('*'))
    .flatMap((el) => Array.from(el.attributes).map((a) => `${a.name}=${a.value}`)));
  return { attributes: attributes.filter(holds).length, markup: holds(await tab.evaluate(() => document.documentElement.outerHTML)) };
}

test('sign-in keeps what was typed before hydration and sends it', async () => {
  const f = await open();
  try {
    await f.tab.locator('#login-email').fill(EMAIL);
    await f.tab.locator('#login-password').fill(PASSWORD);
    await hydrate(f);

    assert.equal(await f.tab.locator('#login-email').inputValue() === EMAIL, true, 'the email survives hydration');
    assert.equal(await f.tab.locator('#login-password').inputValue() === PASSWORD, true, 'the password survives hydration');

    const posted = f.tab.waitForRequest((r: any) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login', { timeout: 4000 });
    await f.tab.getByRole('button', { name: 'Sign in' }).click();
    const body = JSON.parse((await posted).postData() ?? '{}');
    assert.equal(body.email === EMAIL, true, 'the email filled before hydration is the one sent');
    assert.equal(body.password === PASSWORD, true, 'the password filled before hydration is the one sent');
    await f.tab.waitForFunction(() => ((window as any).__pushed ?? []).includes('/dashboard'));
  } finally {
    await f.tab.close();
  }
});

test('a password autofilled before hydration goes only into the sign-in request', async () => {
  assert.equal(holds(JSON.stringify({ password: PASSWORD })), true, 'the leak check recognises a JSON copy');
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
    assert.deepEqual(await markupLeaks(f.tab), { attributes: 0, markup: false }, 'right after hydration no attribute or markup holds the password');
    await f.tab.getByRole('button', { name: 'Sign in' }).click();
    await f.tab.waitForFunction(() => ((window as any).__pushed ?? []).includes('/dashboard'));

    const posts = f.seen.filter(isLoginPost);
    assert.equal(posts.length, 1, 'exactly one sign-in request');
    assert.equal(carriesPassword(posts[0]), true, 'the sign-in request carries the autofilled password');

    // Not in any URL, query string, header, or any other request's body.
    assert.equal(f.seen.filter((s) => holds(s.url)).length, 0, 'no request URL carries the password');
    assert.equal(f.seen.filter((s) => Object.values(s.headers).some(holds)).length, 0, 'no request header carries the password');
    assert.equal(f.seen.filter((s) => s !== posts[0] && holds(s.body)).length, 0, 'no other request body carries the password');
    assert.equal(holds(f.tab.url()), false, 'the address bar does not carry the password');
    const pushed: string[] = await f.tab.evaluate(() => (window as any).__pushed ?? []);
    assert.equal(pushed.filter(holds).length, 0, 'no route the app moved to carries the password');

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
    assert.deepEqual(await markupLeaks(f.tab), { attributes: 0, markup: false }, 'after sign-in no attribute or markup holds the password');
  } finally {
    await f.tab.close();
  }
});

test('show and hide, then a rejected sign-in and a retry, keep the password and never put it in an attribute', async () => {
  const f = await open(true);
  try {
    await f.tab.locator('#login-email').fill(EMAIL);
    await f.tab.locator('#login-password').fill(PASSWORD);
    await hydrate(f);

    await f.tab.getByRole('button', { name: 'Show password' }).click();
    assert.equal(await f.tab.locator('#login-password').getAttribute('type'), 'text');
    assert.equal(await f.tab.locator('#login-password').inputValue() === PASSWORD, true, 'showing keeps the password');
    assert.deepEqual(await markupLeaks(f.tab), { attributes: 0, markup: false }, 'shown as text, no attribute or markup holds the password');
    await f.tab.getByRole('button', { name: 'Hide password' }).click();
    assert.equal(await f.tab.locator('#login-password').getAttribute('type'), 'password');
    assert.equal(await f.tab.locator('#login-password').inputValue() === PASSWORD, true, 'hiding keeps the password');

    await f.tab.getByRole('button', { name: 'Sign in' }).click();
    await f.tab.getByRole('alert').waitFor();
    assert.equal(await f.tab.locator('#login-password').inputValue() === PASSWORD, true, 'a rejected sign-in keeps the password, as before');

    await f.tab.getByRole('button', { name: 'Show password' }).click();
    assert.deepEqual(await markupLeaks(f.tab), { attributes: 0, markup: false }, 'shown after the rejection, no attribute or markup holds the password');
    await f.tab.getByRole('button', { name: 'Sign in' }).click();
    await f.tab.waitForFunction(() => ((window as any).__pushed ?? []).includes('/dashboard'));

    const posts = f.seen.filter(isLoginPost);
    assert.equal(posts.length, 2, 'the rejected sign-in and the retry');
    assert.equal(carriesPassword(posts[0]), true, 'the first sign-in carries the password');
    assert.equal(carriesPassword(posts[1]), true, 'the retry carries the same password');
    assert.equal(f.consoleText.filter(holds).length, 0, 'nothing logged holds the password');
  } finally {
    await f.tab.close();
  }
});

test('the smoke scripts wait for hydration, and a failed sign-in is reported with masked fields and no value', async () => {
  // The plain .mjs the browser smoke scripts share.
  const { MASK_COLOR, reportSignInFailure, signInFormFacts, waitForHydration } = await import('../../../../scripts/lib/browser-sign-in.mjs');
  const f = await open();
  const printed: string[] = [];
  const consoleError = console.error;
  const shot = path.join(tmpdir(), `deft-sign-in-failure-${process.pid}.png`);
  try {
    // Before hydration: the facts name the empty field and an invalid form.
    await f.tab.locator('#login-password').fill(PASSWORD);
    const early = await signInFormFacts(f.tab);
    assert.equal(JSON.stringify(early) === JSON.stringify({ path: '/login', hydrated: false, form_found: true, form_valid: false, empty_fields: ['login-email'] }), true, 'facts before hydration');

    // The wait resolves only once React has hydrated.
    let settled = false;
    const waiting = waitForHydration(f.tab, 6000).then(() => { settled = true; });
    await f.tab.waitForTimeout(200);
    assert.equal(settled, false, 'still waiting while the client chunk is held back');
    f.release();
    await waiting;
    assert.equal(await f.tab.locator('html[data-deft-browser-features]').count(), 1);

    // A filled email and a revealed password: both must be painted over.
    await f.tab.locator('#login-email').fill(EMAIL);
    await f.tab.getByRole('button', { name: 'Show password' }).click();
    assert.equal(await f.tab.locator('#login-password').getAttribute('type'), 'text');

    console.error = (...parts: unknown[]) => { printed.push(parts.map(String).join(' ')); };
    const facts = await reportSignInFailure(f.tab, shot);
    console.error = consoleError;
    assert.equal(JSON.stringify(facts) === JSON.stringify({ path: '/login', hydrated: true, form_found: true, form_valid: true, empty_fields: [] }), true, 'facts after hydration');
    assert.equal(printed.length, 1, 'one report line');
    assert.equal(printed.filter(holds).length, 0, 'the report never holds the password');
    assert.equal(printed.filter((line) => line.includes(EMAIL)).length, 0, 'the report never holds the email');
    assert.equal(/^\[sign-in\] failed: \{.*"form_valid":true.*"empty_fields":\[\]/.test(printed[0] ?? ''), true, 'the report line names validity and empty fields');
    assert.equal((await stat(shot)).size > 0, true, 'a screenshot is saved');

    // Read the saved image back and look at the pixel in the middle of each field.
    const points: Array<{ x: number; y: number }> = [];
    for (const selector of ['#login-email', '#login-password', 'h1']) {
      const box = await f.tab.locator(selector).boundingBox();
      points.push({ x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) });
    }
    const viewer = await browser.newPage();
    try {
      const pixels: number[][] = await viewer.evaluate(async ({ png, at }: { png: string; at: Array<{ x: number; y: number }> }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${png}`;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const context = canvas.getContext('2d')!;
        context.drawImage(img, 0, 0);
        return at.map((p) => Array.from(context.getImageData(p.x, p.y, 1, 1).data));
      }, { png: (await readFile(shot)).toString('base64'), at: points });
      const mask = [1, 3, 5].map((i) => parseInt(MASK_COLOR.slice(i, i + 2), 16));
      const isMask = (rgba: number[]) => mask.every((channel, i) => Math.abs(channel - rgba[i]) <= 8);
      assert.equal(isMask(pixels[0]), true, 'the email field is masked in the screenshot');
      assert.equal(isMask(pixels[1]), true, 'the revealed password field is masked in the screenshot');
      assert.equal(isMask(pixels[2]), false, 'the rest of the page is not masked');
    } finally {
      await viewer.close();
    }
  } finally {
    console.error = consoleError;
    await rm(shot, { force: true });
    await f.tab.close();
  }
});

for (const [where, bridge, shown] of [['the phone app', { version: 1 }, false], ['a browser', undefined, true], ['a bridge of another version', { version: 2 }, true]] as const) {
  test(`${where}: the way to sign up is ${shown ? 'there' : 'never there, also before React runs'}`, async () => {
    const f = await open(false, bridge);
    try {
      await f.tab.locator('#login-email').waitFor();
      const link = f.tab.getByRole('link', { name: 'Sign up' });
      const sentence = f.tab.getByText("Don't have an account?");
      const visible = async () => [await link.isVisible(), await sentence.isVisible()];
      assert.deepEqual(await visible(), [shown, shown], 'the page as the server sent it');
      await hydrate(f);
      assert.deepEqual(await visible(), [shown, shown], 'after React took over');
      assert.equal(await sentence.count(), shown ? 1 : 0);
      assert.equal(await f.tab.getByRole('link', { name: 'License & source' }).isVisible(), true);
      assert.equal(await f.tab.getByRole('link', { name: 'Forgot?' }).isVisible(), true);
    } finally {
      await f.tab.close();
    }
  });
}

test('the root layout marks the phone app in the head, before the page', async () => {
  const layout = await readFile(path.join(web, 'src/app/layout.tsx'), 'utf8');
  assert.match(layout.slice(layout.indexOf('<head>'), layout.indexOf('</head>')), /<script dangerouslySetInnerHTML=\{\{ __html: DEFT_APP_MARK_SCRIPT \}\} \/>/);
});
