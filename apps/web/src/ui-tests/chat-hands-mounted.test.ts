/**
 * CI only (a browser). Chat for people who use the keyboard or a thumb, and its side panels (170): a message's tools are
 * one Tab stop, its "…" lies over nothing on a phone, popups take and give back the focus, the pins have one count, and a
 * panel never squeezes the conversation. The real chat page with only the network, socket and session replaced.
 */
// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { tapFaults } from '../../test/mounted/tap-area';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: `import './test/mounted/defty-chat-harness';
import { createRoot } from 'react-dom/client';
import { Toasts } from './src/components/toast';
import { api } from '@/lib/api';
// The legacy picker checks that its member lookup finishes in the session that started it.
window.signInForPicker = () => {
  const token = 'test.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org', sid: 'chat' })) + '.test';
  localStorage.setItem('deft-access-token', token);
  api.getAccessToken = () => token;
};
// The layout draws the notice column; the chat page alone does not.
if (typeof window !== 'undefined') { const column = document.createElement('div'); document.body.appendChild(column); createRoot(column).render(<Toasts />); }`, resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser',
    format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

/** Lee's three messages in a row, then Rahul's. `room` is the width the page has beside the sidebar. */
async function open({ width = 1440, room = width, phone = false, thread = false, fileOn = '', answer = false, height = 844, says = '' }: { says?: string; width?: number; room?: number; phone?: boolean; thread?: boolean; fileOn?: string; answer?: boolean; height?: number } = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width, height }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  // tsx wraps named functions in this helper, also the ones sent to the page.
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: `${css}\n#root{width:${room}px}` }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${thread ? '&thread=m1' : ''}`);
  await page.evaluate(([fileOn, answer, says]: [string, boolean, string]) => {
    const said = ['Morning', 'Ok', `${'The crates are at the north door now and the plan is here: '.slice(0, 44)}<a href="https://deft.test/plan">the plan for Friday</a>`, 'Thanks'];
    const all = said.map((content, index) => ({
      id: `m${index + 1}`, space_id: 's1', content: says && index === 2 ? says : `<p>${content}</p>`, user_id: index < 3 ? 'u-lee' : 'u-rahul', user_name: index < 3 ? 'Lee Moreau' : 'Rahul Mehta', user_kind: 'human',
      user_avatar: null, is_deleted: false, is_pinned: false, edited_at: index === 3 ? '2026-10-22T10:01:00.000Z' : null, created_at: new Date(Date.UTC(2026, 9, 22, 10, 0, index)).toISOString(),
      reactions: [], reply_count: 0, latest_reply_at: null, file_ids: fileOn === `m${index + 1}` ? ['f1'] : [],
      ...(fileOn === `m${index + 1}` ? { files: [{ id: 'f1', name: 'plan.pdf', type: 'application/pdf', size: 2048, url: '/api/files/f1' }] } : {}),
      // An agent's answer: its sources, then its reactions, then the link to its thread.
      ...(answer && index === 1 ? { user_kind: 'agent', reply_count: 2, latest_reply_at: '2026-10-22T10:02:00.000Z',
        reactions: [{ emoji: '👍', count: 2, users: ['u-lee', 'u-rahul'] }, { emoji: '🎉', count: 1, users: ['u-lee'] }],
        metadata: { citations: ['Launch brief', 'Pricing answers'].map((title, i) => ({ type: 'page', id: `c${i}`, title, url: `/knowledge?page=c${i}` })) } } : {}),
    }));
    const pin = (id: string) => ({ id: `p-${id}`, message_id: id, content: `Pinned ${id}`, author_name: 'Lee Moreau', created_at: all[0]!.created_at, pinned_at: all[0]!.created_at });
    (window as any).__pinned = ['m1'];
    (window as any).__deftApiOverride = (method: string, url: string) => {
      const pins = (window as any).__pinned as string[];
      if (method === 'POST' && url === '/api/spaces/s1/pins') {
        const refusal = (window as any).__refusesPins;
        if (refusal) return typeof refusal === 'object' ? refusal : { status: 500, body: { error: 'Failed to pin message' } };
        (window as any).__pinned = [(window as any).__deftLastPost.message_id, ...pins];
        return { body: { success: true } };
      }
      if (method === 'GET' && url === '/api/messages/s1') return { body: { messages: all } };
      if (method === 'GET' && url === '/api/messages/m1/thread') return { body: { parent: all[0], replies: [] } };
      if (method === 'GET' && url === '/api/spaces/s1/pins') return { body: pins.map(pin) };
      if (method === 'GET' && url === '/api/spaces/s1/knowledge') return { body: { entries: [] } };
      if (method === 'GET' && url === '/api/members/u-lee') return { body: { id: 'u-lee', name: 'Lee Moreau', title: 'Yard lead', kind: 'human' } };
      if (method === 'GET' && url === '/api/messages/m4/history') return { body: { versions: [{ id: 'v1', content: '<p>Thanx</p>', edited_at: all[3]!.created_at }] } };
      const unpinned = method === 'DELETE' && url.startsWith('/api/spaces/s1/pins/') && url.split('/').pop();
      if (unpinned) { (window as any).__pinned = pins.filter((id) => id !== unpinned); return { body: { success: true } }; }
      return undefined;
    };
  }, [fileOn, answer, says]);
  await page.addScriptTag({ content: js });
  await page.locator('[data-message-id="m4"]').getByText('Thanks').waitFor();
  return { page, errors, close: () => context.close() };
}

/** What has the focus: its name, and the message it is in. */
const focused = (page: any) => page.evaluate(() => {
  const at = document.activeElement as HTMLElement;
  return [at.getAttribute('aria-label') ?? at.getAttribute('title') ?? at.textContent!.trim(), at.closest('[data-message-id]')?.getAttribute('data-message-id') ?? null].join(' @ ');
});

