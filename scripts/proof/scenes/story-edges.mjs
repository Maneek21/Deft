// Edge cases (L3): one scene per group, run on the runner's own stack after a normal seed.
// Each check states what a person should see; where the 168 build cannot be driven to a case from
// outside (a server setting fixed for the run, or a state that needs days of load), it is marked
// untestable with the reason. Made-up people and data only.
import fs from 'node:fs';
import path from 'node:path';
import { personaContext, closeWithVideo, say, typeSlow, pause } from '../lib/record.mjs';
import { Session, sharedSession } from '../lib/api.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { people } from '../people.mjs';
import * as C from '../content.mjs';

const api = (state, base, key) => sharedSession(state, base, key, people[key]);
const has = (json, needle) => JSON.stringify(json ?? '').includes(needle);
const listOf = (j) => (Array.isArray(j) ? j : j?.messages ?? j?.data ?? j?.items ?? j?.versions ?? j?.notifications ?? []);
const html = (t) => `<p>${t}</p>`;
const mcpFor = (base, agent, label, out) => new McpClient(base, agent?.token, { label, transcript: path.join(out, 'mcp-transcript.jsonl') });
const expectText = (page, text, timeout = 20_000) => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
const docJson = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function until(read, ok, { tries = 20, waitMs = 3000, what = 'condition' } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const last = await read().catch((e) => ({ error: e.message }));
    if (ok(last)) return last;
    await pause(waitMs);
  }
  throw new Error(`${what} not seen after ${Math.round((tries * waitMs) / 1000)} s`);
}

// Status of a call that may be refused, without throwing. An expired sign-in is renewed once, so a
// refusal is always the app's answer to the call, never a stale token.
async function statusOf(session, method, p, body, opts = {}) {
  let r = await session.raw(method, p, { body, ...opts });
  if (r.status === 401 && opts.token === undefined && session.refresh) {
    await session.refreshSession();
    r = await session.raw(method, p, { body, ...opts });
  }
  return { status: r.status, json: r.json };
}

// The first top-level block id of a document (comments anchor to one).
function firstBlockId(doc) {
  const top = doc?.content_json?.content ?? doc?.document?.content_json?.content ?? [];
  for (const n of top) { const id = n?.attrs?.id ?? n?.attrs?.blockId ?? n?.attrs?.block_id; if (id) return id; }
  return null;
}
const stateDir = () => { const i = process.argv.indexOf('--state'); return i > -1 ? path.dirname(path.resolve(process.argv[i + 1])) : null; };

// A .docx built by hand (stored zip): a normal paragraph, a normal link, and a link whose target is script.
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n += 1) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(files) {
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text, 'utf8'); const nameBuf = Buffer.from(name, 'utf8'); const crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
function partnerBriefDocx() {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId8" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://quillmoss.example/partners" TargetMode="External"/><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(document.domain)" TargetMode="External"/></Relationships>'],
    ['word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>`
      + '<w:p><w:r><w:t>Partner brief: Beacon 2.0 for agencies</w:t></w:r></w:p>'
      + '<w:p><w:r><w:t>Agencies resell Beacon to their clients with their own status page domain.</w:t></w:r></w:p>'
      + '<w:p><w:hyperlink r:id="rId8"><w:r><w:t>Partner programme</w:t></w:r></w:hyperlink></w:p>'
      + '<w:p><w:hyperlink r:id="rId9"><w:r><w:t>Open the partner calculator</w:t></w:r></w:hyperlink></w:p>'
      + '</w:body></w:document>'],
  ]);
}

