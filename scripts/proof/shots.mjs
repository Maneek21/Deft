// Base shots: editing-grade raw recordings of the made-up company using Deft.
// Not evidence and not finished videos: no captions, no music, no title cards.
// Usage:
//   node shots.mjs record --base <url> --out <dir> --private <dir> --state <state.json> [--ai 0|1]
//   node shots.mjs finish --out <dir> --private <dir>
// Options come from shots.json (phase, shots, themes). Runs on GitHub Actions only.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Camera, startDisplays, waitForDisplays, pause } from './lib/camera.mjs';
import { sharedSession } from './lib/api.mjs';
import { people, PASSWORD } from './people.mjs';
import { usage as aiUsage } from './lib/ai-usage.mjs';
import { SHOTS } from './shots/list.mjs';

const mode = process.argv[2];
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('out', './shots-out'));
const PRIVATE = path.resolve(arg('private', './shots-private'));
const opts = JSON.parse(fs.readFileSync(new URL('./shots.json', import.meta.url), 'utf8'));
const LOG = path.join(PRIVATE, 'takes.json');
const takes = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : [];
const saveTakes = () => fs.writeFileSync(LOG, JSON.stringify(takes, null, 2));
const tc = (s) => { const t = Math.max(0, s); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = (t % 60).toFixed(3).padStart(6, '0'); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec}`; };

async function record() {
  const BASE = arg('base', 'https://localhost:8443');
  const wantAi = arg('ai', '0') === '1';
  const state = JSON.parse(fs.readFileSync(path.resolve(arg('state')), 'utf8'));
  state.password = PASSWORD;
  fs.mkdirSync(OUT, { recursive: true });
  startDisplays(PRIVATE);
  await waitForDisplays();
  const cam = new Camera({ base: BASE, out: OUT, privateDir: PRIVATE, state, people, password: PASSWORD });
  if (fs.existsSync(path.join(PRIVATE, 'fake-camera.y4m'))) cam.fakeCamera = path.join(PRIVATE, 'fake-camera.y4m');
  if (fs.existsSync(path.join(PRIVATE, 'fake-camera-b.y4m'))) cam.fakeCameraB = path.join(PRIVATE, 'fake-camera-b.y4m');
  const api = (key) => sharedSession(state, BASE, key, people[key]);
  const pick = (opts.shots ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const list = SHOTS.filter((s) => s.phase === opts.phase && (!pick.length || pick.includes(s.id)) && Boolean(s.ai) === wantAi);
  const themes = opts.themes ?? ['light', 'dark'];
  let modelShots = 0;
  for (const shot of list) {
    for (const theme of themes) {
      for (const device of shot.devices ?? ['desktop']) {
        const id = `${shot.id}-${theme}-${device}`;
        if (shot.ai) {
          // Our own stop on model spend for this phase.
          let est = null;
          try { est = aiUsage().total_estimate_usd; } catch { /* not readable: count shots instead */ }
          if ((est !== null && est > opts.max_usd * 0.8) || modelShots >= (opts.max_model_shots ?? 6)) {
            takes.push({ id, shot: shot.id, theme, device, skipped: `model ceiling (estimate US$${est ?? '?'}, ${modelShots} model shots)` });
            saveTakes();
            continue;
          }
          modelShots += 1;
        }
        console.log(`--- ${id}`);
        const take = { id, shot: shot.id, title: shot.title, feature: shot.feature, what: shot.what, theme, device, people: shot.people.join(' + '), notes: [] };
        let ctx = null;
        try {
          const ctxData = shot.prep ? await shot.prep({ api, state, theme, device, base: BASE }) : {};
          const who = typeof shot.as === 'function' ? shot.as(theme) : shot.as;
          ctx = await cam.open(who, { device, theme });
          const s = { cam, ctx, page: ctx.page, state, api, theme, device, base: BASE, data: ctxData };
          await shot.setup(s);
          await ctx.page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
          await pause(1200);
          await cam.calibrate(ctx);
          if (ctx.rectNote) take.notes.push(ctx.rectNote);
          cam.park(ctx, ...(shot.park ?? [0.62, 0.58]));
          await ctx.page.bringToFront().catch(() => {});
          await pause(800);
          const master = path.join(cam.mastersDir, `${id}.mkv`);
          const r = await cam.record(ctx, master, (mark) => shot.play({ ...s, mark }));
          Object.assign(take, { master, fps: ctx.d.fps, resolution: `${ctx.rect.w}x${ctx.rect.h}`, duration_s: Math.round(r.seconds * 10) / 10, frames: r.frames, dup: r.dup, drop: r.drop, timing_pct: r.timing_pct, hero_s: r.hero_s });
          if (r.hits.length) take.notes.push(...r.hits.map((h) => `not clean: ${h.label} on screen at ${h.at_s}s`));
          if (r.error) { take.failed = String(r.error.message ?? r.error).replace(/\s+/g, ' ').slice(0, 300); }
          if (r.ffmpeg_error) take.notes.push(`capture: ${r.ffmpeg_error.slice(0, 200)}`);
          take.focused = await ctx.page.evaluate(() => document.hasFocus()).catch(() => null);
        } catch (e) {
          take.failed = `setup: ${String(e.message ?? e).replace(/\s+/g, ' ').slice(0, 300)}`;
        } finally {
          if (ctx) await ctx.context.close().catch(() => {});
          if (shot.after) await shot.after({ api, state, theme, device, cam }).catch((e) => console.log(`after ${id}: ${String(e.message).slice(0, 160)}`));
        }
        console.log(take.failed ? `FAILED ${id}: ${take.failed}` : `ok ${id} ${take.duration_s}s, timing ${take.timing_pct}%`);
        takes.push(take);
        saveTakes();
        await pause(500);
      }
    }
  }
  if (cam.ghostBrowser) await cam.ghostBrowser.close().catch(() => {});
}

function finish() {
  const vids = path.join(OUT, 'shots');
  const sheets = path.join(OUT, 'contact-sheets');
  fs.mkdirSync(vids, { recursive: true });
  fs.mkdirSync(sheets, { recursive: true });
  const ff = (args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  const rows = [];
  for (const t of takes) {
    if (t.skipped || !t.master || !fs.existsSync(t.master)) { rows.push(t); continue; }
    const name = t.id;
    const mp4 = path.join(vids, `${name}.mp4`);
    try {
      ff(['-i', t.master, '-an', '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'slow', '-crf', '12',
        '-pix_fmt', 'yuv420p', '-r', String(t.fps), '-g', String(t.fps), '-keyint_min', String(t.fps), '-sc_threshold', '0',
        '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-movflags', '+faststart', mp4]);
      const at = t.hero_s ?? Math.max(0, (t.duration_s ?? 4) - 2.5);
      ff(['-ss', String(at), '-i', t.master, '-frames:v', '1', '-pix_fmt', 'rgb24', path.join(vids, `${name}-hero.png`)]);
      ff(['-i', mp4, '-vf', 'fps=1/3,scale=480:-1,tile=4x3', path.join(sheets, `${name}-%02d.jpg`)]);
      t.bytes = fs.statSync(mp4).size;
      fs.rmSync(t.master, { force: true });
    } catch (e) { t.failed = `${t.failed ? `${t.failed}; ` : ''}encode: ${String(e.stderr ?? e.message).slice(0, 200)}`; }
    rows.push(t);
  }
  saveTakes();
  const cols = ['id', 'title', 'feature', 'what happens', 'duration', 'resolution', 'fps', 'dropped-frame %', 'theme', 'device', 'people on screen', 'suggested in', 'suggested out', 'notes'];
  const q = (v) => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [cols.join(',')];
  for (const t of rows) {
    const notes = [...(t.notes ?? []), t.failed ? `NOT MADE: ${t.failed}` : null, t.skipped ? `skipped: ${t.skipped}` : null, t.focused === false ? 'window not focused' : null].filter(Boolean).join('; ');
    lines.push([t.id, t.title, t.feature, t.what, t.duration_s ? tc(t.duration_s) : '', t.resolution, t.fps, t.timing_pct, t.theme, t.device, t.people,
      t.duration_s ? tc(2) : '', t.duration_s ? tc(t.duration_s - 2) : '', notes].map(q).join(','));
  }
  fs.writeFileSync(path.join(OUT, 'manifest.csv'), `${lines.join('\n')}\n`);
  const made = rows.filter((t) => t.bytes && !t.failed);
  const summary = {
    phase: opts.phase, takes: rows.length, made: made.length,
    not_made: rows.filter((t) => !t.bytes || t.failed).map((t) => ({ id: t.id, why: t.failed ?? t.skipped ?? 'no master', partial_video_kept: Boolean(t.bytes) })),
    not_clean: made.filter((t) => (t.notes ?? []).some((n) => n.startsWith('not clean'))).map((t) => ({ id: t.id, notes: t.notes })),
    worst_timing_pct: Math.max(0, ...made.map((t) => t.timing_pct ?? 0)),
    over_1pct: made.filter((t) => (t.timing_pct ?? 0) >= 1).map((t) => `${t.id} ${t.timing_pct}%`),
    total_bytes: made.reduce((a, t) => a + t.bytes, 0),
    total_seconds: Math.round(made.reduce((a, t) => a + (t.duration_s ?? 0), 0)),
  };
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  // A public copy of the takes, without private paths.
  fs.writeFileSync(path.join(OUT, 'takes.json'), JSON.stringify(rows.map(({ master, ...t }) => t), null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

if (mode === 'record') await record();
else if (mode === 'finish') finish();
else { console.error('usage: shots.mjs record|finish ...'); process.exit(2); }
process.exit(0);
