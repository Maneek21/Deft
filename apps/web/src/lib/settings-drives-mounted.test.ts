import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Settings → Drives and Settings → Documents (plan U11, P10; design 3.10),
// mounted in Chromium: the real settings page components inside the real
// AuthProvider, with the navigable next/navigation stub, U1's appStyles and
// appHtml({ theme: 'dark' }). Built from members-admin-actions-mounted.
//
// Rule C4: the list of private drives without a manager is for owners and
// admins only. Members and guests never request /api/drives/without-manager
// and never see a private drive's name, even on a direct visit; nothing is
// requested before /api/auth/me has said who the viewer is; and when the tab
// signs in as someone else (the same mechanism as chat-documents-mounted's
// "signing in as someone else in the same tab"), the rows leave at once and no
// further request is made. Every case counts requests to the endpoint.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const TOKEN_A = token({ id: 'viewer', org_id: 'org', sid: 'session-a', jti: 'a1' });
const TOKEN_B = token({ id: 'member-b', org_id: 'org', sid: 'session-b', jti: 'b1' });

const UNMANAGED = [
  { id: 'arch', name: 'Archive', icon: null, member_count: 2, created_at: '2026-11-26T00:00:00Z' },
  { id: 'legal', name: 'Legal', icon: null, member_count: 1, created_at: '2026-11-26T00:00:00Z' },
];
const GATE = 'Only workspace owners and admins can see this page.';

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const drives = path.join(web, 'src/app/(app)/settings/drives/page.tsx');
  const documents = path.join(web, 'src/app/(app)/settings/documents/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${JSON.stringify(auth)};
import SettingsDrivesPage from ${JSON.stringify(drives)};
import SettingsDocumentsPage from ${JSON.stringify(documents)};
window.__deftTestParams = {};
const Page = window.location.pathname === '/settings/documents' ? SettingsDocumentsPage : SettingsDrivesPage;
// Signs this tab in as someone else, as chat-documents-mounted's switching harness does.
function SwitchSession() {
  const { user, login } = useAuth();
  return createElement('div', null,
    createElement('p', { 'data-testid': 'who' }, user ? user.id : 'nobody'),
    createElement('button', { type: 'button', onClick: () => { void login('member@example.test', 'password').catch(() => {}); } }, 'Sign in as the member'));
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(SwitchSession), createElement(Page)));`,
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
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        // AuthProvider routes with useRouter after a sign-in: the navigable stub, not a one-line one.
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/(link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/app/(app)/settings', 'src/components/drive', 'src/components/documents']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

async function launch() {
  return chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
}

type Role = 'owner' | 'admin' | 'member' | 'guest';
type Options = { role: Role; path?: '/settings/drives' | '/settings/documents'; meDelayMs?: number; empty?: boolean };

/** Opens the page signed in as `role` (TOKEN_A; TOKEN_B is always a member) and counts requests. */
async function open(browser: any, options: Options) {
  const { js, css } = await bundle();
  const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  tab.setDefaultTimeout(6000);
  const counts = { withoutManager: 0, meAsked: 0, meAnswered: 0, withoutManagerAfterSwitch: 0 };
  /** Every request to a document or drive endpoint, as "METHOD /path". */
  const documentRequests: string[] = [];
  const state = { switched: false };
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const auth = request.headers()['authorization'] ?? '';
    const send = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === options.path || (!options.path && url.pathname === '/settings/drives')) {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    }
    if (url.pathname === '/api/auth/me') {
      counts.meAsked += 1;
      const isB = auth.endsWith(TOKEN_B);
      const body = {
        user: { id: isB ? 'member-b' : 'viewer', name: isB ? 'Ben' : 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: isB ? 'member' : options.role },
        org: { id: 'org', name: 'Org', slug: 'org' },
      };
      const answer = () => { counts.meAnswered += 1; return send(body); };
      if (options.meDelayMs && !isB) { setTimeout(() => { void answer(); }, options.meDelayMs); return undefined; }
      return answer();
    }
    if (url.pathname === '/api/auth/login') { state.switched = true; return send({ accessToken: TOKEN_B, refreshToken: TOKEN_B }); }
    if (url.pathname.startsWith('/api/document') || url.pathname.startsWith('/api/drives')) {
      documentRequests.push(`${request.method()} ${url.pathname}`);
    }
    if (url.pathname === '/api/drives/without-manager') {
      counts.withoutManager += 1;
      if (state.switched) counts.withoutManagerAfterSwitch += 1;
      return send({ drives: options.empty ? [] : UNMANAGED });
    }
    if (url.pathname === '/api/document-settings' && request.method() === 'GET') return send({ agent_edit_mode: 'suggest_when_open' });
    return route.abort();
  });
  await tab.goto(`${ORIGIN}${options.path ?? '/settings/drives'}`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, TOKEN_A);
  await tab.addScriptTag({ content: js });
  return { tab, counts, documentRequests };
}

/** Waits until /api/auth/me has answered, then a little longer for any request it sets off to land. */
async function settled(tab: any, counts: { meAnswered: number }) {
  const deadline = Date.now() + 6000;
  while (counts.meAnswered < 1 && Date.now() < deadline) await tab.waitForTimeout(50);
  assert.ok(counts.meAnswered >= 1, 'signed in');
  await tab.waitForTimeout(400);
}

const text = (tab: any) => tab.evaluate('document.body.innerText') as Promise<string>;

for (const role of ['member', 'guest'] as const) {
  test(`Settings → Drives (U11 ${role === 'member' ? 'a' : 'b'}): a ${role}'s direct visit shows the gate, no drive names and makes no request`, async () => {
    const browser = await launch();
    try {
      const { tab, counts } = await open(browser, { role });
      await tab.getByText(GATE).waitFor();
      await settled(tab, counts);
      assert.equal(counts.withoutManager, 0, 'no request to /api/drives/without-manager');
      const body = await text(tab);
      assert.doesNotMatch(body, /Archive|Legal/);
      assert.doesNotMatch(body, /Drives without a manager/);
      assert.equal(await tab.getByRole('heading', { level: 1, name: 'Drives' }).count(), 1);
    } finally {
      await browser.close();
    }
  });
}

