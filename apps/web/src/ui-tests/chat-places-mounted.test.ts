import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// Keeping your place in Chat, in a browser: the real app layout with the real chat page, and only the network, socket and
// sign-in replaced (test/mounted). #general has 160 messages, read fifty at a time; pictures come when a test lets them.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

let css = '';
let js = '';
let browser: any;
/** A plain picture, 300 by 280, and what lets it into a page. */
let picture: Buffer;
const letIn = new Map<any, () => void>();
before(async () => {
  [css, js] = await Promise.all([appStyles(['src/app/(app)/layout.tsx', 'src/app/(app)/chat', 'src/components']), frameScript('(app)/chat/page.tsx')]);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const blank = await browser.newPage({ viewport: { width: 300, height: 280 } });
  picture = await blank.screenshot();
  await blank.close();
});
after(() => browser?.close());

/** The server's rooms, their messages, and how far Priya, whose screen this is, has read in each. */
const CHAT = `(() => {
  const w = window;
  const message = (id, space, minute, more) => Object.assign({ id, space_id: space, parent_id: null, content: 'Message ' + id, user_id: 'u-1', user_name: 'Person 01', user_avatar: null,
    user_kind: 'human', is_deleted: false, edited_at: null, created_at: new Date(Date.UTC(2026, 9, 1, 8, minute * 6)).toISOString(), reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] }, more);
  const rooms = w.__rooms = {
    'space-a': Array.from({ length: 160 }, (_, n) => message('a' + n, 'space-a', n, w.__pictures && w.__pictures.includes(n)
      ? { file_ids: ['pic-' + n], files: [{ id: 'pic-' + n, url: '/api/files/pic-' + n, name: 'crates.png', type: 'image/png', size: 900 }] } : {})),
    'space-b': [message('b0', 'space-b', 1, { content: '<p>See <a href="https://yard.example/plan?a=1&amp;b=2">the plan</a></p>', metadata: { link_previews: [
      { url: 'https://yard.example/plan?a=1&b=2', title: 'The yard plan', description: 'Who loads what', image: null, favicon: null, siteName: 'Yard' },
      { url: 'https://old.example/', title: 'A link that was taken out', description: null, image: null, favicon: null, siteName: null },
      { url: 'javascript:alert(1)', title: 'No link', description: null, image: null, favicon: null, siteName: null },
    ] } })],
  };
  if (w.__mine) Object.assign(rooms['space-a'].at(-1), { user_id: 'u-priya', user_name: 'Priya Shah' });
  const readAt = w.__readAt = { 'space-a': rooms['space-a'].at(-1).created_at, 'space-b': rooms['space-b'].at(-1).created_at };
  w.__message = message;
  w.__arrive = (one) => { rooms[one.space_id].push(one); w.__deftDeliver('message:new', one); };
  const frame = ${SERVER};
  w.__asked = [];
  w.__deftApiOverride = (method, bare, full) => {
    w.__asked.push(method + ' ' + full);
    const [, , , space] = bare.split('/');
    if (method === 'GET' && rooms[space] && bare === '/api/messages/' + space) {
      const before = new URLSearchParams(full.split('?')[1] || '').get('cursor');
      const upTo = before ? rooms[space].findIndex((one) => one.id === before) : rooms[space].length;
      const size = w.__pageSize || 50;
      const page = rooms[space].slice(Math.max(0, upTo - size), upTo);
      return { body: { messages: page, next_cursor: page.length === size ? page[0].id : null } };
    }
    if (method === 'GET' && bare.endsWith('/thread')) return { body: { parent: rooms['space-a'].find((one) => one.id === space), replies: [] } };
    if (method === 'POST' && w.__answers && w.__answers[bare]) return w.__answers[bare];
    if (method === 'POST' && bare.endsWith('/read')) {
      const before = readAt[space];
      const through = (w.__deftLastPost || {}).through;
      const upTo = rooms[space].find((one) => one.id === through);
      readAt[space] = upTo ? [before, upTo.created_at].sort()[1] : rooms[space].at(-1).created_at;
      return { body: { success: true, read_before: before } };
    }
    if (method === 'POST' && bare.endsWith('/mark-unread')) {
      readAt[space] = new Date(Date.parse(rooms[space].find((one) => one.id === w.__deftLastPost.message_id).created_at) - 1).toISOString();
      return { body: { success: true } };
    }
    if (method === 'DELETE' && bare.endsWith('/members/me')) {
      w.__deftTestData.spaces = w.__deftTestData.spaces.filter((one) => one.id !== space);
      // The server says so on the socket too, before its answer or after.
      const lost = () => w.__deftDeliver('space:access_lost', { space_id: space });
      if (w.__lossFirst) { lost(); return new Promise((done) => setTimeout(() => done({ body: { success: true } }), 150)); }
      setTimeout(lost, 5);
      return { body: { success: true } };
    }
    if (method === 'GET' && bare.endsWith('/members')) return { body: w.__deftTestData.people };
    return frame(method, bare, full);
  };
})()`;

