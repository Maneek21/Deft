// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { tapSize } from '../../test/mounted/tap-area';

// The Meeting notes row in the real event detail modal, mounted in Chromium
// (plan Task M9, carry-forward 3; fix round 1, T5; U15). Component harness:
// the modal alone, inside an AuthContext that gives only the session's cache
// scope, on U1's appHtml page with the app styles (globals.css with its tokens
// and component classes, and the Tailwind utilities of the calendar
// components and the shared controls).
// - The drive picker (a MenuSelect, U15) offers only the drives where the
//   person can create documents (edit or full access, not frozen), with My
//   drive first and chosen by default; the notes are created in the drive
//   picked (POST /api/calendar/events/:id/document { drive_id }, nothing for
//   My drive).
// - Attendees are named only from the viewer's GET /api/members (rule C4: the
//   server lists the people the viewer may see and masks the emails a guest
//   may not see).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

const EVENT = {
  id: 'event-1', title: 'Launch sync', body: 'Agenda', event_type: 'calendar_event', url: null, timestamp: '2026-11-30T10:00:00.000Z',
  source: 'native', viewer_is_owner: true, documents: [] as Array<{ id: string; title: string }>,
  metadata: { start: '2026-11-30T10:00:00.000Z', end: '2026-11-30T10:30:00.000Z', attendees: [] as unknown[], status: 'confirmed' },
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

/** GET /api/members as a member sees it: names with emails. */
const MEMBERS = [
  { id: 'u-olive', name: 'Olive Owner', email: 'olive@deft.test', kind: 'human', avatar_url: null, role: 'owner' },
  { id: 'u-mia', name: 'Mia Member', email: 'mia@deft.test', kind: 'human', avatar_url: null, role: 'member' },
];
/** The same list as a guest sees it: the server masks the emails of everyone but the viewer. */
const MEMBERS_FOR_GUEST = MEMBERS.map((member) => ({ ...member, email: null }));

const token = (claims: Record<string, string>) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

let bundled: string | null = null;
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const modal = path.join(web, 'src/components/calendar/event-detail-modal.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { EventDetailModal } from ${JSON.stringify(modal)};
import { AuthContext } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider, { value: { sessionCacheScope: 'mounted-session' } },
  createElement(EventDetailModal, { event: window.__deftEvent, onClose() { window.__closed = (window.__closed || 0) + 1; } })));`,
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
        // Creating the notes routes with useRouter: the navigable stub (U1), which changes the page's URL.
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/(link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  bundled = result.outputFiles[0].text as string;
  return bundled;
}

let page: string | null = null;
async function pageHtml(): Promise<string> {
  page ??= appHtml({ theme: 'dark', css: await appStyles(['src/components/calendar', 'src/components/controls']) });
  return page;
}

type Options = { event?: typeof EVENT; members?: unknown[]; touch?: boolean; width?: number };

async function open(browser: any, options: Options = {}) {
  const width = options.width ?? 390;
  const context = await browser.newContext({ reducedMotion: 'reduce',
    viewport: { width, height: 844 },
    ...(options.touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const created: unknown[] = [];
  const served: string[] = [];
  const html = await pageHtml();
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    served.push(url.pathname);
    if (url.pathname === '/calendar') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/api/drives' && request.method() === 'GET') return send(200, { drives: DRIVES, notes_move_pending: false });
    if (url.pathname === '/api/members' && request.method() === 'GET') return send(200, options.members ?? MEMBERS);
    if (url.pathname === '/api/calendar/events/event-1/document' && request.method() === 'POST') {
      const raw = request.postData();
      created.push(raw ? JSON.parse(raw) : null);
      return send(201, { document: { id: `doc-${created.length}` } });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/calendar`);
  await tab.evaluate(({ access, event }: { access: string; event: unknown }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__deftEvent = event;
  }, { access: token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }), event: options.event ?? EVENT });
  await tab.addScriptTag({ content: await bundle() });
  await tab.getByText('Launch sync').first().waitFor();
  return { context, tab, errors, created, served };
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
const PICKER = { name: 'Drive for the meeting notes' };

