// The videos: short stories, each with what must be true at its end. Where two people take part, both screens
// are recorded and put next to each other.
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { clean, launch, open, readSeed, Report, seen, slug } from './browser.mjs';
import { Session, option, picture, sleep, until } from './lib.mjs';

const out = option('out');
const only = option('only', '');
const seed = readSeed(out);
const report = new Report(out, 'videos');
const { tilda, omar, june } = seed.people;
const SIZE = { width: 1280, height: 800 };
const raw = path.join(out, 'raw');
mkdirSync(raw, { recursive: true });
const api = { tilda: await new Session({ ...tilda }).login(), omar: await new Session({ ...omar }).login(), june: await new Session({ ...june }).login() };

const say = async (seats, text) => {
  await Promise.all(seats.map((seat) => seat.page.evaluate((words) => {
    let bar = document.getElementById('evidence-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'evidence-caption';
      bar.setAttribute('aria-hidden', 'true');
      bar.style.cssText = 'position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:2147483647;padding:6px 14px;border-radius:8px;background:#111827;color:#fff;font:600 14px system-ui;pointer-events:none';
      document.body.append(bar);
    }
    bar.textContent = words;
  }, `${seat.person.name}: ${text}`).catch(() => {})));
  await sleep(700);
};
/** A step a person waits for, with its time in the numbers. */
const timed = async (name, run) => {
  const start = performance.now();
  await run();
  report.pages.push({ name, moment: Math.round(performance.now() - start) });
};
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' }).filter({ visible: true }).first();
const composer = (page) => page.locator('.deft-composer-editor').last();
const inChat = (page, text) => page.locator('[data-message-id]').filter({ hasText: text }).last();
const roomLink = (page, name) => page.locator('aside, nav').getByText(name, { exact: true }).filter({ visible: true }).first();
const send = async (seat, text) => {
  await composer(seat.page).click();
  await seat.page.keyboard.type(text, { delay: 12 });
  await seat.page.keyboard.press('Enter');
};
const messagesOf = async (page) => (await page.locator('[data-message-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-message-id')))).slice(-6);
const sameMessages = (a, b) => until(async () => {
  const [left, right] = await Promise.all([messagesOf(a.page), messagesOf(b.page)]);
  return left.length > 0 && JSON.stringify(left) === JSON.stringify(right);
}, 'both people see the same last messages in the same order');
const lastRead = async (who, space) => {
  const { receipts } = await api[who].get(`/api/messages/${space}/read-receipts`);
  return Date.parse(receipts.find((row) => row.user_id === seed.people[who].id)?.last_read_at ?? 0);
};

