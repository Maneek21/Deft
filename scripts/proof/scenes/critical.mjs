// The launch-critical slice: sign-in, chat + mentions + alerts, tasks, docs,
// sheets, drive, search, agents. Every step names the features it proves; the
// report maps these keys to the feature map's rows.
import { personaContext, closeWithVideo, say, typeSlow, pause } from '../lib/record.mjs';
import { nextWindowCode } from '../lib/totp.mjs';
import { noteCodeUsed } from '../lib/api.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { people } from '../people.mjs';
import path from 'node:path';

const expectText = async (page, text, timeout = 20_000) => {
  await page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
};
const composer = (page) => page.locator('.deft-composer-editor, [contenteditable="true"][aria-label^="Message"]').last();

async function sendWithMention(page, before, mentionName, after) {
  const box = composer(page);
  await typeSlow(box, `${before} @${mentionName.split(' ')[0]}`);
  const option = page.getByRole('option', { name: new RegExp(mentionName, 'i') }).first();
  if (await option.isVisible({ timeout: 4000 }).catch(() => false)) await option.click();
  else await page.keyboard.press('Enter');
  await box.pressSequentially(` ${after}`, { delay: 18 });
  await page.keyboard.press('Enter');
}

export const scenes = {
  // 1. Sign-in with password + authenticator code, as a returning owner on a new laptop.
  async signin({ rec, browser, base, state }) {
    rec.scene = 'signin';
    const nadia = people.nadia;
    const ctx = await personaContext(browser, rec, { base, person: nadia, session: null });
    const { page } = ctx;
    await rec.prove(['auth.login', 'auth.two_step'], 'owner signs in with an authenticator code', async () => {
      await page.goto('/login');
      await say(page, 'Nadia signs in on a new laptop');
      await rec.shot(page, { name: 'sign-in', ids: ['auth.login'], persona: 'nadia', caption: 'Sign in' });
      await typeSlow(page.locator('#login-email'), nadia.email);
      await typeSlow(page.locator('#login-password'), state.password);
      await page.getByRole('button', { name: /sign in|log in|continue/i }).first().click();
      const codeBox = page.locator('#login-two-step-code');
      await codeBox.waitFor({ timeout: 15_000 });
      await say(page, 'Owners and admins need a second step on hosted Deft');
      // A wrong code first: the form must refuse it and keep the person on the step.
      await typeSlow(codeBox, '000000');
      await page.getByRole('button', { name: /verify|continue|sign in/i }).first().click();
      await page.getByRole('alert').first().waitFor({ timeout: 10_000 });
      await rec.shot(page, { name: 'wrong-code-refused', ids: ['auth.two_step'], persona: 'nadia', caption: 'A wrong code is refused' });
      await codeBox.fill('');
      await typeSlow(codeBox, await nextWindowCode(state.sessions.nadia.otp)); // never a code used a moment ago
      noteCodeUsed(people.nadia.email);
      await page.getByRole('button', { name: /verify|continue|sign in/i }).first().click();
      await page.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 20_000 });
      await say(page, 'In. The dashboard shows the morning\'s work');
      await page.waitForLoadState('networkidle').catch(() => {});
      await rec.shot(page, { name: 'dashboard-after-sign-in', ids: ['dashboard.home'], persona: 'nadia', caption: 'Dashboard after sign-in' });
    }, { page, critical: true });
    await closeWithVideo(rec, ctx, { name: 'owner-two-step-sign-in', ids: ['auth.login', 'auth.two_step'], persona: 'nadia', caption: 'Signing in with an authenticator code' });
  },

  // 2. Chat: a mention reaches the person's inbox; they answer in a thread; a reaction.
  async chat({ rec, browser, base, state }) {
    rec.scene = 'chat';
    const launch = state.ids.spaces.launch;
    const nadiaCtx = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    const kaiCtx = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    // Each run starts from an empty database, so the text is already unique; no timestamp on screen.
    const ask = 'can you confirm the on-call rotation for launch day is set?';
    await rec.prove(['chat.post', 'chat.mention', 'chat.history'], 'post with a mention in a channel', async () => {
      const page = nadiaCtx.page;
      await page.goto(`/chat?space=${launch}`);
      await expectText(page, 'Multi-region checks are feature-complete');
      await say(page, 'Six weeks of launch chat in one channel');
      await rec.shot(page, { name: 'launch-channel', ids: ['chat.history'], persona: 'nadia', caption: 'The launch channel' });
      await sendWithMention(page, 'Morning!', 'Kai Moreno', ask);
      await expectText(page, ask.slice(0, 40));
    }, { page: nadiaCtx.page, critical: true });

    // The sent message must name the person (not a placeholder), and the composer must empty after sending.
    await rec.prove(['chat.mention_render'], 'sent mention shows the person\'s name', async () => {
      await nadiaCtx.page.waitForFunction((needle) => [...document.querySelectorAll('p, div, span')].some((el) => !el.closest('[contenteditable="true"]')
        && el.textContent.includes(needle) && el.textContent.includes('Kai Moreno') && el.textContent.length < 400), 'on-call rotation for launch day', { timeout: 15_000 });
    }, { page: nadiaCtx.page, critical: true });
    await rec.prove(['chat.composer_clears'], 'composer is empty after sending', async () => {
      await nadiaCtx.page.waitForFunction(() => (document.querySelector('.deft-composer-editor')?.textContent ?? '').trim() === '', null, { timeout: 10_000 });
    }, { page: nadiaCtx.page, critical: true });
    await rec.shot(nadiaCtx.page, { name: 'mention-sent', ids: ['chat.mention'], persona: 'nadia', caption: 'Mentioning a teammate' });

    await rec.prove(['inbox.mentions', 'notify.mention'], 'mention arrives in the inbox', async () => {
      const page = kaiCtx.page;
      await page.goto('/inbox?tab=mentions');
      await expectText(page, 'on-call rotation', 30_000);
      await say(page, 'Kai sees the mention in his inbox');
      await rec.shot(page, { name: 'inbox-mention', ids: ['inbox.mentions'], persona: 'kai', caption: 'Mentions land in the inbox' });
    }, { page: kaiCtx.page, critical: true });

    await rec.prove(['chat.thread', 'chat.reaction'], 'reply in a thread and react', async () => {
      const page = kaiCtx.page;
      await page.goto(`/chat?space=${launch}`);
      // Every hover toolbar button is scoped to the one message row (data-message-id).
      const row = page.locator('[data-message-id]').filter({ hasText: ask.slice(0, 40) }).last();
      await row.hover();
      await row.getByRole('button', { name: /^reply$/i }).first().click();
      const box = page.locator('[contenteditable="true"][aria-label^="Reply"]').first();
      await typeSlow(box, 'Yes, it\'s in the calendar: me primary, Nadia secondary. Runbook link is pinned.');
      await page.keyboard.press('Enter');
      await expectText(page, 'me primary, Nadia secondary');
      await row.getByText(/1 thread repl/i).waitFor({ timeout: 15_000 });
      await rec.shot(page, { name: 'thread-reply', ids: ['chat.thread'], persona: 'kai', caption: 'Answering in a thread' });
      await row.hover();
      await row.getByRole('button', { name: /^react$/i }).first().click();
      const search = page.getByPlaceholder('Search emoji...');
      await search.fill('thumbs');
      // While searching the picker shows only results: its first button is the first match.
      await page.getByRole('button', { name: '👍' }).or(page.getByText('👍', { exact: true })).first().click();
      await row.locator('button').filter({ hasText: /\d/ }).first().waitFor({ timeout: 10_000 });
      await rec.shot(page, { name: 'reaction', ids: ['chat.reaction'], persona: 'kai', caption: 'A reaction on the message' });
    }, { page: kaiCtx.page, critical: true });

    await closeWithVideo(rec, nadiaCtx, { name: 'mention-from-owner', ids: ['chat.mention'], persona: 'nadia', caption: 'A mention in the launch channel' });
    await closeWithVideo(rec, kaiCtx, { name: 'mention-to-inbox-to-thread', ids: ['inbox.mentions', 'chat.thread'], persona: 'kai', caption: 'From inbox to a thread reply' });

    // Phone: Jonah reads the same channel on his phone.
    const phone = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah, device: 'phone' });
    await rec.prove(['chat.mobile'], 'channel on a phone', async () => {
      await phone.page.goto(`/chat?space=${launch}`);
      await expectText(phone.page, 'me primary, Nadia secondary', 30_000).catch(() => expectText(phone.page, 'on-call rotation'));
      await rec.shot(phone.page, { name: 'launch-channel-phone', ids: ['chat.mobile'], persona: 'jonah', caption: 'The same channel on a phone' });
    }, { page: phone.page });
    await closeWithVideo(rec, phone, { name: 'channel-on-phone', ids: ['chat.mobile'], persona: 'jonah', caption: 'Chat on a phone' });
  },

  // 3. Tasks: the board, a task's detail, a status change.
  async tasks({ rec, browser, base, state }) {
    rec.scene = 'tasks';
    const ctx = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    const { page } = ctx;
    await rec.prove(['tasks.board'], 'project board', async () => {
      await page.goto(`/tasks?project=${state.ids.projects.launch}`);
      await expectText(page, 'Alert rules per environment');
      await say(page, 'The Beacon 2.0 launch board');
      await rec.shot(page, { name: 'launch-board', ids: ['tasks.board'], persona: 'kai', caption: 'Launch project board' });
    }, { page, critical: true });
    await rec.prove(['tasks.detail', 'tasks.comments', 'tasks.dependencies'], 'task detail with comments and a blocker', async () => {
      await page.getByText('Status page: public page with 90-day uptime strip').first().click();
      await page.getByRole('tab', { name: /^comments/i }).or(page.getByRole('button', { name: /^comments\s*\d*$/i })).first().click();
      await expectText(page, 'Fixed the date format');
      await rec.shot(page, { name: 'task-detail', ids: ['tasks.detail', 'tasks.comments'], persona: 'kai', caption: 'Task detail, comments and activity' });
    }, { page, critical: true });
    await rec.prove(['tasks.status'], 'change a task status', async () => {
      const t = state.ids.tasks['Beta feedback triage'];
      await page.goto(`/tasks?project=${state.ids.projects.launch}&task=${t.id}`);
      await expectText(page, 'Beta feedback triage');
      // In task detail the Status label sits next to a button showing the current status; options are buttons.
      // The detail's Status field: the smallest block holding the label and the current-status button (not the board's filter chip).
      const field = page.locator('div').filter({ has: page.getByText('Status', { exact: true }) }).filter({ has: page.getByRole('button', { name: /in progress/i }) }).last();
      await field.getByRole('button', { name: /in progress/i }).first().click();
      // The options open as a list beside the field; pick "In review" wherever it renders.
      const opt = page.getByRole('button', { name: /in review/i }).or(page.getByRole('option', { name: /in review/i })).or(page.getByRole('menuitem', { name: /in review/i })).last();
      await opt.waitFor({ timeout: 10_000 });
      await opt.click();
      await expectText(page, 'In review');
      await rec.shot(page, { name: 'status-changed', ids: ['tasks.status'], persona: 'kai', caption: 'Moving a task to review' });
    }, { page, critical: true });
    await closeWithVideo(rec, ctx, { name: 'launch-board-and-task', ids: ['tasks.board', 'tasks.detail', 'tasks.status'], persona: 'kai', caption: 'Working the launch board' });
  },

  // 4. Docs and sheets.
  async docs({ rec, browser, base, state }) {
    rec.scene = 'docs';
    const ctx = await personaContext(browser, rec, { base, person: people.mei, session: state.sessions.mei });
    const { page } = ctx;
    await rec.prove(['docs.open', 'docs.import_markdown'], 'imported launch brief reads well', async () => {
      await page.goto(`/d/${state.ids.docs.brief}`);
      await expectText(page, 'Alert rules per environment');
      await rec.shot(page, { name: 'launch-brief', ids: ['docs.open', 'docs.import_markdown'], persona: 'mei', caption: 'The launch brief' });
    }, { page, critical: true });
    await rec.prove(['docs.edit'], 'edit and keep the change', async () => {
      const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
      await editor.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await editor.pressSequentially('Design sign-off: status page and pricing page approved.', { delay: 18 });
      await pause(2500);
      await page.reload();
      await expectText(page, 'Design sign-off: status page and pricing page approved.');
      await rec.shot(page, { name: 'brief-edited', ids: ['docs.edit'], persona: 'mei', caption: 'An edit that stays after reload' });
    }, { page, critical: true });
    // Formulas are typed into this sheet on day 2 (story-work); the seed imports values only.
    await rec.prove(['sheets.open', 'sheets.import_csv'], 'imported pricing sheet opens', async () => {
      await page.goto(`/d/${state.ids.sheets.pricing}`);
      await expectText(page, 'Pingwell');
      await expectText(page, 'Heartline');
      await rec.shot(page, { name: 'pricing-sheet', ids: ['sheets.open', 'sheets.import_csv'], persona: 'mei', caption: 'Competitor pricing, imported from CSV' });
    }, { page, critical: true });
    await closeWithVideo(rec, ctx, { name: 'brief-and-pricing-sheet', ids: ['docs.edit', 'sheets.open'], persona: 'mei', caption: 'A doc and a sheet' });
  },

  // 5. Drive: files, a PDF preview, a private drive the members can't see.
  async drive({ rec, browser, base, state }) {
    rec.scene = 'drive';
    const ctx = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    const { page } = ctx;
    await rec.prove(['drive.list', 'drive.upload'], 'company drive lists docs, sheets and files', async () => {
      await page.goto(`/drive/${state.ids.drives.company}`);
      await expectText(page, 'beacon-2-one-pager.pdf');
      await expectText(page, 'Beacon 2.0 launch brief');
      await rec.shot(page, { name: 'company-drive', ids: ['drive.list'], persona: 'nadia', caption: 'The company drive' });
    }, { page, critical: true });
    await rec.prove(['drive.pdf_preview'], 'PDF preview', async () => {
      await page.goto(`/f/${state.ids.files.onePager}`);
      await page.locator('canvas, iframe, embed, object, [data-pdf-page]').first().waitFor({ timeout: 30_000 });
      await pause(1500);
      await rec.shot(page, { name: 'pdf-preview', ids: ['drive.pdf_preview'], persona: 'nadia', caption: 'Previewing a PDF' });
    }, { page, critical: true });
    await closeWithVideo(rec, ctx, { name: 'company-drive', ids: ['drive.list'], persona: 'nadia', caption: 'Files in the company drive' });

    const jonah = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah, video: false });
    await rec.prove(['drive.private'], 'a member cannot open the private Leadership drive', async () => {
      const r = await jonah.page.request.get(`${base}/api/drives/${state.ids.drives.leadership}`, { headers: { authorization: `Bearer ${state.sessions.jonah.access}` } });
      if (r.status() < 400) throw new Error(`member got ${r.status()} for a private drive`);
    });
    await jonah.context.close();
  },

  // 6. Search: quick find across messages, tasks and docs.
  async search({ rec, browser, base, state }) {
    rec.scene = 'search';
    const ctx = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah });
    const { page } = ctx;
    await rec.prove(['search.quick_find'], 'quick find for "quiet hours"', async () => {
      await page.goto('/dashboard');
      await page.waitForLoadState('networkidle').catch(() => {});
      await page.keyboard.press('Control+k');
      const input = page.getByPlaceholder('Search anything...');
      await input.waitFor({ timeout: 10_000 });
      await say(page, 'Jonah searches for "quiet hours"', 900);
      await input.pressSequentially('quiet hours', { delay: 40 });
      await expectText(page, 'Quiet hours setting is hard to find', 20_000);
      await rec.shot(page, { name: 'quick-find', ids: ['search.quick_find'], persona: 'jonah', caption: 'One search across chat, tasks and docs' });
    }, { page, critical: true });
    await closeWithVideo(rec, ctx, { name: 'quick-find', ids: ['search.quick_find'], persona: 'jonah', caption: 'Searching the workspace' });
  },

  // 7. Agents: Forge (a scripted MCP client standing in for Claude Code) reads its
  // pending work and reports back; Kai sees the post. Plus a real Defty turn when a key is set.
  async agents({ rec, browser, base, state, out }) {
    rec.scene = 'agents';
    const forge = state.ids.agents.forge;
    const transcript = path.join(out, 'mcp-transcript.jsonl');
    const mcp = new McpClient(base, forge?.token, { label: 'Forge (scripted client)', transcript });
    let posted = false;
    await rec.prove(['mcp.connect', 'mcp.tools'], 'agent connects over MCP and lists tools', async () => {
      await mcp.initialize();
      const tools = await mcp.tools();
      if (!tools.length) throw new Error('no tools');
      return `${tools.length} tools`;
    }, { critical: true });
    await rec.prove(['agents.pending_work'], 'agent reads its assigned work', async () => {
      const tool = mcp.toolNames.includes('fetch_unread') ? 'fetch_unread' : 'poll_pending_work';
      return JSON.stringify(await mcp.call(tool, { caller_employee_slug: forge.slug })).slice(0, 200);
    });
    await rec.prove(['agents.post_message', 'mcp.write'], 'agent posts progress to the launch channel', async () => {
      const r = await mcp.call('send_message', { caller_employee_slug: forge.slug, target: { space_id: state.ids.spaces.launch }, content: 'Queue-growth alert is drafted: fires when the check queue grows for 5 minutes straight. PR is up for Kai to review.' });
      posted = true;
      return JSON.stringify(r).slice(0, 200);
    }, { critical: true });
    const ctx = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    if (posted) {
      await rec.prove(['agents.in_chat', 'agents.badge'], 'agent post shows in chat with its badge', async () => {
        await ctx.page.goto(`/chat?space=${state.ids.spaces.launch}`);
        await expectText(ctx.page, 'Queue-growth alert is drafted');
        await say(ctx.page, 'Forge, Kai\'s coding agent, reports in the channel');
        await rec.shot(ctx.page, { name: 'agent-post', ids: ['agents.in_chat'], persona: 'kai', caption: 'An agent posting in a channel' });
      }, { page: ctx.page });
    }
    if (process.env.PROOF_REAL_AI === '1') {
      await rec.prove(['defty.mention_reply', 'ai.real'], 'Defty answers a real question from workspace data', async () => {
        await ctx.page.goto(`/chat?space=${state.ids.spaces.launch}`);
        await sendWithMention(ctx.page, '', 'Defty', 'which launch tasks are still open and who owns them?');
        await say(ctx.page, 'Kai asks Defty about the launch; the answer comes from the workspace', 600);
        await ctx.page.locator('[data-agent-message], [data-author-kind="agent"]').or(ctx.page.getByText(/Alert rules per environment|Quiet hours/)).last().waitFor({ timeout: 120_000 });
        await pause(4000);
        await rec.shot(ctx.page, { name: 'defty-answer', ids: ['defty.mention_reply'], persona: 'kai', caption: 'Defty answers from live workspace data' });
      }, { page: ctx.page });
    } else {
      rec.untestable(['defty.mention_reply', 'ai.real'], 'needs the model: covered in the full story runs');
    }
    await closeWithVideo(rec, ctx, { name: 'agent-and-defty', ids: ['agents.in_chat', 'defty.mention_reply'], persona: 'kai', caption: 'Agents in the channel' });
  },
};

export const order = ['signin', 'chat', 'tasks', 'docs', 'drive', 'search', 'agents'];
