import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getUserTimezone, setUserTimezone } from '../lib/time';
import { currentSignOff, filesToAsk, signOffActivityText, signOffDay, signOffHeadline, signOffMarkOf, type SignOff } from '../lib/task-sign-offs';

// The sign-off of an open task, mounted in Chromium with the network replaced. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

let browser: any;
let script = '';
before(async () => {
  const from = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const out = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { TaskSignOff } from ${from('components/task-sign-off.tsx')};
import { SignOffMark } from ${from('components/sign-off-mark.tsx')};
const root = createRoot(document.getElementById('root'));
window.draw = (textVersion, changes) => root.render(createElement('div', null,
  createElement(TaskSignOff, { taskId: 't1', files: window.files, textVersion, changes, onFilesOutdated: () => { window.filesOutdated = (window.filesOutdated ?? 0) + 1; }, onMark: (mark) => { window.mark = mark; }, onTextOutdated: () => { window.outdated = (window.outdated ?? 0) + 1; } }),
  createElement(SignOffMark, { mark: { state: 'changed', person_name: 'Mei Tan' }, iconOnly: true })));
window.draw(window.textVersion);`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src'), 'lucide-react': require.resolve('lucide-react') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
afterEach(async () => { for (const context of browser?.contexts() ?? []) await context.close(); });
after(async () => { await browser?.close(); });

const request = (over: Partial<SignOff> = {}): SignOff => ({
  id: 'r1', status: 'waiting', version: 'v1', changed: null, person: { id: 'mei', name: 'Mei Tan' }, asked_by: { id: 'ben', name: 'Ben Okoro' },
  file: null, note: null, comment: null, asked_at: '2026-01-10T10:00:00.000Z', closed_at: null, person_unavailable: false, can_answer: false, can_take_back: false, ...over,
});
const signed = (over: Partial<SignOff> = {}) => request({ status: 'signed_off', closed_at: '2026-01-12T10:00:00.000Z', ...over });
const files = [
  { id: 'f1', filename: 'Poster.pdf', created_at: '2026-01-01T10:00:00.000Z' },
  { id: 'f2', filename: 'poster.pdf', created_at: '2026-01-02T10:00:00.000Z' },
];

type Server = { requests: SignOff[]; can_ask?: boolean; status?: number; people?: Array<{ id: string; name: string }>; refuse?: { status: number; body: unknown }; calls: Array<[string, unknown]> };
async function mount(server: Server, textVersion = 'v1') {
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: 'UTC' });
  await tab.clock.setFixedTime(new Date('2026-02-01T10:00:00.000Z'));
  tab.setDefaultTimeout(8000);
  await tab.route('**/*', async (route: any) => {
    const { pathname } = new URL(route.request().url()), method = route.request().method();
    if (pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (method !== 'GET') {
      server.calls.push([pathname, route.request().postDataJSON()]);
      return server.refuse ? json(server.refuse.status, server.refuse.body) : json(200, {});
    }
    if (pathname.endsWith('/people')) return json(200, { people: server.people ?? [{ id: 'ana', name: 'Ana Ruiz' }, { id: 'mei', name: 'Mei Tan' }] });
    return json(server.status ?? 200, { requests: server.requests, can_ask: server.can_ask ?? false });
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate(([version, list]: any[]) => { Object.assign(window, { textVersion: version, files: list }); }, [textVersion, files]);
  await tab.addScriptTag({ content: script });
  return tab;
}
const button = (tab: any, name: string) => tab.getByRole('button', { name, exact: true });

test('words: the current request, its day, its files and its activity', () => {
  const previousZone = getUserTimezone();
  try {
    setUserTimezone('UTC');
    const now = new Date('2026-02-01T10:00:00.000Z');
    assert.equal(signOffHeadline(signed(), now), 'Signed off by Mei Tan on Jan 12.');
    assert.match(signOffHeadline(signed(), new Date('2027-02-01T10:00:00.000Z')), /Jan 12, 2026/);
    assert.equal(signOffHeadline(request(), now), 'Waiting for Mei Tan to sign off.');
    assert.equal(signOffHeadline(request({ changed: 'text' }), now), 'Mei Tan was asked to sign off on Jan 10.');
    assert.equal(currentSignOff([signed(), request({ id: 'r2', status: 'taken_back' })])?.id, 'r1');
    assert.equal(currentSignOff([request({ status: 'replaced' })]), null);
    assert.deepEqual(filesToAsk(files).map((file) => file.id), ['f2']);
    assert.equal(signOffActivityText('sign_off_asked', 'Mei Tan: poster.pdf'), 'asked for sign-off from Mei Tan: poster.pdf');
    assert.equal(signOffActivityText('status_changed', 'done'), null);
  } finally {
    setUserTimezone(previousZone);
  }
});

test('days are those of the time zone of the app, the year too', () => {
  try {
    setUserTimezone('Pacific/Auckland');
    const late = '2025-12-31T12:00:00.000Z';
    assert.equal(signOffDay(late, new Date('2026-06-01T10:00:00.000Z')), 'Jan 1');
    assert.equal(signOffDay('2026-01-12T20:00:00.000Z', new Date('2026-02-01T10:00:00.000Z')), 'Jan 13');
    setUserTimezone('America/New_York');
    assert.equal(signOffDay(late, new Date('2026-06-01T10:00:00.000Z')), 'Dec 31, 2025');
    assert.equal(signOffDay('2026-01-01T03:00:00.000Z', new Date('2026-01-01T04:00:00.000Z')), 'Dec 31', 'the same year there');
  } finally { setUserTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone); }
});

test('the files to choose from: none that is refused, and of one name the later by time, then by id', () => {
  const file = (id: string, second: number, over: object = {}) => ({ id, filename: 'plan.pdf', created_at: `2026-01-01T10:00:0${second}.000Z`, ...over });
  const ids = (...list: Array<ReturnType<typeof file>>) => filesToAsk(list).map((one) => one.id);
  assert.deepEqual(ids(file('a', 1), file('b', 2, { refused: true })), ['a']);
  assert.deepEqual(ids(file('b', 1), file('a', 1)), ['b']);
  assert.deepEqual(ids(file('a', 1), file('b', 1)), ['b']);
  assert.deepEqual(ids(file('a', 2), file('b', 1)), ['a']);
});

test('the mark a card shows follows the current request', () => {
  assert.equal(signOffMarkOf([request({ status: 'taken_back' })]), null);
  assert.deepEqual(signOffMarkOf([signed(), request({ changed: 'text' })]), { state: 'changed', person_name: 'Mei Tan' });
  assert.deepEqual(signOffMarkOf([signed()]), { state: 'signed_off', person_name: 'Mei Tan' });
});

test('somebody who can no longer open the task was asked: nobody waits for them', () => {
  const previousZone = getUserTimezone();
  try {
    setUserTimezone('UTC');
    assert.equal(signOffHeadline(request({ person_unavailable: true }), new Date('2026-02-01T10:00:00.000Z')), 'Mei Tan was asked to sign off on Jan 10.');
  } finally {
    setUserTimezone(previousZone);
  }
});

test('what this person changes is read again at once', async () => {
  const server: Server = { requests: [signed()], calls: [] };
  const tab = await mount(server);
  await tab.getByText(/^Signed off by Mei Tan on/).waitFor();
  server.requests = [signed({ changed: 'text' })];
  server.can_ask = true;
  await tab.evaluate(() => (window as any).draw('v2', 1));
  await button(tab, 'Ask again').waitFor();
  assert.deepEqual(await tab.evaluate(() => (window as any).mark), { state: 'changed', person_name: 'Mei Tan' });
});

test('a chosen file that is gone is said in the window, and another choice can be sent', async () => {
  const server: Server = { requests: [], can_ask: true, calls: [] };
  const tab = await mount(server);
  await button(tab, 'Ask for sign-off').click();
  await tab.getByLabel('Who signs off').selectOption('mei');
  const what = tab.getByLabel('What to sign off');
  await what.selectOption('f2');
  await tab.evaluate(() => { (window as any).files = []; (window as any).draw('v1'); });
  await tab.getByRole('alert').getByText('poster.pdf was removed, or there is a newer version. Choose again.').waitFor();
  assert.equal(await button(tab, 'Ask').isDisabled(), true);
  assert.equal(await what.locator('option:checked').textContent(), 'Choose again');
  await what.selectOption('');
  await tab.getByText('Choose again').waitFor({ state: 'detached' });
  await button(tab, 'Ask').click();
  await tab.getByRole('dialog').waitFor({ state: 'detached' });
  assert.deepEqual(server.calls, [['/api/tasks/t1/sign-offs', { person_id: 'mei', file_id: null, note: null }]]);
});

test('a file the server no longer has makes the files be read again', async () => {
  const tab = await mount({ requests: [], can_ask: true, calls: [], refuse: { status: 400, body: { error: 'That file is not on this task, or cannot be opened.', code: 'FILE_UNAVAILABLE' } } });
  await button(tab, 'Ask for sign-off').click();
  await tab.getByLabel('Who signs off').selectOption('mei');
  await tab.getByLabel('What to sign off').selectOption('f2');
  await button(tab, 'Ask').click();
  await tab.getByRole('alert').getByText('That file is not on this task, or cannot be opened.').waitFor();
  assert.equal(await tab.evaluate(() => (window as any).filesOutdated), 1);
});

test('asking names a person, the newest version of a file and a note', async () => {
  const server: Server = { requests: [], can_ask: true, calls: [] };
  const tab = await mount(server);
  await button(tab, 'Ask for sign-off').click();
  assert.equal(await button(tab, 'Ask').isDisabled(), true);
  await tab.getByLabel('Who signs off').selectOption('mei');
  assert.deepEqual(await tab.getByLabel('What to sign off').locator('option').allTextContents(), ['Title and description, as they are now', 'poster.pdf (added Jan 2)']);
  await tab.getByLabel('What to sign off').selectOption('f2');
  await tab.getByLabel('Note (optional)').fill('Tonight');
  server.requests = [request({ can_take_back: true })];
  server.can_ask = false;
  await button(tab, 'Ask').click();
  await tab.getByText('Waiting for Mei Tan to sign off.').waitFor();
  assert.deepEqual(server.calls, [['/api/tasks/t1/sign-offs', { person_id: 'mei', file_id: 'f2', note: 'Tonight' }]]);
  assert.equal(await button(tab, 'Sign off').count(), 0, 'who asked does not answer');
  await button(tab, 'Take back').waitFor();
});

test('the person asked answers with the version on the screen, and changes need words', async () => {
  const server: Server = { requests: [request({ can_answer: true })], calls: [] };
  const tab = await mount(server);
  await button(tab, 'Ask for changes').click();
  assert.equal(await button(tab, 'Send').isDisabled(), true);
  await tab.getByLabel('What should change?').fill('Red, please');
  await button(tab, 'Cancel').click();
  server.requests = [signed()];
  server.refuse = undefined;
  await button(tab, 'Sign off').click();
  await tab.getByText(/Signed off by Mei Tan on Jan 12/).waitFor();
  assert.deepEqual(server.calls, [['/api/tasks/t1/sign-offs/r1/answer', { answer: 'signed_off', version: 'v1' }]]);
  await tab.waitForFunction(() => document.activeElement?.getAttribute('role') === 'status');
});

test('a text that is not the one asked about cannot be answered until it is read again', async () => {
  const tab = await mount({ requests: [request({ can_answer: true })], calls: [] }, 'older');
  await button(tab, 'Sign off').waitFor();
  assert.equal(await button(tab, 'Sign off').isDisabled(), true);
  assert.equal(await tab.evaluate(() => (window as any).outdated), 1);
  await tab.evaluate(() => (window as any).draw('v1'));
  await tab.waitForFunction(() => [...document.querySelectorAll('button')].some((one) => one.textContent === 'Sign off' && !one.disabled));
});

test('a refusal is said, and what is there now is shown', async () => {
  const server: Server = { requests: [request({ can_answer: true })], refuse: { status: 409, body: { error: 'This changed after you were asked.', code: 'SIGN_OFF_CHANGED' } }, calls: [] };
  const tab = await mount(server);
  await button(tab, 'Sign off').waitFor();
  server.requests = [request({ changed: 'text' })];
  server.can_ask = true;
  await button(tab, 'Sign off').click();
  await tab.getByRole('alert').getByText('This changed after you were asked.').waitFor();
  await button(tab, 'Ask again').waitFor();
  assert.equal(await button(tab, 'Sign off').count(), 0);
});

test('changed since, a person who cannot open it, and everything that happened in order', async () => {
  const tab = await mount({
    can_ask: true, calls: [],
    requests: [signed({ changed: 'file_newer', file: { id: 'f1', name: 'Poster.pdf' } }), request({ id: 'r2', person: { id: 'lee', name: 'Lee Moss' }, person_unavailable: true, note: 'Second look' })],
  });
  await tab.getByText('Lee Moss can no longer open this task. Ask somebody else.').waitFor();
  await tab.getByText(/^Lee Moss was asked to sign off on Jan 10/).waitFor();
  await button(tab, 'Show history').click();
  const lines = await tab.getByRole('listitem').allTextContents();
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Ben Okoro asked Mei Tan to sign off Poster\.pdf\./);
  assert.match(lines[1], /^Mei Tan signed off Poster\.pdf\. Changed since: there is a newer version of the file\./);
  assert.match(lines[2], /^Ben Okoro asked Lee Moss to sign off the title and description\.Second look/);
  await button(tab, 'Ask again').click();
  assert.equal(await tab.getByLabel('Who signs off').inputValue(), '', 'somebody else is chosen');
});

test('a failed read says so and can be tried again; the mark has words for a screen reader', async () => {
  const server: Server = { requests: [], can_ask: true, status: 500, calls: [] };
  const tab = await mount(server);
  await tab.getByRole('alert').getByText('Could not load the sign-off.').waitFor();
  server.status = 200;
  await button(tab, 'Try again').click();
  await button(tab, 'Ask for sign-off').waitFor();
  await tab.getByText('Changed since Mei Tan was asked to sign off').waitFor({ state: 'attached' });
});
