// Results and captures of the proof run.
// - Every check names the feature ids (FM-###) it proves; a feature ends with one
//   status: proven, issue, broken, off (off by design), untestable.
// - Every screenshot and video goes in manifest.json with its ids, persona,
//   scene, width, theme, caption and a marketing-safe flag (no test strings,
//   no emails, no local addresses, no error states on screen).
import { mkdir, writeFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { Session } from './api.mjs';

const RANK = { broken: 4, issue: 3, proven: 2, off: 1, untestable: 0 };
const UNSAFE = [
  /\b[\w.+-]+@[\w-]+\.(example|com|org|net|io)\b/i, // an email address
  /\blocalhost\b|127\.0\.0\.1/i,
  /\b(?<!load[- ])(test|testing)\b|\b(lorem|ipsum|fixture|dummy|asdf|proof run)\b/i, // "load test" is product talk, not test text
  /\b(error|failed|something went wrong|not found)\b/i,
];

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 2 },
  tablet: { width: 1024, height: 1366, deviceScaleFactor: 2 },
  phone: { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
};

export class Recorder {
  constructor(outDir, meta = {}) {
    this.out = outDir;
    this.meta = meta;
    this.features = new Map(); // id -> { status, notes: [], assets: [] }
    this.checks = [];
    this.assets = [];
    this.scene = 'setup';
    this.consoleErrors = [];
    this.httpIssues = []; // API answers a person would feel: 401, 403, 429, 5xx (path and status only)
    this.launchCritical = [];
  }

  async init() {
    for (const d of ['shots', 'videos', 'failures', 'raw-video']) await mkdir(path.join(this.out, d), { recursive: true });
  }

  mark(ids, status, note) {
    for (const id of [].concat(ids)) {
      const cur = this.features.get(id) ?? { status: null, notes: [], assets: [], scenes: [] };
      if (!cur.status || RANK[status] > RANK[cur.status]) cur.status = status;
      if (note) cur.notes.push(`[${this.scene}] ${note}`);
      if (!cur.scenes.includes(this.scene)) cur.scenes.push(this.scene);
      this.features.set(id, cur);
    }
  }

