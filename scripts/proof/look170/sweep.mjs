// Walks one commit and lists what is wrong, in two passes:
//   controls  every page, as the owner, on a laptop and a phone: which controls are there (both commits)
//   sweep     the "layouts" group at five widths, light and dark, as owner, member and guest
// A finding is: sideways scroll, a large area that runs off the side, a broken word, a title cut to a letter or two, text under 11px, a touch target under 44px or covered by something, a serious
// or critical accessibility finding (axe), a console error, a page that could not be opened.
// Usage: node look170/sweep.mjs --pass controls --side before|after | --pass sweep | --pass report
//        --base <url> --private <dir> --out <dir>
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { pick } from './pages.mjs';
import { BROWSER, camera, controls } from './camera.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('out'));
const PASS = arg('pass');
const job = JSON.parse(process.env.JOB);
const write = (f, v) => fs.writeFileSync(path.join(OUT, f), typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const load = (f) => { try { return JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')); } catch { return null; } };
const touch = (width, height) => ({ viewport: { width, height }, isMobile: true, hasTouch: true });
const SIZES = { 360: touch(360, 780), 390: touch(390, 844), 768: touch(768, 1024), 1280: { viewport: { width: 1280, height: 800 } }, 1440: { viewport: { width: 1440, height: 900 } } };

const REFUSED = 'refused to a member or guest (not counted)';

async function walk(visits, look) {
  const clock = new Date(load('fixed-times.json').clock);
  const cam = camera({ base: arg('base'), privateDir: path.resolve(arg('private')), clock });
  const browser = await chromium.launch({ args: BROWSER });
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < visits.length) {
      const v = visits[next]; next += 1;
      const r = { ...v, page: v.route.name, errors: [], writes: [] };
      let context;
      try {
        const visit = await cam.open(browser, { route: v.route, as: v.as, device: SIZES[v.width], mode: v.mode, r });
        context = visit.context;
        if (!r.missing && !v.route.redirects) await cam.steps(visit.page, visit.quiet, v.route.do, v.as);
        await look(r, visit, cam);
      } catch (e) { r.failed = String(e.message ?? e).split('\n')[0].slice(0, 300); await look(r, null, cam); } finally { await context?.close(); }
      if (next % 50 === 0) console.log(`${next} of ${visits.length}`);
    }
  }));
  await browser.close();
}

