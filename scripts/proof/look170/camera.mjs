// What the stills, the sweep and the videos share: who is signed in, the fixed
// clock, opening a page, doing its steps and waiting until it is quiet.
import fs from 'node:fs';
import path from 'node:path';
import { PEOPLE } from './pages.mjs';

const phone = (width, height) => ({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
export const DEVICES = {
  laptop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
  phone: phone(390, 844), short: phone(390, 480), small: phone(360, 780), w360: phone(360, 780), w768: phone(768, 1024),
  w820: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2 }, // a tablet, as the QA pass held it
  w820s: { viewport: { width: 820, height: 1024 }, deviceScaleFactor: 2 }, // the same tablet width, as the month simulation held it
  tablet: phone(820, 1180), // a tablet under a finger, so the touch styles apply
  w900: { viewport: { width: 900, height: 900 }, deviceScaleFactor: 2 },
  w1280: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
};
export const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export const BROWSER = ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-spell-checking'];

// Marking things read would change the next picture, so the camera only looks.
const READ_MARK = /\/(read|read-all|seen|shown|thread-read|mark-all-seen)$/;
const CONTROL_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem', 'DisclosureTriangle', 'PopUpButton', 'ToggleButton']);

export async function controls(context, page) {
  const cdp = await context.newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes.filter((n) => !n.ignored && CONTROL_ROLES.has(n.role?.value)).map((n) => ({
    role: n.role.value, name: String(n.name?.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
    enabled: !(n.properties ?? []).some((p) => p.name === 'disabled' && p.value?.value === true),
  }));
}

// The part of the page that scrolls: the largest scrolling box that covers a good part of the screen.
// `extra` is how much does not fit, `below` how far it is from its end.
export const scroller = (page) => page.evaluate(() => {
  const area = innerWidth * innerHeight;
  let best = { extra: Math.max(0, document.documentElement.scrollHeight - innerHeight), below: 0, size: 0 };
  for (const el of document.querySelectorAll('body *')) {
    if (el.scrollHeight - el.clientHeight < 24) continue;
    if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY) || el.closest('nav, aside')) continue;
    const b = el.getBoundingClientRect();
    const size = b.width * b.height;
    if (size > area * 0.3 && size > best.size) best = { extra: el.scrollHeight - el.clientHeight, below: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop), size };
  }
  return best;
});

