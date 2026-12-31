import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The event window, an inbox row and the event form, mounted in Chromium: a
// person on an event answers in both places and can change it; its organizer
// sees the answers and no buttons; the form says who won't be told. The
// meeting link and a location that is a web address open from the window.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'const params = {}; export const usePathname = () => window.location.pathname; export const useParams = () => params; import { useMemo, useSyncExternalStore } from "react"; const heard = (run) => { window.addEventListener("popstate", run); return () => window.removeEventListener("popstate", run); }; export const useSearchParams = () => { const search = useSyncExternalStore(heard, () => window.location.search); return useMemo(() => new URLSearchParams(search), [search]); }; const router = { push() {}, replace(to) { window.goTo(to); }, refresh() {}, back() {}, prefetch() {} }; export const useRouter = () => router;',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
let browser: any;
let script = '';
const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();

before(async () => {
  const from = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthContext } from ${from('lib/auth-context.tsx')};
import { EventDetailModal } from ${from('components/calendar/event-detail-modal.tsx')};
import { CreateEventModal } from ${from('components/calendar/create-event-modal.tsx')};
import { AttentionRow } from ${from('components/attention-row.tsx')};
import { eventRowParts } from ${from('components/calendar/event-reply.tsx')};
import CalendarPage from ${from('app/(app)/calendar/page.tsx')};
window.goTo = (to) => { history.replaceState(null, '', to); window.dispatchEvent(new PopStateEvent('popstate')); };
window.show = (what, value, role = 'member') => {
  const noop = () => {};
  const child = what === 'event' ? createElement(EventDetailModal, { event: value, onClose: noop, onAnswered: () => { window.told = (window.told ?? 0) + 1; } })
    : what === 'page' ? createElement(CalendarPage)
    : what === 'form' ? createElement(CreateEventModal, { onClose: noop, onCreated: () => { window.saved = true; }, editEvent: value })
    : createElement(AttentionRow, { item: value, ...eventRowParts(value, () => { window.done = true; }), onSeen: noop, onAcknowledge: noop, onResolve: noop, onSnooze: noop });
  createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider,
    { value: { user: { id: 'u-mia', email: 'Mia@Example.test', role }, org: { id: 'o' }, sessionCacheScope: 's' } }, child));
};`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', banner: { js: 'var process = { env: {} };' }, jsx: 'automatic',
    alias: { '@': path.join(web, 'src') }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const MEMBERS = [{ id: 'u-mia', name: 'Mia', email: 'mia@example.test' }, { id: 'u-noah', name: 'Noah', email: 'noah@example.test' }];
type Sent = { method: string; path: string; body: any };

async function open(what: 'event' | 'form' | 'row' | 'page', value: unknown, options: { role?: string; reply?: { status: number; code: string }; spaces?: unknown[]; members?: unknown[]; events?: any[]; address?: string; timezoneId?: string } = {}) {
  const tab = await browser.newPage(options.timezoneId ? { timezoneId: options.timezoneId } : {});
  tab.setDefaultTimeout(6000);
  const sent: Sent[] = [];
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/calendar') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (request.method() === 'POST' || request.method() === 'PATCH') {
      sent.push({ method: request.method(), path: url.pathname, body: request.postDataJSON() });
      return route.fulfill({ status: options.reply?.status ?? 200, headers, json: options.reply ? { error: 'x', code: options.reply.code } : {} });
    }
    if (url.pathname === '/api/members') return route.fulfill({ headers, json: options.role === 'guest' ? MEMBERS.map((m) => ({ ...m, email: null })) : [...MEMBERS, ...(options.members ?? [])] });
    if (url.pathname === '/api/spaces') return route.fulfill({ headers, json: options.spaces ?? [] });
    if (options.events && url.pathname === '/api/calendar') {
      // As the server does: the events of the days asked for, in the time zone asked for.
      const [from, to, timeZone] = [url.searchParams.get('from')!, url.searchParams.get('to')!, url.searchParams.get('tz')!];
      const dayOf = (event: any) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(event.timestamp));
      return route.fulfill({ headers, json: { tasks: [], documents: [], notes: [], reminders: [], events: options.events.filter((event) => dayOf(event) >= from && dayOf(event) <= to) } });
    }
    const one = options.events?.find((event) => url.pathname === `/api/calendar/events/${event.id}`);
    if (one) return route.fulfill({ headers, json: { event: one } });
    if (url.pathname === '/api/calendar/briefs') return route.fulfill({ headers, json: { briefs: [] } });
    return route.abort();
  });
  await tab.goto(`http://127.0.0.1${options.address ?? '/calendar'}`);
  await tab.addScriptTag({ content: script });
  await tab.evaluate(([w, v, r]: any) => (window as any).show(w, v, r), [what, value, options.role]);
  return { tab, sent };
}

