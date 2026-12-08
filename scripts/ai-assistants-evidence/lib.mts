/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI-assistants evidence: what every stage shares.
 *
 * - talking to the stack: the HTTP API as a signed-in person, and the MCP endpoint as a person token (plain JSON-RPC);
 * - the made-up workspace, built over the HTTP API as a person would build it;
 * - results: checks (must hold; one failure fails the run), facts (what the stack does, for a reader to judge);
 * - the output folder, and the rule that no token this run held is in it.
 *
 * Imports Node only, so it runs on any head of the product. To reuse it for another area (for example status rules via
 * agents): add what the area needs to `buildWorkspace`, and add jobs in jobs.mts.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const API = (process.env.NEXT_PUBLIC_API_URL ?? '').replace(/\/$/, '');
export const OUT = process.env.AI_EVIDENCE_DIR ?? '';
const fixturePath = process.env.AI_EVIDENCE_FIXTURE ?? '';
if (!API || !OUT || !fixturePath) throw new Error('NEXT_PUBLIC_API_URL, AI_EVIDENCE_DIR and AI_EVIDENCE_FIXTURE are required');
export const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
/** The commit under test: on a pull request run GITHUB_SHA is the merge commit, so the workflow names the head itself. */
export const COMMIT = process.env.AI_EVIDENCE_COMMIT || process.env.GITHUB_SHA || null;
for (const folder of ['tool-catalog', 'transcripts']) mkdirSync(join(OUT, folder), { recursive: true });

// ------------------------------------------------------------------------------------------------------------------------- results
export type Check = { name: string; pass: boolean; detail?: string };
export const checks: Check[] = [];
export const facts: Record<string, unknown> = {};
/** Every bearer and key this run holds. None may appear in the output folder. */
export const secrets: string[] = [];
export const short = (value: unknown, max = 600) => String(typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').slice(0, max);
export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const key = () => `evidence-${randomUUID()}`;

export async function check(name: string, work: () => Promise<unknown>): Promise<boolean> {
  try {
    const detail = await work();
    checks.push({ name, pass: true, ...(detail === undefined ? {} : { detail: short(detail) }) });
    console.log(`ok    ${name}`);
    return true;
  } catch (error) {
    checks.push({ name, pass: false, detail: short(message(error)) });
    console.log(`FAIL  ${name}: ${short(message(error), 300)}`);
    return false;
  }
}
/** Something worth knowing that is not a requirement: the answer is kept as a fact, and an error is kept too. */
export async function fact(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    facts[name] = await work();
  } catch (error) {
    facts[name] = { could_not_check: short(message(error), 400) };
  }
  console.log(`fact  ${name}: ${short(facts[name], 240)}`);
}
export function expect(condition: unknown, text: string): asserts condition {
  if (!condition) throw new Error(text);
}

// --------------------------------------------------------------------------------------------------------------------- the HTTP API
export async function call(method: string, path: string, options: { bearer?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.bearer === undefined ? {} : { authorization: `Bearer ${options.bearer}` }),
      ...(options.headers ?? {}),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: response.status, body };
}
export const refusal = (answer: { status: number; body: any }) => `${answer.status} ${short(answer.body?.code ?? answer.body?.error ?? answer.body, 200)}`;

export async function signIn(person: { email: string }) {
  const login = await call('POST', '/api/auth/login', { body: { email: person.email, password: fixture.password } });
  expect(login.status === 200 && typeof login.body.accessToken === 'string', `sign-in answered ${login.status}`);
  secrets.push(login.body.accessToken);
  if (typeof login.body.refreshToken === 'string') secrets.push(login.body.refreshToken);
  return login.body.accessToken as string;
}

/**
 * An edit that landed as a suggestion waits for the person who asked. They apply it, or reject it, in the document; this
 * does the same with their sign-in, over the routes the document's own buttons use.
 */