test('by keyboard: one stop for the tools of a message, the arrows move through them, and the menu gives the focus back', async () => {
  const { page, errors, close } = await open();
  try {
    await page.locator('[data-message-id="m1"]').getByRole('button', { name: 'More message actions' }).focus();
    const stops: string[] = [];
    for (let i = 0; i < 4; i++) { await page.keyboard.press('Tab'); stops.push(await focused(page)); }
    // The writer once for each group, then one stop for each message, and the link in one of them.
    assert.deepEqual(stops, ['Lee Moreau @ m1', 'More message actions @ m2', 'More message actions @ m3', 'the plan for Friday @ m3']);

    await page.keyboard.press('Shift+Tab');
    const tools = page.locator('[data-message-id="m3"]').getByRole('toolbar', { name: 'Message actions' });
    await tools.waitFor();
    assert.equal(await tools.evaluate((bar: HTMLElement) => getComputedStyle(bar).opacity), '1');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focused(page), 'React @ m3');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focused(page), 'React with 👍 @ m3');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focused(page), 'React with ❤️ @ m3');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focused(page), 'React with 🎉 @ m3');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focused(page), 'Reply @ m3');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu', { name: 'More message actions' });
    await menu.waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Copy link');
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(page), 'Mark unread @ ');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More message actions');
    assert.equal(await focused(page), 'More message actions @ m3');

    // The tools go when the focus does.
    await page.locator('[data-message-id="m1"]').getByRole('button', { name: 'Lee Moreau' }).focus();
    await tools.waitFor({ state: 'detached' });
    await page.keyboard.press('Enter');
    await page.getByText('Yard lead').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('Yard lead').waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('390px: the "…" of one-line messages in a row lie over nothing, not over a link and not over each other', async () => {
  const { page, errors, close } = await open({ width: 390, phone: true });
  try {
    const seen = await page.evaluate(() => [...document.querySelectorAll('[data-message-id]')].map((message) => {
      const button = message.querySelector('[aria-label="Open message actions"]')!.getBoundingClientRect();
      const words: DOMRect[] = [];
      const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        if (walker.currentNode.textContent!.trim()) words.push(...range.getClientRects());
      }
      const over = words.filter((line) => line.width > 0 && line.right > button.left + 0.5 && line.left < button.right && line.bottom > button.top + 0.5 && line.top < button.bottom);
      return { width: button.width, height: button.height, top: button.top, bottom: button.bottom, lines: words.length, over: over.length };
    }));
    assert.equal(seen.length, 4);
    for (const [index, button] of seen.entries()) {
      assert.ok(button.width >= 44 && button.height >= 44, JSON.stringify(button));
      assert.equal(button.over, 0, `message ${index + 1}: ${JSON.stringify(button)}`);
      if (index > 0) assert.ok(button.top >= seen[index - 1].bottom - 0.5, `message ${index + 1} starts below the last one's button: ${JSON.stringify(seen)}`);
    }
    assert.ok(seen[2].lines > 1, 'the message with a link takes more than one line');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the earlier versions of a message stay on the screen, and close with Escape or a tap outside', async () => {
  for (const phone of [true, false]) {
    const { page, errors, close } = await open({ width: phone ? 390 : 1440, phone });
    try {
      const edited = page.getByRole('button', { name: '(edited)', exact: true });
      const history = page.getByRole('dialog', { name: 'Edit history' });
      await edited.click();
      await history.getByText('Thanx').waitFor();
      const box = await history.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= (phone ? 390 : 1440) && box.y >= 0 && box.y + box.height <= 844, JSON.stringify(box));
      // Nothing lies over it, the message box least of all.
      assert.equal(await history.getByText('Thanx').evaluate((words: Element) => {
        const at = words.getBoundingClientRect();
        return words.contains(document.elementFromPoint(at.x + 2, at.y + at.height / 2));
      }), true);
      await page.keyboard.press('Escape');
      await history.waitFor({ state: 'detached' });
      await edited.click();
      await history.waitFor();
      await page.locator('[data-chat-header]').click({ position: { x: 10, y: 4 } });
      await history.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally { await close(); }
  }
});

test('Escape dismisses legacy mention help before closing a thread', async () => {
  const { page, errors, close } = await open({ thread: true });
  try {
    const thread = page.getByRole('heading', { name: 'Thread' });
    await thread.waitFor();
    await page.evaluate(() => (window as any).signInForPicker());
    const box = page.locator('.deft-editor[aria-label="Reply..."]');
    await box.click();
    await page.keyboard.insertText('@chatgpt');
    const help = page.locator('[data-dock-popup] [data-unbound-ai-guidance="chatgpt"]');
    await help.waitFor();
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'detached' });
    assert.equal(await thread.count(), 1, 'the first Escape only closes help');
    assert.equal(await box.textContent(), '@chatgpt');
    await page.keyboard.press('Escape');
    await thread.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the schedule popup on a phone sideways has room for the day and the time; elsewhere it is as wide as before', async () => {
  for (const [width, height, phone, wide, text] of [[844, 390, true, 320, 16], [1440, 844, false, 256, 12]] as const) {
    const { page, close } = await open({ width, height, phone });
    try {
      await page.locator('.deft-editor').first().click();
      await page.keyboard.type('See you Friday');
      await page.getByTitle('Schedule send').click();
      const popup = page.getByRole('dialog', { name: 'Schedule send' });
      const box = (await popup.boundingBox())!, field = popup.getByLabel('Custom time');
      assert.deepEqual([box.width, await field.evaluate((el: Element) => Number.parseFloat(getComputedStyle(el).fontSize))], [wide, text]);
      assert.ok(box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
      if (phone) assert.ok((await field.boundingBox())!.width >= 210);
    } finally { await close(); }
  }
});

