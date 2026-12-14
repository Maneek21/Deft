// Compares the two sides and writes what the reviewer opens:
//   diff.json       changed pixels per picture (any channel, no tolerance)
//   diff/           a picture of what moved, for each changed one
//   controls.json   every control on each page, both sides, and what differs
//   console.json    page errors, console errors and failed answers, both sides
//   index.html      all pairs side by side
//   summary.txt     the short version
// Usage: node look170/compare.mjs --out <dir>   (env JOB)
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';

const OUT = path.resolve(process.argv[process.argv.indexOf('--out') + 1]);
const job = JSON.parse(process.env.JOB);
const load = (side) => { try { return JSON.parse(fs.readFileSync(path.join(OUT, `${side}.json`), 'utf8')); } catch { return []; } };
const sides = { before: load('before'), after: load('after') };
const byId = (side) => new Map(sides[side].map((r) => [r.id, r]));
const B = byId('before'); const A = byId('after');
const ids = [...new Set([...B.keys(), ...A.keys()])];
const write = (f, v) => fs.writeFileSync(path.join(OUT, f), typeof v === 'string' ? v : JSON.stringify(v, null, 2));
fs.mkdirSync(path.join(OUT, 'diff'), { recursive: true });

function compare(file) {
  const read = (side) => { const p = path.join(OUT, side, file); return fs.existsSync(p) ? PNG.sync.read(fs.readFileSync(p)) : null; };
  const b = read('before'); const a = read('after');
  if (!b || !a) return { file, only: b ? 'before' : 'after' };
  const w = Math.max(a.width, b.width); const h = Math.max(a.height, b.height);
  const out = new PNG({ width: w, height: h });
  let changed = 0; let box = null;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * a.width + x) * 4; const j = (y * b.width + x) * 4; const o = (y * w + x) * 4;
      const inside = x < a.width && y < a.height && x < b.width && y < b.height;
      const same = inside && a.data[i] === b.data[j] && a.data[i + 1] === b.data[j + 1] && a.data[i + 2] === b.data[j + 2];
      const grey = inside ? 200 + Math.round((a.data[i] + a.data[i + 1] + a.data[i + 2]) / 3 * 0.2) : 255;
      out.data[o] = same ? grey : 220; out.data[o + 1] = same ? grey : 20; out.data[o + 2] = same ? grey : 90; out.data[o + 3] = 255;
      if (!same) { changed += 1; box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y]; }
    }
  }
  if (changed) fs.writeFileSync(path.join(OUT, 'diff', file), PNG.sync.write(out));
  return { file, changed_pixels: changed, share: Number((changed / (w * h)).toFixed(6)), ...(box ? { box } : {}), ...(a.width !== b.width || a.height !== b.height ? { size_before: [b.width, b.height], size_after: [a.width, a.height] } : {}) };
}

const files = [...new Set(['before', 'after'].flatMap((s) => (fs.existsSync(path.join(OUT, s)) ? fs.readdirSync(path.join(OUT, s)) : [])))].sort();
const diff = files.map(compare);
write('diff.json', { job, pictures: diff });

// A control is its role and its name. Two of the same count twice.
const count = (list) => { const m = new Map(); for (const c of list) { const k = `${c.role} | ${c.name}`; const v = m.get(k) ?? { total: 0, enabled: 0 }; v.total += 1; if (c.enabled) v.enabled += 1; m.set(k, v); } return m; };
const controls = {}; let missing = 0; let added = 0; let switched = 0;
for (const id of ids) {
  const b = B.get(id)?.controls; const a = A.get(id)?.controls;
  if (!b && !a) continue;
  const cb = count(b ?? []); const ca = count(a ?? []);
  const gone = []; const extra = []; const enabled = [];
  for (const k of new Set([...cb.keys(), ...ca.keys()])) {
    const x = cb.get(k) ?? { total: 0, enabled: 0 }; const y = ca.get(k) ?? { total: 0, enabled: 0 };
    if (y.total < x.total) gone.push(`${k}${x.total - y.total > 1 ? ` (${x.total - y.total} times)` : ''}`);
    if (y.total > x.total) extra.push(`${k}${y.total - x.total > 1 ? ` (${y.total - x.total} times)` : ''}`);
    if (x.total === y.total && x.enabled !== y.enabled) enabled.push({ control: k, enabled_before: x.enabled, enabled_after: y.enabled });
  }
  if (a && b) { missing += gone.length; added += extra.length; switched += enabled.length; }
  controls[id] = { compared: Boolean(a && b), missing_after: gone, new_after: extra, enabled_changed: enabled, before: b ?? null, after: a ?? null };
}
write('controls.json', controls);

