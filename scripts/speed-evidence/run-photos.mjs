// The photos: every page and every icon-heavy menu, on a desktop in light and dark and on a phone.
import { launch, open, photo, readSeed, clean, seen, Report, settle, slug } from './browser.mjs';
import { Session, option, until } from './lib.mjs';

const out = option('out');
const only = option('only', '');
const seed = readSeed(out);
const report = new Report(out, 'photos');
const { tilda } = seed.people;

const room = `/chat?space=${seed.spaces.launch}`;
const board = `/tasks?project=${seed.project}`;
const task = `${board}&task=${seed.tasks['Write the press kit'].key}`;
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' }).filter({ visible: true }).first();
const message = (page, text) => page.locator('[data-message-id]').filter({ hasText: text }).last();
const composer = (page) => page.locator('.deft-composer-editor').last();

/** name, address, a text that must be there, what to do before the photo, and which screens it has. */
const SHOTS = [
  { name: 'Sign-in', at: '/login', text: 'Sign in', signedIn: false },
  { name: 'Home', at: '/dashboard', text: 'Needs you' },
  { name: 'Room', at: room, text: 'Clear. I will take the posters.' },
  { name: 'Room, text and code block', at: room, text: 'The counter on the page is this small:', act: (p) => message(p, 'Plan for the').evaluate((node) => node.scrollIntoView({ block: 'start' })) },
  { name: 'Room, pictures and reactions', at: room, text: 'Two covers to choose from', act: (p) => message(p, 'Two covers').evaluate((node) => node.scrollIntoView({ block: 'center' })) },
  { name: 'Thread', at: room, text: 'Clear. I will take the posters.', act: async (p) => { await button(p, /3 thread replies/).click(); await seen(p, 'Morning it is. Exporting the sizes now.'); } },
  { name: 'Defty answer card', at: room, text: 'Three tasks are left before the launch', act: (p) => button(p, 'List Tasks').click() },
  { name: 'Inbox', at: '/inbox', text: 'Omar Reyes assigned you WEB-3' },
  { name: 'Tasks, board', at: board, text: 'Draw the seating plan' },
  { name: 'Tasks, list', at: `${board}&view=table`, text: 'Draw the seating plan' },
  { name: 'Open task', at: task, text: 'One page, two pictures and a short quote.' },
  { name: 'Knowledge, graph', at: '/knowledge', text: 'Knowledge' },
  { name: 'Knowledge, page', at: `/knowledge?slug=${seed.wiki[0]}`, text: 'Write a draft in the drive' },
  { name: 'Drive', at: `/drive/${seed.drive}`, text: 'Guest list' },
  { name: 'Document, text', at: `/d/${seed.documentId}`, text: 'Keep the side entrance free.', document: true },
  { name: 'Document, sheet', at: `/d/${seed.budget}`, text: 'Posters', document: true },
  { name: 'Calendar', at: '/calendar', text: /^(Today|Sun)$/ },
  { name: 'Settings', at: '/settings', text: 'Common settings' },
  { name: 'Settings, profile', at: '/settings/profile', text: 'Profile' },
  { name: 'Settings, people', at: '/settings/members', text: 'June Halloran' },
  { name: 'Settings, appearance', at: '/settings/appearance', text: 'Appearance' },
  // Menus, panels and dialogs.
  { name: 'Menu, person', at: '/dashboard', text: 'Needs you', act: async (p, seat) => { if (seat.phone) await button(p, 'Open navigation').click(); await button(p, 'More options').click(); } },
  { name: 'Menu, message', at: room, text: 'Clear. I will take the posters.', act: async (p, seat) => {
    const row = message(p, 'Clear. I will take the posters.');
    if (!seat.phone) await row.hover();
    await row.getByRole('button', { name: seat.phone ? /^Open message actions/ : 'More message actions' }).first().click();
  } },
  { name: 'Menu, compose', at: room, text: 'Clear. I will take the posters.', act: (p) => p.getByRole('button', { name: /Open compose(r)? actions/ }).filter({ visible: true }).first().click() },
  { name: 'Menu, emoji', at: room, text: 'Clear. I will take the posters.', desktop: true, act: (p) => p.getByRole('button', { name: /^(Insert emoji|Emoji)$/ }).filter({ visible: true }).first().click() },
  { name: 'Menu, slash in chat', at: room, text: 'Clear. I will take the posters.', act: async (p) => { await composer(p).click(); await p.keyboard.type('/'); }, undo: async (p) => { await p.keyboard.press('Escape'); await p.keyboard.press('Backspace'); } },
  { name: 'Menu, slash in a document', at: `/d/${seed.draftId}`, text: 'Thank you all for coming.', document: true, desktop: true, act: async (p) => {
    // While a document connects, its text is set once more and the cursor goes back to the start: wait until it stays.
    const line = 'Thank you all for coming.';
    const atEnd = () => p.evaluate((text) => { const at = getSelection(); return at?.anchorNode?.textContent === text && at.anchorOffset === text.length; }, line);
    await until(async () => {
      await p.getByText(line).click(); await p.keyboard.press('End');
      await p.waitForTimeout(500);
      return atEnd();
    }, 'the cursor stays at the end of the line');
    await p.keyboard.press('Enter'); await p.keyboard.type('/');
  }, undo: async (p) => { await p.keyboard.press('Escape'); await p.keyboard.press('Backspace'); await p.keyboard.press('Backspace'); } },
  { name: 'Panel, members', at: room, text: 'Clear. I will take the posters.', desktop: true, act: (p) => p.getByTitle('View members').click() },
  { name: 'Panel, room knowledge', at: room, text: 'Clear. I will take the posters.', desktop: true, act: (p) => button(p, 'Open knowledge panel').click() },
  { name: 'Panel, notifications', at: '/dashboard', text: 'Needs you', desktop: true, act: (p) => button(p, /^Notifications/).click() },
  { name: 'Menu, task', at: task, text: 'One page, two pictures and a short quote.', act: (p) => button(p, 'Task options').click() },
  { name: 'Menu, task status', at: task, text: 'One page, two pictures and a short quote.', act: (p) => p.getByRole('button', { name: /In Progress/ }).filter({ visible: true }).last().click() },
  { name: 'Menu, task priority', at: task, text: 'One page, two pictures and a short quote.', act: (p) => p.getByRole('button', { name: /P1 — High/ }).filter({ visible: true }).last().click() },
  { name: 'Menu, task views', at: board, text: 'Draw the seating plan', desktop: true, act: (p) => button(p, 'Views').click() },
  { name: 'Menu, priority filter', at: board, text: 'Draw the seating plan', desktop: true, act: (p) => button(p, 'Priority').click() },
  { name: 'Menu, new document', at: `/drive/${seed.drive}`, text: 'Guest list', act: (p) => button(p, 'More ways to start').click() },
  { name: 'Menu, drive file', at: `/drive/${seed.drive}`, text: 'Guest list', act: (p) => button(p, 'Actions for Launch plan').click() },
  { name: 'Menu, document', at: `/d/${seed.documentId}`, text: 'Keep the side entrance free.', document: true, act: (p) => button(p, 'More actions').click() },
  { name: 'Menu, sheet column', at: `/d/${seed.budget}`, text: 'Posters', document: true, act: (p) => button(p, /^Column B · Planned/).click() },
  { name: 'Command palette', at: '/dashboard', text: 'Needs you', desktop: true, act: (p) => p.keyboard.press('Control+k') },
  { name: 'Command palette, results', at: '/dashboard', text: 'Needs you', desktop: true, act: async (p) => { await p.keyboard.press('Control+k'); await p.keyboard.type('press kit'); await seen(p, 'Plan for the spring launch: Freeze the copy'); } },
  { name: 'Dialog, new task', at: board, text: 'Draw the seating plan', act: (p) => button(p, 'New task').click() },
  { name: 'Dialog, new space', at: room, text: 'Clear. I will take the posters.', desktop: true, act: (p) => button(p, 'Create space').click() },
  { name: 'Dialog, share', at: `/d/${seed.documentId}`, text: 'Keep the side entrance free.', document: true, act: (p) => button(p, 'Share').click() },
  { name: 'Home, add a card', at: '/dashboard', text: 'Needs you', desktop: true, act: async (p) => { await button(p, 'Customize dashboard').click(); await button(p, /Add/).click(); } },
];

