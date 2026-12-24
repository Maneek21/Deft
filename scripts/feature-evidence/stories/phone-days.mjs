import { fitsWith, keyboard, sideways } from '../phone.mjs';

export const title = 'On a phone: events, sections, pinned links, a shared screen and agents';
export const hosted = false;
export const phones = true;

const rooms = {};
let agent;

export async function setup({ api, company }) {
  for (const name of ['posters', 'catering']) {
    rooms[name] = (await api('owner', 'POST', '/api/spaces', { name, type: 'public' })).id;
    await api('owner', 'POST', `/api/spaces/${rooms[name]}/members`, { user_id: company.people.member.id });
  }
  const { id } = await api('owner', 'POST', `/api/messages/${company.spaces.launch}`, { content: '<p>See <a href="https://plan.example/hall">the floor plan</a> and <a href="https://tickets.example">the ticket page</a>.</p>' });
  rooms.message = id;
  agent = (await api('owner', 'POST', '/api/agent-employees', { name: 'Atlas', role: 'custom', job_title: 'Keeps the board tidy', runtime_kind: 'custom', system_prompt: 'Helps.' })).employee;
}

export async function run({ open, photo, check, seen, until, company }) {
  const fits = fitsWith(check);
  const launch = `/chat?space=${company.spaces.launch}`;
  for (const [device, theme, room, section] of [['pixel', 'light', 'posters', 'Autumn'], ['iphone', 'dark', 'catering', 'Suppliers']]) {
    const page = await open('member', { device, theme });
    const tomas = await open('member2', { device, theme });
    const name = `Poster review ${device}`;

    // An event that repeats, with a link and somebody else, who answers and wants a reminder.
    await page.goto('/calendar?view=day');
    await page.getByRole('button', { name: 'New', exact: true }).tap();
    const form = page.getByRole('dialog', { name: 'New event' });
    await form.getByLabel('Title').fill(name);
    await form.getByRole('button', { name: /^Repeats/ }).tap();
    await page.getByRole('menuitemradio', { name: 'Every week' }).tap();
    await form.getByLabel('Meeting link address').fill('https://meet.example.com/fair');
    await keyboard(page, async () => {
      await form.getByLabel('Attendees').fill('Tomas');
      await form.getByRole('button', { name: /Tomas Lindqvist/ }).tap();
      await fits(page, `A new event, ${device}`);
      await photo(page, 'A new event, over the keyboard');
      await form.getByRole('button', { name: 'Create event' }).tap();
    });
    await form.waitFor({ state: 'detached' });
    await tomas.goto('/calendar?view=day');
    await tomas.getByText(name).filter({ visible: true }).first().tap();
    const event = tomas.getByRole('dialog', { name });
    await event.getByRole('button', { name: 'Yes', exact: true }).tap();
    await event.getByRole('button', { name: /^Remind me/ }).tap();
    await tomas.getByRole('menuitemradio', { name: '10 minutes before' }).tap();
    await event.getByRole('button', { name: 'Remind me: 10 minutes before' }).waitFor();
    await fits(tomas, `An event, ${device}`);
    await photo(tomas, 'An event with a reply and a reminder');
    await sideways(tomas, async () => { await fits(tomas, `An event, sideways, ${device}`); });

    // A section of one's own in the side menu.
    await page.goto(launch);
    await page.getByRole('button', { name: 'Open navigation' }).tap();
    await page.getByRole('button', { name: 'New section' }).tap();
    await page.getByRole('dialog', { name: 'New section' }).getByLabel('Name').fill(section);
    await page.getByRole('button', { name: 'Create section' }).tap();
    await page.getByRole('button', { name: `Options for ${room}`, exact: true }).tap();
    await page.getByRole('menuitemradio', { name: section }).tap();
    await check(`The channel is in the section, ${device}`, () => page.getByRole('group', { name: section, exact: true }).locator(`a[href="/chat?space=${rooms[room]}"]`).waitFor());
    await fits(page, `The side menu, ${device}`);
    await photo(page, 'Sections in the side menu');

    // Links of a pinned message.
    await page.goto(launch);
    const message = page.locator(`[data-message-id="${rooms.message}"]`);
    await message.scrollIntoViewIfNeeded();
    await message.getByRole('button', { name: 'Open message actions' }).tap();
    await page.getByRole('menuitem', { name: /^(Pin|Unpin)( message)?$/ }).or(page.getByRole('button', { name: /^(Pin|Unpin)( message)?$/ })).filter({ visible: true }).first().tap();
    if (device === 'pixel') await check('The pinned links are above the chat', () => page.locator('[data-pinned-links]').getByRole('link', { name: /^the floor plan/ }).waitFor());
    await photo(page, device === 'pixel' ? 'Pinned links' : 'Unpinned again');

    // A call in which somebody shares a screen from a computer.
    const leo = await open('admin');
    await leo.goto(launch);
    await leo.getByRole('button', { name: /^Start a huddle in/ }).filter({ visible: true }).click();
    await page.getByRole('button', { name: /^Join huddle in/ }).filter({ visible: true }).first().tap();
    await seen(page, /2 people/);
    await page.getByRole('button', { name: /^(Expand huddle|Open huddle in)/ }).filter({ visible: true }).first().tap();
    await leo.getByRole('button', { name: /^(Expand huddle|Open huddle in)/ }).filter({ visible: true }).first().click();
    await leo.getByRole('button', { name: 'Share screen' }).first().click();
    await seen(page, 'Leo is sharing their screen');
    await check(`The shared screen shows, ${device}`, () => until(() => page.locator('video').evaluateAll((all) => all.some((video) => video.videoWidth > 0 && video.getBoundingClientRect().width > 200)), 'a picture'));
    await fits(page, `A shared screen, ${device}`);
    await check(`A picture of the shared screen, ${device}`, async () => { await page.waitForTimeout(500); });
    await leo.getByRole('button', { name: 'Leave huddle' }).first().click();
    await page.getByRole('button', { name: 'Leave huddle' }).filter({ visible: true }).first().tap();

    // One's own Claude, and an agent that starts on a schedule.
    await page.goto('/settings/mcp-access');
    if (device === 'pixel') await page.locator('[data-personal-agents]').getByRole('button', { name: 'Connect Claude' }).tap();
    const steps = page.locator('[data-personal-agents] summary').first();
    await steps.waitFor();
    if (device === 'iphone') await steps.tap();
    await steps.scrollIntoViewIfNeeded();
    await fits(page, `Your own Claude, ${device}`);
    await photo(page, 'Your own Claude');
    const owner = await open('owner', { device, theme });
    // A long page: only the page scrolls, not the app with its bar.
    await owner.goto(`/settings/agent-employees/${agent.id}/access`);
    const last = owner.getByRole('group', { name: 'What this agent can do' });
    await last.waitFor();
    await check(`The app is as tall as the screen, ${device}`, () => owner.evaluate(() => document.documentElement.scrollHeight === innerHeight));
    await last.scrollIntoViewIfNeeded();
    // The whole choice takes a press, its two lines of text too; the circle is at the top of it.
    await check(`Each choice takes a press on its words, ${device}`, async () => {
      for (const words of ['Post messages only', 'Everything its trust level allows']) {
        await last.getByText(words, { exact: true }).tap();
        await until(() => last.getByRole('radio', { name: words }).isChecked(), words);
      }
    });
    await fits(owner, `What an agent has access to, ${device}`, ['Everything its trust level allows', 'Post messages only']);
    await photo(owner, 'What an agent has access to');
    await owner.goto(`/settings/agent-employees/${agent.id}/developer`);
    await owner.getByRole('button', { name: 'Add schedule' }).tap();
    const plan = owner.getByRole('dialog', { name: 'Add schedule' });
    await plan.getByLabel('Prompt').fill('What is still to do?');
    await plan.getByLabel('Room').selectOption({ label: '#general' });
    await plan.getByLabel('Repeats').selectOption('weekly');
    await fits(owner, `Add schedule, ${device}`);
    await photo(owner, 'An agent on a schedule');
    await plan.getByRole('button', { name: 'Save' }).tap();
    await check(`The schedule is on, ${device}`, () => seen(owner, 'What is still to do?'));
  }
}
