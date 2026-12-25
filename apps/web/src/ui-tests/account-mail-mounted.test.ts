/**
 * A hosted workspace's emails, in Chromium with the API answered by page.route: the pages the emails link to do
 * nothing until their one button is pressed, and what Deft shows a person about their own email.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const src = (relative: string) => JSON.stringify(path.join(web, 'src', relative));

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }; export const usePathname = () => window.location.pathname; export const useRouter = () => router; export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const claims = (value: object) => `header.${Buffer.from(JSON.stringify(value)).toString('base64url')}.signature`;
const SESSION = claims({ id: 'user-a', org_id: 'org', sid: 's', jti: 'j' });
const TOKEN = [{ alg: 'HS256' }, { link: 'one' }].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + '.c2lnbmVk';
const MAILED = TOKEN.split('.').map((part) => Buffer.from(part, 'base64url').toString('hex')).join('.');

let browser: any;
let script = '';
before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${src('lib/auth-context.tsx')};
import { LinkTokenBoundary } from ${src('lib/use-link-token.tsx')};
import ConfirmPage from ${src('app/confirm-email/page.tsx')};
import OffPage from ${src('app/stop-emails/page.tsx')};
import { MissedMailSetting } from ${src('components/missed-mail-setting.tsx')};
import { useMailPresence } from ${src('hooks/use-mail-presence.ts')};
import ForgotPage from ${src('app/forgot-password/page.tsx')};
import ResetPage from ${src('app/reset-password/page.tsx')};
import { EmailAddressField, ConfirmEmailLine } from ${src('components/confirm-email.tsx')};
const MailState = () => h('output', { 'data-testid': 'mail-state', hidden: true }, JSON.stringify(useAuth().mail));
const PAGES = {
  '/confirm-email': ConfirmPage,
  '/stop-emails': OffPage,
  '/switch': MissedMailSetting,
  '/app': () => { useMailPresence(true); return h('p', null, 'at work'); },
  '/forgot-password': ForgotPage,
  '/reset-password': ResetPage,
  '/profile': EmailAddressField,
  '/settings': ConfirmEmailLine,
  '/home': () => h(ConfirmEmailLine, { closable: true }),
};
createRoot(document.getElementById('root')).render(h(AuthProvider, null, h(LinkTokenBoundary, null, h(PAGES[window.location.pathname]), h(MailState))));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Reply = { status?: number; body?: unknown } | 'refuse';
async function open(t: any, address: string, options: { mail?: () => unknown; answer?: (path: string) => Reply; signedIn?: boolean; wait?: () => Promise<void> } = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const seen: Array<{ method: string; path: string; body: any }> = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const target = new URL(request.url());
    if (!target.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (target.pathname === '/api/auth/me') {
      const mail = options.mail?.();
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        user: { id: 'user-a', name: 'Ada', email: 'ada@example.test', timezone: 'UTC', role: 'guest' }, org: { id: 'org', name: 'Org', slug: 'org' }, ...(mail ? { mail } : {}),
      }) });
    }
    seen.push({ method: request.method(), path: target.pathname, body: request.postDataJSON() });
    await options.wait?.();
    const reply = options.answer?.(target.pathname) ?? { body: {} };
    if (reply === 'refuse') return route.abort();
    return route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body ?? {}) });
  });
  await tab.addInitScript((session: string | null) => {
    if (!session) return;
    localStorage.setItem('deft-access-token', session);
    localStorage.setItem('deft-refresh-token', session);
  }, options.signedIn === false ? null : SESSION);
  await tab.goto(`http://127.0.0.1${address}`);
  await tab.addScriptTag({ content: script });
  return { tab, seen };
}

const LINK_PAGES = [
  { path: '/confirm-email', endpoint: '/api/auth/email/confirm', button: 'Confirm my email', done: 'Email confirmed' },
  { path: '/stop-emails', endpoint: '/api/auth/email/missed-off', button: 'Stop these emails', done: 'These emails are off' },
];

for (const page of LINK_PAGES) {
  test(`${page.path}: opening it does nothing; the button does it once, signed in or not`, async (t) => {
    for (const [fragment, signedIn] of [[`#mail=${MAILED}`, false], [`#token=${TOKEN}`, true]] as const) {
      const { tab, seen } = await open(t, `${page.path}${fragment}`, { signedIn });
      const button = tab.getByRole('button', { name: page.button });
      await button.waitFor();
      assert.equal(await tab.getByRole('button').count(), 1, 'one button');
      await tab.waitForTimeout(200);
      assert.deepEqual(seen, [], 'nothing was asked');
      assert.equal(new URL(tab.url()).hash, '', 'the token left the address');
      await button.click();
      await tab.getByRole('heading', { name: page.done }).waitFor();
      assert.deepEqual(seen, [{ method: 'POST', path: page.endpoint, body: { token: TOKEN } }]);
      assert.equal(await tab.getByRole('button').count(), 0);
      assert.equal(await tab.getByRole('link', { name: 'Open Deft' }).count(), 1);
    }
  });

  test(`${page.path}: a dead link, no link, too many tries and no connection each say so`, async (t) => {
    const dead = await open(t, `${page.path}#token=${TOKEN}`, { answer: () => ({ status: 400, body: { code: 'LINK_INVALID' } }) });
    await dead.tab.getByRole('button', { name: page.button }).click();
    await dead.tab.getByText('This link no longer works', { exact: false }).waitFor();
    assert.equal(await dead.tab.getByRole('button').count(), 0);

    const none = await open(t, page.path);
    await none.tab.getByText('This link no longer works', { exact: false }).waitFor();
    assert.deepEqual(none.seen, []);

    let reply: Reply = { status: 429 };
    const again = await open(t, `${page.path}#token=${TOKEN}`, { answer: () => reply });
    await again.tab.getByRole('button', { name: page.button }).click();
    await again.tab.getByRole('alert').filter({ hasText: 'Too many attempts' }).waitFor();
    reply = 'refuse';
    await again.tab.getByRole('button', { name: page.button }).click();
    await again.tab.getByRole('alert').filter({ hasText: 'Could not reach the server' }).waitFor();
    reply = {};
    await again.tab.getByRole('button', { name: page.button }).click();
    await again.tab.getByRole('heading', { name: page.done }).waitFor();
  });
}

test('after the button, someone signed in sees the new state without loading the page again', async (t) => {
  for (const page of LINK_PAGES) {
    let done = false;
    let reads = 0;
    const { tab } = await open(t, `${page.path}#token=${TOKEN}`, {
      mail: () => { reads += 1; return { confirmed: done, missed_messages: !done }; }, answer: () => { done = true; return {}; },
    });
    await tab.getByRole('button', { name: page.button }).waitFor();
    await tab.waitForFunction(() => document.querySelector('[data-testid=mail-state]')?.textContent === '{"confirmed":false,"missed_messages":true}');
    await tab.getByRole('button', { name: page.button }).click();
    await tab.waitForFunction(() => document.querySelector('[data-testid=mail-state]')?.textContent === '{"confirmed":true,"missed_messages":false}');
    assert.equal(reads, 2, 'asked once more');
  }
});

test('Forgot password: nothing is said until it is known which page this is', async (t) => {
  let answer: () => void = () => {};
  const waiting = new Promise<void>((done) => { answer = done; });
  const { tab } = await open(t, '/forgot-password', { signedIn: false, wait: () => waiting, answer: () => ({ body: { hasWorkspace: true, password_email: true } }) });
  await tab.waitForTimeout(400);
  assert.equal(await tab.getByRole('heading').count(), 0);
  assert.equal(await tab.locator('[aria-busy=true]').count(), 1);
  answer();
  await tab.getByRole('heading', { name: 'Reset your password' }).waitFor();
});

test('Forgot password: a hosted workspace emails a link and says the same whatever the address; elsewhere the page names whom to ask', async (t) => {
  const hosted = await open(t, '/forgot-password', { signedIn: false, answer: (path) => ({ body: path.endsWith('has-workspace') ? { hasWorkspace: true, password_email: true } : { success: true } }) });
  await hosted.tab.getByRole('heading', { name: 'Reset your password' }).waitFor();
  await hosted.tab.getByLabel('Email').fill('ada@example.test');
  await hosted.tab.keyboard.press('Enter');
  await hosted.tab.getByRole('status').filter({ hasText: 'If this address is confirmed in this workspace, an email is on its way. Otherwise ask an owner or admin for a recovery link.' }).waitFor();
  assert.deepEqual(hosted.seen.at(-1), { method: 'POST', path: '/api/auth/forgot-password', body: { email: 'ada@example.test' } });

  for (const answer of [() => ({ body: { hasWorkspace: true } }), () => 'refuse' as const]) {
    const other = await open(t, '/forgot-password', { signedIn: false, answer });
    await other.tab.getByRole('heading', { name: 'Ask your admin for a recovery link' }).waitFor();
    await other.tab.waitForTimeout(300);
    assert.equal(await other.tab.getByRole('textbox').count(), 0);
    assert.deepEqual(other.seen.map((call) => call.method), ['GET']);
  }
});

test('Reset password: the link of an email sets the password', async (t) => {
  const { tab, seen } = await open(t, `/reset-password#mail=${MAILED}`, { signedIn: false });
  // A phone then offers a strong password of its own, and to keep it.
  for (const name of ['New password', 'Confirm password']) assert.equal(await tab.getByLabel(name).getAttribute('autocomplete'), 'new-password', name);
  await tab.getByLabel('New password').fill('Another-password-2026!');
  await tab.getByLabel('Confirm password').fill('Another-password-2026!');
  await tab.getByRole('button', { name: 'Reset password' }).click();
  await tab.getByText('Password has been reset successfully.').waitFor();
  assert.deepEqual(seen, [{ method: 'POST', path: '/api/auth/reset-password', body: { token: TOKEN, password: 'Another-password-2026!' } }]);
});

const READ_ONLY = 'This workspace is paused. It is read-only for now, so passwords cannot be changed. Try again later or ask an owner.';
const paused: Reply = { status: 503, body: { error: 'This Deft install started paused: it is read-only until it is restarted without DEFT_PAUSED_START', code: 'PAUSED' } };
const knows = (reply: () => Reply) => (path: string): Reply => (path.endsWith('has-workspace') ? { body: { hasWorkspace: true, password_email: true } } : reply());
const askForLink = async (tab: any) => {
  await tab.getByLabel('Email').fill('ada@example.test');
  await tab.getByRole('button', { name: 'Email me a link' }).click();
};
const setPassword = async (tab: any) => {
  await tab.getByLabel('New password').fill('Another-password-2026!');
  await tab.getByLabel('Confirm password').fill('Another-password-2026!');
  await tab.getByRole('button', { name: 'Reset password' }).click();
};

test('Forgot password and Set new password: a paused workspace says that it is read-only, and why is not named', async (t) => {
  for (const [address, press, button] of [['/forgot-password', askForLink, 'Email me a link'], [`/reset-password#mail=${MAILED}`, setPassword, 'Reset password']] as const) {
    let reply: Reply = paused;
    const { tab } = await open(t, address, { signedIn: false, answer: knows(() => reply) });
    await press(tab);
    await tab.getByRole('alert').waitFor();
    assert.equal(await tab.getByRole('alert').innerText(), READ_ONLY);
    reply = { status: 503, body: { error: 'Busy', code: 'OTHER' } };
    await tab.getByRole('button', { name: button }).click();
    await tab.getByRole('alert').filter({ hasText: address === '/forgot-password' ? 'That did not work. Try again in a moment.' : 'Busy' }).waitFor();
  }
});

test('Forgot password and Set new password: a server that does not answer, or cannot be reached, says so and the button works again', async (t) => {
  for (const [address, press, button, done] of [
    ['/forgot-password', askForLink, 'Email me a link', 'If this address is confirmed'], [`/reset-password#mail=${MAILED}`, setPassword, 'Reset password', 'Password has been reset'],
  ] as const) {
    let hang = false;
    let reply: Reply = 'refuse';
    const { tab } = await open(t, address, { signedIn: false, answer: knows(() => reply), wait: () => (hang ? new Promise<void>(() => {}) : Promise.resolve()) });
    await tab.getByRole('button', { name: button }).waitFor();
    hang = true;
    const started = Date.now();
    await press(tab);
    const alert = tab.getByRole('alert').filter({ hasText: 'Could not reach the server. Try again in a moment.' });
    await alert.waitFor({ timeout: 12_000 });
    assert.ok(Date.now() - started >= 7_000, 'it waits as long as the page does elsewhere');
    hang = false;
    await tab.getByRole('button', { name: button }).click();
    await alert.waitFor();
    assert.equal(await tab.getByRole('button', { name: button }).isEnabled(), true);
    reply = { body: { success: true } };
    await tab.getByRole('button', { name: button }).click();
    await tab.getByRole('status').filter({ hasText: done }).waitFor();
  }
});

test('Forgot password and Set new password: an answer that stops half way is no answer', async (t) => {
  // It sends the headers and the beginning of the body, and never ends it.
  const server = createServer((request, response) => {
    response.writeHead(Number(request.url!.slice(1)), { 'content-type': 'application/json' });
    response.write('{"error":"Not this');
  });
  await new Promise<void>((ready) => { server.listen(0, '127.0.0.1', ready); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  await Promise.all([503, 500, 400].flatMap((status) => ([['/forgot-password', askForLink, 'Email me a link'], [`/reset-password#mail=${MAILED}`, setPassword, 'Reset password']] as const).map(async ([address, press, button]) => {
    const { tab } = await open(t, address, { signedIn: false, answer: knows(() => ({})) });
    await tab.context().grantPermissions(['local-network-access']);
    await tab.route(/\/api\/auth\/(forgot|reset)-password$/, (route: any) => route.continue({ url: `http://127.0.0.1:${port}/${status}` }));
    const begun = tab.waitForResponse((response: any) => response.status() === status);
    await press(tab);
    await begun;
    await tab.getByRole('alert').waitFor({ timeout: 14_000 });
    assert.equal(await tab.getByRole('alert').innerText(), 'Could not reach the server. Try again in a moment.', `${address} ${status}`);
    assert.equal(await tab.getByRole('button', { name: button }).isEnabled(), true);
  })));
});

/** Its status regions are on the page, and empty. */
const saysNothing = async (tab: any) => {
  const said: string[] = await tab.getByRole('status').allTextContents();
  return said.length > 0 && said.every((text) => text === '');
};

