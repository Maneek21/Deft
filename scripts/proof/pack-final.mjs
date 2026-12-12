// One final pack from several base-shots sets: for each shot and theme the newest usable take wins.
// Videos, hero stills, contact sheets and doc text are copied byte for byte; manifest.csv is merged
// (with a source column), and README.txt and sha256sums.txt are written.
// Usage: node pack-final.mjs <outDir> <config.json> <setName>=<dir> ... (oldest set first)
// config.json: { sets: { <setName>: { run: <run id>, manifest?: <path inside its dir> } }, notes: { <row id>: [text] },
//                held: [text], phase: 'A' }
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [, , outArg, configArg, ...setArgs] = process.argv;
if (!outArg || !configArg || !setArgs.length) { console.error('usage: pack-final.mjs <outDir> <config.json> <set>=<dir> ...'); process.exit(2); }
const OUT = path.resolve(outArg);
const config = JSON.parse(fs.readFileSync(configArg, 'utf8'));
const sets = setArgs.map((a) => { const i = a.indexOf('='); return { name: a.slice(0, i), dir: path.resolve(a.slice(i + 1)) }; });

// ---- a small CSV reader/writer (the manifests quote fields that hold commas, quotes or newlines) ----
function parseCsv(text) {
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i += 1; } else q = false; } else f += c; continue; }
    if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; } else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; } else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const [head, ...body] = rows;
  return { head, rows: body.filter((r) => r.length > 1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? '']))) };
}
const q = (v) => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

// ---- read every set's rows ----
let head = null;
const bySet = new Map();
for (const s of sets) {
  const rel = config.sets?.[s.name]?.manifest ?? 'manifest.csv';
  const m = parseCsv(fs.readFileSync(path.join(s.dir, rel), 'utf8'));
  head ??= m.head;
  bySet.set(s.name, new Map(m.rows.map((r) => [r.id, r])));
}
const takeId = (file) => path.basename(file, '.mp4');
const has = (s, file) => Boolean(file) && fs.existsSync(path.join(s.dir, file));

// ---- newest usable take per row id and theme ----
const ids = [];
for (const s of sets) for (const id of bySet.get(s.name).keys()) if (!ids.includes(id)) ids.push(id);
const out = [];
const sourceTable = [];
const noPair = [];
for (const id of ids) {
  const pick = {};
  for (const theme of ['light', 'dark']) {
    for (const s of [...sets].reverse()) {
      const r = bySet.get(s.name).get(id);
      if (r && has(s, r[`${theme} file`])) { pick[theme] = { set: s, row: r }; break; }
    }
  }
  const base = (pick.light && pick.dark && pick.light.set === pick.dark.set ? pick.light : pick.light ?? pick.dark)
    ?? { set: [...sets].reverse().find((s) => bySet.get(s.name).has(id)), row: null };
  const row = { ...(base.row ?? [...sets].reverse().map((s) => bySet.get(s.name).get(id)).find(Boolean)) };
  const notes = row.notes ? [row.notes] : [];
  for (const theme of ['light', 'dark']) {
    const p = pick[theme];
    if (!p) { row[`${theme} file`] = ''; row[`${theme} duration`] = ''; row[`${theme} dropped-frame %`] = ''; continue; }
    if (p.set !== base.set) { // fill this theme from its own set's row
      row[`${theme} file`] = p.row[`${theme} file`]; row[`${theme} duration`] = p.row[`${theme} duration`];
      row[`${theme} dropped-frame %`] = p.row[`${theme} dropped-frame %`];
      notes.push(`${theme} take comes from a different set (${p.set.name}) than the ${theme === 'light' ? 'dark' : 'light'} take`);
    }
  }
  for (const n of config.notes?.[id] ?? []) notes.push(n);
  row.notes = notes.join('; ');
  const src = (p) => (p ? `${p.set.name} (run ${config.sets?.[p.set.name]?.run ?? '?'})` : 'none');
  row.source = pick.light && pick.dark && pick.light.set === pick.dark.set ? src(pick.light) : `light: ${src(pick.light)}; dark: ${src(pick.dark)}`;
  out.push(row);
  sourceTable.push({ id, light: pick.light?.set.name ?? 'none', dark: pick.dark?.set.name ?? 'none' });
  if (!pick.light || !pick.dark) noPair.push({ id, why: (row.notes || 'no usable take').slice(0, 300) });

  // ---- copy this row's files unchanged ----
  for (const theme of ['light', 'dark']) {
    const p = pick[theme];
    if (!p) continue;
    const t = takeId(p.row[`${theme} file`]);
    const copy = (rel) => { const from = path.join(p.set.dir, rel); if (!fs.existsSync(from)) return; const to = path.join(OUT, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };
    copy(`shots/${t}.mp4`);
    copy(`shots/${t}-hero.png`);
    copy(`doc-text/${t}.json`);
    const sheets = path.join(p.set.dir, 'contact-sheets');
    if (fs.existsSync(sheets)) for (const f of fs.readdirSync(sheets)) if (f.startsWith(`${t}-`) && /^\d+\.jpg$/.test(f.slice(t.length + 1))) copy(`contact-sheets/${f}`);
  }
}

// ---- manifest.csv ----
const cols = [...head.filter((h) => h !== 'source'), 'source'];
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'manifest.csv'), `${[cols.join(','), ...out.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n')}\n`);

