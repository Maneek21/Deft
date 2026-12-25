export const title = 'Answer an event, and join its meeting';
export const hosted = false;

const MEET = 'https://meet.google.com/abc-defg-hij';
const ids = {};

export async function setup({ api, company }) {
  const { people, spaces } = company;
  // Everybody works in the same place, so a time reads the same on every screen.
  for (const who of ['owner', 'admin', 'member', 'member2', 'guest']) await api(who, 'PATCH', '/api/auth/me', { timezone: process.env.TZ });
  ids.budget = (await api('owner', 'POST', '/api/spaces', { name: 'budget-talks', type: 'private' })).id;
  const day = new Date();
  const at = (hour) => { const time = new Date(day); time.setHours(hour, 0, 0, 0); return time.toISOString(); };
  const make = async (title, hour, who, link) => (await api('owner', 'POST', '/api/events', {
    title, start: at(hour), end: at(hour + 1), metadata: { attendees: who.map((key) => ({ name: people[key].name, email: people[key].email })) }, ...(link ? { meeting_link: link } : {}),
  })).id;
  ids.poster = await make('Poster review', 14, ['member2', 'guest']);
  ids.banner = await make('Banner colours', 16, ['member2']);
  ids.costs = await make('Costs of the fair', 18, ['member2'], { space_id: ids.budget });
  ids.rehearsal = await make('Photo rehearsal', 20, ['member', 'guest'], { url: MEET });
  await api('member', 'POST', `/api/events/${ids.rehearsal}/reply`, { response: 'accepted' });
  await api('guest', 'POST', `/api/events/${ids.rehearsal}/reply`, { response: 'tentative' });
}

const refused = (request, status) => request.then(() => false, (error) => error.status === status);

