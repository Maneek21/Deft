import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// Settings, Workspace in the real AuthProvider, the invitation page and the app's side menu, in Chromium with the
// network replaced: what each sends, and what a person sees of the workspace's name and logo.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => ({}); export const useSearchParams = () => new URLSearchParams(window.location.search); const router = { push() {}, replace(to) { window.__sentTo = to; }, refresh() {}, back() {}, prefetch() {} }; export const useRouter = () => router;',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const token = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url')}.signature`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const LOGO = '/api/workspace/logo/11111111-1111-4111-8111-111111111111.png';

async function bundle(contents: string): Promise<string> {
  const out = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return out.outputFiles[0].text;
}

let browser: any;
let settings = '', invite = '', frame = '';
before(async () => {
  const root = `import { createRoot } from 'react-dom/client'; import { AuthProvider } from '@/lib/auth-context';`;
  [settings, invite, frame] = await Promise.all([
    bundle(`${root} import { useAuth } from '@/lib/auth-context'; import { WorkspaceBrand } from '@/components/workspace-logo';
      function Elsewhere() { const { org, updateOrg } = useAuth(); window.__live = updateOrg; return <nav aria-label="Side menu"><WorkspaceBrand org={org} /></nav>; }
      import { Toasts } from '@/components/toast'; import Layout from '@/app/(app)/settings/workspace/layout'; import Page from '@/app/(app)/settings/workspace/page';
      createRoot(document.getElementById('root')).render(<AuthProvider><Elsewhere /><Layout><Page /></Layout><Toasts /></AuthProvider>);`),
    bundle(`${root} import { InviteAccept } from '@/app/invite/invite-accept';
      createRoot(document.getElementById('root')).render(<AuthProvider><InviteAccept token="invitation" /></AuthProvider>);`),
    frameScript(),
  ]);
  // With scroll bars, as a person has them.
  browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'], ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Call = { method: string; path: string; body: any; type: string; bytes: Buffer | null };
type State = { name: string; logo_url: string | null; timezone: string; timezone_chosen: boolean };

async function open(t: any, { role = 'owner', zone = 'Asia/Calcutta', state = {}, answer, before: wait }: {
  role?: string; zone?: string; state?: Partial<State>; answer?: (call: Call, state: State) => { status: number; body?: unknown } | undefined; before?: (call: Call) => Promise<void> | void;
} = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: zone, locale: 'en-GB' });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const now: State = { name: 'Acorn', logo_url: null, timezone: 'UTC', timezone_chosen: false, ...state };
  const calls: Call[] = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'Viewer', email: 'v@example.test', timezone: 'UTC', role }, org: { id: 'org', name: now.name, slug: 'org', logo_url: now.logo_url } });
    const isJson = (request.headers()['content-type'] ?? '').includes('json');
    const call: Call = { method: request.method(), path: url.pathname, body: isJson && request.postData() ? JSON.parse(request.postData()) : null, type: request.headers()['content-type'] ?? '', bytes: request.postDataBuffer() };
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'image/png', body: PNG });
    calls.push(call);
    const said = answer?.(call, now);
    if (said) return json(said.body ?? { error: 'No', code: 'NO' }, said.status);
    if (call.path.startsWith('/api/workspace/logo/')) return route.fulfill({ contentType: 'image/png', body: PNG });
    if (call.path === '/api/workspace/logo') now.logo_url = call.method === 'POST' ? LOGO : null;
    if (call.method === 'PATCH') Object.assign(now, call.body, call.body.timezone ? { timezone_chosen: true } : {});
    const saved = { id: 'org', ...now };
    await wait?.(call);
    return json(saved);
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate((access: string) => { localStorage.setItem('deft-access-token', access); localStorage.setItem('deft-refresh-token', access); }, token);
  await tab.addScriptTag({ content: settings });
  return { tab, calls, writes: () => calls.filter((call) => call.method !== 'GET'), button: (name: string) => tab.getByRole('button', { name, exact: true }) };
}

