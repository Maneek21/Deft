// Short videos of a named journey, played at a person's speed on the running app:
//   approval  a question to the agent in chat, its approval card, the receipt, Undo
//   theme     the Appearance page: dark, another highlight, then Chat, then a reload
//   motion    the micro animations: a switch, a checkbox, tabs, screens, channels, a menu, a dialog, a toast, a new
//             message, the side menu folding (motion-reduced: the same with reduced motion, where all is instant)
//   toasts    the DM with the agent and two waiting cards while toasts arrive: Approve and Dismiss, a card's button at the
//             top of the list, the header's buttons and the message box must each be clear of every toast and take a
//             real click, on every device the job names (phone, short phone, tablet, laptop): a covered one makes the job red
// The agent is a script that uses the public MCP calls. What the app does not offer is written down, not hidden.
// Usage: node look170/journeys.mjs --base <url> --private <dir> --out <dir>   (env JOB)
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { McpClient } from '../lib/mcp.mjs';
import { sharedSession, eventually } from '../lib/api.mjs';
import { people, PASSWORD } from '../people.mjs';
import { BROWSER, DEVICES, camera, find, pause } from './camera.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('base'); const PRIVATE = path.resolve(arg('private')); const OUT = path.resolve(arg('out'));
const job = JSON.parse(process.env.JOB);
const state = { ...JSON.parse(fs.readFileSync(path.join(PRIVATE, 'state.json'), 'utf8')), password: PASSWORD };
const tokens = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'look-tokens.json'), 'utf8'));
state.sessions.nadia = { ...state.sessions.nadia, ...tokens.nadia };
const cam = camera({ base: BASE, privateDir: PRIVATE, clock: null });
const nadia = sharedSession(state, BASE, 'nadia', people.nadia);
const kai = sharedSession(state, BASE, 'kai', people.kai);
const scout = state.ids.agents.scout;
const agent = new McpClient(BASE, scout.token, { label: 'Scout (scripted client)' });
const tool = (name, args) => agent.call(name, { caller_employee_slug: scout.slug, ...args });
const button = (b, n) => b.getByRole('button', { name: n, exact: true });
const radio = (b, n) => b.getByRole('radio', { name: n, exact: true });

// A dot that follows the pointer, so a viewer sees what is pressed.
const pointer = () => {
  const draw = () => {
    const dot = document.createElement('div');
    dot.setAttribute('aria-hidden', 'true');
    dot.style.cssText = 'position:fixed;z-index:2147483647;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(255,120,40,.45);border:2px solid #ff7828;pointer-events:none;left:-50px;top:-50px;transition:transform .12s';
    document.documentElement.append(dot);
    addEventListener('mousemove', (e) => { dot.style.left = `${e.clientX}px`; dot.style.top = `${e.clientY}px`; }, true);
    addEventListener('mousedown', () => { dot.style.transform = 'scale(.6)'; }, true);
    addEventListener('mouseup', () => { dot.style.transform = ''; }, true);
  };
  if (document.documentElement) draw(); else addEventListener('DOMContentLoaded', draw);
};
async function press(page, target) {
  const b = await target.boundingBox();
  if (b) { await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 24 }); await pause(350); }
  await target.click({ timeout: 8000 });
}