type Options = { at?: string; width?: number; height?: number; pictures?: number[]; mine?: boolean; phone?: boolean; zone?: string; pageSize?: number; spaces?: typeof SPACES; agents?: Array<Record<string, unknown>> };
async function open(t: any, { at = '/chat?space=space-a', width = 1280, height = 800, pictures = [], mine = false, phone = false, zone = 'UTC', pageSize = 50, spaces = SPACES, agents }: Options = {}) {
  const session = await browser.newContext({ timezoneId: zone, reducedMotion: 'reduce', viewport: { width, height }, hasTouch: phone, isMobile: phone });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  await page.addInitScript('globalThis.__name = (value) => value;');
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  // A picture's file is asked for by its own reader, past the stand-in for the network; it waits until the test lets it in.
  const arrived = new Promise<void>((resolve) => { letIn.set(page, resolve); });
  await page.route('**/*', async (route: any) => {
    const url = route.request().url();
    if (!url.startsWith(`${ORIGIN}/`)) return route.abort();
    if (!url.includes('/api/files/')) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    await arrived;
    return route.fulfill({ contentType: 'image/png', body: picture });
  });
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((data: any) => {
    const w = window as any;
    Object.assign(w, { __deftTestData: data.data, __pictures: data.pictures, __mine: data.mine, __pageSize: data.pageSize, __deftLateRouter: true, __deftTestUser: { timezone: 'UTC' } });
    localStorage.setItem('deft-sidebar-collapsed', 'false');
  }, { data: { spaces, people: PEOPLE, agents }, pictures, mine, pageSize });
  await page.evaluate(CHAT);
  await page.addScriptTag({ content: js });
  // A link of the app goes through its router (the frame's stand-in for next/link only calls onClick).
  await page.evaluate(() => document.addEventListener('click', (event) => {
    const link = (event.target as Element).closest('a[href^="/chat?space="]');
    if (link) (window as any).__deftRouter.push(link.getAttribute('href'));
  }));
  await page.locator('[data-message-id]').first().waitFor({ state: 'attached' });
  await page.waitForTimeout(500);
  return page;
}
/** Once a smooth scroll to it has ended. */
const atEnd = async (page: any) => { for (let i = 0; i < 40 && (await list(page)).away !== 0; i++) await page.waitForTimeout(50); assert.equal((await list(page)).away, 0, 'at its end'); };
const row = (page: any, id: string) => page.locator(`[data-message-id="${id}"]`);
const words = (page: any, id: string) => row(page, id).getByText(`Message ${id}`, { exact: true });
const top = async (page: any, id: string) => (await words(page, id).boundingBox())!.y;
const still = (now: number, then: number, what: string) => assert.ok(Math.abs(now - then) <= 2, `${what}: ${now}, was ${then}`);
const pill = (page: any) => page.getByRole('button', { name: /↓/ });
const arrive = (page: any, id: string, minute: number, more = {}, space = 'space-a') => page.evaluate(([id, space, minute, more]: any[]) => {
  const w = window as any;
  w.__arrive(w.__message(id, space, minute, more));
}, [id, space, minute, more]);
/** The part of the list that shows, and how far its end is. */
const list = (page: any) => page.evaluate(() => {
  let el = document.querySelector('[data-message-id]') as HTMLElement;
  while (getComputedStyle(el).overflowY !== 'auto') el = el.parentElement!;
  const { top, bottom } = el.getBoundingClientRect();
  return { top, bottom, away: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) };
}) as Promise<{ top: number; bottom: number; away: number }>;
const scrollTo = async (page: any, id: string) => {
  await row(page, id).evaluate((el: Element) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(150);
};
const inView = async (page: any, id: string) => {
  const { top: from, bottom } = await list(page);
  const at = (await words(page, id).boundingBox())!;
  return at.y >= from && at.y + at.height <= bottom;
};
const room = (page: any, name: string) => page.locator('a[href^="/chat?space="]').filter({ hasText: new RegExp(`^${name}\\d*$`) }).first();
const marked = (page: any) => page.evaluate(() => Array.from(document.querySelectorAll('a[href^="/chat?space="][aria-current="page"]'), (el) => el.getAttribute('href')));
const menu = async (page: any, id: string, item: string) => {
  await words(page, id).hover();
  await row(page, id).getByRole('button', { name: 'More message actions' }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
};
const line = (page: any) => page.evaluate(() => Array.from(document.querySelectorAll('[data-message-id]')).filter((el) => /New messages/.test(el.textContent ?? '')).map((el) => el.getAttribute('data-message-id')));

test('a message that comes while the person reads further up moves nothing, and a hint leads to it', async (t) => {
  const page = await open(t);
  await scrollTo(page, 'a130');
  const before = await top(page, 'a130');
  await arrive(page, 'new1', 170);
  await row(page, 'new1').waitFor({ state: 'attached' });
  await page.waitForTimeout(500);
  still(await top(page, 'a130'), before, 'what is read');
  assert.equal(await pill(page).innerText(), '↓ New messages');
  await pill(page).click();
  await atEnd(page);
  assert.equal(await pill(page).count(), 0);
  // At the end the next one is followed.
  await arrive(page, 'new2', 171);
  await row(page, 'new2').waitFor({ state: 'attached' });
  await page.waitForTimeout(200);
  await atEnd(page);
  assert.equal(await inView(page, 'new2'), true);
  assert.equal(await pill(page).count(), 0);
});

test('a hint also shows close to the end, where the new message is just out of sight', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    let el = document.querySelector('[data-message-id]') as HTMLElement;
    while (getComputedStyle(el).overflowY !== 'auto') el = el.parentElement!;
    el.scrollTop -= 60;
  });
  await page.waitForTimeout(150);
  assert.equal(await pill(page).count(), 0);
  await arrive(page, 'new1', 170);
  await pill(page).waitFor();
});

