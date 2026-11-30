import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// "Notes for this meeting" in the real event detail modal, mounted in
// Chromium (plan Task M9, carry-forward 3; fix round 1, T5). The drive picker
// offers only the drives where the person can create documents (edit or full
// access, not frozen), with My drive first and chosen by default; the notes
// are created in the drive picked (POST /api/calendar/events/:id/document
// { drive_id }, nothing for My drive).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => ({}); export const useSearchParams = () => new URLSearchParams(window.location.search); export const useRouter = () => ({ push(href) { window.__pushed = href; }, replace() {}, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

const EVENT = {
  id: 'event-1', title: 'Launch sync', body: 'Agenda', event_type: 'calendar_event', url: null, timestamp: '2026-11-30T10:00:00.000Z',
  source: 'native', viewer_is_owner: true, documents: [],
  metadata: { start: '2026-11-30T10:00:00.000Z', end: '2026-11-30T10:30:00.000Z', attendees: [], status: 'confirmed' },
};

const drive = (id: string, extra: Record<string, unknown>) => ({
  id, name: id, icon: null, kind: 'open', system_key: null, role: 'edit', default_role: null, frozen: false, pinned: false,
  admin_listed: false, is_member: true, is_mine: false, owner_name: null, ...extra,
});
const DRIVES = [
  drive('mine', { name: 'My drive', kind: 'personal', is_mine: true, role: 'full' }),
  drive('eng', { name: 'Engineering', role: 'edit' }),
  drive('handbook', { name: 'Handbook', role: 'view' }),
  drive('old', { name: 'Old team', role: 'edit', frozen: true }),
];

const token = (claims: Record<string, string>) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

let bundled: string | null = null;
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const modal = path.join(web, 'src/components/calendar/event-detail-modal.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { EventDetailModal } from ${JSON.stringify(modal)};
createRoot(document.getElementById('root')).render(createElement(EventDetailModal, { event: ${JSON.stringify(EVENT)}, onClose() {} }));`,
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
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  bundled = result.outputFiles[0].text as string;
  return bundled;
}

async function open(browser: any) {
  const tab = await browser.newPage({ viewport: { width: 390, height: 800 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const created: unknown[] = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/calendar') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>' });
    if (url.pathname === '/api/drives' && request.method() === 'GET') return send(200, { drives: DRIVES, notes_move_pending: false });
    if (url.pathname === '/api/calendar/events/event-1/document' && request.method() === 'POST') {
      const raw = request.postData();
      created.push(raw ? JSON.parse(raw) : null);
      return send(201, { document: { id: `doc-${created.length}` } });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/calendar`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: await bundle() });
  await tab.getByText('Launch sync').first().waitFor();
  return { tab, errors, created };
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

test('mounted T5: the picker offers My drive (the default) and the editable drives only, and the notes go to the drive picked', async () => {
  const browser = await launch();
  try {
    const { tab, errors, created } = await open(browser);
    const picker = tab.getByRole('combobox', { name: 'Drive for the meeting notes' });
    await picker.waitFor();
    assert.equal(await picker.inputValue(), '', 'My drive is chosen by default');
    assert.deepEqual(await picker.locator('option').allTextContents(), ['My drive', 'Engineering'], 'view-only and frozen drives are not offered');
    await picker.selectOption({ label: 'Engineering' });
    await tab.getByRole('button', { name: 'Notes for this meeting' }).click();
    await tab.waitForFunction(() => (window as any).__pushed === '/d/doc-1');
    assert.deepEqual(created, [{ drive_id: 'eng' }], 'created in the drive picked');
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport at 390 px (overflow ${overflow}px)`);
    assert.deepEqual(errors, []);
    await tab.close();

    // Left at the default, the notes go to My drive: no drive is sent.
    const again = await open(browser);
    await again.tab.getByRole('combobox', { name: 'Drive for the meeting notes' }).waitFor();
    await again.tab.getByRole('button', { name: 'Notes for this meeting' }).click();
    await again.tab.waitForFunction(() => (window as any).__pushed === '/d/doc-1');
    assert.deepEqual(again.created, [null]);
    assert.deepEqual(again.errors, []);
    await again.tab.close();
  } finally {
    await browser.close();
  }
});
