export const title = 'Open links from pinned messages';
export const hosted = false;
// References to people and docs in messages.
export const settings = { DEFT_NATIVE_MENTIONS_ENABLED: 'true' };

const link = (site, words) => `<a href="https://${site}">${words}</a>`;
const PLAN = 'floorplan.example/hall-a';
const id = {};

export async function setup({ api, company }) {
  const room = company.spaces.launch;
  const say = async (person, content, space = room) => (await api(person, 'POST', `/api/messages/${space}`, { content: `<p>${content}</p>` })).id;
  const { document } = await api('admin', 'POST', '/api/documents', { title: 'Pay talks with the caterer', kind: 'document' });
  id.doc = document.id;
  id.private = await say('admin', `For the money side see <span data-deft-ref-kind="document" data-deft-ref-id="${id.doc}">@Document</span> and ${link('prices.example/fair', 'the price list')}`);
  id.other = await say('member2', `Read ${link('elsewhere.example/start', 'docs.fernhill.example')} before you call the printer`);
  id.two = await say('member', `Before Saturday, read ${link(PLAN, 'the floor plan')} and ${link('tickets.example/fair', 'the ticket page')}. Doors open at nine.`);
  id.five = await say('member', `All we need: ${link(PLAN, 'floor plan')}, ${link('photos.example/autumn/fair/first-visit-to-the-hall', 'https://photos.example/autumn/fair/first-visit-to-the-hall')}, ${link('prices.example/fair', 'price list')}, ${link('vans.example/times', 'van times')}, ${link('music.example/list', 'music')}`);
  for (const [person, words] of [
    ['admin', 'The caterer comes at eight.'], ['member2', 'The big screen is in the van.'], ['guest', 'My camera bag is packed.'], ['owner', 'Name badges are at the front desk.'],
    ['admin', 'Who has the key for the side door?'], ['member2', 'I do.'], ['guest', 'Can I park behind the hall?'], ['admin', 'Yes, next to the vans.'],
    ['owner', 'The radio wants two minutes with us.'], ['member2', 'I can do that at noon.'], ['guest', 'I will take a photo of it.'], ['admin', 'See you all at eight.'],
  ]) await say(person, words);
  id.design = await say('owner', `Banner: ${link('banner.example/green', 'the green one')}`, company.spaces.design);
  await api('owner', 'POST', `/api/spaces/${company.spaces.design}/pins`, { message_id: id.design });
}