export async function run({ open, photo, video, step, check, seen, api, until, company }) {
  const event = (id) => `/calendar?event=${id}`;
  const window_ = (page, name) => page.getByRole('dialog', { name });
  const answers = (page, name) => page.getByRole('group', { name: `Your answer to ${name}` });
  const pressed = (page, name, answer) => answers(page, name).getByRole('button', { name: answer, exact: true, pressed: true }).waitFor();
  const personRow = (page, name) => page.getByTestId('event-attendee').filter({ hasText: name });

  await video('Nadia plans a walk through the hall, and people answer', ['owner', { person: 'member', phone: true }, { person: 'guest', phone: true }], async (nadia, priya, hana) => {
    const form = nadia.getByRole('dialog', { name: 'New event' });
    await nadia.goto('/calendar?view=day');
    await seen(nadia, 'Poster review');
    for (const phone of [priya, hana]) { await phone.goto('/inbox'); await seen(phone, 'Needs you'); }

    await step(nadia, 'Nadia, on the left, makes a new event');
    await nadia.getByRole('button', { name: 'New event' }).click();
    await form.getByLabel('Title').pressSequentially('Walk through the hall', { delay: 60 });
    await form.getByLabel('Start', { exact: true }).fill('11:00');
    await form.getByLabel('End', { exact: true }).fill('12:00');
    await check('The form has the title and the time', async () => await form.getByLabel('Title').inputValue() === 'Walk through the hall');

    await step(nadia, 'She adds two colleagues, Priya and Tomas, and a guest, Hana');
    for (const name of ['Priya', 'Tomas', 'Hana']) {
      await form.getByPlaceholder('Search members...').pressSequentially(name, { delay: 60 });
      await form.getByRole('button', { name: new RegExp(`${name} .*@`) }).click();
    }
    await check('All three are on the event', async () => await form.getByTestId('attendee-chip').count() === 3);

    await step(nadia, 'She saves it, and it arrives on the phones of Priya and Hana');
    await form.getByRole('button', { name: 'Create event' }).click();
    await check('Priya and Hana both have the invitation', () => Promise.all([priya, hana].map((phone) => seen(phone, 'Invitation: Walk through the hall'))));

    await step(priya, 'Priya, in the middle, presses Yes');
    await answers(priya, 'Walk through the hall').getByRole('button', { name: 'Yes', exact: true }).tap();
    await check('It no longer waits for Priya', () => priya.getByText('Invitation: Walk through the hall').waitFor({ state: 'hidden' }));

    await step(hana, 'Hana, the guest on the right, presses Maybe');
    await answers(hana, 'Walk through the hall').getByRole('button', { name: 'Maybe', exact: true }).tap();
    await check('It no longer waits for Hana', () => hana.getByText('Invitation: Walk through the hall').waitFor({ state: 'hidden' }));

    await step(nadia, 'Nadia looks at her updates: one notice with both answers');
    await nadia.goto('/inbox?lane=updates');
    await check('One notice says who is going and who may come', async () => {
      await seen(nadia, 'Going: Priya Anand. Maybe: Hana Mori');
      return await nadia.getByText('Replies: Walk through the hall').count() === 1;
    });

    await step(nadia, 'She opens it, and the event shows the answer of each person');
    await nadia.getByText('Replies: Walk through the hall').click();
    await check('Priya is going, Hana may come, Tomas has not answered', async () => {
      await personRow(nadia, 'Priya').getByText('Going').waitFor();
      await personRow(nadia, 'Hana').getByText('Maybe').waitFor();
      return !/Going|Maybe|Declined/.test(await personRow(nadia, 'Tomas').innerText());
    });

    await step(nadia, 'Nadia moves the event from 11 to 1 in the afternoon');
    await nadia.getByRole('button', { name: 'Edit' }).click();
    const change = nadia.getByRole('dialog', { name: 'Edit event' });
    await change.getByLabel('Start', { exact: true }).fill('13:00');
    await change.getByLabel('End', { exact: true }).fill('14:00');
    await check('The form has the new time', async () => await change.getByLabel('Start', { exact: true }).inputValue() === '13:00');

    await step(nadia, 'She saves. Both phones say the new time, and the answers are still there');
    await change.getByRole('button', { name: 'Save changes' }).click();
    await check('Priya and Hana read "New time"', () => Promise.all([priya, hana].map((phone) => seen(phone, 'New time: Walk through the hall'))));
    await check('Yes is still chosen for Priya and Maybe for Hana', () => Promise.all([pressed(priya, 'Walk through the hall', 'Yes'), pressed(hana, 'Walk through the hall', 'Maybe')]));

    await step(nadia, 'Nadia opens the event once more. She kept both answers');
    await nadia.getByRole('tabpanel').getByText('Walk through the hall').first().click();
    await check('The event is at 1 PM with both answers', async () => {
      await window_(nadia, 'Walk through the hall').getByText(/1:00 PM/).waitFor();
      await personRow(nadia, 'Priya').getByText('Going').waitFor();
      await personRow(nadia, 'Hana').getByText('Maybe').waitFor();
    });
  });

  await video('One button into the meeting', ['owner', 'member2'], async (nadia, tomas) => {
    await nadia.goto(`/calendar?view=day&event=${ids.poster}`);
    await window_(nadia, 'Poster review').waitFor();
    await tomas.goto('/calendar?view=day');
    await seen(tomas, 'Poster review');
    const chip = (page, name) => page.getByRole('tabpanel').getByText(name).first();
    const close = (page) => page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    const edit = nadia.getByRole('dialog', { name: 'Edit event' });

    await step(nadia, 'Nadia, on the left, edits the poster review');
    await nadia.getByRole('button', { name: 'Edit' }).click();
    await check('The form opens', () => edit.getByLabel('Meeting link address').waitFor());

    await step(nadia, 'She adds the address of a Google Meet');
    await edit.getByLabel('Meeting link address').pressSequentially(MEET, { delay: 50 });
    await check('The address is in the form', async () => await edit.getByLabel('Meeting link address').inputValue() === MEET);

    await step(nadia, 'She saves it');
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await check('The form is closed and the event is saved', () => seen(nadia, 'Event updated'));

    await step(tomas, 'Tomas, on the right, opens the event and sees Join Google Meet');
    await tomas.reload();
    await chip(tomas, 'Poster review').click();
    await check('The button goes to that address', async () => await window_(tomas, 'Poster review').getByRole('link', { name: /^Join Google Meet/ }).getAttribute('href') === MEET);

    await step(nadia, 'The talk about colours will be in a channel. Nadia chooses #design');
    await close(tomas);
    await chip(nadia, 'Banner colours').click();
    await nadia.getByRole('button', { name: 'Edit' }).click();
    await edit.getByRole('button', { name: /Where the meeting is/ }).click();
    await nadia.getByRole('menuitemradio', { name: '#design' }).click();
    await check('The form says #design', () => edit.getByRole('button', { name: /Where the meeting is/ }).getByText('#design').waitFor());

    await step(nadia, 'She saves that too');
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await check('The event is saved', () => edit.waitFor({ state: 'hidden' }));

    await step(tomas, 'Tomas opens the evening event first. It is in a private channel without him');
    await tomas.reload();
    await chip(tomas, 'Costs of the fair').click();
    await check('He reads only that he cannot open it', async () => {
      await window_(tomas, 'Costs of the fair').getByText("In a channel you can't open").waitFor();
      return await tomas.getByText('budget-talks').count() === 0;
    });

    await step(tomas, 'The talk about colours says Open #design');
    await close(tomas);
    await chip(tomas, 'Banner colours').click();
    const into = window_(tomas, 'Banner colours').getByRole('link', { name: 'Open #design' });
    await check('The button names the channel', () => into.waitFor());

    await step(tomas, 'Tomas presses it and is in the channel');
    await into.click();
    await check('The channel is open', () => seen(tomas, 'Two colours for the banner. The green one reads better.'));
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto(event(ids.rehearsal));
    await personRow(page, 'Hana').getByText('Maybe').waitFor();
    await photo(page, 'The organizer sees who is coming, and the way into the meeting');
  }
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await page.goto(event(ids.costs));
    await seen(page, "In a channel you can't open");
    await photo(page, 'Asked to come, and not in the private channel');
  }
  for (const screen of [{ phone: true }, { phone: true, theme: 'dark' }, {}]) {
    const page = await open('guest', screen);
    await page.goto('/inbox');
    await page.getByRole('link', { name: /^Join Google Meet/ }).first().waitFor();
    await photo(page, 'A guest answers and joins from the notice');
  }
  const after = await open('guest', { phone: true });
  await after.goto('/inbox?tab=activity');
  await pressed(after, 'Photo rehearsal', 'Maybe');
  await check('An answered notice still has the way into the meeting', () => after.getByRole('link', { name: /^Join Google Meet/ }).first().waitFor());
  await photo(after, 'The answered notice, under Activity');
  const form = await open('owner');
  await form.goto(event(ids.costs));
  await form.getByRole('button', { name: 'Edit' }).click();
  await form.getByRole('button', { name: /Where the meeting is/ }).getByText('#budget-talks').waitFor();
  await photo(form, 'The form, with a channel as the meeting place');

  const theirs = `/api/calendar/events/${ids.rehearsal}`;
  const answer = (who) => api(who, 'POST', `/api/events/${ids.rehearsal}/reply`, { response: 'accepted' });
  await check('A guest cannot read the event itself, only answer it', () => refused(api('guest', 'GET', theirs), 404));
  await check('A colleague who is not on the event can neither read nor answer it', async () => await refused(api('admin', 'GET', theirs), 404) && await refused(answer('admin'), 404));
  await check('Someone in another workspace can neither read nor answer it', async () => await refused(api('outsider', 'GET', theirs), 404) && await refused(answer('outsider'), 404));
  await check('Only the organizer changes the event', () => refused(api('member', 'PATCH', `/api/events/${ids.rehearsal}`, { title: 'Mine' }), 404));
  await check('What Tomas gets of the event in the private channel has neither its name nor its address', async () => {
    const said = JSON.stringify(await api('member2', 'GET', `/api/calendar/events/${ids.costs}`));
    return !said.includes('budget-talks') && !said.includes(ids.budget);
  });
  const other = await open('admin');
  await other.goto('/calendar?view=day');
  await seen(other, 'New event');
  await check('Leo, who is on none of them, sees none of these events', async () => await until(async () => await other.getByText(/Poster review|Photo rehearsal|Costs of the fair/).count() === 0, 'no event shows'));
  await photo(other, 'The same day for a colleague who is on none of them');
}
