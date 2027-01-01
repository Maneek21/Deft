// Story part C, "AI": days 1, 3 and 6.
// Day 1: Defty turns the launch plan into tasks; an AI action in a task description.
// Day 3: Forge (a scripted MCP client standing in for Claude Code) picks up its task,
//        asks for approval, reports in a thread and suggests an edit to the plan;
//        Scout (standing in for a ChatGPT-based agent) reads the pricing sheet.
// Day 6: the guest copywriter: sees only what is shared, writes copy, asks for access.
// Real model turns run only when the run's options turn the model on; the MCP
// clients are scripted either way and are labelled so in the report.
import path from 'node:path';
import { personaContext, closeWithVideo, say, typeSlow, pause } from '../lib/record.mjs';
import { Session, sharedSession } from '../lib/api.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { people } from '../people.mjs';

const REAL_AI = process.env.PROOF_REAL_AI === '1';
const expectText = (page, text, timeout = 20_000) => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
const composer = (page) => page.locator('.deft-composer-editor').last();
const api = (state, base, key) => sharedSession(state, base, key, people[key]);
const has = (json, needle) => JSON.stringify(json ?? '').includes(needle);
const listOf = (j) => (Array.isArray(j) ? j : j?.messages ?? j?.data ?? j?.items ?? j?.tasks ?? []);

async function until(read, ok, { tries = 20, waitMs = 3000, what = 'condition' } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const last = await read().catch((e) => ({ error: e.message }));
    if (ok(last)) return last;
    await pause(waitMs);
  }
  throw new Error(`${what} not seen after ${Math.round((tries * waitMs) / 1000)} s`);
}

// Ask Defty in a channel with a real @-mention, then wait for Defty's finished reply (read back through the API).
// Defty may answer in the channel or in a thread on the question; when it is a thread, the thread is opened for the shot.
export const MENTION_NOTES = [];
export async function askDefty({ page, state, base, asker, spaceId, question }) {
  const t0 = Date.now();
  const box = composer(page);
  await box.click();
  await typeSlow(box, '@Defty');
  const option = page.getByRole('option', { name: /Defty/i }).first();
  if (await option.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
    await option.click();
  } else {
    // The list did not offer Defty. Record what the search answered, then send "@Defty" as typed text,
    // as a person would; the app also answers a typed "@Defty".
    const found = await api(state, base, asker).get('/api/native-mentions/search?q=Defty').catch((e) => ({ error: e.message }));
    const n = (found?.items ?? []).length;
    MENTION_NOTES.push(`${globalThis.PROOF_SCENE ?? '?'} (${asker}): typed @Defty fallback used; list offered no Defty; search answered ${n} item(s)${n ? ': ' + found.items.map((i) => i.label).join(', ') : ''}`);
    console.log(`note: ${MENTION_NOTES.at(-1)}`);
    await page.keyboard.press('Escape');
  }
  await box.pressSequentially(` ${question}`, { delay: 14 });
  await page.keyboard.press('Enter');
  const reader = api(state, base, asker);
  const me = state.sessions[asker]?.userId;
  const needle = question.slice(0, 30);
  const plain = (m) => (m?.content ?? '').replace(/<[^>]+>/g, '').trim();
  const asked = await until(() => reader.get(`/api/messages/${spaceId}?limit=20`), (j) => listOf(j).some((m) => m.user_id === me && plain(m).includes(needle)), { tries: 10, waitMs: 1500, what: 'the question in the channel' });
  const q = listOf(asked).filter((m) => m.user_id === me && plain(m).includes(needle)).pop();
  if (!/data-type="mention"|<@|data-id=/.test(q.content ?? '') && !(q.mentions ?? []).length) console.log('note: question stored without a mention marker');
  const done = (m) => m.user_id === state.ids.defty && Date.parse(m.created_at) >= t0 - 2000 && plain(m).length > 40 && !m.metadata?.streaming;
  let found = null;
  await until(async () => {
    const top = listOf(await reader.get(`/api/messages/${spaceId}?limit=20`)).find(done);
    if (top) { found = { reply: top, thread: false }; return true; }
    const th = await reader.get(`/api/messages/${q.id}/thread`).catch(() => null);
    const r = (th?.replies ?? []).find(done);
    if (r) { found = { reply: r, thread: true }; return true; }
    return false;
  }, (v) => v === true && found !== null, { tries: 60, waitMs: 4000, what: 'Defty reply' });
  if (found.thread) {
    await page.locator(`[data-message-id="${q.id}"]`).getByText(/thread repl/i).first().click().catch(() => {});
  }
  await pause(2500); // let the streamed text settle on screen
  // A refusal to answer in a shared conversation is a reply, not an answer: the check fails on it.
  if (/ask me in a direct message|send this request in a direct message/i.test(plain(found.reply))) {
    throw new Error(`Defty declined in the channel: "${plain(found.reply).slice(0, 160)}"`);
  }
  return found.reply;
}