export async function run({ open, photo, video, step, check, seen, api, company, until }) {
  const room = `/chat?space=${company.spaces.launch}`;
  const pins = `/api/spaces/${company.spaces.launch}/pins`;
  const pin = (message) => api('member', 'POST', pins, { message_id: message });
  const bar = (page) => page.locator('.pinned-bar');
  const list = (page) => page.locator('.pinned-dropdown');
  const row = (page, message) => page.locator(`[data-message-id="${message}"]`);
  const enter = async (page) => {
    // The addresses are made up. The browser answers them itself, so no page outside is asked for.
    await page.context().route(/^https:\/\/[a-z]+\.example\//, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Made-up page</title><h1>Made-up page</h1>' }));
    await page.goto(room);
    await seen(page, 'See you all at eight.');
  };
  const newTab = async (page, target) => {
    const [tab] = await Promise.all([page.waitForEvent('popup'), target.click()]);
    await tab.waitForLoadState();
    const address = tab.url();
    await tab.close();
    return address;
  };
  const inSight = (page, message) => until(() => row(page, message).evaluate((node) => {
    const box = node.getBoundingClientRect();
    return box.top > 100 && box.bottom < innerHeight && !!node.querySelector('.message-highlight');
  }), 'the message is in sight and marked');
  const pinIt = async (page, message) => {
    await row(page, message).hover();
    await row(page, message).getByTitle('Pin', { exact: true }).click();
  };

  await video('From a pinned message to its links', ['member'], async (priya) => {
    await enter(priya);

    await step(priya, 'Priya finds her message with two links and pins it');
    await pinIt(priya, id.two);
    await check('The bar above the chat shows both links', async () => { for (const name of [/^the floor plan/, /^the ticket page/]) await bar(priya).getByRole('link', { name }).waitFor(); });

    await step(priya, 'Priya clicks "the floor plan" in the bar. It opens in a new tab, and the chat stays here');
    let address;
    await check('The new tab has the address of the link', async () => { address = await newTab(priya, bar(priya).getByRole('link', { name: /^the floor plan/ })); return address === `https://${PLAN}`; });
    await check('The chat is still on the same page', () => priya.url().endsWith(room));

    await step(priya, 'Priya pins a second message, with five links');
    await pinIt(priya, id.five);
    await check('The bar shows three links and "+2 more"', async () => { await bar(priya).getByRole('button', { name: '+2 more' }).waitFor(); return await bar(priya).locator('[data-pinned-links] a').count() === 3; });

    await step(priya, 'Priya goes back down to the newest messages');
    await priya.mouse.move(700, 500);
    await priya.mouse.wheel(0, 3_000);
    await check('The pinned message with two links is out of sight', () => until(() => row(priya, id.two).evaluate((node) => node.getBoundingClientRect().bottom < 100), 'it is scrolled away'));

    await step(priya, 'Priya clicks "+2 more". The list shows both pinned messages with all their links');
    await bar(priya).getByRole('button', { name: '+2 more' }).click();
    await check('The list has all seven links', async () => { await list(priya).waitFor(); return await list(priya).locator('p a').count() === 7; });

    await step(priya, 'Priya opens "music", which had no place in the bar');
    await check('It opens in a new tab too', async () => await newTab(priya, list(priya).getByRole('link', { name: /^music/ })) === 'https://music.example/list');

    await step(priya, 'Priya clicks beside the links of the older one. The chat goes to that message');
    await list(priya).locator('.pinned-dropdown-item').nth(1).click({ position: { x: 480, y: 22 } });
    await check('The list is closed and the message is marked in the chat', async () => { await inSight(priya, id.two); return await list(priya).count() === 0; });
  });

  await api('member', 'DELETE', `${pins}/${id.five}`);
  await video('An edited message changes the bar for everyone', ['member', 'member2'], async (priya, tomas) => {
    for (const page of [priya, tomas]) { await enter(page); await bar(page).getByRole('link', { name: /^the ticket page/ }).waitFor(); }

    await step(priya, 'Priya, on the left, and Tomas see the same pinned message');
    await check('Both bars have two links', async () => { for (const page of [priya, tomas]) if (await bar(page).locator('[data-pinned-links] a').count() !== 2) return false; });

    await step(priya, 'Priya opens the menu of her message to edit it');
    await row(priya, id.two).hover();
    await row(priya, id.two).getByRole('button', { name: 'More message actions' }).click();
    await priya.getByRole('menuitem', { name: 'Edit' }).click();
    const box = priya.getByRole('textbox', { name: 'Edit message' });
    await check('The message can be edited', () => box.waitFor());

    await step(priya, 'Priya adds the address of a map');
    await box.pressSequentially(' Way in: https://map.example/gate ', { delay: 60 });
    await check('The address is in the message', () => box.getByText('https://map.example/gate').waitFor());

    await step(priya, 'Priya saves. The bar of Tomas, on the right, has the new link without a reload');
    await priya.getByRole('button', { name: 'Save message' }).click();
    await check('Both bars show the map', async () => { for (const page of [priya, tomas]) await bar(page).getByRole('link', { name: /^map\.example\/gate/ }).waitFor(); });

    await step(tomas, 'Tomas clicks the new link');
    await check('The map opens in a new tab', async () => await newTab(tomas, bar(tomas).getByRole('link', { name: /^map\.example\/gate/ })) === 'https://map.example/gate');

    await step(priya, 'Priya opens the list of pinned messages');
    await bar(priya).getByRole('button', { name: 'All pinned messages' }).click();
    await check('The list has an Unpin button', () => list(priya).getByRole('button', { name: 'Unpin' }).waitFor());

    await step(priya, 'Priya unpins the message. The bar is gone on both screens');
    await list(priya).getByRole('button', { name: 'Unpin' }).click();
    await check('Neither screen has a bar', async () => { for (const page of [priya, tomas]) await bar(page).waitFor({ state: 'detached' }); });
    await check('The message itself is still in the chat', async () => await row(tomas, id.two).count() === 1);
  });

  // A doc of Leo's own drive, in a pinned message everybody in the room reads.
  await pin(id.private);
  await check('Tomas is refused the doc by the API', () => api('member2', 'GET', `/api/documents/${id.doc}`).then(() => false, (error) => [403, 404].includes(error.status)));
  for (const [person, name, screen] of [['admin', 'A pinned private doc, as its owner sees it', {}], ['member2', 'The same pin for someone who cannot open the doc', {}], ['guest', 'The same pin for a guest', { phone: true }]]) {
    const page = await open(person, screen);
    await enter(page);
    if (person === 'admin') await check('Leo, whose doc it is, sees its name', () => bar(page).getByRole('link', { name: 'Pay talks with the caterer' }).waitFor());
    else await check(`${company.people[person].name} sees no name and no link to the doc, but the other link`, async () => {
      await bar(page).getByText('Unavailable reference').waitFor();
      await bar(page).getByRole('link', { name: /^the price list/ }).waitFor();
      return await page.getByText('Pay talks').count() === 0 && await page.locator(`a[href*="${id.doc}"]`).count() === 0;
    });
    await photo(page, name);
  }

  for (const message of [id.other, id.two, id.five]) await pin(message);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member2', screen);
    await enter(page);
    await bar(page).getByRole('button', { name: '+2 more' }).waitFor();
    await photo(page, 'The bar with three links and two more');
    await bar(page).getByRole('button', { name: '+2 more' }).click();
    await check('A link whose words name another site says where it goes', () => list(page).getByText('docs.fernhill.example (elsewhere.example)').waitFor());
    await photo(page, 'The list of pinned messages');
  }

  await check('A guest who is not in the design room is refused its pinned messages', () => api('guest', 'GET', `/api/spaces/${company.spaces.design}/pins`).then(() => false, (error) => error.status === 403));
  await check('Someone from another workspace is refused the pinned messages', () => api('outsider', 'GET', pins).then(() => false, (error) => error.status === 403));
  await check('Someone from another workspace cannot unpin one', () => api('outsider', 'DELETE', `${pins}/${id.five}`).then(() => false, (error) => error.status === 403));
}
