// Editing-grade screen recordings ("base shots") for the video-editing lane.
// A real, headed Chromium on a virtual X screen, captured with ffmpeg x11grab:
// desktop 1920x1080 at 60 fps with the pointer drawn, phone 390x844 at DPR 3
// (1170x2532) at 30 fps with no pointer. The pointer is the real X pointer,
// moved by xdotool in smooth glides, so hovers and clicks are real input.
// Masters are recorded lossless and encoded once every shot is done, so the
// encoder never competes with the browser while recording.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { Session } from './api.mjs';

export const DEVICES = {
  desktop: { display: ':99', screen: [2400, 1500], css: [1920, 1080], dpr: 1, fps: 60, pointer: true },
  phone: { display: ':98', screen: [1500, 3300], css: [390, 844], dpr: 3, fps: 30, pointer: false },
};

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Text that must never be on screen in a base shot (checked about once a second while recording).
const NOT_CLEAN = [
  [/\b[\w.+-]+@[\w-]+\.(example|com|org|net|io)\b/i, 'an email address'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, 'an id'],
  [/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, 'a raw timestamp'],
  [/reconnecting/i, '"Reconnecting"'],
  [/something went wrong|\bfailed to\b|\berror\b/i, 'an error'],
  [/\blocalhost\b|127\.0\.0\.1/i, 'a local address'],
  [/\b(lorem|ipsum|fixture|dummy|asdf|proof run)\b/i, 'test text'],
  [/\bNo (tasks|messages|results|items|files|events|pages|notifications) (in|yet|found|here)\b|\bNothing (here|to show) yet\b/i, 'an empty state'],
];

let displaysUp = false;
export function startDisplays(privateDir) {
  if (displaysUp) return;
  for (const [name, d] of Object.entries(DEVICES)) {
    const log = fs.openSync(path.join(privateDir, `xvfb-${name}.log`), 'a');
    const p = spawn('Xvfb', [d.display, '-screen', '0', `${d.screen[0]}x${d.screen[1]}x24`, '-nolisten', 'tcp', '-dpi', '96'], { stdio: ['ignore', log, log], detached: true });
    p.unref();
  }
  displaysUp = true;
}

export async function waitForDisplays() {
  for (const d of Object.values(DEVICES)) {
    for (let i = 0; i < 50; i += 1) {
      try { execFileSync('xdpyinfo', ['-display', d.display], { stdio: 'ignore' }); break; } catch { await pause(200); }
    }
  }
}

const xdo = (display, args) => execFileSync('xdotool', args, { env: { ...process.env, DISPLAY: display }, encoding: 'utf8' });

// One browser per person, device and theme, kept in its own profile across shots (so a sign-in happens once).
export class Camera {
  constructor({ base, out, privateDir, state, people, password }) {
    Object.assign(this, { base, out, privateDir, state, people, password });
    this.mastersDir = path.join(privateDir, 'masters');
    fs.mkdirSync(this.mastersDir, { recursive: true });
    this.signedIn = new Set();
  }

