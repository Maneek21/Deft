// Short videos of a named journey, played at a person's speed on the running app:
//   approval  a question to the agent in chat, its approval card, the receipt, Undo
//   theme     the Appearance page: dark, another highlight, then Chat, then a reload
//   motion    the micro animations: a switch, a checkbox, tabs, screens, channels, a menu, a dialog, a toast, a new
//             message, the side menu folding (motion-reduced: the same with reduced motion, where all is instant)
//   dm-switch quick switches between conversations, Defty → Scout → Forge → Jonah, a reload, again, then the launch
//             channel's approval cards: "Could not load approvals." must never show (170 retest, Q06)
//   dm-switch-429  the same switches, but the browser answers the first read of each approvals list of each conversation
//             after each switch and after each reload with 429 + Retry-After: 2 (simulated, and captioned on screen);
//             later reads reach the real server. The result notes the 429s, whether the error ever showed, and the card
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

// Quick switches between conversations at a person's speed (170 retest, Q06): Defty → Scout → Forge → Jonah from the
// side menu, a reload, and again, three rounds; then the launch channel and its approval cards. After each switch the
// film notes whether "Could not load approvals." shows; every answer of the two approval lists is counted by status,
// and a read the app cancelled on a switch is counted apart.
// With `simulate` (the dm-switch-429 film) the browser, not the server, refuses reads: after each switch, each reload
// and the last move to the launch channel, the first read of each approvals list (pending, settled) for each
// conversation is answered 429 with Retry-After: 2; every later read passes through to the real server. A caption on
// screen says so for the whole film. The film then records and does not stop on the error, so the build before the
// fix still plays to its end.
const SIMULATED_CAPTION = "The server's 'too many requests' answers are simulated in this film.";
const putCaption = (text) => {
  const put = () => {
    if (!document.body || document.getElementById('look170-simulated')) return;
    const d = document.createElement('div');
    d.id = 'look170-simulated';
    d.setAttribute('aria-hidden', 'true');
    d.textContent = text;
    Object.assign(d.style, {
      position: 'fixed', left: '8px', bottom: '8px', zIndex: '2147483647', maxWidth: '70vw', padding: '4px 8px',
      borderRadius: '4px', background: 'rgba(0,0,0,0.75)', color: '#fff', font: '12px/1.3 system-ui, sans-serif',
      pointerEvents: 'none',
    });
    document.body.appendChild(d);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', put); else put();
  // The app may redraw the page body; put it back if it goes.
  setInterval(put, 500);
};

const dmSwitchWith = (simulate) => async (page, note, device) => {
  const phone = (page.viewportSize()?.width ?? 1440) < 768;
  const lists = /\/api\/agent\/actions\/(pending|settled)-by-space/;
  note.answers = {}; note.cancelled = 0; note.switches = []; note.error_seen = [];
  page.on('response', (s) => { if (lists.test(s.url())) note.answers[s.status()] = (note.answers[s.status()] ?? 0) + 1; });
  page.on('requestfailed', (q) => { if (lists.test(q.url())) note.cancelled += 1; });
  const banner = () => page.getByText('Could not load approvals.', { exact: true });
  // Which (list, conversation) reads were already refused since the last switch or reload.
  let refused = new Set();
  let phase = 'start';
  const fresh = (name) => { refused = new Set(); phase = name; };
  let watch;
  if (simulate) {
    note.simulated = 'browser answers 429 + Retry-After: 2 to the first read of each approvals list (pending, settled) for each conversation after each switch, each reload and the move to the launch channel';
    note.simulated_429 = 0; note.simulated_at = []; note.error_ever_seen = false;
    await page.addInitScript(putCaption, SIMULATED_CAPTION);
    await page.evaluate(putCaption, SIMULATED_CAPTION);
    await page.route(lists, async (route) => {
      const u = new URL(route.request().url());
      const key = `${u.pathname.includes('settled') ? 'settled' : 'pending'}:${u.searchParams.get('space_id') ?? ''}`;
      if (refused.has(key)) return route.continue();
      refused.add(key);
      note.simulated_429 += 1;
      note.simulated_at.push(`${phase} ${key}`);
      return route.fulfill({
        status: 429,
        headers: { 'Retry-After': '2', 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Too many requests', code: 'RATE_LIMITED' }),
      });
    });
    // Look for the error often, not only after each pause, so a short showing is not missed.
    watch = setInterval(() => {
      banner().first().isVisible().then((v) => { if (v) note.error_ever_seen = true; }, () => {});
    }, 250);
  }
  const first = async (locators) => {
    for (const l of locators) if (await l.count()) { const one = l.first(); if (await one.isVisible()) return one; }
    throw new Error('not on this screen');
  };
  const open = async (name) => {
    if (phone) { await press(page, page.getByRole('button', { name: 'Open navigation', exact: true })).catch(() => {}); await pause(600); }
    const by = new RegExp(`^${name}`);
    const nav = page.getByRole('navigation');
    await press(page, await first([nav.getByRole('link', { name: by }), nav.getByRole('button', { name: by }), page.getByRole('link', { name: by }), page.getByRole('button', { name: by })]));
    await page.waitForURL((u) => u.pathname.startsWith('/chat'), { timeout: 15_000 });
  };
  for (let round = 1; round <= 3; round += 1) {
    for (const name of ['Defty', 'Scout', 'Forge', 'Jonah']) {
      const at = `${round}:${name}`;
      fresh(at);
      try { await open(name); note.switches.push(at); } catch (e) { note.switches.push(`${at} not shown: ${String(e.message ?? e).split('\n')[0].slice(0, 100)}`); }
      // A person's quick glance, then on to the next.
      await pause(1100);
      if (await banner().count() && await banner().first().isVisible()) note.error_seen.push(at);
    }
    fresh(`${round}:reload`);
    await page.reload({ waitUntil: 'load' });
    await pause(2500);
    if (await banner().count() && await banner().first().isVisible()) note.error_seen.push(`${round}:after reload`);
  }
  // The approvals area: the launch channel's waiting card, read after all of that.
  fresh('launch');
  await page.goto(new URL(`/chat?space=${state.ids.spaces.launch}`, BASE).toString(), { waitUntil: 'load' });
  // The waiting card itself, whatever its decision button says ("Post message", "Create task", "Approve", …).
  const card = page.locator('[data-approval-card]').last();
  await card.waitFor({ timeout: 30_000 }).then(async () => {
    await card.scrollIntoViewIfNeeded();
    note.approval_card_label = await card.getAttribute('aria-label');
    note.approval_card_buttons = (await card.getByRole('button').allInnerTexts()).map((t) => t.trim()).filter(Boolean).slice(0, 8);
    note.approval_card = note.approval_card_buttons.length > 0;
  }, () => { note.approval_card = false; });
  note.approval_card_at_end = note.approval_card;
  // Long enough for a quiet retry after a Retry-After to have run.
  await pause(8000);
  note.error_at_end = Boolean(await banner().count() && await banner().first().isVisible());
  if (note.error_at_end) note.error_seen.push('end');
  if (simulate) {
    clearInterval(watch);
    if (note.error_seen.length) note.error_ever_seen = true;
    await page.unroute(lists);
    void device;
    return;
  }
  if (note.error_seen.length) throw new Error(`"Could not load approvals." showed at ${note.error_seen.join(', ')}`);
  void device;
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
  motion: { path: '/settings/agent-employees', play: motionSteps },
  'motion-reduced': { path: '/settings/agent-employees', reducedMotion: 'reduce', play: motionSteps },
  'dm-switch': { path: '/chat?space={space}', play: dmSwitchWith(false) },
  'dm-switch-429': { path: '/chat?space={space}', play: dmSwitchWith(true) },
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
fs.writeFileSync(path.join(OUT, 'summary.txt'), `${[`${job.name}: ${job.journey} on ${job.after.slice(0, 9)}`, ...results.map((r) => `${r.device}: ${r.failed ? `STOPPED: ${r.failed}` : 'played to the end'}; ${JSON.stringify(r.note)}; ${r.errors.length} errors`)].join('\n')}\n`);