const STORIES = [
  { name: 'Sign in to first message', seats: [[tilda, '/login', { signedIn: false }]], run: async (check, [one]) => {
    const { page } = one;
    await page.locator('html[data-deft-browser-features]').waitFor({ state: 'attached' });
    await say([one], 'sign in');
    await page.locator('#login-email').fill(tilda.email);
    await page.locator('#login-password').fill(tilda.password);
    await check('Home shows after signing in', () => timed('Sign in, until Home shows', async () => { await button(page, 'Sign in').click(); await seen(page, 'Needs you'); }));
    await say([one], 'open the general room');
    await page.getByRole('link', { name: /^Chat/ }).filter({ visible: true }).first().click();
    await roomLink(page, 'general').click();
    await inChat(page, 'Hello #general').waitFor();
    await say([one], 'send the first message');
    await check('The first message shows once', async () => {
      await send(one, 'Good morning, everyone.');
      await inChat(page, 'Good morning, everyone.').waitFor();
      await until(async () => (JSON.stringify(await api.omar.get(`/api/messages/${seed.spaces.general}`)).match(/Good morning, everyone\./g) ?? []).length === 1, 'the message is stored once');
      if (await page.locator('[data-message-id]').filter({ hasText: 'Good morning, everyone.' }).count() !== 1) throw new Error('the message shows more than once');
    });
  } },
  { name: 'Switching between five rooms and back', seats: [[tilda, `/chat?space=${seed.spaces.general}`]], run: async (check, [one]) => {
    const last = { launch: 'Clear. I will take the posters.', design: 'the icons are exported.', support: 'can you confirm the refund wording?', random: 'Hello #random', general: 'Hello #general' };
    for (const round of ['first time', 'back again']) {
      for (const [name, text] of Object.entries(last)) {
        await say([one], `${name}, ${round}`);
        await check(`${name} shows its last messages, ${round}`, () => timed(`Switch to ${name}, ${round}`, async () => { await roomLink(one.page, name).click(); await inChat(one.page, text).waitFor(); }));
      }
    }
  } },
  { name: 'Two people chatting, read marks and badges', seats: [[tilda, `/chat?space=${seed.spaces.random}`], [omar, `/chat?space=${seed.spaces.general}`]], run: async (check, [one, two]) => {
    await say([one, two], 'each in another room');
    // An older message of this chat may still have its row in the list: cleared first, so that the next one is new there.
    for (const item of (await api.tilda.get('/api/attention?lane=needs_you&state=open&limit=100')).items) {
      if (item.source_type === 'message' && item.link?.includes(seed.spaces.dm)) await api.tilda.post(`/api/attention/${item.id}/resolve`);
    }
    await sleep(1_500);
    const before = Date.now();
    const badge = one.page.locator('aside, nav').locator('a, button').filter({ hasText: 'Omar Reyes' }).filter({ visible: true }).first();
    const bell = one.page.getByRole('link', { name: /^Notifications/ }).filter({ visible: true }).first();
    const waiting = await bell.innerText();
    await roomLink(two.page, 'Tilda Voss').click();
    await inChat(two.page, 'I put the scan in the drive.').waitFor();
    await say([one, two], 'a direct message arrives');
    await check('The Notifications badge counts up without a reload', () => timed("Direct message sent, until the other person's Notifications badge counts it", async () => {
      await send(two, 'Can we use the side entrance?');
      await until(async () => /\d/.test(await bell.innerText()) && await bell.innerText() !== waiting, 'the badge changes');
    }));
    await sleep(1_500);
    report.fact('Unread count next to Omar after his message, without a reload', (await badge.innerText()).replace(/\D/g, '') || 'none');
    await say([one], 'open it');
    await roomLink(one.page, 'Omar Reyes').click();
    await check('Opening it clears the badge and marks it read', async () => {
      await inChat(one.page, 'Can we use the side entrance?').waitFor();
      await until(async () => !/\d/.test(await badge.innerText()), 'the unread count is gone');
      await until(async () => await lastRead('tilda', seed.spaces.dm) >= before, 'the server has the room as read');
    });
    for (const [who, text] of [[one, 'Yes, it is free all day.'], [two, 'Great, I will tell the band.'], [one, 'Thank you!']]) {
      const other = who === one ? two : one;
      await check(`${other.person.name} sees "${text}"`, () => timed(`Message to the other person's screen: ${text}`, async () => { await send(who, text); await inChat(other.page, text).waitFor(); }));
      await sleep(500);
    }
    await check('Both people see the same conversation', () => sameMessages(one, two));
  } },
  { name: 'Dragging a task while the other person watches', seats: [[tilda, `/tasks?project=${seed.project}`], [omar, `/tasks?project=${seed.project}`]], run: async (check, [one, two]) => {
    const column = (page, id) => page.locator(`[data-column="${id}"]`).filter({ visible: true }).first();
    const card = column(one.page, 'todo').getByText('Print the posters');
    await card.waitFor();
    await column(two.page, 'todo').getByText('Print the posters').waitFor();
    await say([one, two], 'Print the posters goes to In Progress');
    await card.hover();
    const handle = column(one.page, 'todo').locator('div').filter({ has: one.page.getByRole('button', { name: /^Open SPR-2:/ }) }).last().getByRole('button', { name: 'Drag to move task' });
    const from = await handle.boundingBox();
    const to = await column(one.page, 'in_progress').boundingBox();
    const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
    await one.page.mouse.move(start.x, start.y);
    await one.page.mouse.down();
    await one.page.mouse.move(start.x + 20, start.y + 12, { steps: 5 });
    await one.page.mouse.move(to.x + to.width / 2, to.y + 140, { steps: 25 });
    await sleep(300);
    await check('The card moves on both screens', () => timed("Dropped card, until the other person's board shows it", async () => {
      await one.page.mouse.up();
      await column(one.page, 'in_progress').getByText('Print the posters').waitFor();
      await column(two.page, 'in_progress').getByText('Print the posters').waitFor();
    }));
    await check('Both boards and the server agree', async () => {
      const titles = (seat) => Promise.all(['backlog', 'todo', 'in_progress', 'in_review', 'done'].map((id) => column(seat.page, id).getByRole('button', { name: /^Open SPR-/ }).evaluateAll((cards) => cards.map((node) => node.getAttribute('aria-label')))));
      await until(async () => JSON.stringify(await titles(one)) === JSON.stringify(await titles(two)), 'both boards list the same cards in the same order');
      const answer = await api.omar.get(`/api/tasks/${seed.tasks['Print the posters'].id}`);
      if ((answer.task ?? answer).status !== 'in_progress') throw new Error('the server has another status');
    });
  } },
  { name: 'Opening a large sheet and typing', seats: [[tilda, `/drive/${seed.drive}`], [omar, `/d/${seed.guests}`]], run: async (check, [one, two]) => {
    await say([one], 'open 3,000 rows');
    await check('The large sheet opens', () => timed('Open the large sheet from the drive', async () => { await one.page.locator('main').getByText('Guest list').first().click(); await seen(one.page.getByRole('grid'), 'Guest 12'); }));
    const cell = (seat, at) => seat.page.locator(`[data-cell="${at}"]`);
    await say([one, two], 'type into three cells');
    for (const [at, text] of [['2:5', 'Vegetarian'], ['3:5', 'Needs a ramp'], ['4:5', 'Speaks at noon']]) {
      await check(`"${text}" shows on both screens`, () => timed(`Typed cell to the other person's screen: ${text}`, async () => {
        await cell(one, at).click();
        await one.page.keyboard.type(text, { delay: 25 });
        await one.page.keyboard.press('Enter');
        await cell(one, at).getByText(text).waitFor();
        await cell(two, at).getByText(text).waitFor();
      }));
    }
    await check('The server has the typed text', () => until(async () => /Speaks at noon/.test(JSON.stringify(await api.omar.get(`/api/documents/${seed.guests}/sheet`))), 'the sheet is saved'));
  } },
  { name: 'Sorting a large sheet while others chat', seats: [[tilda, `/d/${seed.guests}`], [omar, `/chat?space=${seed.spaces.general}`]], run: async (check, [one, two]) => {
    await seen(one.page.getByRole('grid'), 'Guest 12');
    await inChat(two.page, 'Hello #general').waitFor();
    await say([one, two], 'one sorts 3,000 rows, the other writes');
    const top = () => one.page.locator('[data-cell="2:0"]').innerText();
    const before = await top();
    await button(one.page, /^Column A · Name/).click();
    await button(one.page, 'Sort sheet Z→A').waitFor();
    await check('Both are done', () => timed('Sheet sorted for everyone while a message is sent', async () => {
      await button(one.page, 'Sort sheet Z→A').click();
      await send(two, 'The guest list is being sorted.');
      await inChat(two.page, 'The guest list is being sorted.').waitFor();
      await until(async () => await top() !== before && /Guest 99/.test(await top()), 'the last guest is on top');
    }));
    await check('The server has the rows in the new order', () => until(async () => {
      const { sheet: { snapshot } } = await api.omar.get(`/api/documents/${seed.guests}/sheet`);
      return snapshot.cells[`${snapshot.rows[1]}:${snapshot.cols[0]}`] === 'Guest 999';
    }, 'the sorted sheet is saved'));
  } },
  { name: 'A link to a task', seats: [[tilda, '/dashboard']], run: async (check, [one]) => {
    await seen(one.page, 'Needs you');
    await say([one], 'open a link to a task');
    await check('The task and then its board show', async () => {
      await timed('Link to a task, until the task shows', async () => {
        await one.page.goto(`/tasks?project=${seed.project}&task=${seed.tasks['Write the press kit'].key}`, { waitUntil: 'commit' });
        await seen(one.page, 'One page, two pictures and a short quote.');
      });
      await seen(one.page, 'Draw the seating plan');
    });
    await say([one], 'close it');
    await button(one.page, 'Close task').click();
    await check('The board stays', async () => { await one.page.getByText('One page, two pictures and a short quote.').waitFor({ state: 'detached' }); await seen(one.page, 'Draw the seating plan'); });
  } },
  { name: 'An incoming call', seats: [[omar, `/chat?space=${seed.spaces.dm}`], [tilda, '/dashboard']], run: async (check, [caller, called]) => {
    await seen(called.page, 'Needs you');
    await inChat(caller.page, 'I put the scan in the drive.').waitFor();
    await say([caller, called], 'Omar starts a huddle');
    const notice = called.page.getByRole('region', { name: 'Huddle invitations' });
    await check('The notice names the caller', () => timed("Call started, until the other person's notice", async () => {
      await button(caller.page, /start a huddle/i).click();
      const go = caller.page.getByRole('button', { name: /^(Join|Start)( huddle)?$/i }).filter({ visible: true }).first();
      await go.click({ timeout: 2_000 }).catch(() => {});
      await notice.getByText(/Omar Reyes/).first().waitFor();
    }));
    await sleep(1_500);
    await say([called], 'not now');
    await check('Dismissing it closes the notice', async () => { await notice.getByRole('button', { name: /dismiss|not now|close/i }).first().click(); await notice.getByText(/Omar Reyes/).waitFor({ state: 'detached' }); });
    await check('The call ends when the caller leaves', async () => { await button(caller.page, 'Leave huddle').click(); await button(caller.page, 'Leave huddle').waitFor({ state: 'detached' }); });
  } },
  { name: 'Sending a picture', seats: [[tilda, `/chat?space=${seed.spaces.dm}`], [omar, `/chat?space=${seed.spaces.dm}`]], run: async (check, [one, two]) => {
    for (const seat of [one, two]) await inChat(seat.page, 'I put the scan in the drive.').waitFor();
    await say([one], 'attach a picture');
    await one.page.locator('input[type="file"]').first().setInputFiles({ name: 'entrance.png', mimeType: 'image/png', buffer: picture(265) });
    await button(one.page, 'Remove entrance.png').waitFor();
    await say([one], 'and send it');
    await check('The picture shows on both screens', () => timed("Picture sent, until the other person sees it", async () => {
      await send(one, 'The side entrance');
      for (const seat of [one, two]) {
        await until(() => inChat(seat.page, 'The side entrance').locator('img').evaluateAll((all) => all.some((image) => image.complete && image.naturalWidth > 200)), `the picture is drawn for ${seat.person.name}`);
      }
    }));
    await check('Both people see the same conversation', () => sameMessages(one, two));
  } },
  { name: 'Back to a tab left in the background', seats: [[tilda, `/chat?space=${seed.spaces.launch}`], [omar, `/chat?space=${seed.spaces.launch}`]], run: async (check, [one, two]) => {
    for (const seat of [one, two]) await inChat(seat.page, 'Clear. I will take the posters.').waitFor();
    await say([one], 'this tab goes to the background');
    const life = await one.context.newCDPSession(one.page);
    const visible = (state) => one.page.evaluate((value) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' });
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      window.dispatchEvent(new Event(value === 'hidden' ? 'blur' : 'focus'));
    }, state);
    await visible('hidden');
    await life.send('Page.setWebLifecycleState', { state: 'frozen' });
    for (const text of ['The posters are at the printer.', 'They are ready at four.', 'I will pick them up.']) { await send(two, text); await inChat(two.page, text).waitFor(); }
    await sleep(3_000);
    await check('Everything written meanwhile is there on return', () => timed('Back to the tab, until the missed messages show', async () => {
      await life.send('Page.setWebLifecycleState', { state: 'active' });
      await visible('visible');
      await inChat(one.page, 'I will pick them up.').waitFor();
    }));
    await say([one], 'back, and answer');
    await send(one, 'Perfect, thank you.');
    await check('Both people see the same conversation', async () => { await inChat(two.page, 'Perfect, thank you.').waitFor(); await sameMessages(one, two); });
  } },
  { name: 'Six messages in a room, then reading it', seats: [[tilda, '/inbox?lane=updates'], [tilda, `/chat?space=${seed.spaces.support}`]], run: async (check, [list, chat]) => {
    const rows = () => list.page.locator('[data-notification]').filter({ hasText: '#random' }).count();
    await say([list, chat], 'Notifications here, chat in another tab');
    const lines = [['omar', 'Lunch at the market today?'], ['june', 'Yes, I am in.'], ['omar', 'Noon at the fountain.'], ['june', 'I will bring the new menu.'], ['omar', 'The soup place is open again.'], ['june', 'Then soup it is.']];
    await say([list], 'six messages come in #random');
    for (const [key, text] of lines) {
      await api[key].post(`/api/messages/${seed.spaces.random}`, { content: `<p>${text}</p>` });
      await sleep(900);
    }
    // A row of the list itself: the pop-ups show the same words.
    await check('The newest message shows in the list', () => list.page.locator('[data-notification]').filter({ hasText: '#random' }).filter({ hasText: 'Then soup it is.' }).first().waitFor());
    await sleep(1_500);
    report.fact('Rows for #random after six messages', await rows(), { onPurpose: true });
    await say([chat], 'open #random and read it');
    await roomLink(chat.page, 'random').click();
    await inChat(chat.page, 'Then soup it is.').waitFor();
    await sleep(4_000);
    report.fact('Rows for #random after reading it', await rows(), { onPurpose: true });
    await say([list, chat], 'the list after reading');
    await sleep(2_000);
  } },
  { name: 'A direct message somebody takes on', seats: [[tilda, '/inbox?lane=needs_you'], [tilda, `/chat?space=${seed.spaces.support}`]], run: async (check, [list, chat]) => {
    const all = () => list.page.locator('[data-notification]').filter({ hasText: 'sent you a message' });
    const row = (text) => all().filter({ hasText: text }).first();
    const post = (text) => api.omar.post(`/api/messages/${seed.spaces.dm}`, { content: `<p>${text}</p>` });
    const { items } = await api.tilda.get('/api/attention?lane=needs_you&state=open&limit=100');
    for (const item of items) if (item.source_type === 'message' && item.link?.includes(seed.spaces.dm)) await api.tilda.post(`/api/attention/${item.id}/resolve`);
    await list.page.reload();
    await say([list, chat], 'Notifications here, chat in another tab');
    await post('Can you order the cups?');
    await check('The message shows in the list', () => row('Can you order the cups?').waitFor());
    await say([list], 'I take this one on');
    await row('Can you order the cups?').getByRole('button', { name: 'Own this' }).click();
    await check('It is marked as theirs', () => row('Can you order the cups?').getByText('Yours', { exact: true }).waitFor());
    await sleep(1_500);
    for (const text of ['The truck is here.', 'All boxes are inside.']) { await post(text); await sleep(900); }
    await say([list], 'two more messages come');
    await check('The newest message shows in the list', () => row('All boxes are inside.').waitFor());
    await sleep(1_500);
    report.fact('Rows for the direct chat after three messages', await all().count(), { onPurpose: true });
    await say([chat], 'open the direct chat and read it');
    await chat.page.goto(`/chat?space=${seed.spaces.dm}`);
    await inChat(chat.page, 'All boxes are inside.').waitFor();
    await sleep(4_000);
    await check('After reading, what they took on is in the list, still theirs', () => row('Can you order the cups?').getByText('Yours', { exact: true }).waitFor());
    report.fact('Rows for the direct chat after reading it', await all().count(), { onPurpose: true });
    await say([list, chat], 'what I took on is still there');
    await sleep(2_500);
  } },
];

