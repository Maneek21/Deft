// Seeds the made-up company Quillmoss into a fresh hosted-mode Deft through the
// public API only, as the people themselves (each signs in with password and an
// authenticator code). Writes:
//   <out>/state.json    sessions, authenticator secrets and every created id
//   <out>/backdate.sql  moves the seeded history back over six weeks
// Usage: node seed.mjs --base https://localhost:8443 --out ./out
// Env:   PROOF_SETUP_TOKEN (first-owner setup token)
import fs from 'node:fs';
import path from 'node:path';
import { Session, inviteTokenFrom, ApiError, eventually } from './lib/api.mjs';
import { company, people, agents, PASSWORD, avatarSvg } from './people.mjs';
import * as C from './content.mjs';
import { moreMessages, launchMessages, moreDms, moreTasks } from './content-more.mjs';

// Oldest first, so the order things were created matches their backdated times.
const allMessages = [...C.messages, ...moreMessages, ...launchMessages].sort((a, b) => b[2] - a[2] || a[3] - b[3]);
const allDms = [...C.dms, ...moreDms];
const allTasks = [...C.tasks, ...moreTasks];

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const BASE = arg('base', 'https://localhost:8443');
const OUT = arg('out', './out');
fs.mkdirSync(OUT, { recursive: true });

const state = { base: BASE, startedAt: new Date().toISOString(), sessions: {}, ids: { spaces: {}, projects: {}, tasks: {}, docs: {}, sheets: {}, drives: {}, files: {}, wiki: {}, contacts: {}, agents: {}, messages: [] }, errors: [] };
const backdate = []; // [table, id, Date]
const sessions = {};

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const save = () => fs.writeFileSync(path.join(OUT, 'state.json'), JSON.stringify({ ...state, sessions: Object.fromEntries(Object.entries(sessions).map(([k, s]) => [k, s.toJSON()])) }, null, 2));

// A step that fails is recorded and the seed goes on, so one broken surface
// does not hide every other. Auth steps are not wrapped: without people there is nothing to prove.
async function step(name, fn) {
  try {
    const v = await fn();
    log('ok  ', name);
    return v;
  } catch (e) {
    const detail = e instanceof ApiError ? { status: e.status, body: e.body } : { message: String(e?.stack ?? e) };
    state.errors.push({ step: name, ...detail });
    log('FAIL', name, e.message);
    return undefined;
  }
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const html = (text) => `<p>${escapeHtml(text)}</p>`;
const atWorkHour = (daysAgo, hour, minutes = 0) => {
  const d = new Date();
  d.setUTCHours(hour, minutes, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d;
};
const dayOffset = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const person = (k) => ({ ...people[k], password: PASSWORD });

// ---------- people ----------
async function seedPeople() {
  const setupToken = process.env.PROOF_SETUP_TOKEN;
  if (!setupToken) throw new Error('PROOF_SETUP_TOKEN is not set');
  const nadia = new Session(BASE, person('nadia'));
  await nadia.signupOwner(company.name, setupToken);
  sessions.nadia = nadia;
  log('owner signed up and enrolled an authenticator');

  for (const key of ['kai', 'mei', 'jonah', 'aria']) {
    const p = people[key];
    // Invites wait for the first seat statement fetch; retry briefly until seats are known.
    const invite = await eventually(() => nadia.post('/api/members/invite', { email: p.email, role: p.role }), { tries: 20, waitMs: 3000 });
    const s = new Session(BASE, person(key));
    await s.acceptInvite(inviteTokenFrom(invite.invite_url));
    if (!s.access) await s.login();
    sessions[key] = s;
    log(`${key} joined as ${p.role}`);
  }
  // Finish each person's first-run welcome tour, the same calls its buttons make.
  // (A later scene records the tour for a new invitee; this run starts past it.)
  for (const [key, s] of Object.entries(sessions)) {
    await s.patch('/api/auth/onboarding', { profile_set: true }).catch(() => {});
    await s.patch('/api/auth/onboarding', { completed: true });
    // Job titles, so profiles and hover cards read like a real team.
    await step(`profile ${key}`, () => s.patch('/api/auth/me', { title: people[key].title }));
  }
  // Admins must enrol two-step on hosted: Kai's first sign-in after the invite does that.
  const members = await nadia.get('/api/members');
  const list = Array.isArray(members) ? members : members.members ?? [];
  for (const [key, s] of Object.entries(sessions)) {
    const row = list.find((m) => (m.email ?? m.user?.email) === people[key].email);
    s.userId = s.userId ?? row?.id ?? row?.user_id ?? row?.user?.id;
  }
  const deftyRow = list.find((m) => m.is_defty) ?? list.find((m) => m.kind === 'system');
  state.ids.defty = deftyRow?.id ?? deftyRow?.user_id ?? null;
}

// Piece 23 pictures: four people use Deft's own default avatars (the profile
// picker's pictures, served from /avatars/), so a change to those images shows
// in chat, People and the header. Jonah keeps his photo.
const DEFAULT_AVATARS = {
  nadia: '/avatars/avatar-01-human-purple.png',
  kai: '/avatars/avatar-07-wizard.png',
  mei: '/avatars/avatar-12-unicorn.png',
  aria: '/avatars/avatar-19-cactus.png',
};

async function seedAvatars() {
  for (const [key, url] of Object.entries(DEFAULT_AVATARS)) {
    if (!sessions[key]) continue;
    await step(`default avatar ${key}`, async () => {
      await sessions[key].patch('/api/auth/me', { avatar_url: url });
    });
  }
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { log('skip avatars: playwright missing'); return; }
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 256, height: 256 } });
  fs.mkdirSync(path.join(OUT, 'avatars'), { recursive: true });
  // One person has a photo; the others show what Deft draws for a person without one.
  for (const key of ['jonah']) {
    await step(`avatar ${key}`, async () => {
      const svg = avatarSvg(people[key], 256);
      fs.writeFileSync(path.join(OUT, 'avatars', `${key}.svg`), svg);
      await page.setContent(`<html><body style="margin:0">${svg}</body></html>`);
      const png = await page.locator('svg').screenshot({ type: 'png' });
      fs.writeFileSync(path.join(OUT, 'avatars', `${key}.png`), png);
      await sessions[key].patch('/api/auth/me', { avatar_url: `data:image/png;base64,${png.toString('base64')}` });
    });
  }
  await browser.close();
}