test('Settings → Drives (U11 c): nothing is requested before /api/auth/me answers, for a member or an admin', async () => {
  const browser = await launch();
  try {
    // A member: a skeleton while auth is out, then the gate; never a request.
    const member = await open(browser, { role: 'member', meDelayMs: 800 });
    await member.tab.locator('[data-settings-drives-loading] .skeleton').first().waitFor();
    assert.equal(member.counts.meAnswered, 0, 'auth has not answered yet');
    assert.equal(member.counts.withoutManager, 0, 'member: nothing before auth');
    await member.tab.getByText(GATE).waitFor();
    await settled(member.tab, member.counts);
    assert.equal(member.counts.withoutManager, 0, 'member: nothing after auth');
    assert.doesNotMatch(await text(member.tab), /Archive|Legal/);
    await member.tab.close();

    // An admin: nothing before auth, then exactly one request and both rows.
    const admin = await open(browser, { role: 'admin', meDelayMs: 800 });
    await admin.tab.locator('[data-settings-drives-loading] .skeleton').first().waitFor();
    assert.equal(admin.counts.meAnswered, 0, 'auth has not answered yet');
    assert.equal(admin.counts.withoutManager, 0, 'admin: nothing before auth');
    await admin.tab.getByText('Archive').waitFor();
    await admin.tab.getByText('Legal').waitFor();
    await settled(admin.tab, admin.counts);
    assert.equal(admin.counts.withoutManager, 1, 'admin: exactly one request');
  } finally {
    await browser.close();
  }
});