test('the name is saved trimmed, and only when it is another one', async (t) => {
  const { tab, writes, button } = await open(t);
  const field = tab.getByRole('textbox', { name: 'Workspace name' });
  await field.waitFor();
  assert.equal(await button('Save name').isDisabled(), true);
  await field.fill('   ');
  assert.equal(await button('Save name').isDisabled(), true);
  await field.fill('Oak & Sons');
  await field.press('Enter');
  await tab.getByText('Name saved').waitFor();
  assert.deepEqual(writes().map(({ method, path: at, body }) => ({ method, at, body })), [{ method: 'PATCH', at: '/api/workspace', body: { name: 'Oak & Sons' } }]);
  assert.equal(await button('Save name').isDisabled(), true);
});

test('a refused change says why beside it and keeps what was typed', async (t) => {
  const { tab, button } = await open(t, { answer: (call) => (call.method === 'PATCH' ? { status: 400, body: { error: 'Use a name of 1 to 80 characters.', code: 'VALIDATION_ERROR' } } : undefined) });
  await tab.getByRole('textbox', { name: 'Workspace name' }).fill('Oak');
  await button('Save name').click();
  assert.equal(await tab.getByRole('alert').textContent(), 'Use a name of 1 to 80 characters.');
  assert.equal(await tab.getByRole('textbox', { name: 'Workspace name' }).inputValue(), 'Oak');
});

test('a page that cannot load says so and can be tried again', async (t) => {
  let down = true;
  const { tab, button } = await open(t, { answer: (call) => (call.path === '/api/workspace' && down ? { status: 500 } : undefined) });
  await tab.getByText('Could not load the workspace settings.').waitFor();
  down = false;
  await button('Try again').click();
  await tab.getByRole('textbox', { name: 'Workspace name' }).waitFor();
});

test('members and guests are sent away without a request', async (t) => {
  for (const role of ['member', 'guest']) {
    const { tab, calls } = await open(t, { role });
    await tab.getByTestId('settings-page-not-available').waitFor();
    assert.equal(await tab.evaluate(() => (window as any).__sentTo), '/settings?unavailable=1');
    assert.equal(calls.filter((call) => call.path.startsWith('/api/workspace')).length, 0);
  }
});

test('the viewer’s own zone is offered while none was chosen, and set by one press', async (t) => {
  const { tab, writes, button } = await open(t);
  await button('Use Asia/Kolkata').waitFor();
  assert.equal(writes().length, 0, 'nothing changes by itself');
  await button('Use Asia/Kolkata').click();
  await tab.getByText('Time zone saved').waitFor();
  assert.deepEqual(writes().map((call) => call.body), [{ timezone: 'Asia/Kolkata' }]);
  assert.equal(await button('Use Asia/Kolkata').count(), 0);
  assert.equal(await tab.getByRole('combobox').inputValue(), 'Asia/Kolkata');

  for (const quiet of [{ state: { timezone_chosen: true } }, { zone: 'UTC' }, { state: { timezone: 'Europe/Paris', timezone_chosen: true } }]) {
    const other = await open(t, quiet);
    await other.tab.getByRole('combobox').waitFor();
    assert.equal(await other.tab.getByText('This workspace still uses UTC.').count(), 0, JSON.stringify(quiet));
  }
});

test('UTC is kept with one press, and the offer does not come back', async (t) => {
  const { tab, writes, button } = await open(t);
  await button('Keep UTC').click();
  await tab.getByText('Time zone stays UTC').waitFor();
  assert.deepEqual(writes().map((call) => call.body), [{ timezone: 'UTC' }]);
  assert.equal(await tab.getByText('This workspace still uses UTC.').count(), 0);
  assert.equal(await tab.getByRole('combobox').inputValue(), 'UTC');
  assert.equal(await tab.evaluate(() => document.activeElement?.id), 'workspace-zone', 'the keyboard stays with the time zone');
  await tab.evaluate((text: string) => { document.body.innerHTML = '<div id="root"></div>'; const script = document.createElement('script'); script.textContent = text; document.body.append(script); }, settings);
  await tab.getByRole('combobox').waitFor();
  assert.equal(await button('Keep UTC').count(), 0);
});

