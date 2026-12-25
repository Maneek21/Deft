export const title = 'Knowledge: pages made once, with an address, a name for each change and words that are not lost';
export const hosted = false;
// The answer to one request is thrown away on purpose, after the server stored the page.
export const expected = [/net::ERR_FAILED POST \/api\/wiki$/, /Failed to load resource: net::ERR_FAILED .*\/api\/wiki$/,
  // An entry without its text, as the app sent it before.
  /500 \(.*\/knowledge\//, /^500 PATCH \/api\/spaces\/.*\/knowledge\//];

const shortly = { timeout: 4_000 };

export async function setup({ api, company }) {
  const page = (who, title, content, more = {}) => api(who, 'POST', '/api/wiki', { title, content, type: 'fact', scope: 'org', confidence: 1, tags: [], ...more });
  const ships = await page('member', 'The fair opens on Saturday at ten', 'We open the doors at ten. The market square was too small.', { type: 'decision', summary: 'Doors open at ten on Saturday.' });
  await page('admin', 'Posters are printed on recycled paper', 'The print shop keeps it in stock.', { type: 'decision', confidence: 0.8, summary: 'A3, recycled, matte.' });
  const desk = await page('owner', 'Hall contacts', 'The hall desk answers from eight to four.', { type: 'resource', confidence: 0.9, summary: 'Who to call about the hall.' });
  await api('member2', 'PATCH', `/api/wiki/${desk.slug}`, { content: 'The hall desk answers from eight to five.' });
  await api('admin', 'PATCH', `/api/decisions/${ships.id}`, { is_reversed: true });
  await api('member', 'POST', `/api/spaces/${company.spaces.design}/knowledge`, { type: 'fact', title: 'Banner colour', content: 'Green, number 7.' });
}

export async function run({ open, photo, video, step, check, seen, api, expect, until }) {
  const pages = async (title) => (await api('member', 'GET', '/api/wiki?limit=100')).pages.filter((page) => page.title === title).length;
  /** The server gets the request and stores the page; its answer never arrives. */
  const loseAnswer = (page) => page.route('**/api/wiki', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fetch();
    return route.abort('failed');
  });
  const write = async (page, title) => {
    await page.getByRole('button', { name: 'New', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Create page' });
    await form.getByRole('textbox', { name: 'Title' }).fill(title);
    await form.getByRole('textbox', { name: 'Content' }).fill('The keys are at the front desk.');
    await form.getByRole('textbox', { name: 'Title' }).scrollIntoViewIfNeeded();
    return form;
  };

  // A new page whose answer was lost: said where it is seen, and made once.
  for (const [screen, title] of [[{}, 'Where the keys are'], [{ phone: true }, 'Where the spare keys are']]) {
    const page = await open('member', screen);
    await page.goto('/knowledge?view=pages');
    await seen(page, 'Hall contacts');
    await loseAnswer(page);
    const form = await write(page, title);
    await form.getByRole('button', { name: 'Create', exact: true }).click();
    const said = form.getByText('The page could not be created. What you wrote is still here.');
    await check('The words about the lost answer are in view', async () => { await said.waitFor(shortly); await expect(said).toBeInViewport({ ratio: 1, timeout: 2_000 }); });
    await photo(page, 'A new page whose answer was lost');
    await page.unroute('**/api/wiki');
    await form.getByRole('button', { name: 'Create', exact: true }).click();
    await form.waitFor({ state: 'detached' });
    await seen(page, title);
    await check('Pressing Create again made no second page', async () => { const n = await pages(title); if (n !== 1) throw new Error(`${n} pages`); });
    await photo(page, 'The list after pressing Create again');
  }

  // A decision taken back keeps its number.
  const dark = await open('member', { theme: 'dark' });
  await dark.goto('/knowledge?view=pages');
  const row = dark.locator('[data-wiki-row]').filter({ hasText: 'The fair opens on Saturday at ten' });
  await row.waitFor();
  await check('The reversed decision still says 100% confidence', async () => { await expect(row).toContainText('Reversed', shortly); await expect(row).toContainText('100% confidence', shortly); });
  await photo(dark, 'A reversed decision keeps its confidence');

  // The list of changes.
  for (const screen of [{}, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto('/knowledge?view=activity');
    await seen(page, 'Hall contacts');
    await check('Each change names who made it, and the reversed decision is there', async () => {
      await page.getByText('Tomas Lindqvist').first().waitFor(shortly);
      await page.getByText('reverse', { exact: true }).waitFor(shortly);
    });
    await photo(page, 'The list of changes');
  }

  // A page opened from the list is in the address, also after a reload.
  const linked = await open('member');
  await linked.goto('/knowledge?view=pages');
  await linked.locator('[data-wiki-row]').filter({ hasText: 'Hall contacts' }).getByRole('button').first().click();
  await linked.getByRole('heading', { name: 'Hall contacts' }).waitFor();
  await linked.waitForTimeout(500);
  await linked.reload();
  await check('A reload keeps the page', () => linked.getByRole('heading', { name: 'Hall contacts', level: 1 }).waitFor(shortly));
  await photo(linked, 'The opened page after a reload');

  // Typed words are not thrown away.
  for (const screen of [{}, { theme: 'dark' }]) {
    const page = await open('member', screen);
    await page.goto('/knowledge?slug=hall-contacts');
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('textbox', { name: 'Content' }).fill('The hall desk answers until six on Fridays.');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await check('Cancel asks before the typed words go', () => page.getByRole('dialog', { name: 'Discard what you wrote?' }).waitFor(shortly));
    await photo(page, 'Cancel with typed words');
  }

  // An emptied entry of a channel.
  for (const screen of [{}, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(`/chat?space=${(await api('member', 'GET', '/api/spaces')).find((space) => space.name === 'design').id}`);
    await seen(page, 'Agreed, take the green one.');
    await openPanel(page);
    await page.getByText('Banner colour').click();
    await page.getByRole('button', { name: 'Edit', exact: true }).last().click();
    await page.getByRole('textbox', { name: 'Details' }).fill('');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await check('The field says that it needs a text', () => page.getByText('Write some text. An entry cannot be emptied.').waitFor(shortly));
    await photo(page, 'An emptied entry of a channel');
  }

  await video('A decision is taken back, and the list of changes says by whom', ['member', 'admin'], async (priya, leo) => {
    await priya.goto('/knowledge?view=pages');
    await seen(priya, 'Posters are printed on recycled paper');
    await leo.goto('/knowledge?view=stats');
    await seen(leo, 'Total Pages');
    const poster = priya.locator('[data-wiki-row]').filter({ hasText: 'Posters are printed on recycled paper' });

    await step(priya, 'Priya, on the left, takes back a decision with 80% confidence');
    await poster.getByRole('button', { name: 'Reverse', exact: true }).click();
    await check('She is asked first', () => priya.getByRole('dialog', { name: 'Reverse decision' }).waitFor());
    await step(priya, 'She confirms it');
    await priya.getByRole('dialog').getByRole('button', { name: 'Reverse', exact: true }).click();
    await check('It is reversed and still says 80%', async () => { await expect(poster).toContainText('Reversed', shortly); await expect(poster).toContainText('80% confidence', shortly); });
    await step(leo, 'Leo, on the right, opens the list of changes');
    await leo.getByRole('tab', { name: 'Activity' }).click();
    await check('It names Priya beside the reversed decision', () => leo.getByText('reverse', { exact: true }).nth(1).waitFor(shortly));
    await step(leo, 'Leo opens the page from the list');
    await leo.getByRole('button', { name: 'Posters are printed on recycled paper' }).first().click();
    await leo.getByRole('heading', { name: 'Posters are printed on recycled paper' }).waitFor();
    await check('The address names the page', () => until(() => leo.url().includes('slug=posters-are-printed'), 'the address', 4_000));
    await step(priya, 'Priya makes the decision active again');
    await poster.getByRole('button', { name: 'Re-activate' }).click();
    await priya.getByRole('dialog').getByRole('button', { name: 'Re-activate' }).click();
    await check('It is active and still says 80%', async () => { await expect(poster).toContainText('Active', shortly); await expect(poster).toContainText('80% confidence', shortly); });
    await step(leo, 'Leo goes back to the list of changes');
    await leo.getByRole('button', { name: 'Back to Knowledge' }).click();
    await check('The newest change is there without a reload', () => leo.getByText('reactivate', { exact: true }).waitFor(shortly));
    await step(priya, 'Priya opens the same list');
    await priya.getByRole('tab', { name: 'Activity' }).click();
    await check('Both changes are there with her name', async () => {
      for (const change of ['reactivate', 'reverse']) await priya.getByText(change, { exact: true }).first().waitFor(shortly);
      await priya.getByText('Priya Anand').first().waitFor(shortly);
    });
    await step(priya, 'She goes back to the pages');
    await priya.getByRole('tab', { name: 'Pages' }).click();
    await check('The decision is in the list, active, with 80%', () => expect(poster).toContainText('80% confidence', shortly));
  });
}

/** The channel's Knowledge panel, from its header: a button of its own, or an entry in the menu on a phone. */
async function openPanel(page) {
  const button = page.getByRole('button', { name: 'Open knowledge panel' }).filter({ visible: true });
  if (await button.count()) return button.click();
  await page.getByRole('button', { name: 'More space actions' }).filter({ visible: true }).click();
  await page.getByText('Open knowledge panel').filter({ visible: true }).click();
}