test('what a page says after a press goes into a region that was there before, empty', async (t) => {
  for (const [address, press, said] of [
    ['/forgot-password', askForLink, 'an email is on its way'],
    [`/reset-password#mail=${MAILED}`, setPassword, 'Password has been reset successfully.'],
    [`/confirm-email#token=${TOKEN}`, (tab: any) => tab.getByRole('button', { name: 'Confirm my email' }).click(), 'Your email address is confirmed.'],
    [`/stop-emails#token=${TOKEN}`, (tab: any) => tab.getByRole('button', { name: 'Stop these emails' }).click(), 'You will get no more emails'],
  ] as const) {
    const { tab } = await open(t, address, { signedIn: false, answer: knows(() => ({})) });
    await tab.getByRole('button').first().waitFor();
    assert.equal(await saysNothing(tab), true, address);
    await tab.getByRole('status').first().evaluate((region: any) => { region.markedBefore = true; });
    await press(tab);
    const region = tab.getByRole('status').filter({ hasText: said });
    await region.waitFor();
    assert.equal(await region.evaluate((element: any) => element.markedBefore), true, address);
  }
});

test('Set new password: after no answer it advises to sign in with the new password first, also beside a later refusal', async (t) => {
  const refusal: Reply = { status: 400, body: { error: 'Invalid or expired reset token', code: 'INVALID_TOKEN' } };
  let reply: Reply = refusal;
  const { tab } = await open(t, `/reset-password#mail=${MAILED}`, { signedIn: false, answer: () => reply });
  const advice = tab.getByRole('status').filter({ hasText: 'Your new password may already be saved. Try to sign in with it first.' });
  const press = () => tab.getByRole('button', { name: 'Reset password' }).click();
  await setPassword(tab);
  await tab.getByRole('alert').filter({ hasText: 'Invalid or expired reset token' }).waitFor();
  assert.equal(await saysNothing(tab), true, 'a plain refusal says only that');

  reply = 'refuse';
  await press();
  await tab.getByRole('alert').filter({ hasText: 'Could not reach the server' }).waitFor();
  await advice.waitFor();
  assert.equal(await advice.getByRole('link', { name: 'Go to sign in' }).getAttribute('href'), '/login');
  assert.equal(await tab.getByLabel('New password').inputValue(), 'Another-password-2026!', 'the form stays');

  for (const [later, words] of [[refusal, 'Invalid or expired reset token'], [paused, READ_ONLY]] as const) {
    reply = later;
    await press();
    await tab.getByRole('alert').filter({ hasText: words }).waitFor();
    assert.equal(await advice.count(), 1);
  }
  await tab.getByLabel('Confirm password').fill('something else');
  await press();
  await tab.getByRole('alert').filter({ hasText: 'Passwords do not match' }).waitFor();
  assert.equal(await advice.count(), 1);

  reply = {};
  await setPassword(tab);
  await tab.getByRole('status').filter({ hasText: 'Password has been reset successfully.' }).waitFor();
  assert.equal(await advice.count(), 0);

  const forgot = await open(t, '/forgot-password', { signedIn: false, answer: knows(() => 'refuse') });
  await askForLink(forgot.tab);
  await forgot.tab.getByRole('alert').filter({ hasText: 'Could not reach the server' }).waitFor();
  assert.equal(await saysNothing(forgot.tab), true, 'Forgot password keeps its words');
});