// The micro animations of 170 at a person's speed: a switch, a checkbox, the Chat/Docs tabs, a Knowledge view, the side
// menu Chat → Tasks → Knowledge → Drive, channel to channel, a menu, a dialog, a toast, a message arriving, the side menu
// folding, and a grey placeholder if one shows. Each step that cannot be found is written down and the film goes on.
// `motion-reduced` plays the same with reduced motion, where all of it is instant.
const motionSteps = async (page, note, device) => {
  const phone = device !== 'laptop' && (page.viewportSize()?.width ?? 1440) < 768;
  note.steps = {};
  const step = async (name, run) => {
    try { note.steps[name] = (await run()) ?? 'shown'; } catch (e) { note.steps[name] = `not shown: ${String(e.message ?? e).split('\n')[0].slice(0, 160)}`; }
    await pause(900);
  };
  const first = async (locators) => {
    for (const l of locators) if (await l.count()) { const one = l.first(); if (await one.isVisible()) return one; }
    throw new Error('not on this screen');
  };
  // What each screen shows once it is there, at this width. Tasks: its title (a phone has no Select). Chat: on a phone
  // the Chat and Docs tabs sit in "More", so the More button is what shows.
  const LANDMARK = {
    '/tasks': () => page.getByRole('heading', { level: 1 }),
    '/knowledge': () => page.getByRole('tablist', { name: 'Knowledge views' }),
    '/drive': () => page.getByRole('main'),
    '/chat': () => (phone ? page.getByRole('button', { name: 'More channel actions', exact: true }) : page.getByRole('tablist', { name: 'Chat and documents' })),
  };
  const arrived = async (to) => {
    const where = to.split('?')[0];
    await page.waitForURL((u) => u.pathname.startsWith(where), { timeout: 15_000 });
    await LANDMARK[where]().first().waitFor({ timeout: 15_000 });
  };
  // A place by its address: a fresh load, for when the move itself is not what is filmed.
  const goTo = async (to) => { await page.goto(new URL(to, BASE).toString()); await arrived(to); await pause(1200); };
  // On a phone the side menu is a drawer: open it first, and only while it is closed.
  const openDrawer = async () => {
    if (!phone) return;
    await press(page, page.getByRole('button', { name: 'Open navigation', exact: true }));
    await pause(700);
  };
  // The side menu, by a click: the screen change is what is filmed. If the click does not get there, the address does,
  // so the steps after it still play on the right screen.
  const nav = async (name, to) => {
    try {
      await openDrawer();
      // By its address: a link's name can carry a count ("Chat" with unread messages).
      await press(page, await first([page.locator(`nav a[href="${to}"] >> visible=true`), page.getByRole('navigation').getByRole('link', { name, exact: true }), page.getByRole('link', { name, exact: true })]));
      await arrived(to);
      await pause(1400);
      return 'shown';
    } catch (e) {
      await goTo(to);
      return `reached by address (the click did not get there: ${String(e.message ?? e).split('\n')[0].slice(0, 100)})`;
    }
  };
  note.reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  note.tokens = await page.evaluate(() => ['--motion-fast', '--motion-base', '--motion-slow'].map((t) => getComputedStyle(document.documentElement).getPropertyValue(t).trim()));

  // 1. A switch in Settings: Scout paused and resumed again.
  await step('switch', async () => {
    await pause(1500);
    const toggle = await first([page.getByRole('button', { name: /^(Pause|Resume) Scout/ }), page.getByRole('switch')]);
    await toggle.scrollIntoViewIfNeeded();
    await press(page, toggle);
    await pause(1600);
    await press(page, await first([page.getByRole('button', { name: /^(Pause|Resume) Scout/ }), page.getByRole('switch')]));
    await pause(1200);
  });
  // Settings has its own side menu, so Tasks is reached by its address.
  await step('to-tasks', async () => { await goTo('/tasks'); return 'reached by address (Settings has its own side menu)'; });
  // 2. A task's checkbox: Select, then one task.
  await step('checkbox', async () => {
    if (phone) return 'a phone has no Select on Tasks; the checkbox plays in the laptop film';
    await press(page, await first([page.getByRole('button', { name: 'Select', exact: true })]));
    await pause(900);
    const box = await first([page.getByRole('checkbox', { name: /^Select / })]);
    await box.check({ force: true });
    await pause(1200);
    await box.uncheck({ force: true });
    await pause(900);
    await press(page, await first([page.getByRole('button', { name: 'Select', exact: true })]));
  });
  // 5. The side menu, Tasks → Knowledge, and 4. a Knowledge view switch.
  await step('nav-knowledge', () => nav('Knowledge', '/knowledge'));
  await step('knowledge-views', async () => {
    const views = page.getByRole('tablist', { name: 'Knowledge views' });
    for (const name of ['Activity', 'Stats', 'Pages']) { await press(page, views.getByRole('tab', { name, exact: true })); await pause(1300); }
  });
  // 7. A menu (MenuSelect) opening and closing: the Type filter.
  await step('menu', async () => {
    const button = await first([page.getByRole('button', { name: /^Type/ })]);
    await press(page, button);
    await pause(1500);
    await page.keyboard.press('Escape');
    await pause(900);
    await press(page, button);
    await pause(1200);
    await press(page, await first([page.getByRole('menuitemradio').nth(1)]));
    await pause(1200);
    await press(page, button);
    await pause(900);
    await press(page, await first([page.getByRole('menuitemradio').first()]));
  });
  // 12. A grey placeholder, if one shows while Drive loads (Knowledge → Drive by the side menu).
  await step('skeleton', async () => {
    const seen = page.waitForSelector('.skeleton, .animate-pulse', { state: 'visible', timeout: 6000 }).then(() => 'caught one', () => 'none showed long enough');
    const how = await nav('Drive', '/drive');
    return `${await seen}; ${how}`;
  });
  // 5. Drive → Chat by the side menu.
  await step('nav-chat', () => nav('Chat', '/chat'));
  // 6. Channel to channel.
  await step('channels', async () => {
    for (const key of ['general', 'eng', 'launch']) {
      await openDrawer();
      await press(page, await first([page.locator(`a[href="/chat?space=${state.ids.spaces[key]}"] >> visible=true`)]));
      await page.waitForURL((u) => u.searchParams.get('space') === state.ids.spaces[key], { timeout: 15_000 });
      await LANDMARK['/chat']().first().waitFor({ timeout: 15_000 });
      await pause(1600);
    }
  });
  // 3. The Chat and Docs tabs.
  await step('chat-docs-tabs', async () => {
    if (phone) {
      // On a phone: More, Docs, then the "Docs" chip that goes back to Chat.
      await press(page, page.getByRole('button', { name: 'More channel actions', exact: true }));
      await pause(900);
      await press(page, page.getByRole('menu').getByText('Docs', { exact: true }).first());
      await pause(1500);
      await press(page, page.getByRole('button', { name: 'Back to chat', exact: true }));
      await pause(1200);
      return 'shown (More, Docs, back by the chip)';
    }
    const tabs = page.getByRole('tablist', { name: 'Chat and documents' });
    await press(page, tabs.getByRole('tab', { name: 'Docs', exact: true }));
    await pause(1500);
    await press(page, tabs.getByRole('tab', { name: 'Chat', exact: true }));
    await pause(1200);
  });
  // 10. A new message arriving while the channel is watched, from Kai. What the page plays is noted as it starts
  // (a string, so nothing in the page is a named function).
  await step('new-message', async () => {
    if (new URL(page.url()).searchParams.get('space') !== state.ids.spaces.launch) await goTo(`/chat?space=${state.ids.spaces.launch}`);
    await page.evaluate(`(() => { window.__arrivals = []; const animate = Element.prototype.animate; Element.prototype.animate = function (frames, options) { const run = animate.call(this, frames, options); queueMicrotask(() => { if (run.id === 'deft-arrive') window.__arrivals.push(this.getAttribute('data-message-id')); }); return run; }; })()`);
    const words = `Motion check: the status page is green (${device})`;
    await kai.post(`/api/messages/${state.ids.spaces.launch}`, { content: `<p>${words}</p>` });
    await page.getByText(words).last().waitFor({ timeout: 10_000 });
    await pause(400);
    note.arrival_played = await page.evaluate('window.__arrivals.length > 0');
    await pause(1500);
  });
  // 9. A toast: /mute then /unmute in the message box.
  await step('toast', async () => {
    const box = page.locator('[contenteditable="true"]').last();
    await box.waitFor({ timeout: 10_000 });
    for (const command of ['/mute', '/unmute']) {
      await press(page, box);
      await page.keyboard.type(command, { delay: 80 });
      await pause(500);
      await page.keyboard.press('Escape').catch(() => {});
      await page.keyboard.press('Enter');
      await page.locator('[data-toast]').first().waitFor({ timeout: 6000 });
      await pause(2200);
    }
  });
  // 8. A dialog: Create space, opened and closed.
  await step('dialog', async () => {
    await openDrawer();
    await press(page, await first([page.getByRole('button', { name: 'Create space', exact: true })]));
    await page.getByRole('dialog').first().waitFor({ timeout: 6000 });
    await pause(1800);
    await page.keyboard.press('Escape');
    await pause(1000);
    if (phone) { await page.keyboard.press('Escape').catch(() => {}); await pause(600); }
  });
  // 11. The side menu folds and unfolds (wide screens).
  await step('sidebar-fold', async () => {
    if (phone) return 'a phone has no folded menu';
    await press(page, await first([page.getByRole('button', { name: 'Collapse sidebar', exact: true })]));
    await pause(1500);
    await press(page, await first([page.getByRole('button', { name: 'Expand sidebar', exact: true })]));
    await pause(1500);
  });
};

