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

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('base');
const SIDE = arg('side');
const PRIVATE = path.resolve(arg('private'));
const OUT = path.resolve(arg('out'));
const job = JSON.parse(process.env.JOB);
const all = JSON.parse(fs.readFileSync(new URL('../routes170.json', import.meta.url), 'utf8'));
const vars = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'vars.json'), 'utf8'));
const tokens = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'look-tokens.json'), 'utf8'));
const clock = new Date(JSON.parse(fs.readFileSync(path.join(OUT, 'fixed-times.json'), 'utf8')).clock) ?? storyTime();
const pages = job.pages[0] === 'all' ? all.filter((r) => !r.needs) : job.pages.map((n) => all.find((r) => r.name === n));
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

// Opens a state that has no address of its own (a dialog, a side panel). A step is
//   { "click": "New" } or { "fill": "name@company.com", "with": "..." }   or { "see": "words that must show" }.
// A name may be a list: the two sides, or the two sizes, can call one thing by different names.
// It looks in the open dialog first, then in the page, then everywhere.
const DIALOG = '[role="dialog"], [role="alertdialog"]';
async function find(page, names, kinds) {
  for (let i = 0; i < 40; i += 1) {
    for (const name of [names].flat()) {
      for (const box of [page.locator(DIALOG).last(), page.locator('main').first(), page.locator('body')]) {
        for (const kind of kinds) {
          const found = kind(box, name).filter({ visible: true });
          if (await found.count()) return found.first();
        }
      }
    }
    await pause(200);
  }
  throw new Error(`could not find "${[names].flat().join('" or "')}" on the page`);
}
const BY_TEXT = [(b, n) => b.getByText(n, { exact: true }), (b, n) => b.getByText(n)];
const BY_ROLE = ['button', 'link', 'menuitem', 'tab'].map((role) => (b, n) => b.getByRole(role, { name: n, exact: true }));
async function doStep(page, step) {
  if (step.see) await find(page, step.see, BY_TEXT);
  else if (step.fill) await (await find(page, step.fill, [(b, n) => b.getByLabel(n, { exact: true }), (b, n) => b.getByPlaceholder(n, { exact: true })])).fill(step.with);
  else await (await find(page, step.click, [...BY_ROLE, ...BY_TEXT])).click({ timeout: 8000 });
}

const browser = await chromium.launch({ args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-spell-checking'] });
const results = [];
for (const device of job.devices) {
  for (const accent of job.accents) {
    for (const mode of job.modes) {
      for (const route of pages) {
        const id = `${route.name}-${device}-${mode}${accent === 'violet' ? '' : `-${accent}`}`;
        const r = { id, page: route.name, device, mode, accent, errors: [], writes: [] };
        const context = await browser.newContext({
          ...DEVICES[device], baseURL: BASE, ignoreHTTPSErrors: true, colorScheme: mode, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London', serviceWorkers: 'block',
        });
        try {
          const token = route.who === 'signed out' ? null : tokens.nadia;
          await context.addInitScript(({ t, m, a }) => {
            try {
              if (t) { localStorage.setItem('deft-access-token', t.access); localStorage.setItem('deft-refresh-token', t.refresh); }
              localStorage.setItem('deft-theme', m); localStorage.setItem('deft-accent', a); localStorage.setItem('deft-ios-install-hint-dismissed', '1');
            } catch { /* storage off */ }
          }, { t: token, m: mode, a: accent });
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
            if (route.fail?.some((f) => p.startsWith(f))) return h.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Something went wrong","code":"INTERNAL_ERROR"}' });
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
          const target = route.path.replace(/\{(\w+)\}/g, (_, k) => { if (!vars[k]) throw new Error(`the made-up company has no ${k}`); return encodeURIComponent(vars[k]); });
          const answer = await page.goto(target, { waitUntil: 'load', timeout: 45_000 });
          r.quiet = await quiet();
          r.landed = new URL(page.url()).pathname;
          if (answer?.status() === 404 && !route.not_found) { r.missing = true; results.push(r); console.log(`none ${id}`); continue; }
          if (route.redirects) { r.redirect_ok = r.landed.startsWith(route.redirects); results.push(r); console.log(`${r.redirect_ok ? 'ok  ' : 'LAND'} ${id} -> ${r.landed}`); continue; }
          await page.evaluate(() => document.fonts.ready);
          // Grey placeholders and spinners first give way to the content.
          r.loaded = await page.waitForFunction(() => ![...document.querySelectorAll('.animate-pulse, .animate-spin, [aria-busy="true"]')].some((e) => { const b = e.getBoundingClientRect(); return b.width > 3 && b.height > 3; }), null, { timeout: 8000, polling: 200 }).then(() => true, () => false);
          await quiet(6000);
          for (const step of route.do ?? []) { await doStep(page, step); await pause(300); await quiet(6000); }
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