test('the schedule popup takes the focus; Escape closes it and "+" and gives the focus back, and a thread stays open', async () => {
  const { page, errors, close } = await open({ thread: true });
  try {
    await page.getByRole('heading', { name: 'Thread' }).waitFor();
    await page.locator('.deft-editor').first().click();
    await page.keyboard.type('See you Friday');
    await page.getByTitle('Schedule send').focus();
    await page.keyboard.press('Enter');
    const popup = page.getByRole('dialog', { name: 'Schedule send' });
    await popup.waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'In 30 minutes');
    await page.keyboard.press('Shift+Tab');
    await popup.waitFor({ state: 'detached' });
    assert.equal(await focused(page), 'Schedule send @ ');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.textContent === 'In 30 minutes');
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'detached' });
    assert.equal(await focused(page), 'Schedule send @ ');

    await page.getByRole('button', { name: 'Open compose actions' }).first().focus();
    await page.keyboard.press('Enter');
    await page.getByText('Work actions').waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Escape');
    await page.getByText('Work actions').waitFor({ state: 'detached' });
    assert.equal(await focused(page), 'Open compose actions @ ');

    assert.equal(await page.getByRole('heading', { name: 'Thread' }).count(), 1, 'the thread is still open');
    await page.keyboard.press('Escape');
    await page.getByRole('heading', { name: 'Thread' }).waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the count in the header opens and closes the pinned list, and both follow every pin', async () => {
  const { page, errors, close } = await open();
  try {
    const list = page.locator('.pinned-dropdown');
    await page.getByRole('button', { name: '1 pinned message', exact: true }).click();
    await list.getByText('Pinned m1').waitFor();
    await page.getByRole('button', { name: '1 pinned message', exact: true }).click();
    await list.waitFor({ state: 'detached' });

    await page.evaluate(() => { (window as any).__pinned = ['m2', 'm1']; (window as any).__deftDeliver('pins:updated', { space_id: 's1' }); });
    await page.getByRole('button', { name: '2 pinned messages', exact: true }).click();
    assert.equal(await list.getByRole('button', { name: 'Unpin' }).count(), 2);
    await list.getByRole('button', { name: 'Unpin' }).first().click();
    await page.getByRole('button', { name: '1 pinned message', exact: true }).waitFor();
    assert.equal(await list.getByRole('button', { name: 'Unpin' }).count(), 1);
    await page.keyboard.press('Escape');
    await list.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the notice about a message that was not pinned goes once it is pinned after all', async () => {
  const { page, errors, close } = await open();
  try {
    const pin = async () => {
      const row = page.locator('[data-message-id="m2"]');
      await row.getByRole('button', { name: 'More message actions' }).focus();
      await row.getByRole('button', { name: 'Pin', exact: true }).click();
    };
    const notice = page.getByText("Couldn't pin the message. Try again.");
    await page.evaluate(() => { (window as any).__refusesPins = true; });
    await pin();
    await notice.waitFor();
    await page.evaluate(() => { (window as any).__refusesPins = false; });
    await pin();
    await page.getByRole('button', { name: '2 pinned messages', exact: true }).waitFor();
    await notice.waitFor({ state: 'detached', timeout: 2_000 });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('pinning in an archived space shows the server sentence without Try again, while other failures keep their words', async () => {
  const { page, errors, close } = await open();
  try {
    const pin = async () => {
      const row = page.locator('[data-message-id="m2"]');
      await row.getByRole('button', { name: 'More message actions' }).focus();
      await row.getByRole('button', { name: 'Pin', exact: true }).click();
    };
    await page.evaluate(() => {
      (window as any).__refusesPins = { status: 409, body: { error: 'This space is archived', code: 'SPACE_ARCHIVED' } };
    });
    await pin();
    await page.getByText('This space is archived').waitFor();
    assert.equal(await page.getByText("Couldn't pin the message. Try again.").count(), 0);

    await page.evaluate(() => {
      (window as any).__refusesPins = { status: 500, body: { error: 'Internal failure' } };
    });
    await pin();
    await page.getByText("Couldn't pin the message. Try again.").waitFor();
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const panel of ['Thread', 'Knowledge'] as const) {
  test(`${panel}: beside the conversation on a wide page, over it at 1280px, and the screen on a phone`, async () => {
    for (const [width, room, place] of [[1440, 1190, 'beside'], [1280, 1030, 'over'], [390, 390, 'alone']] as const) {
      const { page, errors, close } = await open({ width, room, phone: width === 390, thread: panel === 'Thread' });
      try {
        if (panel === 'Knowledge') {
          if (width === 390) {
            await page.getByRole('button', { name: 'More space actions' }).click();
            await page.getByRole('menuitem', { name: 'Open knowledge panel' }).click();
          } else await page.getByRole('button', { name: 'Open knowledge panel' }).click();
        }
        const title = page.getByText(panel, { exact: true }).last();
        await title.waitFor();
        const at = await title.evaluate((element: HTMLElement) => {
          const box = element.closest('[data-side-panel]')!.firstElementChild!.getBoundingClientRect();
          const talk = document.querySelector('[data-message-id]')!.closest('.overflow-y-auto')!.getBoundingClientRect();
          return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, talk: talk.width, talkRight: talk.right };
        });
        const about = `${width}px: ${JSON.stringify(at)}`;
        assert.deepEqual([at.top, at.bottom, at.right], [0, 844, room], about);
        if (place === 'alone') assert.equal(at.left, 0, about);
        else assert.equal(at.right - at.left, 400, about);
        // The words wrap beside it either way.
        if (place !== 'alone') assert.deepEqual([at.talk, at.talkRight], [room - 400, at.left], about);
        await page.getByRole('button', { name: panel === 'Thread' ? (width === 390 ? 'Back to the chat' : 'Close thread') : 'Close', exact: true }).click();
        await title.waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
      } finally { await close(); }
    }
  });
}

/** Opens Knowledge from the header (on a phone from its menu), or the thread that the address names. */
async function panelOpen(page: any, panel: 'Thread' | 'Knowledge') {
  if (panel === 'Knowledge' && page.viewportSize().width < 768) {
    await page.getByRole('button', { name: 'More space actions' }).click();
    await page.getByRole('menuitem', { name: 'Open knowledge panel' }).click();
  } else if (panel === 'Knowledge') await page.getByRole('button', { name: 'Open knowledge panel' }).click();
  await page.getByText(panel, { exact: true }).last().waitFor();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))));
}

