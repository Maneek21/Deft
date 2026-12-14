// Takes one side's stills: every page of the job in each mode, size and colour,
// one after the other and always in the same order.
//   out/<side>/<page>-<device>-<mode>[-<colour>].png        what fits the screen
//   out/<side>/<page>-<device>-<mode>[-<colour>]-full.png   the whole page, where it scrolls
//   out/<side>.json                                         errors, controls, where each page landed
// Usage: node look170/shoot.mjs --side before|after --base <url> --private <dir> --out <dir>   (env JOB)
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { storyTime } from './time.mjs';
import { pick, PEOPLE } from './pages.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('base');
const SIDE = arg('side');
const PRIVATE = path.resolve(arg('private'));
const OUT = path.resolve(arg('out'));
const job = JSON.parse(process.env.JOB);
const vars = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'vars.json'), 'utf8'));
const tokens = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'look-tokens.json'), 'utf8'));
const clock = new Date(JSON.parse(fs.readFileSync(path.join(OUT, 'fixed-times.json'), 'utf8')).clock) ?? storyTime();
const pages = pick(job.pages);
const phone = (width, height) => ({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const DEVICES = {
  laptop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
  phone: phone(390, 844), w360: phone(360, 780), w768: phone(768, 1024),
  w1280: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
};
const MAX_EXTRA = 5000;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const DIR = path.join(OUT, SIDE);
fs.mkdirSync(DIR, { recursive: true });

// Marking things read would change the next picture, so the camera only looks.
const READ_MARK = /\/(read|read-all|seen|thread-read|mark-all-seen)$/;
const CONTROL_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem', 'DisclosureTriangle', 'PopUpButton', 'ToggleButton']);

async function controls(context, page) {
  const cdp = await context.newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes.filter((n) => !n.ignored && CONTROL_ROLES.has(n.role?.value)).map((n) => ({
    role: n.role.value, name: String(n.name?.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
    enabled: !(n.properties ?? []).some((p) => p.name === 'disabled' && p.value?.value === true),
  }));
}

// Two pictures in a row must be the same before one is kept.
async function still(page, file) {
  let last = null;
  for (let i = 0; i < 12; i += 1) {
    const shot = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'device' });
    if (last && shot.equals(last)) { fs.writeFileSync(file, shot); return true; }
    last = shot;
    await pause(500);
  }
  fs.writeFileSync(file, last);
  return false;
}

// The part of the page that scrolls: the largest scrolling box that covers a good part of the screen.
// `extra` is how much does not fit, `below` how far it is from its end.
const scroller = (page) => page.evaluate(() => {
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
//   { "fill": "name@company.com", "with": "..." }
//   { "press": "ArrowDown" }
//   { "see": "words that must show" }
// A name ends with * to match the start only. A name may be a list: the two sides, or the two sizes, can call one
// thing by different names. { "css": "...", "nth": 1 } stands in for a name. "optional": true is for a step only one
// side needs. It looks in the open dialog or menu first, then in the page, then everywhere.
const OVER = '[role="dialog"], [role="alertdialog"], [role="menu"]';
const starts = (n) => (n.endsWith('*') ? new RegExp(`^\\s*${n.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) : n);
const exact = (n) => ({ exact: !n.endsWith('*') });
async function find(page, wanted, kinds, { nth = 0, tries = 40 } = {}) {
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
    else if (step.fill) await (await find(page, step.fill, BY_LABEL, look)).fill(step.with);
    else if (step.hover) await (await find(page, step.hover, any, look)).hover({ timeout: 8000 });
    else if (step.focus) {
      await page.keyboard.press('Shift'); // the browser shows the ring only after a key
      await (await find(page, step.focus, any, look)).focus();
    } else await (await find(page, step.click, any, look)).click({ timeout: 8000 });
  } catch (e) { if (!step.optional) throw e; }
}

// {task} and the like in a page row: ids of the made-up company, with a person's own ones first.
const fillIn = (text, as, how = String) => String(text).replace(/\{(\w+)\}/g, (_, k) => {
  const v = vars[as]?.[k] ?? vars[k];
  if (!v) throw new Error(`the made-up company has no ${k}`);
  return how(v);
});

const browser = await chromium.launch({ args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-spell-checking'] });
const results = [];
for (const device of job.devices) {
  for (const accent of job.accents) {
    for (const mode of job.modes) {
      for (const [route, as] of pages.flatMap((p) => job.as.map((who) => [p, who]))) {
        // Some states exist in one mode or on one size only; a signed-out page is the same for everyone.
        if ((route.devices && !route.devices.includes(device)) || (route.modes && !route.modes.includes(mode))) continue;
        if (route.who === 'signed out' && as !== job.as[0]) continue;
        const id = `${route.name}-${device}-${mode}${accent === 'violet' ? '' : `-${accent}`}${as === 'owner' ? '' : `-${as}`}`;
        const r = { id, page: route.name, as, device, mode, accent, errors: [], writes: [] };
        const context = await browser.newContext({
          ...DEVICES[device], baseURL: BASE, ignoreHTTPSErrors: true, colorScheme: mode, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London', serviceWorkers: 'block',
        });
        try {
          const token = route.who === 'signed out' ? null : tokens[PEOPLE[as]];
          await context.addInitScript(({ t, m, a, unchosen, storage }) => {
            try {
              if (t) { localStorage.setItem('deft-access-token', t.access); localStorage.setItem('deft-refresh-token', t.refresh); }
              if (!unchosen) { localStorage.setItem('deft-theme', m); localStorage.setItem('deft-accent', a); }
              for (const [k, v] of Object.entries(storage)) localStorage.setItem(k, v);
              localStorage.setItem('deft-ios-install-hint-dismissed', '1');
            } catch { /* storage off */ }
          }, { t: token, m: mode, a: accent, unchosen: Boolean(route.unchosen), storage: route.storage ?? {} });
          const page = await context.newPage();
          await page.clock.setFixedTime(clock);
          const open = new Set();
          page.on('request', (q) => { if (!q.url().includes('/socket.io')) open.add(q); });
          page.on('requestfinished', (q) => open.delete(q));
          page.on('requestfailed', (q) => open.delete(q));
          page.on('pageerror', (e) => r.errors.push(`page error: ${String(e.message).slice(0, 300)}`));
          // The browser's own question box is not part of a picture: its words are kept, and it is cancelled.
          page.on('dialog', (d) => { r.browser_box = d.message().slice(0, 300); d.dismiss().catch(() => {}); });
          page.on('console', (m) => { if (m.type() === 'error') r.errors.push(`console: ${m.text().slice(0, 300)}`); });
          page.on('response', (s) => { if (s.status() >= 400) r.errors.push(`answer ${s.status()}: ${s.request().method()} ${new URL(s.url()).pathname}`); });
          await context.route((u) => u.pathname.startsWith('/api/'), (h) => {
            const q = h.request(); const p = new URL(q.url()).pathname;
            // A page row can make one answer fail, or come late, to show what the page does then.
            if (route.fail?.some((f) => p.startsWith(fillIn(f, as)))) return h.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Something went wrong","code":"INTERNAL_ERROR"}' });
            const late = Object.entries(route.late ?? {}).find(([f]) => p.startsWith(f));
            if (late) return pause(late[1]).then(() => h.continue()).catch(() => {});
            if (['GET', 'HEAD', 'OPTIONS'].includes(q.method())) return h.continue();
            if (READ_MARK.test(p)) return h.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
            r.writes.push(`${q.method()} ${p}`);
            return h.continue();
          });
          const quiet = async (max = 15_000) => {
            const t0 = Date.now(); let calm = Date.now();
            while (Date.now() - t0 < max) { if (open.size) calm = Date.now(); else if (Date.now() - calm > 700) return true; await pause(60); }
            return false;
          };
          const target = fillIn(route.path, as, encodeURIComponent);
          const answer = await page.goto(target, { waitUntil: 'load', timeout: 45_000 });
          r.quiet = await quiet();
          r.landed = new URL(page.url()).pathname;
          if (answer?.status() === 404 && !route.not_found) { r.missing = true; results.push(r); console.log(`none ${id}`); continue; }
          if (route.redirects) { r.redirect_ok = r.landed.startsWith(route.redirects); results.push(r); console.log(`${r.redirect_ok ? 'ok  ' : 'LAND'} ${id} -> ${r.landed}`); continue; }
          await page.evaluate(() => document.fonts.ready);
          // Grey placeholders and spinners first give way to the content.
          r.loaded = await page.waitForFunction(() => ![...document.querySelectorAll('.animate-pulse, .animate-spin, [aria-busy="true"]')].some((e) => { const b = e.getBoundingClientRect(); return b.width > 3 && b.height > 3; }), null, { timeout: 8000, polling: 200 }).then(() => true, () => false);
          await quiet(6000);
          for (const step of route.do ?? []) { await doStep(page, step, (t) => fillIn(t, as)); await pause(300); await quiet(6000); }
          // A chat opens at its newest message. Never scroll it there: say how far off it is.
          if (route.opens_at_end) r.below = (await scroller(page)).below;
          r.same_twice = await still(page, path.join(DIR, `${id}.png`));
          r.files = [`${id}.png`];
          r.controls = await controls(context, page);
          const size = page.viewportSize();
          r.sideways = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          if (route.full !== false) {
            // A number in the page list limits how much more is shown (a chat's history is long).
            const most = typeof route.full === 'number' ? route.full : MAX_EXTRA;
            let height = size.height;
            for (let i = 0; i < 3; i += 1) {
              const { extra } = await scroller(page);
              if (extra < 24 || height - size.height >= most) break;
              height = Math.min(size.height + most, height + extra);
              await page.setViewportSize({ width: size.width, height });
              await pause(300); await quiet(6000);
            }
            if (height > size.height) { r.same_twice = (await still(page, path.join(DIR, `${id}-full.png`))) && r.same_twice; r.files.push(`${id}-full.png`); }
          }
          console.log(`${r.same_twice ? 'ok  ' : 'MOVE'} ${id}${r.errors.length ? ` (${r.errors.length} errors)` : ''}${r.loaded ? '' : ' (still loading?)'}`);
        } catch (e) {
          r.failed = String(e.message ?? e).split('\n')[0].slice(0, 300);
          console.log(`FAIL ${id}: ${r.failed}`);
        } finally { await context.close(); }
        if (!results.includes(r)) results.push(r);
      }
    }
  }
}
await browser.close();
fs.writeFileSync(path.join(OUT, `${SIDE}.json`), JSON.stringify(results, null, 2));
const failed = results.filter((r) => r.failed).length;
console.log(`${SIDE}: ${results.length} pages, ${failed} failed`);