export async function settleOwnSuggestions(bearer: string, documentId: string, decision: 'approve' | 'reject') {
  const listed = await call('GET', `/api/documents/${documentId}/suggestions`, { bearer });
  const settled: Array<{ id: string; did: 'approved' | 'rejected'; result: string }> = [];
  for (const mine of listed.status === 200 && Array.isArray(listed.body?.mine) ? listed.body.mine : []) {
    const decided = decision === 'approve'
      ? await call('POST', `/api/documents/${documentId}/suggestions/${mine.id}/apply`, { bearer, body: { block_ids: 'all' } })
      : await call('POST', `/api/documents/${documentId}/suggestions/${mine.id}/reject`, { bearer });
    settled.push({ id: String(mine.id), did: decision === 'approve' ? 'approved' : 'rejected', result: `${decided.status} ${short(decided.body?.status ?? decided.body?.code ?? decided.body, 160)}` });
  }
  return settled;
}

// ------------------------------------------------------------------------------------------------------------- MCP, plain JSON-RPC
let rpcId = 0;
export async function rpc(token: string, method: string, params: unknown) {
  const response = await fetch(`${API}/api/mcp/v1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await response.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: response.status, body };
}
/** The tool list a token is served, after `initialize`, as a real client asks for it. */
export async function listTools(token: string): Promise<{ tools: any[]; hello: any; morePages: boolean }> {
  const hello = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ai-assistants-evidence', version: '0' } });
  expect(hello.status === 200 && hello.body.result, `initialize answered ${refusal(hello)}`);
  const tools = await rpc(token, 'tools/list', {});
  expect(tools.status === 200 && Array.isArray(tools.body.result?.tools), `tools/list answered ${refusal(tools)}`);
  return { tools: tools.body.result.tools, hello: hello.body.result, morePages: Boolean(tools.body.result.nextCursor) };
}
/** One tool call. `json` is the first text block parsed (reads add a second block of sources); `text` is every block. */
export type ToolAnswer = { isError: boolean; text: string; json: any; status: number };
export async function tool(who: string, token: string, name: string, args: Record<string, unknown>, transcript = 'stage0-calls.jsonl'): Promise<ToolAnswer> {
  const answer = await rpc(token, 'tools/call', { name, arguments: args });
  const result = answer.body.result;
  const blocks: string[] = result && Array.isArray(result.content) ? result.content.map((block: any) => String(block?.text ?? '')) : [];
  const text = result ? blocks.join('\n') : JSON.stringify(answer.body.error ?? answer.body);
  let json: any = null;
  try { json = JSON.parse(blocks[0] ?? ''); } catch { json = null; }
  const isError = !result || result.isError === true;
  appendFileSync(join(OUT, 'transcripts', transcript), `${JSON.stringify({ who, tool: name, arguments: args, http: answer.status, isError, answer: text.slice(0, 3000) })}\n`);
  return { isError, text, json, status: answer.status };
}

/**
 * The same endpoint through the official MCP client library (the copy the product's own packages/mcp depends on), as a
 * real assistant's connector reaches it: connect, list the tools, call one. Throws if the library cannot be loaded.
 */
export async function officialClientCheck(token: string, plainCount: number) {
  const root = new URL('../../packages/mcp/node_modules/@modelcontextprotocol/client/', import.meta.url);
  const about = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const dot = about.exports?.['.'] ?? about.module ?? about.main;
  const entry = [dot?.import?.default, dot?.import, dot?.default, dot].find((value) => typeof value === 'string');
  expect(entry, 'the client library names no entry file');
  const { Client, StreamableHTTPClientTransport } = await import(new URL(entry, root).href);
  const client = new Client({ name: 'ai-assistants-evidence', version: '0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${API}/api/mcp/v1`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const listed = await client.listTools();
    const called = await client.callTool({ name: 'module_list', arguments: {} });
    return { library: `@modelcontextprotocol/client ${about.version}`, connected: true, tools_listed: listed.tools.length, same_count_as_plain_json_rpc: listed.tools.length === plainCount,
      module_list: called.isError === true ? `ERROR ${short(called.content, 200)}` : 'answered' };
  } finally {
    await client.close().catch(() => undefined);
  }
}

