import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real two-step setup screen inside the real AuthProvider, mounted in
// Chromium. Next.js runtime pieces are stubbed and the API is answered by
// page.route. Setup runs with an enrol-only token, so confirming hands back a
// new session; it must not be installed over someone else's sign-in.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const A = { access: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a1' }), refresh: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a2' }) };
const B = { access: token({ id: 'user-b', org_id: 'org', sid: 'session-b', jti: 'b1' }), refresh: token({ id: 'user-b', org_id: 'org', sid: 'session-b', jti: 'b2' }) };
const CODES = Array.from({ length: 10 }, (_, i) => `AAAA-BBBB-CCCC-${String(i).padStart(4, '0')}`);
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const OTPAUTH_URL = `otpauth://totp/Deft:a%40example.test?secret=${SECRET}&issuer=Deft&algorithm=SHA1&digits=6&period=30`;
type Seen = { url: string; body: string };

async function mountSetup(signedInBefore?: { access: string; refresh: string }) {
  const enrolment = path.join(web, 'src/components/two-step-enrolment.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { TwoStepEnrolment } from ${JSON.stringify(enrolment)};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(TwoStepEnrolment, { enrolToken: 'tsc_enrol_only', onFinished() {} })));`,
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
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  const seen: Seen[] = [];
  await tab.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    seen.push({ url: url.href, body: route.request().postData() ?? '' });
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/two-step-setup') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname === '/api/auth/me') {
      return json({ user: { id: 'user-b', name: 'B', email: 'b@example.test', timezone: 'UTC' }, org: { id: 'org', name: 'Org', slug: 'org' } });
    }
    if (url.pathname === '/api/auth/two-step/enrol/start') return json({ secret: SECRET, otpauth_url: OTPAUTH_URL });
    if (url.pathname === '/api/auth/two-step/enrol/confirm') {
      return json({ recovery_codes: CODES, user: { id: 'user-a' }, org_id: 'org', accessToken: A.access, refreshToken: A.refresh });
    }
    return route.abort();
  });
  await tab.goto('http://127.0.0.1/two-step-setup');
  if (signedInBefore) {
    await tab.evaluate(({ access, refresh }: { access: string; refresh: string }) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', refresh);
    }, signedInBefore);
  }
  await tab.addScriptTag({ content: bundle.outputFiles[0].text });
  await tab.getByRole('button', { name: 'Set up two-step verification' }).click();
  await tab.getByLabel('Code from the app').waitFor();
  return { tab, seen, close: () => browser.close() };
}

async function confirm(tab: any) {
  await tab.getByLabel('Code from the app').fill('123456');
  await tab.getByRole('button', { name: 'Turn on two-step verification' }).click();
  await tab.getByTestId('two-step-recovery-codes').waitFor();
  assert.equal(await tab.getByTestId('two-step-recovery-codes').innerText(), CODES.join('\n'), 'the recovery codes are shown either way');
  return tab.evaluate(() => localStorage.getItem('deft-refresh-token'));
}

test('finishing setup installs the session it hands back when nobody else signed in', async () => {
  const f = await mountSetup();
  try {
    assert.equal(await confirm(f.tab), A.refresh);
  } finally {
    await f.close();
  }
});

test('setup opened while someone is signed in (a reload after another sign-in) keeps their session', async () => {
  const f = await mountSetup(B);
  try {
    assert.equal(await confirm(f.tab), B.refresh, "B's sign-in is kept");
  } finally {
    await f.close();
  }
});

test('a sign-in as someone else in another tab after setup began is not replaced by the setup session', async () => {
  const f = await mountSetup();
  try {
    // Another tab signs in as B: shared storage changes before this tab hears of it.
    await f.tab.evaluate(({ access, refresh }: { access: string; refresh: string }) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', refresh);
    }, B);
    assert.equal(await confirm(f.tab), B.refresh, "B's sign-in is kept");
  } finally {
    await f.close();
  }
});

/** The dark modules the drawn path paints, as "x,y" keys. */
function paintedModules(d: string): Set<string> {
  const painted = new Set<string>();
  const runs = [...d.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)];
  assert.equal(runs.map((r) => r[0]).join(''), d, 'the path is only row runs of whole modules');
  for (const [, x, y, run] of runs) {
    for (let i = 0; i < Number(run); i += 1) painted.add(`${Number(x) + i},${y}`);
  }
  return painted;
}