test('earlier messages come in above the one being read, which stays in place, also while their pictures load', async (t) => {
  const page = await open(t, { pictures: [62, 75, 90, 104, 108] });
  const more = page.getByRole('button', { name: 'Load earlier messages' });
  await more.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  const before = await top(page, 'a110');
  await more.click();
  await row(page, 'a60').waitFor({ state: 'attached' });
  await page.waitForTimeout(200);
  still(await top(page, 'a110'), before, 'the oldest message shown before');
  letIn.get(page)!();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('[data-message-id] img[alt="crates.png"]').count(), 5);
  still(await top(page, 'a110'), before, 'once the pictures are there');
});

test('a link to a message far back goes to it', async (t) => {
  const page = await open(t, { at: '/chat?space=space-a&message=a12' });
  await words(page, 'a12').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await inView(page, 'a12'), true);
  assert.equal(await row(page, 'a12').locator('.message-highlight').count(), 1);
});

test('a link to a message that is not there says so', async (t) => {
  const page = await open(t, { at: '/chat?space=space-b&message=gone' });
  await page.getByText("Couldn't find that message. Try again.").waitFor();
  assert.ok(await row(page, 'b0').isVisible(), 'the room is shown');
});

test('a link to a message more than twenty pages back leads to where the search goes on', async (t) => {
  const page = await open(t, { at: '/chat?space=space-a&message=a2', pageSize: 6 });
  await page.getByText('That message is further back. Select “Load earlier messages” to keep looking.').waitFor();
  await page.waitForTimeout(300);
  const { top: from, bottom } = await list(page);
  const more = page.getByRole('button', { name: 'Load earlier messages' });
  const at = (await more.boundingBox())!;
  assert.ok(at.y >= from && at.y + at.height <= bottom, `the button is at ${at.y}, the list from ${from} to ${bottom}`);
  await more.click();
  await row(page, 'a28').waitFor({ state: 'attached' });
});

test('a linked message stays in view while pictures above it load, until the person scrolls', async (t) => {
  const page = await open(t, { at: '/chat?space=space-a&message=a140', pictures: [112, 118, 124, 131, 133, 138] });
  await words(page, 'a140').waitFor();
  const before = await top(page, 'a140');
  assert.equal(await inView(page, 'a140'), true);
  letIn.get(page)!();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('[data-message-id] img[alt="crates.png"]').count(), 6);
  still(await top(page, 'a140'), before, 'the linked message');
  await words(page, 'a140').hover();
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(300);
  still(await top(page, 'a140'), before + 300, 'after the wheel');
});

test('"New messages" stands where this visit begins, and follows "Mark unread"', async (t) => {
  const page = await open(t);
  await row(page, 'a159').waitFor();
  assert.deepEqual(await line(page), []);
  await room(page, 'design').click();
  await row(page, 'b0').waitFor();
  await arrive(page, 'new1', 170);
  await arrive(page, 'new2', 171);
  await room(page, 'general').click();
  await row(page, 'new2').waitFor();
  await page.waitForTimeout(400);
  assert.deepEqual(await line(page), ['new1']);
  // Read, left and opened again: nothing is new.
  await room(page, 'design').click();
  await row(page, 'b0').waitFor();
  await room(page, 'general').click();
  await row(page, 'new2').waitFor();
  await page.waitForTimeout(400);
  assert.deepEqual(await line(page), []);
  await menu(page, 'a158', 'Mark unread');
  await page.getByText('Marked unread').waitFor();
  assert.deepEqual(await line(page), ['a158']);
  await room(page, 'design').click();
  await row(page, 'b0').waitFor();
  await room(page, 'general').click();
  await row(page, 'new2').waitFor();
  await page.waitForTimeout(400);
  assert.deepEqual(await line(page), ['a158']);
});

const visit = async (page: any, name: string, shows: string) => {
  await room(page, name).click();
  await row(page, shows).waitFor();
  await page.waitForTimeout(400);
};
test('"New messages" stays where the visit began when more messages come', async (t) => {
  const page = await open(t);
  await arrive(page, 'new1', 170);
  await row(page, 'new1').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual(await line(page), [], 'everything was read when the room was opened');
  await visit(page, 'design', 'b0');
  await arrive(page, 'new2', 171);
  await visit(page, 'general', 'new2');
  assert.deepEqual(await line(page), ['new2']);
  await arrive(page, 'new3', 172);
  await row(page, 'new3').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual(await line(page), ['new2']);
});