const journeys = {
  approval: {
    path: '/chat?space={space}',
    async play(page, note, device) {
      const space = state.ids.spaces.launch;
      // Scout is awake before the question, so chat does not say it is offline.
      await agent.initialize();
      await tool('fetch_unread', {}).catch(() => {});
      const title = device === 'laptop' ? 'Collect the last three pricing answers' : `Collect the missing pricing answers (${device})`;
      const words = device === 'laptop' ? 'please make a task for the pricing answers that are still missing' : 'please add a task to collect the missing pricing answers';
      const box = page.locator('[contenteditable="true"]').last();
      await press(page, box);
      await page.keyboard.type('@Sco', { delay: 90 });
      const choice = page.getByRole('option', { name: /Scout/ }).first();
      await choice.waitFor({ timeout: 8000 });
      await press(page, choice);
      await page.keyboard.type(words, { delay: 40 });
      await pause(500);
      const send = page.getByRole('button', { name: /^Send/ }).last();
      if (await send.count()) await press(page, send); else await page.keyboard.press('Enter');
      const asked = await eventually(async () => {
        const answer = await nadia.get(`/api/messages/${space}?limit=10`);
        const mine = (answer.messages ?? answer).find((m) => m.content.includes(words));
        if (!mine) throw new Error('the question did not arrive');
        return mine;
      }, { tries: 15, waitMs: 1000 });
      await pause(1500);
      await tool('fetch_unread', {}).catch(() => {});
      await tool('send_message', { target: { space_id: space }, content: 'I can add it to the launch project. Please check it first.' });
      await pause(1200);
      await tool('request_human_approval', { action: 'task_create', summary: 'Create a task for the missing pricing answers',
        params: { source_message_id: asked.id, project_id: state.ids.projects.launch, title, priority: 'p1' } });
      // This film's own card: other cards can wait in the same channel.
      // The smallest box with its title and the button. If that box holds other cards' buttons too, the button is not ours.
      const card = async (name, tries) => {
        for (let i = 0; i < tries; i += 1) {
          const box = page.locator('div, section, article').filter({ hasText: title }).filter({ has: page.getByRole('button', { name }) }).last();
          if (await box.count() && await box.getByRole('button', { name: /^(Approve|Review|Create task|Undo)/ }).count() === 1) return box.getByRole('button', { name }).elementHandle();
          await pause(500);
        }
        return null;
      };
      const made = async () => { const a = await nadia.get(`/api/projects/${state.ids.projects.launch}/tasks`); return (a.tasks ?? a).some((t) => t.title === title); };
      let approve = await card(/^(Approve|Review|Create task)/, 30);
      if (!approve) throw new Error('the card for this question did not show');
      await approve.scrollIntoViewIfNeeded();
      await pause(2500);
      // An action raised to full review opens in full first; then the button says what it does.
      if (/^Review/.test(await approve.innerText())) {
        note.read_in_full = true;
        await press(page, approve);
        approve = await card(/^(Approve|Create task)/, 16);
        if (!approve) throw new Error('the full card has no button to approve');
        await approve.scrollIntoViewIfNeeded();
        await pause(2500);
      }
      await press(page, approve);
      note.task_made = await eventually(async () => { if (!await made()) throw new Error('not yet'); return true; }, { tries: 15, waitMs: 1000 }).catch(() => false);
      await pause(3500);
      note.button_gone = !await approve.isVisible();
      note.still_shown_in_chat = await page.getByText(title).count() > 0;
      const undo = await card(/^Undo/, 10);
      note.undo_offered = Boolean(undo);
      if (note.undo_offered) {
        await press(page, undo);
        await pause(1500);
        const sure = page.locator('[role="dialog"], [role="alertdialog"]').getByRole('button', { name: /^Undo/ }).first();
        if (await sure.count()) await press(page, sure);
        await pause(3500);
        note.task_gone = !await made();
      }
    },
  },
  theme: {
    path: '/settings/appearance',
    async play(page, note) {
      await pause(1200);
      for (const name of ['Dark', 'Teal', 'Plum', 'Light']) {
        const choice = await find(page, [name], [(b, n) => b.locator('label').filter({ has: b.page().getByRole('radio', { name: n, exact: true }) }), radio, button], { tries: 15 });
        await press(page, choice);
        await pause(1500);
      }
      await press(page, await find(page, ['Dark'], [(b, n) => b.locator('label').filter({ has: b.page().getByRole('radio', { name: n, exact: true }) })]));
      await pause(1800);
      note.saved = (await page.getByRole('status').allInnerTexts()).filter(Boolean);
      await page.goto(`/chat?space=${state.ids.spaces.launch}`, { waitUntil: 'load' });
      await pause(3000);
      await page.reload({ waitUntil: 'load' });
      await pause(3000);
      note.after_reload = await page.evaluate(() => ({ mode: localStorage.getItem('deft-theme'), dark: document.documentElement.classList.contains('dark') || !document.documentElement.classList.contains('light'), highlight: document.documentElement.dataset.accent ?? null }));
    },
  },
  // Toasts in an open conversation (screen fixes batch 1, U2): the DM with Scout holds two approval cards; Kai mentions
  // you in #general, so toasts arrive while the DM is open. First one long toast alone; then, twice each time, with a
  // card's main button and its Dismiss put at the foot of the messages where the newest card sits, and once with a
  // card's button at the top of the list. Each such button, the message box and every button in the conversation's
  // header must be clear of every toast and take a real click (Playwright refuses a click another element would catch).
  // Where one card stands for all (below 640 px wide or 500 px high) it must say "N new messages"; elsewhere each toast
  // is its own card. First a burst of four within about 3 s: a card's main button, Dismiss and Details. On every device a covered control, or a click that does not reach it, stops the film and the job
  // goes red: since round 2 the rule holds at every width (a tablet too), not only on a phone.
  // Round 4: then a late card: with a burst up (in the corner where the list's end leaves it room), the agent's approval
  // card arrives at the foot of the messages; its buttons must take a press, with no notice over them.
  toasts: {
    path: '/chat?space={agentDm}',
    async play(page, note) {
      const dm = cam.vars.agentDm;
      if (!dm) throw new Error('the seed has no DM with the agent');
      const oneCard = await page.evaluate(() => matchMedia('(max-width: 639.98px), (max-height: 499.98px)').matches);
      note.one_card = oneCard;
      note.strict = true;
      note.checks = [];
      await agent.initialize();
      await tool('fetch_unread', {}).catch(() => {});
      // Two fresh cards, raised while the DM is open. Every device plays on the same stack, so each run marks its
      // cards' words: a card is then found by its whole words, never by an earlier run's card that says the same.
      const run = `run ${Date.now().toString(36).slice(-5)}`;
      const asks = [
        { words: 'Please post the beta survey link in the launch channel. Show me first.', content: `Beta survey for the launch teams: five questions, two minutes. Link in the brief (${run}).` },
        { words: 'Please post the demo time in the launch channel. Show me first.', content: `The launch demo is on Wednesday at 16:00 in the big room and on the call (${run}).` },
      ];
      note.run = run;
      for (const ask of asks) {
        const asked = await nadia.post(`/api/messages/${dm}`, { content: `<p>${ask.words}</p>` });
        await tool('fetch_unread', {}).catch(() => {});
        await tool('request_human_approval', { action: 'send_message', summary: `Post this in the launch channel: ${ask.content.slice(0, 40)}`,
          params: { source_message_id: (asked.message ?? asked).id, target: { space_id: state.ids.spaces.launch }, content: ask.content } });
        await pause(1500);
      }
      // Each card by the words it would post; if a card does not show them, the two newest cards.
      let cards = asks.map((ask) => page.locator('section[data-approval-card]').filter({ hasText: `(${run})` }).filter({ hasText: ask.content.slice(0, 30) }).last());
      try {
        for (const card of cards) await card.waitFor({ timeout: 12_000 });
        note.cards_by = 'their words';
      } catch {
        const all = page.locator('section[data-approval-card]');
        await all.nth(1).waitFor({ timeout: 12_000 });
        const n = await all.count();
        cards = [all.nth(n - 2), all.last()];
        note.cards_by = 'order';
      }
      await pause(1500);
      let mention = 0;
      const titles = () => page.locator('[data-notification-toast] [data-toast-title]').allInnerTexts();
      // The toasts that showed must be the real ones: one card saying how many where one stands for all, else each.
      const sayWhatCame = async (name, count) => {
        const shown = (await titles()).map((t) => t.trim());
        note.checks.push({ name: `${name}: what shows`, titles: shown });
        if (oneCard) {
          const many = /^(\d+) new messages$/.exec(shown[0] ?? '');
          if (shown.length !== 1 || (count > 1 ? !many || Number(many[1]) < count : !/mentioned you/.test(shown[0]))) throw new Error(`${name}: expected one card for ${count}, saw ${JSON.stringify(shown)}`);
        } else if (shown.length < Math.min(count, 3)) throw new Error(`${name}: expected ${count} cards, saw ${JSON.stringify(shown)}`);
      };
      const toastsArrive = async (name, words = ['can you check the launch checklist before noon?', 'the status page copy is ready for you too.']) => {
        for (const said of words) {
          mention += 1;
          await kai.post(`/api/messages/${state.ids.spaces.general}`, { content: `<p><@${nadia.userId}|Nadia Okafor> ${said} (${mention})</p>` });
          await pause(400);
        }
        await page.locator('[data-notification-toast]').first().waitFor({ state: 'visible', timeout: 10_000 });
        await pause(600);
        await sayWhatCame(name, words.length);
      };
      // Where a target is, whether a toast (or the "Jump to latest" pill) lies over any part of it, whether a press at its
      // centre reaches it, and what that press would reach instead.
      const look = (target) => target.evaluate((el) => {
        const b = el.getBoundingClientRect();
        const toasts = [...document.querySelectorAll('[data-notification-toast]')].map((t) => t.getBoundingClientRect()).filter((t) => t.width > 0 && t.height > 0);
        const pill = [...document.querySelectorAll('button')].find((one) => one !== el && one.textContent.includes('Jump to latest') && one.getBoundingClientRect().height > 0);
        const p = pill?.getBoundingClientRect();
        const crosses = (t) => t.left < b.right && t.right > b.left && t.top < b.bottom && t.bottom > b.top;
        const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
        const named = (one) => !one ? 'nothing' : `${one.tagName.toLowerCase()}${one.closest('[data-notification-toast]') ? ' in a toast' : ''}: ${(one.getAttribute('aria-label') ?? one.textContent ?? '').trim().slice(0, 30)}`;
        return {
          toasts: toasts.length,
          over: toasts.some(crosses),
          pill_over: Boolean(p && crosses(p)),
          reached: Boolean(hit && (el === hit || el.contains(hit))),
          hit: named(hit),
          at: [Math.round(b.top), Math.round(b.bottom)], toastsAt: toasts.map((t) => [Math.round(t.top), Math.round(t.bottom)]),
        };
      });
      const check = async (name, target) => {
        const seen = { name, ...(await look(target)) };
        note.checks.push(seen);
        if (!seen.toasts) throw new Error(`${name}: no toast showed, so nothing was tested`);
        if (seen.over || !seen.reached) throw new Error(`${name}: a toast covers it ${JSON.stringify(seen)}`);
        if (seen.pill_over) throw new Error(`${name}: "Jump to latest" covers it ${JSON.stringify(seen)}`);
      };
      const composer = page.locator('[contenteditable="true"]').last();
      // Every button of the conversation's header (both rows), clear of the toasts, and a real click would reach it.
      const headerClear = async (name) => {
        await page.evaluate(() => {
          if (document.querySelector('[data-room-header]')) return;
          const more = [...document.querySelectorAll('button[aria-label]')].find((b) => /^(More space actions|Catch up on this space)$/.test(b.getAttribute('aria-label') ?? ''));
          more?.closest('.border-b')?.setAttribute('data-journey-header', '');
        });
        const buttons = page.locator('[data-room-header] button, [data-journey-header] button').filter({ visible: true });
        const count = await buttons.count();
        if (!count) throw new Error(`${name}: no header buttons found`);
        for (let i = 0; i < count; i += 1) {
          const one = buttons.nth(i);
          await check(`${name}: header "${(await one.getAttribute('aria-label')) ?? (await one.innerText()).trim().slice(0, 30)}"`, one);
          await one.click({ trial: true, timeout: 3000 });
        }
      };
      // The button sits at the foot of the messages, where a new card lands, then the toasts arrive and it is pressed.
      const pressWithToasts = async (name, button) => {
        await button.evaluate((el) => el.scrollIntoView({ block: 'end' }));
        await pause(600);
        await toastsArrive(name);
        await check(name, button);
        await check(`${name}: the message box`, composer);
        await headerClear(name);
        const b = await button.boundingBox();
        if (b) { await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 18 }); await pause(300); }
        await button.click({ timeout: 4000 });
        note.checks.at(-2).clicked = true;
        await pause(1500);
      };
      // A burst: four mentions within about 3 s, with card 1 at the foot of the messages. Right after, its main button
      // (Review, or the button that approves), Dismiss and Details each take a press at their middle: elementFromPoint
      // finds the button and Playwright's own click check lands on it (a trial click for the two that would answer the
      // card; Details is pressed for real, twice). No notice, "+1 more" or summary card lies over the card or the message box.
      {
        // The newest card, with the list at its latest message (as the sim case has it), the card brought whole into view.
        const card = cards[cards.length - 1];
        await card.evaluate((el) => { const list = el.closest('.overflow-y-auto'); if (list) list.scrollTop = list.scrollHeight; });
        await pause(600);
        await card.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
        await pause(600);
        const parts = {
          main: card.locator('button.deft-btn-primary').first(),
          Dismiss: card.getByRole('button', { name: /^(Dismiss|Decline|Reject)$/ }).first(),
          Details: card.getByRole('button', { name: 'Details', exact: true }).first(),
        };
        // Before the burst: all three buttons inside what the list shows, and no "Jump to latest" over the list's end.
        const inList = {};
        for (const [name, button] of Object.entries(parts)) {
          inList[name] = await button.evaluate((el) => {
            const b = el.getBoundingClientRect();
            const list = el.closest('.overflow-y-auto')?.getBoundingClientRect();
            return Boolean(list && b.top >= list.top - 0.5 && b.bottom <= list.bottom + 0.5 && b.height > 0);
          });
        }
        note.burst_before = inList;
        const missing = Object.entries(inList).filter(([, inside]) => !inside).map(([name]) => name);
        if (missing.length) throw new Error(`a burst of four: before it, not all of the card's buttons fit in the list: ${missing.join(', ')} outside`);
        const started = Date.now();
        await toastsArrive('a burst of four', ['the launch checklist is up.', 'the status page copy is ready.', 'the badges are at the desk.', 'the van leaves at three.'].map((w) => `${w} (burst)`));
        note.burst_ms = Date.now() - started;
        for (const [name, button] of Object.entries(parts)) await check(`a burst of four: ${name}`, button);
        await check('a burst of four: the message box', composer);
        const over = await card.evaluate((el) => {
          const whole = el.getBoundingClientRect();
          const box = el.closest('.overflow-y-auto')?.getBoundingClientRect() ?? whole;
          const c = { left: Math.max(whole.left, box.left), right: Math.min(whole.right, box.right), top: Math.max(whole.top, box.top), bottom: Math.min(whole.bottom, box.bottom) };
          if (c.right <= c.left || c.bottom <= c.top) return 0;
          return [...document.querySelectorAll('[data-notification-toasts-top], [data-notification-toast], [aria-label="Notifications"] > button')]
            .map((n) => n.getBoundingClientRect()).filter((n) => n.height > 0 && n.left < c.right && n.right > c.left && n.top < c.bottom && n.bottom > c.top).length;
        });
        // "Jump to latest" is checked button by button above (check).
        note.checks.push({ name: 'a burst of four: notices over the card', over });
        if (over) throw new Error(`a burst of four: ${over} notice(s) over the approval card`);
        await parts.main.click({ trial: true, timeout: 3000 });
        await parts.Dismiss.click({ trial: true, timeout: 3000 });
        await parts.Details.click({ timeout: 3000 });
        await pause(500);
        await parts.Details.click({ timeout: 3000 });
        await headerClear('a burst of four');
        await pause(7000);
      }
      // Late card (round 4, A): the list ends in short lines, so the burst may stand in the corner (w820s); while it is up,
      // the agent's approval card arrives at the foot of the messages, under the corner. Within one look (200 ms) the
      // notices move under the header, once: the card's main button, Dismiss and Details each take a press at their
      // middle (elementFromPoint), and no notice, "+1 more" or summary card lies over any of them.
      {
        const late = { words: 'Van time?', content: `The van leaves the office at 15:00 for the venue (${run}).` };
        const asked = await nadia.post(`/api/messages/${dm}`, { content: `<p>${late.words}</p>` });
        await tool('fetch_unread', {}).catch(() => {});
        for (const short of ['ok', 'thanks']) { await nadia.post(`/api/messages/${dm}`, { content: `<p>${short}</p>` }); await pause(300); }
        await pause(1200);
        await composer.evaluate((el) => { const list = [...document.querySelectorAll('.overflow-y-auto')].find((one) => one.querySelector('.deft-call-room')) ?? el.closest('.flex-col')?.querySelector('.overflow-y-auto'); if (list) list.scrollTop = list.scrollHeight; });
        await pause(600);
        // Conductor fix (round 4 films): the agent's card shows 10-20 s after the request, longer than a notice stays,
        // so the card was asked for first, the burst then comes, and one more notice keeps the burst up every 2.5 s
        // until the card shows (at most 10 more). The burst's place is decided before the card exists, as in the
        // case the round fixes; what the tool answered and the approval reads are kept so a stop says why.
        const where = () => page.evaluate(() => ({
          top: [...document.querySelectorAll('[data-notification-toasts-top] [data-notification-toast]')].filter((n) => n.getBoundingClientRect().height > 0).length,
          corner: [...document.querySelectorAll('#deft-bottom-notices [data-notification-toast]')].filter((n) => n.getBoundingClientRect().height > 0).length,
        }));
        const lateReads = [];
        const onLateResponse = (r) => { try { const u = new URL(r.url()); if (/\/api\/(agent|inbox|attention|spaces)/.test(u.pathname)) lateReads.push(`${r.status()} ${r.request().method()} ${u.pathname}${u.search.slice(0, 50)}`); } catch {} };
        page.on('response', onLateResponse);
        const askedAt = Date.now();
        note.late_tool = await tool('request_human_approval', { action: 'send_message', summary: `Post this in the launch channel: ${late.content.slice(0, 40)}`,
          params: { source_message_id: (asked.message ?? asked).id, target: { space_id: state.ids.spaces.launch }, content: late.content } })
          .then((r) => JSON.stringify(r ?? null).slice(0, 600), (e) => `threw: ${String(e?.message ?? e).slice(0, 400)}`);
        const card = page.locator('section[data-approval-card]').filter({ hasText: `(${run})` }).filter({ hasText: late.content.slice(0, 30) }).last();
        await toastsArrive('late card: a burst', ['the crates are packed.', 'the hall is booked.', 'the badges are printed.', 'the run of show is final.'].map((w) => `${w} (late)`));
        note.late_before = { ...(await where()), card_already: await card.count().then((n) => n > 0) };
        let shown = note.late_before.card_already;
        note.late_kept = 0;
        try {
          for (let i = 0; i < 10 && !shown; i++) {
            shown = await card.waitFor({ timeout: 2500 }).then(() => true, () => false);
            if (!shown) {
              mention += 1;
              await kai.post(`/api/messages/${state.ids.spaces.general}`, { content: `<p><@${nadia.userId}|Nadia Okafor> one more while the card comes (${mention})</p>` });
              note.late_kept += 1;
            }
          }
        } finally {
          page.off('response', onLateResponse);
          note.late_reads = lateReads.slice(-40);
          note.late_card_ms = Date.now() - askedAt;
        }
        if (!shown) throw new Error(`late card: the card did not show within ${Math.round((Date.now() - askedAt) / 1000)} s of the request`);
        await pause(600);
        note.late_after = await where();
        // Conductor fix 2 (round 4 films): the card hangs under its request, which has later lines after it, so on a short
        // or wide screen its buttons can sit outside what the list shows (under the header, or behind the message box).
        // A person scrolls it into view; the burst is still up. Whether it was in view first is kept.
        note.late_in_view = await card.evaluate((el) => {
          const list = el.closest('.overflow-y-auto'); const l = list?.getBoundingClientRect();
          return [...el.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().height > 0)
            .every((b) => { const r = b.getBoundingClientRect(); return Boolean(l) && r.top >= l.top && r.bottom <= l.bottom; });
        });
        if (!note.late_in_view) { await card.evaluate((el) => el.scrollIntoView({ block: 'end' })); await pause(400); note.late_scrolled = await where(); }
        const parts = {
          main: card.locator('button.deft-btn-primary').first(),
          Dismiss: card.getByRole('button', { name: /^(Dismiss|Decline|Reject)$/ }).first(),
          Details: card.getByRole('button', { name: 'Details', exact: true }).first(),
        };
        for (const [name, button] of Object.entries(parts)) {
          const seen = await button.evaluate((el) => {
            const b = el.getBoundingClientRect();
            const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
            const notices = [...document.querySelectorAll('[data-notification-toasts-top], [data-notification-toast], [aria-label="Notifications"] > button')]
              .map((n) => n.getBoundingClientRect()).filter((n) => n.height > 0);
            const over = notices.filter((n) => n.left < b.right && n.right > b.left && n.top < b.bottom && n.bottom > b.top).length;
            const named = (one) => !one ? 'nothing' : `${one.tagName.toLowerCase()}${one.closest('[data-notification-toast]') ? ' in a notice' : ''}: ${(one.getAttribute('aria-label') ?? one.textContent ?? '').trim().slice(0, 30)}`;
            return { at: [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)], hit: named(hit), reached: Boolean(hit && (el === hit || el.contains(hit))), over, notices: [...document.querySelectorAll('[data-notification-toast]')].filter((n) => n.getBoundingClientRect().height > 0).length };
          });
          note.checks.push({ name: `late card: ${name}`, ...seen });
          if (!seen.notices) throw new Error(`late card: ${name}: no notice was up, so nothing was tested`);
          if (seen.over || !seen.reached) throw new Error(`late card: ${name}: a notice covers it ${JSON.stringify({ ...seen, before: note.late_before, after: note.late_after })}`);
        }
        await parts.main.click({ trial: true, timeout: 3000 });
        await parts.Dismiss.click({ trial: true, timeout: 3000 });
        await parts.Details.click({ trial: true, timeout: 3000 });
        await pause(7000);
      }
      // One long toast alone: the header's buttons and the message box stay clear of it. Then it goes.
      await toastsArrive('one long toast', ['the launch checklist has grown: the venue, the badges, the press list, the live stream, the slides, the run of show and the backup plan all need a look from you before the noon review, and the van leaves at three.']);
      await check('one long toast: the message box', composer);
      await headerClear('one long toast');
      await pause(7000);
      // A card's button at the top of the list, under the header, while two arrive: clear, and reachable.
      const top = cards[1].getByRole('button', { name: /^(Dismiss|Decline|Reject)$/ }).first();
      await top.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await pause(600);
      await toastsArrive('a card at the top');
      await check('a card at the top: its Dismiss', top);
      await top.click({ trial: true, timeout: 3000 });
      await headerClear('a card at the top');
      await pause(7000);
      // Card 1: its main button (Review first where the card opens in full, then the button that approves).
      const first = cards[0];
      let main = first.locator('button.deft-btn-primary').first();
      const label = (await main.innerText()).trim();
      note.first_button = label;
      await pressWithToasts(`card 1: ${label}`, main);
      if (label === 'Review') {
        main = first.locator('button.deft-btn-primary').first();
        if (await main.count()) {
          const next = (await main.innerText()).trim();
          note.second_button = next;
          await pressWithToasts(`card 1: ${next}`, main);
        }
      }
      const sure = page.locator('[role="dialog"], [role="alertdialog"]').locator('button.deft-btn-primary, button.deft-btn-danger').last();
      if (await sure.count()) { await sure.click({ timeout: 4000 }).catch(() => {}); note.confirmed = true; await pause(1500); }
      // Card 2: Dismiss (the card's Decline).
      const decline = cards[1].getByRole('button', { name: /^(Dismiss|Decline|Reject)$/ }).first();
      await pressWithToasts(`card 2: ${(await decline.innerText()).trim()}`, decline);
      await pause(2500);
      note.toasts_at_end = await page.locator('[data-notification-toast]').count();
    },
  },
  motion: { path: '/settings/agent-employees', play: motionSteps },
  'motion-reduced': { path: '/settings/agent-employees', reducedMotion: 'reduce', play: motionSteps },
};

