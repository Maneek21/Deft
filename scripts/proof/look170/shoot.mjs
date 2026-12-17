// Takes one side's stills: every page of the job in each mode, size and colour,
// one after the other and always in the same order.
//   out/<side>/<page>-<device>-<mode>[-<colour>].png        what fits the screen
//   out/<side>/<page>-<device>-<mode>[-<colour>]-full.png   the whole page, where it scrolls
//   out/<side>.json                                         errors, controls, where each page landed
// Usage: node look170/shoot.mjs --side before|after --base <url> --private <dir> --out <dir>   (env JOB)
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { pick } from './pages.mjs';
import { BROWSER, camera, controls, pause, scroller } from './camera.mjs';
import { callArgs, LISTEN, startCall, stopTimers } from './call.mjs';
import { pulse } from './pulse.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const SIDE = arg('side');
// The sweep shoots its one side ("base") on the database it started the app on (sweep170.yml: look_after).
const DATABASE = arg('database', SIDE === 'base' ? 'look_after' : `look_${SIDE}`);
const OUT = path.resolve(arg('out'));
const job = JSON.parse(process.env.JOB);
const clock = new Date(JSON.parse(fs.readFileSync(path.join(OUT, 'fixed-times.json'), 'utf8')).clock);
const cam = camera({ base: arg('base'), privateDir: path.resolve(arg('private')), clock });
const pages = pick(job.pages);
const MAX_EXTRA = 5000;
const DIR = path.join(OUT, SIDE);
fs.mkdirSync(DIR, { recursive: true });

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

// The Team cards: this build makes its own team pulse first (pulse.mjs).
if (pages.some((p) => p.pulse) || process.env.PULSE === 'always') {
  const made = pulse(SIDE, job);
  fs.writeFileSync(path.join(OUT, `pulse-${SIDE}.json`), JSON.stringify(made, null, 2));
  console.log(`pulse ${SIDE}: ${made.ran ? `made; cards ${made.cards.join(', ')}` : `not made: ${made.note}`}`);
}
const browser = await chromium.launch({ args: pages.some((p) => p.call || p.microphone) ? [...BROWSER, ...callArgs(path.resolve(arg('private')))] : BROWSER });
const results = [];
for (const device of job.devices) {
  for (const accent of job.accents) {
    for (const mode of job.modes) {
      for (const [route, as] of pages.flatMap((p) => job.as.map((who) => [p, who]))) {
        // Some states exist in one mode or on one size only; a signed-out page is the same for everyone.
        if ((route.devices && !route.devices.includes(device)) || (route.modes && !route.modes.includes(mode))) continue;
        if (route.who === 'signed out' && as !== job.as[0]) continue;
        // A row that exists for some people only (a DM the guest is not in) names them.
        if (Array.isArray(route.who) && !route.who.includes(as)) continue;
        const id = `${route.name}-${device}-${mode}${accent === 'violet' ? '' : `-${accent}`}${as === 'owner' ? '' : `-${as}`}`;
        const r = { id, page: route.name, as, device, mode, accent, errors: [], writes: [] };
        results.push(r);
        let context; let endCall; const others = [];
        try {
          const visit = await cam.open(browser, { route, as, device, mode, accent, r, init: route.call ? LISTEN : null });
          context = visit.context;
          const { page, quiet } = visit;
          if (r.missing) { console.log(`none ${id}`); continue; }
          if (route.redirects) { r.redirect_ok = r.landed.startsWith(route.redirects); console.log(`${r.redirect_ok ? 'ok  ' : 'LAND'} ${id} -> ${r.landed}`); continue; }
          if (route.call) endCall = await startCall({ cam, browser, visit, call: route.call, mode, device, database: DATABASE });
          // Other people who have the same page open at this moment.
          for (const who of route.with ?? []) others.push((await cam.open(browser, { route: { path: route.path, who: 'everyone' }, as: who, device: 'laptop', mode, r: { errors: [], writes: [] } })).context);
          if (others.length) await pause(1500);
          if (route.microphone) await context.grantPermissions(['microphone']);
          await cam.steps(page, quiet, route.do, as);
          // Something that counts, or goes away by itself, stays as it is now.
          if (route.stop) await stopTimers(page);
          // As on paper: the print styles, on a sheet's width.
          if (route.print) { await page.setViewportSize({ width: 794, height: 1123 }); await page.emulateMedia({ media: 'print' }); await pause(600); }
          // A chat opens at its newest message. Never scroll it there: say how far off it is.
          if (route.opens_at_end) r.below = (await scroller(page)).below;
          r.same_twice = await still(page, path.join(DIR, `${id}.png`));
          r.files = [`${id}.png`];
          r.controls = await controls(context, page);
          r.sideways = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          // A number in the page list limits how much more is shown (a chat's history is long).
          if (route.full !== false && await cam.grow(page, quiet, typeof route.full === 'number' ? route.full : MAX_EXTRA)) {
            r.same_twice = (await still(page, path.join(DIR, `${id}-full.png`))) && r.same_twice;
            r.files.push(`${id}-full.png`);
          }
          console.log(`${r.same_twice ? 'ok  ' : 'MOVE'} ${id}${r.errors.length ? ` (${r.errors.length} errors)` : ''}${r.loaded ? '' : ' (still loading?)'}`);
        } catch (e) {
          r.failed = String(e.message ?? e).split('\n')[0].slice(0, 300);
          console.log(`FAIL ${id}: ${r.failed}`);
        } finally {
          await endCall?.().catch((e) => console.log(`the call did not end well: ${e.message}`));
          for (const c of others) await c.close();
          await context?.close();
        }
      }
    }
  }
}
await browser.close();
fs.writeFileSync(path.join(OUT, `${SIDE}.json`), JSON.stringify(results, null, 2));
console.log(`${SIDE}: ${results.length} pages, ${results.filter((r) => r.failed).length} failed`);
