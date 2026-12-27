// The calendar page: events of several days, the day that is kept, single and double presses, reminders, links in the
// all-day row, the hour before midnight, a night with more than fits, and adding a calendar by its address.
// STORY_PHASE=before takes the same photos of an older commit, for a comparison; it asserts what was shown then.
import { API } from '../lib.mjs';

const phase = process.env.STORY_PHASE === 'before' ? 'before' : 'after';
const after = phase === 'after';
export const title = 'The calendar keeps the day, and shows all of an event';
export const hosted = false;
// The address that is none is refused on purpose.
export const expected = [/400 POST \/api\/ics\/(preview|subscriptions)/, /status of 400.*\/api\/ics\//];

// Next month: Tuesday to Thursday of its second full week.
const now = new Date();
const first = new Date(now.getFullYear(), now.getMonth() + 1, 1);
const tuesday = 8 + ((9 - first.getDay()) % 7);
const at = (day, hour = 0, minute = 0) => new Date(first.getFullYear(), first.getMonth(), day, hour, minute);
const key = (date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
const long = (date) => date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const later = new Date(now.getFullYear(), now.getMonth() + 2, 1);
// A night on which more is on than fits side by side.
const night = new Date(later.getFullYear(), later.getMonth(), 17, 22);
const morning = new Date(later.getFullYear(), later.getMonth(), 18, 5);
const NIGHT = ['Night train to Porto', 'Stage build', 'Lamp delivery', 'Sound check', 'Bakery shift', 'Server move', 'Security round', 'Flower market'];
const month = `/calendar?view=month&date=${key(first)}`;
const week = `/calendar?view=week&date=${key(at(tuesday))}`;

export async function setup({ api, db, company }) {
  const event = (name, start, end, more = {}) => api('member', 'POST', '/api/events', { title: name, start: start.toISOString(), end: end.toISOString(), ...more });
  await event('Trip to Porto', at(tuesday, 9), at(tuesday + 2, 16));
  await event('Budget talk', at(tuesday + 3, 14), at(tuesday + 3, 15), { location: 'Café Linde, Room 2' });
  for (const name of NIGHT) await event(name, night, morning);
  await api('member', 'PATCH', `/api/tasks/${company.tasks['Order the name badges']}`, { due_date: key(at(tuesday + 1)) });
  await api('member', 'POST', '/api/reminders', { content: 'Call the hotel', remind_at: at(tuesday + 1, 14, 30).toISOString() });
  // An event of a connected calendar, as a sync writes it.
  await db(`INSERT INTO events (id, org_id, user_id, source, event_type, external_id, title, body, timestamp, metadata)
    SELECT gen_random_uuid()::text, m.org_id, m.user_id, 'ics', 'calendar_event', 'made-up:harvest', 'Harvest market', '', $2::timestamp, $3::jsonb
    FROM org_members m WHERE m.user_id = $1`, [company.people.member.id, `${key(at(tuesday + 7))}T00:00:00`,
    JSON.stringify({ start: `${key(at(tuesday + 7))}T00:00:00.000Z`, end: `${key(at(tuesday + 9))}T00:00:00.000Z`, all_day: true, ics_label: 'Town calendar' })]);
}

const chips = (page, name) => page.locator('[role="tabpanel"]').getByRole('button', { name: new RegExp(name) });
const cell = (page, day) => page.locator('[role="tabpanel"] .cursor-pointer:not([data-outside])').filter({ hasText: new RegExp(`^${day}(?!\\d)`) });
const view = (page, name) => page.getByRole('tab', { name, exact: true }).click();
const search = (page, wanted) => page.waitForFunction((value) => location.search === value, wanted);
const count = (what, wanted) => async () => { const found = await what.count(); if (found !== wanted) throw new Error(`${found}, not ${wanted}`); };

/** Two presses with the mouse at one place, a little apart. */
async function doublePress(page, day) {
  const box = await cell(page, day).boundingBox();
  await page.mouse.move(box.x + 24, box.y + box.height - 12);
  await page.mouse.down({ clickCount: 1 });
  await page.mouse.up({ clickCount: 1 });
  await page.getByText(long(at(day))).first().waitFor();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await page.waitForFunction(() => location.search.startsWith('?view=day'));
}

export async function run({ open, photo, video, step, check, seen, api }) {
  const shot = (page, name) => photo(page, `${phase}-${name}`);

  const page = await open('member');
  await page.goto(month);
  await seen(page, 'Budget talk');
  await check('The trip is on its days in Month', count(chips(page, 'Trip to Porto'), after ? 3 : 1));
  await shot(page, 'trip in Month');
  await chips(page, 'Trip to Porto').first().click();
  const trip = page.getByRole('dialog', { name: 'Trip to Porto' });
  await trip.waitFor();
  await check('Its window names the last day', async () => (await trip.getByText(long(at(tuesday + 2))).count() > 0) === after);
  await shot(page, 'trip window');
  await trip.getByRole('button', { name: 'Close' }).click();

  await page.goto(month);
  await seen(page, 'Budget talk');
  await chips(page, 'Budget talk').click();
  await page.getByRole('dialog', { name: 'Budget talk' }).waitFor();
  await check('A press on an event leaves the list of the day closed', count(page.locator('aside').getByText(long(at(tuesday + 3))), after ? 0 : 1));
  await shot(page, 'press on an event');

  await page.goto(month);
  await seen(page, 'Budget talk');
  // A Thursday: the list slides in and another day comes under the pointer.
  await doublePress(page, tuesday + 9);
  await check('A double press opens the day of its first press', async () => (await page.evaluate(() => location.search) === `?view=day&date=${key(at(tuesday + 9))}`) === after);
  await shot(page, 'double press on a Thursday');

  await page.goto(`/calendar?view=month&date=${key(later)}`);
  await page.getByRole('heading', { name: later.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) }).waitFor();
  await view(page, 'Week');
  await check('Week stays in the month that was shown', () => search(page, `?view=week&date=${key(after ? later : now)}`));
  await shot(page, 'Week from a later month');

  for (const theme of ['light', 'dark']) {
    const own = await open('member', { theme });
    await own.goto(week);
    await seen(own, 'Trip to Porto');
    const row = own.locator(`[data-all-day="${key(at(tuesday + 1))}"]`);
    await check(`Week, ${theme}: the reminder is there with its time`, count(row.getByRole('button', { name: 'Reminder, 2:30 PM, Call the hotel' }), after ? 1 : 0));
    await check(`Week, ${theme}: the task in the all-day row is a link`, count(row.getByRole('link', { name: 'Order the name badges' }), after ? 1 : 0));
    await check(`Week, ${theme}: the trip fills the day between`, count(row.getByRole('button', { name: 'Trip to Porto' }), after ? 1 : 0));
    if (after) await check(`Week, ${theme}: the last day of the trip has its title and its end`, count(own.locator(`[data-all-day="${key(at(tuesday + 2))}"]`).getByText('Until 4:00 PM'), 1));
    await shot(own, 'Week with a trip, a task and a reminder');
    if (after && theme === 'light') {
      await row.getByRole('link', { name: 'Order the name badges' }).click();
      await check('The link opens the task', () => own.getByRole('button', { name: 'Task options' }).waitFor());
      await shot(own, 'task opened from Week');
    }
  }

  const phone = await open('member', { phone: true });
  await phone.goto(`/calendar?view=day&date=${key(at(tuesday + 1))}`);
  await seen(phone, 'Order the name badges');
  await check('Day on a phone shows the reminder', count(phone.getByText('Call the hotel').filter({ visible: true }), after ? 1 : 0));
  await check('Nothing is wider than the phone', () => phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(phone, 'Day with a reminder');

  for (const [day, screen] of [[24, {}], [25, { theme: 'dark', phone: true }]]) {
    const own = await open('member', screen);
    await own.goto(`/calendar?view=day&date=${key(at(day))}`);
    const slots = own.getByTestId('day-time-grid').locator('.cursor-pointer');
    await slots.nth(23).scrollIntoViewIfNeeded();
    await slots.nth(23).click();
    const form = own.getByRole('dialog', { name: 'New event' });
    await form.getByLabel('Title').fill('Late call');
    if (after) await check('11 PM is proposed until midnight of the next day', async () => await form.getByLabel('End date').inputValue() === key(at(day + 1)) && await form.getByLabel('End', { exact: true }).inputValue() === '00:00');
    else {
      await form.getByRole('button', { name: 'Create event' }).click();
      await check('The proposal cannot be saved', () => form.getByText('End must be after start').waitFor());
    }
    await shot(own, 'event at 11 PM');
    if (after && !screen.phone) {
      await form.getByRole('button', { name: 'Create event' }).click();
      await check('It is saved as proposed', () => seen(own, 'Event created'));
    }
  }

  for (const theme of ['light', 'dark']) {
    const own = await open('member', { theme });
    await own.goto('/settings/calendar');
    await own.getByRole('button', { name: 'Add', exact: true }).click();
    await own.getByLabel('ICS URL').fill('my town calendar');
    await own.getByRole('button', { name: theme === 'light' ? 'Preview' : 'Add subscription' }).click();
    await check(`An address that is none is answered in words, ${theme}`, () => seen(own, after ? 'Enter the whole address of the calendar.' : theme === 'light' ? /"code"/ : 'Invalid input'));
    await shot(own, theme === 'light' ? 'wrong address in Preview' : 'wrong address when adding');
  }

  for (const [view, screen] of [['week', {}], ['day', { theme: 'dark', phone: true }]]) {
    const own = await open('member', screen);
    await own.goto(`/calendar?view=${view}&date=${key(morning)}`);
    const column = view === 'week' ? own.locator(`[data-day-column="${key(morning)}"]`) : own.getByTestId('day-time-grid');
    const more = column.getByTestId(`${view}-event-more`);
    await more.waitFor();
    await more.evaluate((box) => { let up = box; while (up && !/auto|scroll/.test(getComputedStyle(up).overflowY)) up = up.parentElement; if (up) up.scrollTop = 0; });
    await check(`"+N more" on the second day of a night says the time there, ${view}`, async () => new RegExp(`^\\d+ more events at ${after ? '12:00 AM' : '10:00 PM'}$`).test(await more.getAttribute('aria-label')));
    await shot(own, `more than fits on the morning after, ${view}`);
  }

  await check('The personal calendar link gives the place', async () => {
    const { feed_url } = await api('member', 'GET', '/api/ics/my-feed-url');
    const file = await (await fetch(`${API}${new URL(feed_url).pathname}`)).text();
    return file.includes('LOCATION:Café Linde\\, Room 2\r\n') === after;
  });

  if (!after) return;
  await video('A trip in each view, and the day that is kept', ['member'], async (priya) => {
    await priya.goto(month);
    await seen(priya, 'Budget talk');

    await step(priya, 'Priya looks at next month. Her trip is on all three days');
    await check('The trip is on three days', count(chips(priya, 'Trip to Porto'), 3));

    await step(priya, 'She presses the second day of it');
    await chips(priya, 'Trip to Porto').nth(1).click();
    const dialog = priya.getByRole('dialog', { name: 'Trip to Porto' });
    await check('The window names the first and the last day', () => dialog.getByText(`${long(at(tuesday))} – ${long(at(tuesday + 2))}`).waitFor());

    await step(priya, 'She closes it. Only the event was open, not the day behind it');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await check('No list of a day is open', count(priya.locator('aside').getByText(long(at(tuesday + 1))), 0));

    await step(priya, 'She presses a day, and its list opens');
    await cell(priya, tuesday + 1).click({ position: { x: 20, y: 8 } });
    await check('The list has the reminder', () => priya.locator('aside').getByText('Call the hotel').waitFor());

    await step(priya, 'She changes to Week, which opens on that day');
    await view(priya, 'Week');
    await check('Week has the chosen day', () => search(priya, `?view=week&date=${key(at(tuesday + 1))}`));
    await check('Task and reminder are in its row', () => priya.locator(`[data-all-day="${key(at(tuesday + 1))}"]`).getByRole('button', { name: /^Reminder/ }).waitFor());

    await step(priya, 'She changes to Day, still the same day');
    await view(priya, 'Day');
    await check('Day has the same day and its reminder', async () => { await search(priya, `?view=day&date=${key(at(tuesday + 1))}`); await priya.getByTestId('day-reminders').getByText('Call the hotel').waitFor(); });

    await step(priya, 'She presses 11 PM. The end is midnight of the next day');
    await priya.getByTestId('day-time-grid').locator('.cursor-pointer').nth(23).click();
    await check('The form has the next day as its end', async () => await priya.getByRole('dialog', { name: 'New event' }).getByLabel('End date').inputValue() === key(at(tuesday + 2)));

    await step(priya, 'She names it and saves it as it is');
    await priya.getByRole('dialog', { name: 'New event' }).getByLabel('Title').pressSequentially('Late call', { delay: 60 });
    await priya.getByRole('button', { name: 'Create event' }).click();
    await check('The event is saved', () => seen(priya, 'Event created'));
  });
}