const which = journeys[job.journey];
const browser = await chromium.launch({ args: BROWSER });
const results = [];
for (const device of job.devices) {
  const r = { journey: job.journey, device, errors: [], writes: [], note: {} };
  const size = DEVICES[device].viewport;
  const dir = path.join(OUT, '.video');
  let visit;
  try {
    visit = await cam.open(browser, { route: { path: which.path, who: 'everyone' }, as: 'owner', device: { ...DEVICES[device], deviceScaleFactor: 1 }, mode: job.modes[0], r, more: { recordVideo: { dir, size }, reducedMotion: which.reducedMotion ?? 'no-preference' }, init: pointer });
    if (r.missing) throw new Error('this page does not exist in this commit');
    await which.play(visit.page, r.note, device);
  } catch (e) {
    r.failed = String(e.message ?? e).split('\n')[0].slice(0, 300);
    await visit?.page.screenshot({ path: path.join(OUT, `${job.journey}-${device}-stopped.png`) }).catch(() => {});
  }
  if (visit) { const video = visit.page.video(); await visit.context.close(); fs.copyFileSync(await video.path(), path.join(OUT, `${job.journey}-${device}.webm`)); }
  results.push(r);
  console.log(JSON.stringify({ ...r, errors: r.errors.length }));
}
await browser.close();
fs.rmSync(path.join(OUT, '.video'), { recursive: true, force: true });
fs.writeFileSync(path.join(OUT, 'journey.json'), JSON.stringify(results, null, 2));
// The toasts check is a test: any device where it stopped fails the job. The other journeys are films, and say so in summary.txt.
if (job.journey === 'toasts' && results.some((r) => r.failed)) process.exitCode = 1;
fs.writeFileSync(path.join(OUT, 'summary.txt'), `${[`${job.name}: ${job.journey} on ${job.after.slice(0, 9)}`, ...results.map((r) => `${r.device}: ${r.failed ? `STOPPED: ${r.failed}` : 'played to the end'}; ${JSON.stringify(r.note)}; ${r.errors.length} errors`)].join('\n')}\n`);
