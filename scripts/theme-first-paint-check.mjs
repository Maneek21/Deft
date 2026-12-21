// The theme on the first paint, checked in Chromium against the production build (product-browser-smoke.mjs).
//
// The person's theme is in localStorage, which the server can't read. An inline script in <head> puts it on <html>
// before anything is painted (apps/web/src/lib/theme-first-paint.ts). These checks hold the page to that:
//
// 1. With every script FILE held back, what is on screen is the server's HTML, the stylesheet and that one inline
//    script. A person who chose light or dark sees that; on match system, or with nothing stored, the page is the
//    device's.
// 2. With scripts allowed, every frame from the first paint to the finished page is recorded: the sign-in page and
//    the full-page loader of the signed-in app are in the person's theme in every frame, and the class on <html>
//    never changes after the first paint (nothing flips when React mounts).
// 3. If the stored theme changes while the page is still loading its scripts (another tab), the page keeps the
//    theme it painted.
// 4. A signed-in person's highlight colour, named or their own, is on <html> from the first paint and stays. The
//    sign-in page and other public pages never show one.
//
// The production policy headers are in force, so a policy that blocked the inline script would fail check 1.

const THEME_KEY = 'deft-theme';
const HIGHLIGHT_KEY = 'deft-accent';
/** Every highlight colour; the list in packages/shared/src/appearance.ts. */
const HIGHLIGHTS = ['rose', 'orange', 'gold', 'moss', 'jade', 'teal', 'sky', 'blue', 'violet', 'plum', 'graphite'];
/** A colour of the person's own, as the browser keeps it: its HEX, five values for light and five for dark. */
const OWN = '#DC4D21 #CF481F #BA411C #F8E4DD #973517 #CF481F #CF481F #BA411C #341B13 #F4C8BA #F4C8BA';
const VIEWPORTS = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
];
/** What is stored, what the device prefers, and the theme the page must be drawn in. */
const CASES = [
  { stored: 'light', device: 'dark', theme: 'light' },
  { stored: 'dark', device: 'light', theme: 'dark' },
  { stored: 'system', device: 'light', theme: 'light' },
  { stored: null, device: 'dark', theme: 'dark' },
];

