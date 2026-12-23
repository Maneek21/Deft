import { twoStepCode } from '../lib.mjs';

export const title = 'Reset a password by email';
export const hosted = true;
// A link that was used is refused once on purpose.
export const expected = [/^400 POST \/api\/auth\/reset-password$/, /status of 400 .*\/api\/auth\/reset-password$/];

const hex = (token) => token.split('.').map((part) => Buffer.from(part, 'base64url').toString('hex')).join('.');
const NEW = 'made-up-people-only-3';

export async function run({ open, visitor, api, photo, video, step, check, seen, mail, mailApp, until, company, web }) {
  const { member: priya, member2: tomas, admin: leo, guest: hana } = company.people;
  const mailsTo = async (person, kind) => (await mail()).filter((one) => one.to === person.email && one.kind === kind);
  const newest = (person, kind, count = 1) => until(async () => { const list = await mailsTo(person, kind); return list.length >= count && list.at(-1); }, 'the email is asked for');
  const link = (page, one) => `${web}/${page}#mail=${hex(one.token)}`;
  const confirmMail = (one) => ({ subject: 'Confirm your email address', link: link('confirm-email', one), button: 'Confirm my address' });
  const resetMail = (one) => ({ subject: 'Set a new password', link: link('reset-password', one), button: 'Set a new password' });
  // A phone that was on a page of Deft leaves it first, so that the link opens a page of its own.
  const showMail = async (page, one, words) => { await page.goto('about:blank'); await mailApp(page, one, words); };
  const signIn = async (page, person, password) => {
    await page.getByLabel('Email').pressSequentially(person.email, { delay: 30 });
    await page.getByLabel('Password', { exact: true }).pressSequentially(password, { delay: 30 });
    await page.getByRole('button', { name: 'Sign in' }).click();
  };
  const askForLink = async (page, person) => {
    await page.getByLabel('Email').pressSequentially(person.email, { delay: 40 });
    await page.getByRole('button', { name: 'Email me a link' }).click();
  };
  const setPassword = async (page, password) => {
    await page.getByLabel('New password').pressSequentially(password, { delay: 30 });
    await page.getByLabel('Confirm password').pressSequentially(password, { delay: 30 });
  };
  const ANSWER = 'If this address is confirmed in this workspace, an email is on its way.';

  await video('From confirming an address to signing in with a new password', [{ person: 'member', name: 'Priya at her computer' }, { person: 'visitor', phone: true, name: 'The phone of Priya' }], async (desk, phone) => {
    await desk.goto('/settings/profile');
    await seen(desk, 'Confirm your email');
    await mailApp(phone);

    await step(desk, 'Priya opens her profile and presses Confirm your email');
    await desk.getByRole('button', { name: 'Confirm your email' }).click();
    await check('The page says that the email was sent', () => seen(desk, 'Email sent. Open the link in it within 24 hours.'));

    await step(phone, 'The email arrives on her phone');
    let one = await newest(priya, 'confirm');
    await showMail(phone, one, confirmMail(one));
    await check('The email is for Priya', () => seen(phone, `To: ${priya.email}`));

    await step(phone, 'She opens the link in it');
    await phone.getByRole('link', { name: 'Confirm my address' }).tap();
    await check('Opening the link confirms nothing yet', async () => { await seen(phone, 'Press the button to confirm'); return (await api('member', 'GET', '/api/auth/me')).mail.confirmed === false; });

    await step(phone, 'She presses the one button on the page');
    await phone.getByRole('button', { name: 'Confirm my email' }).tap();
    await check('The phone says that the address is confirmed', () => seen(phone, 'Your email address is confirmed.'));

    await step(desk, 'Back at the computer, her profile says Confirmed');
    await desk.reload();
    await check('Profile shows Confirmed', () => desk.getByText('Confirmed', { exact: true }).waitFor());

    await step(desk, 'Priya signs out');
    await desk.getByRole('button', { name: 'More options' }).filter({ visible: true }).first().click();
    await desk.getByRole('menuitem', { name: 'Log out' }).click();
    await check('The sign-in page opens', () => seen(desk, 'Sign in to your workspace'));

    await step(desk, 'She has forgotten her password, so she presses Forgot password');
    await desk.getByRole('link', { name: /Forgot/ }).click();
    await check('The page offers an email', () => desk.getByRole('button', { name: 'Email me a link' }).waitFor());

    await step(desk, 'She enters her address and asks for a link');
    await askForLink(desk, priya);
    await check('The page says that an email is on its way if the address is confirmed', () => seen(desk, ANSWER));

    await step(phone, 'The second email arrives on her phone');
    one = await newest(priya, 'password_reset');
    await showMail(phone, one, resetMail(one));
    await check('The email is for Priya', () => seen(phone, `To: ${priya.email}`));

    await step(phone, 'She opens the link in it');
    await phone.getByRole('link', { name: 'Set a new password' }).tap();
    await check('The page asks for a new password', () => phone.getByLabel('New password').waitFor());

    await step(phone, 'She types a new password twice and saves it');
    await setPassword(phone, NEW);
    await phone.getByRole('button', { name: 'Reset password' }).tap();
    await check('The password is saved', () => seen(phone, 'Password has been reset successfully.'));

    await step(desk, 'At the computer she signs in with the new password');
    await desk.getByRole('link', { name: 'Back to sign in' }).click();
    await signIn(desk, priya, NEW);
    await check('Priya is signed in', async () => { await desk.waitForURL('**/dashboard'); await seen(desk, 'Priya'); });

    await step(phone, 'The same link is opened again. It works only once');
    await showMail(phone, one, resetMail(one));
    await phone.getByRole('link', { name: 'Set a new password' }).tap();
    await setPassword(phone, 'made-up-people-only-4');
    await phone.getByRole('button', { name: 'Reset password' }).tap();
    await check('The used link is refused', () => phone.getByRole('alert').filter({ visible: true }).first().waitFor());
  });
  priya.password = NEW;

  // Leo confirms his address before the second video, as Priya did in the first.
  await api('admin', 'POST', '/api/auth/email/confirm-request');
  await api('admin', 'POST', '/api/auth/email/confirm', { token: (await newest(leo, 'confirm')).token });

  await video('An admin with two-step verification is still asked for the code', [{ person: 'visitor', name: 'Leo, an admin' }, { person: 'visitor', phone: true, name: 'The phone of Leo' }], async (desk, phone) => {
    await desk.goto('/login');
    await seen(desk, 'Sign in to your workspace');
    await mailApp(phone);

    await step(desk, 'Leo is an admin with a confirmed address. He presses Forgot password');
    await desk.getByRole('link', { name: /Forgot/ }).click();
    await check('The page offers an email', () => desk.getByRole('button', { name: 'Email me a link' }).waitFor());

    await step(desk, 'He asks for a link');
    await askForLink(desk, leo);
    await check('Leo reads the same answer as everybody', () => seen(desk, ANSWER));

    await step(phone, 'The email arrives on his phone');
    const one = await newest(leo, 'password_reset');
    await showMail(phone, one, resetMail(one));
    await check('The email is for Leo', () => seen(phone, `To: ${leo.email}`));

    await step(phone, 'He opens the link in it');
    await phone.getByRole('link', { name: 'Set a new password' }).tap();
    await check('The page asks for a new password', () => phone.getByLabel('New password').waitFor());

    await step(phone, 'He sets a new password');
    await setPassword(phone, NEW);
    await phone.getByRole('button', { name: 'Reset password' }).tap();
    await check('The password is saved', () => seen(phone, 'Password has been reset successfully.'));

    await step(desk, 'He signs in with it. Deft also asks for the code of his authenticator app');
    await desk.getByRole('link', { name: 'Back to sign in' }).click();
    await signIn(desk, leo, NEW);
    await check('The password alone is not enough', () => desk.getByLabel('Code from your authenticator app').waitFor());

    await step(desk, 'He enters the code and is signed in');
    await desk.getByLabel('Code from your authenticator app').pressSequentially(twoStepCode(leo.secret), { delay: 90 });
    await desk.getByRole('button', { name: 'Continue' }).click();
    await check('Leo is signed in', async () => { await desk.waitForURL('**/dashboard'); await seen(desk, 'Leo'); });
  });
  leo.password = NEW;

  // Who gets no email, and what the API refuses.
  const ask = (email) => api('guest', 'POST', '/api/auth/forgot-password', { email });
  const refused = (status, code) => (error) => error.status === status && error.code === code;
  await check('An address that is not confirmed, one of another workspace and an unknown one get the same answer, and no email', async () => {
    const before = (await mail()).length;
    const answers = [];
    for (const email of [priya.email, hana.email, company.people.outsider.email, 'nobody@fernhill.example']) answers.push(JSON.stringify(await ask(email)));
    await newest(priya, 'password_reset', 2);
    await new Promise((done) => { setTimeout(done, 1_000); });
    return new Set(answers).size === 1 && (await mail()).length === before + 1;
  });
  const [spent] = await mailsTo(priya, 'password_reset');
  await check('The API refuses the used link', () => api('guest', 'POST', '/api/auth/reset-password', { token: spent.token, password: NEW }).then(() => false, refused(400, 'INVALID_TOKEN')));
  await check('A link to confirm an address cannot set a password', async () => {
    await api('member2', 'POST', '/api/auth/email/confirm-request');
    const { token } = await newest(tomas, 'confirm');
    return api('guest', 'POST', '/api/auth/reset-password', { token, password: NEW }).then(() => false, refused(400, 'INVALID_TOKEN'));
  });

  const again = await newest(priya, 'password_reset', 2);
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const profile = await open('member2', screen);
    await profile.goto('/settings/profile');
    await seen(profile, 'Confirm your email');
    await photo(profile, 'Profile, the address is not confirmed');
    const done = await open('member', screen);
    await done.goto('/settings/profile');
    await done.getByText('Confirmed', { exact: true }).waitFor();
    await photo(done, 'Profile, the address is confirmed');
    const forgot = await visitor(screen);
    await forgot.goto('/forgot-password');
    await seen(forgot, 'Reset your password');
    await photo(forgot, 'Forgot password');
    const reset = await visitor(screen);
    await reset.goto(link('reset-password', again));
    await reset.getByLabel('New password').waitFor();
    await photo(reset, 'Set a new password');
  }
}
