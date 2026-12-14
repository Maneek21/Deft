// What the document pictures need: a document with comments, two kept versions, a live task list and an agent's
// suggestion that waits for Nadia, and one with a three-line title. They are in Nadia's private drive with the long
// name, so the ordinary Drive pictures stay as they are. Also one receipt that was changed after it was signed, and an
// outside app that asks for access.
import { chromium } from 'playwright';
import { createHash, randomBytes } from 'node:crypto';
import { eventually } from '../lib/api.mjs';

const TITLE = 'Beacon 2.0 launch day: who does what, hour by hour, and whom to call when a check turns amber';
const PAPER = `# Launch day runbook

Wednesday, 15:00 UTC. Everyone listed here is online from 14:00 until the first hour is over.

## Before 15:00

- Kai checks all three regions and posts the result in the launch channel.
- Mei opens the public status page on a phone and on a laptop.
- Jonah has the blog post ready, with the final prices.

## At 15:00

Nadia turns the plan switch on, waits for the first new team, and then publishes the post. If a region is amber we wait ten minutes before we decide.

## The first hour

| Time | Who | What |
|---|---|---|
| 15:05 | Kai | Queue length in all regions |
| 15:20 | Mei | First five status pages |
| 15:45 | Jonah | Answers to the first questions |

## If something goes wrong

We switch the plan page back, say so on the status page, and write down what we saw.
`;
const text = (t) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
const words = (n) => (typeof n?.text === 'string' ? n.text : (n?.content ?? []).map(words).join(''));
function blocks(json, out = []) {
  if (Array.isArray(json)) { for (const n of json) blocks(n, out); return out; }
  if (!json || typeof json !== 'object') return out;
  const id = json.attrs?.blockId ?? json.attrs?.block_id ?? json.attrs?.id;
  if (typeof id === 'string' && typeof json.type === 'string') out.push({ id, type: json.type, text: words(json) });
  for (const v of Object.values(json)) if (v && typeof v === 'object') blocks(v, out);
  return out;
}

