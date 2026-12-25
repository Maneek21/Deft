import { fitsWith, keyboard, sideways } from '../phone.mjs';

export const title = 'On a phone: the workspace, your data, sign-ins, usage';
export const hosted = false;
export const phones = true;

export async function run({ open, photo, check, seen, until, company }) {
  const fits = fitsWith(check);
  for (const [device, theme, who, zone, name] of [['pixel', 'light', 'member', 'Europe/Athens', 'Fernhill & Sons'], ['iphone', 'dark', 'member2', 'Asia/Tokyo', 'Fernhill Studio']]) {
    const owner = await open('owner', { device, theme });
    await owner.goto('/settings/workspace');
    await owner.getByLabel('Workspace name').fill(name);
    await owner.getByRole('button', { name: 'Save name' }).tap();
    await check(`The name is saved, ${device}`, () => owner.locator('[data-app-bar]').getByText(name).waitFor());
    const picker = owner.getByRole('combobox', { name: 'Workspace time zone' });
    await keyboard(owner, async () => {
      await picker.tap();
      await picker.fill(zone.split('/')[1]);
      await owner.getByRole('option', { name: zone }).tap();
    });
    await owner.getByRole('button', { name: 'Save time zone' }).tap();
    await check(`The time zone is saved, ${device}`, () => until(async () => await picker.inputValue() === zone, 'the zone'));
    // The word that it is saved stands over the lower edge for a moment.
    await owner.getByRole('heading', { level: 1 }).scrollIntoViewIfNeeded();
    await fits(owner, `Workspace, ${device}`);
    await photo(owner, 'The workspace');
    await owner.goto('/settings/usage');
    await seen(owner, 'No answers yet.');
    await fits(owner, `Usage, ${device}`);
    await photo(owner, 'Usage');

    // The name of a channel is changed where it stands, as large as it is.
    await owner.goto(`/chat?space=${company.spaces.launch}`);
    await sideways(owner, async () => {
      await owner.locator('h2.deft-place-title').filter({ hasText: 'launch' }).dblclick();
      const field = owner.locator('input.deft-place-title');
      await field.waitFor();
      await check(`The name keeps its size while it is changed, sideways, ${device}`, () => field.evaluate((el) => getComputedStyle(el).fontSize === '23px'));
      // The name of a sender is a link in the text and as high as its line.
      await fits(owner, `A channel is renamed, sideways, ${device}`, Object.values(company.people).map((person) => person.name));
      await photo(owner, 'A channel is renamed, sideways');
      await field.press('Escape');
    });

    const page = await open(who, { device, theme });
    await page.goto('/settings');
    await page.getByRole('link', { name: 'Download your data' }).filter({ visible: true }).first().tap().catch(() => page.goto('/settings/your-data'));
    await page.getByRole('button', { name: 'Make my file' }).tap();
    const download = page.getByRole('button', { name: 'Download', exact: true });
    await download.waitFor({ timeout: 60_000 });
    await check(`The file comes, ${device}`, async () => /\.zip$/.test((await Promise.all([page.waitForEvent('download'), download.tap()]))[0].suggestedFilename()));
    await fits(page, `Download your data, ${device}`);
    await photo(page, 'Your data');
    await page.goto('/settings/profile');
    await page.getByRole('tab', { name: 'Security' }).tap();
    const list = page.locator('section[aria-labelledby="sign-ins-heading"]');
    await list.getByRole('listitem').getByRole('button').last().tap();
    const question = page.getByRole('dialog', { name: 'Sign out there?' });
    await question.waitFor();
    await fits(page, `Sign out there, ${device}`);
    await photo(page, 'Sign out there');
    await sideways(page, async () => { await fits(page, `Sign out there, sideways, ${device}`); });
    await question.getByRole('button', { name: 'Sign out' }).tap();
    await check(`That one is signed out, ${device}`, () => question.waitFor({ state: 'detached' }));
  }
}
