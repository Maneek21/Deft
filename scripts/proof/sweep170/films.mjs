// The films look170/journeys.mjs does not have, played at a person's speed on the running app:
//   thread  Kai writes in a channel; Nadia answers in a thread; Kai answers back; the thread closes with its count
//   task    a new task from the Tasks page, opened, moved to In Progress, then to Done
//   doc     a sentence chosen in a document, a comment on it, Kai's answer, then Resolve
// Each step is written down as it plays (note.steps). A step that cannot be done stops the film; the last frame is kept.
// Same files as journeys.mjs: <journey>-<device>.webm, journey.json, summary.txt.
// Usage: node sweep170/films.mjs --base <url> --private <dir> --out <dir>   (env JOB)
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { sharedSession, eventually } from '../lib/api.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { people, PASSWORD } from '../people.mjs';
import { BROWSER, DEVICES, camera, pause } from '../look170/camera.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('base'); const PRIVATE = path.resolve(arg('private')); const OUT = path.resolve(arg('out'));
const job = JSON.parse(process.env.JOB);
const state = { ...JSON.parse(fs.readFileSync(path.join(PRIVATE, 'state.json'), 'utf8')), password: PASSWORD };
const tokens = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'look-tokens.json'), 'utf8'));
for (const who of ['nadia', 'kai']) if (tokens[who]) state.sessions[who] = { ...state.sessions[who], ...tokens[who] };
const cam = camera({ base: BASE, privateDir: PRIVATE, clock: null });
const nadia = sharedSession(state, BASE, 'nadia', people.nadia);
const kai = sharedSession(state, BASE, 'kai', people.kai);
const text = (t) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
const scout = state.ids.agents.scout;
const agent = new McpClient(BASE, scout.token, { label: 'Scout (scripted client)' });
const tool = (name, args) => agent.call(name, { caller_employee_slug: scout.slug, ...args });

// A dot that follows the pointer, so a viewer sees what is pressed (as in journeys.mjs).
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
async function moveTo(page, target) {
  await target.scrollIntoViewIfNeeded({ timeout: 8000 }).catch(() => {});
  const b = await target.boundingBox();
  if (b) { await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 24 }); await pause(350); }
}
async function press(page, target) { await moveTo(page, target); await target.click({ timeout: 8000 }); }
// The first of several ways to find a thing that is on screen now.
async function first(locators, { tries = 30 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    for (const l of locators) {
      const n = await l.count();
      for (let k = n - 1; k >= 0; k -= 1) if (await l.nth(k).isVisible()) return l.nth(k);
    }
    await pause(300);
  }
  throw new Error('not on this screen');
}
const narrow = (page) => (page.viewportSize()?.width ?? 1440) < 768;
// One step of a film: written down as shown, or the film stops here with the reason.
const stepper = (note) => async (name, run) => {
  try { note.steps[name] = (await run()) ?? 'shown'; } catch (e) { note.steps[name] = 'stopped here'; throw new Error(`${name}: ${String(e.message ?? e).split('\n')[0].slice(0, 200)}`); }
  await pause(900);
};