// ---------- chat ----------
async function seedChannels() {
  const nadia = sessions.nadia;
  const existing = await nadia.get('/api/spaces').catch(() => []);
  const spaces = Array.isArray(existing) ? existing : existing.spaces ?? [];
  for (const [order, ch] of C.channels.entries()) {
    await step(`channel #${ch.name}`, async () => {
      let space = spaces.find((s) => s.name === ch.name && s.type === ch.type);
      if (!space) space = await nadia.post('/api/spaces', { name: ch.name, type: ch.type, description: ch.description });
      state.ids.spaces[ch.key] = space.id;
      backdate.push(['spaces', space.id, atWorkHour(42, 8, order)]);
      for (const m of ch.members) {
        if (m === 'nadia') continue;
        await nadia.post(`/api/spaces/${space.id}/members`, { user_id: sessions[m].userId }).catch((e) => {
          if (![409, 400].includes(e.status)) throw e; // already a member
        });
      }
    });
  }
}

async function post(author, spaceId, text, { parentId, at } = {}) {
  const m = await sessions[author].post(`/api/messages/${spaceId}`, { content: html(text), ...(parentId ? { parent_id: parentId } : {}) });
  state.ids.messages.push({ id: m.id, author, spaceId });
  if (at) backdate.push(['messages', m.id, at]);
  return m;
}

