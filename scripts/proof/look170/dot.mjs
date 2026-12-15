// The Knowledge green dot, with a real model. Two parts:
//   --phase make     while the company is made (both sides get it): three channels,
//                    one question that a thread reply will answer, a document,
//                    and one message a person saves to Knowledge by hand.
//   --phase capture  on the "after" app with background jobs on: the workspace is
//                    set to OpenAI with the 6-luna model from the provider's own
//                    list, people talk, the workspace captures the discussion, and
//                    Defty is asked to add the document to Knowledge (approved).
//                    A thread reply is also saved to Knowledge by hand, which
//                    needs no model. dot-result.json says "proof": "complete"
//                    only when every step passed, the classify route reads the
//                    6-luna model, the thread's dot is on the exact reply, and
//                    the capture did not fall back to keywords.
// The model key comes only from the env of the capture step and is never written.
// Usage: node look170/dot.mjs --phase make|capture --base <url> --private <dir> --out <dir>
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Session, sharedSession, eventually } from '../lib/api.mjs';
import { people, PASSWORD } from '../people.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const PHASE = arg('phase');
const BASE = arg('base');
const PRIVATE = path.resolve(arg('private'));
const OUT = path.resolve(arg('out'));
const stateFile = path.join(PRIVATE, 'state.json');
const varsFile = path.join(PRIVATE, 'vars.json');
const dotFile = path.join(PRIVATE, 'dot.json');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const problems = [];
const step = async (name, fn) => {
  try { const v = await fn(); console.log('ok  ', name); return v; } catch (e) { problems.push(`${name}: ${String(e.message).slice(0, 300)}`); console.log('FAIL', name, String(e.message).slice(0, 300)); return undefined; }
};
const escapeHtml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const html = (text) => `<p>${escapeHtml(text)}</p>`;
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const idOf = (r) => r?.id ?? r?.space?.id ?? r?.message?.id;

const CHANNELS = {
  rules: { name: 'release-rules', description: 'How a Beacon release reaches every workspace' },
  numbers: { name: 'uptime-numbers', description: 'Where the public uptime numbers come from' },
  page: { name: 'status-page-review', description: 'What the public status page shows' },
};
const QUESTION = 'Which probe region do we use for the public uptime numbers?';
const SAVED = 'The status page keeps the 90-day uptime strip and drops the latency chart.';
const DOC_TITLE = 'Probe regions guide';
const DOC_MD = `# ${DOC_TITLE}\n\nBeacon checks every monitored endpoint from three probe regions: Frankfurt, Virginia and Singapore.\n\nFrankfurt is the reference probe. The public uptime numbers are read from it alone; the other two regions only raise alerts.\n\nA probe region is added only after one quiet week of shadow checks next to Frankfurt.\n`;

if (PHASE === 'make') {
  state.password = PASSWORD;
  const s = Object.fromEntries(['nadia', 'kai', 'mei', 'jonah'].map((k) => [k, sharedSession(state, BASE, k, people[k])]));
  const dot = {};
  for (const [key, ch] of Object.entries(CHANNELS)) {
    await step(`channel ${ch.name}`, async () => {
      dot[key] = idOf(await s.nadia.post('/api/spaces', { name: ch.name, type: 'public', description: ch.description }));
      for (const k of ['kai', 'mei', 'jonah']) {
        await s.nadia.post(`/api/spaces/${dot[key]}/members`, { user_id: state.sessions[k].userId }).catch((e) => { if (e.status !== 409) throw e; });
      }
    });
  }
  await step('the question a thread reply answers', async () => {
    dot.question = idOf(await s.nadia.post(`/api/messages/${dot.numbers}`, { content: html(QUESTION) }));
  });
  await step('a message saved to Knowledge by hand', async () => {
    dot.saved = idOf(await s.jonah.post(`/api/messages/${dot.page}`, { content: html(SAVED) }));
    // What "Save to Knowledge" on a message sends (space-chat.tsx saveMessageToKnowledge).
    const page = await s.nadia.post(`/api/spaces/${dot.page}/knowledge`, { type: 'decision', title: SAVED.replace(/\.$/, ''), content: SAVED, source_message_id: dot.saved });
    dot.savedPage = page?.slug ?? page?.entry?.slug ?? null;
  });
  await step('a document to add to Knowledge', async () => {
    const q = new URLSearchParams({ drive_id: state.ids.drives.company, filename: `${DOC_TITLE}.md`, format: 'markdown' });
    const body = Buffer.from(DOC_MD, 'utf8');
    const r = await s.nadia.req('POST', `/api/documents/import?${q}`, undefined, { form: body, headers: { 'content-type': 'text/markdown', 'content-length': String(body.length) } });
    dot.doc = r.import?.documents?.[0]?.id;
    if (!dot.doc) throw new Error('the import gave no document');
  });
  state.sessions = { ...state.sessions, ...Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.toJSON()])) };
  delete state.password;
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  const vars = JSON.parse(fs.readFileSync(varsFile, 'utf8'));
  Object.assign(vars, { dotspace: dot.rules, dotthreadspace: dot.numbers, dotthread: dot.question, savespace: dot.page, savethread: dot.saved, dotdoc: dot.doc });
  fs.writeFileSync(varsFile, JSON.stringify(vars, null, 2));
  fs.writeFileSync(dotFile, JSON.stringify(dot, null, 2));
  fs.writeFileSync(path.join(OUT, 'dot-make.json'), JSON.stringify({ made: Object.keys(dot).filter((k) => dot[k]), problems }, null, 2));
  console.log(`dot content made; ${problems.length} problem(s)`);
  process.exit(0);
}

