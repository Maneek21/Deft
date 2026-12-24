import { createServer } from 'node:http';

export const title = 'Events that repeat, and a reminder of your own';
export const hosted = false;

// The other calendar: a small server of this story on this machine. The operator of the install has allowed its address.
const FEED = 'http://localhost:4012/print-shop.ics';
export const settings = { DEFT_SELF_HOSTED: 'true', DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST: JSON.stringify([FEED]) };

const DAY = 86_400_000;
const pad = (n) => String(n).padStart(2, '0');
const key = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const later = (date, days) => { const next = new Date(date); next.setDate(next.getDate() + days); return next; };
const month = (date) => date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
const long = (date) => date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

const today = new Date(); today.setHours(0, 0, 0, 0);
/** The 1st of the next month; the videos look at that month. */
const next = new Date(today.getFullYear(), today.getMonth() + 1, 1);
const monthPage = `/calendar?view=month&date=${key(next)}`;
/** The six weeks the month view shows. */
const gridStart = later(next, -next.getDay());
const inGrid = (date) => date >= gridStart && date < later(gridStart, 42);
const weekly = Array.from({ length: 10 }, (_, n) => later(today, 7 * n));

/** Every date of an event a person's calendar gives, from its days `from` to `from` + 85. */
async function datesOf(api, person, name, from = today) {
  const rows = [];
  for (const start of [0, 43]) {
    const answer = await api(person, 'GET', `/api/calendar?from=${key(later(from, start))}&to=${key(later(from, start + 42))}&tz=${encodeURIComponent(process.env.TZ)}`);
    rows.push(...answer.events.filter((event) => event.title === name));
  }
  return rows;
}
const daysOf = async (...args) => (await datesOf(...args)).map((event) => key(new Date(event.timestamp)));
const same = (found, wanted, what) => { if (JSON.stringify(found) !== JSON.stringify(wanted)) throw new Error(`${what}: ${JSON.stringify(found)}, not ${JSON.stringify(wanted)}`); };
const refused = (promise, status, code) => promise.then(() => false, (error) => error.status === status && (!code || error.code === code));

const entries = (page, name) => page.getByRole('button', { name: new RegExp(`^${name}`) }).filter({ visible: true });
const choose = async (page, from, label, to) => {
  await from.getByRole('button', { name: new RegExp(`^${label}:`) }).click();
  await page.getByRole('menuitemradio', { name: to, exact: true }).click();
};

let monthEnd;
export async function setup({ api }) {
  // The first month from now on that has a 31st day and a shorter one after it.
  let last = new Date(today.getFullYear(), today.getMonth() + 1, 31, 16);
  while (last.getDate() !== 31 || later(last, 31).getDate() === 31) last = new Date(last.getFullYear(), last.getDate() === 31 ? last.getMonth() + 1 : last.getMonth(), 31, 16);
  monthEnd = last;
  await api('member', 'POST', '/api/events', {
    title: 'Send the invoices', start: last.toISOString(), end: new Date(last.getTime() + 1_800_000).toISOString(), repeat: { frequency: 'monthly', timezone: process.env.TZ },
  });
}