async function seedMessages() {
  for (const [chKey, author, daysAgo, hour, text, replies = [], reactions = []] of allMessages) {
    await step(`message ${chKey} ${daysAgo}d`, async () => {
      const spaceId = state.ids.spaces[chKey];
      if (!spaceId) throw new Error(`no space ${chKey}`);
      const at = atWorkHour(daysAgo, hour);
      const root = await post(author, spaceId, text, { at });
      for (const [rAuthor, minutes, rText] of replies) {
        await post(rAuthor, spaceId, rText, { parentId: root.id, at: new Date(at.getTime() + minutes * 60_000) });
      }
      const members = C.channels.find((c) => c.key === chKey).members.filter((k) => k !== author);
      for (const [i, emoji] of reactions.entries()) {
        await sessions[members[i % members.length]].post(`/api/messages/${root.id}/reactions`, { emoji });
      }
    });
  }
  for (const dm of allDms) {
    await step(`dm ${dm.members.join('+')}`, async () => {
      const [first, ...rest] = dm.members;
      const space = await sessions[first].post('/api/spaces', { name: dm.members.map((k) => people[k].name).join(', '), type: rest.length > 1 ? 'group_dm' : 'dm', user_ids: rest.map((k) => sessions[k].userId) });
      state.ids.spaces[`dm:${dm.members.join('+')}`] = space.id;
      for (const [author, daysAgo, hour, text] of dm.lines) await post(author, space.id, text, { at: atWorkHour(daysAgo, hour) });
    });
  }
}

// ---------- work ----------
async function seedProjects() {
  for (const p of C.projects) {
    await step(`project ${p.prefix}`, async () => {
      const project = await sessions.nadia.post('/api/projects', { name: p.name, prefix: p.prefix, description: p.description, color: p.color });
      state.ids.projects[p.key] = project.id;
      backdate.push(['projects', project.id, atWorkHour(30, 10)]);
    });
  }
  let n = 0;
  for (const [projectKey, title, status, priority, assignee, dueIn, description] of allTasks) {
    n += 1;
    await step(`task ${title.slice(0, 32)}`, async () => {
      const creator = ['kai', 'nadia'].includes(assignee) ? assignee : 'nadia';
      const t = await sessions[creator].post('/api/tasks', {
        project_id: state.ids.projects[projectKey], title, status, priority,
        assignee_id: sessions[assignee].userId, due_date: dayOffset(dueIn), description: description ?? null,
      });
      state.ids.tasks[title] = { id: t.id, key: t.identifier ?? t.key ?? null };
      backdate.push(['tasks', t.id, atWorkHour(Math.min(29, Math.max(1, 30 - n)), 11)]);
    });
  }
  // A few comments and a dependency, so task detail looks lived in.
  await step('task comments', async () => {
    const t = state.ids.tasks['Status page: public page with 90-day uptime strip'];
    await sessions.kai.post(`/api/tasks/${t.id}/comments`, { content: 'Reviewed the strip on staging. Colours read well in dark mode; one nit on the tooltip date format.' });
    await sessions.mei.post(`/api/tasks/${t.id}/comments`, { content: 'Fixed the date format. Ready for another look.' });
  });
  await step('task dependency', async () => {
    const a = state.ids.tasks['Status page: custom domain with DNS check'];
    const b = state.ids.tasks['Status page: public page with 90-day uptime strip'];
    await sessions.kai.post(`/api/tasks/${a.id}/dependencies`, { target_task_id: b.id, type: 'blocked_by' });
  });
}