export const scenes = {
  // ---------------- Access ----------------
  async edge_access({ rec, browser, base, state }) {
    rec.scene = 'edge-access';
    const aria = api(state, base, 'aria');
    const voice = state.ids.docs.voice;
    await rec.prove(['access.guest_versions'], 'a guest cannot open old versions of a shared doc', async () => {
      await api(state, base, 'jonah').post(`/api/documents/${voice}/versions`, { name: 'Before the copy pass' }).catch(() => {});
      const r = await statusOf(aria, 'GET', `/api/documents/${voice}/versions`);
      const n = listOf(r.json).length;
      if (r.status < 400 && n > 0) throw new Error(`guest got ${n} old versions (status ${r.status})`);
      return `status ${r.status}, versions shown ${n}`;
    });
    await rec.prove(['access.guest_mentions'], 'a guest\'s doc mention tells only people the guest can see', async () => {
      // Jonah shares a channel with the guest; Mei does not, so the guest cannot see Mei.
      // Make sure the guest cannot see Mei: new members (guests too) may be added to #general, which Mei is in.
      const nadia = api(state, base, 'nadia');
      const meiId = state.sessions.mei.userId;
      const sees = async () => has(await aria.get('/api/members').catch(() => []), meiId);
      let setup = 'guest could not see Mei';
      if (await sees()) {
        await nadia.del(`/api/spaces/${state.ids.spaces.general}/members/${state.sessions.aria.userId}`).catch((e) => console.log(`remove guest from #general: ${e.message}`));
        await pause(1500);
        if (await sees()) throw new Error('setup: the guest still sees Mei after leaving #general, so this case cannot be set up');
        setup = 'guest removed from #general so she cannot see Mei';
      }
      const phrase = 'Tone check on the pricing paragraph';
      const blockId = firstBlockId(await aria.get(`/api/documents/${voice}?content=1`));
      if (!blockId) throw new Error('no block to anchor the comment to');
      await aria.post(`/api/documents/${voice}/comments`, { block_id: blockId, body_json: docJson(`${phrase} [[deft:person:${state.sessions.jonah.userId}]] [[deft:person:${state.sessions.mei.userId}]]`) });
      const title = C.docs.voice.title;
      await until(() => api(state, base, 'jonah').get('/api/inbox?limit=100'), (j) => has(j, title) || has(j, voice), { tries: 15, waitMs: 3000, what: 'the comment in Jonah\'s inbox' });
      await pause(6000);
      const mei = await api(state, base, 'mei').get('/api/inbox?limit=100');
      if (has(mei, voice) || has(mei, title)) throw new Error('Mei, whom the guest cannot see, was told about the guest\'s comment');
      return `${setup}; Jonah told; Mei not told`;
    });
  },

  // ---------------- Concurrency ----------------
  async edge_concurrency({ rec, browser, base, state }) {
    rec.scene = 'edge-concurrency';
    const doc = state.ids.docs.brief;
    const mei = await personaContext(browser, rec, { base, person: people.mei, session: state.sessions.mei });
    const jonah = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah });
    const editor = (p) => p.locator('.ProseMirror[contenteditable="true"]').first();
    await rec.prove(['docs.coedit'], 'two people type in one doc at the same time', async () => {
      await Promise.all([mei.page.goto(`/d/${doc}`), jonah.page.goto(`/d/${doc}`)]);
      await Promise.all([editor(mei.page).waitFor(), editor(jonah.page).waitFor()]);
      await editor(mei.page).click(); await mei.page.keyboard.press('Control+End');
      await editor(jonah.page).click(); await jonah.page.keyboard.press('Control+End');
      await Promise.all([
        (async () => { await mei.page.keyboard.press('Enter'); await mei.page.keyboard.type('Mei: hero image swapped for the status page shot.', { delay: 25 }); })(),
        (async () => { await jonah.page.keyboard.press('Enter'); await jonah.page.keyboard.type('Jonah: press list confirmed for Tuesday.', { delay: 25 }); })(),
      ]);
      await pause(4000);
      await Promise.all([expectText(mei.page, 'press list confirmed'), expectText(jonah.page, 'hero image swapped')]);
      await rec.shot(mei.page, { name: 'coedit-doc', ids: ['docs.coedit'], persona: 'mei', caption: 'Two people writing in one doc', hero: true });
      await mei.page.reload(); await expectText(mei.page, 'press list confirmed'); await expectText(mei.page, 'hero image swapped');
    }, { page: mei.page });
    await rec.prove(['docs.autosave_mention'], 'a mention typed while the doc is still saving is kept and heard', async () => {
      await editor(mei.page).click(); await mei.page.keyboard.press('Control+End'); await mei.page.keyboard.press('Enter');
      await mei.page.keyboard.type('Owner for the press list: @Kai', { delay: 20 });
      const opt = mei.page.getByRole('option', { name: /Kai Moreno/ }).first();
      if (await opt.isVisible({ timeout: 4000 }).catch(() => false)) await opt.click(); else await mei.page.keyboard.press('Enter');
      await mei.page.reload();
      await expectText(mei.page, 'Owner for the press list');
      // A doc mention is told after the editor's changes are stored and the publish job runs: allow two minutes.
      const t0 = Date.now();
      await until(() => api(state, base, 'kai').get('/api/inbox?limit=100'), (j) => has(j, 'document_mention') || has(j, doc), { tries: 24, waitMs: 5000, what: 'the doc mention in Kai\'s inbox' });
      return `told after ${Math.round((Date.now() - t0) / 1000)} s`;
    }, { page: mei.page });
    await rec.prove(['docs.offline'], 'edits made offline are saved after reconnecting', async () => {
      await mei.context.setOffline(true);
      await editor(mei.page).click(); await mei.page.keyboard.press('Control+End'); await mei.page.keyboard.press('Enter');
      await mei.page.keyboard.type('Written on the train: add the uptime strip to the hero.', { delay: 20 });
      await pause(2500);
      await rec.shot(mei.page, { name: 'offline-editing', ids: ['docs.offline'], persona: 'mei', caption: 'Writing offline' });
      await mei.context.setOffline(false);
      await pause(8000);
      await jonah.page.reload();
      await expectText(jonah.page, 'Written on the train', 30_000);
    }, { page: jonah.page });
    // Two people edit different cells of one sheet at the same time.
    const sheet = state.ids.sheets.pricing;
    await rec.prove(['sheets.coedit'], 'two people edit one sheet at the same time', async () => {
      await Promise.all([mei.page.goto(`/d/${sheet}`), jonah.page.goto(`/d/${sheet}`)]);
      await Promise.all([expectText(mei.page, 'Heartline'), expectText(jonah.page, 'Heartline')]);
      const typeIn = async (p, rowName, value) => {
        await p.getByRole('gridcell', { name: new RegExp(rowName) }).first().click();
        for (let i = 0; i < 5; i += 1) await p.keyboard.press('ArrowRight');
        await p.keyboard.type(value); await p.keyboard.press('Enter');
      };
      await Promise.all([typeIn(mei.page, 'Pingwell', 'watch'), typeIn(jonah.page, 'StatusOwl', 'cheapest')]);
      await pause(5000);
      await mei.page.reload(); await jonah.page.reload();
      await Promise.all([expectText(mei.page, 'cheapest'), expectText(jonah.page, 'watch')]);
      await rec.shot(jonah.page, { name: 'coedit-sheet', ids: ['sheets.coedit'], persona: 'jonah', caption: 'Two people in one sheet' });
    }, { page: jonah.page });
    await closeWithVideo(rec, mei, { name: 'coedit-mei', ids: ['docs.coedit', 'docs.offline'], persona: 'mei', caption: 'Writing together, and offline' });
    await closeWithVideo(rec, jonah, { name: 'coedit-jonah', ids: ['docs.coedit', 'sheets.coedit'], persona: 'jonah', caption: 'Writing together' });
  },

  // ---------------- Limits ----------------
  async edge_limits({ rec, browser, base, state }) {
    rec.scene = 'edge-limits';
    const kai = api(state, base, 'kai');
    const eng = state.ids.spaces.eng;
    await rec.prove(['chat.length_limit'], 'a message over the length limit is refused with a clear reason', async () => {
      const r = await statusOf(kai, 'POST', `/api/messages/${eng}`, { content: html('x'.repeat(10_050)) });
      if (r.status < 400) throw new Error(`accepted (${r.status})`);
      return `status ${r.status}: ${String(r.json?.error ?? '').slice(0, 120)}`;
    });
    const ctx = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
    await rec.prove(['chat.length_limit'], 'the composer explains the length limit', async () => {
      await ctx.page.goto(`/chat?space=${eng}`);
      const box = ctx.page.locator('.deft-composer-editor').last();
      await box.click();
      await ctx.page.evaluate((n) => navigator.clipboard?.writeText?.('a'.repeat(n)).catch(() => {}), 10_100).catch(() => {});
      await box.evaluate((el, n) => { el.focus(); document.execCommand('insertText', false, 'Log excerpt: ' + 'a'.repeat(n)); }, 10_100);
      await ctx.page.keyboard.press('Enter');
      await pause(2500);
      await rec.shot(ctx.page, { name: 'length-limit', ids: ['chat.length_limit'], persona: 'kai', caption: 'A message that is too long' });
    }, { page: ctx.page });
    await closeWithVideo(rec, ctx, { name: 'length-limit', ids: ['chat.length_limit'], persona: 'kai', caption: 'The length limit' });
    await rec.prove(['files.size_limit'], 'an upload over 50 MB is refused', async () => {
      const big = Buffer.alloc(51 * 1024 * 1024, 7);
      const form = new FormData();
      form.append('file', new Blob([big], { type: 'application/octet-stream' }), 'probe-timings-full.bin');
      const res = await fetch(`${base}/api/upload`, { method: 'POST', headers: { authorization: `Bearer ${kai.access}` }, body: form }).catch((e) => ({ status: 0, text: async () => e.message }));
      const text = await res.text();
      if (res.status > 0 && res.status < 400) throw new Error(`accepted (${res.status})`);
      return `status ${res.status}: ${text.slice(0, 120)}`;
    });
    // Hosted caps, on the runner's own stack only: fill the workspace to the cap, then one more is refused.
    const crowd = ['nadia', 'kai', 'mei', 'jonah'].map((k) => api(state, base, k));
    const later = (d) => new Date(Date.now() + d * 86_400_000).toISOString();
    async function fill(kind, cap, make) {
      let made = 0; let refused = null;
      const per = Math.ceil(cap / crowd.length);
      await Promise.all(crowd.map(async (s, w) => {
        for (let i = 0; i < per && !refused; i += 1) {
          const r = await make(s, w * per + i);
          if (r.status === 429) { await pause(3000); i -= 1; continue; }
          if (r.status >= 400) { refused = r; break; }
          made += 1;
        }
      }));
      if (!refused) { const r = await make(crowd[0], cap + 1); if (r.status >= 400) refused = r; else made += 1; }
      if (!refused) throw new Error(`${made} ${kind} made, none refused`);
      const why = String(refused.json?.error ?? '');
      if (made < cap - crowd.length || !/limit/i.test(why)) throw new Error(`refused after ${made} of ${cap} (${refused.status}): ${why.slice(0, 160)}`);
      return `${made} made, then refused (${refused.status}): ${String(refused.json?.error ?? '').slice(0, 160)}`;
    }
    await rec.prove(['limits.scheduled_messages'], 'the 500 scheduled-message cap holds and says why', async () => fill('scheduled messages', 500,
      (s, i) => statusOf(s, 'POST', '/api/scheduled-messages', { space_id: state.ids.spaces.random, content: html(`Weekly link roundup #${i + 1}`), scheduled_for: later(10 + (i % 20)) })));
    await rec.prove(['limits.reminders'], 'the 2,000 reminder cap holds and says why', async () => fill('reminders', 2000,
      (s, i) => statusOf(s, 'POST', '/api/reminders', { content: `Check probe region ${1 + (i % 9)} timings`, remind_at: later(12 + (i % 30)) })));
    rec.untestable(['limits.storage'], 'storage near full needs the volume close to its cap; the runner\'s disk is far from it, and the cap is a server setting fixed for the run');
  },

  // ---------------- Alerts ----------------
  async edge_alerts({ rec, browser, base, state }) {
    rec.scene = 'edge-alerts';
    const nadia = api(state, base, 'nadia');
    const jonah = api(state, base, 'jonah');
    const mei = api(state, base, 'mei');
    const general = state.ids.spaces.general;
    // Jonah is online (a browser open) and has #general on "Mentions only".
    const jctx = await personaContext(browser, rec, { base, person: people.jonah, session: state.sessions.jonah });
    await jctx.page.goto('/tasks');
    await rec.prove(['alerts.here_mentions_only'], '@here reaches someone online with the channel on "Mentions only"', async () => {
      await jonah.patch(`/api/spaces/${general}/notification-level`, { level: 'mentions' });
      await pause(1500);
      await nadia.post(`/api/messages/${general}`, { content: html('@here all-hands moves to 16:30 today, same room.') });
      await until(() => jonah.get('/api/inbox'), (j) => has(j, 'all-hands moves to 16:30'), { tries: 10, waitMs: 3000, what: '@here in Jonah\'s inbox' });
      await jctx.page.goto('/inbox');
      await rec.shot(jctx.page, { name: 'here-mentions-only', ids: ['alerts.here_mentions_only'], persona: 'jonah', caption: '@here with the channel on mentions only' });
    }, { page: jctx.page });
    await rec.prove(['inbox.deleted_source'], 'an inbox item whose message was deleted does not break the inbox', async () => {
      const m = await nadia.post(`/api/messages/${general}`, { content: `<p><@${state.sessions.jonah.userId}|Jonah Becker> can you send the venue invoice? (sent too soon)</p>` });
      await until(() => jonah.get('/api/inbox'), (j) => has(j, 'venue invoice'), { tries: 10, waitMs: 3000, what: 'the mention' });
      const id = m?.id ?? m?.message?.id;
      await nadia.del(`/api/messages/${id}`);
      await pause(3000);
      await jctx.page.goto('/inbox');
      await jctx.page.getByText(/Inbox/).first().waitFor();
      const shown = await jctx.page.getByText('venue invoice').first().isVisible().catch(() => false);
      await rec.shot(jctx.page, { name: 'inbox-after-delete', ids: ['inbox.deleted_source'], persona: 'jonah', caption: 'The inbox after a message was deleted' });
      const r = await statusOf(jonah, 'GET', '/api/inbox');
      if (r.status >= 400) throw new Error(`inbox failed (${r.status})`);
      return `inbox ok; deleted message still listed: ${shown}`;
    }, { page: jctx.page });
    await closeWithVideo(rec, jctx, { name: 'alerts-edge', ids: ['alerts.here_mentions_only', 'inbox.deleted_source'], persona: 'jonah', caption: 'Alerts at the edges' });
    await rec.prove(['alerts.keywords_code'], 'a keyword inside a code block (recorded)', async () => {
      await mei.patch('/api/auth/me', { notification_keywords: ['Fernhill'] }).catch((e) => console.log(`keyword save: ${e.message}`));
      const prefs = await mei.get('/api/auth/me').catch(() => ({}));
      await api(state, base, 'kai').post(`/api/messages/${state.ids.spaces.eng}`, { content: '<pre><code>grep -r "Fernhill" logs/probe-eu-west.log</code></pre>' });
      await pause(8000);
      const inbox = await mei.get('/api/inbox?limit=100');
      return `keyword set: ${has(prefs, 'Fernhill')}; alert from code block: ${has(inbox, 'probe-eu-west.log')}`;
    });
  },

  // ---------------- Agents ----------------
  async edge_agents({ rec, browser, base, state, out }) {
    rec.scene = 'edge-agents';
    const forge = state.ids.agents.forge;
    const scout = state.ids.agents.scout;
    const kai = api(state, base, 'kai');
    const mcp = mcpFor(base, forge, 'Forge (scripted client)', out);
    await mcp.initialize();
    const ask = async (text) => {
      const r = await mcp.call('request_human_approval', { caller_employee_slug: forge.slug, action: 'send_message', summary: `Post: ${text.slice(0, 40)}`,
        params: { target: { space_id: state.ids.spaces.launch }, content: text } });
      const j = typeof r === 'string' ? JSON.parse(r) : r;
      return j?.action_id;
    };
    await rec.prove(['agents.approval_denied'], 'an approval denied, then asked again and approved', async () => {
      const first = await ask('Restarting the EU-west probe pool now.');
      await kai.post(`/api/agent/actions/${first}/reject`, { reason: 'Not during the deploy window; after 16:00.' });
      const kctx = await personaContext(browser, rec, { base, person: people.kai, session: state.sessions.kai });
      await kctx.page.goto('/inbox?tab=approvals');
      await pause(2000);
      const second = await ask('Restarting the EU-west probe pool after the deploy window.');
      await kctx.page.reload();
      await expectText(kctx.page, 'after the deploy window');
      await rec.shot(kctx.page, { name: 'approval-retry', ids: ['agents.approval_denied'], persona: 'kai', caption: 'Asked again after a no' });
      await kai.post(`/api/agent/actions/${second}/approve`, {});
      await until(() => kai.get(`/api/messages/${state.ids.spaces.launch}?limit=20`), (j) => has(j, 'after the deploy window'), { what: 'the approved post' });
      await closeWithVideo(rec, kctx, { name: 'approval-retry', ids: ['agents.approval_denied'], persona: 'kai', caption: 'Denied, then approved' });
    });
    await rec.prove(['agents.storm_stop'], 'an agent replying too often in one thread is stopped', async () => {
      const root = await kai.post(`/api/messages/${state.ids.spaces.launch}`, { content: html('Forge, status of the queue-growth alert?') });
      const rootId = root?.id ?? root?.message?.id;
      let stoppedAt = null;
      for (let i = 1; i <= 7 && !stoppedAt; i += 1) {
        try { await mcp.call('send_message', { caller_employee_slug: forge.slug, target: { thread_id: rootId }, content: `Update ${i}: still watching the queue.` }); }
        catch (e) { if (/STORM|storm|too many/i.test(String(e.message))) stoppedAt = i; else throw e; }
      }
      if (!stoppedAt) throw new Error('seven replies in a row were all accepted');
      return `stopped at reply ${stoppedAt}`;
    });
    await rec.prove(['agents.key_revoked'], 'a replaced agent key stops working at once', async () => {
      const r = await api(state, base, 'nadia').post(`/api/agent-employees/${scout.employeeId}/regenerate-token`, { keep_document_access: true });
      const fresh = r?.api_key;
      const old = mcpFor(base, scout, 'Scout (old key)', out);
      let oldStatus = 'accepted';
      try { await old.initialize(); await old.call('fetch_unread', { caller_employee_slug: scout.slug }); } catch (e) { oldStatus = `refused (${e.status ?? e.message})`; }
      if (oldStatus === 'accepted') throw new Error('the old key still works');
      if (fresh) { state.ids.agents.scout.token = fresh; const n = mcpFor(base, state.ids.agents.scout, 'Scout (new key)', out); await n.initialize(); }
      return `old key ${oldStatus}; new key ${fresh ? 'works' : 'not returned'}`;
    });
    await rec.prove(['agents.trust_levels'], 'trust level decides what runs without asking', async () => {
      const results = {};
      for (const level of ['conservative', 'autonomous']) {
        await kai.patch(`/api/agent-employees/${forge.employeeId}`, { trust_level: level });
        const r = await mcp.call('send_message', { caller_employee_slug: forge.slug, target: { space_id: state.ids.spaces.launch }, content: `Probe pool health check (${level} trust).` }).catch((e) => ({ error: e.message }));
        results[level] = JSON.stringify(r).slice(0, 160);
      }
      await kai.patch(`/api/agent-employees/${forge.employeeId}`, { trust_level: 'standard' });
      return JSON.stringify(results);
    });
    rec.untestable(['agents.circuit_breaker'], 'trips after 3 errors in a row on heartbeat turns, which run inside the agent\'s own runtime; a scripted client cannot make the server record such errors');
  },

  // ---------------- Data ----------------
  async edge_data({ rec, browser, base, state }) {
    rec.scene = 'edge-data';
    const nadia = api(state, base, 'nadia');
    let docId = null;
    await rec.prove(['docs.import_docx_clean'], 'unsafe content in a .docx is cleaned on import', async () => {
      const body = partnerBriefDocx();
      const q = new URLSearchParams({ drive_id: state.ids.drives.company, filename: 'Partner brief.docx' });
      const r = await nadia.req('POST', `/api/documents/import?${q}`, undefined, { form: body, headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'content-length': String(body.length) } });
      docId = r.import?.documents?.[0]?.id;
      if (!docId) throw new Error('no document from the import');
      const doc = await nadia.get(`/api/documents/${docId}?content=1`);
      if (!has(doc, 'Partner brief')) throw new Error('the text did not come through');
      if (/javascript:/i.test(JSON.stringify(doc))) throw new Error('a script link survived the import');
      return `imported; normal link kept: ${has(doc, 'quillmoss.example/partners')}`;
    });
    if (docId) {
      const ctx = await personaContext(browser, rec, { base, person: people.nadia, session: state.sessions.nadia });
      await rec.prove(['docs.import_docx_clean'], 'the imported brief reads normally', async () => {
        await ctx.page.goto(`/d/${docId}`);
        await expectText(ctx.page, 'Partner brief');
        const bad = await ctx.page.locator('a[href^="javascript:" i]').count();
        if (bad) throw new Error(`${bad} script links on the page`);
        await rec.shot(ctx.page, { name: 'docx-import-clean', ids: ['docs.import_docx_clean'], persona: 'nadia', caption: 'A Word file, imported' });
      }, { page: ctx.page });
      await closeWithVideo(rec, ctx, { name: 'docx-import', ids: ['docs.import_docx_clean'], persona: 'nadia', caption: 'Importing a Word file' });
    }
    rec.untestable(['drive.pdf_viewer_off'], 'the PDF viewer is a server setting (DEFT_PDF_VIEWER_ENABLED), fixed for the run; "on" is proven by the PDF preview scene');
  },

  // ---------------- Accounts (last: it changes passwords and authenticators) ----------------
  async edge_accounts({ rec, browser, base, state, out }) {
    rec.scene = 'edge-accounts';
    const nadia = api(state, base, 'nadia');
    await rec.prove(['auth.logout_revokes'], 'signing out ends the session at once', async () => {
      const s = new Session(base, { ...people.mei, password: state.password }, { otp: state.sessions.mei.otp, userId: state.sessions.mei.userId });
      await s.login();
      const access = s.access; const refresh = s.refresh;
      await s.req('POST', '/api/auth/logout', { refreshToken: refresh });
      const me = await statusOf(s, 'GET', '/api/auth/me', undefined, { token: access });
      const again = await statusOf(s, 'POST', '/api/auth/refresh', { refreshToken: refresh }, { token: null });
      if (again.status < 400) throw new Error('the old refresh token still works');
      if (me.status < 400) throw new Error('the old access token still works');
      return `after sign-out: access ${me.status}, refresh ${again.status}`;
    });
    await rec.prove(['auth.setup_token_once'], 'the setup link cannot be used twice', async () => {
      const file = path.join(stateDir() ?? '.', 'setup-token');
      const token = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
      if (!token) throw new Error('setup token not available to the run');
      const r = await statusOf(nadia, 'POST', '/api/auth/signup', { name: 'Second Owner', email: 'second@quillmoss.example', password: state.password, org_name: 'Quillmoss Two', setup_token: token }, { token: null });
      if (r.status < 400) throw new Error(`a second sign-up was accepted (${r.status})`);
      return `refused (${r.status})`;
    });
    await rec.prove(['auth.admin_recovery'], 'an admin\'s recovery link lets a member set a new password', async () => {
      const r = await nadia.post(`/api/members/${state.sessions.jonah.userId}/recovery-url`, {});
      const url = r?.recovery_url ?? '';
      const link = url ? new URL(url, base) : null;
      if (!link || !/token=/.test(link.hash)) throw new Error('no recovery link');
      const ctx = await personaContext(browser, rec, { base, person: people.jonah, session: null });
      const fresh = `${state.password}-r`;
      await ctx.page.goto(`${link.pathname}${link.search}${link.hash}`);
      const pw = ctx.page.locator('input[type="password"]');
      await pw.first().waitFor();
      await rec.shot(ctx.page, { name: 'recovery-link', ids: ['auth.admin_recovery'], persona: 'jonah', caption: 'Setting a new password from a recovery link' });
      for (let i = 0; i < await pw.count(); i += 1) await pw.nth(i).fill(fresh);
      await ctx.page.getByRole('button', { name: /reset|save|set|update|continue/i }).first().click();
      await pause(3000);
      await closeWithVideo(rec, ctx, { name: 'recovery-link', ids: ['auth.admin_recovery'], persona: 'jonah', caption: 'Password recovery by link' });
      const withNew = await statusOf(nadia, 'POST', '/api/auth/login', { email: people.jonah.email, password: fresh }, { token: null });
      const withOld = await statusOf(nadia, 'POST', '/api/auth/login', { email: people.jonah.email, password: state.password }, { token: null });
      if (withNew.status >= 400) throw new Error(`new password refused (${withNew.status})`);
      if (withOld.status < 400) throw new Error('old password still accepted');
      return `new password ${withNew.status}, old password ${withOld.status}`;
    });
    await rec.prove(['auth.recovery_code'], 'a recovery code signs in and asks for a new authenticator', async () => {
      const codes = state.sessions.kai?.recoveryCodes ?? [];
      if (!codes.length) throw new Error('no recovery codes saved at enrolment');
      const s = new Session(base, { ...people.kai, password: state.password }, {});
      const login = await s.req('POST', '/api/auth/login', { email: people.kai.email, password: state.password }, { token: null });
      const challenge = login?.two_step?.token;
      if (!challenge) throw new Error('no two-step challenge');
      const v = await statusOf(s, 'POST', '/api/auth/two-step/verify', { challenge_token: challenge, recovery_code: codes[0] }, { token: null });
      const reenrol = v.json?.two_step?.status === 'enrolment_required';
      if (v.status >= 400) throw new Error(`recovery code refused (${v.status})`);
      const reuse = await statusOf(s, 'POST', '/api/auth/two-step/verify', { challenge_token: challenge, recovery_code: codes[0] }, { token: null });
      return `accepted; new authenticator required: ${reenrol}; same code again: ${reuse.status}`;
    });
  },
};

export const order = ['edge_access', 'edge_concurrency', 'edge_alerts', 'edge_agents', 'edge_data', 'edge_limits', 'edge_accounts'];
