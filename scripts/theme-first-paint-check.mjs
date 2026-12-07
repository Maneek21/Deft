// The theme on the first paint, checked in Chromium against the production build (product-browser-smoke.mjs).
//
// The person's theme is in localStorage, which the server can't read. An inline script in <head> puts it on <html>
// before anything is painted (apps/web/src/lib/theme-first-paint.ts). These checks hold the page to that:
//
// 1. With every script FILE held back, what is on screen is the server's HTML, the stylesheet and that one inline
//    script. A person who chose light sees a light page; with nothing stored, a dark one.
// 2. With scripts allowed, every frame from the first paint to the finished page is recorded: the sign-in page and
//    the full-page loader of the signed-in app are in the person's theme in every frame, and the class on <html>
//    never changes after the first paint (nothing flips when React mounts).
//
// The production policy headers are in force, so a policy that blocked the inline script would fail check 1.

const THEME_KEY = 'deft-theme';
const VIEWPORTS = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
];
/** What is stored, and the theme the page must be drawn in. */
const CASES = [
  { stored: 'light', theme: 'light' },
  { stored: 'dark', theme: 'dark' },
  { stored: null, theme: 'dark' },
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

/** Before any page script: the stored choice, and a recorder of every distinct frame (page background + class on <html>). */
function prepare([key, stored]) {
  try {
    if (stored === null) localStorage.removeItem(key);
    else localStorage.setItem(key, stored);
  } catch { /* storage refused: the page then draws its default */ }
  window.__themeFrames = [];
  const sample = () => {
    if (document.body) {
      const frame = `${getComputedStyle(document.body).backgroundColor} | ${document.documentElement.className}`;
      if (window.__themeFrames.at(-1) !== frame) window.__themeFrames.push(frame);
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
  };
}

function checkFrames(frames, theme, what) {
  if (frames.length === 0) throw new Error(`${what}: no frame was recorded`);
  for (const frame of frames) {
    const [color, classes] = frame.split(' | ');
    mustBe(color, theme, `${what}, frame "${frame}"`);
    if (classes.split(/\s+/).filter((name) => name === 'light' || name === 'dark').join() !== theme) {
      throw new Error(`${what}: a frame had the class "${classes}" on <html>, expected ${theme}`);
    }
  }
}

async function withPage(browser, { viewport, stored, storageState, holdScripts }, run) {
  const context = await browser.newContext({ viewport, storageState });
  try {
    await context.addInitScript(prepare, [THEME_KEY, stored]);
    if (holdScripts) {
      await context.route('**/*', (route) => (route.request().resourceType() === 'script' ? route.abort() : route.continue()));
    }
    const page = await context.newPage();
    const refused = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /refused to execute inline script/i.test(message.text())) refused.push(message.text());
    });
    const result = await run(page, context);
    if (refused.length > 0) throw new Error(`the page policy refused an inline script: ${refused.join(' | ')}`);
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
    for (const { stored, theme } of CASES) {
      const label = `${name}, ${stored === null ? 'nothing stored' : `${stored} stored`}`;

      // 1. Script files held back: the server's HTML, the stylesheet and the inline script.
      for (const [path, state] of [['/login', undefined], ['/dashboard', signedIn]]) {
        const first = await withPage(browser, { viewport, stored, storageState: state, holdScripts: true }, async (page) => {
          await page.goto(`${webUrl}${path}`, { waitUntil: 'load' });
          return page.evaluate(read);
        });
        const what = `${path} before any script file (${label})`;
        if (first.classes.join() !== theme) throw new Error(`${what}: <html> has the class "${first.classes.join(' ')}", expected ${theme}`);
        mustBe(first.page, theme, what);
        if (first.loader) mustBe(first.loader, theme, `${what}, the loader`);
        checkFrames(first.frames, theme, what);
      }

      // 2a. The sign-in page, scripts allowed, from the first paint to the form.
      const login = await withPage(browser, { viewport, stored, holdScripts: false }, async (page) => {
        await page.goto(`${webUrl}/login`, { waitUntil: 'domcontentloaded' });
        await page.locator('#login-email').waitFor({ state: 'visible', timeout: 30_000 });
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
      const loader = await withPage(browser, { viewport, stored, storageState: signedIn, holdScripts: false }, async (page, context) => {
        let release;
        const held = new Promise((resolve) => { release = resolve; });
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
        release();
        await page.locator('main').first().waitFor({ state: 'visible', timeout: 30_000 });
        await page.waitForTimeout(300);
        return { during, after: await page.evaluate(read) };
      });
      if (!loader.during.loader) throw new Error(`/dashboard (${label}): the loader was not on screen`);
      mustBe(loader.during.loader, theme, `/dashboard, the loader (${label})`);
      checkFrames(loader.after.frames, theme, `/dashboard from the first paint, through the loader, to the app (${label})`);

      lines.push(`${label}: ${theme} from the first paint on /login and on the app loader`);
    }
  }
  return lines;
}