// Opens a state that has no address of its own (a dialog, a menu, a side panel). One step is one of
//   { "click" | "hover" | "focus": "New" }     focus shows the ring a keyboard gives
//   { "scroll": "Agent employees" }          brings that text into view (a drawer or panel that scrolls)
//   { "fill": "name@company.com", "with": "..." }
//   { "press": "ArrowDown" }
//   { "type": "words, key by key, where the caret is" }
//   { "attach": "a file name" }          a small made-up file, chosen in the open dialog's file box, else the page's
//   { "see": "words that must show" }
//   { "post": "{general}", "text": "<p>...</p>", "as": "admin" }   someone else posts there while the page is open
// A name ends with * to match the start only. A name may be a list: the two sides, or the two sizes, can call one
// thing by different names. { "css": "...", "nth": 1 } stands in for a name. "optional": true is for a step only one
// side needs. It looks in the open dialog or menu first, then in the page, then everywhere.
const OVER = '[role="dialog"], [role="alertdialog"], [role="menu"]';
const starts = (n) => (n.endsWith('*') ? new RegExp(`^\\s*${n.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) : n);
const exact = (n) => ({ exact: !n.endsWith('*') });
export async function find(page, wanted, kinds, { nth = 0, tries = 40 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    for (const name of [wanted].flat()) {
      for (const box of [page.locator(OVER).last(), page.locator('main').first(), page.locator('body')]) {
        for (const kind of typeof name === 'string' ? kinds : [(b, n) => b.locator(n.css)]) {
          const found = kind(box, name).filter({ visible: true });
          const at = typeof name === 'string' ? nth : name.nth ?? 0;
          if (await found.count() > at) return found.nth(at);
        }
      }
    }
    await pause(200);
  }
  throw new Error(`could not find "${[wanted].flat().map((n) => n.css ?? n).join('" or "')}" on the page`);
}
const BY_TEXT = [(b, n) => b.getByText(starts(n), exact(n)), (b, n) => b.getByText(starts(n))];
const BY_ROLE = ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'option'].map((role) => (b, n) => b.getByRole(role, { name: starts(n), ...exact(n) }));
const BY_LABEL = [(b, n) => b.getByLabel(starts(n), exact(n)), (b, n) => b.getByPlaceholder(starts(n), exact(n))];
async function doStep(page, written, say) {
  const step = JSON.parse(say(JSON.stringify(written)));
  const look = { nth: step.nth, tries: step.optional ? 8 : 40 };
  const any = [...BY_ROLE, ...BY_TEXT];
  try {
    if (step.see) await find(page, step.see, BY_TEXT, look);
    else if (step.press) await page.keyboard.press(step.press);
    else if (step.type) await page.keyboard.type(step.type, { delay: 40 });
    else if (step.attach) {
      // The open dialog's own file box first: a page can have one of its own as well (Drive's upload).
      const inDialog = page.locator(`:is(${OVER}) input[type="file"]`);
      const box = (await inDialog.count()) ? inDialog.last() : page.locator('input[type="file"]').first();
      await box.setInputFiles({ name: step.attach, mimeType: 'text/csv', buffer: Buffer.from('Day,Colour\nAmber,#b45309\n'.repeat(40)) });
    }
    else if (step.fill) await (await find(page, step.fill, BY_LABEL, look)).fill(step.with);
    else if (step.hover) await (await find(page, step.hover, any, look)).hover({ timeout: 8000 });
    else if (step.scroll) await (await find(page, step.scroll, BY_TEXT, look)).scrollIntoViewIfNeeded({ timeout: 8000 });
    else if (step.focus) {
      await page.keyboard.press('Shift'); // the browser shows the ring only after a key
      await (await find(page, step.focus, any, look)).focus();
    } else {
      let target = await find(page, step.click, any, look);
      // Some tick boxes are an unseen input under the box its label draws: a person presses the label.
      if (await target.evaluate((e) => e.matches('input[type="checkbox"], input[type="radio"]') && Boolean(e.closest('label')))) target = target.locator('xpath=ancestor::label[1]');
      await target.click({ timeout: 8000 });
    }
  } catch (e) { if (!step.optional) throw e; }
}

const merge = (a, b) => (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(b) ? { ...a, ...Object.fromEntries(Object.entries(b).map(([k, v]) => [k, merge(a[k], v)])) } : b);

// `clock` null: time runs (videos). `device` is a name from DEVICES or a context's own settings.
export function camera({ base, privateDir, clock }) {
  const vars = JSON.parse(fs.readFileSync(path.join(privateDir, 'vars.json'), 'utf8'));
  const tokens = JSON.parse(fs.readFileSync(path.join(privateDir, 'look-tokens.json'), 'utf8'));
  // {task} and the like in a page row: ids of the made-up company, with a person's own ones first.
  const fillIn = (text, as, how = String) => String(text).replace(/\{(\w+)\}/g, (_, k) => {
    const v = vars[as]?.[k] ?? vars[k];
    if (!v) throw new Error(`the made-up company has no ${k}`);
    return how(v);
  });

  // Opens the page and waits for it. Fills r: errors, writes, quiet, loaded, landed.
  async function open(browser, { route, as = 'owner', device, mode, accent = 'violet', r, more = {}, init = null }) {
    const context = await browser.newContext({
      ...(DEVICES[device] ?? device), baseURL: base, ignoreHTTPSErrors: true, colorScheme: mode, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London', serviceWorkers: 'block', ...more,
    });
    try {
      const token = route.who === 'signed out' ? null : tokens[PEOPLE[as]];
      await context.addInitScript(({ t, m, a, unchosen, storage }) => {
        try {
          // Only once per tab: a choice made during a visit must survive a reload.
          if (sessionStorage.getItem('look170')) return;
          sessionStorage.setItem('look170', '1');
          if (t) { localStorage.setItem('deft-access-token', t.access); localStorage.setItem('deft-refresh-token', t.refresh); }
          if (!unchosen) { localStorage.setItem('deft-theme', m); localStorage.setItem('deft-accent', a); }
          for (const [k, v] of Object.entries(storage)) localStorage.setItem(k, v);
          localStorage.setItem('deft-ios-install-hint-dismissed', '1');
        } catch { /* storage off */ }
      }, { t: token, m: mode, a: accent, unchosen: Boolean(route.unchosen), storage: Object.fromEntries(Object.entries(route.storage ?? {}).map(([k, v]) => [fillIn(k, as), fillIn(v, as)])) });
      if (init) await context.addInitScript(init);
      const page = await context.newPage();
      if (clock) await page.clock.setFixedTime(clock);
      const waiting = new Set();
      page.on('request', (q) => { if (!q.url().includes('/socket.io')) waiting.add(q); });
      page.on('requestfinished', (q) => waiting.delete(q));
      page.on('requestfailed', (q) => waiting.delete(q));
      page.on('pageerror', (e) => r.errors.push(`page error: ${String(e.message).slice(0, 300)}`));
      // The browser's own question box is not part of a picture: its words are kept, and it is cancelled.
      page.on('dialog', (d) => { r.browser_box = d.message().slice(0, 300); d.dismiss().catch(() => {}); });
      page.on('console', (m) => { if (m.type() === 'error') r.errors.push(`console: ${m.text().slice(0, 300)}`); });
      page.on('response', (s) => { if (s.status() >= 400) r.errors.push(`answer ${s.status()}: ${s.request().method()} ${new URL(s.url()).pathname}`); });
      await context.route((u) => u.pathname.startsWith('/api/'), (h) => {
        const q = h.request(); const p = new URL(q.url()).pathname;
        // A page row can make one answer fail, or come late, to show what the page does then.
        if (route.fail?.some((f) => p.startsWith(fillIn(f, as)))) return h.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Something went wrong","code":"INTERNAL_ERROR"}' });
        // `answers` gives the page a made-up reply for a state the company is not in (a first day, an expired invite).
        const made = Object.entries(route.answers ?? {}).find(([k]) => fillIn(k, as) === `${q.method()} ${p}`)?.[1];
        if (made) return h.fulfill({ status: made.status ?? 200, contentType: 'application/json', body: JSON.stringify(made.body ?? {}) });
        // `change` keeps the real reply and changes a few of its values.
        const change = route.change?.[`${q.method()} ${p}`];
        if (change) return h.fetch().then(async (real) => h.fulfill({ response: real, json: merge(await real.json(), change) })).catch(() => {});
        const late = Object.entries(route.late ?? {}).find(([f]) => p.startsWith(f));
        if (late) return pause(late[1]).then(() => h.continue()).catch(() => {});
        if (['GET', 'HEAD', 'OPTIONS'].includes(q.method())) return h.continue();
        if (clock && READ_MARK.test(p)) return h.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        r.writes.push(`${q.method()} ${p}`);
        return h.continue();
      });
      const quiet = async (max = 15_000) => {
        const t0 = Date.now(); let calm = Date.now();
        while (Date.now() - t0 < max) { if (waiting.size) calm = Date.now(); else if (Date.now() - calm > 700) return true; await pause(60); }
        return false;
      };
      const answer = await page.goto(fillIn(route.path, as, (v) => (v.startsWith('?') ? v : encodeURIComponent(v))), { waitUntil: 'load', timeout: 45_000 });
      r.quiet = await quiet();
      r.landed = new URL(page.url()).pathname;
      r.missing = answer?.status() === 404 && !route.not_found;
      if (!r.missing && !route.redirects) {
        await page.evaluate(() => document.fonts.ready);
        // Grey placeholders and spinners first give way to the content.
        r.loaded = await page.waitForFunction(() => ![...document.querySelectorAll('.animate-pulse, .animate-spin, [aria-busy="true"]')].some((e) => { const b = e.getBoundingClientRect(); return b.width > 3 && b.height > 3; }), null, { timeout: 8000, polling: 200 }).then(() => true, () => false);
        await quiet(6000);
      }
      return { context, page, quiet };
    } catch (e) { await context.close(); throw e; }
  }
  // A message from someone else, through the API with their own sign-in: what arrives while the page is open.
  async function post(step, as) {
    const who = step.as ?? 'admin';
    const r = await fetch(new URL(`/api/messages/${fillIn(step.post, as)}`, base), { method: 'POST',
      headers: { authorization: `Bearer ${tokens[PEOPLE[who]].access}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: fillIn(step.text, as) }) });
    if (!r.ok) throw new Error(`a message from ${who} was refused (${r.status})`);
  }
  const steps = async (page, quiet, list, as) => {
    for (const step of list ?? []) { if (step.post) await post(step, as); else await doStep(page, step, (t) => fillIn(t, as)); await pause(300); await quiet(6000); }
  };
  // Makes the window taller until the page no longer scrolls, or `most` is reached.
  async function grow(page, quiet, most) {
    const size = page.viewportSize();
    let height = size.height;
    for (let i = 0; i < 3; i += 1) {
      const { extra } = await scroller(page);
      if (extra < 24 || height - size.height >= most) break;
      height = Math.min(size.height + most, height + extra);
      await page.setViewportSize({ width: size.width, height });
      await pause(300); await quiet(6000);
    }
    return height > size.height;
  }
  return { open, steps, grow, vars, fillIn };
}
