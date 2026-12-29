import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { appStyles } from '../../test/mounted/app-styles';
import { launch, openPage, pageScript, type Reply } from './real-page';

// The welcome tour's "Make it yours" step: the time zone comes from a list, and a refusal is said there.
let browser: any;
let script = '';
before(async () => {
  script = await pageScript("import WelcomePage from '@/app/welcome/page';", '<WelcomePage />');
  browser = await launch();
});
after(async () => { await browser?.close(); });

async function profileStep(patch: Reply | (() => Reply) = { body: { success: true } }) {
  const page = await openPage(browser, script, '/welcome', ({ method, path }) => {
    if (path === '/api/auth/onboarding') return { body: { completed: false } };
    return path === '/api/auth/me' && method === 'PATCH' ? (typeof patch === 'function' ? patch() : patch) : null;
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

test('a refused save stays on the step and says so', async () => {
  const { tab, save } = await profileStep({ status: 400, body: { error: 'Invalid input', code: 'VALIDATION_ERROR' } });
  await save.click();
  await tab.getByRole('alert').filter({ hasText: 'were not saved' }).waitFor();
  assert.equal(await tab.getByRole('heading', { name: 'Make it yours' }).count(), 1);
  assert.equal(await save.isEnabled(), true);
});

for (const [what, patch] of [['the server fails', { status: 500, body: { error: 'Internal', code: 'INTERNAL' } }], ['it is not allowed', { status: 403, body: { error: 'No', code: 'FORBIDDEN' } }], ['nothing answers', null]] as const) {
  test(`when ${what}, the step stays and the person can try again or go on`, async () => {
    const step = await profileStep(patch ?? undefined);
    const { tab, save, sent } = step;
    if (!patch) await tab.route('**/api/auth/me', (route: any) => (route.request().method() === 'PATCH' ? route.abort() : route.fallback()));
    const tour = tab.getByRole('heading', { name: 'How Deft is laid out' });
    await save.click();
    await tab.getByRole('alert').filter({ hasText: 'were not saved' }).waitFor();
    assert.equal(await tour.count(), 0);
    await save.click();
    await tab.getByRole('alert').filter({ hasText: 'were not saved' }).waitFor();
    await tab.getByRole('button', { name: 'Continue without saving' }).click();
    await tour.waitFor();
    assert.equal(sent.some((one) => one.path === '/api/auth/onboarding' && one.method === 'PATCH'), false);
  });
}

test('a save that works the second time goes on', async () => {
  const answers: Reply[] = [{ status: 500, body: { error: 'Internal', code: 'INTERNAL' } }, { body: { success: true } }];
  const { tab, save, saved } = await profileStep(() => answers.shift()!);
  await save.click();
  await tab.getByRole('alert').waitFor();
  await save.click();
  await tab.getByRole('heading', { name: 'How Deft is laid out' }).waitFor();
  assert.equal(saved().length, 2);
});

test('after a save that failed the two buttons of the step stand together, apart from the way out', async () => {
  const { tab, save } = await profileStep(() => ({ status: 500, body: { error: 'Internal', code: 'INTERNAL' } }));
  await tab.addStyleTag({ content: await appStyles(['src/app/welcome/page.tsx', 'src/components/auth-screen.tsx']) });
  await save.click();
  const on = tab.getByRole('button', { name: 'Continue without saving' });
  await on.waitFor();
  for (const width of [1440, 390]) {
    await tab.setViewportSize({ width, height: 900 });
    if (process.env.DEFT_TEST_SHOTS) await tab.screenshot({ path: `${process.env.DEFT_TEST_SHOTS}/welcome-${width}.png` });
    const [skip, go, again] = await Promise.all([tab.getByRole('button', { name: 'Skip onboarding' }), on, save].map((one) => one.boundingBox()));
    const beside = Math.abs(go!.y - again!.y) < 2;
    assert.ok(beside ? again!.x - (go!.x + go!.width) <= 12 : again!.y - (go!.y + go!.height) <= 12 && Math.abs(go!.x + go!.width - again!.x - again!.width) < 2, `${width}: ${JSON.stringify([go, again])}`);
    if (width === 1440) assert.ok(beside && go!.x - (skip!.x + skip!.width) > again!.x - (go!.x + go!.width), JSON.stringify([skip, go, again]));
    assert.ok(again!.x + again!.width <= width && go!.x >= 0);
  }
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
