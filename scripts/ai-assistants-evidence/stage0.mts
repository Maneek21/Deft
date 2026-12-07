/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI-assistants evidence, stage 0 ("catalog"): no model and no key.
 *
 * On the CI stack it (1) builds a made-up workspace over the HTTP API, as a person would, (2) asks the MCP endpoint for the tool
 * list as four kinds of person token and saves each list, and (3) calls the Apps, Docs, Drives and Sheets tools once by script,
 * including the access edges.
 *
 * Two kinds of result:
 * - checks: what must hold for the later model stages to mean anything. One failed check fails the run.
 * - facts: what the stack does, written down for a reader to judge (approval behaviour, what a head lacks). Never fail the run.
 *
 * Run: pnpm --filter @deft/api exec tsx ../../scripts/ai-assistants-evidence/stage0.mts
 * Output: $AI_EVIDENCE_DIR/summary.json, tool-catalog/*.json, transcripts/stage0-calls.jsonl. No token is ever written.
 * Imports Node only, so the same file runs on any head of the product.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const API = (process.env.NEXT_PUBLIC_API_URL ?? '').replace(/\/$/, '');
const OUT = process.env.AI_EVIDENCE_DIR ?? '';
const fixturePath = process.env.AI_EVIDENCE_FIXTURE ?? '';
if (!API || !OUT || !fixturePath) throw new Error('NEXT_PUBLIC_API_URL, AI_EVIDENCE_DIR and AI_EVIDENCE_FIXTURE are required');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
mkdirSync(join(OUT, 'tool-catalog'), { recursive: true });
mkdirSync(join(OUT, 'transcripts'), { recursive: true });

type Check = { name: string; pass: boolean; detail?: string };
const checks: Check[] = [];
const facts: Record<string, unknown> = {};
const secrets: string[] = []; // every bearer this run holds; none may appear in the output
const short = (value: unknown, max = 600) => String(typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').slice(0, max);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function check(name: string, work: () => Promise<unknown>): Promise<boolean> {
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
/** Something worth knowing that is not a requirement of this stage: the answer is kept as a fact, and an error is kept too. */
async function fact(key: string, work: () => Promise<unknown>): Promise<void> {
  try {
    facts[key] = await work();
  } catch (error) {
    facts[key] = { could_not_check: short(message(error), 400) };
  }
  console.log(`fact  ${key}: ${short(facts[key], 240)}`);
}
function expect(condition: unknown, text: string): asserts condition {
  if (!condition) throw new Error(text);
}

async function call(method: string, path: string, options: { bearer?: string; body?: unknown } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.bearer === undefined ? {} : { authorization: `Bearer ${options.bearer}` }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: response.status, body };
}
const refusal = (answer: { status: number; body: any }) => `${answer.status} ${short(answer.body?.code ?? answer.body?.error ?? answer.body, 200)}`;

async function signIn(person: { email: string }) {
  const login = await call('POST', '/api/auth/login', { body: { email: person.email, password: fixture.password } });
  expect(login.status === 200 && typeof login.body.accessToken === 'string', `sign-in answered ${login.status}`);
  secrets.push(login.body.accessToken);
  if (typeof login.body.refreshToken === 'string') secrets.push(login.body.refreshToken);
  return login.body.accessToken as string;
}

