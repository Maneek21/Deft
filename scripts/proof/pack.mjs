// Joins the light and dark jobs' takes into one pair per row: manifest.csv and summary.json.
// Usage: node pack.mjs <dir with parts/takes-*.json>
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.argv[2] ?? '.');
const parts = path.join(dir, 'parts');
const takes = fs.readdirSync(parts).filter((f) => /^takes-.*\.json$/.test(f)).flatMap((f) => JSON.parse(fs.readFileSync(path.join(parts, f), 'utf8')));
const tc = (s) => { const t = Math.max(0, s); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = (t % 60).toFixed(3).padStart(6, '0'); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec}`; };
const q = (v) => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const ok = (t) => Boolean(t?.bytes) && !t.failed;

const pairs = new Map();
for (const t of takes) {
  const key = `${t.shot}|${t.device}`;
  if (!pairs.has(key)) pairs.set(key, { shot: t.shot, device: t.device });
  pairs.get(key)[t.theme] = t;
}

const cols = ['id', 'title', 'feature', 'what happens', 'device', 'light file', 'dark file', 'light duration', 'dark duration', 'gap (s)',
  'resolution', 'fps', 'light dropped-frame %', 'dark dropped-frame %', 'people on screen', 'suggested in', 'suggested out', 'notes'];
const lines = [cols.join(',')];
const rows = [];
for (const p of pairs.values()) {
  const L = p.light, D = p.dark, any = L ?? D;
  const gap = ok(L) && ok(D) ? Math.round(Math.abs(L.duration_s - D.duration_s) * 10) / 10 : null;
  const notes = [];
  for (const [name, t] of [['light', L], ['dark', D]]) {
    if (!t) { notes.push(`${name}: no take`); continue; }
    if (t.skipped) notes.push(`${name}: skipped (${t.skipped})`);
    if (t.failed) notes.push(`${name}: NOT MADE (${t.failed})`);
    for (const n of t.notes ?? []) notes.push(`${name}: ${n}`);
    if (t.focused === false) notes.push(`${name}: window not focused`);
  }
  if (gap !== null && gap > 0.5) notes.push(`durations differ by ${gap} s`);
  const shortest = Math.min(...[L, D].filter(ok).map((t) => t.duration_s));
  const row = { id: `${p.shot}-${p.device}`, gap, made_both: ok(L) && ok(D), clean: ![L, D].some((t) => (t?.notes ?? []).some((n) => n.startsWith('not clean'))), notes };
  rows.push(row);
  lines.push([row.id, any.title, any.feature, any.what, p.device,
    ok(L) ? `shots/${L.id}.mp4` : '', ok(D) ? `shots/${D.id}.mp4` : '',
    ok(L) ? tc(L.duration_s) : '', ok(D) ? tc(D.duration_s) : '', gap ?? '',
    any.resolution, any.fps, L?.timing_pct ?? '', D?.timing_pct ?? '', any.people,
    Number.isFinite(shortest) ? tc(2 + (any.lead_s ?? 0)) : '', Number.isFinite(shortest) ? tc(shortest - 2) : '', notes.join('; ')].map(q).join(','));
}
fs.writeFileSync(path.join(dir, 'manifest.csv'), `${lines.join('\n')}\n`);
const made = takes.filter(ok);
const summary = {
  pairs: rows.length,
  pairs_made: rows.filter((r) => r.made_both).length,
  pairs_within_half_second: rows.filter((r) => r.made_both && r.gap <= 0.5).length,
  pairs_not_made: rows.filter((r) => !r.made_both).map((r) => ({ id: r.id, notes: r.notes.filter((n) => /NOT MADE|skipped|no take/.test(n)) })),
  pairs_not_clean: rows.filter((r) => !r.clean).map((r) => ({ id: r.id, notes: r.notes.filter((n) => n.includes('not clean')) })),
  pairs_over_half_second: rows.filter((r) => r.made_both && r.gap > 0.5).map((r) => `${r.id} ${r.gap}s`),
  worst_dropped_frame_pct: Math.max(0, ...made.map((t) => t.timing_pct ?? 0)),
  takes_over_1pct: made.filter((t) => (t.timing_pct ?? 0) >= 1).map((t) => `${t.id} ${t.timing_pct}%`),
  total_bytes: made.reduce((a, t) => a + (t.bytes ?? 0), 0),
  total_seconds: Math.round(made.reduce((a, t) => a + (t.duration_s ?? 0), 0)),
};
fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