/** From now on the answers to opening a room are held; the function lets the oldest one still held in. */
const holdReads = async (page: any) => {
  await page.evaluate(() => {
    const w = window as any;
    const answer = w.__deftApiOverride;
    w.__heldReads = [];
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      const said = answer(method, bare, full);
      return method === 'POST' && bare === '/api/spaces/space-a/read' && !(w.__deftLastPost || {}).through ? new Promise((done) => w.__heldReads.push(() => done(said))) : said;
    };
  });
  return async (index = 0) => {
    await page.evaluate((index: number) => (window as any).__heldReads.splice(index, 1)[0](), index);
    await page.waitForTimeout(200);
  };
};
for (const unread of [false, true]) test(`a message that comes before the server says what was read is not counted; ${unread ? 'the line stands at the first unread one' : 'all was read, so there is no line'}`, async (t) => {
  const page = await open(t);
  await visit(page, 'design', 'b0');
  if (unread) for (const [id, minute] of [['new1', 170], ['new2', 171]] as const) await arrive(page, id, minute);
  const letIn = await holdReads(page);
  await visit(page, 'general', unread ? 'new2' : 'a159');
  await arrive(page, 'live1', 172);
  await row(page, 'live1').waitFor();
  assert.deepEqual(await line(page), []);
  await letIn();
  assert.deepEqual(await line(page), unread ? ['new1'] : []);
});

for (const late of [false, true]) test(`a room opened again quickly takes only the answer of its second opening, which comes ${late ? 'after' : 'before'} the first one's`, async (t) => {
  const page = await open(t);
  await visit(page, 'design', 'b0');
  await arrive(page, 'new1', 170);
  const letIn = await holdReads(page);
  await visit(page, 'general', 'new1');
  await visit(page, 'design', 'b0');
  await arrive(page, 'new2', 171);
  await visit(page, 'general', 'new2');
  // The account is read again: the room is marked read once more, in the same visit.
  await page.evaluate(() => (window as any).__deftChangeUser({}));
  await page.waitForFunction(() => (window as any).__heldReads.length === 3);
  await letIn(late ? 0 : 1);
  assert.deepEqual(await line(page), late ? [] : ['new2']);
  await letIn();
  assert.deepEqual(await line(page), ['new2']);
  await letIn();
  assert.deepEqual(await line(page), ['new2']);
});

test('the first unread message is found when earlier ones are loaded, also after a new one came', async (t) => {
  const page = await open(t);
  await visit(page, 'design', 'b0');
  await page.evaluate(() => { const w = window as any; w.__readAt['space-a'] = w.__rooms['space-a'][90].created_at; });
  await visit(page, 'general', 'a159');
  assert.deepEqual(await line(page), [], 'it is further back');
  await arrive(page, 'new1', 170);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await row(page, 'a91').waitFor({ state: 'attached' });
  await page.waitForTimeout(200);
  assert.deepEqual(await line(page), ['a91']);
});

test('the person’s own message does not hide "New messages", and has it when they marked it unread', async (t) => {
  const page = await open(t, { mine: true });
  const own = { user_id: 'u-priya', user_name: 'Priya Shah' };
  await visit(page, 'design', 'b0');
  await arrive(page, 'mine1', 170, own);
  await visit(page, 'general', 'mine1');
  assert.deepEqual(await line(page), [], 'their own words are not new to them');
  await visit(page, 'design', 'b0');
  await arrive(page, 'mine2', 171, own);
  await arrive(page, 'new1', 172);
  await visit(page, 'general', 'new1');
  assert.deepEqual(await line(page), ['new1']);
  await menu(page, 'a159', 'Mark unread');
  await page.getByText('Marked unread').waitFor();
  await visit(page, 'design', 'b0');
  await visit(page, 'general', 'new1');
  assert.deepEqual(await line(page), ['a159']);
});

test('the box to edit the newest message is all on the screen', async (t) => {
  const page = await open(t, { mine: true });
  await menu(page, 'a159', 'Edit');
  const hint = page.getByText('Escape to cancel');
  await hint.waitFor();
  await page.waitForTimeout(300);
  const shown = await list(page);
  const at = (await hint.boundingBox())!;
  assert.ok(at.y + at.height <= shown.bottom, `the box ends at ${at.y + at.height}, the list at ${shown.bottom}`);
});

test('Back and Forward move the mark in the menu to the room they open', async (t) => {
  const page = await open(t);
  for (const name of ['design', 'general', 'design']) {
    await room(page, name).click();
    await row(page, name === 'design' ? 'b0' : 'a159').waitFor();
  }
  await page.goBack();
  await row(page, 'a159').waitFor();
  assert.deepEqual(await marked(page), ['/chat?space=space-a']);
  await page.goBack();
  await row(page, 'b0').waitFor();
  assert.deepEqual(await marked(page), ['/chat?space=space-b']);
  await page.goForward();
  await row(page, 'a159').waitFor();
  assert.deepEqual(await marked(page), ['/chat?space=space-a']);
});

test('a press on the room that is open leaves the mark free to follow a link', async (t) => {
  const page = await open(t);
  await room(page, 'general').click();
  await page.waitForTimeout(200);
  await page.evaluate("window.__deftRouter.push('/chat?space=space-b')");
  await row(page, 'b0').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual(await marked(page), ['/chat?space=space-b']);
});