// Runs in the page. Says what a person would call each thing, not where it sits in the code.
function audit(byTouch) {
  const out = [];
  const name = (el) => (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || el.getAttribute('placeholder') || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 60);
  const shown = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const sideways = document.documentElement.scrollWidth - innerWidth;
  if (sideways > 0) out.push(['sideways scroll', `the page is ${sideways}px too wide`]);
  // The page itself can be as wide as the screen while its large area is not: then that area moves sideways, or cuts off.
  for (const el of document.body.querySelectorAll('*')) {
    const extra = el.scrollWidth - el.clientWidth;
    if (extra < 2 || el.clientWidth < innerWidth * 0.5 || el.clientHeight < innerHeight * 0.5) continue;
    if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(el).overflowX) || !shown(el)) continue;
    const edge = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth + 1;
    const first = [...el.querySelectorAll('*')].find((c) => shown(c) && c.getBoundingClientRect().right > edge);
    out.push(['an area runs off the side', `${extra}px too wide, from "${first ? name(first) : name(el)}"`]);
  }
  // A word that stands on its end, or breaks inside: a label squeezed until a letter or two has its own line.
  const squeezed = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = squeezed.nextNode(); n; n = squeezed.nextNode()) {
    const el = n.parentElement;
    if (!el || /^(SCRIPT|STYLE|NOSCRIPT|TITLE|CODE|PRE)$/.test(el.tagName) || !/[A-Za-z]{4,}/.test(n.data) || !shown(el)) continue;
    const range = document.createRange();
    for (const word of n.data.matchAll(/[A-Za-z]{4,24}/g)) {
      range.setStart(n, word.index); range.setEnd(n, word.index + word[0].length);
      const lines = new Set([...range.getClientRects()].filter((b) => b.width > 0).map((b) => Math.round(b.top)));
      if (lines.size > 1) { out.push(['a word is broken', `"${word[0]}" stands on ${lines.size} lines in "${name(el).slice(0, 40)}"`]); break; }
    }
  }
  // A title cut short to a letter or two.
  for (const el of document.querySelectorAll('h1, h2, h3')) {
    if (!shown(el) || el.innerText.trim().length < 5 || el.scrollWidth <= el.clientWidth + 1 || el.clientWidth >= 48 || el.clientWidth < 2) continue;
    out.push(['a title is cut short', `"${name(el)}" has ${el.clientWidth}px`]);
  }
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = texts.nextNode(); n; n = texts.nextNode()) {
    const el = n.parentElement;
    if (!n.data.trim() || !el || /^(SCRIPT|STYLE|NOSCRIPT|TITLE)$/.test(el.tagName) || !shown(el)) continue;
    const box = el.getBoundingClientRect();
    const px = parseFloat(getComputedStyle(el).fontSize);
    if (px < 11 && box.width > 1 && box.height > 1) out.push(['text under 11px', `"${n.data.replace(/\s+/g, ' ').trim().slice(0, 40)}" is ${px}px`]);
  }
  if (!byTouch) return out;
  const clipped = (el, x, y) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(p).overflow)) continue;
      const b = p.getBoundingClientRect();
      if (x < b.left || x > b.right || y < b.top || y > b.bottom) return true;
    }
    return x < 0 || y < 0 || x >= innerWidth || y >= innerHeight;
  };
  // A panel or dialog over the page hides what is behind it on purpose: those controls are not the page's fault.
  const behind = (hit, el) => {
    for (let p = hit; p && !p.contains(el); p = p.parentElement) {
      if (!['fixed', 'absolute'].includes(getComputedStyle(p).position)) continue;
      const b = p.getBoundingClientRect();
      if (b.width * b.height > innerWidth * innerHeight * 0.3) return true;
    }
    return false;
  };
  const control = 'a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="checkbox"], [role="switch"], [role="menuitem"]';
  for (const el of document.querySelectorAll(control)) {
    if (el.disabled || el.type === 'hidden' || !shown(el)) continue;
    const label = el.closest('label');
    const target = el.getBoundingClientRect().width <= 2 && label ? label : el; // a tick box drawn by its label
    const b = target.getBoundingClientRect();
    if (b.width <= 2 || b.height <= 2) continue;
    // A link inside a sentence is as tall as the sentence.
    if (el.tagName === 'A' && getComputedStyle(el).display === 'inline' && el.parentElement.innerText.trim().length > el.innerText.trim().length + 8) continue;
    const x = b.left + b.width / 2; const y = b.top + b.height / 2;
    if (clipped(target, x, y)) continue;
    const owner = (px, py) => document.elementFromPoint(px, py);
    const mine = (hit) => Boolean(hit) && (target.contains(hit) || hit.contains(el) && hit.tagName === 'LABEL');
    const hit = owner(x, y);
    if (!mine(hit)) { if (hit && !hit.contains(target) && !behind(hit, target)) out.push(['covered control', `"${name(el)}" lies under "${name(hit)}"`]); continue; }
    // Measured by where a tap still reaches it, so an enlarged tap area counts.
    const reach = (dx, dy) => { let d = 0; while (d < 24 && mine(owner(x + dx * (d + 1), y + dy * (d + 1)))) d += 1; return d; };
    const edge = (at, d, limit) => (at + d > limit - 2 || at - d < 2 ? 24 : d);
    const w = edge(x, reach(-1, 0), innerWidth) + edge(x, reach(1, 0), innerWidth);
    const h = edge(y, reach(0, -1), innerHeight) + edge(y, reach(0, 1), innerHeight);
    if (w < 43 || h < 43) out.push([Math.min(w, h) < 23 ? 'touch target under 24px' : 'touch target under 44px', `"${name(el)}" is about ${Math.min(48, w)} by ${Math.min(48, h)}`]);
  }
  return out;
}

