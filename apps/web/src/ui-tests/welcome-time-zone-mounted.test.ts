import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { appStyles } from '../../test/mounted/app-styles';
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

/** The step for an account that is already loaded when the tour opens, as after an invitation, in a browser in New York. */
async function loadedStep(timezone: string) {
  const loaded = await pageScript("import WelcomePage from '@/app/welcome/page';\nimport { useAuth } from '@/lib/auth-context';\nfunction Loaded() { return useAuth().user ? <WelcomePage /> : null; }", '<Loaded />');
  const inNewYork = { newPage: () => browser.newPage({ timezoneId: 'America/New_York' }) };
  const { tab, sent } = await openPage(inNewYork, loaded, '/welcome', ({ method, path }) => {
    if (path === '/api/auth/onboarding') return { body: { completed: false } };
    if (path !== '/api/auth/me') return null;
    return { body: method === 'PATCH' ? { success: true } : { user: { id: 'ada', name: 'Ada', email: 'ada@example.test', timezone, role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } } };
  });
  await tab.addStyleTag({ content: await appStyles(['src/app/welcome/page.tsx', 'src/components/auth-screen.tsx', 'src/components/time-zone-picker.tsx']) });
  await tab.getByRole('button', { name: "Let's go" }).click();
  const save = async () => {
    await tab.getByRole('button', { name: 'Save and continue' }).click();
    await tab.getByRole('heading', { name: 'How Deft is laid out' }).waitFor();
    return sent.filter((one) => one.path === '/api/auth/me' && one.method === 'PATCH').map((one) => one.body.timezone);
  };
  return { tab, field: tab.getByRole('combobox', { name: 'Time zone' }), save };
}

for (const [stored, shown] of [['UTC', 'America/New York'], ['Made/Up', 'America/New York'], ['Asia/Calcutta', 'Asia/Kolkata']] as const) {
  test(`with ${stored} stored, the step starts with ${shown} and saves it`, async () => {
    const { tab, field, save } = await loadedStep(stored);
    assert.equal(await field.inputValue(), shown);
    await field.click();
    await field.pressSequentially(stored === 'UTC' ? 'new york' : stored);
    assert.equal(await tab.getByRole('option').count(), stored === 'Made/Up' ? 0 : 1);
    assert.equal(await field.getAttribute('aria-expanded'), String(stored !== 'Made/Up'));
    await field.press('Escape');
    assert.deepEqual(await save(), [shown.replace(' ', '_')]);
  });
}

test('a zone is picked with the mouse, and one press on Save is enough while the list is open', async () => {
  const { tab, field } = await loadedStep('UTC');
  await field.click();
  await field.pressSequentially('lisbon');
  await tab.getByRole('option', { name: 'Europe/Lisbon' }).click();
  assert.equal(await field.inputValue(), 'Europe/Lisbon');
  await field.click();
  await field.pressSequentially('lisbon');
  const button = await tab.getByRole('button', { name: 'Save and continue' }).boundingBox();
  await tab.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
  await tab.mouse.down();
  await tab.mouse.up();
  await tab.getByRole('heading', { name: 'How Deft is laid out' }).waitFor();
});