test('Settings → Drives (U11 d): an owner and an admin see the rows, each linking to the drive\'s Members tab; the empty list says so', async () => {
  const browser = await launch();
  try {
    for (const role of ['admin', 'owner'] as const) {
      const { tab, counts } = await open(browser, { role });
      await tab.getByRole('heading', { level: 2, name: 'Drives without a manager' }).waitFor();
      await tab.getByText('Archive').waitFor();
      await tab.getByText('Nobody in these private drives has full access. Open one to choose who manages it.').waitFor();
      const rows: Array<{ href: string | null; text: string }> = await tab.evaluate(() => Array.from(document.querySelectorAll('[data-unmanaged-drive]'))
        .map((el) => ({ href: el.getAttribute('href'), text: (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim() })));
      assert.deepEqual(rows, [
        { href: '/drive/arch?tab=members', text: 'Archive 2 members' },
        { href: '/drive/legal?tab=members', text: 'Legal 1 member' },
      ], role);
      assert.equal(await tab.getByText(GATE).count(), 0);
      await settled(tab, counts);
      assert.equal(counts.withoutManager, 1, `${role}: one request`);
      await tab.close();
    }
    const empty = await open(browser, { role: 'admin', empty: true });
    await empty.tab.getByText('Every private drive has a manager.').waitFor();
    assert.equal(await empty.tab.locator('[data-unmanaged-drive]').count(), 0);
    await settled(empty.tab, empty.counts);
    assert.equal(empty.counts.withoutManager, 1);
  } finally {
    await browser.close();
  }
});

test('Settings → Drives (U11 e): signing in as a member in the same tab drops the rows at once and asks nothing more', async () => {
  const browser = await launch();
  try {
    const { tab, counts } = await open(browser, { role: 'admin' });
    await tab.getByText('Archive').waitFor();
    await settled(tab, counts);
    assert.equal(counts.withoutManager, 1);

    await tab.getByRole('button', { name: 'Sign in as the member' }).click();
    // Watch the page until the member is signed in and the gate shows, and a little after.
    const sightings: string[] = [];
    const deadline = Date.now() + 5000;
    let gateAt: number | null = null;
    while (Date.now() < deadline && (gateAt === null || Date.now() - gateAt < 400)) {
      const body = await text(tab);
      if (/Archive|Legal/.test(body)) sightings.push(body.replace(/\s+/g, ' ').slice(0, 160));
      if (gateAt === null && body.includes(GATE)) gateAt = Date.now();
      await tab.waitForTimeout(25);
    }
    // The click's sign-out (setUser(null)) commits with the click itself, a discrete event.
    assert.deepEqual(sightings, [], 'the rows left at once');
    assert.ok(gateAt !== null, 'the gate shows');
    assert.equal(await tab.getByTestId('who').textContent(), 'member-b');
    assert.equal(await tab.locator('[data-unmanaged-drive]').count(), 0);
    assert.doesNotMatch(await text(tab), /Archive|Legal|Drives without a manager/);
    assert.equal(counts.withoutManagerAfterSwitch, 0, 'no request after the switch');
    assert.equal(counts.withoutManager, 1);
  } finally {
    await browser.close();
  }
});

test('Settings → Documents (U11 f): a member and a guest get the radiogroup, and GET /api/document-settings is the only document request', async () => {
  const browser = await launch();
  try {
    for (const role of ['member', 'guest'] as const) {
      const { tab, counts, documentRequests } = await open(browser, { role, path: '/settings/documents' });
      await tab.getByRole('heading', { level: 1, name: 'Documents' }).waitFor();
      const group = tab.getByRole('radiogroup', { name: 'Agent edits to shared documents' });
      await group.waitFor();
      assert.equal(await group.getByRole('radio').count(), 3, `${role}: three choices`);
      assert.equal(await group.getByRole('radio', { checked: true }).getAttribute('value'), 'suggest_when_open');
      await settled(tab, counts);
      assert.deepEqual([...new Set(documentRequests)], ['GET /api/document-settings'], `${role}: only the setting`);
      assert.equal(counts.withoutManager, 0);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});
