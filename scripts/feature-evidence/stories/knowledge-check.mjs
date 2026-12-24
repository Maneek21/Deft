export const title = 'The nightly check of Knowledge keeps every page';
export const hosted = false;

const DAY = 86_400_000;
const KEYS = 'Where the spare keys are';
const PRINTER = 'How to reset the label printer';
const OWN = 'My notes from the supplier call';
const LUNCH = 'Old lunch order';
const edited = new Date(Date.now() - 124 * DAY);
const removed = new Date(Date.now() - 20 * DAY);
const text = (date) => date.toISOString().replace('Z', '');
/** How the list shows a date that is more than a week ago. */
const shown = (date) => date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: process.env.TZ });

export async function setup({ api, db }) {
  for (const [name, content, confidence, scope] of [
    [KEYS, 'In the blue tin on the top shelf of the store room.', 0.4, 'org'],
    [PRINTER, 'Hold the green button for ten seconds, then feed one label.', 0.2, 'org'],
    [OWN, 'They can deliver on Thursdays. Ask again about the discount.', 0.2, 'user'],
    [LUNCH, 'Twelve sandwiches, two without cheese.', 0.2, 'org'],
  ]) {
    const page = await api('member', 'POST', '/api/wiki', { title: name, content, type: 'fact', scope, confidence });
    await db('UPDATE wiki_pages SET created_at = $2, updated_at = $2 WHERE id = $1', [page.id, text(edited)]);
    await db('UPDATE wiki_ops_log SET created_at = $2 WHERE page_id = $1', [page.id, text(edited)]);
    if (name !== OWN && name !== LUNCH) continue;
    // What the check of an earlier version left behind: the page deleted, and its note right after.
    await db('UPDATE wiki_pages SET is_deleted = true, updated_at = $2 WHERE id = $1', [page.id, text(removed)]);
    await db(`INSERT INTO wiki_ops_log (id, org_id, operation, page_id, details, performed_by, created_at)
      SELECT gen_random_uuid()::text, org_id, 'lint', id, jsonb_build_object('issue', 'decayed', 'message', 'Page "' || title || '" soft-deleted due to confidence below 0.3'), 'system', $2
      FROM wiki_pages WHERE id = $1`, [page.id, text(new Date(removed.getTime() + 5))]);
  }
}