// The id of the first paragraph or heading block in a document's content JSON.
function firstBlockId(json) {
  const stack = [json];
  while (stack.length) {
    const n = stack.shift();
    if (!n || typeof n !== 'object') continue;
    if ((n.type === 'paragraph' || n.type === 'heading') && typeof n.attrs?.id === 'string' && n.attrs.id) return n.attrs.id;
    for (const v of Array.isArray(n) ? n : Object.values(n)) if (v && typeof v === 'object') stack.push(v);
  }
  return null;
}

const mcpFor = (base, agent, label, out) => new McpClient(base, agent?.token, { label, transcript: path.join(out, 'mcp-transcript.jsonl') });

export const scenes = {
  // ---------------- Day 1 (AI) ----------------
  async ai1({ rec, browser, base, state }) {
    rec.scene = 'ai1';
    if (!REAL_AI) {
      rec.untestable(['defty.tasks_from_doc', 'ai.slash_expand'], 'needs the model: covered in the full story runs');
      return;
    }
    const { launch } = state.ids.spaces;
    const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
    const nadiaApi = api(state, base, 'nadia');
    const before = listOf(await nadiaApi.get(`/api/projects/${state.ids.projects.launch}/tasks`).catch(() => [])).length;
    await rec.prove(['defty.tasks_from_doc', 'ai.real'], 'Defty turns the launch plan into tasks', async () => {
      await nadia.page.goto(`/chat?space=${launch}`);
      await say(nadia.page, 'Nadia asks Defty to turn the plan into tasks');
      await askDefty({ page: nadia.page, state, base, asker: 'nadia', spaceId: launch,
        question: 'read the "Beacon 2.0 launch plan" doc and create one task per owner line in the Beacon 2.0 launch project, assigned to that owner, due Tuesday.' });
      // Defty may create the tasks or ask first (an approval card): either is the product working.
      const card = nadia.page.getByRole('button', { name: /^(Approve|Accept)/i }).last();
      if (await card.isVisible({ timeout: 5000 }).catch(() => false)) {
        await rec.shot(nadia.page, { name: 'defty-plan-card', ids: ['defty.tasks_from_doc', 'approvals.inline'], persona: 'nadia', caption: 'Defty asks before it acts' });
        await card.click();
      }
      await until(() => nadiaApi.get(`/api/projects/${state.ids.projects.launch}/tasks`), (j) => listOf(j).length > before, { tries: 30, waitMs: 4000, what: 'new tasks' });
      await pause(2000);
      await rec.shot(nadia.page, { name: 'defty-made-tasks', ids: ['defty.tasks_from_doc'], persona: 'nadia', caption: 'Defty turns a plan into tasks' });
    }, { page: nadia.page });
    await closeWithVideo(rec, nadia, { name: 'defty-plan-to-tasks', ids: ['defty.tasks_from_doc'], persona: 'nadia', caption: 'From a plan to tasks with Defty' });

    // An AI action from the slash menu in a task description.
    const kai = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    const task = state.ids.tasks['Alert on queue growth'];
    await rec.prove(['ai.slash_expand', 'ai.real'], 'an AI action from the slash menu', async () => {
      const page = kai.page;
      await page.goto(`/tasks?project=${state.ids.projects.rel}&task=${task.id}`);
      const desc = page.locator('.ProseMirror[contenteditable="true"]').first();
      await desc.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Alert when the queue grows 5 min straight; page on-call; add to runbook.', { delay: 12 });
      await page.keyboard.press('Enter');
      await page.keyboard.type('/Expand', { delay: 40 });
      await page.getByRole('option', { name: /Expand/ }).or(page.getByText('Expand', { exact: true })).first().click();
      const done = page.waitForResponse((r) => r.url().includes('/api/ai/transform'), { timeout: 90_000 }).catch(() => null);
      const res = await done;
      if (!res?.ok()) throw new Error(`transform answered ${res?.status() ?? 'nothing'}`);
      await pause(2500);
      await rec.shot(page, { name: 'slash-expand', ids: ['ai.slash_expand'], persona: 'kai', caption: 'Expanding a note with AI' });
    }, { page: kai.page });
    await closeWithVideo(rec, kai, { name: 'slash-expand', ids: ['ai.slash_expand'], persona: 'kai', caption: 'An AI action in a task' });
  },

  // ---------------- Day 3 ----------------
  async ai3({ rec, browser, base, state, out }) {
    rec.scene = 'ai3';
    const forge = state.ids.agents.forge;
    const scout = state.ids.agents.scout;
    const mcp = mcpFor(base, forge, 'Forge (scripted client)', out);
    const task = state.ids.tasks['Alert on queue growth'];
    await mcp.initialize();

    await rec.prove(['agents.pending_work', 'agents.task_assigned'], 'Forge finds the task assigned to it', async () => {
      const r = await mcp.call('fetch_unread', { caller_employee_slug: forge.slug });
      if (!has(r, 'queue growth') && !has(r, task?.id)) return `no assignment in the queue (${JSON.stringify(r).slice(0, 160)})`;
      return 'assignment found';
    });
    await rec.prove(['agents.task_update', 'mcp.write'], 'Forge moves its task along', async () => {
      const r = await mcp.call('task_update', { caller_employee_slug: forge.slug, task_id: task.id, patch: { status: 'in_progress', comment: 'Picked up. Branch alert-queue-growth is open; first cut by end of day.' } });
      return JSON.stringify(r).slice(0, 200);
    });

    // An approval request: Kai, Forge's owner, decides in the inbox.
    let approvalAsked = false;
    await rec.prove(['agents.request_approval', 'approvals.queue'], 'Forge asks a person before acting', async () => {
      const r = await mcp.call('request_human_approval', { caller_employee_slug: forge.slug, action: 'send_message',
        summary: 'Post the queue-growth alert rollout note in #beacon-2-launch',
        params: { target: { space_id: state.ids.spaces.launch }, content: 'Queue-growth alerting is live in staging. It pages on-call after 5 minutes of growth. Production on Wednesday with the launch.' } });
      approvalAsked = true;
      return JSON.stringify(r).slice(0, 200);
    });
    const kai = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    if (approvalAsked) {
      await rec.prove(['approvals.inbox', 'approvals.approve'], 'the owner approves it from the inbox', async () => {
        const page = kai.page;
        await page.goto('/inbox?tab=approvals');
        await expectText(page, 'queue-growth alert rollout note', 30_000);
        await say(page, 'Day 3. Forge asks Kai before it posts');
        await rec.shot(page, { name: 'approval-card', ids: ['approvals.inbox'], persona: 'kai', caption: 'An agent asks before it acts' });
        await page.getByRole('button', { name: /^(Approve|Accept)/i }).first().click();
        await until(() => api(state, base, 'kai').get(`/api/messages/${state.ids.spaces.launch}?limit=20`), (j) => has(j, 'Queue-growth alerting is live in staging'), { what: 'the approved post' });
        await page.goto(`/chat?space=${state.ids.spaces.launch}`);
        await expectText(page, 'Queue-growth alerting is live in staging');
        await rec.shot(page, { name: 'approved-post', ids: ['approvals.approve'], persona: 'kai', caption: 'Approved, and posted' });
      }, { page: kai.page });
    }

    // A thread reply under the launch kickoff, and a suggested edit to the plan.
    const root = state.ids.messages.find((m) => m.spaceId === state.ids.spaces.launch && m.author === 'kai');
    await rec.prove(['agents.thread_reply'], 'Forge reports progress in a thread', async () => {
      if (!root) throw new Error('no launch message from the seed to reply under');
      await mcp.call('send_message', { caller_employee_slug: forge.slug, target: { thread_id: root.id }, content: 'Progress: queue-growth alert done and tested against last week\'s data, 0 false pages. Ready for review.' });
    });
    const plan = state.ids.docs.plan ?? state.ids.docs.brief;
    const nadiaApi = api(state, base, 'nadia');
    let suggested = false;
    // Agents see a document only when it is shared with them (open drives are for people). Nadia shares the plan,
    // then asks Forge in the channel; Forge edits only against that ask (its pending mention is the work item).
    await rec.prove(['docs.share_agent', 'agents.doc_access'], 'the plan shared with an agent', async () => {
      await nadiaApi.post(`/api/documents/${plan}/shares`, { principal_type: 'user', principal_id: forge.userId, role: 'edit' });
      await nadiaApi.post(`/api/documents/${state.ids.sheets.pricing}/shares`, { principal_type: 'user', principal_id: scout.userId, role: 'comment' });
    });
    await rec.prove(['agents.doc_suggestion', 'docs.suggestions'], 'asked in chat, Forge suggests an edit to the plan', async () => {
      await nadiaApi.post(`/api/messages/${state.ids.spaces.launch}`, { content: `<p><@${forge.userId}|Forge> please add a line for queue-growth alerting to the Owners list in the Beacon 2.0 launch plan, as a suggestion I can review.</p>` });
      const item = await until(async () => {
        const r = await mcp.call('fetch_unread', { caller_employee_slug: forge.slug });
        const j = typeof r === 'string' ? JSON.parse(r) : r;
        return (j?.pending_actions ?? []).find((a) => a.action === 'chat_mention' && JSON.stringify(a).includes('queue-growth alerting')) ?? null;
      }, (a) => Boolean(a?.id), { tries: 15, waitMs: 3000, what: 'the mention as a work item' });
      const r = await mcp.call('document_edit', { caller_employee_slug: forge.slug, document_id: plan, mode: 'suggest', work_item_id: item.id, summary: 'Add the alerting line to Owners',
        ops: [{ op: 'append', markdown: 'Queue-growth alerting: Forge (agent), reviewed by Kai' }] });
      suggested = true;
      return JSON.stringify(r).slice(0, 200);
    });
    await closeWithVideo(rec, kai, { name: 'agent-approval', ids: ['approvals.inbox', 'approvals.approve'], persona: 'kai', caption: 'Approving an agent\'s request' });

    if (suggested) {
      const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
      await rec.prove(['docs.suggestions', 'docs.suggestion_accept'], 'the agent\'s suggestion reviewed and accepted', async () => {
        const page = nadia.page;
        await page.goto(`/d/${plan}`);
        await page.getByRole('button', { name: /Review changes/i }).first().click({ timeout: 20_000 });
        await say(page, 'Forge\'s edit waits as a suggestion');
        await rec.shot(page, { name: 'agent-suggestion', ids: ['docs.suggestions'], persona: 'nadia', caption: 'An agent\'s edit, shown as a suggestion' });
        await page.getByRole('button', { name: /^Accept/ }).first().click();
        await expectText(page, 'Queue-growth alerting: Forge');
        await rec.shot(page, { name: 'suggestion-accepted', ids: ['docs.suggestion_accept'], persona: 'nadia', caption: 'Suggestion accepted' });
      }, { page: nadia.page });
      await closeWithVideo(rec, nadia, { name: 'agent-suggestion', ids: ['docs.suggestions'], persona: 'nadia', caption: 'Reviewing an agent\'s suggestion' });
    }

    // Scout reads the pricing sheet and leaves a comment on it.
    const s = mcpFor(base, scout, 'Scout (scripted client)', out);
    await rec.prove(['agents.sheet_read', 'agents.doc_comment'], 'Scout reads a sheet and comments on a cell', async () => {
      await s.initialize();
      const read = await s.call('sheet_read_range', { caller_employee_slug: scout.slug, document_id: state.ids.sheets.pricing, range: 'A1:F7' });
      if (!has(read, 'Pingwell')) throw new Error('sheet text not returned');
      await s.call('document_comment', { caller_employee_slug: scout.slug, document_id: state.ids.sheets.pricing, cell_ref: 'C3',
        body_markdown: 'Pingwell raised Team from USD 35 to 39 last month (their changelog, 2 Dec).', idempotency_key: 'scout-pingwell-c3' });
    });

    if (REAL_AI) {
      const nadia = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
      await rec.prove(['defty.blockers', 'ai.real'], 'Defty explains what is blocking the status page', async () => {
        await nadia.page.goto(`/chat?space=${state.ids.spaces.launch}`);
        await askDefty({ page: nadia.page, state, base, asker: 'nadia', spaceId: state.ids.spaces.launch, question: 'what is blocking the status page work, and who can unblock it?' });
        await rec.shot(nadia.page, { name: 'defty-blockers', ids: ['defty.blockers'], persona: 'nadia', caption: 'Defty finds what is blocked' });
      }, { page: nadia.page });
      await closeWithVideo(rec, nadia, { name: 'defty-blockers', ids: ['defty.blockers'], persona: 'nadia', caption: 'Asking Defty what is blocked' });
    } else {
      rec.untestable(['defty.blockers'], 'needs the model: covered in the full story runs');
    }
  },

  // ---------------- Day 6 ----------------
  async ai6({ rec, browser, base, state }) {
    rec.scene = 'ai6';
    const ariaApi = api(state, base, 'aria');
    const aria = await personaContext(browser, rec, { base, person: people.aria, session: state.sessions.aria });
    const { page } = aria;
    await rec.prove(['guests.limited_view', 'access.guest'], 'the guest sees only what is shared', async () => {
      await page.goto(`/chat?space=${state.ids.spaces.copy}`);
      await say(page, 'Day 6. Aria, a contract copywriter, works as a guest');
      await page.locator('.deft-composer-editor').last().waitFor();
      await rec.shot(page, { name: 'guest-view', ids: ['guests.limited_view'], persona: 'aria', caption: 'A guest sees only what is shared' });
      const r = await ariaApi.raw('GET', `/api/messages/${state.ids.spaces.leadership}?limit=5`);
      if (r.ok) throw new Error(`guest read a private channel (${r.status})`);
      const d = await ariaApi.raw('GET', `/api/documents/${state.ids.docs.brief}`);
      if (d.ok) throw new Error('guest opened a doc nobody shared with them');
    }, { page });
    await rec.prove(['guests.doc_comment', 'docs.comments'], 'the guest comments on the shared brand voice doc', async () => {
      await page.goto(`/d/${state.ids.docs.voice}`);
      await page.locator('.ProseMirror').first().waitFor();
      await page.getByRole('button', { name: 'Comments' }).click().catch(() => {});
      // A comment thread on the doc's first paragraph (the API takes the block id and the body as a small doc).
      const doc = await ariaApi.get(`/api/documents/${state.ids.docs.voice}?content=1`);
      const blockId = firstBlockId(doc);
      if (!blockId) throw new Error('no block id in the shared doc');
      const text = 'Draft tagline for the launch post: "Know before your customers do." Shorter than the current one, and it keeps the calm voice.';
      await ariaApi.post(`/api/documents/${state.ids.docs.voice}/comments`, { block_id: blockId, body_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } });
      await page.reload();
      await page.getByRole('button', { name: 'Comments' }).click().catch(() => {});
      await expectText(page, 'Know before your customers do');
      await rec.shot(page, { name: 'guest-comment', ids: ['guests.doc_comment'], persona: 'aria', caption: 'A guest comments on a shared doc' });
    }, { page });
    await rec.prove(['access.request'], 'the guest asks for access to a doc not shared with them', async () => {
      await page.goto(`/d/${state.ids.docs.brief}`);
      const ask = page.getByRole('button', { name: /request access|ask for access/i }).first();
      await ask.waitFor({ timeout: 15_000 });
      await rec.shot(page, { name: 'request-access', ids: ['access.request'], persona: 'aria', caption: 'Asking for access' });
      await ask.click();
      await page.getByRole('button', { name: /send|request/i }).last().click().catch(() => {});
      await expectText(page, 'request', 10_000);
    }, { page });
    await closeWithVideo(rec, aria, { name: 'guest-copywriter', ids: ['guests.limited_view', 'guests.doc_comment', 'access.request'], persona: 'aria', caption: 'Working as a guest' });
  },
};
