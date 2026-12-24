import { fitsWith, keyboard, mailed } from '../phone.mjs';

export const title = 'On a phone: a new password by email, missed messages, storage';
export const hosted = true;
export const phones = true;

const NEW = { pixel: 'made-up-people-only-7', iphone: 'made-up-people-only-8', small: 'made-up-people-only-9' };

export async function setup({ api, mail, until, company }) {
  await api('member', 'POST', '/api/auth/email/confirm-request');
  const one = await until(async () => (await mail()).find((entry) => entry.kind === 'confirm' && entry.to === company.people.member.email), 'the email is asked for');
  await api('member', 'POST', '/api/auth/email/confirm', { token: one.token });
}

export async function run({ open, visitor, photo, check, seen, until, mail, company, web }) {
  const fits = fitsWith(check);
  const { email } = company.people.member;
  for (const device of ['pixel', 'iphone', 'small']) {
    const page = await visitor({ device });
    await page.goto('/login');
    await page.getByRole('link', { name: /Forgot/ }).tap();
    await page.getByRole('button', { name: 'Email me a link' }).waitFor();
    const before = (await mail()).length;
    await keyboard(page, async () => {
      await page.getByLabel('Email').fill(email);
      await fits(page, `Forgot password, ${device}`);
      await page.getByRole('button', { name: 'Email me a link' }).tap();
    });
    await seen(page, 'The link in the email works once, for 60 minutes.');
    const letter = await until(async () => (await mail()).slice(before).find((one) => one.kind === 'password_reset'), 'the email is asked for');
    await page.goto('about:blank');
    await page.goto(`${web}/reset-password#mail=${mailed(letter)}`);
    await check(`The phone may offer a strong password, ${device}`, async () => await page.getByLabel('New password').getAttribute('autocomplete') === 'new-password');
    await page.getByLabel('New password').fill(NEW[device]);
    await page.getByLabel('Confirm password').fill(NEW[device]);
    await keyboard(page, async () => {
      await fits(page, `Set a new password, ${device}`);
      await photo(page, 'A new password, over the keyboard');
      await page.getByRole('button', { name: 'Reset password' }).tap();
    });
    await check(`The password is set, ${device}`, () => seen(page, 'Password has been reset successfully.'));
    company.people.member.password = NEW[device];
  }
  for (const [device, theme] of [['pixel', 'dark'], ['iphone', 'light']]) {
    const page = await open('member', { device, theme });
    await page.goto('/settings/profile');
    await page.getByRole('tab', { name: 'Availability & notifications' }).tap();
    const box = page.getByRole('checkbox', { name: /^Email me about messages I missed/ });
    await box.scrollIntoViewIfNeeded();
    const was = await box.isChecked();
    await box.tap();
    await check(`The email about missed messages can be switched, ${device}`, () => until(async () => await box.isChecked() !== was, 'it is switched'));
    await fits(page, `The email about missed messages, ${device}`);
    await photo(page, 'The email about missed messages');
    const owner = await open('owner', { device, theme });
    await owner.goto('/settings/storage');
    await owner.getByRole('meter').waitFor();
    await fits(owner, `Storage, ${device}`);
    await photo(owner, 'Storage');
  }
}