test('mounted T5: the picker offers My drive (the default) and the editable drives only, and the notes go to the drive picked', async () => {
  const browser = await launch();
  try {
    const { context, tab, errors, created } = await open(browser);
    const picker = tab.getByRole('button', PICKER);
    await picker.waitFor();
    assert.equal((await picker.innerText()).trim(), 'My drive', 'My drive is chosen by default');
    await picker.click();
    const options = tab.getByRole('menuitemradio');
    await options.first().waitFor();
    assert.deepEqual((await options.allInnerTexts()).map((text: string) => text.trim()), ['My drive', 'Engineering'], 'view-only and frozen drives are not offered');
    // Escape closes only the top overlay (U8): the menu, not the event.
    await tab.keyboard.press('Escape');
    await options.first().waitFor({ state: 'hidden' });
    assert.equal(await tab.evaluate(() => (window as any).__closed ?? 0), 0, 'the event stays open');
    await picker.click();
    await tab.getByRole('menuitemradio', { name: 'Engineering' }).click();
    assert.equal((await picker.innerText()).trim(), 'Engineering');
    await tab.getByRole('button', { name: 'Start meeting notes', exact: true }).click();
    await tab.waitForFunction(() => window.location.pathname === '/d/doc-1');
    assert.equal(await tab.evaluate(() => window.location.pathname), '/d/doc-1', 'the new notes open');
    assert.deepEqual(created, [{ drive_id: 'eng' }], 'created in the drive picked');
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport at 390 px (overflow ${overflow}px)`);
    assert.deepEqual(errors, []);
    await context.close();

    // Left at the default, the notes go to My drive: no drive is sent.
    const again = await open(browser);
    await again.tab.getByRole('button', PICKER).waitFor();
    await again.tab.getByRole('button', { name: 'Start meeting notes', exact: true }).click();
    await again.tab.waitForFunction(() => window.location.pathname === '/d/doc-1');
    assert.deepEqual(again.created, [null]);
    assert.deepEqual(again.errors, []);
    await again.context.close();
  } finally {
    await browser.close();
  }
});

test('U15 (a, b): no native select in the dialog; at 390×844 with touch the button fills the row at 44 px and the picker is 44×44', async () => {
  const browser = await launch();
  try {
    const { context, tab, errors } = await open(browser, { touch: true });
    const dialog = tab.getByRole('dialog', { name: 'Launch sync' });
    await dialog.getByRole('button', PICKER).waitFor();
    assert.equal(await dialog.locator('select').count(), 0, 'no native select');
    assert.equal(await tab.locator('select').count(), 0, 'no native select anywhere');

    const row = tab.getByTestId('meeting-notes-create');
    const button = row.getByRole('button', { name: 'Start meeting notes', exact: true });
    const rowBox = (await row.boundingBox())!;
    const buttonBox = (await button.boundingBox())!;
    assert.ok((await tapSize(button)).height >= 44, `the button takes 44 px of height (${JSON.stringify(buttonBox)})`);
    assert.ok(Math.abs(buttonBox.width - rowBox.width) <= 1, `the button is as wide as the row (${buttonBox.width} vs ${rowBox.width})`);
    const pickerBox = (await row.getByRole('button', PICKER).boundingBox())!;
    const picker = await tapSize(row.getByRole('button', PICKER));
    assert.ok(picker.width >= 44 && picker.height >= 44, `the picker takes at least 44×44 (${JSON.stringify(pickerBox)})`);
    assert.ok(pickerBox.y >= buttonBox.y + buttonBox.height, '"in [drive]" sits under the button');
    // Fix round 1: the close button is the shared icon button, 44×44 here.
    const closeBox = (await dialog.getByRole('button', { name: 'Close', exact: true }).boundingBox())!;
    assert.ok(closeBox.width >= 44 && closeBox.height >= 44, `the close button is at least 44×44 (${JSON.stringify(closeBox)})`);
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('U15 (c): an event with notes shows the linked row with the document title and "Open"', async () => {
  const browser = await launch();
  try {
    const event = { ...EVENT, documents: [{ id: 'doc-7', title: 'Launch sync, 30 Nov' }] };
    const { context, tab, errors } = await open(browser, { event });
    const linked = tab.getByTestId('meeting-notes-linked');
    await linked.waitFor();
    assert.equal(await linked.getAttribute('href'), '/d/doc-7');
    const text = await linked.innerText();
    assert.ok(text.includes('Launch sync, 30 Nov'), text);
    assert.ok(text.includes('Open'), text);
    assert.equal(await tab.getByRole('button', { name: /Start meeting notes/ }).count(), 0, 'nothing to start');
    assert.equal(await tab.getByRole('button', PICKER).count(), 0, 'no picker');
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('U15 (d): attendees are named from the viewer\'s members by email; an unknown email shows the email; a guest (emails masked) sees no names', async () => {
  const attendees = [
    { email: 'Olive@Deft.test', responseStatus: 'accepted' },
    { email: 'stranger@example.test', responseStatus: 'needsAction' },
  ];
  const event = { ...EVENT, metadata: { ...EVENT.metadata, attendees } };
  const browser = await launch();
  try {
    const member = await open(browser, { event, width: 1280 });
    const rows = member.tab.getByTestId('event-attendee');
    await member.tab.getByText('Olive Owner').waitFor();
    const texts = (await rows.allInnerTexts()).map((text: string) => text.replace(/\s+/g, ' ').trim());
    assert.ok(texts[0]!.includes('Olive Owner') && texts[0]!.includes('Going'), texts[0]);
    assert.ok(!texts[0]!.includes('Olive@Deft.test'), 'the name replaces the email');
    assert.ok(texts[1]!.includes('stranger@example.test') && texts[1]!.includes('No reply'), texts[1]);
    assert.deepEqual(member.errors, []);
    await member.context.close();

    const guest = await open(browser, { event, width: 1280, members: MEMBERS_FOR_GUEST });
    await guest.tab.getByText('Olive@Deft.test').waitFor();
    // The members list was served (with every email masked), and still no name shows.
    for (let tries = 0; !guest.served.includes('/api/members') && tries < 80; tries += 1) await guest.tab.waitForTimeout(50);
    assert.ok(guest.served.includes('/api/members'), 'the members list was asked for');
    await guest.tab.waitForTimeout(200);
    const body = await guest.tab.locator('body').innerText();
    assert.ok(!body.includes('Olive Owner'), 'no name for a masked email');
    assert.ok(!body.includes('Mia Member'));
    assert.deepEqual(guest.errors, []);
    await guest.context.close();
  } finally {
    await browser.close();
  }
});