test('over the conversation, “Open knowledge panel” puts Knowledge in the place of an open thread', async () => {
  for (const [width, room] of [[1280, 1030], [1024, 774]] as const) {
    const { page, errors, close } = await open({ width, room, thread: true });
    try {
      await panelOpen(page, 'Thread');
      const thread = page.getByText('Thread', { exact: true });
      const knowledge = page.getByText('Knowledge', { exact: true });
      await page.getByRole('button', { name: 'Open knowledge panel' }).click();
      await thread.waitFor({ state: 'detached' });
      await knowledge.last().waitFor();
      // A thread opened now lies on top of Knowledge, and the button says so.
      await page.locator('[data-message-id="m1"]').getByRole('button', { name: 'More message actions' }).focus();
      // Away and back by keyboard: after a press with the mouse, focus() alone does not show the tools.
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await page.locator('[data-message-id="m1"]').getByRole('button', { name: 'Reply', exact: true }).click();
      await thread.last().waitFor();
      await page.getByRole('button', { name: 'Open knowledge panel' }).click();
      await thread.waitFor({ state: 'detached' });
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      await knowledge.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally { await close(); }
  }
});

for (const panel of ['Thread', 'Knowledge'] as const) {
  test(`${panel} over the conversation: every button of the channel's message box can be pressed, and the centred notice is whole`, async () => {
    // 774px is what a page of 1024px leaves beside the sidebar.
    for (const [width, room] of [[1280, 1030], [1024, 774]] as const) {
      const { page, errors, close } = await open({ width, room, thread: panel === 'Thread' });
      try {
        await page.evaluate(() => (window as any).__deftDeliver('message:new', {
          id: 'm5', space_id: 's1', content: 'Scout is paused and will answer when somebody starts it again', user_id: 'u-lee', user_name: 'Lee Moreau', user_avatar: null, is_deleted: false,
          edited_at: null, created_at: '2026-10-22T10:00:05.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], metadata: { kind: 'system_note' },
        }));
        await page.locator('.deft-editor').first().click();
        await page.keyboard.type('See you Friday');
        await panelOpen(page, panel);
        const seen = await page.evaluate(() => {
          const box = document.querySelector('.deft-editor')!.closest('.flex-shrink-0.relative')!;
          const left = document.querySelector('[data-side-panel="over"]')!.getBoundingClientRect().left;
          const shown = [...box.querySelectorAll('button')].filter((button) => button.getBoundingClientRect().width > 0);
          const hidden = shown.filter((button) => { const r = button.getBoundingClientRect(); return r.right > left || !button.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)); });
          const centred = [...document.querySelectorAll('[data-message-id] > .justify-center')].map((line) => line.firstElementChild!.getBoundingClientRect().right);
          return { left, names: shown.map((button) => button.title || button.getAttribute('aria-label')), hidden: hidden.map((button) => button.title || button.getAttribute('aria-label')), centred, behind: !!box.closest('[inert]') };
        });
        assert.deepEqual([seen.hidden, seen.behind], [[], false], `${width}px: ${JSON.stringify(seen)}`);
        assert.ok(seen.names.includes('Schedule send') && seen.names.some((name: string) => /^Send message/.test(name)), JSON.stringify(seen.names));
        assert.ok(seen.centred.length === 2 && seen.centred.every((right: number) => right <= seen.left), `${width}px: ${JSON.stringify(seen)}`);
        assert.deepEqual(errors, []);
      } finally { await close(); }
    }
  });

  test(`${panel} over the conversation: Tab only reaches what is clear of it, in the header, the messages and the message box`, async () => {
    for (const [width, room] of [[1280, 1030], [1024, 774]] as const) {
      const { page, errors, close } = await open({ width, room, thread: panel === 'Thread' });
      try {
        await page.locator('.deft-editor').first().click();
        await page.keyboard.type('See you Friday');
        await panelOpen(page, panel);
        await page.locator('[data-chat-tabs] button').first().focus();
        const names: string[] = [];
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press('Tab');
          const at = await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
            const element = document.activeElement as HTMLElement;
            const left = document.querySelector('[data-side-panel="over"]')!.getBoundingClientRect().left;
            const r = element.getBoundingClientRect();
            const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
            done({ name: element.getAttribute('aria-label') ?? element.title ?? element.textContent, box: !!element.closest('.deft-editor') || !!element.querySelector('.deft-editor'), right: r.right, left, seen: r.width > 0 && !!hit && !hit.closest('[data-side-panel]') });
          }))));
          if (at.box) break;
          names.push(at.name);
          assert.ok(at.right <= at.left + 0.5 && at.seen, `${width}px, "${at.name}": ${JSON.stringify(at)}`);
        }
        for (const name of ['Catch up on this space', panel === 'Knowledge' ? 'Close knowledge panel' : 'Open knowledge panel', 'More message actions']) assert.ok(names.includes(name), `${width}px, ${name}: ${names.join(' | ')}`);
        assert.deepEqual(errors, []);
      } finally { await close(); }
    }
  });

  // 570px is what a page of 820px leaves beside the sidebar; 760px is a phone held sideways, where the panel fills the screen.
  for (const [width, room] of [[820, 570], [760, 760]] as const) test(`${panel} at ${width}px: the whole room behind it cannot be reached, and works again when it closes`, async () => {
    const { page, errors, close } = await open({ width, room, phone: width === 760, thread: panel === 'Thread' });
    try {
      await panelOpen(page, panel);
      assert.deepEqual(await page.evaluate(() => ['.deft-editor', '[data-chat-header]', '[data-message-id]'].map((part) => !!document.querySelector(part)!.closest('[inert]'))), [true, true, true]);
      if (panel === 'Thread') await page.keyboard.press('Escape');
      else await page.getByRole('button', { name: 'Close', exact: true }).click();
      await page.getByText(panel, { exact: true }).last().waitFor({ state: 'detached' });
      await page.locator('.deft-editor').first().click();
      await page.keyboard.type('Back');
      await page.locator('.deft-editor').getByText('Back').waitFor();
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });
}