for (const phone of [false, true]) test(`${phone ? 'on a phone' : 'on a desktop'} Back from a thread returns to its room, where the person was reading`, async (t) => {
  const page = await open(t, { at: '/chat?space=space-b', ...(phone ? { width: 390, height: 844, phone } : {}) });
  await page.evaluate("window.__deftRouter.push('/chat?space=space-a&message=a130')");
  await words(page, 'a130').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => { document.querySelector('[data-message-id="a120"]')!.scrollIntoView({ block: 'center' }); });
  await page.waitForTimeout(200);
  const before = await top(page, 'a120');
  const openThread = async () => {
    if (phone) {
      await row(page, 'a120').getByRole('button', { name: 'Open message actions' }).click();
      await page.getByRole('button', { name: 'Reply in thread' }).click();
    } else {
      await words(page, 'a120').hover();
      await row(page, 'a120').getByRole('button', { name: 'Reply', exact: true }).click();
    }
    await page.waitForURL(/thread=a120/);
  };
  const reply = page.locator('[data-placeholder="Reply..."]');
  await openThread();
  await reply.first().waitFor();
  await page.goBack();
  await reply.first().waitFor({ state: 'detached' });
  await page.waitForTimeout(400);
  assert.equal(new URL(page.url()).search, '?space=space-a&message=a130');
  still(await top(page, 'a120'), before, 'what was read');
  // Closed by its own button, the thread leaves no step behind.
  await openThread();
  await page.getByRole('button', { name: phone ? 'Back to the chat' : 'Close thread' }).click();
  await reply.first().waitFor({ state: 'detached' });
  await page.waitForTimeout(300);
  await page.goBack();
  await row(page, 'b0').waitFor();
});

for (const width of [1280, 1100, 1024]) test(`${width} px: the messages wrap beside an open thread`, async (t) => {
  const page = await open(t, { width });
  await arrive(page, 'long', 170, { content: `Message long ${'and so the crates go to the yard by the north gate '.repeat(8)}` });
  await row(page, 'long').waitFor();
  await row(page, 'long').hover();
  await row(page, 'long').getByRole('button', { name: 'Reply', exact: true }).click();
  await page.waitForURL(/thread=long/);
  await page.waitForTimeout(300);
  const panel = (await page.locator('[data-side-panel] > *').boundingBox())!;
  const text = (await row(page, 'long').locator('.message-content').boundingBox())!;
  assert.ok(text.x + text.width <= panel.x, `the words end at ${text.x + text.width}, the thread begins at ${panel.x}`);
  const send = (await page.getByRole('button', { name: 'Send message from composer toolbar' }).first().boundingBox())!;
  assert.ok(send.x + send.width <= panel.x, 'Send is beside it too');
});

test('820 px: with no room for both, the thread takes all of it', async (t) => {
  const page = await open(t, { width: 820 });
  await words(page, 'a159').hover();
  await row(page, 'a159').getByRole('button', { name: 'Reply', exact: true }).click();
  await page.waitForURL(/thread=a159/);
  await page.waitForTimeout(300);
  const panel = (await page.locator('[data-side-panel] > *').boundingBox())!;
  assert.deepEqual([panel.x, panel.x + panel.width], [240, 820]);
});

test('the card saved with a link is there when the room is opened, for links the message still has', async (t) => {
  const page = await open(t, { at: '/chat?space=space-b' });
  await page.getByText('The yard plan').waitFor();
  assert.equal(await page.locator('a[href="https://yard.example/plan?a=1&b=2"]').count(), 2, 'the link and its card');
  assert.equal(await page.getByText('A link that was taken out').count(), 0);
  assert.equal(await page.getByText('No link').count(), 0);
});

test('the card of a link goes when the link is edited out, also when the card came live', async (t) => {
  const page = await open(t);
  const url = 'https://yard.example/gate';
  await arrive(page, 'linked', 170, { content: `<p>See <a href="${url}">the gate</a></p>` });
  await arrive(page, 'next', 171, { content: `<p>And <a href="${url}">the gate again</a></p>` });
  await page.evaluate((url: string) => {
    for (const id of ['linked', 'next']) (window as any).__deftDeliver('message:link_previews', { message_id: id, previews: [{ url, title: `The gate of ${id}`, description: null, image: null, favicon: null, siteName: null }] });
  }, url);
  for (const id of ['linked', 'next']) {
    const card = page.getByText(`The gate of ${id}`);
    await card.waitFor();
    await page.evaluate((id: string) => (window as any).__deftDeliver('message:edited', { id, space_id: 'space-a', content: '<p>See you there</p>', edited_at: '2026-10-02T08:00:00.000Z' }), id);
    await row(page, id).getByText('See you there').waitFor();
    assert.equal(await card.count(), 0);
  }
});

test('a message emptied in its edit box is not saved: it can be deleted instead', async (t) => {
  const page = await open(t, { mine: true });
  await menu(page, 'a159', 'Edit');
  const box = page.getByLabel('Edit message');
  await box.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.getByRole('button', { name: 'Save message' }).click();
  const question = page.getByRole('dialog', { name: 'Delete message' });
  await question.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await box.count(), 1, 'the box is still there');
  assert.equal(await page.evaluate(() => (window as any).__asked.some((one: string) => one.startsWith('PATCH /api/messages'))), false);
  await page.getByRole('button', { name: 'Save message' }).click();
  await question.getByRole('button', { name: 'Delete' }).click();
  await row(page, 'a159').getByText('This message was deleted').waitFor();
});

test('forwarding a message with files says that they stay', async (t) => {
  const page = await open(t, { pictures: [159] });
  await menu(page, 'a159', 'Forward');
  const dialog = page.getByRole('dialog', { name: 'Forward to...' });
  await dialog.getByText('Only the words are forwarded. The file stays in this chat.').waitFor();
  await dialog.getByRole('button', { name: 'design' }).click();
  await page.getByText('Forwarded to #design, without its file').waitFor();
  await menu(page, 'a158', 'Forward');
  await dialog.waitFor();
  assert.equal(await dialog.getByText('Only the words').count(), 0, 'nothing is said about a message without files');
});