test('Set new password: afterwards it says that connected programs stay connected, for every link', async (t) => {
  for (const address of [`/reset-password#mail=${MAILED}`, `/reset-password#token=${TOKEN}`]) {
    const { tab } = await open(t, address, { signedIn: false });
    await tab.getByRole('button', { name: 'Reset password' }).waitFor();
    assert.equal(await tab.getByText('stay connected', { exact: false }).count(), 0);
    await setPassword(tab);
    await tab.getByText('Programs connected with their own key, such as Claude or Codex, stay connected after a reset. If somebody else may have known the old password, sign in and disconnect them in Settings, Personal AI connections.').waitFor();
  }
});

test('Profile: confirm your email, then Confirmed once the link was opened in another tab', async (t) => {
  let confirmed = false;
  const { tab, seen } = await open(t, '/profile', { mail: () => ({ confirmed, missed_messages: true }), answer: () => ({ status: 202, body: { status: 'queued' } }) });
  await tab.getByText('ada@example.test').waitFor();
  await tab.getByRole('button', { name: 'Confirm your email' }).click();
  await tab.getByText('Email sent.', { exact: false }).waitFor();
  assert.deepEqual(seen.map((call) => call.path), ['/api/auth/email/confirm-request']);
  await tab.getByRole('button', { name: 'Send again' }).waitFor();
  confirmed = true;
  await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
  await tab.getByText('Confirmed', { exact: true }).waitFor();
  assert.equal(await tab.getByRole('button').count(), 0);
});