  async open(personKey, { device = 'desktop', theme = 'light' } = {}) {
    const d = DEVICES[device];
    const person = this.people[personKey];
    const profile = path.join(this.privateDir, 'profiles', `${personKey}-${device}-${theme}`);
    const firstTime = !fs.existsSync(profile);
    fs.mkdirSync(profile, { recursive: true });
    let tokens = null;
    if (firstTime) {
      const saved = this.state.sessions[personKey];
      const s = new Session(this.base, { ...person, password: this.password }, { otp: saved?.otp ?? null, userId: saved?.userId });
      await s.login();
      tokens = { access: s.access, refresh: s.refresh };
    }
    const args = [
      `--window-position=0,0`, `--window-size=${d.css[0] + 40},${d.css[1] + 160}`,
      `--force-device-scale-factor=${d.dpr}`, '--high-dpi-support=1',
      '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--disable-infobars', '--disable-spell-checking',
      '--disable-features=Translate,PasswordManagerOnboarding,AutofillServerCommunication,MediaRouter,GlobalMediaControls',
      '--deny-permission-prompts', '--enable-smooth-scrolling',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      ...(this.fakeCamera ? [`--use-file-for-fake-video-capture=${this.fakeCamera}`] : []),
    ];
    // Spellcheck off in the profile too (red squiggles under product words are not clean frames).
    try {
      const prefsFile = path.join(profile, 'Default', 'Preferences');
      fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
      const prefs = fs.existsSync(prefsFile) ? JSON.parse(fs.readFileSync(prefsFile, 'utf8')) : {};
      prefs.browser = { ...(prefs.browser ?? {}), enable_spellchecking: false };
      prefs.spellcheck = { ...(prefs.spellcheck ?? {}), dictionaries: [], dictionary: '', use_spelling_service: false };
      fs.writeFileSync(prefsFile, JSON.stringify(prefs));
    } catch { /* the launch flag still applies */ }
    const context = await chromium.launchPersistentContext(profile, {
      headless: false, viewport: null, ignoreHTTPSErrors: true, baseURL: this.base,
      colorScheme: theme, locale: 'en-US', timezoneId: person.timezone,
      permissions: ['microphone', 'camera', 'clipboard-read', 'clipboard-write'],
      ignoreDefaultArgs: ['--enable-automation', '--hide-scrollbars'],
      args, env: { ...process.env, DISPLAY: d.display, XCURSOR_THEME: 'DMZ-White', XCURSOR_SIZE: '24' },
      ...(device === 'phone' ? { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36' } : {}),
    });
    if (tokens) {
      await context.addInitScript(({ access, refresh, t }) => {
        try {
          if (!localStorage.getItem('shots-seeded')) {
            localStorage.setItem('deft-access-token', access);
            localStorage.setItem('deft-refresh-token', refresh);
            localStorage.setItem('shots-seeded', '1');
          }
          localStorage.setItem('deft-theme', t);
        } catch {}
      }, { ...tokens, t: theme });
    } else {
      await context.addInitScript((t) => { try { localStorage.setItem('deft-theme', t); } catch {} }, theme);
    }
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(25_000);
    const ctx = { context, page, device, theme, person: personKey, d, rect: null, inflight: new Set() };
    page.on('request', (r) => { if (!/socket\.io|\/_next\/webpack-hmr/.test(r.url())) ctx.inflight.add(r); });
    page.on('requestfinished', (r) => ctx.inflight.delete(r));
    page.on('requestfailed', (r) => ctx.inflight.delete(r));
    await this.fitWindow(ctx);
    return ctx;
  }

  // The page area is the device's CSS size, drawn at the top left of a window 48 px taller, so the browser's own
  // link-preview bubble (it sits at the bottom of the window's content) falls outside the captured area.
  async fitWindow(ctx) {
    const cdp = await ctx.context.newCDPSession(ctx.page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    const want = [ctx.d.css[0], ctx.d.css[1] + 48];
    for (let i = 0; i < 4; i += 1) {
      const inner = await ctx.page.evaluate(() => [window.innerWidth, window.innerHeight]);
      if (inner[0] === want[0] && inner[1] === want[1]) break;
      const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', left: 0, top: 0, width: bounds.width + (want[0] - inner[0]), height: bounds.height + (want[1] - inner[1]) } });
      await pause(400);
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: ctx.d.css[0], height: ctx.d.css[1], deviceScaleFactor: ctx.d.dpr, mobile: ctx.device === 'phone', positionX: 0, positionY: 0, dontSetVisibleSize: false });
    ctx.cdp = cdp; // kept open: the override lasts as long as this session
    await pause(300);
    ctx.inner = await ctx.page.evaluate(() => [window.innerWidth, window.innerHeight]);
  }

  // Find the page area on the X screen: paint it magenta for a moment and look for it.
  async calibrate(ctx) {
    await ctx.page.evaluate(() => {
      const c = document.createElement('div');
      c.id = 'shots-calibrate';
      c.style.cssText = 'position:fixed;inset:0;background:#ff00ff;z-index:2147483647';
      document.documentElement.appendChild(c);
    });
    await pause(500);
    const [sw, sh] = ctx.d.screen;
    const buf = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'x11grab', '-video_size', `${sw}x${sh}`, '-i', `${ctx.d.display}.0+0,0`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:'], { maxBuffer: sw * sh * 3 + 1024 });
    await ctx.page.evaluate(() => document.getElementById('shots-calibrate')?.remove());
    let x0 = sw, y0 = sh, x1 = -1, y1 = -1;
    for (let y = 0; y < sh; y += 1) {
      for (let x = 0; x < sw; x += 1) {
        const i = (y * sw + x) * 3;
        if (buf[i] > 235 && buf[i + 1] < 25 && buf[i + 2] > 235) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
      }
    }
    if (x1 < 0) {
      if ((ctx.calibrateTries = (ctx.calibrateTries ?? 0) + 1) < 4) { await pause(1500); return this.calibrate(ctx); }
      throw new Error('page area not found on the screen');
    }
    const want = [ctx.d.css[0] * ctx.d.dpr, ctx.d.css[1] * ctx.d.dpr];
    ctx.rect = { x: x0, y: y0, w: want[0], h: want[1], found: [x1 - x0 + 1, y1 - y0 + 1] };
    ctx.rectNote = (ctx.rect.found[0] !== want[0] || ctx.rect.found[1] !== want[1]) ? `page area found ${ctx.rect.found.join('x')}, wanted ${want.join('x')}` : null;
    await pause(300);
  }

  // The same pointer path and typing rhythm in the light and dark takes of a shot: a fixed random seed per shot.
  seed(text) {
    let h = 2166136261;
    for (const c of String(text)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
    this.rngState = h >>> 0;
    this.overruns = [];
    this.notes = [];
  }

  note(text) { (this.notes ??= []).push(text); }

  rand() {
    this.rngState = (this.rngState + 0x6d2b79f5) >>> 0;
    let t = this.rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  // A fixed-length beat: first wait for the real condition (never cut away early), then pad up to `ms`.
  // A condition slower than the beat is noted, so the pair's gap is explained in the manifest.
  async beat(ms, label, condition) {
    const t0 = Date.now();
    if (condition) await (typeof condition === 'function' ? condition() : condition);
    const took = Date.now() - t0;
    if (took < ms) await pause(ms - took);
    else if (ms > 0 || took > 400) (this.overruns ??= []).push(`${label} took ${(took / 1000).toFixed(1)}s (beat ${(ms / 1000).toFixed(1)}s)`);
  }

  // A second person acting off camera, in a headless browser (co-editing, joining a huddle).
  async ghost(personKey, { theme = 'light' } = {}) {
    if (!this.ghostBrowser) {
      const cam = this.fakeCameraB ? [`--use-file-for-fake-video-capture=${this.fakeCameraB}`] : [];
      this.ghostBrowser = await chromium.launch({ headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-spell-checking', ...cam] });
    }
    const person = this.people[personKey];
    const saved = this.state.sessions[personKey];
    const s = new Session(this.base, { ...person, password: this.password }, { otp: saved?.otp ?? null, userId: saved?.userId });
    await s.login();
    const context = await this.ghostBrowser.newContext({ viewport: { width: 1440, height: 900 }, baseURL: this.base, ignoreHTTPSErrors: true, colorScheme: theme, timezoneId: person.timezone });
    await context.grantPermissions(['microphone', 'camera'], { origin: this.base });
    await context.addInitScript(({ access, refresh }) => {
      try { if (!localStorage.getItem('shots-seeded')) { localStorage.setItem('deft-access-token', access); localStorage.setItem('deft-refresh-token', refresh); localStorage.setItem('shots-seeded', '1'); } } catch {}
    }, { access: s.access, refresh: s.refresh });
    const page = await context.newPage();
    page.setDefaultTimeout(25_000);
    return { context, page };
  }

  // Wait until the page has had no request in flight for 400 ms (at most `maxMs`).
  async quiet(ctx, maxMs = 10_000) {
    const t0 = Date.now();
    let calmSince = Date.now();
    while (Date.now() - t0 < maxMs) {
      if (ctx.inflight.size) calmSince = Date.now();
      else if (Date.now() - calmSince >= 400) return;
      await pause(50);
    }
  }

  // After an action: wait for the page to settle (network quiet), then pad up to the fixed settle time.
  async settle(ctx, ms) {
    if (ms >= 800) await this.beat(ms, 'page settled', () => this.quiet(ctx));
    else await pause(ms);
  }

  // ---- the pointer (desktop): a real X pointer, moved in eased glides ----
  pointerAt(ctx) {
    const out = xdo(ctx.d.display, ['getmouselocation', '--shell']);
    const m = Object.fromEntries(out.trim().split('\n').map((l) => l.split('=')));
    return [Number(m.X), Number(m.Y)];
  }

  park(ctx, fx = 0.62, fy = 0.58) {
    if (!ctx.d.pointer || !ctx.rect) return;
    xdo(ctx.d.display, ['mousemove', String(Math.round(ctx.rect.x + ctx.rect.w * fx)), String(Math.round(ctx.rect.y + ctx.rect.h * fy))]);
  }

  async glideTo(ctx, sx, sy) {
    const [x0, y0] = this.pointerAt(ctx);
    const dist = Math.hypot(sx - x0, sy - y0);
    if (dist < 2) return;
    const ms = Math.min(1100, 380 + dist * 0.45);
    const steps = Math.max(12, Math.round(ms / 8.33));
    // A slight arc, like a hand; ease in and out.
    const nx = -(sy - y0) / (dist || 1), ny = (sx - x0) / (dist || 1);
    const bow = Math.min(60, dist * 0.08) * (this.rand() < 0.5 ? -1 : 1);
    const cmd = [];
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const arc = Math.sin(Math.PI * t) * bow;
      cmd.push('mousemove', String(Math.round(x0 + (sx - x0) * e + nx * arc)), String(Math.round(y0 + (sy - y0) * e + ny * arc)), 'sleep', '0.0083');
    }
    cmd.push('mousemove', String(Math.round(sx)), String(Math.round(sy)));
    xdo(ctx.d.display, cmd);
  }

  async screenPoint(ctx, locator, { fx = 0.5, fy = 0.5 } = {}) {
    await locator.scrollIntoViewIfNeeded().catch(() => {});
    const b = await locator.boundingBox();
    if (!b) throw new Error('target not on screen');
    return [ctx.rect.x + (b.x + b.width * fx) * ctx.d.dpr, ctx.rect.y + (b.y + b.height * fy) * ctx.d.dpr];
  }

  async hover(ctx, locator, { ready = 0, ...opts } = {}) {
    await this.beat(ready, 'target visible', () => locator.waitFor({ state: 'visible' }));
    if (!ctx.d.pointer) return;
    const [x, y] = await this.screenPoint(ctx, locator, opts);
    await this.glideTo(ctx, x, y);
  }

  async click(ctx, locator, { settle = 1000, ready = 0, ...opts } = {}) {
    await this.beat(ready, 'target visible', () => locator.waitFor({ state: 'visible' }));
    if (ctx.d.pointer) {
      const [x, y] = await this.screenPoint(ctx, locator, opts);
      await this.glideTo(ctx, x, y);
      await pause(160);
      xdo(ctx.d.display, ['click', '1']);
    } else {
      await pause(350);
      await locator.click();
    }
    await this.settle(ctx, settle);
  }

  async type(ctx, text, { cps = 11, settle = 1000 } = {}) {
    // Each keystroke gets a fixed slot (the key's own time on a busy page is inside the slot), so the light and dark
    // takes type at the same pace.
    for (const ch of text) {
      const t0 = Date.now();
      const base = 1000 / cps;
      const slot = ch === ' ' ? base * 1.25 : base * (0.7 + this.rand() * 0.6);
      await ctx.page.keyboard.type(ch);
      const left = slot - (Date.now() - t0);
      if (left > 0) await pause(left);
    }
    await pause(settle);
  }

  async key(ctx, k, { settle = 1000 } = {}) { await ctx.page.keyboard.press(k); await this.settle(ctx, settle); }

  // Smooth scrolling with the wheel, a notch at a time.
  async scroll(ctx, notches, { over } = {}) {
    if (over) await this.hover(ctx, over);
    if (!ctx.d.pointer) {
      const b = over ? await over.boundingBox().catch(() => null) : null;
      await ctx.page.mouse.move(b ? b.x + b.width / 2 : ctx.d.css[0] / 2, b ? b.y + b.height / 2 : ctx.d.css[1] / 2);
    }
    for (let i = 0; i < Math.abs(notches); i += 1) {
      if (ctx.d.pointer) xdo(ctx.d.display, ['click', notches > 0 ? '5' : '4']);
      else await ctx.page.mouse.wheel(0, notches > 0 ? 120 : -120);
      await pause(140);
    }
    await pause(1000);
  }

  // ---- recording ----
  async record(ctx, file, body) {
    const { x, y, w, h } = ctx.rect;
    const progress = `${file}.progress`;
    const ff = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-framerate', String(ctx.d.fps), '-video_size', `${w}x${h}`,
      '-draw_mouse', ctx.d.pointer ? '1' : '0', '-thread_queue_size', '1024', '-i', `${ctx.d.display}.0+${x},${y}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv444p', '-fps_mode', 'cfr', '-progress', progress, file],
    { stdio: ['pipe', 'ignore', 'pipe'] });
    let ffErr = '';
    ff.stderr.on('data', (b) => { ffErr = (ffErr + b).slice(-2000); });
    const t0 = Date.now();
    // Wait for the first frames before the opening still.
    for (let i = 0; i < 50 && !(fs.existsSync(progress) && /frame=[1-9]/.test(fs.readFileSync(progress, 'utf8'))); i += 1) await pause(100);
    const startedAt = Date.now();
    // Video time at this moment: frames already written (the clock above starts a little after frame 0).
    const firstFrames = (() => { try { const all = [...fs.readFileSync(progress, 'utf8').matchAll(/frame=(\d+)/g)]; return all.length ? Number(all[all.length - 1][1]) : 0; } catch { return 0; } })();
    const lead = firstFrames / ctx.d.fps;
    const hits = [];
    let watching = true;
    const watch = (async () => {
      while (watching) {
        const text = await ctx.page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
        for (const [re, label] of NOT_CLEAN) {
          const m = text.match(re);
          if (m && !hits.some((h) => h.label === label)) hits.push({ label, at_s: Math.round((lead + (Date.now() - startedAt) / 1000) * 10) / 10 });
        }
        await pause(1500);
      }
    })();
    const marks = { hero: null };
    const mark = { hero: () => { marks.hero = lead + (Date.now() - startedAt) / 1000; } };
    let error = null;
    try {
      await pause(2000); // opening handle, still
      await body(mark);
      await pause(2000); // closing handle, still
    } catch (e) { error = e; await pause(1000); }
    watching = false;
    await watch;
    ff.stdin.write('q');
    await new Promise((r) => { ff.on('exit', r); setTimeout(() => { ff.kill('SIGINT'); }, 15_000); });
    const prog = fs.existsSync(progress) ? fs.readFileSync(progress, 'utf8') : '';
    const last = (k) => { const all = [...prog.matchAll(new RegExp(`${k}=(\\d+)`, 'g'))]; return all.length ? Number(all[all.length - 1][1]) : 0; };
    const frames = last('frame'), dup = last('dup_frames'), drop = last('drop_frames');
    return {
      error, hits, hero_s: marks.hero, lead_s: lead, frames, dup, drop, seconds: (Date.now() - startedAt) / 1000, wall_s: (Date.now() - t0) / 1000,
      timing_pct: frames ? Math.round(((dup + drop) / frames) * 10000) / 100 : null, ffmpeg_error: ffErr.trim().slice(-400) || null,
    };
  }
}