test('a file nobody can open is named before it is sent', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { (window as any).__answers = { '/api/upload': { status: 201, body: { id: 'f1', url: '/api/files/f1', name: 'flyer ü.html', type: 'text/html', size: 90, processing_status: 'blocked' } } }; });
  await page.locator('input[type="file"]').first().setInputFiles({ name: 'flyer ü.html', mimeType: 'text/html', buffer: Buffer.from('<p>hi</p>') });
  const said = page.getByRole('alert').filter({ hasText: 'Nobody will be able to open “flyer ü.html” here.' });
  await said.waitFor();
  await page.getByRole('button', { name: /^Remove/ }).first().click();
  await said.waitFor({ state: 'detached' });
});

const CLOCK = (at: Date, timeZone: string) => new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(at).replace(' ', 'T');
test('sending later: times are the person’s own, a past one is refused beside the field, and a notice leads to the list', async (t) => {
  const zone = 'Asia/Kolkata';
  const page = await open(t, { zone });
  await page.locator('.deft-composer-editor, [contenteditable="true"]').first().click();
  await page.keyboard.type('Doors open at nine');
  await page.getByRole('button', { name: 'Schedule send' }).click();
  const popup = page.getByRole('dialog', { name: 'Schedule send' });
  const field = popup.getByLabel('Custom time');
  const earliest = await field.getAttribute('min');
  assert.ok([1, 2].some((minutes) => earliest === CLOCK(new Date(Date.now() + minutes * 60_000), zone)) || earliest === CLOCK(new Date(), zone), `${earliest} is a minute from now in ${zone}`);
  await field.fill(CLOCK(new Date(Date.now() - 3_600_000), zone));
  await popup.getByRole('button', { name: 'Send', exact: true }).click();
  await popup.getByRole('alert').filter({ hasText: 'This time has passed. Choose a later one.' }).waitFor();
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.evaluate(() => (window as any).__asked.includes('POST /api/scheduled-messages')), false);
  assert.ok(await page.getByText('Doors open at nine').isVisible(), 'the text is still in the box');
  const later = new Date(Date.now() + 2 * 86_400_000);
  await field.fill(CLOCK(later, zone));
  assert.equal(await popup.getByRole('alert').count(), 0);
  await popup.getByRole('button', { name: 'Send', exact: true }).click();
  const said = page.getByText(/^Your message will be sent /);
  await said.waitFor();
  const sentFor = new Date(await page.evaluate(() => (window as any).__deftLastPost.scheduled_for));
  assert.equal(CLOCK(sentFor, zone), CLOCK(later, zone));
  assert.match(await said.innerText(), new RegExp(new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(later).replace(/\s/g, '\\s')));
  await page.getByRole('button', { name: 'See scheduled' }).click();
  await page.getByRole('dialog', { name: 'Scheduled messages' }).waitFor();
});

test('a message scheduled again after a lost answer is one message, and the notice says when it goes', async (t) => {
  const page = await open(t);
  const asked: { key: string; at: string }[] = [];
  await page.evaluate(() => {
    const w = window as any;
    const answer = w.__deftApiOverride;
    w.__scheduledPosts = [];
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      if (method !== 'POST' || bare !== '/api/scheduled-messages') return answer(method, bare, full);
      w.__scheduledPosts.push({ key: w.__deftLastPostKey, at: w.__deftLastPost.scheduled_for });
      // The first one is saved, and its answer is lost.
      return w.__scheduledPosts.length === 1 ? 'network-error' : { status: 201, body: { id: 'later', scheduled_for: w.__scheduledPosts[0].at } };
    };
  });
  await page.locator('.deft-composer-editor, [contenteditable="true"]').first().click();
  await page.keyboard.type('Doors open at nine');
  const send = async (days: number) => {
    const popup = page.getByRole('dialog', { name: 'Schedule send' });
    if (!await popup.count()) await page.getByRole('button', { name: 'Schedule send' }).click();
    await popup.getByLabel('Custom time').fill(CLOCK(new Date(Date.now() + days * 86_400_000), 'UTC'));
    await popup.getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction((count: number) => (window as any).__scheduledPosts.length === count, asked.length + 1);
    asked.push((await page.evaluate(() => (window as any).__scheduledPosts)).at(-1));
  };
  await send(2);
  await page.waitForTimeout(300);
  assert.equal(await page.getByText(/^Your message will be sent /).count(), 0, 'nothing is said without an answer');
  await send(3);
  assert.equal(asked[1]!.key, asked[0]!.key);
  assert.notEqual(asked[1]!.at, asked[0]!.at);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(asked[0]!.at));
  const said = page.getByText(/^This message is already scheduled for /);
  await said.waitFor();
  assert.ok((await said.innerText()).replace(/\s/g, ' ').includes(time.replace(/\s/g, ' ')));
  await page.getByRole('button', { name: 'See scheduled' }).click();
  await page.getByRole('dialog', { name: 'Scheduled messages' }).waitFor();
});