export async function run({ open, photo, video, step, check, seen, api, clock }) {
  const row = (page, name) => page.locator('[data-wiki-row]').filter({ hasText: name });
  const tab = (page, name) => page.getByRole('tab', { name, exact: true });
  const pagesOf = async (who) => (await api(who, 'GET', '/api/wiki?limit=100')).pages;
  const has = async (who, names) => {
    const titles = (await pagesOf(who)).map((page) => page.title).sort();
    if (titles.join() !== [...names].sort().join()) throw new Error(`Pages: ${titles.join(', ') || 'none'}`);
  };
  const facts = async (name) => { const page = (await pagesOf('member')).find((entry) => entry.title === name); return page && [page.confidence, page.version, page.updated_at].join(' '); };
  const guestSees = async () => JSON.stringify([
    (await pagesOf('guest')).map((page) => page.id), (await api('guest', 'GET', '/api/wiki/log')).total,
    (await api('guest', 'GET', '/api/wiki/doctor')).summary, (await api('guest', 'GET', '/api/wiki/stats')).total,
  ]);

  const before = { keys: await facts(KEYS), printer: await facts(PRINTER), guest: await guestSees() };
  const first = await open('member');
  await first.goto('/knowledge?view=pages');
  await seen(first, KEYS);
  await photo(first, 'Before the night. Two old pages are listed, two others were removed by the earlier check');

  await video('A night passes and no page is lost', ['member'], async (priya) => {
    await priya.goto('/knowledge?view=pages');
    await seen(priya, KEYS);

    await step(priya, `Two old pages, 40% and 20% sure, last edited on ${shown(edited)}. Two more were removed by the earlier check`);
    await check('Only the two pages are listed', async () => { await row(priya, PRINTER).waitFor(); await has('member', [KEYS, PRINTER]); });

    await step(priya, 'The night comes and the check runs. Priya opens Knowledge in the morning');
    await clock.run('wiki-lint');
    await priya.reload();
    await check('All four pages are there, the two removed ones too', async () => {
      for (const name of [KEYS, PRINTER, OWN, LUNCH]) await row(priya, name).waitFor();
    });
    await step(priya, 'All four are listed. The two old pages kept their confidence and their date');
    await check('The two old pages have the same confidence, version and date as before', async () => await facts(KEYS) === before.keys && await facts(PRINTER) === before.printer);
    await check('The list shows their confidence and the day they were really last edited', async () => {
      await row(priya, KEYS).getByText('40%').waitFor();
      await row(priya, PRINTER).getByText('20%').waitFor();
      for (const name of [KEYS, PRINTER]) await row(priya, name).getByText(shown(edited), { exact: true }).waitFor();
    });
    await check('A page that came back has the confidence it had', () => row(priya, OWN).getByText('20%').waitFor());

    await step(priya, 'Activity says what the check noted, and which pages are back');
    await tab(priya, 'Activity').click();
    await check('An entry says that her own page is back', async () => {
      const entry = priya.getByText(`Page "${OWN}" is back.`);
      await entry.scrollIntoViewIfNeeded();
      await entry.waitFor();
    });

    await step(priya, 'The health check lists the old pages for review');
    await tab(priya, 'Doctor').click();
    await check('Both old pages are under Stale pages', async () => {
      const stale = priya.locator('.deft-soft-card').filter({ has: priya.getByRole('heading', { name: 'Stale pages' }) });
      for (const name of [KEYS, PRINTER]) await stale.getByText(name).waitFor();
    });
    await check('With the day they were last edited, not the day of the check', async () => {
      const { issues } = await api('member', 'GET', '/api/wiki/doctor');
      const days = issues.stale.filter((page) => [KEYS, PRINTER].includes(page.title)).map((page) => page.updated_at.slice(0, 10));
      return days.length === 2 && days.every((day) => day === text(edited).slice(0, 10));
    });

    await step(priya, 'Priya does not need the lunch order any more. She opens it');
    await tab(priya, 'Pages').click();
    await row(priya, LUNCH).getByRole('button').first().click();
    await check('The page opens', () => seen(priya, 'Twelve sandwiches'));

    await step(priya, 'She deletes it on purpose');
    await priya.getByRole('button', { name: 'Delete', exact: true }).click();
    await priya.locator('.deft-btn-danger').click();
    await check('It is gone from the list, the others stay', async () => {
      await row(priya, OWN).waitFor();
      await row(priya, LUNCH).waitFor({ state: 'detached' });
    });

    await step(priya, 'The next night the check runs again. What she deleted stays deleted');
    await clock.run('wiki-lint');
    await priya.reload();
    await check('Three pages are listed and the lunch order is not', async () => {
      for (const name of [KEYS, PRINTER, OWN]) await row(priya, name).waitFor();
      await has('member', [KEYS, PRINTER, OWN]);
    });
    await check('The two old pages are still as they were', async () => await facts(KEYS) === before.keys && await facts(PRINTER) === before.printer);
  });

  for (const [title, screen] of [
    ['After two nights. The old pages and her own page are there, only the one she deleted is not', {}],
    ['The same list in dark mode', { theme: 'dark' }],
    ['The same list on a phone', { phone: true }],
  ]) {
    const page = await open('member', screen);
    await page.goto('/knowledge?view=pages');
    await row(page, OWN).waitFor();
    await photo(page, title);
  }

  const doctor = await open('member');
  await doctor.goto('/knowledge?view=doctor');
  await seen(doctor, 'Stale pages');
  await photo(doctor, 'The health check lists the old pages for review', { whole: true });
  const activity = await open('member');
  await activity.goto('/knowledge?view=activity');
  await seen(activity, 'is back.');
  await photo(activity, 'Activity says which pages are back', { whole: true });

  const tomas = await open('member2');
  await tomas.goto('/knowledge?view=pages');
  await row(tomas, KEYS).waitFor();
  await check('Tomas sees the two shared pages and not Priya’s own page', async () => {
    await has('member2', [KEYS, PRINTER]);
    if (await tomas.getByText(OWN).count()) throw new Error('Her own page shows');
  });
  await check('Nothing in his Activity or health check names it', async () => {
    const all = JSON.stringify([await api('member2', 'GET', '/api/wiki/log?limit=100'), await api('member2', 'GET', '/api/wiki/doctor')]);
    if (all.includes(OWN)) throw new Error('It is named');
  });
  await photo(tomas, 'Tomas, a colleague. Priya’s own page came back only for her');

  const hana = await open('guest');
  await hana.goto('/knowledge?view=pages');
  await seen(hana, 'No pages yet');
  await check('The guest sees exactly what she saw before: no page', async () => await guestSees() === before.guest && (await pagesOf('guest')).length === 0);
  await photo(hana, 'Hana, a guest. Nothing new shows for her');
}
