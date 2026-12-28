import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The real /f/[fileId] page inside the real AuthProvider, mounted in Chromium with the API
// mocked, at 390×844 with touch.
// Evidence run 47852120861 (#708): on a phone the breadcrumb's drive link carried
// `deft-row-link`, whose touch-only ::after fills the nearest positioned ancestor. Over the file
// page that was most of the screen, so a tap on "Download version 1" (and the page's other
// controls) landed on the breadcrumb and opened the drive instead. Every control here must get
// its own tap, and the version download must ask for that version's bytes.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

const ORIGIN = 'http://127.0.0.1';

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const page = path.join(web, 'src/app/(app)/f/[fileId]/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import DriveFileRoute from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
window.__deftTestParams = { fileId: 'file1' };
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(DriveFileRoute)));`,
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
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/app/(app)/f', 'src/components/drive', 'src/components/controls']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

const NOTES_V1 = 'Kickoff notes\n- Venue shortlist\n';
const FILE = {
  id: 'file1', drive_id: 'd1', folder_id: null, name: 'kickoff-notes.txt', size_bytes: 40, mime_type: 'text/plain', kind: 'text',
  version_count: 2, preview: 'text', download_only: false,
  created_by: 'viewer', created_at: '2026-12-01T00:00:00Z', updated_by: 'viewer', updated_at: '2026-12-02T00:00:00Z',
};
const VERSIONS = [
  { id: 'v2', version_number: 2, created_by: 'viewer', created_at: '2026-12-02T00:00:00Z', size_bytes: 40, mime_type: 'text/plain', current: true },
  { id: 'v1', version_number: 1, created_by: 'viewer', created_at: '2026-12-01T00:00:00Z', size_bytes: NOTES_V1.length, mime_type: 'text/plain', current: false },
];

/** The API's files switch as /api/drive-files/capabilities answers it, and whether the server can be reached; a test may flip them. */
type Switch = { on: boolean; status?: number; away?: boolean };

async function openPhone(browser: any, files: Switch = { on: true }, file: typeof FILE = FILE) {
  const { js, css } = await bundle();
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  tab.setDefaultTimeout(6000);
  /** Every request for a file's bytes: its path and query. */
  const contentRequests: string[] = [];
  /** Every request for this file's data (detail, versions, preview, bytes), and when it was made. */
  const fileRequests: Array<{ path: string; at: number }> = [];
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/f/file1') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (url.pathname === '/api/auth/me') {
      return send(200, { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } });
    }
    if (files.away) return route.abort();
    if (request.method() === 'PATCH' && url.pathname === '/api/drive-files/file1') return send(200, { file: Object.assign(file, request.postDataJSON()) });
    if (request.method() !== 'GET') return route.abort();
    if (url.pathname === '/api/members') return send(200, [{ id: 'viewer', name: 'Viewer' }]);
    if (url.pathname === '/api/drive-files/capabilities') {
      if (files.status) return send(files.status, { error: 'Not found', code: 'NOT_FOUND' });
      return send(200, { files_enabled: files.on, max_file_bytes: 1_000_000, pdf_viewer: false });
    }
    if (url.pathname.startsWith('/api/drive-files/file1')) fileRequests.push({ path: url.pathname, at: Date.now() });
    if (url.pathname === '/api/drive-files/file1') {
      return send(200, {
        file, drive: { id: 'd1', name: 'Launch plans', kind: 'workspace' }, folders: [],
        role: 'full', can_edit: true, can_see_versions: true, can_delete_forever: false,
      });
    }
    if (url.pathname === '/api/drive-files/file1/versions') return send(200, { versions: VERSIONS });
    if (url.pathname === '/api/drive-files/file1/links') return send(200, { enabled: true, links: [] });
    if (url.pathname === '/api/drive-files/file1/preview') return send(200, { kind: 'text', text: 'Kickoff notes (revised)', truncated: false });
    if (url.pathname === '/api/drive-files/file1/content') {
      contentRequests.push(`${url.pathname}${url.search}`);
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: NOTES_V1 });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/f/file1`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: js });
  if (files.on) await tab.getByRole('button', { name: 'Download version 1' }).waitFor();
  return { tab, contentRequests, fileRequests };
}

