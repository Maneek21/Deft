import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { launch, openPage, pageScript } from './real-page';

// The welcome tour's "Make it yours" step: the time zone comes from a list.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript("import WelcomePage from '@/app/welcome/page';", '<WelcomePage />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

async function profileStep() {
  const page = await openPage(browser, script, '/welcome', ({ method, path }) => {
    if (path === '/api/auth/onboarding') return { body: { completed: false } };
    return path === '/api/auth/me' && method === 'PATCH' ? { body: { success: true } } : null;
  });
  await page.tab.getByRole('button', { name: "Let's go" }).click();
  const saved = () => page.sent.filter((one) => one.path === '/api/auth/me' && one.method === 'PATCH').map((one) => one.body);
  return { ...page, saved, field: page.tab.getByRole('combobox', { name: 'Time zone' }), save: page.tab.getByRole('button', { name: 'Save and continue' }) };
}

test('only a zone from the list can be chosen, also with the keyboard alone', async () => {
  const { tab, field, save, saved } = await profileStep();
  const detected = await field.inputValue();
  await field.click();
  await field.pressSequentially('Nowhere/City');
  await tab.getByText('No time zone matches “Nowhere/City”.').waitFor();
  await field.press('Enter');
  await field.press('Escape');
  assert.equal(await field.inputValue(), detected);
  await field.click();
  await field.pressSequentially('kolkata');
  await field.press('Enter');
  assert.equal(await field.inputValue(), 'Asia/Kolkata');
  await save.click();
  await tab.getByRole('heading', { name: 'How Deft is laid out' }).waitFor();
  assert.deepEqual(saved(), [{ name: 'Ada', timezone: 'Asia/Kolkata' }]);
});