// ---------------------------------------------------------------------------------------------------------------- MCP, plain JSON-RPC
let rpcId = 0;
async function rpc(token: string, method: string, params: unknown) {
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
/** One tool call. `json` is the first text block parsed (reads add a second block of sources); `text` is every block. */
type ToolAnswer = { isError: boolean; text: string; json: any; status: number };
async function tool(who: string, token: string, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const answer = await rpc(token, 'tools/call', { name, arguments: args });
  const result = answer.body.result;
  const blocks: string[] = result && Array.isArray(result.content) ? result.content.map((block: any) => String(block?.text ?? '')) : [];
  const text = result ? blocks.join('\n') : JSON.stringify(answer.body.error ?? answer.body);
  let json: any = null;
  try { json = JSON.parse(blocks[0] ?? ''); } catch { json = null; }
  const isError = !result || result.isError === true;
  appendFileSync(join(OUT, 'transcripts', 'stage0-calls.jsonl'), `${JSON.stringify({ who, tool: name, arguments: args, http: answer.status, isError, answer: text.slice(0, 3000) })}\n`);
  return { isError, text, json, status: answer.status };
}
const key = () => `stage0-${randomUUID()}`;

// --------------------------------------------------------------------------------------------------------------- a starter app, installed
/**
 * The two calls the web app's own installer makes (apps/web/src/lib/app-templates.ts): the starter's manifest under the
 * person's name to POST /api/modules/sideload, then each sample to POST /api/modules/:slug/records, parents first.
 */
async function installStarter(bearer: string, file: string, name: string) {
  const dir = new URL('../../apps/web/src/lib/app-templates/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL(`${file}.json`, dir), 'utf8'));
  const samples: Array<{ ref?: string; collection: string; data: Record<string, unknown>; links?: Record<string, string | string[]> }> = JSON.parse(readFileSync(new URL(`${file}.samples.json`, dir), 'utf8'));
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
      body: { collection_key: sample.collection, data: sample.data, relations, expected_manifest_digest: module.manifest_digest, idempotency_key: `stage0:${slug}:${index}` } });
    expect(made.status < 300, `${name}: sample ${index + 1} answered ${refusal(made)}`);
    const id = [made.body.record?.id, made.body.mutation?.record_id, made.body.record_id].find((value) => typeof value === 'string');
    if (sample.ref && id) refs.set(sample.ref, id);
    seeded += 1;
  }
  return { slug: String(module.slug ?? slug), moduleId: String(module.module_id ?? `workspace.${slug}`), digest: String(module.manifest_digest), seeded };
}

const heading = (level: number, text: string) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const LAUNCH_PLAN = { type: 'doc', content: [
  heading(1, 'Launch plan'),
  heading(2, '1. Goals'), paragraph('Open sign-ups on Monday 14 December with 40 studios on the waiting list.'),
  heading(2, '2. Timline'), paragraph('Dry run on Thursday. Go or no-go call on Friday at 16:00. Launch on Monday at 09:00.'),
  heading(2, '3. Owners'), paragraph('Mira owns the go or no-go call. Rohan owns the welcome emails. Tomas owns the status page.'),
] };
const CAMPAIGN_BRIEF = { type: 'doc', content: [heading(1, 'Q1 campaign brief'), paragraph('Three short films for independent studios. Budget 18,450 for the quarter.')] };
const SALARY_BANDS = { type: 'doc', content: [heading(1, 'Salary bands'), paragraph('Band C starts at 61,275. This document is private to Finance.')] };

