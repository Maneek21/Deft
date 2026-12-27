export const title = 'Notices that come back, calls that ended, and one notice per comment';
export const hosted = false;

const ids = {};

export async function setup({ api, db, company }) {
  // Two older rows in Priya's list: the first one is the one she puts off.
  const rows = await db(`SELECT id, title FROM attention_items WHERE user_id = $1 AND kind = 'task_assigned' ORDER BY last_event_at`, [company.people.member.id]);
  ids.old = rows[0].id;
  for (const [n, row] of rows.entries()) await db(`UPDATE attention_items SET last_event_at = last_event_at - make_interval(hours => $2) WHERE id = $1`, [row.id, 5 - n]);
  // Tomas has a task, and Priya names him in a comment on it.
  await api('member', 'POST', `/api/tasks/${company.tasks['Test the ticket page']}/comments`, { content: '<p>@Tomas Lindqvist can you try it on a phone?</p>' });
}

export async function run({ open, photo, video, step, check, seen, api, until, sleep, clock, company }) {
  const room = `/chat?space=${company.spaces.launch}`;
  const rows = (page) => page.locator('[data-notification]');
  const row = (page, text) => rows(page).filter({ hasText: text });
  const top = async (page, text) => { if (!(await rows(page).first().innerText()).includes(text)) throw new Error(`On top is: ${await rows(page).first().innerText()}`); };
  const isNew = (page, text) => row(page, text).first().getByText('New', { exact: true }).waitFor({ state: 'attached', timeout: 5_000 });
  const item = async (person, wanted) => (await api(person, 'GET', '/api/attention?state=open&limit=100')).items.filter(wanted);

  await video('A notice put off comes back on top', ['member'], async (priya) => {
    await priya.goto('/inbox');
    await seen(priya, 'Notifications');
    await rows(priya).nth(1).waitFor();
    const name = (await priya.locator(`[data-notification="${ids.old}"] p`).first().innerText()).trim();

    await step(priya, 'Priya looks at the oldest row of her list');
    await priya.locator(`[data-notification="${ids.old}"]`).scrollIntoViewIfNeeded();
    await check('It is the last one', async () => (await rows(priya).last().getAttribute('data-notification')) === ids.old);

    await step(priya, 'She presses Later on it');
    await priya.locator(`[data-notification="${ids.old}"] [data-row-action="later"]`).click();
    await check('It leaves the list', () => priya.locator(`[data-notification="${ids.old}"]`).waitFor({ state: 'detached' }));

    await step(priya, 'Its time comes while the list is open');
    await clock.due('attention_items', ids.old, 'snoozed_until');
    await until(async () => (await item('member', (one) => one.id === ids.old && one.state === 'open_unseen')).length === 1, 'the row is back', 20_000)
      // A version without a job of its own for this waits for the regular pass.
      .catch(() => clock.run('attention-maintenance'));
    await check('The row is back', () => priya.locator(`[data-notification="${ids.old}"]`).waitFor());

    await step(priya, 'It is the first row now');
    await priya.mouse.wheel(0, -4_000);
    await check('It is on top', () => top(priya, name));

    await step(priya, 'And it is marked as new');
    await check('It has the mark of a new row', () => isNew(priya, name));

    await step(priya, 'Nothing else in the list has moved');
    await check('The other rows are there', async () => await rows(priya).count() >= 2);
    await sleep(2_500);
    await sleep(2_000);
  });
  const again = await open('member', { theme: 'dark' });
  await again.goto('/inbox');
  const back = again.locator(`[data-notification="${ids.old}"]`);
  await back.locator('[data-row-action="later"]').click();
  await back.waitFor({ state: 'detached' });
  await sleep(2_000);
  await clock.due('attention_items', ids.old, 'snoozed_until');
  await back.waitFor({ timeout: 20_000 }).catch(() => clock.run('attention-maintenance'));
  await check('Put off again, it comes back on top', async () => { await back.waitFor(); return (await rows(again).first().getAttribute('data-notification')) === ids.old; });
  await check('It is marked as new while the list stays open', async () => { await sleep(4_000); await back.getByText('New', { exact: true }).waitFor({ state: 'attached', timeout: 5_000 }); });
  await photo(again, 'A notice that came back, on top and new');

  // Leo joins the call, Priya does not.
  const nadia = await open('owner');
  const leo = await open('admin');
  for (const page of [nadia, leo]) { await page.goto(room); await seen(page, 'I can take photos from ten.'); }
  await nadia.getByRole('button', { name: /^Start a huddle/ }).click();
  await check('The call rings for Leo', () => leo.getByRole('region', { name: 'Huddle invitations' }).getByRole('button', { name: 'Join' }).waitFor());
  const priya = await open('member');
  await priya.goto('/inbox');
  await check('During the call its row is urgent', () => row(priya, 'started a huddle').getByText('Urgent').waitFor());
  await photo(priya, 'During the call');
  await leo.getByRole('region', { name: 'Huddle invitations' }).getByRole('button', { name: 'Join' }).click();
  await check('Leo is in the call', () => leo.getByRole('button', { name: 'Leave huddle' }).filter({ visible: true }).first().waitFor());
  await sleep(1_500);
  for (const page of [leo, nadia]) await page.getByRole('button', { name: 'Leave huddle' }).filter({ visible: true }).first().click();
  await check('After the call Priya reads that she missed it', () => row(priya, 'Missed call from Nadia Okafor').waitFor({ timeout: 20_000 }));
  await check('Nothing in her list is urgent', async () => await priya.getByText('Urgent').count() === 0);
  await photo(priya, 'After the call, for who was not in it');
  await leo.goto('/inbox');
  await rows(leo).first().waitFor();
  await check('Leo, who was in it, has no row of it', async () => await row(leo, /huddle|Missed call/).count() === 0);
  await photo(leo, 'After the call, for who was in it');
  const phone = await open('member2', { phone: true });
  await phone.goto('/inbox');
  await check('Tomas reads it on his phone', () => row(phone, 'Missed call from Nadia Okafor').waitFor());

  await check('Tomas has the mention in the comment', () => row(phone, 'Priya Anand mentioned you in a comment').waitFor());
  await photo(phone, 'On the phone, the missed call and the mention');
  const tomas = await open('member2');
  await tomas.goto('/inbox');
  await check('Needs you has the mention, once', async () => { await row(tomas, 'Priya Anand mentioned you in a comment').waitFor(); return await row(tomas, 'Priya Anand').count() === 1; });
  await photo(tomas, 'Named in a comment on his own task');
  await tomas.goto('/inbox?lane=updates');
  await seen(tomas, 'Notifications');
  await sleep(1_000);
  await check('Updates does not repeat the comment', async () => await row(tomas, 'commented on').count() === 0);
  await photo(tomas, 'Updates, without a second notice');
}