const journeys = {
  // U2: an approval card at the foot of the agent's DM, four notices in about two seconds, then a real click on each of
  // its buttons, Details, the main one (Review) and Dismiss, each under its own burst. Each is written down as clicked,
  // opened or blocked (and by what), and the film goes on either way.
  u2: {
    path: '/chat?space={agentDm}',
    async play(page, note, device) {
      const step = stepper(note);
      const dm = cam.vars.agentDm;
      if (!dm) throw new Error('the seed has no DM with the agent');
      note.u2 = [];
      const run = `u2 ${Date.now().toString(36).slice(-5)}`;
      const asks = [
        { words: 'Please post the beta survey link in the launch channel. Show me first.', content: `Beta survey for the launch teams: five questions, two minutes (${run}).` },
        { words: 'Please post the demo time in the launch channel. Show me first.', content: `The launch demo is on Wednesday at 16:00 in the big room (${run}).` },
      ];
      let cards;
      await step('two approval cards', async () => {
        await agent.initialize();
        await tool('fetch_unread', {}).catch(() => {});
        for (const ask of asks) {
          const asked = await nadia.post(`/api/messages/${dm}`, { content: `<p>${ask.words}</p>` });
          await tool('fetch_unread', {}).catch(() => {});
          await tool('request_human_approval', { action: 'send_message', summary: `Post this in the launch channel: ${ask.content.slice(0, 40)}`,
            params: { source_message_id: (asked.message ?? asked).id, target: { space_id: state.ids.spaces.launch }, content: ask.content } });
          await pause(1500);
        }
        cards = asks.map((ask) => page.locator('section[data-approval-card]').filter({ hasText: ask.content.slice(0, 30) }).last());
        for (const card of cards) await card.waitFor({ timeout: 15_000 });
        await pause(1200);
      });
      let mention = 0;
      const burst = async () => {
        const started = Date.now();
        for (const said of ['the launch checklist is up.', 'the status page copy is ready.', 'the badges are at the desk.', 'the van leaves at three.']) {
          mention += 1;
          await kai.post(`/api/messages/${state.ids.spaces.general}`, { content: `<p><@${nadia.userId}|Nadia Okafor> ${said} (${mention})</p>` });
          await pause(300);
        }
        await page.locator('[data-notification-toast]').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
        await pause(700);
        return Date.now() - started;
      };
      const atFoot = async (card) => {
        await card.evaluate((el) => { const list = el.closest('.overflow-y-auto'); if (list) list.scrollTop = list.scrollHeight; el.scrollIntoView({ block: 'end' }); });
        await pause(800);
      };
      // One real click: what is under the button's middle first, then the click, then whether the button heard it.
      const test = async (cardNo, name, button, opened) => {
        const burst_ms = await burst();
        const seen = await button.evaluate((el) => {
          const b = el.getBoundingClientRect();
          const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
          const notices = [...document.querySelectorAll('[data-notification-toast]')].filter((n) => n.getBoundingClientRect().height > 0).length;
          const label = (one) => (!one ? 'nothing' : `${one.tagName.toLowerCase()}${one.closest('[data-notification-toast]') ? ' in a notice' : ''}: ${(one.getAttribute('aria-label') ?? one.textContent ?? '').trim().slice(0, 60)}`);
          window.__u2Heard = false;
          el.addEventListener('click', () => { window.__u2Heard = true; }, { once: true, capture: true });
          return { reached: Boolean(hit && (el === hit || el.contains(hit))), hit: label(hit), notices, text: el.textContent.trim().slice(0, 40) };
        });
        const t = { device, card: cardNo, button: name, label: seen.text, notices: seen.notices, burst_ms, reached_before: seen.reached, covered_by: seen.reached ? '' : seen.hit, result: 'blocked', reason: '' };
        try {
          await moveTo(page, button);
          await button.click({ timeout: 5000 });
          await pause(900);
          if (await page.evaluate(() => window.__u2Heard)) t.result = opened && await opened() ? 'opened' : 'clicked';
          else t.reason = 'the click did not reach the button';
        } catch (e) { t.reason = String(e.message ?? e).split('\n').find((l) => /intercepts|not stable|not visible|Timeout/.test(l))?.trim().slice(0, 200) ?? String(e.message ?? e).split('\n')[0].slice(0, 200); }
        note.u2.push(t);
        await pause(1500);
      };
      const [a, b] = [cards[1], cards[0]];
      const partsOf = (card) => ({
        main: card.locator('button.deft-btn-primary').first(),
        Dismiss: card.getByRole('button', { name: /^(Dismiss|Decline|Reject)$/ }).first(),
        Details: card.getByRole('button', { name: 'Details', exact: true }).first(),
      });
      await step('Details under a burst', async () => {
        await atFoot(a);
        const { Details } = partsOf(a);
        const size = await a.evaluate((el) => el.getBoundingClientRect().height);
        await test(2, 'Details', Details, async () => (await Details.getAttribute('aria-expanded')) === 'true' || (await a.evaluate((el) => el.getBoundingClientRect().height)) > size + 4);
        if ((await Details.getAttribute('aria-expanded')) === 'true') await Details.click({ timeout: 4000 }).catch(() => {});
      });
      await step('Review under a burst', async () => {
        await atFoot(a);
        const { main } = partsOf(a);
        const before = await a.evaluate((el) => el.innerText.length);
        await test(2, 'Review', main, async () => (await page.locator('[role="dialog"]').count()) > 0 || Math.abs((await a.evaluate((el) => el.innerText.length).catch(() => before)) - before) > 8);
      });
      await step('Dismiss under a burst', async () => {
        await atFoot(b);
        await test(1, 'Dismiss', partsOf(b).Dismiss, null);
      });
    },
  },
  thread: {
    path: '/chat?space={space}',
    async play(page, note, device) {
      const step = stepper(note);
      const space = state.ids.spaces.launch;
      const words = device === 'laptop' ? 'Could someone read the status page copy before 16:00?' : `Could someone read the status page copy before 16:00? (${device})`;
      let root;
      await step('a message arrives', async () => {
        await pause(1500);
        const posted = await kai.post(`/api/messages/${space}`, { content: `<p>${words}</p>` });
        root = posted.id ?? posted.message?.id;
        if (!root) throw new Error('the message has no id');
        await page.locator(`[data-message-id="${root}"]`).first().waitFor({ timeout: 15_000 });
        await pause(1500);
      });
      const message = page.locator(`[data-message-id="${root}"]`).first();
      await step('open its thread', async () => {
        if (narrow(page)) {
          await press(page, await first([message.getByRole('button', { name: /^Open message actions/ })]));
          await pause(900);
          await press(page, await first([page.getByRole('button', { name: 'Reply in thread', exact: true }), page.getByText('Reply in thread', { exact: true })]));
        } else {
          await moveTo(page, message);
          await pause(600);
          await press(page, await first([message.locator('button[title="Reply"]')]));
        }
        await page.getByRole('button', { name: /^(Close thread|Back to the chat)$/ }).first().waitFor({ timeout: 8000 });
        await pause(1200);
      });
      const reply = device === 'laptop' ? 'Yes, I will read it now and leave notes in the doc.' : 'Yes, reading it now.';
      await step('answer in the thread', async () => {
        const panel = page.locator('div').filter({ has: page.getByRole('button', { name: /^(Close thread|Back to the chat)$/ }) }).filter({ has: page.locator('[contenteditable="true"]') }).last();
        const box = panel.locator('[contenteditable="true"]').last();
        await press(page, box);
        await page.keyboard.type(reply, { delay: 45 });
        await pause(500);
        await page.keyboard.press('Enter');
        await panel.getByText(reply).first().waitFor({ timeout: 15_000 });
        await pause(1500);
      });
      const back = 'Thanks. The numbers on it are from this morning.';
      await step('kai answers back', async () => {
        await kai.post(`/api/messages/${space}`, { content: `<p>${back}</p>`, parent_id: root });
        await page.getByText(back).first().waitFor({ timeout: 15_000 });
        await pause(2000);
      });
      await step('close the thread', async () => {
        await press(page, await first([page.getByRole('button', { name: /^(Close thread|Back to the chat)$/ })]));
        await pause(1500);
        note.count_shown = await message.getByText(/2 thread replies/).count() > 0;
        await pause(1500);
      });
    },
  },
  task: {
    path: '/tasks?project={project}',
    async play(page, note, device) {
      const step = stepper(note);
      const project = state.ids.projects.launch;
      const title = device === 'laptop' ? 'Read the status page copy before launch' : `Read the status page copy (${device})`;
      let task;
      await step('new task', async () => {
        await pause(1500);
        await press(page, await first([page.getByRole('button', { name: 'New task', exact: true }), page.getByRole('button', { name: 'Create task', exact: true })]));
        const field = await first([page.getByLabel('Task title', { exact: true })]);
        await press(page, field);
        await page.keyboard.type(title, { delay: 45 });
        await pause(700);
        await press(page, await first([page.getByRole('dialog').getByRole('button', { name: 'Create task', exact: true }), page.getByRole('button', { name: 'Create task', exact: true })]));
        task = await eventually(async () => { const a = await nadia.get(`/api/projects/${project}/tasks`); return (a.tasks ?? a).find((t) => t.title === title); }, { tries: 15, waitMs: 1000 });
        await pause(1800);
      });
      await step('open it', async () => {
        try {
          await press(page, await first([page.getByText(title, { exact: true })], { tries: 15 }));
          await first([page.locator('[role="group"][aria-label="Status"] button')], { tries: 20 });
          return 'shown';
        } catch {
          await page.goto(`/tasks?project=${project}&task=${task.id}`);
          await first([page.locator('[role="group"][aria-label="Status"] button')]);
          return 'opened by its address (the card was not found to press)';
        }
      });
      for (const [label, status] of [['In Progress', 'in_progress'], ['Done', 'done']]) {
        await step(`status ${label}`, async () => {
          await pause(1000);
          await press(page, await first([page.locator('[role="group"][aria-label="Status"] button')]));
          await pause(1000);
          // The choices open at the end of the page, so the last one on screen is the menu's.
          const starts = new RegExp(`^${label}\\b`);
          await press(page, await first([page.getByRole('button', { name: label, exact: true }), page.getByRole('button', { name: starts }), page.getByText(label, { exact: true })]));
          await eventually(async () => (await nadia.get(`/api/tasks/${task.id}`).then((a) => (a.task ?? a).status).catch(() => null)) === status
            || await nadia.get(`/api/projects/${project}/tasks`).then((a) => (a.tasks ?? a).some((t) => t.id === task.id && t.status === status)), { tries: 15, waitMs: 1000 });
          await pause(1800);
        });
      }
      await step('back to the board', async () => {
        await page.keyboard.press('Escape');
        await pause(2500);
        note.done_on_screen = await page.getByText(title).count() > 0;
      });
    },
  },
  doc: {
    path: '/d/{doc}',
    async play(page, note, device) {
      const step = stepper(note);
      const doc = cam.vars.doc;
      const words = device === 'laptop' ? 'Can we say which regions first?' : 'Which regions first?';
      let thread;
      await step('choose a sentence', async () => {
        const editor = page.locator('.ProseMirror').first();
        await editor.waitFor({ timeout: 15_000 });
        await pause(1500);
        const line = editor.locator('p').filter({ hasText: /\S+\s+\S+\s+\S+\s+\S+/ }).first();
        await moveTo(page, line);
        await line.click({ clickCount: 3 });
        await pause(1200);
      });
      await step('comment on it', async () => {
        await press(page, await first([page.getByRole('button', { name: 'Comment', exact: true })], { tries: 20 }));
        const field = await first([page.getByLabel('Add a comment', { exact: true })]);
        await press(page, field);
        await page.keyboard.type(words, { delay: 45 });
        await pause(600);
        await press(page, await first([page.locator('section[aria-label="New comment"]').getByRole('button', { name: 'Comment', exact: true })]));
        const li = await first([page.locator('li[data-comment-thread]').filter({ hasText: words })], { tries: 40 });
        thread = await li.getAttribute('data-comment-thread');
        await pause(1500);
      });
      const back = 'Europe first, then the rest an hour later.';
      await step('kai answers', async () => {
        const answered = await kai.post(`/api/documents/${doc}/comments/${thread}/replies`, { body_json: text(back) }).then(() => null, (e) => String(e.message ?? e).slice(0, 120));
        if (answered) return `Kai could not answer here (${answered}); the film goes on`;
        const shown = await page.getByText(back).first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
        await pause(1500);
        return shown ? 'shown' : 'answered, but the answer did not show without a reload';
      });
      await step('resolve', async () => {
        await press(page, await first([page.locator(`li[data-comment-thread="${thread}"]`).getByRole('button', { name: 'Resolve', exact: true })]));
        await pause(2500);
      });
    },
  },
};

const which = journeys[job.journey];
if (!which) { console.error(`films.mjs has no journey ${job.journey}`); process.exit(2); }
const browser = await chromium.launch({ args: BROWSER });
const results = [];
for (const device of job.devices) {
  const r = { journey: job.journey, device, errors: [], writes: [], note: { steps: {} } };
  const size = DEVICES[device].viewport;
  const dir = path.join(OUT, '.video');
  let visit;
  try {
    visit = await cam.open(browser, { route: { path: which.path, who: 'everyone' }, as: 'owner', device: { ...DEVICES[device], deviceScaleFactor: 1 }, mode: job.modes[0], r, more: { recordVideo: { dir, size }, reducedMotion: 'no-preference' }, init: pointer });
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