test('the setup step shows a QR code of exactly the otpauth URL, drawn in the page, and the key still', async () => {
  const f = await mountSetup();
  try {
    const qr = f.tab.getByRole('img', { name: 'QR code for your authenticator app' });
    await qr.waitFor();
    const drawn = await qr.evaluate((el: Element) => ({
      tag: el.tagName.toLowerCase(),
      width: el.getAttribute('width'),
      viewBox: el.getAttribute('viewBox'),
      background: el.querySelector('rect')?.getAttribute('fill'),
      backgroundSize: [el.querySelector('rect')?.getAttribute('width'), el.querySelector('rect')?.getAttribute('height')],
      ink: el.querySelector('path')?.getAttribute('fill'),
      d: el.querySelector('path')?.getAttribute('d') ?? '',
      images: el.querySelectorAll('image, img, foreignObject').length,
    }));
    assert.equal(drawn.tag, 'svg', 'inline SVG, not an image fetched from somewhere');
    assert.equal(drawn.images, 0);
    assert.equal(drawn.width, '192');
    assert.equal(drawn.background, '#FFFFFF', 'white square whatever the theme');
    assert.equal(drawn.ink, '#000000', 'dark modules whatever the theme');

    // The same encoder in Node, fed the URL the server sent, paints the same modules.
    const { encode } = require('uqr');
    const expected = encode(OTPAUTH_URL, { ecc: 'M', border: 4 });
    assert.equal(drawn.viewBox, `0 0 ${expected.size} ${expected.size}`);
    assert.deepEqual(drawn.backgroundSize, [String(expected.size), String(expected.size)]);
    const painted = paintedModules(drawn.d);
    const want = new Set<string>();
    expected.data.forEach((row: boolean[], y: number) => row.forEach((dark, x) => { if (dark) want.add(`${x},${y}`); }));
    assert.deepEqual(painted, want, 'the QR encodes exactly the otpauth URL');
    for (const key of painted) {
      const [x, y] = key.split(',').map(Number);
      assert.ok(x >= 4 && y >= 4 && x < expected.size - 4 && y < expected.size - 4, 'a quiet zone of at least 4 modules');
    }

    // Order: the scan instruction, the QR, then the typed-key fallback.
    const text = await f.tab.locator('form').innerText();
    const scan = text.indexOf('Scan this QR code with your authenticator app, then enter the 6-digit code it shows.');
    const fallback = text.indexOf("Can't scan it? Enter this key instead:");
    assert.ok(scan >= 0 && fallback > scan, 'scan first, key as the fallback');
    const order = await f.tab.locator('form').evaluate((form: Element) => {
      const svg = form.querySelector('svg[role="img"]')!;
      const key = form.querySelector('[data-testid="two-step-secret"]')!;
      return Boolean(svg.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert.ok(order, 'the QR comes before the setup key');
    assert.equal(await f.tab.getByTestId('two-step-secret').innerText(), SECRET.replace(/(.{4})/g, '$1 ').trim(), 'the setup key is still shown');
    assert.equal(await f.tab.getByRole('link', { name: 'Open in an authenticator app on this device' }).getAttribute('href'), OTPAUTH_URL);

    // While the QR shows nothing is fetched; confirming makes the one confirm call.
    const before = f.seen.length;
    await confirm(f.tab);
    assert.deepEqual(f.seen.slice(before).map((r) => new URL(r.url).pathname), ['/api/auth/two-step/enrol/confirm']);
    const paths = f.seen.map((r) => new URL(r.url).pathname);
    assert.ok(paths.every((p) => ['/api/auth/me', '/api/auth/two-step/enrol/confirm', '/api/auth/two-step/enrol/start', '/two-step-setup'].includes(p)), `only the page and the enrol calls: ${paths.join(', ')}`);
    assert.ok(f.seen.every((r) => !r.url.includes(SECRET) && !r.body.includes(SECRET) && !r.url.includes('otpauth') && !r.body.includes('otpauth')), 'the secret and the URL are never sent anywhere');

    // After confirm the QR and the key are gone, and the page no longer holds the secret.
    assert.equal(await f.tab.getByRole('img', { name: 'QR code for your authenticator app' }).count(), 0);
    assert.equal(await f.tab.getByTestId('two-step-secret').count(), 0);
    // The "I have saved these" box keeps its tick mounted, unshown, while it is unticked (motion 170).
    assert.equal(await f.tab.locator('svg:not(.deft-check-mark)').count(), 0);
    assert.ok(!(await f.tab.content()).includes(SECRET));
  } finally {
    await f.close();
  }
});
