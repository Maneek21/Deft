// Base shots, second batch: docs, sheets, drive, agents, calls, people and time.
import { pause } from '../lib/camera.mjs';
import { McpClient } from '../lib/mcp.mjs';

const visibleText = (page, text, timeout = 25_000) => page.getByText(text, { exact: false }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout });
const composer = (page) => page.locator('.deft-composer-editor').filter({ visible: true }).last();
const nav = (page, href) => page.locator(`a[href="${href}"]`).filter({ visible: true }).first();
const editor = (page) => page.locator('.ProseMirror[contenteditable="true"]').first();
// The light and dark takes of a shot use the same words and data, so an editor can cut between them.
const byTheme = (theme, light) => light;
const html = (t) => `<p>${t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`;
const has = (json, needle) => JSON.stringify(json ?? '').includes(needle);
async function until(read, ok, { tries = 20, waitMs = 3000, what = 'condition' } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const last = await read().catch(() => null);
    if (ok(last)) return last;
    await pause(waitMs);
  }
  throw new Error(`${what} not seen in time`);
}
const mcpOf = (base, agent) => new McpClient(base, agent.token, { label: 'scripted client' });

// ---- doc text: read and place the caret through the editor itself, never by where a click lands ----
// Top-level blocks of the doc as plain text (TipTap keeps its editor on the element; the DOM is the fallback,
// with other people's cursor labels removed).
const docBlocks = (pg) => pg.evaluate(() => {
  const el = [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].sort((a, b) => b.textContent.length - a.textContent.length)[0] ?? document.querySelector('.ProseMirror');
  if (!el) return null;
  if (el.editor?.state) { const out = []; el.editor.state.doc.forEach((n) => out.push(n.textContent)); return out; }
  return [...el.children].map((c) => { const k = c.cloneNode(true); k.querySelectorAll('[contenteditable="false"]').forEach((x) => x.remove()); return k.textContent; });
});
const trimEnd = (blocks) => { const b = [...(blocks ?? [])]; while (b.length && !b[b.length - 1].trim()) b.pop(); return b; };
const same = (a, b) => JSON.stringify(trimEnd(a)) === JSON.stringify(trimEnd(b));
// Waits until the doc has loaded the text and stopped changing for a second (the shared copy has synced).
async function docReady(pg, needle, timeout = 30_000) {
  const end = Date.now() + timeout;
  let prev = null; let since = 0;
  while (Date.now() < end) {
    const now = JSON.stringify(await docBlocks(pg).catch(() => null));
    if (now !== 'null' && now.includes(needle)) { if (now === prev) { if (Date.now() - since >= 1000) return JSON.parse(now); } else { prev = now; since = Date.now(); } }
    await pause(250);
  }
  throw new Error('the doc did not finish loading');
}
// Puts the caret at the end of the paragraph holding `needle` (or at the very end of the doc when needle is null,
// inside a trailing empty paragraph, adding one if needed). Throws unless the caret is exactly there.
async function placeCaret(pg, needle) {
  const r = await pg.evaluate((needle) => {
    const el = [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].sort((a, b) => b.textContent.length - a.textContent.length)[0] ?? document.querySelector('.ProseMirror');
    const ed = el?.editor;
    if (!ed?.state) return 'no editor';
    const doc = ed.state.doc;
    if (needle === null) {
      const last = doc.lastChild;
      if (!(last && last.type.name === 'paragraph' && last.content.size === 0)) ed.commands.insertContentAt(doc.content.size, { type: 'paragraph' });
      ed.commands.setTextSelection(ed.state.doc.content.size - 1); ed.view.focus();
      const $f = ed.state.selection.$from;
      if (!ed.view.hasFocus()) return 'the editor does not have focus';
      return $f.depth === 1 && $f.parent.type.name === 'paragraph' && $f.parent.content.size === 0 && $f.index(0) === ed.state.doc.childCount - 1 ? 'ok' : 'caret is not in the empty last paragraph';
    }
    let pos = null;
    doc.forEach((n, offset) => { if (pos === null && n.type.name === 'paragraph' && n.textContent.includes(needle)) pos = offset + n.nodeSize - 1; });
    if (pos === null) return 'paragraph not found';
    ed.commands.setTextSelection(pos); ed.view.focus();
    const $f = ed.state.selection.$from;
    if (!ed.view.hasFocus()) return 'the editor does not have focus';
    return $f.depth === 1 && $f.parent.textContent.includes(needle) && $f.parentOffset === $f.parent.content.size ? 'ok' : 'caret is not at the end of the paragraph';
  }, needle);
  if (r !== 'ok') throw new Error(`caret: ${r}`);
}
// After Enter: the caret must sit in a new empty paragraph straight after the one holding `needle`.
async function checkNewLineAfter(pg, needle) {
  const r = await pg.evaluate((needle) => {
    const ed = ([...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].sort((a, b) => b.textContent.length - a.textContent.length)[0] ?? document.querySelector('.ProseMirror'))?.editor;
    const $f = ed?.state?.selection?.$from;
    if (!$f) return 'no editor';
    const i = $f.index(0);
    return $f.depth === 1 && $f.parent.content.size === 0 && i > 0 && ed.state.doc.child(i - 1).textContent.includes(needle) ? 'ok' : 'the new line is not straight after the paragraph';
  }, needle);
  if (r !== 'ok') throw new Error(`caret: ${r}`);
}
const WHO_FOR = 'tired of being woken by flapping checks';
const JONAH_LINE = 'Jonah: press list confirmed for Tuesday.';
const MEI_LINE = 'Mei: hero image swapped for the status page shot.';
// Waits (up to 15 s) for the doc to settle on the expected text; reports what it holds either way.
async function docMatches(pg, want) {
  let blocks = null;
  for (let i = 0; i < 15; i += 1) {
    blocks = await docReady(pg, WHO_FOR).catch(() => null);
    if (blocks && same(blocks, want)) return { blocks, problem: briefProblems(blocks) };
    await pause(1000);
  }
  return { blocks, problem: (blocks && briefProblems(blocks)) ?? 'the doc text is not what the take should leave' };
}
// The brief must always start with its first line, hold no empty blocks inside, and keep added lines whole.
const BRIEF_FIRST = 'Launch: Wednesday';
const WHOLE_LINES = [JONAH_LINE, MEI_LINE];
function briefProblems(blocks) {
  const b = trimEnd(blocks);
  if (!b.length) return 'the doc is empty';
  if (!b[0].startsWith(BRIEF_FIRST)) return `the doc does not start with its first line (it starts "${b[0].slice(0, 40)}")`;
  if (b.some((t) => !t.trim())) return 'an empty line sits inside the doc';
  for (const w of WHOLE_LINES) if (b.some((t) => t.includes(w.slice(0, 12)) && t !== w)) return `"${w.slice(0, 12)}…" is merged into another line`;
  return null;
}