// ---- README.txt ----
const pairs = out.filter((r) => r['light file'] && r['dark file']);
const crop = out.filter((r) => /crop|trim to the cut-in/i.test(r.notes));
const readme = [
  `Deft base shots, phase ${config.phase ?? 'A'}: the final pack`,
  '',
  'What this is',
  '  Raw screen recordings of a made-up company (Quillmoss, building "Beacon 2.0") using Deft,',
  '  for video editing. No captions, music or title cards. Desktop takes are 1920x1080 at 60 fps',
  '  with the pointer drawn; phone takes are 1170x2532 (390x844 at 3x). H.264, no audio.',
  '',
  'Light and dark pairs',
  '  Every shot was recorded twice with the same script, pointer path, timing and data: once in the',
  '  light theme and once in the dark theme. The files are shots/<id>-light-<device>.mp4 and',
  '  shots/<id>-dark-<device>.mp4, so an editor can cut between them.',
  `  This pack has ${out.length} shots; ${pairs.length} of them have both a light and a dark take.`,
  '',
  'What else is here',
  '  shots/<take>-hero.png         a still from the best moment of each take',
  '  contact-sheets/<take>-NN.jpg  one frame every 3 seconds, to scan a take quickly',
  '  doc-text/<take>.json          for document shots: the document text after the take',
  '  manifest.csv                  one row per shot (see below)',
  '  sha256sums.txt                a checksum for every file',
  '',
  'manifest.csv',
  '  One row per shot, with both takes, their lengths and dropped-frame numbers.',
  '  "suggested in" and "suggested out" are cut points: start and end there to skip the still',
  '  handles at each end. Where a note says "trim to the cut-in", start at the time it gives.',
  '  "notes" says what to crop or avoid (for example "crop the parameter block"). Do follow them.',
  '  "source" says which recording set each take came from; the newest take of each shot was kept.',
  '',
  `Shots with a crop or trim note (${crop.length}):`,
  ...crop.map((r) => `  ${r.id}`),
  '',
  'Shots without a usable light and dark pair:',
  ...(noPair.length ? noPair.map((n) => `  ${n.id}: ${n.why}`) : ['  none']),
  '',
  'Held for later (not in this pack):',
  ...(config.held ?? []).map((h) => `  ${h}`),
  '',
].join('\n');
fs.writeFileSync(path.join(OUT, 'README.txt'), readme);

// ---- sha256sums.txt (every file but itself) ----
const files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
walk(OUT);
const rel = (p) => path.relative(OUT, p).split(path.sep).join('/');
const sums = files.filter((p) => rel(p) !== 'sha256sums.txt').sort((a, b) => rel(a).localeCompare(rel(b)))
  .map((p) => `${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}  ${rel(p)}`);
fs.writeFileSync(path.join(OUT, 'sha256sums.txt'), `${sums.join('\n')}\n`);

const summary = { shots: out.length, pairs: pairs.length, files: files.length + (files.some((p) => rel(p) === 'sha256sums.txt') ? 0 : 1),
  bytes: files.reduce((a, p) => a + fs.statSync(p).size, 0), no_pair: noPair, sources: sourceTable };
fs.writeFileSync(path.join(OUT, '..', 'final-summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ ...summary, sources: undefined }, null, 2));
for (const s of sourceTable) console.log(`${s.id}\t${s.light === s.dark ? s.light : `light ${s.light} / dark ${s.dark}`}`);