const EVENT = {
  id: 'event-1', title: 'Planning', body: null, event_type: 'calendar_event', url: null, timestamp: at(24), source: 'native',
  viewer_is_owner: false, viewer_can_reply: true,
  metadata: { start: at(24), end: at(25), status: 'confirmed', attendees: [{ email: 'mia@example.test', displayName: 'Mia' }, { email: 'noah@example.test', displayName: 'Noah', responseStatus: 'declined' }] },
};
const pressed = (tab: any) => tab.locator('[role=group] button[aria-pressed=true]').allInnerTexts();

test('event window: a person on the event answers, and changes the answer', async () => {
  const { tab, sent } = await open('event', EVENT);
  const group = tab.getByRole('group', { name: 'Your answer to Planning' });
  await group.waitFor();
  assert.deepEqual(await pressed(tab), []);
  await group.getByRole('button', { name: 'Yes', exact: true }).click();
  await tab.getByTestId('event-attendee').filter({ hasText: 'Mia' }).getByText('Going').waitFor();
  assert.deepEqual(await pressed(tab), ['Yes']);
  await group.getByRole('button', { name: 'Maybe' }).focus();
  await tab.keyboard.press('Enter');
  await tab.getByTestId('event-attendee').filter({ hasText: 'Mia' }).getByText('Maybe').waitFor();
  assert.deepEqual(sent, [
    { method: 'POST', path: '/api/events/event-1/reply', body: { response: 'accepted' } },
    { method: 'POST', path: '/api/events/event-1/reply', body: { response: 'tentative' } },
  ]);
  assert.equal(await tab.evaluate(() => (window as any).told), 2);
  await tab.close();
});

test('event window: the organizer, and anybody who can\'t answer, gets no buttons', async () => {
  for (const change of [{ viewer_is_owner: true, viewer_can_reply: false }, { viewer_can_reply: false }, { viewer_can_reply: undefined }]) {
    const { tab } = await open('event', { ...EVENT, ...change });
    await tab.getByTestId('event-attendee').filter({ hasText: 'Noah' }).getByText('Declined').waitFor();
    assert.equal(await tab.getByRole('group', { name: /Your answer/ }).count(), 0);
    await tab.close();
  }
});

test('event window: an answer that was refused is said, and the old one stays', async () => {
  const { tab } = await open('event', EVENT, { reply: { status: 409, code: 'EVENT_PAST' } });
  await tab.getByRole('button', { name: 'No', exact: true }).click();
  await tab.getByRole('alert').getByText('This event is over.').waitFor();
  assert.deepEqual(await pressed(tab), []);
  await tab.close();
});

const ROW = {
  id: 'i1', kind: 'event_invite', lane: 'needs_you', priority: 'normal', state: 'open_seen', source_type: 'calendar', source_id: 'event-1',
  title: 'Invitation: Planning', body: 'stored', link: null, last_event_at: at(0), event_count: 1, snoozed_until: null, created_at: at(0), approval: null,
  metadata: { notice: 'invite', event_title: 'Planning', start: at(24), end: at(25) },
};

test('inbox row: the three answers, with no page to open for a guest', async () => {
  const { tab, sent } = await open('row', ROW, { role: 'guest' });
  await tab.getByRole('group', { name: 'Your answer to Planning' }).getByRole('button', { name: 'No', exact: true }).click();
  await tab.waitForFunction(() => (window as any).done === true);
  assert.deepEqual(sent.map((one) => one.body), [{ response: 'declined' }]);
  assert.equal(await tab.getByRole('link').count(), 0);
  await tab.close();
});

test('inbox row: a given answer is shown, and a past or cancelled event asks nothing', async () => {
  const given = await open('row', { ...ROW, state: 'resolved', metadata: { ...ROW.metadata, reply: 'accepted' } });
  await given.tab.getByRole('group').waitFor();
  assert.deepEqual(await pressed(given.tab), ['Yes']);
  await given.tab.close();
  for (const metadata of [{ notice: 'cancelled' }, { start: at(-3), end: at(-2) }]) {
    const { tab } = await open('row', { ...ROW, metadata: { ...ROW.metadata, ...metadata } });
    await tab.getByText('Invitation: Planning').waitFor();
    assert.equal(await tab.getByRole('group').count(), 0);
    await tab.close();
  }
});