export async function papers({ base, nadia, as, state, scout, tool, sql, lit, step, drive }) {
  const vars = {};
  const make = async (name, md) => {
    const body = Buffer.from(md, 'utf8');
    const r = await nadia.req('POST', `/api/documents/import?${new URLSearchParams({ drive_id: drive, filename: `${name}.md`, format: 'markdown' })}`, undefined, { form: body, headers: { 'content-type': 'text/markdown', 'content-length': String(body.length) } });
    return r.import.documents[0].id;
  };
  const block = async (id, starts) => {
    const all = blocks(await nadia.get(`/api/documents/${id}?content=1`));
    const found = all.find((b) => b.text.startsWith(starts));
    if (!found) throw new Error(`no block starts with "${starts}" (${all.length} blocks)`);
    return found.id;
  };

  await step('papers: a runbook and a long title', async () => {
    vars.paper = await make('Launch day runbook', PAPER);
    vars.longTitle = await make(TITLE, `# ${TITLE}\n\n${PAPER.split('\n').slice(2).join('\n')}`);
    await nadia.patch(`/api/documents/${vars.longTitle}`, { title: TITLE });
    await nadia.post(`/api/documents/${vars.paper}/versions`, { name: 'First draft' });
  });

  await step('papers: a line and a live task list, typed by Nadia', async () => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: base, ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 }, locale: 'en-GB' });
      await nadia.refreshSession(); // a fresh token, so the page never renews the one this script uses
      const s = nadia.toJSON();
      await context.addInitScript((t) => { localStorage.setItem('deft-access-token', t.access); localStorage.setItem('deft-refresh-token', t.refresh); }, s);
      const page = await context.newPage();
      await page.goto(`/d/${vars.paper}`);
      const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
      await editor.getByText('We switch the plan page back').click({ timeout: 45_000 });
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Still open before launch day:', { delay: 15 });
      await page.keyboard.press('Enter');
      await page.keyboard.type('/tasks', { delay: 60 });
      await page.getByText('A live list of tasks').first().click({ timeout: 15_000 });
      await page.locator('.ProseMirror [data-node-view-wrapper]').first().waitFor({ timeout: 15_000 });
      await eventually(async () => JSON.stringify(await nadia.get(`/api/documents/${vars.paper}?content=1`)).includes('taskView'), { tries: 20 });
    } finally { await browser.close(); }
    await nadia.post(`/api/documents/${vars.paper}/versions`, { name: 'After the call with Kai' });
  });

  await step('papers: comments, an answer and a closed one', async () => {
    const on = async (who, starts, t) => { const r = await who.post(`/api/documents/${vars.paper}/comments`, { block_id: await block(vars.paper, starts), body_json: text(t) }); return (r.comment ?? r.thread ?? r).id; };
    const first = await on(as('kai'), 'Nadia turns the plan switch on', 'Ten minutes is short for ap-southeast. Could we say fifteen?');
    await nadia.post(`/api/documents/${vars.paper}/comments/${first}/replies`, { body_json: text('Fine with me. I will ask Scout to change it and look at it before it goes in.') });
    await on(as('mei'), 'Wednesday, 15:00 UTC', 'I am on a train until 14:20. Jonah covers the phone check until then.');
    const closed = await on(as('kai'), 'We switch the plan page back', 'Who may do this on my day off?');
    await nadia.patch(`/api/documents/${vars.paper}/comments/${closed}`, { resolved: true });
  });

  await step('papers: an agent suggests a change', async () => {
    await nadia.post(`/api/messages/${state.ids.spaces.eng}`, { content: `<p><@${scout.userId}|Scout> in the launch day runbook, please make the wait fifteen minutes and add who answers the phone. As a suggestion, so I can look first.</p>` });
    let item;
    await eventually(async () => {
      const r = await tool('fetch_unread', {});
      item = ((typeof r === 'string' ? JSON.parse(r) : r)?.pending_actions ?? []).find((a) => a.action === 'chat_mention' && JSON.stringify(a).includes('launch day runbook'));
      return Boolean(item);
    }, { tries: 20 });
    await tool('document_edit', { document_id: vars.paper, mode: 'suggest', work_item_id: item.id, summary: 'Wait fifteen minutes, and name who answers the phone', ops: [
      { op: 'replace', block_id: await block(vars.paper, 'Nadia turns the plan switch on'), markdown: 'Nadia turns the plan switch on, waits for the first new team, and then publishes the post. If a region is amber we wait fifteen minutes before we decide.' },
      { op: 'replace', block_id: await block(vars.paper, 'Wednesday, 15:00 UTC'), markdown: 'Wednesday, 15:00 UTC. Everyone listed here is online from 14:00 until the first hour is over. Jonah answers the phone.' },
      { op: 'insert_after', block_id: await block(vars.paper, 'We switch the plan page back'), markdown: 'Nadia writes to the beta teams herself, within the hour.' },
    ] });
    vars.suggestion = sql(`SELECT id FROM document_suggestions WHERE document_id = ${lit(vars.paper)} AND status = 'pending' ORDER BY created_at DESC LIMIT 1;`);
    if (!vars.suggestion) throw new Error('the edit did not wait as a suggestion');
    await nadia.post(`/api/spaces/${state.ids.spaces.eng}/read`);
  });

  await step('papers: a receipt changed after it was signed', async () => {
    const [good, bad] = sql("SELECT r.action_id FROM action_receipts r JOIN agent_actions a ON a.id = r.action_id ORDER BY (r.decision = 'approved') DESC, r.created_at DESC LIMIT 2;").split('\n').filter(Boolean);
    if (!good || !bad) throw new Error('fewer than two receipts');
    vars.receipt = good; vars.receiptChanged = bad;
    sql(`UPDATE action_receipts SET action_params_json = action_params_json || '{"changed_later":true}'::jsonb WHERE action_id = ${lit(bad)};`);
  });

  await step('papers: an outside app that asks for access', async () => {
    const back = 'http://127.0.0.1:8976/done';
    const made = await nadia.post('/oauth/register', { client_name: 'Reading Desk', redirect_uris: [back] });
    const challenge = createHash('sha256').update(randomBytes(32)).digest('base64url');
    const ask = (scope) => `?${new URLSearchParams({ response_type: 'code', client_id: made.client_id, redirect_uri: back, scope, state: 'look', code_challenge: challenge, code_challenge_method: 'S256' })}`;
    const read = 'read:workspace read:wiki read:tasks read:messages read:calendar read:modules';
    vars.askRead = ask(`${read} offline_access`);
    vars.askFull = ask(`${read} read:apps invoke:apps read:app-runs write:tasks write:messages write:wiki write:calendar write:modules write:workspace offline_access`);
    vars.askMix = ask('read:workspace read:tasks read:messages read:apps invoke:apps write:tasks offline_access');
    await nadia.get(`/api/oauth/authorize/preview${vars.askMix}`);
  });
  return vars;
}