test('an hour that a clock change skips is refused beside the field', async (t) => {
  const zone = 'America/New_York';
  const page = await open(t, { zone });
  await page.locator('.deft-composer-editor, [contenteditable="true"]').first().click();
  await page.keyboard.type('Doors open at nine');
  await page.getByRole('button', { name: 'Schedule send' }).click();
  const popup = page.getByRole('dialog', { name: 'Schedule send' });
  // The next day whose clocks go from 1:59 to 3:00.
  let hour = Math.ceil(Date.now() / 3_600_000) + 24;
  while (!(CLOCK(new Date(hour * 3_600_000), zone).endsWith('T01:00') && CLOCK(new Date((hour + 1) * 3_600_000), zone).endsWith('T03:00'))) hour += 1;
  await popup.getByLabel('Custom time').fill(CLOCK(new Date(hour * 3_600_000), zone).replace('T01:00', 'T02:30'));
  await popup.getByRole('button', { name: 'Send', exact: true }).click();
  await popup.getByRole('alert').filter({ hasText: 'There is no such time on that day. Choose another one.' }).waitFor();
  assert.equal(await page.evaluate(() => (window as any).__asked.includes('POST /api/scheduled-messages')), false);
  await popup.getByLabel('Custom time').fill(CLOCK(new Date((hour + 1) * 3_600_000), zone));
  await popup.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText(/^Your message will be sent /).waitFor();
});

for (const first of ['the word that it is lost', 'the answer']) test(`leaving a room asks first, says how to come back, and opens another room; ${first} comes first`, async (t) => {
  const page = await open(t, { at: '/chat?space=space-b' });
  await page.evaluate((lossFirst: boolean) => { (window as any).__lossFirst = lossFirst; }, first !== 'the answer');
  const leaves = () => page.evaluate(() => (window as any).__asked.filter((one: string) => one.startsWith('DELETE')).length);
  await page.getByTitle('View members').click();
  await page.getByRole('button', { name: 'Leave space' }).click();
  const question = page.getByRole('dialog', { name: 'Leave #design?' });
  await question.getByText('You can’t come back on your own: someone who is in it has to add you again.').waitFor();
  await question.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await leaves(), 0);
  await page.getByRole('button', { name: 'Leave space' }).click();
  await question.getByRole('button', { name: 'Leave' }).click();
  await row(page, 'a159').waitFor();
  assert.equal(await leaves(), 1);
  assert.equal(new URL(page.url()).search, '?space=space-a');
  await page.waitForTimeout(400);
  assert.equal(new URL(page.url()).search, '?space=space-a');
  assert.equal(await page.getByText('You no longer have access to this room').count(), 0);
  assert.equal(await page.evaluate(() => (window as any).__asked.includes('GET /api/spaces/space-b')), false, 'the room is not asked for again');
  assert.equal(await room(page, 'design').count(), 0);
  assert.deepEqual(await marked(page), ['/chat?space=space-a']);
});

for (const elsewhere of [false, true]) test(`somebody who left a room ${elsewhere ? 'while going to another page' : 'with no room in the address'}, is in it again and is then removed is told so`, async (t) => {
  const page = await open(t, { at: elsewhere ? '/chat?space=space-b' : '/chat', spaces: [SPACES[1]!, SPACES[0]!, ...SPACES.slice(2)] });
  await row(page, 'b0').waitFor();
  const notice = page.getByText('You no longer have access to this room');
  if (elsewhere) await page.evaluate(() => {
    const w = window as any;
    const answer = w.__deftApiOverride;
    w.__deftApiOverride = async (method: string, bare: string, full: string) => {
      if (method === 'DELETE') await new Promise<void>((done) => { w.__letLeave = done; });
      return answer(method, bare, full);
    };
  });
  await page.getByTitle('View members').click();
  await page.getByRole('button', { name: 'Leave space' }).click();
  await page.getByRole('dialog', { name: 'Leave #design?' }).getByRole('button', { name: 'Leave' }).click();
  if (elsewhere) {
    await page.waitForFunction(() => (window as any).__letLeave);
    await page.evaluate(() => { const w = window as any; w.__deftElsewhere(true); w.__deftRouter.push('/inbox'); });
    await row(page, 'b0').waitFor({ state: 'detached' });
    await page.evaluate(() => (window as any).__letLeave());
    await page.waitForTimeout(200);
    await page.evaluate(() => { const w = window as any; w.__deftElsewhere(false); w.__deftRouter.push('/chat?space=space-a'); });
  }
  await row(page, 'a159').waitFor();
  await room(page, 'design').waitFor({ state: 'detached' });
  assert.equal(await notice.count(), 0);
  // In it again: the server says so, or the list does when it is read next.
  await page.evaluate(([spaces, listOnly]: any[]) => {
    const w = window as any;
    w.__deftTestData.spaces = spaces;
    if (listOnly) w.__deftChangeUser({});
    else w.__deftDeliver('space:member_joined', { space_id: 'space-b', user_id: 'u-priya' });
  }, [SPACES, elsewhere]);
  await room(page, 'design').click();
  await row(page, 'b0').waitFor();
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.spaces = w.__deftTestData.spaces.filter((one: any) => one.id !== 'space-b');
    w.__deftDeliver('space:access_lost', { space_id: 'space-b' });
  });
  await notice.waitFor();
  // Back in the list without a word of the server: the room opens in place of the notice.
  await page.evaluate((spaces: any[]) => {
    const w = window as any;
    w.__deftTestData.spaces = spaces;
    w.__deftChangeUser({});
  }, SPACES);
  await row(page, 'b0').waitFor();
  assert.equal(await notice.count(), 0);
});