test('event form: it says who is not in the workspace, except to a guest, who can\'t know', async () => {
  const event = { ...EVENT, viewer_is_owner: true, metadata: { ...EVENT.metadata, attendees: [{ email: 'MIA@example.test', displayName: 'Mia' }, { email: 'zoe@outside.test', displayName: 'Zoe' }] } };
  const { tab } = await open('form', event);
  const note = tab.getByRole('note');
  await note.waitFor();
  assert.equal(await note.innerText(), "Zoe Not in this workspace: they won't be told.");
  await tab.close();
  const guest = await open('form', event, { role: 'guest' });
  await guest.tab.getByTestId('attendee-chip').first().waitFor();
  await guest.tab.waitForTimeout(300);
  assert.equal(await guest.tab.getByRole('note').count(), 0);
  await guest.tab.close();
});

const meeting = (tab: any) => tab.getByRole('link', { name: /Join|Open/ });

test('event window: one meeting button, in a new tab and with no referrer', async () => {
  for (const [link, name, href] of [
    ['https://us02web.zoom.us/j/1', 'Join Zoom (opens in a new tab)', 'https://us02web.zoom.us/j/1'],
    ['https://meet.jit.si/Room', 'Open meeting link on meet.jit.si (opens in a new tab)', 'https://meet.jit.si/Room'],
  ]) {
    const { tab } = await open('event', { ...EVENT, metadata: { ...EVENT.metadata, hangoutLink: link, location: 'https://maps.example.test/hall' } });
    const found = meeting(tab);
    await found.waitFor();
    assert.equal(await found.count(), 1);
    assert.equal(await tab.getByRole('link', { name, exact: true }).getAttribute('href'), href);
    for (const one of [found, tab.getByRole('link', { name: 'https://maps.example.test/hall' })]) {
      assert.deepEqual([await one.getAttribute('target'), await one.getAttribute('rel')], ['_blank', 'noopener noreferrer']);
    }
    await tab.close();
  }
});

test('event window: a channel opens in Deft, or says only that the reader is not in it', async () => {
  const inChannel = { ...EVENT, metadata: { ...EVENT.metadata, hangoutLink: '/chat?space=s1', location: 'Room 3' } };
  const mine = await open('event', { ...inChannel, meeting_channel: { id: 's1', name: 'design' } });
  assert.equal(await mine.tab.getByRole('link', { name: 'Open #design', exact: true }).getAttribute('href'), '/chat?space=s1');
  assert.equal(await mine.tab.getByRole('link').count(), 1, 'an ordinary location is no link');
  await mine.tab.close();
  // The answer to somebody who can't open it has no link.
  const closed = await open('event', { ...EVENT, meeting_channel: null });
  await closed.tab.getByText("In a channel you can't open").waitFor();
  assert.equal(await closed.tab.getByRole('link').count(), 0);
  await closed.tab.close();
});

test('event form: the link is sent only when it changed, as https or a channel', async () => {
  const stored = { ...EVENT, viewer_is_owner: true, metadata: { ...EVENT.metadata, hangoutLink: 'http://old.example.test/room' } };
  const spaces = [{ id: 's1', name: 'design', type: 'private' }, { id: 'd1', name: null, type: 'dm' }];
  const { tab, sent } = await open('form', stored, { spaces });
  const field = tab.getByRole('textbox', { name: 'Meeting link address' });
  const save = () => tab.getByRole('button', { name: 'Save changes' }).click();
  await save();
  await tab.waitForFunction(() => (window as any).saved === true);
  assert.equal('meeting_link' in sent[0]!.body, false);
  await field.fill('http://new.example.test');
  await save();
  await tab.getByRole('alert').getByText('The meeting link must start with https://').waitFor();
  assert.equal(sent.length, 1);
  await field.fill('https://meet.google.com/abc');
  await save();
  await tab.waitForTimeout(200);
  assert.deepEqual(sent[1]!.body.meeting_link, { url: 'https://meet.google.com/abc' });
  await tab.getByRole('button', { name: /Where the meeting is/ }).click();
  await tab.getByRole('menuitemradio').first().waitFor();
  assert.deepEqual(await tab.getByRole('menuitemradio').allInnerTexts(), ['A web address', '#design']);
  await tab.getByRole('menuitemradio', { name: '#design' }).click();
  await save();
  await tab.waitForTimeout(200);
  assert.deepEqual(sent[2]!.body.meeting_link, { space_id: 's1' });
  await tab.close();
});

test('event form: an agent in the workspace, which has no address, does not hide who is outside', async () => {
  const event = { ...EVENT, viewer_is_owner: true, metadata: { ...EVENT.metadata, attendees: [{ email: 'zoe@outside.test', displayName: 'Zoe' }] } };
  const { tab } = await open('form', event, { members: [{ id: 'a1', name: 'Helper', email: null, kind: 'agent' }] });
  assert.equal(await tab.getByRole('note').innerText(), "Zoe Not in this workspace: they won't be told.");
  await tab.close();
});