test('Profile: a refusal says why', async (t) => {
  const { tab } = await open(t, '/profile', { mail: () => ({ confirmed: false, missed_messages: true }), answer: () => ({ status: 429, body: { error: 'You can ask for three emails an hour. Try again later.', code: 'RATE_LIMITED' } }) });
  await tab.getByRole('button', { name: 'Confirm your email' }).click();
  await tab.getByRole('alert').filter({ hasText: 'three emails an hour' }).waitFor();
});

test('Settings has one line, Home one that stays closed; confirmed or self-hosted there is none, and no address in Profile either', async (t) => {
  const mail = () => ({ confirmed: false, missed_messages: true });
  const settings = await open(t, '/settings', { mail });
  await settings.tab.getByText('Your email is not confirmed.', { exact: false }).waitFor();
  assert.equal(await settings.tab.getByRole('button').count(), 0, 'it cannot be closed in Settings');

  const home = await open(t, '/home', { mail });
  await home.tab.getByRole('button', { name: 'Close' }).click();
  assert.equal(await home.tab.getByTestId('confirm-email-line').count(), 0);
  await home.tab.goto('http://127.0.0.1/home');
  await home.tab.addScriptTag({ content: script });
  await home.tab.waitForTimeout(400);
  assert.equal(await home.tab.getByTestId('confirm-email-line').count(), 0, 'closed for good');

  for (const [address, state] of [['/settings', () => ({ confirmed: true, missed_messages: true })], ['/home', undefined], ['/settings', undefined], ['/profile', undefined], ['/switch', undefined]] as const) {
    const { tab } = await open(t, address, { mail: state });
    await tab.waitForTimeout(400);
    assert.equal(await tab.locator('#root').innerText(), '', `${address} shows nothing`);
  }
});

