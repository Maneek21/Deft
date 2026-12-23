export const title = 'One email about unread messages';
export const hosted = true;

const hex = (token) => token.split('.').map((part) => Buffer.from(part, 'base64url').toString('hex')).join('.');
const words = (count, one) => `${count} ${one}${count === 1 ? '' : 's'}`;

// Priya, Tomas and Hana confirmed their address on an earlier day. None of them has opened Deft since.
export async function setup({ api, mail, until, company }) {
  for (const key of ['member', 'member2', 'guest']) {
    await api(key, 'POST', '/api/auth/email/confirm-request');
    const one = await until(async () => (await mail()).find((entry) => entry.kind === 'confirm' && entry.to === company.people[key].email), 'the email is asked for');
    await api(key, 'POST', '/api/auth/email/confirm', { token: one.token });
  }
}

export async function run({ open, visitor, api, photo, video, step, check, seen, mail, mailApp, clock, until, sleep, company, web }) {
  const { member: priya, member2: tomas, guest: hana } = company.people;
  const unreadMails = async (person) => (await mail()).filter((one) => one.kind === 'unread' && (!person || one.to === person.email));
  const offLink = (one) => `${web}/stop-emails#mail=${hex(one.token)}`;
  const letter = (one) => ({
    subject: `${words(one.unread_count, 'unread direct message')} and ${words(one.mention_count, 'mention')}`, link: offLink(one), button: 'Stop these emails',
  });
  // The job is put into the queue within a minute, once there is somebody to look at.
  const look = () => until(() => clock.run('missed-mail').then(() => true), 'the check for unread messages runs', 75_000);
  const direct = async (person) => (await api('admin', 'POST', '/api/spaces', { name: person.name, type: 'dm', user_ids: [person.id] })).id;
  const say = (space, content) => api('admin', 'POST', `/api/messages/${space}`, { content });
  const at = (person) => `<@${person.id}|${person.name}>`;

  // Tomas is away too, and Hana is named in a chat she is not in.
  const toTomas = await say(await direct(tomas), '<p>Can you test the ticket page?</p>');
  const aboutHana = await say(company.spaces.design, `<p>${at(hana)} could take the photos.</p>`);
  const room = await direct(priya);
  const openSwitch = async (page, behavior = 'instant') => {
    await page.goto('/settings/profile');
    await page.getByRole('tab', { name: 'Availability & notifications' }).click();
    const box = page.getByRole('checkbox', { name: /^Email me about messages I missed/ });
    await box.waitFor();
    await box.evaluate((element, how) => element.scrollIntoView({ block: 'center', behavior: how }), behavior);
    return box;
  };
  await look();
  await check('A message that waits for less than four hours sends no email', async () => !(await unreadMails()).length);

  // The next check is in the queue before the video starts, so that nobody watches it being waited for.
  await sleep(35_000);

  await video('Away for five hours, one email, and how to switch it off', ['admin', { person: 'visitor', phone: true, name: 'The phone of Priya, who is away' }], async (leo, phone) => {
    const write = async (address, text, mention) => {
      await leo.locator('.deft-composer-editor').last().click();
      if (mention) {
        await leo.keyboard.type('@Priya', { delay: 90 });
        await leo.getByRole('button', { name: /Priya Anand/ }).filter({ visible: true }).last().waitFor();
        await leo.keyboard.press('Enter');
      }
      await leo.keyboard.type(text, { delay: 45 });
      const sent = leo.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`/api/messages/${address}`));
      await leo.keyboard.press('Enter');
      return (await (await sent).json()).id;
    };
    await leo.goto(`/chat?space=${room}`);
    await leo.locator('.deft-composer-editor').last().waitFor();
    await mailApp(phone);

    await step(leo, 'Leo writes to Priya, who is away. She has not opened Deft today');
    const first = await write(room, 'The printer needs the poster by noon.');
    await check('The message is in their chat', () => seen(leo, 'The printer needs the poster by noon.'));

    await step(leo, 'He also mentions her in the chat about the fair');
    await leo.goto(`/chat?space=${company.spaces.launch}`);
    await seen(leo, 'I can take photos from ten.');
    const second = await write(company.spaces.launch, ' which paper do we take?', true);
    await check('The mention is in the chat', () => seen(leo, 'which paper do we take?'));
    const noticeOf = () => api('member', 'GET', '/api/notifications').then((answer) => (Array.isArray(answer) ? answer : answer.notifications).find((notice) => notice.type === 'mention'));
    const notice = await until(noticeOf, 'Priya has the mention in her list');

    await step(phone, 'After five hours Priya still has not been here. Now one email arrives');
    for (const id of [first, second, toTomas.id, aboutHana.id]) await clock.back('messages', id, 'created_at', { hours: 5 });
    await clock.back('notifications', notice.id, 'created_at', { hours: 5 });
    await look();
    const one = (await unreadMails(priya))[0];
    await check('One email for Priya', async () => (await unreadMails(priya)).length === 1);
    await mailApp(phone, one, letter(one));

    await step(phone, 'It says how many messages wait: numbers only, no names and no text');
    await check('One direct message and one mention', async () => { await seen(phone, '1 unread direct message and 1 mention'); return one.unread_count === 1 && one.mention_count === 1; });
    await check('Nothing else about the messages is in the request', () => Object.keys(one).sort().join() === 'cell_id,expires_at,kind,mention_count,person_id,request_id,to,token,unread_count');

    await step(phone, 'Priya does not want these emails and opens the link in it');
    await phone.getByRole('link', { name: 'Stop these emails' }).tap();
    await check('The page has one button', async () => { await seen(phone, 'Press the button to stop getting emails about messages you missed.'); return await phone.getByRole('button').count() === 1; });

    await step(phone, 'She presses the button. She does not have to sign in');
    await phone.getByRole('button', { name: 'Stop these emails' }).tap();
    await check('The emails are off', () => seen(phone, 'You will get no more emails about missed messages.'));

    await step(phone, 'Later she opens Deft and signs in');
    await phone.getByRole('link', { name: 'Open Deft' }).tap();
    await phone.getByLabel('Email').pressSequentially(priya.email, { delay: 30 });
    await phone.getByLabel('Password', { exact: true }).pressSequentially(priya.password, { delay: 30 });
    await phone.getByRole('button', { name: 'Sign in' }).tap();
    await check('Priya is signed in', () => phone.waitForURL('**/dashboard'));

    await step(phone, 'In her profile the switch is off. She can turn it on again there');
    const box = await openSwitch(phone, 'smooth');
    await check('The switch is off', async () => !await box.isChecked());
  });

  await check('Tomas, who is away too, got one email of his own', async () => { const list = await unreadMails(tomas); return list.length === 1 && list[0].unread_count === 1 && list[0].mention_count === 0; });
  await check('Hana, a guest, was named in a chat she is not in: no email', async () => !(await unreadMails(hana)).length);
  const before = (await unreadMails()).length;
  await look();
  await check('The next check sends no second email to anybody', async () => (await unreadMails()).length === before);

  const refused = (status) => (error) => error.status === status;
  await check('A guest cannot change this for somebody else', () => api('guest', 'PATCH', '/api/auth/email/missed', { enabled: true, user_id: priya.id }).then(() => false, refused(400)));
  await check('For Priya it is still off, for Tomas it is still on', async () => (await api('member', 'GET', '/api/auth/me')).mail.missed_messages === false && (await api('member2', 'GET', '/api/auth/me')).mail.missed_messages === true);
  await check('The link of the email cannot sign anybody in or set a password', async () => {
    const { token } = (await unreadMails(tomas))[0];
    return api('outsider', 'POST', '/api/auth/reset-password', { token, password: 'made-up-people-only-5' }).then(() => false, refused(400));
  });

  const [tomasMail] = await unreadMails(tomas);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const off = await visitor(screen);
    await off.goto(offLink(tomasMail));
    await off.getByRole('button', { name: 'Stop these emails' }).waitFor();
    await photo(off, 'The page to switch these emails off');
    const page = await open('member', screen);
    await openSwitch(page);
    await photo(page, 'Profile, the switch for these emails is off');
  }
  const done = await visitor({ phone: true });
  await done.goto(offLink(tomasMail));
  await done.getByRole('button', { name: 'Stop these emails' }).tap();
  await seen(done, 'You will get no more emails about missed messages.');
  await photo(done, 'These emails are off');
}