test('by touch: a name with its picture is one target of 44px, "(edited)" has its own, and neither lies over the words', async () => {
  const { page, errors, close } = await open({ width: 390, phone: true });
  try {
    const seen = await page.evaluate(() => {
      const name = [...document.querySelectorAll('[data-message-id="m4"] button')].find((button) => button.textContent === 'Rahul Mehta')!;
      const edited = [...document.querySelectorAll('[data-message-id="m4"] button')].find((button) => /edited/.test(button.textContent!))!;
      edited.scrollIntoView({ block: 'center' });
      const hit = (x: number, y: number) => document.elementFromPoint(x, y);
      const at = name.getBoundingClientRect();
      // The square over the picture: its corners and the middle.
      const square = [[-43, -5], [-1, -5], [-22, 16], [-43, 37], [-1, 37]].map(([x, y]) => hit(at.left + x!, at.top + y!) === name);
      const said = document.querySelector('[data-message-id="m4"]')!;
      const walker = document.createTreeWalker(said, NodeFilter.SHOW_TEXT);
      let thanks: DOMRect | null = null;
      while (walker.nextNode()) if (walker.currentNode.textContent!.trim() === 'Thanks') { const range = document.createRange(); range.selectNodeContents(walker.currentNode); thanks = range.getBoundingClientRect(); }
      const e = edited.getBoundingClientRect();
      const over = hit((thanks!.left + thanks!.right) / 2, (thanks!.top + thanks!.bottom) / 2);
      // The message's "…" lies over all of it: near its corners and in the middle.
      const more = said.querySelector('[aria-label="Open message actions"]')!;
      const m = more.getBoundingClientRect();
      const pressable = [[12, 6], [32, 6], [22, 22], [12, 40], [32, 40]].map(([x, y]) => more.contains(hit(m.left + x!, m.top + y!)));
      return { pressable, square, edited: [e.width, e.height], apart: e.left >= thanks!.right || e.top >= thanks!.bottom, words: over !== name && over !== edited };
    });
    assert.deepEqual(seen.square, [true, true, true, true, true], JSON.stringify(seen));
    assert.deepEqual(seen.pressable, [true, true, true, true, true], JSON.stringify(seen));
    assert.ok(seen.edited[0] >= 44 && seen.edited[1] >= 44, JSON.stringify(seen));
    assert.deepEqual([seen.apart, seen.words], [true, true], JSON.stringify(seen));
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('on a touch tablet the tools of a message lie over the name and the words, and each can be pressed', async () => {
  const { page, errors, close } = await open({ width: 1024, phone: true });
  try {
    await page.locator('[data-message-id="m4"]').getByRole('button', { name: 'More message actions' }).focus();
    await page.keyboard.press('ArrowLeft');
    const tools = page.locator('[data-message-id="m4"]').getByRole('toolbar', { name: 'Message actions' });
    await tools.waitFor();
    const covered = await tools.evaluate((bar: HTMLElement) => [...bar.querySelectorAll('button')].filter((button) => {
      const r = button.getBoundingClientRect();
      return !button.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2));
    }).map((button) => button.title));
    assert.deepEqual(covered, []);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

/** Lets a test see and answer one more route of the page's fake server, on top of the ones `open` set up. */
async function answer(page: any, rules: Array<{ method: string; url: string; reply: unknown }>) {
  await page.evaluate((added: Array<{ method: string; url: string; reply: unknown }>) => {
    const w = window as any;
    const before = w.__deftApiOverride;
    w.__calls = [];
    w.__deftApiOverride = (method: string, url: string, full: string) => {
      w.__calls.push(`${method} ${url}`);
      const rule = added.find((r) => r.method === method && r.url === url);
      if (rule) return rule.reply;
      return before?.(method, url, full);
    };
  }, rules);
}

test('the emoji picker of a message stays open while the pointer crosses to it; a pick or Escape closes it and the tools go', async () => {
  const { page, errors, close } = await open();
  try {
    await answer(page, [{ method: 'POST', url: '/api/messages/m3/reactions', reply: { body: {} } }]);
    const row = page.locator('[data-message-id="m3"]');
    const react = row.getByRole('button', { name: 'React', exact: true });
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await row.hover();
    await react.click();
    await picker.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search emoji');
    // From the real button, across the gap, onto the picker: the row's tools are still there at every step.
    const [from, to] = await Promise.all([react.boundingBox(), picker.boundingBox()]);
    const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
    const end = { x: to.x + to.width / 2, y: to.y + 30 };
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(start.x + ((end.x - start.x) * step) / 12, start.y + ((end.y - start.y) * step) / 12);
      assert.equal(await picker.count(), 1, `the picker is there at step ${step}`);
    }
    assert.equal(await react.count(), 1, 'the button that opened it is still there');
    assert.equal(await react.getAttribute('aria-expanded'), 'true');
    // Escape closes it, and the focus goes back to the button.
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'detached' });
    await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.getAttribute('title') === 'React');

    // Pick one: the reaction is sent, the picker goes, and so do the tools once the pointer is away.
    await row.hover();
    await react.click();
    await picker.waitFor();
    await picker.getByRole('button', { name: '😀', exact: true }).click().catch(async () => { await picker.locator('button:not([aria-label])').first().click(); });
    await picker.waitFor({ state: 'detached' });
    assert.equal((await page.evaluate(() => (window as any).__calls as string[])).filter((call: string) => call === 'POST /api/messages/m3/reactions').length, 1);
    await page.mouse.move(5, 5);
    await row.getByRole('toolbar', { name: 'Message actions' }).waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const [size, height] of [['a tall window', 844], ['a short window', 430]] as const) {
  test(`Remind me in ${size}: the times stay on the screen, the first can be seen, and the result is told, also when the request does not arrive`, async () => {
    const { page, errors, close } = await open();
    try {
      await page.setViewportSize({ width: 1440, height });
      const row = page.locator('[data-message-id="m4"]');
      await row.hover();
      await row.getByRole('button', { name: 'More message actions' }).click();
      const menu = page.getByRole('menu', { name: 'More message actions' });
      await menu.waitFor();
      await page.waitForTimeout(250);
      const [more, shut] = await Promise.all([row.getByRole('button', { name: 'More message actions' }).boundingBox(), menu.boundingBox()]);
      const openedBelow = shut.y >= more.y + more.height - 1;
      await menu.getByRole('menuitem', { name: 'Remind me' }).click();
      const first = menu.getByRole('menuitem', { name: 'In 20 minutes' });
      await first.waitFor();
      await page.waitForTimeout(250);
      const [m, f] = await Promise.all([menu.boundingBox(), first.boundingBox()]);
      assert.ok(m.y >= 0 && m.y + m.height <= height, `the menu is on the screen: ${JSON.stringify(m)}`);
      assert.ok(f.y >= m.y - 1 && f.y + f.height <= m.y + m.height + 1, `and the first time is inside it: ${JSON.stringify({ m, f })}`);
      // The side it opened on is the side it stays on: it does not jump over the button when it grows.
      assert.equal(m.y >= more.y + more.height - 1, openedBelow, `still ${openedBelow ? 'below' : 'above'} the button: ${JSON.stringify({ more, shut, m })}`);

      // A refusal says why; a request that never arrives says so too; a success confirms.
      await answer(page, [{ method: 'POST', url: '/api/reminders', reply: 'network-error' }]);
      await first.click();
      await page.getByText("Couldn't set the reminder. Try again.").waitFor();
      await row.hover();
      await row.getByRole('button', { name: 'More message actions' }).click();
      await page.getByRole('menu', { name: 'More message actions' }).getByRole('menuitem', { name: 'Remind me' }).click();
      await answer(page, [{ method: 'POST', url: '/api/reminders', reply: { body: { id: 'r1' } } }]);
      await page.getByRole('menu', { name: 'More message actions' }).getByRole('menuitem', { name: 'In 1 hour' }).click();
      await page.getByText('Reminder set: in 1 hour').waitFor();
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });
}

for (const [phone, width] of [[false, 1440], [true, 390]] as const) {
  test(`${phone ? 'the phone sheet' : 'the menu'} of a message names Save to Knowledge for words alone, and for words with a file`, async () => {
    for (const [fileOn, label] of [['', 'Save to Knowledge'], ['m4', 'Save message text to Knowledge']] as const) {
      const { page, errors, close } = await open({ width, phone, fileOn });
      try {
        const row = page.locator('[data-message-id="m4"]');
        if (phone) {
          await row.getByRole('button', { name: 'Open message actions' }).click();
          await page.getByRole('dialog').getByText(label, { exact: true }).waitFor();
        } else {
          await row.hover();
          await row.getByRole('button', { name: 'More message actions' }).click();
          await page.getByRole('menu', { name: 'More message actions' }).getByRole('menuitem', { name: label, exact: true }).waitFor();
        }
        assert.deepEqual(errors, []);
      } finally { await close(); }
    }
  });
}

test('More opened below a message, then the window gets shorter: the menu is not squeezed to nothing, and an action can be reached', async () => {
  const { page, errors, close } = await open();
  try {
    await page.setViewportSize({ width: 1440, height: 560 });
    const row = page.locator('[data-message-id="m2"]');
    await row.hover();
    const more = row.getByRole('button', { name: 'More message actions' });
    await more.click();
    const menu = page.getByRole('menu', { name: 'More message actions' });
    await menu.waitFor();
    await page.waitForTimeout(250);
    // Shorter and shorter: the room under the button goes first.
    for (const height of [440, 360]) {
      await page.setViewportSize({ width: 1440, height });
      await page.waitForTimeout(300);
      const [m, b] = await Promise.all([menu.boundingBox(), more.boundingBox()]);
      assert.ok(m.height >= 60, `${height}px: the menu keeps a height of its own (${Math.round(m.height)})`);
      assert.ok(m.y >= 0 && m.y + m.height <= height, `${height}px: and is inside the window: ${JSON.stringify({ m, b })}`);
      const reachable = await menu.getByRole('menuitem').evaluateAll((items: Element[], limit: number) => items.some((item) => {
        const at = item.getBoundingClientRect();
        const menuAt = item.closest('[role="menu"]')!.getBoundingClientRect();
        return at.top >= menuAt.top - 1 && at.bottom <= menuAt.bottom + 1 && at.top >= 0 && at.bottom <= limit;
      }), height);
      assert.equal(reachable, true, `${height}px: at least one action is fully on the screen`);
      assert.equal(await menu.evaluate((el: Element) => el.contains(document.activeElement)), true, `${height}px: the focus is still inside the menu`);
    }
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const [screen, width, height] of [['a phone', 390, 844], ['a touch tablet', 820, 1180]] as const) {
  test(`${width}px: on ${screen} an answer's sources, reactions and thread link keep their taps apart`, async () => {
    const { page, errors, close } = await open({ width, height, phone: true, answer: true });
    try {
      const message = page.locator('[data-message-id="m2"]');
      await message.getByRole('link', { name: 'Launch brief' }).waitFor();
      const pills = message.locator('.agent-message-blocks a, button[aria-pressed], button[aria-label="Add reaction"]');
      assert.ok(await pills.count() >= 5, 'two sources, two reactions and the add button');
      assert.deepEqual(await tapFaults(pills), []);
      // The thread's link comes under the reactions: 6 px off them, so a tap on its top edge is its own.
      const under = await message.getByRole('button', { name: /thread repl/ }).evaluate((link: HTMLElement) => {
        const at = link.getBoundingClientRect();
        const above = [...link.closest('[data-message-id]')!.querySelectorAll('button[aria-pressed], button[aria-label="Add reaction"]')].map((el) => el.getBoundingClientRect());
        return {
          gap: at.top - Math.max(...above.map((box) => box.bottom)),
          taken: above.filter((box) => !link.contains(document.elementFromPoint(box.left + box.width / 2, at.top + 1))).length,
        };
      });
      assert.ok(under.gap >= 5.5, `the link stands off the reactions: ${under.gap} px`);
      assert.equal(under.taken, 0, 'no reaction takes a tap on the link');
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });
}

const PRESS = { id: 'p-press', name: 'Press 2', prefix: 'PRS', color: null };
const FAIR = { id: 'p-fair', name: 'Book fair', prefix: 'FAIR', color: null };
/** "Create task" on the third message, which says more than words, in a workspace with these projects. */
async function makeTask(page: any, projects: unknown[]) {
  await page.route('**/api/native-mentions/resolve', (route: any) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const ref = { schema_version: 'deft.resource_ref.v2', provider: { kind: 'core', provider_instance_id: 'people' }, resource_type: 'person', resource_id: 'u-rahul' };
    return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify({ items: [{ ref, state: 'available', label: 'Rahul Mehta' }] }) });
  });
  await page.evaluate((list: unknown[]) => {
    const w = window as any; const before = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, url: string, full: string) => {
      if (method === 'GET' && url === '/api/projects') { w.__projectsAsked = full; return { body: list }; }
      if (method === 'POST' && /^\/api\/projects\/[^/]+\/tasks$/.test(url)) { w.__createdIn = url; return { status: 201, body: { id: 't-new', number: 7, project_prefix: 'FAIR' } }; }
      return before(method, url, full);
    };
  }, projects);
  const message = page.locator('[data-message-id="m3"]');
  if (page.viewportSize().width < 768) {
    await message.getByRole('button', { name: 'Open message actions' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Create task' }).click();
  } else {
    await message.hover();
    await message.getByRole('button', { name: 'Create task' }).click();
  }
  return page.getByRole('dialog', { name: 'New task' });
}
const RICH = '<p>Hi <span data-deft-ref-kind="person" data-deft-ref-id="u-rahul">@Rahul Mehta</span>, <strong>two</strong> things:</p><p>Return Array&lt;string&gt; &amp; stop<br>[[file:f9]]</p>';

test('a task made from a message has its plain words, the project it goes to, and a way to open it', async () => {
  const { page, errors, close } = await open({ says: RICH });
  try {
    const form = await makeTask(page, [PRESS, { ...FAIR, linked_to_space: true }]);
    assert.equal(await form.getByRole('textbox', { name: 'Task title' }).inputValue(), 'Hi @Rahul Mehta, two things: Return Array<string> & stop');
    assert.equal(await form.getByRole('textbox', { name: 'Description' }).inputValue(), 'Hi @Rahul Mehta, two things:\nReturn Array<string> & stop\n\nCreated from chat in #launch');
    assert.equal(await page.evaluate(() => (window as any).__projectsAsked), '/api/projects?space_id=s1');
    // The channel's own project comes first, and can be changed.
    const project = form.getByRole('group', { name: 'Project' }).getByRole('button');
    assert.equal(await project.textContent(), 'Book fair');
    await project.click();
    await page.getByRole('dialog', { name: 'Project' }).getByRole('button', { name: 'Press 2' }).click();
    assert.equal(await project.textContent(), 'Press 2');
    await project.click();
    await page.getByRole('dialog', { name: 'Project' }).getByRole('button', { name: 'Book fair' }).click();
    await form.getByRole('button', { name: 'Create task' }).click();
    await form.waitFor({ state: 'detached' });
    const [where, sent] = await page.evaluate(() => [(window as any).__createdIn, (window as any).__deftLastPost]);
    assert.equal(where, '/api/projects/p-fair/tasks');
    assert.equal(sent.source_message_id, 'm3');
    assert.equal(sent.description, '<p>Hi @Rahul Mehta, two things:<br>Return Array&lt;string&gt; &amp; stop</p><p>Created from chat in #launch</p>');
    await page.getByText('FAIR-7 is in Book fair').waitFor();
    await page.getByRole('button', { name: 'Open task' }).click();
    await page.waitForURL('**/tasks?project=p-fair&task=FAIR-7');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a task from chat never selects or offers a project that cannot take tasks, even when linked to the room', async () => {
  const { page, errors, close } = await open();
  try {
    const form = await makeTask(page, [{ ...PRESS, linked_to_space: true, can_add_tasks: false }, FAIR]);
    const project = form.getByRole('group', { name: 'Project' }).getByRole('button');
    assert.equal(await project.textContent(), 'Book fair');
    await project.click();
    const picker = page.getByRole('dialog', { name: 'Project' });
    await picker.getByRole('button', { name: 'Book fair' }).waitFor();
    assert.equal(await picker.getByRole('button', { name: 'Press 2' }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a task from a room without a project goes to the last one used, and else the person chooses', async () => {
  const { page, errors, close } = await open();
  try {
    const form = await makeTask(page, [PRESS, FAIR]);
    const project = form.getByRole('group', { name: 'Project' }).getByRole('button');
    assert.equal(await project.textContent(), 'Choose a project');
    await form.getByRole('button', { name: 'Create task' }).click();
    await form.getByRole('alert').getByText('Choose a project for this task.').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__createdIn), undefined);
    await project.click();
    await page.getByRole('dialog', { name: 'Project' }).getByRole('button', { name: 'Book fair' }).click();
    assert.equal(await form.getByRole('alert').count(), 0);
    await form.getByRole('button', { name: 'Create task' }).click();
    await form.waitFor({ state: 'detached' });
    const again = await makeTask(page, [PRESS, FAIR]);
    assert.equal(await again.getByRole('group', { name: 'Project' }).getByRole('button').textContent(), 'Book fair');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const [width, height] of [[390, 844], [820, 1180], [1440, 900]] as const) {
  test(`${width}px: the form of a task from a message keeps its project in view`, async () => {
    const { page, close } = await open({ width, height, phone: width === 390, says: RICH });
    try {
      const form = await makeTask(page, [PRESS, { ...FAIR, name: 'The autumn book fair in the old customs house by the harbour', linked_to_space: true }]);
      const project = form.getByRole('group', { name: 'Project' }).getByRole('button');
      const [box, frame] = [await project.boundingBox(), await form.boundingBox()];
      assert.ok(box.x >= frame.x && box.x + box.width <= frame.x + frame.width + 1, 'a long name stays inside the form');
      assert.ok(await form.evaluate((el: Element) => el.scrollWidth <= el.clientWidth + 1));
      const shots = process.env.DEFT_TEST_SHOTS;
      if (shots) for (const theme of ['light', 'dark']) {
        await page.evaluate((name: string) => { document.documentElement.className = name; }, theme);
        await page.waitForTimeout(400);
        await page.screenshot({ path: `${shots}/task-from-chat-${width}-${theme}.png` });
      }
    } finally { await close(); }
  });
}

test('a slow mention cannot replace a newer task dialog and waiting for projects is visible', async () => {
  const { page, close } = await open({ says: RICH });
  try {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/native-mentions/resolve', async (route: any) => {
      await pending;
      await route.fulfill({ json: { items: [] }, headers: { 'access-control-allow-origin': '*' } });
    });
    await page.evaluate((project: unknown) => {
      const w = window as any, before = w.__deftApiOverride;
      w.__deftApiOverride = (method: string, url: string, full: string) => url === '/api/projects'
        ? new Promise(done => { w.showProjects = () => done({ body: [project] }); }) : before(method, url, full);
    }, PRESS);
    for (const id of ['m3', 'm4']) {
      const message = page.locator('[data-message-id="' + id + '"]');
      await message.hover();
      await message.getByRole('button', { name: 'Create task' }).click();
    }
    await page.waitForFunction(() => !!(window as any).showProjects);
    await page.getByText('Loading projects…').waitFor();
    await page.evaluate(() => (window as any).showProjects());
    const title = page.getByRole('dialog', { name: 'New task' }).getByRole('textbox', { name: 'Task title' });
    assert.equal(await title.inputValue(), 'Thanks');
    await title.fill('Keep my words');
    release();
    await page.waitForTimeout(300);
    assert.equal(await title.inputValue({ timeout: 1500 }), 'Keep my words');
  } finally { await close(); }
});

test('sending a message says "stopped typing" once, after "started" once', async () => {
  const { page, errors, close } = await open();
  try {
    await page.evaluate(() => {
      const w = window as any, before = w.__deftApiOverride;
      w.__deftApiOverride = (method: string, url: string) => (method === 'POST' && url.startsWith('/api/messages')
        ? { status: 201, body: { id: 'm5', space_id: 's1', content: '<p>See you Friday</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null, is_deleted: false, edited_at: null, created_at: '2026-10-22T10:05:00.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] } }
        : before(method, url));
    });
    await page.locator('.deft-editor').first().click();
    await page.keyboard.type('See you Friday');
    await page.getByRole('button', { name: /^Send message/ }).first().click();
    await page.waitForFunction(() => (window as any).__deftLastPost?.content?.includes('See you Friday'));
    assert.deepEqual(await page.evaluate(() => (window as any).__deftEmitted().filter((event: string) => event.startsWith('typing:'))), ['typing:start', 'typing:stop']);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