if (PHASE !== 'capture') { console.error('--phase make|capture'); process.exit(2); }

// ---- capture, on the "after" app ----
const KEY = (process.env.AI_EVIDENCE_OPENAI_KEY ?? '').trim();
const dot = JSON.parse(fs.readFileSync(dotFile, 'utf8'));
// The camera's own long sign-ins (prepare.mjs): nothing here renews a session.
const tokens = JSON.parse(fs.readFileSync(path.join(PRIVATE, 'look-tokens.json'), 'utf8'));
const as = (k) => new Session(BASE, people[k], { access: tokens[k].access, userId: state.sessions[k].userId });
const nadia = as('nadia'); const kai = as('kai'); const mei = as('mei');
const result = { proof: 'incomplete', incomplete_because: [], model: null, luna_models_listed: [], problems };
const incomplete = (why) => { if (!result.incomplete_because.includes(why)) result.incomplete_because.push(why); };
const done = () => {
  if (problems.length) incomplete('a step failed (see problems)');
  result.proof = result.incomplete_because.length ? 'incomplete' : 'complete';
  const text = JSON.stringify(result, null, 2);
  if (KEY && text.includes(KEY)) throw new Error('the model key reached the result');
  fs.writeFileSync(path.join(OUT, 'dot-result.json'), text);
  console.log(text);
};