test('the last person in a room is told that nobody can add them again, also when agents are left; without the list nothing is asked', async (t) => {
  const page = await open(t, { at: '/chat?space=space-b' });
  const people = (kinds: string[]) => page.evaluate((kinds: string[]) => {
    (window as any).__deftTestData.people = [{ id: 'u-priya', name: 'Priya Shah', kind: 'human', avatar_url: null }, ...kinds.map((kind, n) => ({ id: `other-${n}`, name: `Other ${n}`, kind, avatar_url: null }))];
  }, kinds);
  const asks = async (words: string) => {
    await page.getByTitle('View members').click();
    await page.getByRole('button', { name: 'Leave space' }).click();
    const question = page.getByRole('dialog', { name: 'Leave #design?' });
    await question.getByText(words).waitFor();
    await question.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('dialog', { name: 'Members' }).getByRole('button', { name: 'Close' }).click();
  };
  const alone = 'You are the only one in it, so nobody could add you again.';
  await people([]);
  await asks(alone);
  await people(['agent', 'system']);
  await asks(alone);
  await people(['agent', 'human']);
  await asks('You can’t come back on your own: someone who is in it has to add you again.');
  await page.evaluate(() => {
    const w = window as any;
    const answer = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => (bare === '/api/spaces/space-b/members' ? { status: 500, body: {} } : answer(method, bare, full));
  });
  await page.getByTitle('View members').click();
  await page.getByText('Could not load the members.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Leave space' }).count(), 0);
});

test('a paused agent has one row in the sidebar for its chat, and a second chat with it keeps its own', async (t) => {
  const paused = (id: string) => ({ ...SPACES[1], id, type: 'dm', name: 'Priya Shah, Forge Bot', member_ids: ['u-priya'], past_members: [{ id: 'u-forge', name: 'Forge Bot' }] });
  const spaces = [SPACES[0], paused('space-b'), paused('space-second')] as unknown as typeof SPACES;
  const page = await open(t, { spaces, agents: [{ id: 'e-forge', user_id: 'u-forge', name: 'Forge Bot', role: 'custom', avatar_url: null, is_active: false }] });
  const chat = page.locator('a[href="/chat?space=space-b"]');
  await chat.waitFor();
  assert.deepEqual([await chat.count(), await page.locator('a[href="/chat?space=space-second"]').count(), await page.locator('.deft-nav-row', { hasText: 'Forge Bot' }).count()], [1, 1, 2]);
  await chat.click();
  await page.locator('[data-message-id="b0"]').waitFor({ state: 'attached' });
});

test('the sidebar keeps the name of whoever was removed from a direct chat, and names a group after who is in it', async (t) => {
  const direct = (id: string, more: Record<string, unknown>) => ({ ...SPACES[1], id, type: 'dm', name: 'Priya Shah, Lena Gone', member_ids: ['u-priya'], ...more });
  const spaces = [SPACES[0], direct('space-one', { past_members: [{ id: 'space-one:0', name: 'Lena Gone' }] }),
    direct('space-three', { type: 'group_dm', name: 'Priya Shah, Lena Gone, Person 01', member_ids: ['u-priya', 'u-1'] }),
    direct('space-titled', { type: 'group_dm', name: 'Garden plans', past_members: [{ id: 'space-titled:0', name: 'Garden plans' }] })] as unknown as typeof SPACES;
  const page = await open(t, { spaces });
  const chat = (id: string) => page.locator(`a[href="/chat?space=${id}"]`);
  await chat('space-one').getByText('Lena Gone', { exact: true }).waitFor();
  await chat('space-three').getByText('Person', { exact: true }).waitFor();
  await chat('space-titled').getByText('Garden plans', { exact: true }).waitFor();
  assert.deepEqual([await chat('space-three').getByText('Lena').count(), await page.getByText('Unknown', { exact: true }).count()], [0, 0]);
});

test('a direct chat whose other person has left keeps their name, and says that they read nothing any more', async (t) => {
  const gone = (id: string, past: Array<Record<string, unknown>>, members = ['u-priya']) => ({ ...SPACES[1], id, name: 'Priya Shah, Lena Gone', type: 'dm', member_ids: members, past_members: past });
  const spaces = [SPACES[0], { ...gone('space-b', [{ id: 'u-lena', name: 'Lena Gone', left: true }]) }, gone('space-p', [{ id: 'u-forge', name: 'Forge Bot', left: false }])] as unknown as typeof SPACES;
  const page = await open(t, { at: '/chat?space=space-b', spaces });
  const note = page.getByText("Lena Gone is no longer in this chat and won't see new messages.");
  await note.waitFor();
  const named = (id: string, name: string) => page.locator(`a[href="/chat?space=${id}"]`).getByText(name, { exact: true }).count();
  assert.deepEqual([await named('space-b', 'Lena Gone'), await named('space-p', 'Forge Bot'), await page.getByText('Unknown', { exact: true }).count()], [1, 1, 0]);
  await room(page, 'general').click();
  await row(page, 'a159').waitFor({ state: 'attached' });
  assert.equal(await note.count(), 0);
});
