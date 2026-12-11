// Story part B, "work": days 1, 2, 5, 8 and 10 of the Beacon 2.0 launch.
// Day 1: Nadia writes the launch plan in Docs and tags Kai; a project from a template.
// Day 2: Mei types the pricing formulas, comments on a cell, uploads a competitor PDF.
// Day 5: a design review huddle with cameras; the brief's history and a restore.
// Day 8: the Contacts app: a customer record, a follow-up task linked to it, quick find.
// Day 10: the retro: a wiki page, the plan exported to Word, the contractor offboarded.
import { personaContext, closeWithVideo, say, typeSlow, pause } from '../lib/record.mjs';
import { Session } from '../lib/api.mjs';
import { people } from '../people.mjs';
import { readFile } from 'node:fs/promises';

const expectText = (page, text, timeout = 20_000) => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
const api = (state, base, key) => new Session(base, { ...people[key], password: state.password }, state.sessions[key]);
const has = (json, needle) => JSON.stringify(json ?? '').includes(needle);
const editor = (page) => page.locator('.ProseMirror[contenteditable="true"]').first();

async function until(read, ok, { tries = 20, waitMs = 3000, what = 'condition' } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const last = await read().catch((e) => ({ error: e.message }));
    if (ok(last)) return last;
    await pause(waitMs);
  }
  throw new Error(`${what} not seen after ${Math.round((tries * waitMs) / 1000)} s`);
}