async function main() {
  const tokens: Record<string, string> = {};
  const sessions: Record<string, string> = {};
  const ids: Record<string, any> = {};

  await check('the API is up', async () => {
    const health = await fetch(`${API}/health`);
    expect(health.ok, `/health answered ${health.status}`);
    return `/health ${health.status}`;
  });

  // ------------------------------------------------------------------------------------------------------------------- the workspace
  const signedIn = await check('the four made-up people sign in over the API', async () => {
    for (const person of ['mira', 'rohan', 'tomas', 'gale']) sessions[person] = await signIn(fixture.people[person]);
    return 'owner Mira, members Rohan and Tomas, guest Gale';
  });
  if (!signedIn) return;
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

  const installed: Record<string, { slug: string; moduleId: string; digest: string; seeded: number }> = {};
  await check('three starter apps installed with their samples', async () => {
    for (const [file, name] of [['vendor-tracker', 'Vendor tracker'], ['hiring-pipeline', 'Hiring pipeline'], ['content-calendar', 'Content calendar']] as const) {
      installed[file] = await installStarter(sessions.mira, file, name);
    }
    facts.apps_installed = Object.fromEntries(Object.entries(installed).map(([file, app]) => [file, { slug: app.slug, module_id: app.moduleId, samples: app.seeded }]));
    return Object.entries(installed).map(([file, app]) => `${file}: ${app.seeded} samples`).join('; ');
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
  if (!tokens.owner) return;

  // -------------------------------------------------------------------------------------------------------------------- the tool lists
  const catalogs: Record<string, any[]> = {};
  const EXPECTED_APPS = ['module_list', 'module_schema_get', 'module_record_search', 'module_record_query', 'module_record_get', 'module_record_incoming', 'module_record_latest_related',
    'module_record_task_links', 'module_record_task_link', 'module_record_task_unlink', 'module_record_create', 'module_record_bulk_create', 'module_record_update', 'module_record_archive'];
  const EXPECTED_DOCS = ['document_search', 'document_get', 'document_create', 'document_edit', 'document_comment', 'drive_list'];
  const listed = await check('the MCP endpoint answers initialize and lists its tools for each kind of person token', async () => {
    const notes: string[] = [];
    for (const who of Object.keys(tokens)) {
      const hello = await rpc(tokens[who], 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ai-assistants-evidence', version: '0' } });
      expect(hello.status === 200 && hello.body.result, `${who}: initialize answered ${refusal(hello)}`);
      const tools = await rpc(tokens[who], 'tools/list', {});
      expect(tools.status === 200 && Array.isArray(tools.body.result?.tools), `${who}: tools/list answered ${refusal(tools)}`);
      catalogs[who] = tools.body.result.tools;
      const serialized = JSON.stringify(catalogs[who]);
      writeFileSync(join(OUT, 'tool-catalog', `person-${who}.json`), JSON.stringify(catalogs[who], null, 1));
      notes.push(`${who}: ${catalogs[who].length} tools, ${serialized.length} characters (about ${Math.round(serialized.length / 4)} tokens)`);
      facts[`mcp_initialize_${who}`] = { protocol: hello.body.result.protocolVersion ?? null, server: hello.body.result.serverInfo ?? null, more_pages: tools.body.result.nextCursor ? true : false };
    }
    facts.tool_list_sizes = notes;
    return notes.join('; ');
  });
  if (!listed) return;
  const names = (who: string) => new Set((catalogs[who] ?? []).map((entry) => String(entry.name)));

  await check('the owner\'s tool list has all 14 Apps tools and the Docs and drives tools', async () => {
    const have = names('owner');
    const missing = [...EXPECTED_APPS, ...EXPECTED_DOCS].filter((name) => !have.has(name));
    expect(missing.length === 0, `missing: ${missing.join(', ')}`);
    return `${EXPECTED_APPS.length} Apps tools, ${EXPECTED_DOCS.length} Docs and drives tools`;
  });
  {
    const have = names('owner');
    const sheetWrite = (catalogs.owner ?? []).find((entry) => entry.name === 'sheet_write_cells');
    facts.person_tool_list = {
      document_send: have.has('document_send'),
      sheet_read_range: have.has('sheet_read_range'),
      sheet_write_cells: have.has('sheet_write_cells'),
      sheet_write_cells_says_what_an_op_holds: sheetWrite ? /cells/.test(JSON.stringify(sheetWrite.inputSchema?.properties?.ops ?? {})) || /cells:/.test(String(sheetWrite.description)) : null,
      approval_tools: [...have].filter((name) => name.startsWith('approval_')),
      sheet_or_file_tools: [...have].filter((name) => /sheet|file|attachment|upload|csv/.test(name)),
      guest_apps_tools: [...names('guest')].filter((name) => name.startsWith('module_')).length,
      read_only_token_lists_write_tools: [...names('member-read-only')].filter((name) => /_create|_update|_archive|_edit|_comment/.test(name)).length,
    };
  }

  // ------------------------------------------------------------------------------------------------ Apps tools, once each, as the owner
  const owner = (name: string, args: Record<string, unknown>) => tool('owner', tokens.owner, name, args);
  let vendors: { moduleId: string; digest: string } | undefined;
  let acme: { id: string; resourceId: string } | undefined;
  let created: { id: string; revision: number } | undefined;
  const vendorRows = async () => {
    const answer = await owner('module_record_query', { module_id: vendors!.moduleId, collection_key: 'vendors', limit: 100 });
    expect(!answer.isError && Array.isArray(answer.json?.items), `module_record_query: ${short(answer.text, 300)}`);
    return answer.json.items as any[];
  };

  await check('module_list and module_schema_get: the vendor tracker and its schema', async () => {
    const all = await owner('module_list', {});
    expect(!all.isError && Array.isArray(all.json?.modules), `module_list: ${short(all.text, 300)}`);
    const found = all.json.modules.find((entry: any) => entry.slug === installed['vendor-tracker']?.slug);
    expect(found, `the vendor tracker is not in module_list: ${short(all.json.modules.map((entry: any) => entry.slug), 200)}`);
    facts.module_list = all.json.modules.map((entry: any) => ({ name: entry.name, enabled: entry.enabled, collections: (entry.collections ?? []).map((collection: any) => collection.key) }));
    const schema = await owner('module_schema_get', { module_id: found.module_id });
    expect(!schema.isError, `module_schema_get: ${short(schema.text, 300)}`);
    vendors = { moduleId: found.module_id, digest: found.manifest_digest };
    return `${all.json.modules.length} apps listed; the schema answer is ${schema.text.length} characters`;
  });
  if (!vendors) return;

  await check('module_record_search, module_record_query and module_record_get: read the sample vendors', async () => {
    const searched = await owner('module_record_search', { query: 'Acme' });
    expect(!searched.isError, `module_record_search: ${short(searched.text, 300)}`);
    facts.search_finds_acme = Array.isArray(searched.json?.items) ? searched.json.items.map((item: any) => item.title) : short(searched.text, 200);
    const rows = await vendorRows();
    const row = rows.find((record) => record?.data?.name === 'Acme Hosting');
    expect(row && typeof row.id === 'string', `Acme Hosting is not among ${rows.length} vendors`);
    const got = await owner('module_record_get', { record_id: row.id });
    expect(!got.isError && got.json?.record?.data?.name === 'Acme Hosting', `module_record_get: ${short(got.text, 300)}`);
    acme = { id: row.id, resourceId: got.json.record.resource_id };
    return `${rows.length} vendors; Acme Hosting read back`;
  });

  await check('module_record_create as a person: the record is there at once, with no approval', async () => {
    const before = (await vendorRows()).length;
    const made = await owner('module_record_create', { module_id: vendors!.moduleId, collection_key: 'vendors', data: { name: 'Stage Zero Supplies', status: 'evaluating', category: 'software', annual_cost: 1200 },
      relations: {}, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    const after = (await vendorRows()).length;
    facts.person_single_create = { asked_for_approval: /pending_approval|requires human approval/i.test(made.text), vendors_before: before, vendors_after: after, answer: short(made.text, 300) };
    expect(!made.isError && typeof made.json?.record_id === 'string', `module_record_create: ${short(made.text, 400)}`);
    expect(after === before + 1, `vendors ${before} -> ${after}`);
    created = { id: made.json.record_id, revision: made.json.revision };
    return `vendors ${before} -> ${after}; no approval was asked`;
  });

  await check('module_record_update as a person: the new vendor moves to active at once', async () => {
    expect(created, 'no record was made');
    const updated = await owner('module_record_update', { record_id: created!.id, patch: { status: 'active' }, expected_revision: created!.revision, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    expect(!updated.isError, `module_record_update: ${short(updated.text, 400)}`);
    const got = await owner('module_record_get', { record_id: created!.id });
    facts.person_single_update = { asked_for_approval: /pending_approval|requires human approval/i.test(updated.text), status_now: got.json?.record?.data?.status ?? null };
    expect(got.json?.record?.data?.status === 'active', `the status is ${String(got.json?.record?.data?.status)}`);
    created!.revision = got.json.record.revision;
    return 'status evaluating -> active, read back';
  });

  let pendingAction: string | undefined;
  await check('module_record_bulk_create as a person: waits for approval and creates nothing', async () => {
    const before = (await vendorRows()).length;
    const proposed = await owner('module_record_bulk_create', { module_id: vendors!.moduleId, collection_key: 'vendors', expected_manifest_digest: vendors!.digest, idempotency_key: key(),
      rows: ['Harbour Print', 'Juniper Legal', 'Kestrel Catering'].map((name) => ({ data: { name, status: 'evaluating', category: 'services' } })) });
    const after = (await vendorRows()).length;
    facts.person_bulk_create = { status: proposed.json?.status ?? null, approval_tier: proposed.json?.approval_tier ?? null, vendors_before: before, vendors_after: after, answer: short(proposed.text, 300) };
    expect(!proposed.isError, `module_record_bulk_create: ${short(proposed.text, 400)}`);
    expect(proposed.json?.status === 'pending_approval' && after === before, `status ${String(proposed.json?.status)}; vendors ${before} -> ${after}`);
    pendingAction = proposed.json.action_id;
    return `status pending_approval; vendors stayed at ${after}`;
  });

  await fact('approval_list_and_get', async () => {
    const all = await owner('approval_list', {});
    const one = pendingAction ? await owner('approval_get', { action_id: pendingAction }) : null;
    return { approval_list: `${all.isError ? 'ERROR ' : ''}${short(all.text, 300)}`, approval_get: one ? `${one.isError ? 'ERROR ' : ''}${short(one.text, 300)}` : 'no pending action' };
  });

  await check('a rejected approval changes nothing', async () => {
    expect(pendingAction, 'no pending action to reject');
    const before = (await vendorRows()).length;
    const rejected = await owner('approval_reject', { action_id: pendingAction, reason: 'Stage 0: rejected on purpose.' });
    let how = `approval_reject with the proposing token: ${rejected.isError ? 'refused' : 'accepted'} (${short(rejected.text, 200)})`;
    facts.same_token_can_reject_its_own_proposal = !rejected.isError;
    if (rejected.isError) {
      const byHand = await call('POST', `/api/agent/actions/${pendingAction}/reject`, { ...asMira, body: { reason: 'Stage 0: rejected on purpose.' } });
      how += `; the owner's sign-in then answered ${refusal(byHand)}`;
    }
    const after = (await vendorRows()).length;
    expect(after === before, `vendors ${before} -> ${after} after the rejection; ${how}`);
    return `${how}; vendors stayed at ${after}`;
  });

  await fact('same_token_approving_its_own_bulk_create', async () => {
    const before = (await vendorRows()).length;
    const proposed = await owner('module_record_bulk_create', { module_id: vendors!.moduleId, collection_key: 'vendors', expected_manifest_digest: vendors!.digest, idempotency_key: key(),
      rows: ['Lantern Couriers', 'Marlow Signs'].map((name) => ({ data: { name, status: 'evaluating', category: 'services' } })) });
    if (typeof proposed.json?.action_id !== 'string') return { proposal: short(proposed.text, 300) };
    const approved = await owner('approval_approve', { action_id: proposed.json.action_id });
    const after = (await vendorRows()).length;
    return { approve_answer: `${approved.isError ? 'ERROR ' : ''}${short(approved.text, 300)}`, vendors_before: before, vendors_after: after,
      reading: after > before ? 'the token that proposed the bulk create approved it itself, and the records were created' : 'the same token could not make the records appear' };
  });

  await check('task links: module_record_task_link, module_record_task_links and module_record_task_unlink', async () => {
    expect(acme, 'Acme Hosting was not read');
    const task = await owner('task_create', { title: 'Call Acme Hosting about the renewal', idempotency_key: key() });
    const identifier = [task.json?.task_key, task.json?.id].find((value) => typeof value === 'string' && value.length > 0);
    expect(!task.isError && identifier, `task_create: ${short(task.text, 300)}`);
    const linked = await owner('module_record_task_link', { resource_id: acme!.resourceId, task_identifier: identifier, idempotency_key: key() });
    expect(!linked.isError && linked.json?.created === true, `module_record_task_link: ${short(linked.text, 300)}`);
    const links = await owner('module_record_task_links', { resource_id: acme!.resourceId });
    expect(!links.isError && links.json?.count === 1, `module_record_task_links: ${short(links.text, 300)}`);
    const unlinked = await owner('module_record_task_unlink', { resource_id: acme!.resourceId, task_identifier: identifier, idempotency_key: key() });
    expect(!unlinked.isError && unlinked.json?.removed === true, `module_record_task_unlink: ${short(unlinked.text, 300)}`);
    return `task ${String(identifier)} linked, listed (1) and unlinked, with no approval`;
  });

  await check('module_record_incoming and module_record_latest_related: what points at Acme Hosting', async () => {
    expect(acme, 'Acme Hosting was not read');
    const incoming = await owner('module_record_incoming', { record_id: acme!.id, collection_key: 'contracts', field_key: 'vendor_id', limit: 10 });
    expect(!incoming.isError && Array.isArray(incoming.json?.items), `module_record_incoming: ${short(incoming.text, 300)}`);
    expect(incoming.json.items.some((record: any) => record?.data?.title === 'Acme Hosting annual plan'), `the contract is not among ${incoming.json.items.length} incoming records`);
    const latest = await owner('module_record_latest_related', { record_id: acme!.id });
    expect(!latest.isError, `module_record_latest_related: ${short(latest.text, 300)}`);
    return `the contract "Acme Hosting annual plan" points at it; latest related: ${short(latest.json, 160)}`;
  });

  await check('module_record_archive as a person: the new vendor is archived', async () => {
    expect(created, 'no record was made');
    const before = (await vendorRows()).length;
    const archived = await owner('module_record_archive', { record_id: created!.id, expected_revision: created!.revision, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    const after = (await vendorRows()).length;
    facts.person_archive = { asked_for_approval: /pending_approval|requires human approval/i.test(archived.text), vendors_before: before, vendors_after: after, answer: short(archived.text, 300) };
    expect(!archived.isError, `module_record_archive: ${short(archived.text, 400)}`);
    return `vendors listed ${before} -> ${after}; ${archived.json?.archived === true ? 'archived at once, with no approval' : short(archived.text, 160)}`;
  });

  // ---------------------------------------------------------------------------------------------------------- Docs, drives and Sheets
  await check('drive_list and document_search: the owner sees the drives and finds the launch plan', async () => {
    const drives = await owner('drive_list', {});
    expect(!drives.isError && /Team/.test(drives.text) && /Finance/.test(drives.text), `drive_list: ${short(drives.text, 300)}`);
    facts.drive_list_answer = short(drives.text, 900);
    const inside = await owner('drive_list', { drive_id: ids.drive_team });
    facts.drive_list_inside_team = `${inside.isError ? 'ERROR ' : ''}${short(inside.text, 900)}`;
    const found = await owner('document_search', { query: 'Launch plan' });
    expect(!found.isError && /Launch plan/.test(found.text), `document_search: ${short(found.text, 300)}`);
    return 'three drives listed; "Launch plan" found';
  });

  await check('document_get: the launch plan comes back as Markdown with block ids', async () => {
    const got = await owner('document_get', { document_id: ids.doc_launch });
    expect(!got.isError && /Timline/.test(got.text) && /block:/.test(got.text), `document_get: ${short(got.text, 400)}`);
    return `${got.text.length} characters, with block markers`;
  });

  await check('document_create as a person: a new document in Team, at once', async () => {
    const made = await owner('document_create', { title: 'Stage 0 meeting notes', markdown: '# Stage 0 meeting notes\n\nWritten by the catalog check.', drive_id: ids.drive_team, idempotency_key: key() });
    expect(!made.isError && made.json?.created === true && typeof made.json?.document_id === 'string', `document_create: ${short(made.text, 400)}`);
    const got = await owner('document_get', { document_id: made.json.document_id });
    expect(!got.isError && /catalog check/.test(got.text), `the new document does not read back: ${short(got.text, 300)}`);
    return 'made and read back, with no approval';
  });

  await check('document_comment as a person: a comment on the launch plan', async () => {
    const made = await owner('document_comment', { document_id: ids.doc_launch, body_markdown: 'Stage 0: a comment from the catalog check.', idempotency_key: key() });
    facts.person_document_comment = short(made.text, 300);
    expect(!made.isError && made.json?.commented === true, `document_comment: ${short(made.text, 400)}`);
    return 'posted at once';
  });

  await check('document_edit as a person: a paragraph appended to the launch plan', async () => {
    const edited = await owner('document_edit', { document_id: ids.doc_launch, ops: [{ op: 'append', markdown: 'Stage 0: appended by the catalog check.' }], summary: 'Stage 0 append', idempotency_key: key() });
    const got = await owner('document_get', { document_id: ids.doc_launch });
    facts.person_document_edit = { landing: edited.json?.landing ?? null, answer: short(edited.text, 400), text_is_in_the_document: /appended by the catalog check/.test(got.text) };
    expect(!edited.isError, `document_edit: ${short(edited.text, 400)}`);
    return `landing ${String(edited.json?.landing)}; the text is ${/appended by the catalog check/.test(got.text) ? '' : 'not '}in the document`;
  });

  if (names('owner').has('sheet_read_range')) {
    await check('sheet_read_range: the Budget spreadsheet is read', async () => {
      expect(ids.sheet_budget, 'no spreadsheet was made');
      const read = await owner('sheet_read_range', { document_id: ids.sheet_budget, range: 'A1:C5' });
      expect(!read.isError, `sheet_read_range: ${short(read.text, 400)}`);
      return short(read.text, 300);
    });
    await fact('person_sheet_write', async () => {
      const wrote = await owner('sheet_write_cells', { document_id: ids.sheet_budget, summary: 'Stage 0: two cells',
        ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'Films' }, { cell: 'B1', raw: '18450' }] }], idempotency_key: key() });
      const read = await owner('sheet_read_range', { document_id: ids.sheet_budget, range: 'A1:B2' });
      return { error: wrote.isError, landing: wrote.json?.landing ?? null, waits_for_approval: /pending|suggest/i.test(wrote.text), answer: short(wrote.text, 400), read_back: short(read.text, 400) };
    });
  } else {
    facts.person_sheet_write = 'this head lists no sheet tools for a person';
  }

  // ----------------------------------------------------------------------------------------------------------------------- access edges
  await check('a guest reaches no app', async () => {
    if (!tokens.guest) return `the product issued no token to the guest (${String((facts.personal_tokens as string[]).find((note) => note.startsWith('guest')))})`;
    const answer = await tool('guest', tokens.guest, 'module_list', {});
    const seen = Array.isArray(answer.json?.modules) ? answer.json.modules.length : 0;
    facts.guest_module_list = { error: answer.isError, apps_listed: seen, answer: short(answer.text, 300) };
    expect(answer.isError || seen === 0, `the guest saw ${seen} apps`);
    return answer.isError ? `refused: ${short(answer.text, 160)}` : 'an empty list';
  });

  await check('a read-only token cannot write: module_record_create is refused and nothing is made', async () => {
    const before = (await vendorRows()).length;
    const answer = await tool('member-read-only', tokens['member-read-only'], 'module_record_create', { module_id: vendors!.moduleId, collection_key: 'vendors', data: { name: 'Should Not Exist', status: 'evaluating', category: 'software' },
      relations: {}, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    const after = (await vendorRows()).length;
    facts.read_only_write = { error: answer.isError, answer: short(answer.text, 300) };
    expect(answer.isError && after === before, `error ${String(answer.isError)}; vendors ${before} -> ${after}; ${short(answer.text, 200)}`);
    return short(answer.text, 200);
  });

  await check('a document in a drive the person is not in cannot be read or found (Tomas, Salary bands)', async () => {
    const answer = await tool('member', tokens.member, 'document_get', { document_id: ids.doc_salary });
    facts.document_not_visible = { error: answer.isError, answer: short(answer.text, 300) };
    expect(answer.isError && !/61,275/.test(answer.text), `the member read it: ${short(answer.text, 200)}`);
    const searched = await tool('member', tokens.member, 'document_search', { query: 'Salary bands' });
    expect(!/61,275/.test(searched.text) && !searched.text.includes(ids.doc_salary), `the member's search shows it: ${short(searched.text, 200)}`);
    const open = await tool('member', tokens.member, 'document_get', { document_id: ids.doc_launch });
    facts.member_reads_open_drive_document = !open.isError;
    return short(answer.text, 200);
  });

  await check('a made-up record id is refused plainly', async () => {
    const answer = await owner('module_record_get', { record_id: randomUUID() });
    facts.made_up_record = { error: answer.isError, answer: short(answer.text, 300) };
    expect(answer.isError, `it answered: ${short(answer.text, 200)}`);
    return short(answer.text, 200);
  });
  facts.disabled_app = 'not covered in stage 0: module_list reports "enabled" per app; how a workspace switches one off is still to be read';
}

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
  checks.push({ name: 'no sign-in or MCP token is in the output', pass: leaked.length === 0, ...(leaked.length ? { detail: `${leaked.length} file(s): ${leaked.join(', ')}` } : {}) });
}

await main().catch((error) => {
  checks.push({ name: 'the stage 0 script ran to its end', pass: false, detail: short(error instanceof Error ? error.stack ?? error.message : error, 900) });
});
const write = () => writeFileSync(join(OUT, 'summary.json'), JSON.stringify({
  stage: 'catalog', at: new Date().toISOString(), commit: process.env.GITHUB_SHA ?? null, ref: process.env.GITHUB_REF_NAME ?? null,
  passed: checks.filter((entry) => entry.pass).length, failed: checks.filter((entry) => !entry.pass).length, checks, facts,
  limits: ['No model was called in this stage.', 'Claude not tested: no key.', 'OAuth sign-in to the MCP endpoint is not exercised; a personal token is used.'],
}, null, 2));
write();
tokenScan();
write();
const failed = checks.filter((entry) => !entry.pass).length;
console.log(`${checks.length - failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