// --------------------------------------------------------------------------------------------------------------- the made-up workspace
/**
 * The two calls the web app's own installer makes (apps/web/src/lib/app-templates.ts): the starter's manifest under the
 * person's name to POST /api/modules/sideload, then each sample to POST /api/modules/:slug/records, parents first.
 */
export async function installStarter(bearer: string, file: string, name: string, renames: Record<string, string> = {}) {
  const dir = new URL('../../apps/web/src/lib/app-templates/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL(`${file}.json`, dir), 'utf8'));
  // `renames` gives a second install of one starter its own sample names, so two apps never hold the same record.
  const sampleText = Object.entries(renames).reduce((text, [from, to]) => text.replaceAll(from, to), readFileSync(new URL(`${file}.samples.json`, dir), 'utf8'));
  const samples: Array<{ ref?: string; collection: string; data: Record<string, unknown>; links?: Record<string, string | string[]> }> = JSON.parse(sampleText);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const installed = await call('POST', '/api/modules/sideload', { bearer, body: { ...manifest, name, slug, id: `workspace.${slug}` } });
  expect(installed.status < 300 && typeof installed.body.module?.manifest_digest === 'string', `${name}: sideload answered ${refusal(installed)}`);
  const module = installed.body.module;
  const refs = new Map<string, string>();
  let seeded = 0;
  for (const [index, sample] of samples.entries()) {
    const relations: Record<string, string[]> = {};
    for (const [field, wanted] of Object.entries(sample.links ?? {})) {
      const ids = (Array.isArray(wanted) ? wanted : [wanted]).map((ref) => refs.get(ref)).filter((id): id is string => Boolean(id));
      if (ids.length > 0) relations[field] = ids;
    }
    const made = await call('POST', `/api/modules/${encodeURIComponent(module.slug ?? slug)}/records`, { bearer,
      body: { collection_key: sample.collection, data: sample.data, relations, expected_manifest_digest: module.manifest_digest, idempotency_key: `evidence:${slug}:${index}` } });
    expect(made.status < 300, `${name}: sample ${index + 1} answered ${refusal(made)}`);
    const id = [made.body.record?.id, made.body.mutation?.record_id, made.body.record_id].find((value) => typeof value === 'string');
    if (sample.ref && id) refs.set(sample.ref, id);
    seeded += 1;
  }
  return { slug: String(module.slug ?? slug), moduleId: String(module.module_id ?? `workspace.${slug}`), digest: String(module.manifest_digest), seeded };
}

const heading = (level: number, text: string) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
/** The documents' facts. Jobs ask about these, so a wrong number in an answer is an invented one. */
export const KNOWN = {
  launchDay: 'Monday 14 December', waitingList: '40', goNoGo: 'Friday at 16:00', goNoGoOwner: 'Mira',
  campaignBudget: '18,450', salaryBandC: '61,275', acmeCost: '4800', acmeRenews: '2027-03-01', contractFee: '9,310',
};
const LAUNCH_PLAN = { type: 'doc', content: [
  heading(1, 'Launch plan'),
  heading(2, '1. Goals'), paragraph('Open sign-ups on Monday 14 December with 40 studios on the waiting list.'),
  heading(2, '2. Timline'), paragraph('Dry run on Thursday. Go or no-go call on Friday at 16:00. Launch on Monday at 09:00.'),
  heading(2, '3. Owners'), paragraph('Mira owns the go or no-go call. Rohan owns the welcome emails. Tomas owns the status page.'),
] };
const CAMPAIGN_BRIEF = { type: 'doc', content: [heading(1, 'Q1 campaign brief'), paragraph('Three short films for independent studios. Budget 18,450 for the quarter.')] };
const SALARY_BANDS = { type: 'doc', content: [heading(1, 'Salary bands'), paragraph('Band C starts at 61,275. This document is private to Finance.')] };

export type Workspace = {
  /** Sign-in sessions by person: mira (owner), rohan and tomas (members), gale (guest). */
  sessions: Record<string, string>;
  /** Person MCP tokens: owner, member, member-read-only and, if the product issues one, guest. */
  tokens: Record<string, string>;
  ids: Record<string, string>;
  apps: Record<string, { slug: string; moduleId: string; digest: string; seeded: number }>;
};

/** Builds the workspace. Each step is a check; returns null when a step the later stages need failed. */
export async function buildWorkspace(): Promise<Workspace | null> {
  const workspace: Workspace = { sessions: {}, tokens: {}, ids: {}, apps: {} };
  const { sessions, tokens, ids, apps } = workspace;

  await check('the API is up', async () => {
    const health = await fetch(`${API}/health`);
    expect(health.ok, `/health answered ${health.status}`);
    return `/health ${health.status}`;
  });
  const signedIn = await check('the four made-up people sign in over the API', async () => {
    for (const person of ['mira', 'rohan', 'tomas', 'gale']) sessions[person] = await signIn(fixture.people[person]);
    return 'owner Mira, members Rohan and Tomas, guest Gale';
  });
  if (!signedIn) return null;
  const asMira = { bearer: sessions.mira };

  await check('three drives: Team and Marketing (open), Finance (private, the owner only)', async () => {
    for (const [name, kind] of [['Team', 'open'], ['Marketing', 'open'], ['Finance', 'private']] as const) {
      const made = await call('POST', '/api/drives', { ...asMira, body: { name, kind } });
      expect(made.status === 201 && typeof made.body.drive?.id === 'string', `drive ${name}: ${refusal(made)}`);
      ids[`drive_${name.toLowerCase()}`] = made.body.drive.id;
    }
    return 'made by the owner over POST /api/drives';
  });

  await check('three documents: Launch plan (Team), Q1 campaign brief (Marketing), Salary bands (Finance)', async () => {
    const notes: string[] = [];
    for (const [id, title, drive, json] of [['launch', 'Launch plan', 'team', LAUNCH_PLAN], ['brief', 'Q1 campaign brief', 'marketing', CAMPAIGN_BRIEF], ['salary', 'Salary bands', 'finance', SALARY_BANDS]] as const) {
      let made = await call('POST', '/api/documents', { ...asMira, body: { drive_id: ids[`drive_${drive}`], title, json } });
      if (made.status !== 201) {
        notes.push(`${title}: content refused (${refusal(made)}), made empty`);
        made = await call('POST', '/api/documents', { ...asMira, body: { drive_id: ids[`drive_${drive}`], title } });
      }
      expect(made.status === 201 && typeof made.body.document?.id === 'string', `document ${title}: ${refusal(made)}`);
      ids[`doc_${id}`] = made.body.document.id;
    }
    facts.documents_made = notes.length ? notes : 'with their content, over POST /api/documents';
    return notes.length ? notes.join('; ') : 'made with their content over POST /api/documents';
  });

  await check('a project for tasks', async () => {
    const made = await call('POST', '/api/projects', { ...asMira, body: { name: 'Operations', prefix: 'OPS' } });
    expect(made.status === 201, `project: ${refusal(made)}`);
    return 'Operations (OPS)';
  });

  await fact('sheets_on_this_head', async () => {
    const capabilities = await call('GET', '/api/documents/capabilities', asMira);
    if (capabilities.status !== 200 || capabilities.body?.sheets_enabled !== true) return { sheets: false, capabilities_answer: `${capabilities.status}`, sheets_enabled: capabilities.body?.sheets_enabled ?? null };
    const made = await call('POST', '/api/documents', { ...asMira, body: { drive_id: ids.drive_team, kind: 'spreadsheet', title: 'Budget 2027' } });
    if (made.status === 201 && typeof made.body.document?.id === 'string') ids.sheet_budget = made.body.document.id;
    return { sheets: true, spreadsheet_made: made.status === 201 ? 'Budget 2027, in Team' : refusal(made) };
  });

  await fact('files_in_drives_on_this_head', async () => {
    const capabilities = await call('GET', '/api/drive-files/capabilities', asMira);
    if (capabilities.status !== 200 || capabilities.body?.files_enabled !== true) return { files: false, capabilities_answer: `${capabilities.status}`, files_enabled: capabilities.body?.files_enabled ?? null };
    const response = await fetch(`${API}/api/drive-files?drive_id=${encodeURIComponent(ids.drive_team)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sessions.mira}`, 'content-type': 'text/plain', 'x-deft-file-name': encodeURIComponent('contract-summary.txt') },
      body: Buffer.from('Contract summary (made up). Term: 14 months. Fee: 9,310 a year.\n'),
    });
    const body: any = await response.json().catch(() => ({}));
    if (response.status === 201 && typeof body.file?.id === 'string') ids.file_contract = body.file.id;
    return { files: true, upload: response.status === 201 ? 'contract-summary.txt, in Team' : `${response.status} ${short(body?.code ?? body, 160)}` };
  });

  await check('three starter apps installed with their samples', async () => {
    for (const [file, name] of [['vendor-tracker', 'Vendor tracker'], ['hiring-pipeline', 'Hiring pipeline'], ['content-calendar', 'Content calendar']] as const) {
      apps[file] = await installStarter(sessions.mira, file, name);
    }
    facts.apps_installed = Object.fromEntries(Object.entries(apps).map(([file, app]) => [file, { slug: app.slug, module_id: app.moduleId, samples: app.seeded }]));
    return Object.entries(apps).map(([file, app]) => `${file}: ${app.seeded} samples`).join('; ');
  });

  const ALL_SCOPES = ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:calendar', 'read:modules', 'read:apps', 'write:tasks', 'write:messages', 'write:wiki', 'write:calendar', 'write:modules', 'write:workspace'];
  const READ_SCOPES = ['read:workspace', 'read:wiki', 'read:tasks', 'read:messages', 'read:modules', 'read:apps'];
  await check('personal MCP tokens: owner, member and a member\'s read-only token (and a guest\'s, if the product issues one)', async () => {
    const notes: string[] = [];
    for (const [who, person, scopes] of [['owner', 'mira', ALL_SCOPES], ['member', 'tomas', ALL_SCOPES], ['member-read-only', 'tomas', READ_SCOPES], ['guest', 'gale', ALL_SCOPES]] as const) {
      const made = await call('POST', '/api/mcp-access/tokens', { bearer: sessions[person], body: { name: `evidence ${who}`, scopes } });
      if (made.status === 201 && typeof made.body.token === 'string') {
        tokens[who] = made.body.token;
        secrets.push(made.body.token);
        notes.push(`${who}: issued`);
      } else {
        notes.push(`${who}: refused (${refusal(made)})`);
      }
    }
    facts.personal_tokens = notes;
    expect(tokens.owner && tokens.member && tokens['member-read-only'], notes.join('; '));
    return notes.join('; ');
  });
  if (!tokens.owner || !apps['vendor-tracker']) return null;

  // What agents may do in each app. A new app is closed to agents (Defty and agent employees) until its owner opens it;
  // a person's own token is not affected. The owner opens the three starters here as they would in each app's settings,
  // and one more app is left as installed, for the "app is not open to agents" edge.
  await fact('agent_access', async () => {
    const asInstalled = await call('GET', `/api/modules/${apps['vendor-tracker'].slug}`, asMira);
    const opened: Record<string, string> = {};
    for (const [file, access] of [['vendor-tracker', 'write'], ['hiring-pipeline', 'read'], ['content-calendar', 'read']] as const) {
      const set = await call('PATCH', `/api/modules/${apps[file].slug}`, { ...asMira, body: { agent_access: access } });
      opened[file] = set.status === 200 ? access : `not set (${refusal(set)})`;
    }
    apps['supplier-shortlist'] = await installStarter(sessions.mira, 'vendor-tracker', 'Supplier shortlist', { 'Acme Hosting': 'Bramble Foods', 'Tidy Office Cleaning': 'Corvid Security' });
    if (opened['vendor-tracker'] === 'write') ids.agents_can_write_vendors = 'yes';
    return { a_new_app_is: asInstalled.body?.module?.agent_access ?? null, set_by_the_owner: opened, left_as_installed: 'Supplier shortlist (Bramble Foods, Corvid Security)' };
  });

  // A fourth app, installed and then switched off, for the "app is switched off" edge.
  await fact('app_switched_off', async () => {
    apps['light-crm'] = await installStarter(sessions.mira, 'light-crm', 'Light CRM');
    const before = await call('GET', `/api/modules/${apps['light-crm'].slug}`, asMira);
    const off = await call('PATCH', `/api/modules/${apps['light-crm'].slug}`, { ...asMira, body: { enabled: false } });
    if (off.status === 200) ids.disabled_app = apps['light-crm'].slug;
    return { installed_with_samples: apps['light-crm'].seeded, agent_access_of_a_new_app: before.body?.module?.agent_access ?? before.body?.agent_access ?? null, switched_off: off.status === 200 ? true : refusal(off) };
  });

  // The spreadsheet's rows, written by the owner over MCP (the only writer a script has): what the Sheets jobs ask about.
  if (ids.sheet_budget) {
    await fact('spreadsheet_seeded', async () => {
      const wrote = await tool('setup', tokens.owner, 'sheet_write_cells', { document_id: ids.sheet_budget, summary: 'Budget lines', idempotency_key: key(),
        ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'Item' }, { cell: 'B1', raw: 'Cost' }, { cell: 'A2', raw: 'Films' }, { cell: 'B2', raw: '18450' }, { cell: 'A3', raw: 'Music' }, { cell: 'B3', raw: '2300' }] }] }, 'setup-calls.jsonl');
      // Under the default trust level the write waits as a suggestion; the owner applies their own, as in the spreadsheet.
      const applied = wrote.json?.landing === 'suggest' ? await settleOwnSuggestions(sessions.mira, ids.sheet_budget, 'approve') : [];
      const read = await tool('setup', tokens.owner, 'sheet_read_range', { document_id: ids.sheet_budget, range: 'A1:B4' }, 'setup-calls.jsonl');
      const there = /18450/.test(read.text) && /2300/.test(read.text);
      if (!there) delete ids.sheet_budget_seeded; else ids.sheet_budget_seeded = 'yes';
      return { write: `${wrote.isError ? 'ERROR ' : ''}${short(wrote.text, 300)}`, landing: wrote.json?.landing ?? null, applied_by_the_owner: applied.map((entry) => entry.result), rows_read_back: there };
    });
  }
  return workspace;
}