// A small one-page PDF (a competitor's price sheet), made here so no file is checked in.
function pdfOf(lines) {
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 20 : 12} Tf 60 ${740 - i * 26} Td (${l.replace(/[()\\]/g, '')}) Tj ET`).join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

export const order = ['day1', 'day2', 'day5', 'day8', 'day10'];

export const scenes = {
  // ---------------- Day 1 ----------------
  async day1({ rec, browser, base, state }) {
    rec.scene = 'day1';
    const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    const { page } = nadia;
    let planId = null;
    await rec.prove(['docs.create', 'docs.edit', 'docs.mention'], 'a new doc with a heading, a list and a mention', async () => {
      await page.goto(`/drive/${state.ids.drives.company}`);
      await say(page, 'Day 1. Nadia writes the launch plan');
      await page.getByRole('button', { name: 'New document' }).first().click();
      await page.waitForURL(/\/d\//, { timeout: 20_000 });
      planId = new URL(page.url()).pathname.split('/').pop();
      const title = page.getByLabel('Document title');
      await title.click();
      await title.fill('');
      await title.pressSequentially('Beacon 2.0 launch plan', { delay: 25 });
      await editor(page).click();
      await page.keyboard.type('# Goal', { delay: 15 });
      await page.keyboard.press('Enter');
      await page.keyboard.type('Ship multi-region checks, status pages and alert rules to every customer on Thursday.', { delay: 12 });
      await page.keyboard.press('Enter');
      await page.keyboard.type('# Owners', { delay: 15 });
      await page.keyboard.press('Enter');
      await page.keyboard.type('- Checks and runners: @Kai', { delay: 15 });
      const option = page.getByRole('option', { name: /Kai Moreno/i }).first();
      if (await option.isVisible({ timeout: 5000 }).catch(() => false)) await option.click();
      else await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Status page design: Mei', { delay: 12 });
      await page.keyboard.press('Enter');
      await page.keyboard.type('Pricing and press: Jonah', { delay: 12 });
      await pause(2500);
      await rec.shot(page, { name: 'launch-plan-doc', ids: ['docs.create', 'docs.mention'], persona: 'nadia', caption: 'Writing the launch plan' });
    }, { page });
    await rec.prove(['docs.mention', 'inbox.mentions'], 'the person tagged in the doc hears about it', async () => {
      const kaiApi = api(state, base, 'kai');
      await until(() => kaiApi.get('/api/inbox'), (j) => has(j, 'launch plan'), { what: 'doc mention in the inbox' });
    });
    state.ids.docs.plan = planId;

    // A project started from a template (the bundled task templates).
    await rec.prove(['tasks.templates'], 'task templates are offered', async () => {
      const nadiaApi = api(state, base, 'nadia');
      const list = await nadiaApi.get('/api/task-templates');
      const n = (Array.isArray(list) ? list : list?.templates ?? list?.data ?? []).length;
      if (n === 0) throw new Error('no task templates in a new workspace');
      await page.goto(`/tasks?project=${state.ids.projects.cs}`);
      await page.getByRole('button', { name: /New task/ }).first().click();
      await page.getByText('+ from template').click();
      await page.getByRole('button', { name: 'Apply template' }).waitFor({ timeout: 10_000 });
      await rec.shot(page, { name: 'template-picker', ids: ['tasks.templates'], persona: 'nadia', caption: 'Starting from a template' });
      await page.keyboard.press('Escape');
    }, { page });
    // The shortcut list (Shift+?) offers C for a new task. Try it the way a person would: page loaded, nothing focused.
    await rec.prove(['tasks.shortcut_create'], 'C opens a new task from the keyboard', async () => {
      await page.goto(`/tasks?project=${state.ids.projects.cs}`);
      await page.getByRole('button', { name: /New task/ }).first().waitFor({ timeout: 15_000 });
      await page.keyboard.press('Shift+?');
      const listed = await page.getByText('Create new task').first().waitFor({ timeout: 5000 }).then(() => true, () => false);
      if (listed) await rec.shot(page, { name: 'shortcut-help', ids: ['tasks.shortcut_create'], persona: 'nadia', caption: 'Keyboard shortcuts' });
      await page.keyboard.press('Escape');
      await page.locator('h1').first().click({ timeout: 3000 }).catch(() => {}); // empty space, not a control
      await page.evaluate(() => { const a = document.activeElement; if (a && a !== document.body && a instanceof HTMLElement) a.blur(); });
      const focused = await page.evaluate(() => document.activeElement?.tagName ?? 'none');
      await page.keyboard.press('c');
      const opened = await page.getByText('+ from template').first().waitFor({ timeout: 8000 }).then(() => true, () => false);
      if (!opened) {
        await rec.shot(page, { name: 'shortcut-c-nothing', ids: ['tasks.shortcut_create'], persona: 'nadia', caption: 'After pressing C' });
        throw new Error(`no quick create after C (listed in help: ${listed}, focus: ${focused})`);
      }
      await rec.shot(page, { name: 'shortcut-c-quick-create', ids: ['tasks.shortcut_create'], persona: 'nadia', caption: 'A new task from the keyboard' });
      await page.keyboard.press('Escape');
      return `listed in help: ${listed}, focus: ${focused}`;
    }, { page });
    await closeWithVideo(rec, nadia, { name: 'launch-plan', ids: ['docs.create', 'docs.mention'], persona: 'nadia', caption: 'Writing the launch plan' });
  },

  // ---------------- Day 2 ----------------
  async day2({ rec, browser, base, state }) {
    rec.scene = 'day2';
    const mei = await personaContext(browser, rec, { base, person: people.mei, session: state.sessions.mei });
    const { page } = mei;
    await rec.prove(['sheets.edit', 'sheets.formulas'], 'formulas typed into the pricing sheet', async () => {
      await page.goto(`/d/${state.ids.sheets.pricing}`);
      await expectText(page, 'Heartline');
      await say(page, 'Day 2. Mei works out price per 100 checks');
      // From the "Beacon (2.0)" cell, five to the right is the empty F2.
      await page.getByRole('gridcell', { name: /Beacon \(2\.0\)/ }).first().click();
      for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowRight');
      // The grid numbers data rows from 1 (the header row is not a numbered row): Beacon is row 1.
      for (const r of [1, 2, 3, 4, 5]) {
        await page.keyboard.type(`=C${r}/D${r}*100`, { delay: 30 });
        await page.keyboard.press('Enter');
        await pause(250);
      }
      await page.keyboard.type('=AVERAGE(F1:F5)', { delay: 30 });
      await page.keyboard.press('Enter');
      await expectText(page, '24.5');
      await expectText(page, '32.98');
      await rec.shot(page, { name: 'pricing-formulas', ids: ['sheets.formulas'], persona: 'mei', caption: 'Live formulas in a sheet' });
    }, { page });
    await rec.prove(['sheets.comments'], 'a comment on a cell', async () => {
      await page.getByRole('gridcell', { name: /^58$/ }).first().click();
      await page.getByRole('button', { name: /^Comment$/ }).first().click();
      const box = page.getByLabel('Add a comment');
      await typeSlow(box, 'Cheapest per check, but 50 checks is not a real Team plan. Worth a footnote.');
      await page.locator('form').filter({ has: box }).getByRole('button', { name: /^Comment$/ }).click();
      await expectText(page, 'not a real Team plan');
      await rec.shot(page, { name: 'cell-comment', ids: ['sheets.comments'], persona: 'mei', caption: 'A comment on a cell' });
    }, { page });
    await rec.prove(['drive.upload', 'drive.pdf_preview'], 'a competitor PDF uploaded to the Design drive', async () => {
      await page.goto(`/drive/${state.ids.drives.design}`);
      await say(page, 'Mei files the competitor price sheet');
      const pdf = pdfOf(['Pingwell pricing, December', 'Free: 10 checks, 5-minute interval', 'Team: USD 39 a month, 100 checks, 1-minute interval', 'Business: USD 129 a month, 500 checks']);
      const input = page.locator('input[type="file"]').first();
      await input.setInputFiles({ name: 'pingwell-pricing.pdf', mimeType: 'application/pdf', buffer: pdf });
      await expectText(page, 'pingwell-pricing.pdf', 30_000);
      await rec.shot(page, { name: 'design-drive-upload', ids: ['drive.upload'], persona: 'mei', caption: 'A file in the Design drive' });
      await page.getByRole('button', { name: 'Clear' }).first().click().catch(() => {});
      await page.getByText('pingwell-pricing.pdf').last().click();
      await page.locator('canvas, iframe, embed, object, [data-pdf-page]').first().waitFor({ timeout: 30_000 });
      await pause(1200);
      await rec.shot(page, { name: 'competitor-pdf', ids: ['drive.pdf_preview'], persona: 'mei', caption: 'Reading a PDF in Deft' });
    }, { page });
    await closeWithVideo(rec, mei, { name: 'pricing-research', ids: ['sheets.formulas', 'sheets.comments', 'drive.upload'], persona: 'mei', caption: 'Pricing research in a sheet' });
  },

  // ---------------- Day 5 ----------------
  async day5({ rec, browser, base, state }) {
    rec.scene = 'day5';
    const { design } = state.ids.spaces;
    const mei = await personaContext(browser, rec, { base, person: people.mei, session: state.sessions.mei });
    const kai = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    for (const c of [mei, kai]) await c.context.grantPermissions(['microphone', 'camera'], { origin: base });
    await rec.prove(['calls.huddle', 'calls.video'], 'a huddle with cameras on', async () => {
      await mei.page.goto(`/chat?space=${design}`);
      await say(mei.page, 'Day 5. Design review in a huddle');
      await mei.page.getByRole('button', { name: /^Start a huddle in/ }).click();
      await kai.page.goto(`/chat?space=${design}`);
      await kai.page.getByRole('button', { name: /^Join huddle in/ }).first().click({ timeout: 30_000 });
      for (const c of [mei, kai]) {
        const open = c.page.getByRole('button', { name: /^Open huddle in/ });
        if (await open.isVisible({ timeout: 3000 }).catch(() => false)) await open.click();
        await c.page.getByRole('button', { name: 'Turn camera on' }).click({ timeout: 15_000 });
      }
      // Kai's tile reports "camera on" once his video arrives; then open the full view for the picture.
      await mei.page.locator('[aria-label^="Kai Moreno, camera on"]').first().waitFor({ state: 'attached', timeout: 45_000 });
      for (const c of [mei, kai]) {
        const expand = c.page.getByRole('button', { name: /^(Expand huddle|Open huddle in)/ }).first();
        if (await expand.isVisible().catch(() => false)) await expand.click().catch(() => {});
      }
      await pause(2500);
      await rec.shot(mei.page, { name: 'huddle-video', ids: ['calls.video'], persona: 'mei', caption: 'A design review huddle' });
      await rec.shot(kai.page, { name: 'huddle-video-kai', ids: ['calls.video'], persona: 'kai', caption: 'A design review huddle' });
      for (const c of [kai, mei]) await c.page.getByRole('button', { name: 'Leave huddle' }).first().click().catch(() => {});
    }, { page: mei.page });
    await closeWithVideo(rec, kai, { name: 'huddle-join', ids: ['calls.huddle'], persona: 'kai', caption: 'Joining a huddle' });

    // History: name a version, change the brief, then restore the named version.
    const meiApi = api(state, base, 'mei');
    const brief = state.ids.docs.brief;
    const added = 'Pricing page moves to the second week.';
    await rec.prove(['docs.history', 'docs.restore'], 'a named version restored from history', async () => {
      await meiApi.post(`/api/documents/${brief}/versions`, { name: 'Before design review' });
      const { page } = mei;
      await page.goto(`/d/${brief}`);
      await expectText(page, 'Alert rules per environment');
      await editor(page).click();
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await page.keyboard.type(added, { delay: 15 });
      await pause(3000);
      await page.getByRole('button', { name: 'History' }).click();
      await expectText(page, 'Before design review');
      await say(page, 'History keeps every version');
      await rec.shot(page, { name: 'history-panel', ids: ['docs.history'], persona: 'mei', caption: 'Version history' });
      await page.getByText('Before design review').first().click();
      await page.getByRole('button', { name: /^Restore Before design review/ }).click();
      await page.getByRole('button', { name: 'Restore', exact: true }).last().click();
      await page.waitForFunction((t) => !(document.querySelector('.ProseMirror')?.textContent ?? '').includes(t), added, { timeout: 20_000 });
      await rec.shot(page, { name: 'restored', ids: ['docs.restore'], persona: 'mei', caption: 'Restored to the named version' });
    }, { page: mei.page });
    await closeWithVideo(rec, mei, { name: 'huddle-and-history', ids: ['calls.video', 'docs.history'], persona: 'mei', caption: 'A huddle, then history and restore' });
  },

  // ---------------- Day 8 ----------------
  async day8({ rec, browser, base, state }) {
    rec.scene = 'day8';
    const jonah = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah });
    const { page } = jonah;
    const fernhill = state.ids.contacts['Fernhill Analytics']?.companyId;
    await rec.prove(['apps.contacts', 'modules.records'], 'the Contacts app lists customers', async () => {
      await page.goto('/modules/contacts');
      await say(page, 'Day 8. Jonah works the beta customer list');
      await expectText(page, 'Fernhill Analytics', 30_000);
      await rec.shot(page, { name: 'contacts-app', ids: ['apps.contacts'], persona: 'jonah', caption: 'Customers in the Contacts app' });
    }, { page });
    await rec.prove(['modules.task_links', 'tasks.create'], 'a follow-up task linked to a customer', async () => {
      if (!fernhill) throw new Error('no Fernhill record from the seed');
      await page.goto(`/modules/contacts/companies/${fernhill}`);
      await expectText(page, 'Fernhill Analytics');
      await page.getByRole('button', { name: /Add follow-up/ }).click();
      const dialog = page.getByRole('dialog').last();
      await typeSlow(dialog.getByLabel('Task title'), 'Send Fernhill the SSO pricing one-pager');
      await dialog.getByLabel('Project').selectOption({ index: 1 });
      await dialog.getByLabel('Assignee').selectOption({ label: 'Jonah Becker' }).catch(() => {});
      await dialog.getByRole('button', { name: 'Tomorrow' }).click().catch(() => {});
      await dialog.getByRole('button', { name: /create|add|save/i }).last().click();
      await expectText(page, 'Send Fernhill the SSO pricing one-pager');
      await rec.shot(page, { name: 'customer-follow-up', ids: ['modules.task_links'], persona: 'jonah', caption: 'A follow-up linked to a customer' });
    }, { page });
    await rec.prove(['search.quick_find', 'apps.contacts'], 'quick find reaches app records', async () => {
      await page.keyboard.press('Control+k');
      const input = page.getByPlaceholder('Search anything...');
      await input.waitFor({ timeout: 10_000 });
      await input.pressSequentially('Saltmarsh', { delay: 40 });
      await expectText(page, 'Saltmarsh Robotics', 20_000);
      await rec.shot(page, { name: 'quick-find-customer', ids: ['search.quick_find'], persona: 'jonah', caption: 'Quick find across apps' });
    }, { page });
    await closeWithVideo(rec, jonah, { name: 'customers', ids: ['apps.contacts', 'modules.task_links'], persona: 'jonah', caption: 'Customers and follow-ups' });
  },

  // ---------------- Day 10 ----------------
  async day10({ rec, browser, base, state }) {
    rec.scene = 'day10';
    const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    const { page } = nadia;
    await rec.prove(['knowledge.wiki_create'], 'a retro page added to the wiki', async () => {
      await page.goto('/knowledge');
      await say(page, 'Day 10. What we learned goes in the wiki');
      await page.getByRole('button', { name: /^New$/ }).first().click();
      await typeSlow(page.getByPlaceholder('Page title...'), 'Beacon 2.0 launch retro');
      await page.getByPlaceholder('Brief summary...').fill('What went well, what to change for 2.1.').catch(() => {});
      await page.getByPlaceholder('Write page content...').fill('Went well: multi-region checks shipped on time; the press kit was ready a day early.\n\nChange: start pricing work two weeks earlier; book the load test before code freeze.');
      await page.getByRole('button', { name: /create|save|publish/i }).last().click();
      await expectText(page, 'Beacon 2.0 launch retro');
      await rec.shot(page, { name: 'wiki-retro', ids: ['knowledge.wiki_create'], persona: 'nadia', caption: 'The launch retro in the wiki' });
    }, { page });

    const plan = state.ids.docs.plan ?? state.ids.docs.brief;
    await rec.prove(['docs.export_docx'], 'the plan exported to Word', async () => {
      await page.goto(`/d/${plan}`);
      await page.locator('.ProseMirror').first().waitFor();
      await page.getByRole('button', { name: 'More actions' }).click();
      const dl = page.waitForEvent('download', { timeout: 30_000 }).catch(() => null);
      await page.getByRole('menuitem', { name: /Export as Word/ }).click().catch(() => page.getByText('Export as Word (.docx)').click());
      const file = await dl;
      if (!file) throw new Error('no download started');
      if (!/\.docx$/i.test(file.suggestedFilename())) throw new Error(`downloaded ${file.suggestedFilename()}`);
      const bytes = await readFile(await file.path());
      if (bytes.length < 2000 || bytes.subarray(0, 2).toString() !== 'PK') throw new Error(`not a Word file (${bytes.length} bytes)`);
      return `${file.suggestedFilename()} ${bytes.length} bytes`;
    }, { page });
    rec.untestable('docs.print_pdf', 'Print / Save as PDF opens the browser print dialog, which a headless browser has no window for');

    // Offboarding the contract copywriter (a guest): access ends at once.
    const ariaApi = api(state, base, 'aria');
    await rec.prove(['members.offboard', 'access.removed_member'], 'a guest offboarded loses access at once', async () => {
      await page.goto('/settings/members');
      await say(page, 'The copy is done; Aria\'s contract ends');
      await page.getByText('Aria Costa').first().click();
      await page.getByRole('button', { name: /^Remove$/ }).click();
      await page.getByText('Loading offboarding preview...').waitFor({ state: 'hidden', timeout: 20_000 }).catch(() => {});
      const handOver = page.getByRole('radio', { name: /hand/i }).first();
      if (await handOver.isVisible({ timeout: 2000 }).catch(() => false)) await handOver.check();
      await rec.shot(page, { name: 'offboard-preview', ids: ['members.offboard'], persona: 'nadia', caption: 'What offboarding will do' });
      await page.getByRole('button', { name: /Confirm remove|Transfer and remove/ }).click();
      await until(() => ariaApi.raw('GET', '/api/auth/me'), (r) => r?.status === 401 || r?.status === 403, { tries: 10, waitMs: 1500, what: 'the guest refused' });
      await rec.shot(page, { name: 'offboarded', ids: ['members.offboard'], persona: 'nadia', caption: 'Offboarded' });
    }, { page });
    await closeWithVideo(rec, nadia, { name: 'retro-export-offboard', ids: ['knowledge.wiki_create', 'docs.export_docx', 'members.offboard'], persona: 'nadia', caption: 'Retro, export and offboarding' });
  },
};