const browser = await launch();
// The same person at three screens. A document shows who else has it open, so only one screen opens documents at a time.
let documents = Promise.resolve();
const alone = (run) => { const mine = documents.then(run); documents = mine.catch(() => {}); return mine; };

// Opening the Inbox marks its list as seen, and a list read on another screen at that moment comes back empty. So it is
// opened once before the three screens start.
const first = await open(browser, tilda);
await report.check('The Inbox opens and marks its list as seen', async () => {
  await Promise.all([first.page.waitForResponse((response) => response.url().includes('/api/attention/mark-all-seen')), first.page.goto('/inbox')]);
  await settle(first);
}, first.page);
await first.context.close();

const screens = [{ theme: 'light' }, { theme: 'dark' }, { theme: 'light', phone: true }];
await Promise.all(screens.map(async (screen) => {
  const seat = await open(browser, tilda, screen);
  const guest = await open(browser, tilda, { ...screen, signedIn: false });
  const variant = screen.phone ? 'phone' : `desktop ${screen.theme}`;
  for (const shot of SHOTS) {
    if ((shot.desktop && screen.phone) || (only && !slug(shot.name).includes(only))) continue;
    const used = shot.signedIn === false ? guest : seat;
    const { page } = used;
    const run = async () => {
      await report.check(`Photo: ${shot.name}, ${variant}`, async () => {
        await page.goto(shot.at);
        await seen(page, shot.text);
        await settle(used);
        if (shot.act) await shot.act(page, used);
        await photo(report, used, shot.name);
        if (shot.undo) await shot.undo(page);
      }, page);
      await clean(report, used, `${shot.name}, ${variant}`);
      if (shot.document) { await page.goto('about:blank'); used.problems.length = 0; }
    };
    await (shot.document ? alone(run) : run());
  }
  await seat.context.close();
  await guest.context.close();
}));