const browser = await launch();
for (const story of STORIES) {
  if (only && !slug(story.name).includes(only)) continue;
  const seats = [];
  for (const [person, address, more] of story.seats) {
    const seat = await open(browser, person, { viewport: SIZE, video: raw, ...more });
    seats.push(seat);
    await seat.page.goto(address);
  }
  const check = (name, run) => report.check(`${story.name}: ${name}`, run, seats[0].page);
  // A step outside a check that fails is a failed check too, and the next story still runs.
  await story.run(check, seats).catch((error) => check('every step could be done', () => { throw error; }));
  await sleep(1_000);
  for (const seat of seats) await clean(report, seat, `${story.name}, ${seat.person.name}`);
  const videos = seats.map((seat) => seat.page.video());
  await Promise.all(seats.map((seat) => seat.context.close()));
  const files = await Promise.all(videos.map((video) => video.path()));
  const file = `videos/${slug(story.name)}.webm`;
  await report.check(`${story.name}: the video is saved`, () => {
    if (files.length === 1) { renameSync(files[0], path.join(out, file)); return; }
    // Both recordings end at the same moment, so the shorter one gets blank time at its start.
    const [left, right] = files.map((name) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', name], { encoding: 'utf8' })));
    const blank = (seconds) => `tpad=start_duration=${Math.max(0, seconds).toFixed(2)}:color=white`;
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', files[0], '-i', files[1], '-filter_complex',
      `[0]${blank(right - left)}[a];[1]${blank(left - right)}[b];[a][b]hstack`, '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '1500k', path.join(out, file)]);
  });
  report.videos.push({ name: story.name, file });
}
await browser.close();
report.save();