// The exact model id, from the provider's own list. A refused key stops only the steps that need the model.
if (!KEY) { problems.push('no model key in this step'); incomplete('no model key'); }
else {
  try {
    const r = await fetch('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${KEY}` } });
    if (r.status === 401 || r.status === 403) problems.push(`the provider refused the evidence key (HTTP ${r.status})`);
    else if (!r.ok) problems.push(`the model list answered ${r.status}`);
    else {
      const ids = ((await r.json()).data ?? []).map((m) => String(m.id));
      const luna = ids.filter((id) => /luna/i.test(id)).sort();
      result.luna_models_listed = luna;
      const six = luna.filter((id) => /(^|[^0-9.])6([.-]|$)/.test(id));
      // The plain one first (gpt-6-luna or gpt-6.N-luna), newest version, before dated or sized variants.
      const plain = six.filter((id) => /^gpt-6(\.\d+)?-luna$/i.test(id)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      result.model = plain[0] ?? six[0] ?? null;
      if (!result.model) problems.push('no 6-luna model in the provider list');
    }
    console.log(result.model ? 'ok   the 6-luna model from the provider list' : 'FAIL the 6-luna model from the provider list');
  } catch (e) { problems.push(`the model list: ${String(e.message).slice(0, 200)}`); }
}

let modelReady = false;
if (result.model) {
  await step('workspace set to OpenAI with that model, by API', async () => {
    const route = { provider: 'openai', model: result.model };
    await nadia.put('/api/org/ai-config', { api_keys: { openai: KEY }, ai_models: { classify: route, summarize: route, reason: route, extract: route } });
    const shown = await nadia.get('/api/org/ai-config');
    const models = shown?.ai_models ?? shown?.config?.ai_models ?? {};
    result.ai_routes = Object.fromEntries(['classify', 'summarize', 'reason', 'extract'].map((task) => [task, models[task] ? `${models[task].provider}/${models[task].model}` : 'not shown']));
    // The capture's classifier runs on the classify route: it must read this model.
    if (result.ai_routes.classify !== `openai/${result.model}`) throw new Error(`the classify route reads ${result.ai_routes.classify}`);
    modelReady = true;
  });
}
if (!modelReady) incomplete('the workspace was not set to the 6-luna model, so nothing was captured by it');

// People talk; nothing names Defty and no word asks for work, so this is company memory.
await step('a decision in #release-rules', async () => {
  dot.decision = [idOf(await kai.post(`/api/messages/${dot.rules}`, { content: html('Decision: every Beacon release now goes out behind a canary flag to five percent of workspaces for one full day before it reaches everyone.') }))];
  await pause(1500);
  dot.decision.push(idOf(await mei.post(`/api/messages/${dot.rules}`, { content: html('Confirmed. The one-day canary at five percent is our release policy going forward.') })));
});
await step('an answer in a thread of #uptime-numbers', async () => {
  dot.reply = idOf(await kai.post(`/api/messages/${dot.numbers}`, { content: html('We decided the Frankfurt probe is the canonical source of truth for the public uptime numbers. Virginia and Singapore only raise alerts.'), parent_id: dot.question }));
  if (!dot.reply) throw new Error('the reply has no id');
});
// Saved by hand from a thread (what "…" > Save to Knowledge on a reply sends, thread-panel.tsx): no model needed.
const SAVED_REPLY = 'The uptime strip shows the last 90 days, one bar per day.';
await step('a thread reply saved to Knowledge by hand', async () => {
  dot.savedReply = idOf(await mei.post(`/api/messages/${dot.page}`, { content: html(SAVED_REPLY), parent_id: dot.saved }));
  if (!dot.savedReply) throw new Error('the reply has no id');
  await nadia.post(`/api/spaces/${dot.page}/knowledge`, { type: 'decision', title: SAVED_REPLY.replace(/\.$/, ''), content: SAVED_REPLY, source_message_id: dot.savedReply });
});

if (modelReady) {
  await pause(5000);
  for (const key of ['rules', 'numbers']) {
    await step(`capture the discussion in ${CHANNELS[key].name}`, () => nadia.post(`/api/spaces/${dot[key]}/knowledge/capture-discussion`, { lookback_minutes: 120 }));
  }
  await step('ask Defty to add the document to Knowledge', async () => {
    const dm = idOf(await nadia.post('/api/spaces', { name: 'Defty', type: 'dm', user_ids: [state.ids.defty] }));
    dot.deftyDm = dm;
    await nadia.post(`/api/messages/${dm}`, { content: `<p><@${state.ids.defty}|Defty> Please add my document "${DOC_TITLE}" (document id ${dot.doc}) to Knowledge as a workspace page.</p>` });
  });
  await step('approve the Knowledge page for the document', async () => {
    const already = await nadia.get(`/api/documents/${dot.doc}/knowledge`).catch(() => ({ pages: [] }));
    if (already.pages?.length) return;
    const action = await eventually(async () => (await nadia.get('/api/agent/actions/pending')).actions?.find((a) => a.action === 'note_to_wiki'), { tries: 40, waitMs: 6000 });
    await nadia.post(`/api/agent/actions/${action.id}/approve`, {});
  });
}

// The dot's own read: the messages shown, by id.
const sources = (space, ids) => nadia.get(`/api/spaces/${space}/knowledge/sources?ids=${ids.filter(Boolean).map(encodeURIComponent).join(',')}`).then((r) => r.sources ?? []);
const has = (list, id) => Boolean(id) && list.some((x) => x.message_id === id);
await step('the saved message has its dot', async () => { if (!has(await sources(dot.page, [dot.saved]), dot.saved)) throw new Error('no source for the saved message'); });
await step('the thread reply saved by hand has its dot, on that reply', async () => {
  if (!has(await sources(dot.page, [dot.saved, dot.savedReply]), dot.savedReply)) throw new Error('no source for the saved reply');
});
if (modelReady) {
  await step('the workspace captured #release-rules', () => eventually(async () => (await sources(dot.rules, dot.decision ?? [])).length > 0, { tries: 40, waitMs: 8000 }));
  await step('the workspace captured the thread reply itself', () => eventually(async () => has(await sources(dot.numbers, [dot.question, dot.reply]), dot.reply), { tries: 20, waitMs: 8000 }));
  await step('the document has its Knowledge page', () => eventually(async () => (await nadia.get(`/api/documents/${dot.doc}/knowledge`)).pages?.length > 0, { tries: 20, waitMs: 6000 }));
}

const label = (id) => id === dot.reply ? 'thread reply' : id === dot.question ? 'thread root' : id === dot.saved ? 'saved by hand' : id === dot.savedReply ? 'thread reply saved by hand' : 'channel message';
const sourceList = async (space, ids) => (await sources(space, ids).catch(() => [])).map((x) => ({ message: label(x.message_id), page: x.title }));
result.captured = {
  'release-rules': await sourceList(dot.rules, dot.decision ?? []),
  'uptime-numbers': await sourceList(dot.numbers, [dot.question, dot.reply]),
  'status-page-review (saved by hand)': await sourceList(dot.page, [dot.saved, dot.savedReply]),
  document: ((await nadia.get(`/api/documents/${dot.doc}/knowledge`).catch(() => ({ pages: [] }))).pages ?? []).map((p) => p.title),
};
// What the capture worker said, by its own log lines (counts only). A keyword fallback leaves the proof incomplete.
try {
  const r = spawnSync('docker', ['logs', 'deft'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  result.capture_log = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').filter((l) => /\[chat-knowledge-batch\]/.test(l)).map((l) => l.slice(0, 200)).slice(-12);
} catch { result.capture_log = ['no log']; }
if (modelReady && result.capture_log.some((l) => /fallback/i.test(l))) incomplete('the capture fell back to keywords');

// Each capture the proof relies on must come from a call to the chosen model, as the capture itself records it
// (episode_classified_by 'model' and episode_model). A count of queued captures is not enough: the keyword
// fallback queues captures too. The record that counts is the converted one that made the page the target's dot
// opens; every such record must name the chosen model exactly, or a dated form of it (<model>-YYYY-MM-DD).
const intentsOf = async (space) => ((await nadia.get(`/api/work-intents?space_id=${encodeURIComponent(space)}&limit=100`).catch(() => ({ intents: [] }))).intents ?? []);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const chosenModel = (named) => typeof named === 'string' && Boolean(result.model)
  && new RegExp(`^${escapeRe(result.model)}(?:-\\d{4}-\\d{2}-\\d{2})?$`).test(named);
result.capture_models = {};
if (modelReady) {
  const targets = [
    ['release-rules decision', dot.rules, dot.decision ?? []],
    ['uptime-numbers thread reply', dot.numbers, dot.reply ? [dot.reply] : []],
  ];
  for (const [name, space, ids] of targets) {
    const wanted = new Set(ids.filter(Boolean));
    // The pages the target's dot opens.
    const shown = (await sources(space, [...wanted]).catch(() => [])).filter((x) => wanted.has(x.message_id));
    const pageIds = new Set(shown.map((x) => x.page_id));
    const slugs = new Set(shown.map((x) => x.slug));
    const records = (await intentsOf(space)).filter((i) => i.metadata?.source === 'chat_knowledge_batch'
      && i.status === 'converted'
      && (wanted.has(i.source_message_id) || (Array.isArray(i.metadata?.batch_message_ids) && i.metadata.batch_message_ids.some((id) => wanted.has(id))))
      && (pageIds.has(i.metadata?.converted_wiki_page_id) || slugs.has(i.metadata?.converted_wiki_slug)));
    result.capture_models[name] = records.map((i) => ({ decided_by: i.metadata?.episode_classified_by ?? 'not recorded', model: i.metadata?.episode_model ?? null }));
    if (!records.length) incomplete(`no converted capture record for the page of the ${name}`);
    else if (!records.every((i) => i.metadata?.episode_classified_by === 'model' && chosenModel(i.metadata?.episode_model))) {
      incomplete(`the ${name} was not captured by a call to ${result.model}`);
    }
  }
}
// Background work settles before the app stops.
await pause(5000);
done();