test('the switch in Notifications: on by default, saved when pressed, back when it could not be saved', async (t) => {
  let on = true;
  let reply: Reply = {};
  const { tab, seen } = await open(t, '/switch', { mail: () => ({ confirmed: false, missed_messages: on }), answer: () => reply });
  const box = tab.getByRole('checkbox', { name: /^Email me about messages I missed/ });
  assert.equal(await box.isChecked(), true);
  await tab.getByText('Starts once your email is confirmed.', { exact: false }).waitFor();
  reply = { status: 500 };
  await box.click();
  await tab.getByRole('alert').filter({ hasText: 'not saved' }).waitFor();
  assert.equal(await box.isChecked(), true);
  reply = {};
  on = false;
  await box.press('Space');
  await tab.waitForFunction(() => !(document.querySelector('input') as HTMLInputElement).checked && !(document.querySelector('input') as HTMLInputElement).disabled);
  assert.deepEqual(seen.filter((call) => call.path.startsWith('/api/auth/')).map((call) => [call.method, call.path, call.body]), Array(2).fill(['PATCH', '/api/auth/email/missed', { enabled: false }]));
});

test('use is reported when the app opens and then at most once a minute, not while the tab is left alone', async (t) => {
  const { tab, seen } = await open(t, '/app');
  await tab.getByText('at work').waitFor();
  await tab.waitForTimeout(150);
  assert.deepEqual(seen.map((call) => call.path), ['/api/auth/email/used']);
  await tab.evaluate(() => { const real = performance.now.bind(performance); performance.now = () => real() + 61_000; });
  await tab.waitForTimeout(300);
  assert.equal(seen.length, 1, 'nobody touched it');
  for (let i = 0; i < 5; i += 1) await tab.mouse.move(10 + i, 10);
  await tab.waitForTimeout(150);
  assert.equal(seen.length, 2);
});