// ---------- docs, sheets, drive ----------
async function seedDrives() {
  const nadia = sessions.nadia;
  for (const [key, name, kind] of [['company', 'Company', 'open'], ['design', 'Design', 'open'], ['leadership', 'Leadership', 'private']]) {
    await step(`drive ${name}`, async () => {
      const r = await nadia.post('/api/drives', { name, kind, ...(kind === 'open' ? { default_role: 'edit' } : {}) });
      state.ids.drives[key] = r.drive?.id ?? r.id;
    });
  }
  await step('leadership drive: add Kai', () => nadia.post(`/api/drives/${state.ids.drives.leadership}/members`, { principal_type: 'user', principal_id: sessions.kai.userId, role: 'full' }));

  const docDrive = { brief: 'company', voice: 'company', research: 'design', runbook: 'company', board: 'leadership' };
  const docAuthor = { brief: 'nadia', voice: 'jonah', research: 'mei', runbook: 'kai', board: 'nadia' };
  for (const [key, d] of Object.entries(C.docs)) {
    await step(`doc ${d.title}`, async () => {
      const q = new URLSearchParams({ drive_id: state.ids.drives[docDrive[key]], filename: `${d.title}.md`, format: 'markdown' });
      const body = Buffer.from(d.md, 'utf8');
      const r = await sessions[docAuthor[key]].req('POST', `/api/documents/import?${q}`, undefined, { form: body, headers: { 'content-type': 'text/markdown', 'content-length': String(body.length) } });
      const doc = r.import?.documents?.[0];
      state.ids.docs[key] = doc?.id;
      if (doc?.id) backdate.push(['documents', doc.id, atWorkHour(key === 'board' ? 23 : 20, 14)]);
    });
  }
  await step('share brand voice with the guest', () => sessions.jonah.post(`/api/documents/${state.ids.docs.voice}/shares`, { principal_type: 'user', principal_id: sessions.aria.userId, role: 'comment' }));
  // A chat with its own folder (piece 20; the call exists only on builds that have it, so on others the step is skipped).
  await step('a folder for the design chat', async () => {
    const r = await sessions.nadia.post(`/api/spaces/${state.ids.spaces.design}/folder-link`, { role: 'edit', drive_id: state.ids.drives.company, name: 'design' });
    const folderId = r.linked_folder?.id;
    if (!folderId) return;
    for (const [title, md] of [['Design review notes', '# Design review notes\n\nWhat we changed in the sign-in screens, and why.\n'], ['Brand colours', '# Brand colours\n\nViolet first, then the greys.\n']]) {
      const q = new URLSearchParams({ drive_id: state.ids.drives.company, folder_id: folderId, filename: `${title}.md`, format: 'markdown' });
      const body = Buffer.from(md, 'utf8');
      await sessions.nadia.req('POST', `/api/documents/import?${q}`, undefined, { form: body, headers: { 'content-type': 'text/markdown', 'content-length': String(body.length) } });
    }
  });
  // A chat with documents shared into it, for its Docs tab (#general stays without any).
  for (const [key, role] of [['brief', 'edit'], ['research', 'comment']]) {
    await step(`share ${key} into the launch chat`, () => sessions.nadia.post(`/api/documents/${state.ids.docs[key]}/shares`, { principal_type: 'space', principal_id: state.ids.spaces.launch, role }));
  }

  const sheetAuthor = { pricing: 'mei', beta: 'jonah', budget: 'nadia' };
  for (const [key, s] of Object.entries(C.sheets)) {
    await step(`sheet ${s.title}`, async () => {
      const r = await sessions[sheetAuthor[key]].post('/api/documents/import-csv', {
        drive_id: state.ids.drives[key === 'budget' ? 'leadership' : 'company'], title: s.title, csv: s.csv, delimiter: ',', has_header: true, import_formulas: false,
      });
      state.ids.sheets[key] = r.document?.id;
    });
  }
}

async function upload(sessionKey, driveId, name, type, bytes) {
  const r = await sessions[sessionKey].req('POST', `/api/drive-files?drive_id=${driveId}`, undefined, {
    form: bytes, headers: { 'content-type': type, 'content-length': String(bytes.length), 'x-deft-file-name': encodeURIComponent(name) },
  });
  return r.file;
}