export async function run({ open, photo, video, step, check, seen, api, until, sleep }) {
  const shownIn = (page, name, count) => until(async () => await entries(page, name).count() === count, `${count} entries "${name}"`);

  /** Goes on to the next month, by the button. */
  const toNext = async (page) => {
    for (let n = 0; n < 3 && !await page.getByRole('heading', { name: month(next) }).count(); n += 1) {
      await page.getByRole('button', { name: 'Next calendar period' }).click();
      await sleep(400);
    }
    await seen(page, month(next));
  };

  await video('A weekly event for two people, and one date less', ['member', 'member2'], async (priya, tomas) => {
    for (const page of [priya, tomas]) { await page.goto('/calendar'); await seen(page, month(today)); }

    await step(priya, 'Priya, on the left, makes a new event');
    await priya.getByRole('button', { name: /New event/ }).click();
    const form = priya.getByRole('dialog', { name: 'New event' });
    await form.getByLabel('Title').pressSequentially('Poster review', { delay: 60 });
    await check('The title is in the form', async () => await form.getByLabel('Title').inputValue() === 'Poster review');

    await step(priya, 'It repeats every week, ten times');
    await choose(priya, form, 'Repeats', 'Every week');
    await choose(priya, form, 'Ends', 'After a number of times');
    await check('The form says ten times', async () => await form.getByLabel('Number of times', { exact: true }).inputValue() === '10');

    await step(priya, 'Priya invites Tomas');
    await form.getByLabel('Attendees').pressSequentially('Tomas', { delay: 60 });
    await form.getByRole('button', { name: /Tomas Lindqvist/ }).click();
    await check('Tomas is on the list', () => form.getByTestId('attendee-chip').getByText('Tomas Lindqvist').waitFor());

    await step(priya, 'Priya saves it. It is on today and on the same day of the next weeks');
    await form.getByRole('button', { name: 'Create event' }).click();
    await check('The event shows in this month', async () => { await form.waitFor({ state: 'hidden' }); await entries(priya, 'Poster review').first().waitFor(); });
    await check('It has ten dates, a week apart', async () => same(await daysOf(api, 'member', 'Poster review'), weekly.map(key), 'The dates'));

    await step(priya, 'The week view shows the date of this week');
    await priya.getByRole('tab', { name: 'Week' }).click();
    await check('One date is in this week', () => priya.getByTestId('week-event').filter({ hasText: 'Poster review' }).waitFor());

    await step(priya, 'In the next month it is there every week too');
    await priya.getByRole('tab', { name: 'Month' }).click();
    await toNext(priya);
    await check('Every date of these weeks shows', () => shownIn(priya, 'Poster review', weekly.filter(inGrid).length));

    const gone = weekly.find((date) => date >= later(next, 7));
    await step(priya, `Priya opens ${gone.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })} and deletes only this date`);
    await entries(priya, 'Poster review').nth(weekly.filter(inGrid).findIndex((date) => key(date) === key(gone))).click();
    const detail = priya.getByRole('dialog', { name: 'Poster review' });
    await detail.getByText(long(gone)).waitFor();
    await detail.getByRole('button', { name: 'Delete' }).click();
    const ask = priya.getByRole('dialog', { name: 'Delete this repeating event?' });
    await check('Only this date is chosen', async () => { await ask.waitFor(); return ask.getByRole('radio', { name: /Only this date/ }).isChecked(); });

    await step(priya, 'That date is gone. The others stay');
    await ask.getByRole('button', { name: 'Delete' }).click();
    const left = weekly.filter((date) => key(date) !== key(gone));
    await check('One date less shows', () => shownIn(priya, 'Poster review', left.filter(inGrid).length));
    await check('Nine dates are left', async () => same(await daysOf(api, 'member', 'Poster review'), left.map(key), 'The dates'));

    await step(tomas, 'Tomas, on the right, looks at the same month');
    await toNext(tomas);
    await check('Tomas sees the same dates', async () => { await shownIn(tomas, 'Poster review', left.filter(inGrid).length); same(await daysOf(api, 'member2', 'Poster review'), left.map(key), 'The dates for Tomas'); });

    await step(tomas, 'Tomas can read it. Only Priya can change it');
    await entries(tomas, 'Poster review').first().click();
    const event = tomas.getByRole('dialog', { name: 'Poster review' });
    await check('It says how it repeats, without Edit and Delete', async () => { await event.getByText('Every week, 10 times').waitFor(); return await event.getByRole('button', { name: /^(Edit|Delete)$/ }).count() === 0; });
  });

  // The reminder is a real one. Before the video the whole event is moved, by its owner, to a start ten minutes and
  // thirty seconds from now, so that "10 minutes before" comes while the video runs. No clock is changed.
  const [first] = await datesOf(api, 'member', 'Poster review');
  const soon = Date.now() + 10 * 60_000 + 30_000;
  await api('member', 'PATCH', `/api/events/${first.id}`, { start: new Date(soon).toISOString(), end: new Date(soon + 1_800_000).toISOString(), all_dates: true });
  const alone = async (person) => (await api(person, 'GET', `/api/events/${first.id}/reminder`)).minutes_before;

  await video('A reminder ten minutes before', ['member2'], async (tomas) => {
    await tomas.goto('/calendar');
    await entries(tomas, 'Poster review').first().waitFor();

    await step(tomas, 'The review starts in a little over ten minutes. Tomas opens it');
    await entries(tomas, 'Poster review').first().click();
    const detail = tomas.getByRole('dialog', { name: 'Poster review' });
    await check('It has no reminder yet', () => detail.getByRole('button', { name: 'Remind me: No reminder' }).waitFor());

    await step(tomas, 'Tomas wants a reminder 10 minutes before');
    await choose(tomas, detail, 'Remind me', '10 minutes before');
    await check('It says when the next one comes, and that only Tomas sees this', () => detail.getByText(/^Next: .*Only you see this\.$/).waitFor());
    await check('Priya, whose event it is, has no reminder and is not told', async () => await alone('member') === null && await alone('member2') === 10);

    await step(tomas, 'Tomas closes it and goes to the tasks');
    await detail.getByRole('button', { name: 'Close' }).click();
    await tomas.goto('/tasks');
    await check('The tasks are open', () => seen(tomas, /project/i));

    await step(tomas, 'Ten minutes before the start, the reminder comes');
    const card = tomas.getByRole('region', { name: 'Notifications' }).getByText('Poster review').or(tomas.locator('[data-notification-toasts-top]').getByText('Poster review')).first();
    await check('It shows on the open page', () => card.waitFor({ timeout: 60_000 }));

    await step(tomas, 'It is in the notifications too');
    await tomas.getByRole('link', { name: /^Notifications/ }).first().click();
    await check('They have it, with the day and time', () => seen(tomas, 'Poster review'));
    await check('The next one is set for the next date', async () => {
      const { next_at } = await api('member2', 'GET', `/api/events/${first.id}/reminder`);
      return Math.abs(Date.parse(next_at) - (soon + 7 * DAY - 600_000)) < 1_000;
    });

    await step(tomas, 'It opens the day in the calendar');
    await tomas.getByText('Poster review').filter({ visible: true }).last().click();
    await check('The day with the review shows', async () => { await tomas.waitForURL(/\/calendar\?view=day/); await entries(tomas, 'Poster review').first().waitFor(); });
  });

  // ── A calendar from somewhere else ──
  const at = (day, hour = 14) => new Date(next.getFullYear(), next.getMonth(), day, hour);
  const stamp = (date) => date.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const entry = (...lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'];
  const both = [
    entry('UID:press', 'SUMMARY:Press check', `DTSTART:${stamp(at(4))}`, `DTEND:${stamp(at(4, 15))}`, 'RRULE:FREQ=WEEKLY;COUNT=4', `EXDATE:${stamp(at(11))}`),
    entry('UID:press', 'SUMMARY:Press check', `RECURRENCE-ID:${stamp(at(18))}`, `DTSTART:${stamp(at(20, 9))}`, `DTEND:${stamp(at(20, 10))}`),
    entry('UID:paper', 'SUMMARY:Paper delivery', `DTSTART:${stamp(at(14))}`, `DTEND:${stamp(at(14, 15))}`),
  ];
  let feed = both;
  const shop = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/calendar' });
    response.end(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Print shop//EN', 'X-WR-CALNAME:Print shop', ...feed.flat(), 'END:VCALENDAR', ''].join('\r\n'));
  });
  await new Promise((resolve) => { shop.listen(4012, 'localhost', resolve); });
  try {
    await video('The calendar of the print shop, with a skipped and a moved date', ['member'], async (priya) => {
      await priya.goto('/settings/calendar');
      await seen(priya, 'No inbound calendar subscriptions yet.');

      await step(priya, 'Priya connects the calendar of the print shop');
      await priya.getByRole('button', { name: 'Add', exact: true }).click();
      await priya.getByLabel('ICS URL').pressSequentially(FEED, { delay: 30 });
      await priya.getByLabel(/^Label/).fill('Print shop');
      await check('The address is in the form', async () => await priya.getByLabel('ICS URL').inputValue() === FEED);

      await step(priya, 'Priya adds it, and Deft reads it');
      await priya.getByRole('button', { name: 'Add subscription' }).click();
      await check('It was read, with four events', () => seen(priya, /synced 4 events/));

      const days = (list) => list.map((day) => key(at(day)));
      await step(priya, `In ${at(1).toLocaleDateString('en-US', { month: 'long' })} the press check is on the 4th and the 25th. The 11th is skipped, and the 18th was moved to the 20th`);
      await priya.goto(monthPage);
      await check('The three dates show', () => shownIn(priya, 'Press check', 3));
      await check('They are on the right days', async () => same(await daysOf(api, 'member', 'Press check', gridStart), days([4, 20, 25]), 'The dates'));

      await step(priya, 'Priya opens the moved one');
      await entries(priya, 'Press check').nth(1).click();
      const detail = priya.getByRole('dialog', { name: 'Press check' });
      await check('It has its new day and time, and cannot be changed here', async () => { await detail.getByText(long(at(20))).waitFor(); await detail.getByText(/^9:00 AM/).waitFor(); return await detail.getByRole('button', { name: /^(Edit|Delete)$/ }).count() === 0; });

      await step(priya, 'Priya closes it. The paper comes on the 14th');
      await detail.getByRole('button', { name: 'Close' }).click();
      await check('The delivery shows', () => shownIn(priya, 'Paper delivery', 1));

      feed = both.slice(0, 2);
      await step(priya, 'The print shop takes the delivery out of its calendar. Priya has Deft read it again');
      await priya.goto('/settings/calendar');
      await priya.getByRole('button', { name: 'Sync now' }).click();
      await check('It was read, with three events', () => seen(priya, /synced 3 events/));

      await step(priya, 'The delivery is gone from the calendar. The press checks stay');
      await priya.goto(monthPage);
      await check('Three press checks and no delivery', async () => { await shownIn(priya, 'Press check', 3); await shownIn(priya, 'Paper delivery', 0); });

      await step(priya, 'The press check on the 4th is as it was');
      await entries(priya, 'Press check').first().click();
      await check('It has its day and time', async () => { await detail.getByText(long(at(4))).waitFor(); await detail.getByText(/^2:00 PM/).waitFor(); });
    });
    await check('A colleague does not see the calendar Priya connected', async () => (await daysOf(api, 'admin', 'Press check', gridStart)).length === 0);
    await check('A colleague cannot set a reminder on it', async () => {
      const [press] = await datesOf(api, 'member', 'Press check', gridStart);
      return refused(api('admin', 'PUT', `/api/events/${press.id}/reminder`, { minutes_before: 10 }), 404);
    });
  } finally {
    shop.close();
  }

  // ── Who must not have it ──
  for (const [person, who] of [['guest', 'A guest who is not invited'], ['admin', 'A colleague who is not invited'], ['outsider', 'Someone in another workspace']]) {
    await check(`${who} does not see the review`, async () => (await daysOf(api, person, 'Poster review')).length === 0);
    await check(`${who} cannot read it, set a reminder on it, change it or delete it`, async () => (await Promise.all([
      refused(api(person, 'GET', `/api/events/${first.id}/reminder`), 404), refused(api(person, 'PUT', `/api/events/${first.id}/reminder`, { minutes_before: 10 }), 404),
      refused(api(person, 'PATCH', `/api/events/${first.id}`, { title: 'Mine' }), 404), refused(api(person, 'DELETE', `/api/events/${first.id}?all_dates=true`), 404),
    ])).every(Boolean));
  }
  await check('Tomas, who is invited, cannot change or delete it', async () => (await Promise.all([
    refused(api('member2', 'PATCH', `/api/events/${first.id}`, { title: 'Mine' }), 404), refused(api('member2', 'DELETE', `/api/events/${first.id}?date=${key(weekly[0])}`), 404)])).every(Boolean));
  await check('A page from before events could repeat cannot move the whole event', () => refused(api('member', 'PATCH', `/api/events/${first.id}`, { start: new Date(soon + DAY).toISOString(), end: new Date(soon + DAY + 1_800_000).toISOString() }), 409, 'REPEATING_EVENT'));

  // ── Photos ──
  const short = new Date(monthEnd.getFullYear(), monthEnd.getMonth() + 1, 1);
  const shortLast = new Date(short.getFullYear(), short.getMonth() + 1, 0);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const page = await open('member', screen);
    const dayOf = async (date) => {
      await page.goto(`/calendar?view=${screen.phone ? 'day' : 'month'}&date=${key(date)}`);
      await entries(page, 'Send the invoices').first().waitFor();
    };
    if (!screen.phone) {
      await dayOf(short);
      await check(`Every month on the 31st is on ${shortLast.getDate()} in ${month(short)}`, async () => (await daysOf(api, 'member', 'Send the invoices', later(shortLast, -20))).includes(key(shortLast)));
      await photo(page, `Every month on the 31st, in a month of ${shortLast.getDate()} days`);
    } else {
      await page.goto(monthPage);
      await page.getByRole('img', { name: /event/ }).first().waitFor();
      await photo(page, 'The month on a phone, a dot on each day with an event');
      await dayOf(shortLast);
    }
    await entries(page, 'Send the invoices').last().click();
    const detail = page.getByRole('dialog', { name: 'Send the invoices' });
    await detail.getByText('Every month', { exact: true }).waitFor();
    await detail.getByText('Before every date. Only you see this.').waitFor();
    await photo(page, 'One date of it, with the reminder of the person who looks');
    await detail.getByRole('button', { name: 'Edit' }).click();
    await page.getByText('This event repeats. What you change here changes on all its dates.').waitFor();
    await photo(page, 'The form says that a change is for all dates');
  }
  const visitor = await open('guest');
  await visitor.goto(monthPage);
  await seen(visitor, month(next));
  await check('The calendar of the guest is empty', async () => await entries(visitor, 'Poster review').count() + await entries(visitor, 'Press check').count() === 0);
  await photo(visitor, 'The same month for a guest who is not invited');
}