test('a newer name from another person stays when the answer to this one comes late', async (t) => {
  let goOn!: () => void;
  const held = new Promise<void>((resolve) => { goOn = resolve; });
  const { tab, button } = await open(t, { before: (call) => (call.method === 'PATCH' ? held : undefined) });
  await tab.getByRole('textbox', { name: 'Workspace name' }).fill('Oak');
  await button('Save name').click();
  // Everybody hears of Oak, then of Elm, then of the first name again; the answer about Oak is still on its way.
  for (const name of ['Oak', 'Elm', 'Acorn']) await tab.evaluate((next: string) => (window as any).__live({ id: 'org', name: next, logo_url: null }), name);
  goOn();
  await tab.getByText('Name saved').waitFor();
  assert.equal(await tab.locator('nav [data-workspace-name]').textContent(), 'Acorn');
});

test('pasting into the closed field searches for what was pasted', async (t) => {
  const { tab } = await open(t);
  const field = tab.getByRole('combobox', { name: 'Workspace time zone' });
  const name = tab.getByRole('textbox', { name: 'Workspace name' });
  await name.fill(' new york ');
  await name.press('ControlOrMeta+A');
  await name.press('ControlOrMeta+C');
  await field.focus();
  await field.press('ControlOrMeta+V');
  assert.deepEqual(await tab.getByRole('option').allTextContents(), ['America/New York']);
  await field.press('Escape');
  // Not every browser says with the change what was pasted.
  await field.evaluate((element: HTMLElement) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', ' new york ');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  assert.deepEqual(await tab.getByRole('option').allTextContents(), ['America/New York']);
  assert.equal((await field.inputValue()).trim(), 'new york');
});

test('the list scrolls by dragging its scroll bar and stays open', async (t) => {
  const { tab, writes } = await open(t);
  const field = tab.getByRole('combobox', { name: 'Workspace time zone' });
  await tab.addStyleTag({ content: '[role=listbox] { height: 200px; overflow-y: scroll; } [role=listbox]::-webkit-scrollbar { width: 16px; } [role=listbox]::-webkit-scrollbar-thumb { background: gray; }' });
  await field.click();
  const list = tab.getByRole('listbox');
  await list.evaluate((element: HTMLElement) => { element.scrollTop = 0; });
  // A page that takes the press on the list itself stops the drag in some browsers.
  await tab.evaluate(() => { document.addEventListener('mousedown', (event) => { (window as any).__taken = event.defaultPrevented; }); });
  const box = await list.boundingBox();
  await tab.mouse.move(box.x + box.width - 8, box.y + 12);
  await tab.mouse.down();
  await tab.mouse.move(box.x + box.width - 8, box.y + 120, { steps: 5 });
  await tab.mouse.up();
  assert.equal(await tab.evaluate(() => (window as any).__taken), false);
  assert.ok(await list.evaluate((element: HTMLElement) => element.scrollTop) > 500);
  assert.equal(await tab.evaluate(() => document.activeElement?.id), 'workspace-zone', 'the field keeps the keyboard');
  await field.press('Tab');
  assert.equal(await list.count(), 0, 'leaving the field still closes the list');
  assert.equal(writes().length, 0);
});

test('nothing is chosen while the zone is being saved', async (t) => {
  let goOn!: () => void;
  const held = new Promise<void>((resolve) => { goOn = resolve; });
  const { tab } = await open(t, { before: (call) => (call.method === 'PATCH' ? held : undefined) });
  const field = tab.getByRole('combobox', { name: 'Workspace time zone' });
  await field.click();
  // Saved from elsewhere on the page while the list is open.
  const listed = await tab.evaluate(() => new Promise<boolean>((resolve) => {
    const input = document.querySelector<HTMLInputElement>('#workspace-zone')!;
    new MutationObserver(() => { if (input.disabled) resolve(document.querySelector('[role=listbox]') !== null); }).observe(input, { attributes: true });
    [...document.querySelectorAll('button')].find((one) => one.textContent === 'Use Asia/Kolkata')!.click();
  }));
  assert.equal(listed, false);
  await tab.locator('#workspace-zone:disabled').waitFor();
  assert.equal(await tab.getByRole('listbox').count(), 0);
  goOn();
  await tab.getByText('Time zone saved').waitFor();
  assert.equal(await tab.getByRole('listbox').count(), 0, 'and the list does not come back by itself');
  assert.equal(await field.inputValue(), 'Asia/Kolkata');
});

test('a zone is found by typing and picked with the keyboard, and Escape leaves the choice', async (t) => {
  const { tab, writes, button } = await open(t, { state: { timezone: 'Europe/Paris', timezone_chosen: true } });
  const field = tab.getByRole('combobox', { name: 'Workspace time zone' });
  await field.click();
  assert.equal(await field.getAttribute('aria-expanded'), 'true');
  assert.match(await tab.locator('[aria-selected="true"]').textContent(), /^Europe\/Paris/);
  await field.pressSequentially('nowhere');
  await tab.getByText('No time zone matches “nowhere”.').waitFor();
  await field.press('Escape');
  assert.equal(await field.inputValue(), 'Europe/Paris');
  assert.equal(await button('Save time zone').isDisabled(), true);
  await field.click();
  await field.pressSequentially('new yo');
  const option = tab.getByRole('option');
  assert.deepEqual(await option.allTextContents(), ['America/New York']);
  assert.equal(await field.getAttribute('aria-activedescendant'), await option.getAttribute('id'));
  await field.press('Enter');
  assert.equal(await field.inputValue(), 'America/New York');
  assert.equal(writes().length, 0, 'picked is not saved');
  await button('Save time zone').click();
  await tab.getByText('Time zone saved').waitFor();
  assert.deepEqual(writes().map((call) => call.body), [{ timezone: 'America/New_York' }]);
});

test('a chosen logo is sent as a small square with the whole picture in it, and removed after a question', async (t) => {
  const { tab, writes, button } = await open(t);
  await button('Upload logo').waitFor();
  // Four times as wide as it is tall, red to both ends.
  const wide = Buffer.from(await tab.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1600; canvas.height = 400;
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'red';
    context.fillRect(0, 0, 1600, 400);
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
  await tab.locator('input[type=file]').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: wide });
  await tab.getByText('Logo saved').waitFor();
  const sent = writes()[0]!;
  assert.equal(`${sent.method} ${sent.path}`, 'POST /api/workspace/logo');
  assert.match(sent.type, /^multipart\/form-data; boundary=/);
  const start = sent.bytes!.indexOf('\r\n\r\n') + 4;
  const picture = sent.bytes!.subarray(start, sent.bytes!.lastIndexOf('\r\n--'));
  const seen = await tab.evaluate(async (data: string) => {
    const image = new Image();
    image.src = data;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const [left, right, top] = [[3, 256], [508, 256], [256, 20]].map(([x, y]) => [...context.getImageData(x!, y!, 1, 1).data]);
    return { size: [image.naturalWidth, image.naturalHeight], left: left!, right: right!, top: top! };
  }, `data:image/webp;base64,${picture.toString('base64')}`);
  assert.deepEqual(seen.size, [512, 512]);
  for (const end of [seen.left, seen.right]) assert.ok(end[0]! > 240 && end[3] === 255, 'nothing is cut off');
  assert.equal(seen.top[3], 0, 'the rest is see-through');
  await tab.getByRole('img', { name: 'Workspace logo' }).waitFor();

  await button('Remove logo').click();
  assert.equal(writes().length, 1, 'asked first');
  await tab.getByRole('dialog').getByRole('button', { name: 'Remove logo' }).click();
  await tab.getByText('Logo removed').waitFor();
  assert.equal(writes()[1]!.method, 'DELETE');
  await button('Upload logo').waitFor();
});

