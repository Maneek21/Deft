// What a story gets: people at screens, steps, checks, photos, videos, the fake hosting service's mail and the clock.
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { connection, copied, copy, fileName, openSeat, settle, stillPhoto } from './browser.mjs';
import { LARGEST_BYTES, LONGEST_S, SHORTEST_S, edit, record, secondsOf } from './film.mjs';
import { ENGINE, WEB, Session, plain, sleep, slug, until } from './lib.mjs';

const BEFORE_STEP_MS = 2_000;
const HOLD_MS = 1_500;
const number = (n) => String(n).padStart(2, '0');
const name = (value) => { if (!/^[a-z_]+$/.test(value)) throw new Error(`Not a table or column: ${value}`); return `"${value}"`; };

export function createContext({ result, folder, work, install, sessions, company, expect, browsers, expected, web = WEB }) {
  const [quick, slow] = browsers;
  const seats = new Set();
  let inSetup = true;
  let film = null;
  let step = null;
  let steps = 0;
  let last = null;
  const where = () => [film?.name, step && `step ${step.number}`].filter(Boolean).join(', ') || last?.label || 'before the first step';
  const seatOf = (page) => { const seat = [...seats].find((entry) => entry.page === page); if (!seat) throw new Error('This page was not opened by open(), visitor() or video(), or it is closed'); return seat; };

  const save = async (check, screens) => {
    mkdirSync(path.join(folder, 'failures'), { recursive: true });
    check.pictures = [];
    for (const seat of screens) {
      const file = `failures/${number(result.checks.indexOf(check) + 1)}-${slug(seat.label)}.png`;
      if (await seat.page.screenshot({ path: path.join(folder, file) }).then(() => true, () => false)) check.pictures.push(file);
    }
  };
  const pictureOfFailure = (check) => save(check, film ? film.seats : last && seats.has(last) ? [last] : [...seats].slice(-1));

  /** One named check. A failed one is listed with a picture, and the story goes on. */
  async function check(what, run) {
    const entry = { what, pass: true, ...(film ? { video: film.name } : {}), ...(step ? { step: `${step.number}. ${step.text}` } : {}) };
    if (step) step.checks += 1;
    result.checks.push(entry);
    try {
      if (await run() === false) throw new Error('It is not true');
    } catch (error) {
      entry.pass = false;
      entry.detail = plain(error).split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 5).join(' ').slice(0, 500);
      await pictureOfFailure(entry);
    }
    console.log(`${entry.pass ? 'PASS' : 'FAIL'} ${what}${entry.pass ? '' : ` (${entry.detail})`}`);
    return entry.pass;
  }
  /** A check that this browser cannot make for a reason outside Deft. It is listed by name, with the reason. */
  const skip = (what, reason) => {
    if (ENGINE === 'chromium') throw new Error('Nothing is skipped in Chromium');
    if (step) step.checks += 1;
    result.skipped.push({ what, reason });
    console.log(`SKIP ${what} (${reason})`);
  };
  const endStep = async () => {
    const ended = step;
    step = null;
    if (ended && !ended.checks) await check(`Step ${ended.number} is followed by a check: ${ended.text}`, () => false);
  };
  const noProblems = async (seat) => {
    const found = seat.problems.splice(0).filter(({ text, excused }) => !excused?.() && !expected.some((pattern) => (pattern instanceof RegExp ? pattern.test(text) : text.includes(pattern))));
    const lines = [...new Set(found.map(({ text, where: place }) => `${text} [${place}]`))];
    await check(`No errors in the browser: ${seat.label}${film ? `, ${film.name}` : ''}`, () => { if (lines.length) throw new Error(lines.slice(0, 6).join('; ')); });
  };

  /** A sign-in of its own for each screen, as two browsers of the same person have. */
  async function signIn(key) {
    if (!sessions[key]) throw new Error(`There is no "${key}". There is: ${Object.keys(sessions).join(', ')}`);
    const session = new Session(sessions[key].person);
    // A code works once; a second sign-in within the same half minute would otherwise have to wait for the next one.
    return session.login((person) => install.query('UPDATE user_two_step SET last_used_step = 0 WHERE user_id = $1', [person.id]));
  }
  async function seat(browser, key, { theme = 'light', phone = false, name: called } = {}, video = false) {
    const visitor = key === 'visitor';
    const session = visitor ? null : await signIn(key);
    const person = company.people[key];
    const who = called ? called : visitor ? 'Visitor, not signed in' : `${person.name}, ${key === 'outsider' ? company.otherName : person.role}`;
    const made = await openSeat(browser, { label: `${who}${phone ? ', phone' : ''}${theme === 'dark' ? ', dark' : ''}`, session, theme, phone, video, where, web });
    seats.add(made);
    last = made;
    return made;
  }
  const close = async (entry) => { await entry.context.close(); seats.delete(entry); };

  const ctx = {
    company, expect, until, sleep, web, check, skip, engine: ENGINE, copied, copy, connection, fileName,
    open: async (person, options) => (await seat(quick, person, options)).page,
    visitor: async (options) => (await seat(quick, 'visitor', options)).page,
    api: async (person, method, address, body) => {
      if (!sessions[person]) throw new Error(`There is no "${person}"`);
      return sessions[person].call(method, address, body);
    },
    seen: (page, text) => page.getByText(text).filter({ visible: true }).first().waitFor({ state: 'visible' }),

    /** Types month, day and year into the date field that has the focus. Safari does not go on to the next part by itself. */
    async typeDate(page, digits, delay) {
      const parts = ENGINE === 'webkit' ? [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4)] : [digits];
      for (const [n, part] of parts.entries()) {
        if (n) await page.keyboard.press('ArrowRight');
        await page.keyboard.type(part, { delay });
      }
    },

    /** Drags with the mouse in small moves, from the middle of one element to `at` inside another. */
    async drag(page, from, to, at) {
      const [a, b] = [await from.boundingBox(), await to.boundingBox()];
      if (!a || !b) throw new Error('Nothing to drag, or nowhere to drag it');
      const start = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x + 12, start.y + 8, { steps: 4 });
      await page.mouse.move(b.x + (at?.x ?? b.width / 2), b.y + (at?.y ?? b.height / 2), { steps: 30 });
      await page.mouse.up();
    },

    async step(page, text) {
      last = seatOf(page);
      await endStep();
      if (film) {
        // Nothing changes until the page is still, then what the step before led to stays for a moment.
        await Promise.all(film.seats.map((entry) => settle(entry)));
        if (film.captions.length) await sleep(HOLD_MS);
      }
      steps += 1;
      step = { number: steps, text, checks: 0 };
      console.log(`  ${steps}. ${text}`);
      if (film) {
        film.captions.push({ at: Date.now(), text: `${steps}. ${text}` });
        await sleep(BEFORE_STEP_MS);
      }
    },

    async photo(page, title, options) {
      const entry = seatOf(page);
      last = entry;
      const screen = entry.phone ? 'phone' : entry.theme;
      const file = `photos/${number(result.photos.length + 1)}-${slug(title)}--${screen}.png`;
      await check(`Photo: ${title}, ${entry.label}`, async () => {
        const picture = await stillPhoto(entry, options);
        mkdirSync(path.join(folder, 'photos'), { recursive: true });
        writeFileSync(path.join(folder, file), picture);
        result.photos.push({ title, screen: entry.phone ? 'phone' : `desktop, ${entry.theme}`, who: entry.label.replace(/, (phone|dark)$/, ''), file });
      });
    },

    async video(title, people, run) {
      if (film) throw new Error('A video cannot start inside another one');
      await endStep();
      steps = 0;
      const own = { name: title, seats: [], captions: [] };
      const raw = path.join(work, `film-${result.videos.length + 1}`);
      const tapes = [];
      const file = `videos/${number(result.videos.length + 1)}-${slug(title)}.mp4`;
      console.log(`Video: ${title}`);
      try {
        for (const who of people) {
          const { person, ...options } = typeof who === 'string' ? { person: who } : who;
          own.seats.push(await seat(slow, person, options, true));
        }
        film = own;
        for (const [n, entry] of own.seats.entries()) tapes.push(await record(entry, path.join(raw, String(n))));
        // A step outside a check that fails is a failed check too; the film is kept to show where it stopped.
        await run(...own.seats.map((entry) => entry.page)).catch((error) => check('Every step can be done', () => { throw error; }));
        await endStep();
        await Promise.all(own.seats.map((entry) => settle(entry))).catch((error) => check('The end of the video is still', () => { throw error; }));
        await sleep(HOLD_MS);
        const end = Date.now();
        await Promise.all(tapes.map((tape) => tape.stop()));
        for (const entry of own.seats) await noProblems(entry);
        await check(`Video: ${title}`, async () => {
          if (!own.captions.length) throw new Error('The video has no step');
          mkdirSync(path.join(folder, 'videos'), { recursive: true });
          const out = path.join(folder, file);
          await edit({ screens: own.seats.map((entry, n) => ({ seat: entry, frames: tapes[n].frames })), captions: own.captions, start: own.captions[0].at, end, browser: quick, folder: raw, out });
          const seconds = secondsOf(out);
          const bytes = statSync(out).size;
          result.videos.push({ title, file, seconds: Math.round(seconds), bytes, steps: own.captions.map((caption) => ({ text: caption.text, second: Math.round((caption.at - own.captions[0].at) / 1_000) })) });
          if (seconds < SHORTEST_S || seconds > LONGEST_S) throw new Error(`The video is ${seconds.toFixed(1)} s long; it must be ${SHORTEST_S} to ${LONGEST_S} s`);
          if (bytes >= LARGEST_BYTES) throw new Error(`The video is ${(bytes / 1e6).toFixed(1)} MB; it must be under 10 MB`);
        });
      } finally {
        film = null;
        step = null;
        steps = 0;
        for (const entry of own.seats) await close(entry);
      }
    },

    async mail() {
      if (!install.askHosting) throw new Error('mail() needs hosted: true');
      return install.askHosting('mails');
    },
    /** A stand-in for the person's mail app: empty without a mail, otherwise with one button that opens `link`. */
    async mailApp(page, mail, { subject = '', link = '', button = 'Open the link' } = {}) {
      const text = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
      await page.setContent(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Mail</title>
        <style>body{margin:0;font:16px/1.5 system-ui,'Liberation Sans',sans-serif;background:#f3f4f6;color:#111827}header{padding:16px;background:#fff;border-bottom:1px solid #d1d5db;font-weight:600}main{margin:16px;padding:16px;background:#fff;border:1px solid #d1d5db;border-radius:8px;overflow-wrap:anywhere}small{color:#4b5563}a{display:block;margin-top:16px;padding:12px;border-radius:8px;background:#111827;color:#fff;text-align:center;text-decoration:none}</style>
        <header>Mail<br><small>Stand-in for a mail app</small></header>
        <main>${mail ? `<small>To: ${text(mail.to)}</small><h1 style="font-size:20px;margin:8px 0 0">${text(subject)}</h1><a href="${text(link)}">${text(button)}</a>` : 'No new mail'}</main></html>`);
    },

    clock: {
      /** Makes one row due now: its time column, and the waiting jobs that name the row. */
      async due(table, id, column) {
        const rows = await install.query(`UPDATE ${name(table)} SET ${name(column)} = (now() at time zone 'utc') - interval '1 second' WHERE id = $1 RETURNING id`, [id]);
        if (!rows.length) throw new Error(`No row in ${table} with this id`);
        await install.query(`UPDATE job_queue SET run_at = now() at time zone 'utc' WHERE status = 'pending' AND position($1 in data::text) > 0`, [id]);
      },
      /** Moves one row's time columns this far into the past. */
      async back(table, id, columns, { days = 0, hours = 0, minutes = 0 }) {
        const set = [columns].flat().map((column) => `${name(column)} = ${name(column)} - make_interval(days => $2, hours => $3, mins => $4)`).join(', ');
        const rows = await install.query(`UPDATE ${name(table)} SET ${set} WHERE id = $1 RETURNING id`, [id, days, hours, minutes]);
        if (!rows.length) throw new Error(`No row in ${table} with this id`);
      },
      /** Runs a waiting background job now, by its name in the job_queue table. */
      async run(job) {
        const rows = await install.query(`UPDATE job_queue SET run_at = now() at time zone 'utc' WHERE status = 'pending' AND name = $1 RETURNING id`, [job]);
        if (!rows.length) throw new Error(`No waiting job named ${job}`);
        await until(async () => !(await install.query(`SELECT 1 FROM job_queue WHERE id = ANY($1) AND status IN ('pending', 'running')`, [rows.map((row) => row.id)])).length, `the job ${job} ends`, 30_000);
      },
    },
    /** Straight to the database, for what setup cannot reach through the API. */
    async db(sql, values) {
      if (!inSetup) throw new Error('db() works in setup only; a story acts as its people do');
      return install.query(sql, values);
    },
    /** Looks into the database at any time, to compare it with a page. It cannot change anything. */
    look: async (sql, values) => install.read(sql, values),
  };

  return {
    ctx,
    setupIsDone: () => { inSetup = false; },
    pictureOfFailure,
    /** What went wrong in the browser on every page that is still open. Also asked when a story stops half way. */
    async closeAll() { for (const entry of [...seats]) { await noProblems(entry); await close(entry); } },
    async finish() {
      await endStep();
      await this.closeAll();
      if (install.askHosting) await check('The hosting service got only well-formed requests', async () => { const wrong = await install.askHosting('problems'); if (wrong.length) throw new Error(wrong.join(', ')); });
      await check('There are photos on a light desktop, a dark desktop and a phone', () => ['desktop, light', 'desktop, dark', 'phone'].every((screen) => result.photos.some((photo) => photo.screen === screen)));
      await check('There is a video', () => result.videos.length > 0);
    },
  };
}
