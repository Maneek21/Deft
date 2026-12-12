// Four states people rarely see, each reached the way a server reaches it (169):
// an agent stopped for repeating itself, print, the PDF viewer switched off, and full file storage.
// The last two are server settings, so the workflow restarts the app between scenes.
import fs from 'node:fs';
import path from 'node:path';
import { personaContext, pause } from '../lib/record.mjs';
import { sharedSession } from '../lib/api.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { people } from '../people.mjs';

const api = (state, base, key) => sharedSession(state, base, key, people[key]);
const shows = (page, text, timeout = 25_000) => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
const LOOKS = [['desktop', 'light'], ['desktop', 'dark'], ['phone', 'light'], ['phone', 'dark']];

async function until(read, ok, { tries, waitMs, what }) {
  for (let i = 0; i < tries; i += 1) {
    const last = await read().catch(() => null);
    if (last && ok(last)) return last;
    await pause(waitMs);
  }
  throw new Error(`${what} not seen after ${Math.round((tries * waitMs) / 1000)} s`);
}

// The same screen on a laptop and a phone, in light and dark.
async function everyLook({ rec, browser, base, state, who, name, ids, caption }, open) {
  for (const [device, theme] of LOOKS) {
    const { context, page } = await personaContext(browser, rec, { base, person: people[who], session: state.sessions[who], device, theme, video: false });
    await rec.prove(ids, `${name}: ${device}, ${theme}`, async () => {
      await open(page, device);
      await pause(900);
      await rec.shot(page, { name: `${name}-${device}`, ids, persona: who, caption });
    }, { page });
    await context.close();
  }
}