/** Relative luminance, 0 (black) to 1 (white), of a computed `rgb(...)` or `rgba(...)` colour. */
export function luminance(color) {
  const parts = String(color).match(/[\d.]+/g);
  if (!parts || parts.length < 3) throw new Error(`not a colour: ${color}`);
  if (parts.length >= 4 && Number(parts[3]) === 0) throw new Error(`a transparent colour says nothing about the theme: ${color}`);
  const [r, g, b] = parts.slice(0, 3).map((part) => {
    const channel = Number(part) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Whether a background colour is one of the theme's. Every light surface token is above 0.7 and every dark one
 * below 0.05 (app/globals.css), so the two can't be mistaken for each other.
 */
export function inTheme(color, theme) {
  const value = luminance(color);
  return theme === 'light' ? value > 0.6 : value < 0.1;
}

function mustBe(color, theme, what) {
  if (!inTheme(color, theme)) throw new Error(`${what}: background ${color} is not ${theme}`);
}

/**
 * Before any page script: the stored choices, and a recorder of every distinct frame. A frame is the page's
 * background, the class on <html>, and the background of the full-page loader while it is on the page. The highlight
 * on <html> is recorded beside it, each time it changes.
 */
function prepare(choices) {
  try {
    for (const [key, value] of choices) {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
  } catch { /* storage refused: the page then draws its default */ }
  window.__themeFrames = [];
  window.__themeAccents = [];
  const sample = () => {
    if (document.body) {
      const loader = document.querySelector('.skeleton')?.closest('.min-h-screen');
      const frame = [
        getComputedStyle(document.body).backgroundColor,
        document.documentElement.className,
        loader ? getComputedStyle(loader).backgroundColor : '-',
      ].join(' | ');
      if (window.__themeFrames.at(-1) !== frame) window.__themeFrames.push(frame);
      const accent = document.documentElement.getAttribute('data-accent') ?? '-';
      if (window.__themeAccents.at(-1) !== accent) window.__themeAccents.push(accent);
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}

/** The theme classes on <html>, and the backgrounds of the page and of the full-page loader if it is on the page. */
function read() {
  const loader = document.querySelector('.skeleton')?.closest('.min-h-screen') ?? null;
  return {
    classes: ['light', 'dark'].filter((name) => document.documentElement.classList.contains(name)),
    page: getComputedStyle(document.body).backgroundColor,
    loader: loader ? getComputedStyle(loader).backgroundColor : null,
    frames: window.__themeFrames ?? [],
    accents: window.__themeAccents ?? [],
    tint: getComputedStyle(document.documentElement).getPropertyValue('--hl-soft').trim(),
  };
}

/** Every recorded frame: the page, the loader where there was one, and the class on <html>, all in `theme`. */
export function checkFrames(frames, theme, what) {
  if (frames.length === 0) throw new Error(`${what}: no frame was recorded`);
  for (const frame of frames) {
    const [color, classes, loader] = frame.split(' | ');
    mustBe(color, theme, `${what}, frame "${frame}"`);
    if (loader !== '-') mustBe(loader, theme, `${what}, the loader in frame "${frame}"`);
    if (classes.split(/\s+/).filter((name) => name === 'light' || name === 'dark').join() !== theme) {
      throw new Error(`${what}: a frame had the class "${classes}" on <html>, expected ${theme}`);
    }
  }
}

/**
 * The app has hydrated: `Providers` sets this attribute in an effect (apps/web/src/app/providers.tsx), after
 * ThemeProvider's layout effect has run. The sign-in form is already in the server's HTML, so waiting for the
 * form alone could sample the page before React had mounted, and a flip on mount would go unseen.
 */
const hydrated = (page) => page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'), undefined, { timeout: 30_000 });

/** The first frame is recorded on the first animation frame with a <body>, which the load event does not wait for. */
const firstFrame = (page) => page.waitForFunction(() => (window.__themeFrames?.length ?? 0) > 0, undefined, { timeout: 30_000 });

/**
 * A new browser context on a device preferring `device`, with `stored` and `accent` in localStorage before any page
 * script. `scripts`: 'abort' never lets a script file load; 'gate' holds every script file until the `release`
 * handed to `run` is called; undefined lets them load.
 */
async function withPage(browser, { viewport, device, stored, accent = null, storageState, scripts }, run) {
  const context = await browser.newContext({ viewport, storageState, colorScheme: device });
  try {
    await context.addInitScript(prepare, [[THEME_KEY, stored], [HIGHLIGHT_KEY, accent]]);
    let release = () => undefined;
    if (scripts === 'abort') {
      await context.route('**/*', (route) => (route.request().resourceType() === 'script' ? route.abort() : route.continue()));
    } else if (scripts === 'gate') {
      const gate = new Promise((resolve) => { release = resolve; });
      await context.route('**/*', async (route) => {
        if (route.request().resourceType() === 'script') await gate;
        await route.continue().catch(() => undefined);
      });
    }
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(`uncaught: ${error.message}`));
    page.on('console', (message) => {
      // A refused inline script, or React saying the server's HTML and the first client render differ.
      if (message.type() === 'error' && /refused to execute inline script|hydrat|Minified React error/i.test(message.text())) errors.push(message.text());
    });
    const result = await run(page, context, release);
    if (errors.length > 0) throw new Error(`the page reported: ${errors.join(' | ')}`);
    return result;
  } finally {
    await context.close();
  }
}

/**
 * Runs every check and returns one line per check for the smoke's report. `signedIn` is the storage state of a
 * signed-in person (context.storageState()), for the loader of the signed-in app.
 */
export async function checkThemeFirstPaint(browser, webUrl, signedIn) {
  const lines = [];
  for (const { name, viewport } of VIEWPORTS) {
    for (const { stored, device, theme } of CASES) {
      const label = `${name}, ${stored === null ? 'nothing stored' : `${stored} stored`}, ${device} device`;
      const other = theme === 'light' ? 'dark' : 'light';

      // 1. Script files held back: the server's HTML, the stylesheet and the inline script.
      for (const [path, state] of [['/login', undefined], ['/dashboard', signedIn]]) {
        const first = await withPage(browser, { viewport, device, stored, storageState: state, scripts: 'abort' }, async (page) => {
          await page.goto(`${webUrl}${path}`, { waitUntil: 'load' });
          await firstFrame(page);
          return page.evaluate(read);
        });
        const what = `${path} before any script file (${label})`;
        if (first.classes.join() !== theme) throw new Error(`${what}: <html> has the class "${first.classes.join(' ')}", expected ${theme}`);
        mustBe(first.page, theme, what);
        if (first.loader) mustBe(first.loader, theme, `${what}, the loader`);
        checkFrames(first.frames, theme, what);
      }

      // 2a. The sign-in page, scripts allowed, from the first paint to the form.
      const login = await withPage(browser, { viewport, device, stored }, async (page) => {
        await page.goto(`${webUrl}/login`, { waitUntil: 'domcontentloaded' });
        await page.locator('#login-email').waitFor({ state: 'visible', timeout: 30_000 });
        await hydrated(page);
        await page.waitForTimeout(500);
        const card = await page.locator('#login-email').evaluate((input) => {
          let node = input.parentElement;
          while (node && node !== document.body) {
            const color = getComputedStyle(node).backgroundColor;
            if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color;
            node = node.parentElement;
          }
          return null;
        });
        return { ...(await page.evaluate(read)), card };
      });
      checkFrames(login.frames, theme, `/login through to the form (${label})`);
      if (login.card) mustBe(login.card, theme, `/login, the sign-in card (${label})`);

      // 2b. The full-page loader of the signed-in app, held on screen by a slow answer to "who am I".
      const loader = await withPage(browser, { viewport, device, stored, storageState: signedIn }, async (page, context) => {
        let answer;
        const held = new Promise((resolve) => { answer = resolve; });
        await context.route('**/api/auth/me*', async (route) => {
          await held;
          await route.continue();
        });
        await page.goto(`${webUrl}/dashboard`, { waitUntil: 'domcontentloaded' });
        // Hydrated: the loader is React's, not only the server's HTML.
        await page.waitForFunction(() => {
          const root = document.querySelector('.skeleton')?.closest('.min-h-screen');
          return Boolean(root && Object.keys(root).some((key) => key.startsWith('__reactFiber')));
        }, undefined, { timeout: 30_000 });
        await page.waitForTimeout(500);
        const during = await page.evaluate(read);
        answer();
        await page.locator('main').first().waitFor({ state: 'visible', timeout: 30_000 });
        await page.waitForTimeout(300);
        return { during, after: await page.evaluate(read) };
      });
      if (!loader.during.loader) throw new Error(`/dashboard (${label}): the loader was not on screen`);
      mustBe(loader.during.loader, theme, `/dashboard, the loader (${label})`);
      if (!loader.after.frames.some((frame) => !frame.endsWith(' | -'))) throw new Error(`/dashboard (${label}): no recorded frame held the loader`);
      checkFrames(loader.after.frames, theme, `/dashboard from the first paint, through the loader, to the app (${label})`);

      // 3. Another tab stores the other theme while this page is still loading its scripts. The page keeps the
      //    theme it painted: mounting must not read the store again and change what is on screen.
      const kept = await withPage(browser, { viewport, device, stored, scripts: 'gate' }, async (page, _context, release) => {
        await page.goto(`${webUrl}/login`, { waitUntil: 'commit' });
        await firstFrame(page);
        await page.evaluate(([key, value]) => localStorage.setItem(key, value), [THEME_KEY, other]);
        release();
        await page.locator('#login-email').waitFor({ state: 'visible', timeout: 30_000 });
        await hydrated(page);
        await page.waitForTimeout(500);
        return page.evaluate(read);
      });
      checkFrames(kept.frames, theme, `/login while the stored theme changed to ${other} during the load (${label})`);

      lines.push(`${label}: ${theme} from the first paint on /login and on the app loader; unchanged by a store change during the load`);
    }
  }
  lines.push(...await checkHighlight(browser, webUrl, signedIn));
  return lines;
}

/** The highlight on <html> in every recorded frame is `expected` ('-' for none). */
function mustKeepAccent(read, expected, what) {
  if (read.accents.join() !== expected) {
    throw new Error(`${what}: the highlight on <html> was "${read.accents.join(' then ')}", expected ${expected}`);
  }
}

async function checkHighlight(browser, webUrl, signedIn) {
  const { viewport } = VIEWPORTS[0];
  const lines = [];
  const load = async (path, options) => withPage(browser, { viewport, device: 'dark', stored: null, ...options }, async (page) => {
    await page.goto(`${webUrl}${path}`, { waitUntil: 'load' });
    if (options.scripts !== 'abort') {
      await hydrated(page);
      await page.waitForTimeout(500);
    }
    await firstFrame(page);
    return page.evaluate(read);
  });

  for (const accent of HIGHLIGHTS) {
    for (const scripts of ['abort', undefined]) {
      const shown = await load('/dashboard', { accent, storageState: signedIn, scripts });
      mustKeepAccent(shown, accent, `/dashboard signed in, ${accent}, ${scripts ? 'before any script file' : 'loaded'}`);
    }
  }
  lines.push(`signed in: each of ${HIGHLIGHTS.join(', ')} from the first paint on /dashboard`);

  const [own, , , lightTint, , , , , darkTint] = OWN.split(' ');
  for (const [stored, device, tint] of [['light', 'dark', lightTint], ['dark', 'light', darkTint], ['system', 'light', lightTint], ['system', 'dark', darkTint]]) {
    for (const scripts of ['abort', undefined]) {
      const shown = await load('/dashboard', { accent: OWN, storageState: signedIn, scripts, stored, device });
      const what = `/dashboard signed in, ${own}, ${stored} stored, ${device} device, ${scripts ? 'before any script file' : 'loaded'}`;
      mustKeepAccent(shown, own, what);
      if (shown.tint !== tint) throw new Error(`${what}: the tint is "${shown.tint}", expected ${tint}`);
    }
  }
  lines.push(`signed in: ${own}, a colour of one's own, from the first paint on /dashboard in light, dark and match system`);

  for (const accent of ['moss', OWN]) {
    for (const [path, state, who] of [['/login', undefined, 'signed out'], ['/license', signedIn, 'signed in']]) {
      for (const scripts of ['abort', undefined]) {
        const shown = await load(path, { accent, storageState: state, scripts });
        mustKeepAccent(shown, '-', `${path} ${who} with ${accent.split(' ')[0]} stored, ${scripts ? 'before any script file' : 'loaded'}`);
      }
    }
  }
  lines.push('a stored highlight is not shown on /login or, signed in, on /license');
  return lines;
}