// ---- several messages in a room, then the room is read: this looks different after the change ----
const session = Object.fromEntries(await Promise.all(Object.entries(seed.people).map(async ([key, person]) => [key, await new Session({ ...person }).login()])));
const seats = await Promise.all(screens.map((screen) => open(browser, tilda, { ...screen, session: session.tilda })));
const lanes = { updates: '/inbox?lane=updates', needs_you: '/inbox' };
const say = async (room, lines) => { for (const [key, text] of lines) await session[key].post(`/api/messages/${seed.spaces[room]}`, { content: `<p>${text}</p>` }); };
const listed = (text) => until(async () => (await Promise.all(Object.keys(lanes).map((lane) => session.tilda.get(`/api/attention?lane=${lane}&state=open&limit=50`)))).some((answer) => JSON.stringify(answer).includes(text)), `"${text}" is in a list`);
/** The list on all three screens. It is opened once before, which marks its rows as seen. */
const shoot = async (name, lane, text) => {
  const { page } = seats[0];
  await page.goto(lanes[lane]);
  await seen(page, text);
  await settle(seats[0], 1_500);
  for (const seat of seats) {
    const variant = seat.phone ? 'phone' : `desktop ${seat.theme}`;
    await report.check(`Photo: ${name}, ${variant}`, async () => {
      await seat.page.goto(lanes[lane]);
      await seen(seat.page, text);
      await photo(report, seat, name, { onPurpose: true });
    }, seat.page);
    await clean(report, seat, `${name}, ${variant}`);
  }
  const rows = await session.tilda.get(`/api/attention?lane=${lane}&state=open&limit=50`);
  report.fact(`${name}: open rows in this list`, (rows.items ?? rows).length, { onPurpose: true });
};
const read = async (room, text) => {
  const { page } = seats[0];
  await page.goto(`/chat?space=${seed.spaces[room]}`);
  await message(page, text).waitFor();
  await settle(seats[0], 1_500);
  await until(async () => (await session.tilda.get(`/api/messages/${seed.spaces[room]}/read-receipts`)).receipts
    .some((row) => row.user_id === tilda.id && Date.parse(row.last_read_at) > Date.now() - 60_000), `${room} is read`);
};
await report.check('Several messages in three rooms', async () => {
  await say('launch', [['omar', 'The posters are back from the printer.'], ['june', 'They look great.'], ['pavel', 'The page is live on the test address.'], ['june', 'I checked it on my phone.'], ['omar', 'The band confirmed for eight.'], ['june', 'Who brings the guest list?']]);
  await say('design', [['pavel', 'The new icons are in the drive.'], ['june', 'Thanks, using them now.'], ['pavel', 'Tell me if one is too thin.']]);
  await say('dm', [['omar', 'Are you at the venue?'], ['omar', 'The side door is open.'], ['omar', 'I have the keys.'], ['omar', 'Call me when you are here.']]);
  await say('launch', [['omar', `<@${tilda.id}|${tilda.name}> can you bring the banner?`]]);
  for (const text of ['Who brings the guest list?', 'Tell me if one is too thin.', 'Call me when you are here.', 'can you bring the banner?']) await listed(text);
});
await shoot('Several messages per room, Updates', 'updates', 'Who brings the guest list?');
await shoot('Several messages per room, Needs you', 'needs_you', 'Call me when you are here.');
await report.check('Two rooms are read', async () => { await read('launch', 'can you bring the banner?'); await read('dm', 'Call me when you are here.'); });
await shoot('After reading the launch room, Updates', 'updates', 'Tell me if one is too thin.');
await shoot('After reading the chat with Omar, Needs you', 'needs_you', 'Omar Reyes assigned you WEB-3');
await report.check('One more message', async () => { await say('launch', [['june', 'Found it, I have the guest list.']]); await listed('Found it, I have the guest list.'); });
await shoot('One more message in the launch room, Updates', 'updates', 'Found it, I have the guest list.');
await Promise.all(seats.map((seat) => seat.context.close()));
await browser.close();
report.save();
