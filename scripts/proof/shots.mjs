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
import { pinNewMessages } from './lib/clock.mjs';

const mode = process.argv[2];
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('out', './shots-out'));
const PRIVATE = path.resolve(arg('private', './shots-private'));
const opts = JSON.parse(fs.readFileSync(new URL('./shots.json', import.meta.url), 'utf8'));
const LOG = path.join(PRIVATE, 'takes.json');
const takes = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : [];
const saveTakes = () => fs.writeFileSync(LOG, JSON.stringify(takes, null, 2));
const PROVIDER_FAILED = /did not return a usable (response|tool call)|could not complete this (lookup|request)|insufficient[_ ]quota|spend limit|AI provider (is )?(unavailable|error)|try again later/i;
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
  // One theme per job (each on its own fresh stack with the same seed). The model shots run both themes in the
  // light job: light live, then dark with the light take's stored answer replayed at the network layer.
  const jobTheme = arg('theme', 'light');
  const REPLAY = path.join(PRIVATE, 'replay');
  fs.mkdirSync(REPLAY, { recursive: true });
  let modelShots = 0;
  for (const shot of list) {
    for (const theme of (shot.ai ? ['light', 'dark'] : [jobTheme])) {
      for (const device of shot.devices ?? ['desktop']) {
        const id = `${shot.id}-${theme}-${device}`;
        const replayFile = path.join(REPLAY, `${shot.id}-${device}.json`);
        const replaying = shot.ai && theme === 'dark' && fs.existsSync(replayFile);
        if (shot.ai && !replaying) {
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
        if (shot.notes) take.notes.push(...shot.notes);
        if (shot.ai && theme === 'dark' && !replaying) take.notes.push('dark take recorded live: the answer text differs from the light take');
        let ctx = null;
        let ctxData = {};
        try {
          ctxData = shot.prep ? await shot.prep({ api, state, theme, device, base: BASE }) : {};
          const who = typeof shot.as === 'function' ? shot.as(theme) : shot.as;
          ctx = await cam.open(who, { device, theme });
          // Settings takes that show browser notifications: allowed for this take only (the profile keeps no grant).
          if (shot.grant) await ctx.context.grantPermissions(shot.grant, { origin: BASE });
          cam.seed(`${shot.id}/${device}`);
          if (shot.ai && shot.replay) {
            const re = new RegExp(shot.replay);
            if (replaying) {
              // The product's own stored response body, served at the network layer after the same wait as the live take.
              const saved = JSON.parse(fs.readFileSync(replayFile, 'utf8'));
              await ctx.page.route((u) => re.test(u.href), async (route) => {
                if (route.request().method() !== saved.method) return route.continue();
                await pause(saved.latency_ms);
                await route.fulfill({ status: saved.status, contentType: saved.content_type, body: Buffer.from(saved.body_b64, 'base64') });
              });
              take.notes.push('dark take replays the light take\'s stored answer');
            } else {
              const sent = new Map();
              ctx.page.on('request', (r) => { if (re.test(r.url())) sent.set(r, Date.now()); });
              ctx.page.on('response', async (r) => {
                if (!re.test(r.url()) || !sent.has(r.request()) || r.request().method() === 'GET') return;
                try {
                  const body = await r.body();
                  fs.writeFileSync(replayFile, JSON.stringify({ method: r.request().method(), status: r.status(), content_type: r.headers()['content-type'] ?? 'application/json',
                    latency_ms: Math.max(0, Date.now() - sent.get(r.request())), body_b64: body.toString('base64') }));
                } catch (e) { console.log(`answer not stored for ${shot.id}: ${String(e.message).slice(0, 120)}`); }
              });
            }
          }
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
          Object.assign(take, { master, fps: ctx.d.fps, resolution: `${ctx.rect.w}x${ctx.rect.h}`, duration_s: Math.round(r.seconds * 10) / 10, frames: r.frames, dup: r.dup, drop: r.drop, timing_pct: r.timing_pct, hero_s: r.hero_s, lead_s: r.lead_s });
          // Doc shots: the doc text after the take must be exactly what the take should leave, in both themes.
          if (shot.check && !take.failed) {
            try {
              const c = await shot.check(s);
              fs.mkdirSync(path.join(OUT, 'doc-text'), { recursive: true });
              fs.writeFileSync(path.join(OUT, 'doc-text', `${id}.json`), JSON.stringify({ problem: c.problem ?? null, blocks: c.blocks }, null, 2));
              if (c.problem) take.failed = `doc text: ${c.problem}`;
            } catch (e) { take.failed = `doc text: ${String(e.message ?? e).slice(0, 200)}`; }
          }
          // A model shot whose page says the provider gave no usable answer is a failure, not a take.
          if (shot.ai || shot.model) {
            const text = await ctx.page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
            if (PROVIDER_FAILED.test(text)) {
              take.failed = 'the page says the AI provider gave no usable answer';
              if (theme === 'light') fs.rmSync(path.join(REPLAY, `${shot.id}-${device}.json`), { force: true });
            }
          }
          if (cam.notes?.length) take.notes.push(...cam.notes);
          if (cam.overruns?.length) take.notes.push(...cam.overruns.map((o) => `slow: ${o}`));
          if (r.hits.length) take.notes.push(...r.hits.map((h) => `not clean: ${h.label} on screen at ${h.at_s}s`));
          if (r.error) { take.failed = String(r.error.message ?? r.error).replace(/\s+/g, ' ').slice(0, 300); }
          if (r.ffmpeg_error) take.notes.push(`capture: ${r.ffmpeg_error.slice(0, 200)}`);
          take.focused = await ctx.page.evaluate(() => document.hasFocus()).catch(() => null);
        } catch (e) {
          take.failed = `setup: ${String(e.message ?? e).replace(/\s+/g, ' ').slice(0, 300)}`;
        } finally {
          if (ctx) await ctx.context.close().catch(() => {});
          if (shot.after) await shot.after({ api, state, theme, device, cam, data: ctxData }).catch((e) => console.log(`after ${id}: ${String(e.message).slice(0, 160)}`));
        }
        // Messages this take made move to fixed times today, so later takes show the same clock in both themes.
        try {
          const PINNED = path.join(PRIVATE, 'pinned.json');
          const done = fs.existsSync(PINNED) ? JSON.parse(fs.readFileSync(PINNED, 'utf8')).done : 0;
          if (state.finishedAt) {
            const now = pinNewMessages(state.finishedAt, done);
            fs.writeFileSync(PINNED, JSON.stringify({ done: now }));
            if (now > done && !take.failed) take.notes.push('a message made in this take shows the real clock time, which differs between themes (later takes show fixed times)');
          }
        } catch (e) { console.log(`message times not fixed after ${id}: ${String(e.message).slice(0, 160)}`); }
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
      // The file's own duration, for the pair gap.
      try { t.duration_s = Math.round(Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mp4], { encoding: 'utf8' }).trim()) * 1000) / 1000; } catch { /* keep the recorded length */ }
      fs.rmSync(t.master, { force: true });
    } catch (e) { t.failed = `${t.failed ? `${t.failed}; ` : ''}encode: ${String(e.stderr ?? e.message).slice(0, 200)}`; }
    rows.push(t);
  }
  saveTakes();
  const made = rows.filter((t) => t.bytes && !t.failed);
  const summary = {
    phase: opts.phase, job_theme: arg('theme', 'light'), takes: rows.length, made: made.length,
    not_made: rows.filter((t) => !t.bytes || t.failed).map((t) => ({ id: t.id, why: t.failed ?? t.skipped ?? 'no master', partial_video_kept: Boolean(t.bytes) })),
    worst_timing_pct: Math.max(0, ...made.map((t) => t.timing_pct ?? 0)),
    total_bytes: made.reduce((a, t) => a + t.bytes, 0),
  };
  const jt = arg('theme', 'light');
  fs.mkdirSync(path.join(OUT, 'parts'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'parts', `summary-${jt}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  // A public copy of the takes, without private paths.
  fs.writeFileSync(path.join(OUT, 'parts', `takes-${jt}.json`), JSON.stringify(rows.map(({ master, ...t }) => t), null, 2));
}

if (mode === 'record') await record();
else if (mode === 'finish') finish();
else { console.error('usage: shots.mjs record|finish ...'); process.exit(2); }
process.exit(0);