test('event form: an old link that is no full address does not stop the save, and a wrong one is said once', async () => {
  const stored = { ...EVENT, viewer_is_owner: true, metadata: { ...EVENT.metadata, hangoutLink: 'meet.google.com/abc' } };
  const { tab, sent } = await open('form', stored);
  const field = tab.getByRole('textbox', { name: 'Meeting link address' });
  assert.equal(await field.evaluate((input: HTMLInputElement) => input.checkValidity()), true);
  await tab.getByRole('button', { name: 'Save changes' }).click();
  await tab.waitForFunction(() => (window as any).saved === true);
  assert.equal('meeting_link' in sent[0]!.body, false);
  await field.fill('meet.google.com/xyz');
  await tab.getByRole('button', { name: 'Save changes' }).click();
  await tab.getByRole('alert').getByText('The meeting link must start with https://').waitFor();
  assert.equal(sent.length, 1);
  await tab.close();
});

test('event form: a channel its owner can\'t open stays, named as nothing else', async () => {
  const { tab, sent } = await open('form', { ...EVENT, viewer_is_owner: true, meeting_channel: null }, { spaces: [{ id: 's1', name: 'design', type: 'public' }] });
  await tab.getByRole('button', { name: /Where the meeting is/ }).getByText('A channel you can’t open').waitFor();
  await tab.getByRole('button', { name: 'Save changes' }).click();
  await tab.waitForFunction(() => (window as any).saved === true);
  assert.equal('meeting_link' in sent[0]!.body, false);
  await tab.close();
});

test('inbox row: a guest joins the meeting from their own notice, until it is over', async () => {
  const web = await open('row', { ...ROW, meeting: { url: 'https://meet.google.com/abc' } }, { role: 'guest' });
  const join = web.tab.getByRole('link', { name: 'Join Google Meet (opens in a new tab)', exact: true });
  assert.deepEqual([await join.getAttribute('href'), await join.getAttribute('target'), await join.getAttribute('rel')], ['https://meet.google.com/abc', '_blank', 'noopener noreferrer']);
  await web.tab.close();
  const channel = await open('row', { ...ROW, meeting: { channel: { id: 's1', name: 'design' } } }, { role: 'guest' });
  assert.equal(await channel.tab.getByRole('link', { name: 'Open #design', exact: true }).getAttribute('href'), '/chat?space=s1');
  await channel.tab.close();
  const over = await open('row', { ...ROW, metadata: { ...ROW.metadata, start: at(-3), end: at(-2) }, meeting: { url: 'https://meet.google.com/abc' } }, { role: 'guest' });
  await over.tab.getByText('Invitation: Planning').waitFor();
  assert.equal(await over.tab.getByRole('link').count(), 0);
  await over.tab.close();
});

const onDay = (id: string, title: string, start: string) => ({ ...EVENT, id, title, timestamp: start, metadata: { ...EVENT.metadata, start, end: new Date(Date.parse(start) + 3600_000).toISOString() } });

test('calendar: a notice opens its event on the day it has for the reader, and a link without a day opens it too', async () => {
  // 09:00 on the 10th in India is 16:30 on the 10th in New Zealand and 20:30 on the 9th in Los Angeles.
  const event = onDay('event-9', 'Far planning', '2027-03-10T03:30:00.000Z');
  for (const address of ['/calendar?view=day&date=2027-03-10&event=event-9', '/calendar?event=event-9']) {
    const { tab } = await open('page', null, { events: [event], address, timezoneId: 'America/Los_Angeles' });
    await tab.getByRole('dialog', { name: 'Far planning' }).waitFor();
    await tab.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    assert.match(new URL(tab.url()).search, /^\?view=day&date=2027-03-09$/, address);
    await tab.getByTestId('calendar-card').getByText('Far planning').waitFor();
    await tab.close();
  }
});

test('calendar: going from one event to another leaves the first one\'s answer behind', async () => {
  const start = '2027-03-10T03:30:00.000Z';
  const events = [onDay('event-a', 'First', start), onDay('event-b', 'Second', start)];
  const { tab } = await open('page', null, { events, address: '/calendar?view=day&date=2027-03-10&event=event-a', timezoneId: 'UTC' });
  await tab.getByRole('group', { name: 'Your answer to First' }).getByRole('button', { name: 'Yes', exact: true }).click();
  await tab.waitForFunction(() => document.querySelector('[role=group] button[aria-pressed=true]') !== null);
  await tab.evaluate(() => (window as any).goTo('/calendar?view=day&date=2027-03-10&event=event-b'));
  await tab.getByRole('group', { name: 'Your answer to Second' }).waitFor();
  assert.deepEqual(await pressed(tab), []);
  await tab.close();
});