if (PASS === 'controls') {
  const seen = {};
  const visits = pick(['all']).flatMap((route) => [1440, 390].map((width) => ({ route, width, mode: 'light', as: 'owner' })));
  await walk(visits, async (r, visit) => { if (visit && !r.missing && !r.route.redirects) seen[`${r.page} at ${r.width}`] = await controls(visit.context, visit.page); });
  write(`controls-${arg('side')}.json`, seen);
  console.log(`${Object.keys(seen).length} control lists`);
} else if (PASS === 'sweep') {
  const axe = fs.readFileSync(new URL('../node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');
  fs.mkdirSync(path.join(OUT, 'pictures'), { recursive: true });
  const visits = pick(['layouts']).flatMap((route) => ['owner', 'member', 'guest'].filter((as) => as === 'owner' || route.who !== 'signed out')
    .flatMap((as) => Object.keys(SIZES).map(Number).flatMap((width) => ['light', 'dark'].map((mode) => ({ route, as, width, mode })))));
  const found = new Map();
  const add = (r, check, detail) => {
    const k = `${check}|${r.page}|${detail}`;
    if (!found.has(k)) found.set(k, { check, page: r.page, detail, where: [] });
    found.get(k).where.push(`${r.width} ${r.mode} ${r.as}`);
  };
  await walk(visits, async (r, visit, cam) => {
    if (r.failed) { add(r, 'could not be opened', r.failed); return; }
    if (r.missing) return;
    const { page, quiet } = visit;
    if (r.as === 'owner' && r.mode === 'light' && [390, 1440].includes(r.width)) await page.screenshot({ path: path.join(OUT, 'pictures', `${r.page}-${r.width}.jpg`), type: 'jpeg', quality: 80, animations: 'disabled' });
    await cam.grow(page, quiet, 3000);
    for (const [check, detail] of await page.evaluate(audit, r.width < 1000)) add(r, check, detail);
    await page.evaluate(axe);
    const bad = await page.evaluate(() => window.axe.run(document, { resultTypes: ['violations'] }).then((a) => a.violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => ({ id: v.id, help: v.help, impact: v.impact, nodes: v.nodes.slice(0, 6).map((n) => n.html.replace(/\s+/g, ' ').slice(0, 140)), more: v.nodes.length }))));
    for (const v of bad) { add(r, `accessibility (${v.impact})`, `${v.help} [${v.id}]`); const f = found.get(`accessibility (${v.impact})|${r.page}|${v.help} [${v.id}]`); f.examples = [...new Set([...(f.examples ?? []), ...v.nodes])].slice(0, 8); }
    for (const e of new Set(r.errors)) {
      if (/Failed to load resource/.test(e)) continue; // the same thing as its "answer" line
      // A member or guest is refused what is not theirs. That is listed, not counted.
      add(r, r.as !== 'owner' && /^answer 40[34]:/.test(e) ? REFUSED : 'console error', e.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '…'));
    }
  });
  write('sweep.json', { commit: job.after, visits: visits.length, findings: [...found.values()] });
  console.log(`${visits.length} visits, ${[...found.values()].filter((f) => f.check !== REFUSED).length} findings`);
} else {
  const sweep = load('sweep.json');
  const b = load('controls-before.json') ?? {}; const a = load('controls-after.json') ?? {};
  const count = (list) => { const m = new Map(); for (const c of list ?? []) { const k = `${c.role} | ${c.name}`; m.set(k, (m.get(k) ?? 0) + 1); } return m; };
  const gone = {};
  for (const k of Object.keys(b)) {
    const after = count(a[k]);
    const missing = [...count(b[k])].filter(([c, n]) => (after.get(c) ?? 0) < n).map(([c]) => c);
    if (missing.length) gone[k] = missing;
  }
  write('controls-gone.json', gone);
  const all = sweep?.findings ?? [];
  const list = all.filter((f) => f.check !== REFUSED);
  const by = new Map(); for (const f of all) by.set(f.check, [...(by.get(f.check) ?? []), f]);
  const sizes = (w) => {
    const part = (i) => [...new Set(w.map((x) => x.split(' ')[i]))];
    return `${part(0).sort((x, y) => x - y).join(', ')} (${part(2).join(', ')}${part(1).length === 1 ? `, ${part(1)[0]} only` : ''})`;
  };
  // One line per page and kind of finding, with the first few things by name. sweep.json has every one.
  const perPage = (l) => {
    const pages = new Map(); for (const f of l) pages.set(f.page, [...(pages.get(f.page) ?? []), f]);
    return [...pages].sort((x, y) => y[1].length - x[1].length).map(([page, f]) => `${page} (${f.length}): ${f.slice(0, 5).map((x) => x.detail).join('; ')}${f.length > 5 ? `; and ${f.length - 5} more` : ''}   at ${sizes(f.flatMap((x) => x.where))}`);
  };
  const lines = [
    `${job.name}: sweep of ${job.after.slice(0, 9)}${job.content === 'hard' ? ' with hard content' : ''}`,
    sweep ? `${sweep.visits} visits, ${list.length} findings` : 'THE SWEEP DID NOT FINISH',
    ...[...by].map(([c, l]) => `  ${String(l.length).padStart(4)}  ${c}`),
    `controls that ${job.before.slice(0, 9)} has and this commit has not: ${Object.values(gone).flat().length}. To be judged by a person: a new name counts as gone (controls-gone.json)`,
    ...[...by].flatMap(([c, l]) => ['', `## ${c}`, ...perPage(l)]),
  ];
  write('summary.txt', `${lines.join('\n')}\n`);
  write('verdict.txt', !sweep || list.length ? 'findings' : 'clean');
  console.log(lines.slice(0, 20).join('\n'));
}
