// Long and full content, as its own team, drive, folder, tasks and pages, so the ordinary pictures stay as they are.
// Only Mei's profile and the calendar's 16 December are shared with other pictures.
import { people } from '../people.mjs';

export const LONG = {
  team: 'Customer research and beta programme for Europe, the Middle East and Africa',
  drive: 'Contracts, invoices and signed agreements with every beta customer, 2024 to 2026',
  folder: 'Signed agreements that still wait for a second signature from the customer',
};

export async function longContent({ nadia, state, sql, lit, step }) {
  const { ids, sessions } = state;
  const id = (key) => sessions[key].userId;
  const vars = {};

  await step('long: a full team', async () => {
    const made = await nadia.post('/api/teams', { name: LONG.team, handle: 'customer-research-and-beta-programme-emea', lead_user_id: id('mei'), member_ids: ['nadia', 'kai', 'mei', 'jonah', 'aria'].map(id),
      description: 'Talks to every beta customer once a month, keeps the notes in one place, and turns what we hear into tasks. Ask here before you write to a customer yourself, so that nobody gets the same question twice in one week.' });
    const team = (made.team ?? made).id;
    const add = (resource_type, resource_id) => resource_id && nadia.post(`/api/teams/${team}/resources`, { resource_type, resource_id });
    for (const key of ['launch', 'customers', 'eng', 'design']) await add('space', ids.spaces[key]);
    for (const project of Object.values(ids.projects).slice(0, 3)) await add('project', project);
    for (const page of Object.values(ids.wiki).slice(0, 3)) await add('wiki_page', page);
    await add('agent_employee', ids.agents.scout.employeeId);
  });

  await step('long: a full profile', () => sql(`UPDATE users SET title = 'Product designer for the status page, the onboarding and everything a beta customer sees first',
    profile_summary = 'Designs the status page and the first week of every new customer. Keeps the component list and the colour rules. Best reached in #design before noon; on Fridays I only answer urgent things. Ask me about dark mode, tables on a phone, and why the 90-day strip has sixty bars.',
    expertise_tags = ARRAY['Product design','Design systems','Accessibility','Customer interviews','Illustration','Motion','Writing for screens','Figma','Usability tests with people who are in a hurry']
    WHERE email = ${lit(people.mei.email)};`));

  await step('long: a drive with a long name', async () => {
    const made = await nadia.post('/api/drives', { name: LONG.drive, kind: 'private' });
    const drive = made.drive?.id ?? made.id; vars.longDrive = drive;
    for (const [principal_id, role] of [[id('kai'), 'full'], [id('mei'), 'edit'], [id('jonah'), 'view'], [ids.agents.scout.userId, 'edit'], [ids.agents.forge.userId, 'view']]) {
      await nadia.post(`/api/drives/${drive}/members`, { principal_type: 'user', principal_id, role });
    }
    const folder = async (name, parent) => (await nadia.post('/api/doc-folders', { drive_id: drive, name, ...(parent ? { parent_folder_id: parent } : {}) })).folder.id;
    const top = await folder(LONG.folder); const inner = await folder('2026, fourth quarter', top); await folder('Empty folder');
    const doc = async (title, folder_id) => { const r = await nadia.post('/api/documents', { drive_id: drive, title, ...(folder_id ? { folder_id } : {}) }); return (r.document ?? r).id; };
    const file = async (name, folder_id) => (await nadia.req('POST', `/api/drive-files?drive_id=${drive}${folder_id ? `&folder_id=${folder_id}` : ''}`, undefined, { form: Buffer.from(`${name}\n`.repeat(40)), headers: { 'content-type': 'text/plain', 'x-deft-file-name': encodeURIComponent(name) } })).file.id;
    await doc('Larkspur Health: framework agreement, data processing terms and the list of everyone who may sign', top);
    await doc('Notes from the call', inner); await doc('Template for a short agreement');
    await file('quayside-freight-signed-agreement-with-all-annexes-final-version-3-corrected.txt', top); await file('invoice-2026-114.txt');
    for (const title of ['Old price list', 'Brindle & Co: first draft of the agreement, replaced by the version that their own lawyer wrote in November']) await nadia.req('DELETE', `/api/documents/${await doc(title)}`);
    for (const name of ['invoice-2026-097.txt', 'scan-of-the-agreement-that-was-signed-on-the-wrong-page-and-had-to-be-done-again.txt']) await nadia.req('DELETE', `/api/drive-files/${await file(name)}`);
  });

  await step('long: an agent that is paused, with a task', async () => {
    const made = await nadia.post('/api/agent-employees', { name: 'Ledger', role: 'engineering_lead', runtime_kind: 'claude_code', job_title: 'Bookkeeping agent', wake_mode: 'polling', trust_level: 'standard', max_daily_actions: 40,
      system_prompt: 'You are Ledger. You compare invoices with the plan each customer is on.', expertise_description: 'Compares invoices with plans.', space_ids: [ids.spaces.launch], project_ids: [ids.projects.launch], mcp_resource_scopes: ['read:workspace'] });
    const task = await nadia.post(`/api/projects/${ids.projects.launch}/tasks`, { title: 'Compare the December invoices with the plans', status: 'todo', priority: 'p2' });
    vars.pausedTask = (task.task ?? task).id; vars.pausedAgent = made.employee.id;
    await nadia.patch(`/api/tasks/${vars.pausedTask}`, { assignee_id: made.user_id });
    await nadia.post(`/api/agent-employees/${made.employee.id}/pause`);
  });

  await step('long: a decision without a summary, and one with', async () => {
    const page = (title, content, summary) => nadia.post('/api/wiki', { title, content, type: 'decision', scope: 'org', ...(summary ? { summary } : {}) });
    vars.decision = (await page('We answer every beta customer within one working day, also when the answer is that we do not know yet', 'Agreed on 9 December with Kai and Mei. Whoever reads the question first answers it.')).slug;
    await page('Status page colours', 'Green, amber and red follow the severity of the incident, never the number of checks.', 'Colours follow the severity of the incident.');
  });

  await step('long: events at the same time', async () => {
    for (const [title, from, to, who] of [['Call with Larkspur Health', '10:00', '11:00', ['nadia', 'mei']], ['Security review of the public status page with the whole engineering team', '10:00', '11:00', ['nadia', 'kai']],
      ['Interview: support engineer', '10:30', '11:30', ['nadia', 'jonah']], ['Lunch with the beta group', '12:00', '13:00', ['nadia', 'jonah', 'mei']]]) {
      await nadia.post('/api/events', { title, start: `2026-12-16T${from}:00.000Z`, end: `2026-12-16T${to}:00.000Z`, metadata: { attendees: who.map((k) => ({ email: people[k].email, displayName: people[k].name })) } });
    }
  });
  return vars;
}