/** What a tap at the middle of `locator` would reach: true when it is the control itself (or inside it). */
async function tapReaches(tab: any, locator: any): Promise<{ reaches: boolean; hit: string }> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert.ok(box, 'the control has a box');
  const handle = await locator.elementHandle();
  return tab.evaluate(({ el, x, y }: { el: Element; x: number; y: number }) => {
    const hit = document.elementFromPoint(x, y);
    const label = hit?.closest('[aria-label]')?.getAttribute('aria-label') ?? hit?.textContent?.trim().slice(0, 40) ?? '';
    return { reaches: Boolean(hit && el.contains(hit)), hit: hit ? `${hit.tagName.toLowerCase()} (${label})` : 'nothing' };
  }, { el: handle, x: box.x + box.width / 2, y: box.y + box.height / 2 });
}

test('mounted: at 390×844 with touch every control on the file page gets its own tap (the breadcrumb link stays in its own box)', async () => {
  const browser = await launch();
  try {
    const { tab } = await openPhone(browser);
    const controls = [
      tab.getByRole('button', { name: 'Download', exact: true }),
      tab.getByRole('button', { name: 'Upload new version' }),
      tab.getByRole('button', { name: 'More actions for kickoff-notes.txt' }),
      tab.getByRole('button', { name: 'Download version 2' }),
      tab.getByRole('button', { name: 'Download version 1' }),
    ];
    for (const control of controls) {
      const name = await control.getAttribute('aria-label') ?? (await control.innerText()).trim();
      const { reaches, hit } = await tapReaches(tab, control);
      assert.ok(reaches, `a tap on "${name}" reaches it, not ${hit}`);
    }
    // The breadcrumb's link is still its own target.
    const crumb = tab.getByRole('navigation', { name: 'Where this file is' }).getByRole('link', { name: 'Launch plans' });
    assert.equal((await tapReaches(tab, crumb)).reaches, true, 'the breadcrumb link takes its own tap');
    const crumbBox = await crumb.boundingBox();
    assert.ok(crumbBox && crumbBox.height >= 44, `the breadcrumb link is at least 44 px tall on touch (${crumbBox?.height})`);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: on a phone, tapping Download on version 1 asks for version 1 and stays on the file', async () => {
  const browser = await launch();
  try {
    const { tab, contentRequests } = await openPhone(browser);
    await tab.getByRole('button', { name: 'Download version 1' }).tap();
    const end = Date.now() + 3000;
    while (contentRequests.length === 0 && Date.now() < end) await tab.waitForTimeout(50);
    assert.deepEqual(contentRequests, ['/api/drive-files/file1/content?version=v1']);
    assert.equal(new URL(tab.url()).pathname, '/f/file1', 'the tap did not open the drive');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: a file renamed while the server is away keeps the typed name, and says so in the window', async () => {
  const browser = await launch();
  try {
    const server: Switch = { on: true };
    const { tab } = await openPhone(browser, server, { ...FILE });
    await tab.getByRole('button', { name: 'More actions for kickoff-notes.txt' }).click();
    await tab.getByRole('menuitem', { name: 'Rename' }).click();
    const box = tab.getByRole('dialog', { name: 'Rename file' });
    await box.getByRole('textbox', { name: 'File name' }).fill('venue-notes.txt');
    server.away = true;
    await box.getByRole('button', { name: 'Rename' }).click();
    await box.getByRole('alert').getByText('Could not reach the server. Check your connection and try again.').waitFor();
    await box.getByRole('button', { name: 'Rename' }).and(tab.locator(':enabled')).waitFor();
    assert.equal(await box.getByRole('textbox', { name: 'File name' }).inputValue(), 'venue-notes.txt');
    assert.equal(await tab.getByText('Couldn’t load this file.').count(), 0, 'the page stays under it');
    await box.getByRole('button', { name: 'Cancel' }).click();
    await box.waitFor({ state: 'detached' });
    assert.equal(await tab.getByText('Could not reach the server.').count(), 0, 'what the window said goes with it');
    await tab.getByRole('button', { name: 'More actions for kickoff-notes.txt' }).click();
    await tab.getByRole('menuitem', { name: 'Rename' }).click();
    await box.getByRole('textbox', { name: 'File name' }).fill('venue-notes.txt');
    await box.getByRole('button', { name: 'Rename' }).click();
    await box.getByRole('alert').waitFor();
    server.away = false;
    await box.getByRole('button', { name: 'Rename' }).click();
    await box.waitFor({ state: 'detached' });
    await tab.getByRole('button', { name: 'More actions for venue-notes.txt' }).waitFor();
    assert.equal(await tab.getByRole('alert').count(), 0, 'and nothing says any longer that it failed');
    await tab.close();
  } finally {
    await browser.close();
  }
});

// The PDF viewer switched off on the server (DEFT_PDF_VIEWER_ENABLED=false; it is on by default):
// a PDF shows the download card, which says why there is no preview, and the file's bytes are
// not fetched until Download is pressed. With DEFT_PDF_OFF_SHOT set to a folder, the card is
// saved there (evidence is made on CI only).
const PDF_OFF = 'PDF preview is turned off on this server. Download the file to view it.';
const PDF_FILE = { ...FILE, name: 'venue-contract.pdf', mime_type: 'application/pdf', kind: 'pdf', preview: 'none' };

test('mounted: PDF viewer switched off, a PDF shows the download card saying preview is turned off on this server', async () => {
  const browser = await launch();
  try {
    const { tab, contentRequests } = await openPhone(browser, { on: true }, PDF_FILE);
    const card = tab.locator('[data-preview="download"]');
    await card.getByText(PDF_OFF, { exact: true }).waitFor();
    assert.equal(await tab.getByText('coming soon').count(), 0);
    assert.equal(await card.getByRole('button', { name: 'Download' }).count(), 1);
    assert.deepEqual(contentRequests, [], 'the bytes are not fetched for a preview');
    const dir = process.env.DEFT_PDF_OFF_SHOT;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      await tab.screenshot({ path: path.join(dir, 'pdf-off-card-390.png') });
      await tab.setViewportSize({ width: 1280, height: 800 });
      await card.waitFor();
      await tab.screenshot({ path: path.join(dir, 'pdf-off-card-1280.png') });
    }
    await tab.close();
  } finally {
    await browser.close();
  }
});

// The files switch (DEFT_DRIVE_FILES_ENABLED) off: the file page shows no file and asks for
// nothing about it, whether it opens while files are off or was open when they went off.
const OFF = 'Files aren’t switched on in this workspace.';

test('mounted: files switched off, the file page asks for nothing about the file and shows none of it', async () => {
  const browser = await launch();
  try {
    const { tab, fileRequests } = await openPhone(browser, { on: false });
    await tab.getByText(OFF).waitFor();
    await tab.waitForTimeout(500);
    assert.deepEqual(fileRequests.map((r) => r.path), [], 'no request for the file, its versions, preview or bytes');
    assert.equal(await tab.getByRole('button', { name: 'Download', exact: true }).count(), 0);
    assert.equal(await tab.getByRole('button', { name: 'Upload new version' }).count(), 0);
    assert.equal(await tab.getByText('kickoff-notes.txt').count(), 0, 'the file’s name is not shown');
    await tab.close();
  } finally {
    await browser.close();
  }
});

// Off two ways: the API says files_enabled: false, or the capabilities route itself is gone (404).
for (const [how, turnOff] of [
  ['files_enabled: false', (files: Switch) => { files.on = false; }],
  ['a 404 from capabilities', (files: Switch) => { files.status = 404; }],
] as const) test(`mounted: an open file page whose files are then switched off (${how}) drops the cached file and asks for nothing more`, async () => {
  const browser = await launch();
  try {
    const files: Switch = { on: true };
    const { tab, fileRequests } = await openPhone(browser, files);
    // The file's detail and versions are in the page's cache now. Switch files off and let the
    // page check again, as it does when the window gets focus back.
    turnOff(files);
    // SWR 2.5 re-reads on focus only 5 s after a key mounts (focusThrottleInterval).
    await tab.waitForTimeout(5500);
    // The same focus may re-read the file alongside the switch (the API answers 404 once files are
    // off); from the moment the page knows they are off, nothing more is asked for.
    await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await tab.getByText(OFF).waitFor();
    const off = Date.now();
    await tab.waitForTimeout(1000);
    assert.deepEqual(fileRequests.filter((r) => r.at >= off).map((r) => r.path), [], 'nothing about the file is asked for once files are off');
    assert.equal(await tab.getByRole('button', { name: 'Download', exact: true }).count(), 0);
    assert.equal(await tab.getByRole('button', { name: 'Upload new version' }).count(), 0);
    assert.equal(await tab.getByRole('button', { name: 'Download version 1' }).count(), 0);
    assert.equal(await tab.getByText('kickoff-notes.txt').count(), 0, 'the cached file’s name is gone');
    await tab.close();
  } finally {
    await browser.close();
  }
});