test('a file that is no logo is refused before it is sent', async (t) => {
  const { tab, writes, button } = await open(t);
  await button('Upload logo').waitFor();
  const pick = async (mimeType: string, buffer: Buffer, says: string) => {
    await tab.locator('input[type=file]').setInputFiles({ name: 'logo', mimeType, buffer });
    await tab.getByRole('alert').filter({ hasText: says }).waitFor();
  };
  await pick('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'Use a PNG, JPEG or WebP image.');
  await pick('image/png', Buffer.alloc(2 * 1024 * 1024 + 1), 'The logo must be 2 MB or smaller.');
  await pick('image/png', Buffer.from('not a picture'), 'Could not read that image.');
  assert.equal(writes().length, 0);
});

test('a picture is known by its bytes, whatever the browser calls it', async (t) => {
  const { tab, writes, button } = await open(t);
  await button('Upload logo').waitFor();
  const picture = async (type: string) => Buffer.from(await tab.evaluate((as: string) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    canvas.getContext('2d')!.fillRect(0, 0, 8, 8);
    return canvas.toDataURL(as).split(',')[1];
  }, type), 'base64');
  const choose = (type: string, bytes: Buffer) => tab.evaluate(([as, data]: [string, string]) => {
    const files = new DataTransfer();
    files.items.add(new File([Uint8Array.from(atob(data), (one) => one.charCodeAt(0))], 'logo', { type: as }));
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    input.files = files.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, [type, bytes.toString('base64')]);
  let sent = 0;
  for (const [type, as] of [['', 'image/png'], ['', 'image/jpeg'], ['', 'image/webp'], ['application/octet-stream', 'image/png']] as const) {
    await choose(type, await picture(as));
    sent += 1;
    for (let tries = 0; tries < 100 && writes().length < sent; tries += 1) await tab.waitForTimeout(20);
    assert.equal(writes().length, sent, `${as} called “${type}”`);
    await tab.locator('button:has-text("Replace logo"):enabled').waitFor();
  }
  for (const [type, bytes] of [['', Buffer.from('hello')], ['image/png', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)])]] as const) {
    await choose(type, bytes);
    await tab.getByRole('alert').filter({ hasText: type ? 'Could not read that image.' : 'Use a PNG, JPEG or WebP image.' }).waitFor();
  }
  assert.equal(writes().length, sent);
});