async function seedFiles() {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { log('skip files: playwright missing'); return; }
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const card = (title, body, accent) => `<html><body style="margin:0;font-family:Segoe UI,Helvetica,Arial,sans-serif;background:#0b1220;color:#e5e7eb">
    <div style="padding:56px"><div style="color:${accent};font-weight:700;letter-spacing:.08em;font-size:14px">QUILLMOSS · BEACON</div>
    <h1 style="font-size:44px;margin:18px 0 12px">${title}</h1><p style="font-size:20px;color:#94a3b8;max-width:820px">${body}</p>
    <div style="display:flex;gap:6px;margin-top:40px">${Array.from({ length: 60 }, (_, i) => `<span style="width:10px;height:44px;border-radius:3px;background:${i === 37 ? '#f59e0b' : '#10b981'}"></span>`).join('')}</div></div></body></html>`;
  await step('upload status page mock (png)', async () => {
    await page.setContent(card('Status page, 90-day strip', 'Mock for the public status page. One amber day: the eu-west DNS timeouts.', '#5eead4'));
    const png = await page.screenshot({ type: 'png' });
    state.ids.files.statusMock = (await upload('mei', state.ids.drives.design, 'status-page-mock.png', 'image/png', png))?.id;
  });
  await step('upload launch one-pager (pdf)', async () => {
    await page.setContent(`<html><body style="font-family:Georgia,serif;padding:48px"><h1>Beacon 2.0</h1><p>Know before your customers do.</p>${C.docs.brief.md.split('\n').filter((l) => l && !l.startsWith('|')).slice(2, 20).map((l) => `<p>${escapeHtml(l.replace(/[#*]/g, ''))}</p>`).join('')}</body></html>`);
    const pdf = await page.pdf({ format: 'A4' });
    state.ids.files.onePager = (await upload('nadia', state.ids.drives.company, 'beacon-2-one-pager.pdf', 'application/pdf', pdf))?.id;
  });
  await step('upload probe log (txt)', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `2026-11-${String(10 + (i % 18)).padStart(2, '0')}T03:${String(i).padStart(2, '0')}:00Z eu-west probe check=api-health status=${i % 9 === 0 ? 'timeout' : 'ok'} ms=${120 + (i * 17) % 90}`).join('\n');
    state.ids.files.probeLog = (await upload('kai', state.ids.drives.company, 'eu-west-probe.log', 'text/plain', Buffer.from(lines)))?.id;
  });
  await browser.close();
}

// ---------- knowledge, contacts, calendar ----------
async function seedWiki() {
  for (const w of C.wiki) {
    await step(`wiki ${w.title}`, async () => {
      const page = await sessions.nadia.post('/api/wiki', { title: w.title, content: w.content, type: w.type, scope: 'org' });
      state.ids.wiki[w.title] = page.id;
      (state.ids.wikiSlug ??= {})[w.title] = page.slug;
    });
  }
  await step('wiki relations', async () => {
    const id = state.ids.wiki, slug = state.ids.wikiSlug ?? {};
    for (const r of C.wikiRelations ?? []) {
      const w = C.wiki.find((x) => x.title === r.title);
      if (!w || !slug[r.title]) continue;
      const body = {};
      if (r.tags?.length) body.tags = r.tags;
      if (r.related?.length) body.related_slugs = r.related.map((t) => slug[t]).filter(Boolean);
      const seen = (r.mentions ?? []).filter((t) => id[t]);
      if (seen.length) body.content = `${w.content}\n\n${seen.map((t) => `See [[deft:wiki_page:${id[t]}]].`).join(' ')}`;
      await sessions.nadia.patch(`/api/wiki/${slug[r.title]}`, body);
    }
  });
}

async function seedContacts() {
  const jonah = sessions.jonah;
  const installed = await step('install Contacts app', () => sessions.nadia.post('/api/modules/bundled/contacts/install', {}));
  if (!installed) return;
  let digest = installed.module?.manifest_digest;
  if (!digest) digest = (await sessions.nadia.get('/api/modules/contacts')).module?.manifest_digest;
  const record = async (collection, data, relations = {}) => {
    const r = await jonah.post('/api/modules/contacts/records', {
      collection_key: collection, data, relations, expected_manifest_digest: digest,
      idempotency_key: `proof:${collection}:${(data.name ?? data.subject).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    });
    return r.record?.id ?? r.id;
  };
  for (const [companyName, contact, role] of C.contacts) {
    await step(`contact ${contact}`, async () => {
      const companyId = await record('companies', { name: companyName, status: 'customer', industry: 'Software' });
      const contactId = await record('contacts', { name: contact, role, status: 'active' }, companyId ? { company_id: [companyId] } : {});
      state.ids.contacts[companyName] = { companyId, contactId };
    });
  }
  await step('deal Fernhill annual', () => record('deals', { name: 'Fernhill Analytics: Team annual', value: 490, currency: 'usd', stage: 'won' }, { company_id: [state.ids.contacts['Fernhill Analytics'].companyId] }));
}

async function seedCalendar() {
  for (const ev of C.events) {
    await step(`event ${ev.title}`, async () => {
      const start = new Date(Date.now() - ev.d * 86_400_000);
      start.setUTCHours(ev.h, 0, 0, 0);
      const end = new Date(start.getTime() + ev.minutes * 60_000);
      await sessions.nadia.post('/api/events', {
        title: ev.title, start: start.toISOString(), end: end.toISOString(), location: ev.location,
        metadata: { attendees: ev.who.map((k) => ({ email: people[k].email, displayName: people[k].name })) },
      });
    });
  }
}

// ---------- agents and AI clients ----------
async function seedAgents() {
  const prompts = {
    forge: 'You are Forge, Kai\'s engineering agent at Quillmoss. Pick up tasks assigned to you in the Beacon 2.0 launch project, post short progress notes in the task, and ask Kai before anything risky.',
    scout: 'You are Scout, a research agent at Quillmoss. Read the pricing and beta sheets and the customer channel, and write short, sourced summaries for Mei.',
  };
  const roles = { forge: 'engineering_lead', scout: 'product_designer' };
  for (const [key, a] of Object.entries(agents)) {
    await step(`agent ${a.name}`, async () => {
      // Only owners and admins may add agents: Nadia adds Mei's Scout, Kai adds his own Forge.
      const creator = ['owner', 'admin'].includes(people[a.owner].role) ? a.owner : 'nadia';
      const r = await sessions[creator].post('/api/agent-employees', {
        name: a.name, role: roles[key], runtime_kind: key === 'forge' ? 'claude_code' : 'chatgpt', job_title: key === 'forge' ? 'Engineering agent' : 'Research agent',
        wake_mode: 'polling', system_prompt: prompts[key], expertise_description: a.description, trust_level: 'standard', max_daily_actions: 40,
        space_ids: [state.ids.spaces.launch, state.ids.spaces.eng].filter(Boolean), project_ids: [state.ids.projects.launch, state.ids.projects.rel].filter(Boolean),
        // Workspace documents are opt-in per agent; both get read and edit, as an admin would tick on create.
        mcp_resource_scopes: ['read:workspace', 'write:workspace'],
      });
      state.ids.agents[key] = { employeeId: r.employee?.id, slug: r.employee?.slug, userId: r.user_id, token: r.api_key, endpoint: r.channel_endpoint_url ?? null };
    });
  }
  for (const [key, label] of [['nadia', 'Claude Desktop'], ['mei', 'ChatGPT']]) {
    await step(`personal MCP token ${key}`, async () => {
      const r = await sessions[key].post('/api/mcp-access/tokens', { name: label, scopes: ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'write:tasks', 'write:messages'] });
      state.ids[`mcp_${key}`] = { token: r.token, endpoint: r.mcp_endpoint_url };
    });
  }
  // Assign one launch task to Forge so its pending work is real.
  await step('assign task to Forge', async () => {
    const t = state.ids.tasks['Alert on queue growth'];
    if (t && state.ids.agents.forge?.userId) await sessions.kai.patch(`/api/tasks/${t.id}`, { assignee_id: state.ids.agents.forge.userId });
  });
}

function writeBackdate() {
  // One helper sets created_at, and updated_at only where the table has it.
  const lines = [
    'CREATE OR REPLACE FUNCTION pg_temp.proof_backdate(t text, row_id text, at timestamptz) RETURNS void AS $fn$',
    'BEGIN',
    "  EXECUTE format('UPDATE %I SET created_at = $1 WHERE id::text = $2', t) USING at, row_id;",
    "  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = t AND column_name = 'updated_at') THEN",
    "    EXECUTE format('UPDATE %I SET updated_at = $1 WHERE id::text = $2', t) USING at, row_id;",
    '  END IF;',
    'END $fn$ LANGUAGE plpgsql;',
    'BEGIN;',
  ];
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  for (const [table, id, at] of backdate) if (id) lines.push(`SELECT pg_temp.proof_backdate(${q(table)}, ${q(id)}, ${q(at.toISOString())});`);
  lines.push('COMMIT;');
  fs.writeFileSync(path.join(OUT, 'backdate.sql'), `${lines.join('\n')}\n`);
}

try {
  await seedPeople();
  save();
  await seedAvatars();
  await seedChannels();
  await seedMessages();
  save();
  await seedProjects();
  await seedDrives();
  await seedFiles();
  save();
  await seedWiki();
  await seedContacts();
  await seedCalendar();
  await seedAgents();
} finally {
  writeBackdate();
  state.finishedAt = new Date().toISOString();
  save();
  log(`seed done with ${state.errors.length} failed step(s)`);
}
if (!sessions.nadia?.access) process.exit(1);
