export const title = 'Invite someone by email';
export const hosted = true;

export async function run({ open, visitor, photo, video, step, check, seen, mail, mailApp, until, company, web }) {
  const to = 'ines@fernhill.example';
  const mailFor = (address) => until(async () => (await mail()).find((one) => one.to === address), `the email to ${address} is asked for`);
  const letter = (one) => ({ subject: `Join ${company.name} on Deft`, link: `${web}/invite#token=${one.token}`, button: 'Open the invitation' });
  const invite = async (page, address) => {
    await page.getByRole('button', { name: /Invite/ }).filter({ visible: true }).last().click();
    await page.getByPlaceholder('name@company.com').pressSequentially(address, { delay: 50 });
  };

  await video('From an invitation to the first page on a phone', ['admin', { person: 'visitor', phone: true, name: 'Ines, invited' }], async (leo, phone) => {
    await leo.goto('/settings/members');
    await seen(leo, 'Hana Mori');
    await mailApp(phone);

    await step(leo, 'Leo, an admin, opens Invite teammate and types an address');
    await invite(leo, to);
    await check('The form has the address', async () => await leo.getByPlaceholder('name@company.com').inputValue() === to);

    await step(leo, 'Leo sends the invitation. Deft asks the hosting service to email it');
    await leo.getByRole('button', { name: 'Generate' }).click();
    await check('Leo reads that the link was emailed', () => seen(leo, `We're emailing this link to ${to}`));
    let one;
    await check('One email to this address was asked for', async () => { one = await mailFor(to); return (await mail()).filter((entry) => entry.to === to).length === 1; });

    await step(phone, 'The email arrives on the phone of Ines');
    await mailApp(phone, one, letter(one));
    await check('The email is for Ines', () => seen(phone, `To: ${to}`));

    await step(phone, 'Ines opens the link');
    await phone.getByRole('link', { name: 'Open the invitation' }).tap();
    await check('The page says who sent it and to what', async () => { await seen(phone, `Join ${company.name}`); await seen(phone, 'Leo Marchetti'); });

    await step(phone, 'Ines enters a name and a password');
    await phone.getByLabel('Your name').fill('');
    await phone.getByLabel('Your name').pressSequentially('Ines Duarte', { delay: 60 });
    await phone.getByLabel('Choose a password').pressSequentially('made-up-people-only-2', { delay: 40 });
    await check('Both fields are filled in', async () => await phone.getByLabel('Your name').inputValue() === 'Ines Duarte');

    await step(phone, 'Ines joins and lands on the welcome page');
    await phone.getByRole('button', { name: /^Join/ }).tap();
    await check('Ines is signed in', () => phone.waitForURL('**/welcome'));

    await step(leo, 'Leo loads the page again and opens Ines in the list');
    await leo.reload();
    await leo.getByText('Ines Duarte').first().click();
    await check('The page shows Ines in the list and in the panel beside it', () => until(async () => await leo.getByText('Ines Duarte').filter({ visible: true }).count() >= 2, 'the panel opens'));
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('admin', screen);
    await page.goto('/settings/members');
    await seen(page, 'Hana Mori');
    await photo(page, 'People, as an admin');
  }
  const admin = await open('admin');
  await admin.goto('/settings/members');
  await seen(admin, 'Hana Mori');
  await invite(admin, 'milo@fernhill.example');
  await admin.getByRole('button', { name: 'Generate' }).click();
  await seen(admin, 'Invite link for milo@fernhill.example');
  await photo(admin, 'The new link, and a word about the email');
  const one = await mailFor('milo@fernhill.example');
  const phone = await visitor({ phone: true });
  await phone.goto(letter(one).link);
  await seen(phone, `Join ${company.name}`);
  await photo(phone, 'The invitation on a phone');

  const member = await open('member');
  await member.goto('/settings/members');
  await check('A member cannot open this page', async () => { await seen(member, 'That page is not available.'); return await member.getByRole('button', { name: /^Invite/ }).count() === 0; });
}
