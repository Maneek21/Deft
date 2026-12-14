// Short videos of a named journey, played at a person's speed on the running app:
//   approval  a question to the agent in chat, its approval card, the receipt, Undo
//   theme     the Appearance page: dark, another highlight, then Chat, then a reload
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