const notes = (r) => (r ? [...(r.failed ? [`not taken: ${r.failed}`] : []), ...(r.missing ? ['this page does not exist here'] : []), ...(r.redirect_ok === false ? [`landed on ${r.landed}`] : []), ...(r.loaded === false ? ['a loading placeholder was still on screen'] : []), ...(r.same_twice === false ? ['the page kept moving'] : []), ...(r.browser_box ? [`the browser's own box asked: ${r.browser_box}`] : []), ...(r.below > 4 ? [`opened ${r.below}px above the newest message`] : []), ...(r.sideways > 0 ? [`scrolls sideways by ${r.sideways}px`] : []), ...r.errors] : ['not reached']);
const errors = Object.fromEntries(ids.map((id) => [id, { before: notes(B.get(id)), after: notes(A.get(id)) }]).filter(([, v]) => v.before.length || v.after.length));
write('console.json', errors);

const changed = diff.filter((d) => d.changed_pixels > 0);
const both = diff.filter((d) => d.changed_pixels !== undefined);
const twin = job.before === job.after;
const lines = [
  `${job.name}: before ${job.before.slice(0, 9)}, after ${job.after.slice(0, 9)}`,
  `pictures compared: ${both.length}; changed: ${changed.length}; on one side only: ${diff.length - both.length}`,
  ...(twin ? [changed.length || !both.length || both.length !== diff.length ? 'SAME COMMIT, NOT STABLE: see below' : 'SAME COMMIT: 0 changed pixels, the pictures are stable'] : []),
  `controls gone after: ${missing}; new: ${added}; switched on or off: ${switched}`,
  `pages with errors: before ${sides.before.filter((r) => r.errors.length || r.failed).length}, after ${sides.after.filter((r) => r.errors.length || r.failed).length}`,
  ...['before', 'after'].flatMap((side) => sides[side].filter((r) => r.below > 4 || r.failed).map((r) => `  ${side}: ${r.id} ${r.failed ? `not taken: ${r.failed}` : `opened ${r.below}px above the newest message (the app did this, not the camera)`}`)),
  ...diff.filter((d) => d.only).map((d) => `  only ${d.only}: ${d.file}`),
  ...changed.sort((x, y) => y.changed_pixels - x.changed_pixels).slice(0, 60).map((d) => `  ${String(d.changed_pixels).padStart(9)} px  ${(d.share * 100).toFixed(2)}%  ${d.file}`),
];
write('summary.txt', `${lines.join('\n')}\n`);
console.log(lines.join('\n'));

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const cell = (side, d) => (d.only && d.only !== side ? '<td class="none">not there</td>' : `<td><a href="${side}/${esc(d.file)}"><img loading="lazy" src="${side}/${esc(d.file)}" alt="${esc(d.file)} ${side}"></a></td>`);
write('index.html', `<!doctype html><meta charset="utf-8"><title>${esc(job.name)}</title><style>body{font:14px system-ui;margin:24px;background:#f4f2ee;color:#222}table{border-collapse:collapse;width:100%}td,th{padding:8px;vertical-align:top;text-align:left}td{width:50%}img{max-width:100%;border:1px solid #bbb;background:#fff}h2{font-size:15px;margin:28px 0 4px}.none{color:#777}pre{white-space:pre-wrap}</style><h1>${esc(job.name)}</h1><pre>${esc(lines.join('\n'))}</pre>${diff.map((d) => `<h2>${esc(d.file)}${d.changed_pixels === undefined ? '' : `: ${d.changed_pixels} pixels changed`}${d.changed_pixels ? ` (<a href="diff/${esc(d.file)}">what moved</a>)` : ''}</h2><table><tr><th>Before</th><th>After</th></tr><tr>${cell('before', d)}${cell('after', d)}</tr></table>`).join('')}`);
