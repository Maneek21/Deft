import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real invite acceptance screen inside the real AuthProvider, mounted in
// Chromium. Someone else (B) is signed in in this browser. Accepting an admin
// invite on a hosted cell answers with an enrol-only token: B must be signed
// out before setup, so the invitee does not finish setup and land as B.
// Setup then ends with the invitee signed in, also when they looked at another
// app or window meanwhile.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push: window.__go, replace: window.__go, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const A = { access: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a1' }), refresh: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a2' }) };
const B = { access: token({ id: 'user-b', org_id: 'org', sid: 'session-b', jti: 'b1' }), refresh: token({ id: 'user-b', org_id: 'org', sid: 'session-b', jti: 'b2' }) };

for (const inApp of [false, true]) for (const twoStep of [true, false]) test(`accepting an ${twoStep ? 'admin invite that needs two-step setup' : 'invite without two-step setup'} signs out whoever was signed in${twoStep ? ', and setup signs the invitee in' : ''}${inApp ? ', and the phone app forgets their keys first' : ''}`, async () => {
  const accept = path.join(web, 'src/app/invite/invite-accept.tsx');
  const setup = path.join(web, 'src/app/two-step-setup/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const bundle = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { InviteAccept } from ${JSON.stringify(accept)};
import TwoStepSetupPage from ${JSON.stringify(setup)};
import { AuthProvider } from ${JSON.stringify(auth)};
// One provider for both pages, as in the app.
window.__went = [];
function Pages() {
  const [at, setAt] = useState('/invite');
  window.__go = (href) => { window.__went.push(href); setAt(href); };
  return at === '/two-step-setup' ? createElement(TwoStepSetupPage) : createElement(InviteAccept, { token: 'invite-token' });
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Pages)));`,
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
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage();
    const enrolledWith: string[] = [];
    tab.setDefaultTimeout(6000);
    await tab.route('**/*', (route: any) => {
      const url = new URL(route.request().url());
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/invite' || url.pathname === '/welcome') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname === '/api/auth/me') {
        const id = route.request().headers().authorization === `Bearer ${A.access}` ? 'user-a' : 'user-b';
        return json({ user: { id, name: id, email: `${id}@example.test`, timezone: 'UTC' }, org: { id: 'org', name: 'Org', slug: 'org' } });
      }
      if (url.pathname === '/api/invites/preview') {
        return json({ org_name: 'Org', org_slug: 'org', inviter_name: 'Owner', email: 'a@example.test', role: 'admin', already_accepted: false, expires_at: null });
      }
      if (url.pathname === '/api/invites/accept') {
        if (!twoStep) return json({ user: { id: 'user-a', name: 'A', email: 'a@example.test' }, org_id: 'org', accessToken: A.access, refreshToken: A.refresh });
        return json({ user: { id: 'user-a', name: 'A', email: 'a@example.test' }, org_id: 'org', two_step: { status: 'enrolment_required', token: 'tsc_enrol_only', expires_at: '' } });
      }
      if (url.pathname === '/api/auth/two-step/enrol/start') {
        enrolledWith.push(route.request().headers().authorization);
        return json({ secret: 'JBSWY3DPEHPK3PXP', otpauth_url: 'otpauth://totp/Deft:a?secret=JBSWY3DPEHPK3PXP' });
      }
      if (url.pathname === '/api/auth/two-step/enrol/confirm') {
        return json({ recovery_codes: ['AAAA-BBBB-CCCC-0000'], user: { id: 'user-a' }, org_id: 'org', accessToken: A.access, refreshToken: A.refresh });
      }
      return route.abort();
    });
    await tab.goto('http://127.0.0.1/invite');
    await tab.evaluate(({ access, refresh }: { access: string; refresh: string }) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', refresh);
    }, B);
    // Each call with the session that was stored at that moment.
    if (inApp) await tab.evaluate(`window.asked = []; window.deftApp = { version: 1, platform: 'ios',
      call: async (method) => { asked.push([method, localStorage.getItem('deft-access-token')]); return {}; } }; undefined`);
    await tab.addScriptTag({ content: bundle.outputFiles[0].text });
    await tab.getByPlaceholder('At least 8 characters').fill('a-long-password');
    await tab.getByRole('button', { name: 'Join Org' }).click();
    const setUp = tab.getByRole('button', { name: 'Set up two-step verification' });
    if (twoStep) await setUp.waitFor();
    else await tab.waitForFunction(() => (window as any).__went.includes('/welcome'));
    const after = await tab.evaluate(() => ({
      access: localStorage.getItem('deft-access-token'),
      refresh: localStorage.getItem('deft-refresh-token'),
      enrol: sessionStorage.getItem('deft-two-step-enrol-token'),
    }));
    assert.deepEqual(after, twoStep ? { access: null, refresh: null, enrol: 'tsc_enrol_only' } : { ...A, enrol: null });
    if (inApp) assert.deepEqual((await tab.evaluate(() => (window as any).asked))[0], ['push.disable', B.access]);
    if (!twoStep) return;
    await setUp.click();
    await tab.getByLabel('Code from the app').waitFor();
    // Away to the authenticator app, and back.
    await tab.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await tab.getByLabel('Code from the app').fill('123456');
    await tab.getByRole('button', { name: 'Turn on two-step verification' }).click();
    await tab.getByTestId('two-step-recovery-codes').waitFor();
    assert.deepEqual(enrolledWith, ['Bearer tsc_enrol_only']);
    assert.deepEqual(await tab.evaluate(() => ({
      access: localStorage.getItem('deft-access-token'),
      refresh: localStorage.getItem('deft-refresh-token'),
      went: (window as any).__went,
    })), { ...A, went: ['/two-step-setup'] });
    await tab.getByText('I have saved these').click();
    await tab.getByRole('button', { name: 'Continue' }).click();
    await tab.waitForURL('http://127.0.0.1/welcome');
  } finally {
    await browser.close();
  }
});