test('an invitation shows the workspace’s logo when it has one, and Deft’s when it has none or it cannot be read', async (t) => {
  for (const [has_logo, readable, workspace] of [[true, true, 1], [true, false, 0], [false, false, 0]] as const) {
    const tab = await browser.newPage();
    t.after(() => tab.close());
    const asked: unknown[] = [];
    await tab.route('**/*', (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/invite') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname === '/api/invites/preview') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ org_name: 'Oak & Sons', org_slug: 'oak', has_logo, inviter_name: 'Ada', email: 'new@example.test', role: 'member', already_accepted: false, expires_at: null }) });
      if (url.pathname === '/api/invites/logo') {
        asked.push(JSON.parse(route.request().postData()));
        return readable ? route.fulfill({ contentType: 'image/png', body: PNG }) : route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Logo not found","code":"NOT_FOUND"}' });
      }
      return route.fulfill({ contentType: 'image/png', body: PNG });
    });
    await tab.goto('http://127.0.0.1/invite');
    await tab.addScriptTag({ content: invite });
    await tab.getByRole('heading', { name: 'Join Oak & Sons' }).waitFor();
    if (workspace) await tab.locator('img[alt="Oak & Sons"]').waitFor();
    else await tab.locator('img[alt="Deft"]').first().waitFor({ state: 'attached' });
    assert.equal(await tab.locator('img[alt="Oak & Sons"]').count(), workspace);
    assert.equal(await tab.locator('img[alt="Deft"]').count() > 0, !workspace);
    assert.deepEqual(asked, has_logo ? [{ token: 'invitation' }] : []);
  }
});