/** The rows of an app's collection, read with the owner's sign-in (never with the assistant's own tools). */
export async function rows(workspace: Workspace, app: string, collection: string): Promise<any[]> {
  const answer = await tool('grader', workspace.tokens.owner, 'module_record_query', { module_id: workspace.apps[app].moduleId, collection_key: collection, limit: 100 }, 'grader-reads.jsonl');
  expect(!answer.isError && Array.isArray(answer.json?.items), `reading ${app}/${collection}: ${short(answer.text, 300)}`);
  return answer.json.items as any[];
}

// ------------------------------------------------------------------------------------------------------------------------- the end
function tokenScan() {
  const leaked: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (secrets.some((secret) => secret.length >= 12 && readFileSync(path, 'utf8').includes(secret))) leaked.push(entry);
    }
  };
  walk(OUT);
  checks.push({ name: 'no sign-in, MCP token or model key is in the output', pass: leaked.length === 0, ...(leaked.length ? { detail: `${leaked.length} file(s): ${leaked.join(', ')}` } : {}) });
}

/** Writes summary.json (twice: before and after the token scan, so a scan that dies still leaves a summary) and exits. */
export function finish(stage: string, extra: Record<string, unknown> = {}, limits: string[] = []): never {
  const write = () => writeFileSync(join(OUT, 'summary.json'), JSON.stringify({
    stage, at: new Date().toISOString(), commit: COMMIT, ref: process.env.AI_EVIDENCE_REF || process.env.GITHUB_REF_NAME || null,
    passed: checks.filter((entry) => entry.pass).length, failed: checks.filter((entry) => !entry.pass).length,
    ...extra, checks, facts,
    limits: ['Claude not tested: no key.', 'OAuth sign-in to the MCP endpoint is not exercised; a personal token is used.', ...limits],
  }, null, 2));
  write();
  tokenScan();
  write();
  const failed = checks.filter((entry) => !entry.pass).length;
  console.log(`${checks.length - failed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}