  // Run one step that proves `ids`. A thrown error marks them broken and keeps going.
  async prove(ids, name, fn, { page, critical = false } = {}) {
    const started = Date.now();
    try {
      const detail = await fn();
      this.checks.push({ scene: this.scene, ids: [].concat(ids), name, pass: true, ms: Date.now() - started, ...(typeof detail === 'string' ? { detail } : {}) });
      this.mark(ids, 'proven');
      console.log(`PASS ${this.scene} :: ${name}`);
      return true;
    } catch (error) {
      const msg = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 500);
      this.checks.push({ scene: this.scene, ids: [].concat(ids), name, pass: false, ms: Date.now() - started, detail: msg });
      this.mark(ids, 'broken', `${name}: ${msg}`);
      if (critical) this.launchCritical.push({ scene: this.scene, ids: [].concat(ids), name, detail: msg });
      console.log(`FAIL ${this.scene} :: ${name} (${msg})`);
      if (page) {
        const file = path.join(this.out, 'failures', `${this.scene}-${slug(name)}.png`);
        await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      }
      return false;
    }
  }

  issue(ids, note) { this.mark(ids, 'issue', note); }
  off(ids, why) { this.mark(ids, 'off', why); }
  untestable(ids, why) { this.mark(ids, 'untestable', why); }

  // A screenshot for the report and the asset library. Hides the caption bar first.
  async shot(page, { name, ids = [], persona, caption, fullPage = false, locator, hero, _flipped = false }) {
    await page.evaluate(() => { const b = document.getElementById('proof-caption'); if (b) b.style.display = 'none'; }).catch(() => {});
    const vp = page.viewportSize() ?? { width: 0 };
    const theme = await page.evaluate(() => (document.documentElement.classList.contains('dark') ? 'dark' : 'light')).catch(() => 'light');
    const file = `shots/${this.scene}/${slug(name)}-${vp.width}-${theme}.png`;
    await mkdir(path.join(this.out, 'shots', this.scene), { recursive: true });
    if (locator) await locator.screenshot({ path: path.join(this.out, file) });
    else await page.screenshot({ path: path.join(this.out, file), fullPage });
    const visible = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    const hits = UNSAFE.map((re) => (visible.match(re) ?? [])[0]).filter(Boolean);
    const isHero = Boolean(hero ?? HEROES.has(name));
    const asset = { kind: 'image', file, scene: this.scene, ids: [].concat(ids), persona, caption, width: vp.width, theme, hero: isHero, marketing_safe: hits.length === 0, unsafe_because: hits.slice(0, 4) };
    this.assets.push(asset);
    for (const id of asset.ids) this.features.get(id)?.assets.push(file);
    // Hero shots are kept in both themes: switch the page's theme in place (no reload, so the moment stays), shoot, switch back.
    if (isHero && !_flipped) {
      const other = theme === 'dark' ? 'light' : 'dark';
      const setTheme = async (t) => {
        await page.emulateMedia({ colorScheme: t }).catch(() => {});
        await page.evaluate((v) => { try { localStorage.setItem('deft-theme', v); } catch {} const c = document.documentElement.classList; c.remove('light', 'dark'); c.add(v); }, t).catch(() => {});
        await page.waitForTimeout(600);
      };
      await setTheme(other);
      await this.shot(page, { name, ids, persona, caption, fullPage, locator, hero: true, _flipped: true }).catch(() => {});
      await setTheme(theme);
    }
    await page.evaluate(() => { const b = document.getElementById('proof-caption'); if (b) b.style.display = ''; }).catch(() => {});
    return asset;
  }

  async video(rawPath, { name, ids = [], persona, caption, width, theme }) {
    if (!rawPath) return null;
    const file = `videos/${this.scene}-${slug(name)}.webm`;
    await rename(rawPath, path.join(this.out, file)).catch(async () => {});
    const size = await stat(path.join(this.out, file)).then((s) => s.size).catch(() => 0);
    const asset = { kind: 'video', file, scene: this.scene, ids: [].concat(ids), persona, caption, width, theme, bytes: size, marketing_safe: null };
    this.assets.push(asset);
    for (const id of asset.ids) this.features.get(id)?.assets.push(file);
    return asset;
  }

  async save() {
    const features = Object.fromEntries([...this.features.entries()].sort());
    const counts = {};
    for (const f of Object.values(features)) counts[f.status] = (counts[f.status] ?? 0) + 1;
    const summary = {
      ...this.meta, finished_at: new Date().toISOString(), counts,
      checks_passed: this.checks.filter((c) => c.pass).length, checks_failed: this.checks.filter((c) => !c.pass).length,
      launch_critical_failures: this.launchCritical, console_errors: this.consoleErrors.slice(0, 200), http_issues: this.httpIssues.slice(0, 400),
    };
    await writeFile(path.join(this.out, 'results.json'), JSON.stringify({ summary, features, checks: this.checks }, null, 2));
    await writeFile(path.join(this.out, 'manifest.json'), JSON.stringify({ licence_note: this.meta.avatar_licence, assets: this.assets }, null, 2));
    return summary;
  }
}

export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70);