export const scenes = {
  async case_stop({ rec, browser, base, state, out }) {
    rec.scene = 'safety-stop';
    const ids = ['agents.safety_stop'];
    const forge = state.ids.agents.forge;
    const kai = api(state, base, 'kai');
    const employee = () => kai.get(`/api/agent-employees/${forge.employeeId}`);
    const mcp = new McpClient(base, forge.token, { label: 'Forge (scripted client)', transcript: path.join(out, 'mcp-transcript.jsonl') });
    const repeat = () => mcp.call('send_message', { caller_employee_slug: forge.slug, target: { space_id: state.ids.spaces.eng }, content: 'Queue growth is back under the alert line.' });

    const stopped = await rec.prove(ids, 'five identical posts in a row stop the agent at its next scheduled check', async () => {
      await kai.patch(`/api/agent-employees/${forge.employeeId}`, { heartbeat_enabled: true, heartbeat_cadence_minutes: 5 });
      await mcp.initialize();
      for (let i = 0; i < 5; i += 1) await repeat();
      if ((await employee()).unhealthy) throw new Error('stopped before the scheduled check');
      const after = await until(employee, (e) => e.unhealthy === true, { tries: 66, waitMs: 10_000, what: 'the stop' });
      return `reason shown: ${after.unhealthy_reason}`;
    });
    if (!stopped) return;
    await rec.prove(ids, 'a stopped agent\'s next post waits for approval', async () => {
      const answer = JSON.stringify(await repeat().catch((e) => ({ refused: e.message })));
      const feed = JSON.stringify(await kai.get(`/api/messages/${state.ids.spaces.eng}?limit=50`));
      const posted = feed.split('Queue growth is back under the alert line.').length - 1;
      if (posted > 5) throw new Error(`the post went out (${posted} in the channel)`);
      return answer.slice(0, 220);
    });
    await everyLook({ rec, browser, base, state, who: 'nadia', name: 'agents-list', ids, caption: 'The agents list: Forge needs attention, and why' }, async (page) => {
      await page.goto('/settings/agent-employees');
      await shows(page, 'loop detected');
    });
    await everyLook({ rec, browser, base, state, who: 'nadia', name: 'heartbeats-page', ids, caption: 'The page that clears the stop' }, async (page) => {
      await page.goto(`/settings/agent-employees/${forge.employeeId}/heartbeats`);
      await shows(page, 'Circuit breaker tripped');
      await page.getByRole('button', { name: 'Mark healthy' }).waitFor();
    });
    const { context, page } = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia, theme: 'light', video: false });
    await rec.prove(['agents.safety_stop_way_back'], 'from the agents list, a click leads to the Mark healthy button', async () => {
      await page.goto('/settings/agent-employees');
      await shows(page, 'loop detected');
      const onList = await page.locator('a[href*="/heartbeats"]').count();
      await page.getByRole('link', { name: /Forge/ }).first().click();
      await page.waitForURL(/\/developer/);
      await pause(3000);
      const button = await page.getByRole('button', { name: 'Mark healthy' }).count();
      const onPage = await page.locator('a[href*="/heartbeats"]').count();
      await rec.shot(page, { name: 'after-clicking-the-agent', ids, persona: 'nadia', caption: 'Where a click on the stopped agent leads' });
      if (onList + button + onPage === 0) throw new Error('no link to the heartbeats page and no Mark healthy button on the agents list or on the page the agent opens');
    }, { page });
    await rec.prove(ids, 'Mark healthy clears the stop', async () => {
      await page.goto(`/settings/agent-employees/${forge.employeeId}/heartbeats`);
      await page.getByRole('button', { name: 'Mark healthy' }).click();
      await page.getByText('Circuit breaker tripped').waitFor({ state: 'detached' });
      if ((await employee()).unhealthy) throw new Error('still stopped on the server');
      await rec.shot(page, { name: 'cleared', ids, persona: 'nadia', caption: 'Cleared' });
    }, { page });
    await context.close();
  },

  async case_print({ rec, browser, base, state, out }) {
    rec.scene = 'print';
    const ids = ['docs.print_pdf'];
    const nadia = api(state, base, 'nadia');
    fs.mkdirSync(path.join(out, 'print'), { recursive: true });
    const rows = Array.from({ length: 90 }, (_, i) => `${i + 1}. ${String(9 + Math.floor(i / 12)).padStart(2, '0')}:${String((i % 12) * 5).padStart(2, '0')} Check region ${1 + (i % 9)} and post the result in the launch channel`);
    const md = `# Launch day run of show\n\nEverything that happens on the day, in order.\n\n${rows.join('\n')}\n\n## After the launch\n\nThe retro is on Friday at 14:00.\n`;
    const q = new URLSearchParams({ drive_id: state.ids.drives.company, filename: 'Launch day run of show.md', format: 'markdown' });
    const made = await nadia.req('POST', `/api/documents/import?${q}`, undefined, { form: Buffer.from(md), headers: { 'content-type': 'text/markdown', 'content-length': String(Buffer.byteLength(md)) } });
    const docId = made.import?.documents?.[0]?.id ?? made.document?.id;
    for (const theme of ['light', 'dark']) {
      const { context, page } = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia, theme, video: false });
      await rec.prove(ids, `Print / Save as PDF from the document menu (${theme})`, async () => {
        if (!docId) throw new Error('the document was not made');
        await page.goto(`/d/${docId}`);
        await shows(page, 'Launch day run of show');
        await shows(page, '90.').catch(() => {});
        await page.evaluate(() => { window.__prints = 0; window.print = () => { window.__prints += 1; }; });
        await page.getByRole('button', { name: 'More actions' }).click();
        await rec.shot(page, { name: 'print-menu', ids, persona: 'nadia', caption: 'Print / Save as PDF in the document menu' });
        await page.getByRole('menuitem', { name: 'Print / Save as PDF' }).click();
        await page.waitForFunction(() => window.__prints === 1);
        const pdf = await page.pdf({ path: path.join(out, 'print', `document-${theme}.pdf`), format: 'A4', printBackground: true });
        const pages = (pdf.toString('latin1').match(/[/]Type ?[/]Page(?![a-zA-Z])/g) ?? []).length;
        if (pages < 2) throw new Error(`${pages} page for a document that needs several`);
        return `${pages} pages`;
      }, { page });
      await context.close();
    }
    // What the shortcut (Cmd/Ctrl+Shift+P) gives on pages that are not documents. Recorded, for a person to look at.
    const places = [['chat', `/chat?space=${state.ids.spaces.launch}`], ['sheet', `/d/${state.ids.sheets.beta}`], ['task-board', '/tasks']];
    const { context, page } = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia, theme: 'dark', video: false });
    for (const [name, url] of places) {
      await rec.prove([`print.${name}`], `the print shortcut on ${name} (recorded)`, async () => {
        await page.goto(url);
        await page.locator('main').first().waitFor();
        await pause(5000);
        await page.evaluate(() => { window.__prints = 0; window.print = () => { window.__prints += 1; }; });
        await page.keyboard.press('Control+Shift+P');
        const asked = await page.waitForFunction(() => window.__prints === 1, null, { timeout: 8000 }).then(() => true, () => false);
        const pdf = await page.pdf({ path: path.join(out, 'print', `${name}.pdf`), format: 'A4', printBackground: true });
        return `print asked: ${asked}; ${(pdf.toString('latin1').match(/[/]Type ?[/]Page(?![a-zA-Z])/g) ?? []).length} page(s)`;
      }, { page });
    }
    await context.close();
  },

  async case_pdf_off({ rec, browser, base, state }) {
    rec.scene = 'pdf-viewer-off';
    const ids = ['drive.pdf_viewer_off'];
    await everyLook({ rec, browser, base, state, who: 'jonah', name: 'pdf-off', ids, caption: 'A PDF while the viewer is switched off' }, async (page) => {
      await page.goto(`/f/${state.ids.files.onePager}`);
      await shows(page, 'PDF preview is turned off on this server. Download the file to view it.');
      if (await page.locator('iframe, canvas').count()) throw new Error('a viewer is on the page');
    });
    const { context, page } = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah, video: false });
    await rec.prove(ids, 'the file still downloads', async () => {
      await page.goto(`/f/${state.ids.files.onePager}`);
      const download = page.waitForEvent('download');
      await page.locator('[data-preview="download"]').getByRole('button', { name: 'Download' }).click();
      const file = await download;
      const bytes = fs.readFileSync(await file.path());
      if (bytes.subarray(0, 4).toString() !== '%PDF') throw new Error('not a PDF');
      return `${file.suggestedFilename()}, ${bytes.length} bytes`;
    }, { page });
    await context.close();
  },

  async case_storage({ rec, browser, base, state }) {
    rec.scene = 'storage-full';
    const ids = ['limits.storage'];
    const FULL = 'This workspace has used its file storage';
    const notes = () => ({ name: 'venue-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Doors at 18:00. Stage left for the demo laptop.\n') });
    await everyLook({ rec, browser, base, state, who: 'jonah', name: 'drive-upload', ids, caption: 'An upload to Drive when the storage is full' }, async (page) => {
      await page.goto(`/drive/${state.ids.drives.company}`);
      await shows(page, 'beacon-2-one-pager.pdf');
      await page.locator('input[type="file"]').first().setInputFiles(notes());
      await shows(page, FULL);
      await shows(page, '1 upload failed');
    });
    await everyLook({ rec, browser, base, state, who: 'jonah', name: 'chat-upload', ids, caption: 'A file in chat when the storage is full' }, async (page) => {
      await page.goto(`/chat?space=${state.ids.spaces.launch}`);
      await page.locator('.ProseMirror').first().waitFor();
      await pause(1500);
      await page.locator('input[type="file"]').first().setInputFiles(notes());
      await shows(page, FULL);
    });
    await rec.prove(ids, 'messages still go out while the storage is full', async () => {
      const said = 'Files are full, so the venue notes are here: doors at 18:00.';
      const jonah = api(state, base, 'jonah');
      await jonah.post(`/api/messages/${state.ids.spaces.launch}`, { content: `<p>${said}</p>` });
      if (!JSON.stringify(await jonah.get(`/api/messages/${state.ids.spaces.launch}?limit=20`)).includes(said)) throw new Error('the message is not in the channel');
    });
    const inbox = (who) => api(state, base, who).get('/api/inbox?kind=system&limit=100').then((j) => JSON.stringify(j).split('File storage is full').length - 1);
    await rec.prove(ids, 'the notice reaches the owner and the admin, not a member or a guest', async () => {
      await until(() => inbox('nadia'), (n) => n > 0, { tries: 10, waitMs: 3000, what: 'the notice' });
      const counts = {};
      for (const who of ['nadia', 'kai', 'jonah', 'aria']) counts[who] = await inbox(who);
      if (!counts.kai || counts.jonah || counts.aria) throw new Error(JSON.stringify(counts));
      return JSON.stringify(counts);
    });
    await everyLook({ rec, browser, base, state, who: 'nadia', name: 'owner-notice', ids, caption: 'The owner\'s notice' }, async (page) => {
      await page.goto('/inbox');
      await page.getByRole('tab', { name: /Updates/ }).click();
      await shows(page, 'File storage is full');
    });
  },
};