test('the side menu shows the name and logo, and follows a change without a reload', async (t) => {
  const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  t.after(() => tab.close());
  await tab.route('**/*', (route: any) => (route.request().url() === `${ORIGIN}/dashboard`
    ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.fulfill({ contentType: 'image/png', body: PNG })));
  await tab.goto(`${ORIGIN}/dashboard`);
  await tab.evaluate(([server, data]: [string, object]) => {
    (window as any).__deftTestOrg = { name: 'Acorn', logo_url: null };
    (window as any).__deftTestUser = { timezone: 'Europe/Paris' };
    (window as any).__deftTestData = data;
    (window as any).__deftApiOverride = (0, eval)(server);
  }, [SERVER, { spaces: SPACES, people: PEOPLE }]);
  await tab.addScriptTag({ content: frame });
  const name = tab.locator('aside [data-workspace-name]').first();
  await name.waitFor();
  assert.equal(await name.textContent(), 'Acorn');
  assert.equal(await tab.locator('aside [data-workspace-logo]').count(), 0);
  assert.ok(await tab.locator('aside img[alt="Deft"]').count() > 0);
  const say = (event: object) => tab.evaluate((payload: object) => (window as any).__deftDeliver('workspace:updated', payload), event);
  await say({ id: 'another', name: 'Not ours', logo_url: null });
  assert.equal(await name.textContent(), 'Acorn');
  await say({ id: 'org-1', name: 'Oak & Sons', logo_url: LOGO });
  await tab.getByText('Oak & Sons', { exact: true }).first().waitFor();
  await tab.locator('aside [data-workspace-logo]').first().waitFor();
  assert.equal(await tab.locator('aside img[alt="Deft"]').count(), 0);
  await say({ id: 'org-1', name: 'Oak & Sons', logo_url: null });
  await tab.locator('aside img[alt="Deft"]').first().waitFor({ state: 'attached' });
});

test('the bar on a phone shows the workspace’s logo and name, and cuts a long name before the icons', async (t) => {
  const long = 'The Extraordinarily Long Name Of A Workspace That Goes On And On';
  const css = await appStyles(['src/app/(app)/layout.tsx', 'src/components']);
  for (const [name, logo_url] of [['Acorn', null], [long, null], ['Acorn', LOGO], [long, LOGO]] as const) {
    const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
    t.after(() => tab.close());
    await tab.route('**/*', (route: any) => (route.request().url() === `${ORIGIN}/dashboard`
      ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.fulfill({ contentType: 'image/png', body: PNG })));
    await tab.goto(`${ORIGIN}/dashboard`);
    await tab.evaluate(([server, data, org]: [string, object, object]) => {
      (window as any).__deftTestOrg = org;
      (window as any).__deftTestUser = { timezone: 'Europe/Paris' };
      (window as any).__deftTestData = data;
      (window as any).__deftApiOverride = (0, eval)(server);
    }, [SERVER, { spaces: SPACES, people: PEOPLE }, { name, logo_url }]);
    await tab.addScriptTag({ content: frame });
    const bar = tab.locator('[data-app-bar]');
    const shown = bar.locator('[data-workspace-name]');
    await shown.waitFor();
    assert.equal(await shown.textContent(), name);
    assert.equal(await bar.getByRole('link', { name }).count(), 1);
    assert.equal(await bar.locator('[data-workspace-logo]').count(), logo_url ? 1 : 0);
    assert.equal(await bar.locator('img[alt="Deft"]').count() > 0, !logo_url);
    const [text, search] = await Promise.all([shown.boundingBox(), bar.getByRole('button', { name: /search/i }).first().boundingBox()]);
    assert.ok(text.x + text.width <= search.x && search.x + search.width <= 390, 'the icons keep their place');
    assert.equal(await shown.evaluate((element: HTMLElement) => element.scrollWidth > element.clientWidth), name === long, 'only a long name is cut off');
  }
});