// A caption bar for the story videos (the team video guide); screenshots hide it.
export const captionScript = (text) => {
  const paint = () => {
    if (window.top !== window || !document.body) return;
    let bar = document.getElementById('proof-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'proof-caption';
      bar.setAttribute('aria-hidden', 'true');
      bar.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:2147483647;max-width:min(860px,92vw);'
        + 'padding:10px 18px;border-radius:12px;background:rgba(15,23,42,.92);color:#fff;font:600 15px/1.4 Inter,system-ui,sans-serif;'
        + 'text-align:center;pointer-events:none;box-shadow:0 6px 24px rgba(0,0,0,.25)';
      document.body.appendChild(bar);
    }
    bar.textContent = text;
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', paint, { once: true });
  else paint();
};

// Moments kept in light and dark for marketing.
const HEROES = new Set(['launch-channel', 'launch-board', 'task-detail', 'inbox-mention', 'defty-answer', 'launch-plan-doc', 'pricing-formulas',
  'defty-made-tasks', 'approval-card', 'agent-suggestion', 'catch-up', 'standup-general', 'ci-hook-in-eng', 'calendar-week', 'huddle-video',
  'contacts-app', 'wiki-retro', 'defty-ci-summary', 'defty-go-no-go', 'knowledge-answer', 'defty-blockers', 'slash-expand']);

// One browser context per person: their saved session, their theme, their device, video on.
// Each browser context signs in on its own, so it has its own session: the app rotates its tokens as it runs,
// and sharing one session between the browser and the run's API calls would end it at the first reuse.
let LOGIN_PASSWORD = null;
export function freshBrowserSessions(password) { LOGIN_PASSWORD = password; }

export async function personaContext(browser, rec, { base, person, session, device = 'desktop', theme, video = true }) {
  const vp = VIEWPORTS[device];
  let tokens = { access: session?.access ?? null, refresh: session?.refresh ?? null };
  if (LOGIN_PASSWORD && session) {
    try {
      const s = new Session(base, { ...person, password: LOGIN_PASSWORD }, { otp: session.otp ?? null, userId: session.userId });
      await s.login();
      if (s.access) tokens = { access: s.access, refresh: s.refresh };
    } catch (e) { console.log(`browser sign-in for ${person.key ?? person.name} fell back to the saved session: ${String(e.message).slice(0, 120)}`); }
  }
  const context = await browser.newContext({
    ...vp, viewport: { width: vp.width, height: vp.height }, baseURL: base, ignoreHTTPSErrors: true,
    colorScheme: (theme ?? person.theme) === 'dark' ? 'dark' : 'light', locale: 'en-US', timezoneId: person.timezone,
    ...(video ? { recordVideo: { dir: path.join(rec.out, 'raw-video'), size: { width: vp.width, height: vp.height } } } : {}),
  });
  // Runs on every page load: set the tokens only once, so later loads keep the ones the app has rotated to.
  await context.addInitScript(({ access, refresh, theme: t }) => {
    try {
      if (!localStorage.getItem('proof-seeded')) {
        if (access) localStorage.setItem('deft-access-token', access);
        if (refresh) localStorage.setItem('deft-refresh-token', refresh);
        localStorage.setItem('deft-theme', t);
        localStorage.setItem('proof-seeded', '1');
      }
    } catch {}
  }, { ...tokens, theme: theme ?? person.theme });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') rec.consoleErrors.push({ scene: rec.scene, persona: person.key, text: m.text().slice(0, 300) }); });
  page.on('response', (r) => {
    const st = r.status();
    if (st !== 401 && st !== 403 && st !== 429 && st < 500) return;
    let p = '';
    try { p = new URL(r.url()).pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id'); } catch { return; }
    if (!p.startsWith('/api/')) return;
    rec.httpIssues.push({ at: new Date().toISOString().slice(11, 19), scene: rec.scene, persona: person.key, path: p, status: st });
  });
  page.setDefaultTimeout(20_000);
  return { context, page, device, theme: theme ?? person.theme };
}

// Close a persona's context and file its video under the scene.
export async function closeWithVideo(rec, ctx, { name, ids, persona, caption }) {
  const video = ctx.page.video();
  await ctx.context.close();
  const raw = video ? await video.path().catch(() => null) : null;
  const vp = VIEWPORTS[ctx.device];
  return rec.video(raw, { name, ids, persona, caption, width: vp.width, theme: ctx.theme });
}

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Show a caption in the video and hold so a viewer can read it.
export async function say(page, text, holdMs = 1800) {
  await page.evaluate(captionScript, text).catch(() => {});
  await pause(holdMs);
}

// Type like a person (visible in video), not a paste.
export async function typeSlow(locator, text, delay = 18) {
  await locator.click();
  await locator.pressSequentially(text, { delay });
}