export const MORE = [
  // ---------------- docs ----------------
  {
    id: 'doc-writing', phase: 'A', title: 'Writing a doc', feature: 'docs',
    what: 'Nadia starts a new doc in the company drive, gives it a title and writes a short plan with a heading, a list and a mention.', people: ['nadia'], as: 'nadia',
    async setup({ page, state }) { await page.goto(`/drive/${state.ids.drives.company}`); await visibleText(page, 'Beacon 2.0 launch brief'); },
    async play({ cam, ctx, page, theme, mark }) {
      await cam.click(ctx, page.getByRole('button', { name: 'New document' }).first(), { settle: 600 });
      await page.waitForURL(/\/d\//, { timeout: 20_000 });
      await pause(1200);
      const title = page.getByLabel('Document title');
      await cam.click(ctx, title, { settle: 300 });
      await page.keyboard.press('Control+a');
      await cam.type(ctx, byTheme(theme, 'Beacon 2.0 launch plan', 'Beacon 2.0 press plan'), { settle: 600 });
      await cam.click(ctx, editor(page), { settle: 400 });
      await cam.type(ctx, '# Goal', { settle: 200 });
      await cam.key(ctx, 'Enter', { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Ship multi-region checks, status pages and alert rules to every customer on Wednesday.', 'Three launch posts in order: blog, newsletter, socials. Embargo lifts at 13:00 UTC.'), { cps: 12, settle: 300 });
      await cam.key(ctx, 'Enter', { settle: 300 });
      await cam.type(ctx, '# Owners', { settle: 200 });
      await cam.key(ctx, 'Enter', { settle: 300 });
      await cam.type(ctx, '- Checks and runners: @Ka', { settle: 900 });
      const option = page.getByRole('option', { name: /Kai Moreno/i }).first();
      if (await option.isVisible({ timeout: 5000 }).catch(() => false)) await cam.click(ctx, option, { settle: 400 });
      await cam.key(ctx, 'Enter', { settle: 300 });
      await cam.type(ctx, 'Status page design: Mei', { settle: 300 });
      await cam.key(ctx, 'Enter', { settle: 300 });
      await cam.type(ctx, 'Pricing and press: Jonah', { settle: 1200 });
      mark.hero();
    },
  },
  {
    id: 'doc-coediting', phase: 'A', title: 'Two people writing in one doc', feature: 'co-editing',
    what: 'Mei adds to the launch brief while Jonah types in the same doc at the same time; his cursor and words appear live.', people: ['mei', 'jonah'], as: 'mei',
    async setup({ cam, page, state, theme, data }) {
      data.ghost = await cam.ghost('jonah', { theme });
      await data.ghost.page.goto(`/d/${state.ids.docs.brief}`);
      await editor(data.ghost.page).waitFor();
      await page.goto(`/d/${state.ids.docs.brief}`);
      await editor(page).waitFor();
      await visibleText(page, 'Alert rules per environment');
      data.before = await docReady(page, WHO_FOR);
      await docReady(data.ghost.page, WHO_FOR);
      const bad = briefProblems(data.before);
      if (bad) throw new Error(`the brief was wrong before the take: ${bad}`);
    },
    async play({ cam, ctx, page, data, mark }) {
      const g = data.ghost.page;
      await cam.scroll(ctx, 4, { over: editor(page) });
      await cam.click(ctx, editor(page), { settle: 300 });
      await placeCaret(page, null); // Mei writes in a new last paragraph
      await pause(300);
      const jonah = (async () => {
        await pause(2500);
        // Jonah's line goes on its own new paragraph straight after the "Who it's for" paragraph.
        await placeCaret(g, WHO_FOR);
        await g.keyboard.press('Enter');
        await pause(150);
        await checkNewLineAfter(g, WHO_FOR);
        await g.keyboard.type(JONAH_LINE, { delay: 95 });
      })();
      jonah.catch(() => {}); // a failure surfaces at the beat below, not as an unhandled rejection mid-type
      await cam.type(ctx, MEI_LINE, { settle: 500 });
      await cam.beat(1500, 'co-author done', jonah);
      await pause(2500);
      mark.hero();
      await pause(1500);
    },
    async check({ page, data }) {
      const after = await docReady(page, JONAH_LINE);
      const b = trimEnd(data.before);
      const i = b.findIndex((t) => t.includes(WHO_FOR));
      const want = [...b.slice(0, i + 1), JONAH_LINE, ...b.slice(i + 1), MEI_LINE];
      return { blocks: after, problem: briefProblems(after) ?? (same(after, want) ? null : 'the doc text is not what the take should leave') };
    },
    // Jonah leaves the doc once the take is over, so his avatar and caret are gone from later doc takes.
    async after({ data }) { await data?.ghost?.context?.close(); },
  },
  {
    id: 'history-restore', phase: 'A', title: 'Version history and restore', feature: 'doc history',
    what: 'Mei adds a line to the brief, opens History, picks the named version and restores it.', people: ['mei'], as: 'mei',
    async prep({ api, state, theme }) {
      const name = byTheme(theme, 'Before design review', 'Before the copy pass');
      await api('mei').post(`/api/documents/${state.ids.docs.brief}/versions`, { name });
      return { name };
    },
    async setup({ page, state, data }) {
      await page.goto(`/d/${state.ids.docs.brief}`); await visibleText(page, 'Alert rules per environment');
      data.before = await docReady(page, WHO_FOR);
      const bad = briefProblems(data.before);
      if (bad) throw new Error(`the brief was wrong before the take: ${bad}`);
    },
    async play({ cam, ctx, page, theme, data, mark }) {
      const added = byTheme(theme, 'Pricing page moves to the second week.', 'Press day moves to Thursday.');
      await cam.click(ctx, editor(page), { settle: 300 });
      await placeCaret(page, null);
      await pause(300);
      await cam.type(ctx, added, { settle: 2500 });
      await cam.click(ctx, page.getByRole('button', { name: 'History' }), { settle: 1200 });
      const v = page.getByText(data.name).filter({ visible: true }).first();
      await cam.click(ctx, v, { settle: 1200 });
      mark.hero();
      await cam.click(ctx, page.getByRole('button', { name: new RegExp(`^Restore ${data.name}`) }), { settle: 800 });
      await cam.click(ctx, page.getByRole('button', { name: 'Restore', exact: true }).filter({ visible: true }).last(), { settle: 2500 });
    },
    // The restored doc must be exactly the named version (the brief as it was before the take).
    async check({ page, data }) { return docMatches(page, data.before); },
  },
  {
    id: 'export-word', phase: 'A', title: 'Export to Word', feature: 'docs export',
    what: 'Nadia opens the launch brief\'s menu and exports it as a Word file.', people: ['nadia'], as: 'nadia',
    async setup({ page, state, data }) {
      await page.goto(`/d/${state.ids.docs.brief}`); await visibleText(page, 'Alert rules per environment');
      data.before = await docReady(page, WHO_FOR);
      const bad = briefProblems(data.before);
      if (bad) throw new Error(`the brief was wrong before the take: ${bad}`);
    },
    async check({ page, data }) { return docMatches(page, data.before); },
    async play({ cam, ctx, page, mark }) {
      await pause(800);
      await cam.click(ctx, page.getByRole('button', { name: 'More actions' }), { settle: 900 });
      const item = page.getByRole('menuitem', { name: /Export as Word/ }).or(page.getByText('Export as Word (.docx)')).filter({ visible: true }).first();
      await cam.hover(ctx, item);
      mark.hero(); await pause(1000);
      await cam.click(ctx, item, { settle: 3000 });
    },
  },

  // ---------------- sheets and drive ----------------
  {
    id: 'sheet-formulas-comment', phase: 'A', title: 'Sheet formulas and a cell comment', feature: 'sheets',
    what: 'Mei types price-per-100-checks formulas and an average into the pricing sheet, then comments on a cell.', people: ['mei'], as: 'mei',
    async setup({ page, state }) { await page.goto(`/d/${state.ids.sheets.pricing}`); await visibleText(page, 'Heartline'); },
    async play({ cam, ctx, page, theme, mark }) {
      await cam.click(ctx, page.getByRole('gridcell', { name: /Beacon \(2\.0\)/ }).first(), { settle: 500 });
      for (let i = 0; i < 5; i += 1) { await page.keyboard.press('ArrowRight'); await pause(220); }
      await pause(600);
      for (const r of [1, 2, 3, 4, 5]) { await cam.type(ctx, `=C${r}/D${r}*100`, { cps: 9, settle: 150 }); await cam.key(ctx, 'Enter', { settle: 350 }); }
      await cam.type(ctx, '=AVERAGE(F1:F5)', { cps: 9, settle: 200 });
      await cam.key(ctx, 'Enter', { settle: 1200 });
      mark.hero();
      await cam.click(ctx, page.getByRole('gridcell', { name: byTheme(theme, /^58$/, /^39$/) }).first(), { settle: 500 });
      await cam.click(ctx, page.getByRole('button', { name: /^Comment$/ }).filter({ visible: true }).first(), { settle: 600 });
      const box = page.getByLabel('Add a comment');
      await cam.click(ctx, box, { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Cheapest per check, but 50 checks is not a real Team plan. Worth a footnote.', 'Pingwell raised Team from 35 to 39 last month.'), { settle: 500 });
      await cam.click(ctx, page.locator('form').filter({ has: box }).getByRole('button', { name: /^Comment$/ }), { settle: 2000 });
    },
  },
  {
    id: 'drive-pdf', phase: 'A', title: 'Drive and a PDF preview', feature: 'drive',
    what: 'Nadia browses the company drive and opens the one-pager PDF in the viewer.', people: ['nadia'], as: 'nadia',
    async setup({ page, state }) { await page.goto(`/drive/${state.ids.drives.company}`); await visibleText(page, 'beacon-2-one-pager.pdf'); },
    async play({ cam, ctx, page, mark }) {
      mark.hero();
      await cam.hover(ctx, page.getByText('Beacon 2.0 launch brief').filter({ visible: true }).first());
      await pause(800);
      await cam.click(ctx, page.getByText('beacon-2-one-pager.pdf').filter({ visible: true }).first(), { settle: 800 });
      await cam.beat(2500, 'PDF shown', () => page.locator('canvas, iframe, embed, object, [data-pdf-page]').first().waitFor({ timeout: 30_000 }));
      await cam.scroll(ctx, 3);
    },
  },

  // Keyword alerts run before the agent shots, so no agent receipt from a later take sits in Nadia's inbox.
  {
    id: 'keyword-alert', phase: 'A', grant: ['notifications'], title: 'Keyword alerts: setting them', feature: 'keyword alerts',
    what: 'Nadia adds the words she wants to hear about (Fernhill, churn, renewal) in her settings and saves.', people: ['nadia'], as: 'nadia',
    async setup({ page }) {
      await page.goto('/settings/profile');
      await page.getByRole('button', { name: 'Availability & notifications' }).or(page.getByRole('tab', { name: 'Availability & notifications' })).first().click();
      await page.getByPlaceholder('launch, buyer, blocker, invoice').fill('');
    },
    async play({ cam, ctx, page, mark }) {
      const field = page.getByPlaceholder('launch, buyer, blocker, invoice');
      await cam.click(ctx, field, { settle: 300 });
      await cam.type(ctx, 'Fernhill, churn, renewal', { settle: 500 });
      await cam.click(ctx, page.getByRole('button', { name: /Save profile & preferences/ }), { settle: 1500 });
      mark.hero();
    },
  },
  {
    id: 'keyword-in-inbox', phase: 'A', title: 'Keyword alerts: one arrives', feature: 'keyword alerts',
    what: 'A message in #customers names Fernhill; it reaches Nadia\'s Notifications without a mention.', people: ['nadia', 'kai'], as: 'nadia',
    async prep({ api }) { await api('nadia').patch('/api/auth/me', { notification_keywords: ['Fernhill', 'churn', 'renewal'] }).catch(() => {}); return {}; },
    // Starts in #general (a full channel), not the dashboard with its empty "due today" card.
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.general}`); await composer(page).waitFor(); await pause(1500); },
    async play({ cam, ctx, page, api, state, mark }) {
      const msg = 'Fernhill asked about SSO pricing again before their renewal call on Friday.';
      await cam.beat(5000, 'keyword alert stored', async () => {
        await api('kai').post(`/api/messages/${state.ids.spaces.customers}`, { content: html(msg) });
        await until(() => api('nadia').get('/api/inbox'), (j) => has(j, msg.slice(0, 30)), { tries: 30, waitMs: 1000, what: 'keyword alert' });
      });
      await cam.click(ctx, nav(page, '/inbox'), { settle: 1200 });
      await cam.beat(0, 'alert listed', () => visibleText(page, msg.slice(0, 30)));
      const item = page.getByText(msg.slice(0, 30), { exact: false }).filter({ visible: true }).first();
      await cam.hover(ctx, item);
      mark.hero(); await pause(1500);
    },
  },

  // ---------------- agents ----------------
  {
    id: 'agent-approval', phase: 'A', notes: ['crop the parameter block (it shows a raw id); re-shoot on 170'], title: 'An agent asks, a person approves', feature: 'agent approvals',
    what: 'Forge, Kai\'s coding agent, asks before posting; Kai approves it from Notifications and the post appears in the launch channel.', people: ['kai', 'Forge (agent)'], as: 'kai',
    async prep({ base, state, theme }) {
      const forge = state.ids.agents.forge;
      const mcp = mcpOf(base, forge);
      await mcp.initialize();
      const content = byTheme(theme, 'Queue-growth alerting is live in staging. It pages on-call after 5 minutes of growth. Production on Wednesday with the launch.',
        'Retry-before-alert is on in staging: checks confirm after 2 failures before paging. Production on Wednesday.');
      await mcp.call('request_human_approval', { caller_employee_slug: forge.slug, action: 'send_message',
        summary: byTheme(theme, 'Post the queue-growth alert rollout note in #beacon-2-launch', 'Post the retry-before-alert rollout note in #beacon-2-launch'),
        params: { target: { space_id: state.ids.spaces.launch }, content } });
      return { content };
    },
    // Starts in #general (a full channel), not the dashboard with its empty "due today" card.
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.general}`); await page.locator('.deft-composer-editor').filter({ visible: true }).last().waitFor(); await pause(1500); },
    async play({ cam, ctx, page, state, data, mark }) {
      await cam.click(ctx, nav(page, '/inbox'), { settle: 800 });
      const tab = page.getByRole('tab', { name: /Approvals/ }).or(page.getByRole('button', { name: /^Approvals/ })).filter({ visible: true }).first();
      if (await tab.isVisible().catch(() => false)) await cam.click(ctx, tab, { settle: 1200 });
      await cam.beat(1500, 'request listed', () => visibleText(page, data.content.slice(0, 20), 30_000).catch(() => {}));
      mark.hero(); await pause(1500);
      await cam.click(ctx, page.getByRole('button', { name: /^(Approve|Accept)/i }).filter({ visible: true }).first(), { settle: 1800 });
      await cam.click(ctx, page.locator(`a[href*="${state.ids.spaces.launch}"]`).filter({ visible: true }).first(), { settle: 1500 });
      await cam.beat(1500, 'post shown', () => visibleText(page, data.content.slice(0, 30), 20_000));
    },
  },
  {
    id: 'agent-suggestion', phase: 'A', title: 'An agent\'s suggestion, accepted', feature: 'agent doc suggestions',
    what: 'Forge suggested a line in the launch brief; Nadia reviews the suggestion and accepts it.', people: ['nadia', 'Forge (agent)'], as: 'nadia',
    async prep({ api, base, state, theme }) {
      const forge = state.ids.agents.forge;
      const doc = state.ids.docs.brief;
      const line = byTheme(theme, 'Queue-growth alerting: Forge (agent), reviewed by Kai', 'Retry-before-alert default of 2: Forge (agent), reviewed by Kai');
      await api('nadia').post(`/api/documents/${doc}/shares`, { principal_type: 'user', principal_id: forge.userId, role: 'edit' }).catch(() => {});
      const ask = byTheme(theme, 'please add a line for queue-growth alerting to the launch brief, as a suggestion I can review.', 'please add a line for the retry-before-alert default to the launch brief, as a suggestion I can review.');
      await api('nadia').post(`/api/messages/${state.ids.spaces.launch}`, { content: `<p><@${forge.userId}|Forge> ${ask}</p>` });
      const mcp = mcpOf(base, forge);
      await mcp.initialize();
      const item = await until(async () => {
        const r = await mcp.call('fetch_unread', { caller_employee_slug: forge.slug });
        const j = typeof r === 'string' ? JSON.parse(r) : r;
        return (j?.pending_actions ?? []).find((a) => a.action === 'chat_mention' && JSON.stringify(a).includes(ask.slice(18, 50))) ?? null;
      }, (a) => Boolean(a?.id), { tries: 15, waitMs: 3000, what: 'the mention as a work item' });
      await mcp.call('document_edit', { caller_employee_slug: forge.slug, document_id: doc, mode: 'suggest', work_item_id: item.id, summary: 'Add a line to the brief', ops: [{ op: 'append', markdown: line }] });
      return { line };
    },
    async setup({ page, state, data }) {
      await page.goto(`/d/${state.ids.docs.brief}`); await visibleText(page, 'Alert rules per environment');
      data.before = await docReady(page, WHO_FOR);
      const bad = briefProblems(data.before);
      if (bad) throw new Error(`the brief was wrong before the take: ${bad}`);
    },
    // Accepting Forge's suggestion adds its one line at the end, and nothing else changes.
    async check({ page, data }) { return docMatches(page, [...trimEnd(data.before), data.line]); },
    async play({ cam, ctx, page, data, mark }) {
      await cam.click(ctx, page.getByRole('button', { name: /Review changes/i }).filter({ visible: true }).first(), { settle: 1500 });
      mark.hero(); await pause(1200);
      await cam.click(ctx, page.getByRole('button', { name: /^Accept/ }).filter({ visible: true }).first(), { settle: 1500 });
      await cam.beat(1000, 'line shown', () => visibleText(page, data.line.slice(0, 25)));
    },
  },

  // ---------------- talk ----------------
  {
    id: 'standup', phase: 'A', title: 'A standup in #general', feature: 'chat',
    what: 'A teammate posts their standup in #general.', people: ['mei'], as: (theme) => byTheme(theme, 'mei', 'jonah'),
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.general}`); await pause(1500); },
    async play({ cam, ctx, page, theme, mark }) {
      const text = byTheme(theme, 'Standup: yesterday the status page empty states, today the 90-day uptime strip, no blockers.',
        'Standup: yesterday the press list, today the launch post with Aria, blocked on final pricing.');
      await cam.click(ctx, composer(page), { settle: 400 });
      await cam.type(ctx, text, { cps: 12, settle: 500 });
      await cam.key(ctx, 'Enter', { settle: 1800 });
      mark.hero();
    },
  },
  {
    id: 'ci-hook', phase: 'A', title: 'CI posts into #eng', feature: 'channel hooks',
    what: 'Kai is in #eng when the CI pipeline posts a build result through the channel hook.', people: ['kai', 'CI'], as: 'kai',
    async prep({ api, state }) {
      if (!state.ciHook) { const made = await api('kai').post(`/api/spaces/${state.ids.spaces.eng}/hooks`, { name: 'CI' }); state.ciHook = made?.url; }
      return {};
    },
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.eng}`); await pause(1500); },
    async play({ cam, page, state, theme, base, mark }) {
      await pause(1500);
      const text = byTheme(theme, 'Build 1482 on main passed: 212 checks green, staging deploy started.', 'Build 1490 on main passed: 219 checks green, production deploy queued.');
      await cam.beat(3000, 'CI post shown', async () => {
        await fetch(`${base}${state.ciHook}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
        await visibleText(page, text.slice(0, 20));
      });
      mark.hero();
      await pause(1000);
    },
  },
  {
    id: 'do-not-disturb', phase: 'A', grant: ['notifications'], title: 'Do Not Disturb: turning it on', feature: 'presence',
    what: 'Mei turns on Do Not Disturb for two hours of focus time.', people: ['mei'], as: 'mei',
    async prep({ api }) { await api('mei').patch('/api/users/dnd', { enabled: false }).catch(() => {}); return {}; },
    async setup({ page }) {
      await page.goto('/settings/profile');
      await page.getByRole('button', { name: 'Availability & notifications' }).or(page.getByRole('tab', { name: 'Availability & notifications' })).first().click();
    },
    async play({ cam, ctx, page, mark }) {
      await cam.click(ctx, page.getByRole('button', { name: 'Set DND' }), { settle: 800 });
      await cam.beat(0, 'DND shown', () => visibleText(page, 'DND enabled', 10_000));
      mark.hero(); await pause(1500);
    },
  },
  {
    id: 'dnd-mention-waits', phase: 'A', title: 'Do Not Disturb: a mention waits', feature: 'presence',
    what: 'While Mei is on Do Not Disturb, Nadia mentions her; nothing pops up, and the mention waits in her Notifications.', people: ['mei', 'nadia'], as: 'mei',
    async prep({ api }) { await api('mei').patch('/api/users/dnd', { enabled: true }).catch(() => {}); return {}; },
    // Starts in #general (a full channel), not the dashboard with its empty "due today" card.
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.general}`); await composer(page).waitFor(); await pause(1500); },
    async play({ cam, ctx, page, api, state, mark }) {
      const quiet = 'when you are back, can you check the dark mode contrast on the uptime strip?';
      await cam.beat(5000, 'mention stored', async () => {
        await api('nadia').post(`/api/messages/${state.ids.spaces.design}`, { content: `<p><@${state.sessions.mei.userId}|Mei Lin Zhang> ${quiet}</p>` });
        await until(() => api('mei').get('/api/inbox'), (j) => has(j, quiet.slice(0, 25)), { tries: 30, waitMs: 1000, what: 'mention during DND' });
      });
      await cam.click(ctx, nav(page, '/inbox'), { settle: 1200 });
      await cam.beat(0, 'mention listed', () => visibleText(page, quiet.slice(0, 25)));
      const item = page.getByText(quiet.slice(0, 25), { exact: false }).filter({ visible: true }).first();
      await cam.hover(ctx, item);
      mark.hero(); await pause(1500);
    },
    async after({ api }) { await api('mei').patch('/api/users/dnd', { enabled: false }); },
  },
  {
    id: 'schedule-send', phase: 'A', notes: ['crop or avoid the queued notice under the @Forge request'], title: 'Schedule send', feature: 'scheduled messages',
    what: 'Jonah writes the embargo note and schedules it for tomorrow morning.', people: ['jonah'], as: 'jonah',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.launch}`); await pause(1500); },
    async play({ cam, ctx, page, theme, mark }) {
      await cam.click(ctx, composer(page), { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Embargo lifts at 13:00 UTC today. Posts go out in this order: blog, newsletter, socials.', 'Reminder: launch post goes live at 13:00 UTC. Please hold all social posts until then.'), { cps: 12, settle: 500 });
      await cam.click(ctx, page.getByTitle('Schedule send'), { settle: 900 });
      mark.hero(); await pause(800);
      await cam.click(ctx, page.getByRole('button', { name: 'Tomorrow 9:00 AM' }), { settle: 2000 });
    },
  },
  {
    id: 'reminder', phase: 'A', title: 'Remind me about a message', feature: 'reminders',
    what: 'Kai sets a reminder on a message from its menu.', people: ['kai'], as: 'kai',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.launch}`); await visibleText(page, 'Multi-region checks are feature-complete'); },
    async play({ cam, ctx, page, mark }) {
      const row = page.locator('[data-message-id]').filter({ hasText: 'Multi-region checks are feature-complete' }).last();
      await row.scrollIntoViewIfNeeded();
      await cam.hover(ctx, row);
      await pause(700);
      await cam.click(ctx, row.getByRole('button', { name: 'More message actions' }), { settle: 800 });
      await cam.click(ctx, page.getByText('Remind me', { exact: true }).filter({ visible: true }).last(), { settle: 800 });
      const in20 = page.getByText('In 20 minutes', { exact: true }).filter({ visible: true }).last();
      await cam.hover(ctx, in20);
      mark.hero(); await pause(800);
      await cam.click(ctx, in20, { settle: 2000 });
    },
  },
  {
    id: 'calendar-week', phase: 'A', title: 'The calendar week', feature: 'calendar',
    what: 'In the calendar\'s Week view, Nadia books the go/no-go meeting for today and it lands in the week.', people: ['nadia'], as: 'nadia',
    async setup({ page }) { await page.goto('/calendar?view=week'); await pause(2000); },
    async play({ cam, ctx, page, theme, mark }) {
      await cam.click(ctx, page.getByRole('button', { name: /New event/ }).filter({ visible: true }).first(), { settle: 800 });
      await cam.click(ctx, page.getByPlaceholder('Event title'), { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Beacon 2.0 go/no-go', 'Launch-day war room'), { settle: 500 });
      const d = new Date(); // today, so it is in the week on screen
      const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      await page.locator('input[type="date"]').first().fill(ymd);
      await page.locator('input[type="time"]').first().fill(byTheme(theme, '16:00', '13:00'));
      await page.locator('input[type="time"]').nth(1).fill(byTheme(theme, '16:30', '14:00')).catch(() => {});
      await pause(600);
      const desc = page.getByPlaceholder('Add description');
      if (await desc.isVisible().catch(() => false)) { await cam.click(ctx, desc, { settle: 200 }); await cam.type(ctx, 'Checklist: checks, status pages, alert rules, pricing page.', { cps: 13, settle: 400 }); }
      await cam.click(ctx, page.locator('form button[type="submit"]').filter({ visible: true }).last(), { settle: 1500 });
      await page.keyboard.press('Escape').catch(() => {});
      await pause(1200);
      mark.hero(); await pause(1200);
    },
  },
  {
    id: 'announce-all', phase: 'A', title: '@all announcement', feature: 'announcements',
    what: 'Nadia tells the whole company the launch is go with @all in #general.', people: ['nadia'], as: 'nadia',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.general}`); await pause(1500); },
    async play({ cam, ctx, page, theme, mark }) {
      await cam.click(ctx, composer(page), { settle: 300 });
      await cam.type(ctx, '@all', { settle: 600 });
      await page.keyboard.press('Escape');
      await cam.type(ctx, byTheme(theme, ' Launch is go for Wednesday 15:00 UTC. Thank you, everyone.', ' We hit 50 active teams this morning. Thank you, everyone.'), { cps: 12, settle: 500 });
      await cam.key(ctx, 'Enter', { settle: 1800 });
      mark.hero();
    },
  },
  {
    id: 'guest-view', phase: 'A', title: 'A guest\'s view', feature: 'guests',
    what: 'Aria, a contract copywriter, works as a guest: she sees only the shared channel and doc, and posts her draft note.', people: ['aria'], as: 'aria',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.copy}`); await composer(page).waitFor(); await pause(1200); },
    async play({ cam, ctx, page, theme, mark }) {
      mark.hero(); await pause(1200);
      await cam.click(ctx, composer(page), { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Draft two of the launch post is in the brand voice doc. Shorter hero line this time.', 'Tagline options are in the brand voice doc, my pick is the second one.'), { cps: 12, settle: 500 });
      await cam.key(ctx, 'Enter', { settle: 1800 });
    },
  },
  {
    id: 'contacts-task', phase: 'A', title: 'Contacts and a linked task', feature: 'Contacts app',
    what: 'Jonah opens the Contacts app, picks Fernhill Analytics and adds a follow-up task linked to the customer.', people: ['jonah'], as: 'jonah',
    async setup({ page }) { await page.goto('/modules/contacts'); await visibleText(page, 'Fernhill Analytics', 30_000); },
    async play({ cam, ctx, page, state, theme, mark }) {
      mark.hero(); await pause(1000);
      const companies = page.getByRole('tab', { name: 'Companies' }).or(page.getByRole('button', { name: 'Companies', exact: true })).or(page.getByRole('link', { name: 'Companies', exact: true })).filter({ visible: true }).first();
      await cam.click(ctx, companies, { settle: 1500 });
      await cam.click(ctx, page.getByText('Fernhill Analytics', { exact: true }).filter({ visible: true }).first(), { settle: 1800 });
      const add = page.getByRole('button', { name: /Add follow-up/ });
      const opened = await add.waitFor({ timeout: 6000 }).then(() => true, () => false);
      if (!opened) {
        cam.note('the company page was opened by its address (a click on the row did not open it)');
        await page.goto(`/modules/contacts/companies/${state.ids.contacts['Fernhill Analytics'].companyId}`);
        await cam.settle(ctx, 2000);
      }
      await cam.click(ctx, add, { settle: 800 });
      const dialog = page.getByRole('dialog').last();
      await cam.click(ctx, dialog.getByLabel('Task title'), { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Send Fernhill the SSO pricing one-pager', 'Book the Fernhill renewal call'), { settle: 500 });
      await dialog.getByLabel('Project').selectOption({ index: 1 });
      await dialog.getByLabel('Assignee').selectOption({ label: 'Jonah Becker' }).catch(() => {});
      await pause(500);
      const tomorrow = dialog.getByRole('button', { name: 'Tomorrow' });
      if (await tomorrow.isVisible().catch(() => false)) await cam.click(ctx, tomorrow, { settle: 500 });
      await cam.click(ctx, dialog.getByRole('button', { name: /create|add|save/i }).last(), { settle: 2000 });
    },
  },
  {
    id: 'wiki-retro', phase: 'A', title: 'The launch retro in the wiki', feature: 'Knowledge wiki',
    what: 'Nadia adds the launch retro to the wiki.', people: ['nadia'], as: 'nadia',
    async setup({ page }) { await page.goto('/knowledge'); await pause(1800); },
    async play({ cam, ctx, page, theme, mark }) {
      await cam.click(ctx, page.getByRole('button', { name: /^New$/ }).filter({ visible: true }).first(), { settle: 800 });
      await cam.click(ctx, page.getByPlaceholder('Page title...'), { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Beacon 2.0 launch retro', 'Launch week: what we learned'), { settle: 400 });
      const summary = page.getByPlaceholder('Brief summary...');
      if (await summary.isVisible().catch(() => false)) { await cam.click(ctx, summary, { settle: 200 }); await cam.type(ctx, 'What went well, what to change for 2.1.', { cps: 13, settle: 300 }); }
      await cam.click(ctx, page.getByPlaceholder('Write page content...'), { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'Went well: multi-region checks shipped on time. Change: start pricing work two weeks earlier.',
        'Went well: the press kit was ready a day early. Change: book the load test before code freeze.'), { cps: 14, settle: 500 });
      await cam.click(ctx, page.getByRole('button', { name: /create|save|publish/i }).filter({ visible: true }).last(), { settle: 2000 });
      mark.hero();
    },
  },
  {
    id: 'huddle-cameras', phase: 'A', title: 'A huddle with cameras', feature: 'huddles',
    what: 'Mei starts a design-review huddle in #design, Kai joins, and both turn their cameras on. (Camera feeds are generated colour fields, not people.)', people: ['mei', 'kai'], as: 'mei',
    async setup({ cam, page, state, theme, data }) {
      data.ghost = await cam.ghost('kai', { theme });
      await data.ghost.page.goto(`/chat?space=${state.ids.spaces.design}`);
      await page.goto(`/chat?space=${state.ids.spaces.design}`);
      await pause(1500);
    },
    async play({ cam, ctx, page, state, data, mark }) {
      const g = data.ghost.page;
      await cam.click(ctx, page.getByRole('button', { name: /^Start a huddle in/ }), { settle: 1500 });
      await g.getByRole('button', { name: /^Join huddle in/ }).first().click({ timeout: 30_000 });
      const open = g.getByRole('button', { name: /^Open huddle in/ });
      if (await open.isVisible({ timeout: 3000 }).catch(() => false)) await open.click();
      await g.getByRole('button', { name: 'Turn camera on' }).click({ timeout: 15_000 }).catch(() => {});
      const mine = page.getByRole('button', { name: /^Open huddle in/ });
      if (await mine.isVisible({ timeout: 3000 }).catch(() => false)) await cam.click(ctx, mine, { settle: 800 });
      await cam.click(ctx, page.getByRole('button', { name: 'Turn camera on' }), { settle: 1500 });
      await cam.beat(6000, 'second camera on', () => page.locator('[aria-label^="Kai Moreno, camera on"]').first().waitFor({ state: 'attached', timeout: 45_000 }).catch(() => {}));
      const expand = page.getByRole('button', { name: /^(Expand huddle|Open huddle in)/ }).filter({ visible: true }).first();
      if (await expand.isVisible().catch(() => false)) await cam.click(ctx, expand, { settle: 1500 });
      mark.hero(); await pause(4000);
      await cam.click(ctx, page.getByRole('button', { name: 'Leave huddle' }).filter({ visible: true }).first(), { settle: 1500 });
      await g.getByRole('button', { name: 'Leave huddle' }).first().click().catch(() => {});
      void state;
    },
  },

  // ---------------- phone ----------------
  {
    id: 'voice-message', phase: 'A', notes: ['crop or avoid the queued notice under the @Forge request'], title: 'A voice message from a phone', feature: 'voice messages', devices: ['phone'],
    what: 'On the train, Jonah records a short voice message in the launch channel and sends it.', people: ['jonah'], as: 'jonah',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.launch}`); await pause(2000); },
    async play({ cam, ctx, page, mark }) {
      await cam.click(ctx, page.getByRole('button', { name: 'Record voice memo' }).filter({ visible: true }).first(), { settle: 500 });
      await page.getByRole('button', { name: 'Send voice message' }).waitFor({ timeout: 10_000 });
      mark.hero();
      await pause(4000);
      await cam.click(ctx, page.getByRole('button', { name: 'Send voice message' }), { settle: 2500 });
    },
  },

  // ---------------- with the model (Catch Up and Knowledge only) ----------------
  {
    id: 'catch-up', phase: 'A', ai: true, replay: '/recap', title: 'Catch Up on a busy channel', feature: 'Catch Up',
    what: 'Jonah was out for two days; Catch Up summarises the launch channel for him.', people: ['jonah'], as: 'jonah',
    async setup({ page, state }) { await page.goto(`/chat?space=${state.ids.spaces.launch}`); await pause(2000); },
    async play({ cam, ctx, page, mark }) {
      const done = page.waitForResponse((r) => r.url().includes('/recap') && r.request().method() === 'POST', { timeout: 120_000 }).catch(() => null);
      await cam.click(ctx, page.getByRole('button', { name: 'Catch up on this space' }), { settle: 300 });
      let res = null;
      await cam.beat(0, 'answer', async () => { res = await done; await page.getByText('Reading...').waitFor({ state: 'hidden', timeout: 60_000 }).catch(() => {}); });
      if (!res?.ok()) throw new Error(`recap answered ${res?.status() ?? 'nothing'}`);
      await pause(1500);
      mark.hero(); await pause(2500);
    },
  },
  {
    id: 'knowledge-answer', phase: 'A', ai: true, replay: '/api/wiki/ask', title: 'Knowledge answers from the wiki', feature: 'Knowledge ask',
    what: 'Mei asks Knowledge what the launch retro says; the answer cites the wiki page.', people: ['mei'], as: 'mei',
    async setup({ page }) { await page.goto('/knowledge'); await page.getByPlaceholder('Ask what the workspace knows...').waitFor({ timeout: 20_000 }); await pause(1200); },
    async play({ cam, ctx, page, theme, mark }) {
      const box = page.getByPlaceholder('Ask what the workspace knows...');
      await cam.click(ctx, box, { settle: 300 });
      await cam.type(ctx, byTheme(theme, 'What did the launch retro say we should keep and change?', 'What should we change before the 2.1 launch?'), { settle: 500 });
      const answered = page.waitForResponse((r) => r.url().includes('/api/wiki/ask'), { timeout: 120_000 }).catch(() => null);
      await cam.key(ctx, 'Enter', { settle: 300 });
      let res = null;
      await cam.beat(0, 'answer', async () => { res = await answered; });
      if (!res?.ok()) throw new Error(`ask answered ${res?.status() ?? 'nothing'}`);
      await pause(3000);
      mark.hero(); await pause(2500);
    },
  },
];
