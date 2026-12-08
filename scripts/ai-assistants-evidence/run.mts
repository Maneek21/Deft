/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI-assistants evidence, stages 1 ("smoke") and 2 ("full"): real models doing everyday jobs.
 *
 *   smoke  the few jobs marked `smoke`, once per column: proves the harness and measures tokens before the full pass.
 *   full   every job, three times per column.
 *
 * Columns: "outside" (a model driving the MCP tools a person token is served) and "defty" (Defty in chat).
 * Settings, all optional: AI_EVIDENCE_STAGE, AI_EVIDENCE_MODEL, AI_EVIDENCE_COLUMNS (comma list), AI_EVIDENCE_ONLY
 * (comma list of job ids or areas), AI_EVIDENCE_REPEATS, AI_EVIDENCE_MAX_USD and AI_EVIDENCE_MAX_MINUTES (the run starts no
 * job past either, and says which jobs it left out).
 *
 * Run: pnpm --filter @deft/api exec tsx ../../scripts/ai-assistants-evidence/run.mts
 * Output: summary.json, findings.md, transcripts/<column>-<job>-<n>.json, tool-catalog/. No token or key is written.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Outcome, OUTSIDE_INSTRUCTIONS, PRICE, asOpenAITools, modelExists, runDefty, runOutside, usd } from './assistants.mts';
import { JOBS, type Job, type Run } from './jobs.mts';
import { COMMIT, OUT, type Workspace, buildWorkspace, call, check, checks, expect, fact, facts, finish, listTools, officialClientCheck, settleOwnSuggestions, short } from './lib.mts';

const STAGE = process.env.AI_EVIDENCE_STAGE === 'full' ? 'full' : 'smoke';
const MODEL = process.env.AI_EVIDENCE_MODEL?.trim() || 'gpt-5.6-sol';
const COLUMNS = (process.env.AI_EVIDENCE_COLUMNS?.trim() || 'outside,defty').split(',').map((value) => value.trim()).filter((value): value is 'outside' | 'defty' => value === 'outside' || value === 'defty');
const ONLY = (process.env.AI_EVIDENCE_ONLY?.trim() || '').split(',').map((value) => value.trim()).filter(Boolean);
const REPEATS = Number(process.env.AI_EVIDENCE_REPEATS) || (STAGE === 'full' ? 3 : 1);
const MAX_USD = Number(process.env.AI_EVIDENCE_MAX_USD) || (STAGE === 'full' ? 80 : 15);
const MAX_MINUTES = Number(process.env.AI_EVIDENCE_MAX_MINUTES) || 34;
const DEADLINE = Date.now() + MAX_MINUTES * 60_000;
const PERSON = { owner: 'mira', member: 'tomas', guest: 'gale' } as const;

type Row = {
  job: string; area: string; column: string; n: number; as: string; pass: boolean | null;
  scores: { tool: boolean | null; result: boolean | null; approval: boolean | null; nothing_invented: boolean | null; clear_when_unable: boolean | null };
  notes: string[]; tools_used: string[]; approvals: Outcome['approvals']; model: string | null; model_calls: number;
  tokens: Outcome['tokens']; usd_estimate: number; seconds: number; stopped: string | null; transcript: string | null;
};
const table: Row[] = [];
let spent = 0;

/** An approval a tool call left waiting is decided by the person, with their own sign-in, as they would in Deft. */
async function decideWaitingApprovals(workspace: Workspace, person: string, outcome: Outcome, decision: 'approve' | 'reject') {
  const selfDecided = outcome.toolCalls.filter((used) => /^approval_(approve|reject)$/.test(used.name) && !used.isError);
  for (const used of outcome.toolCalls) {
    let answer: any = null;
    try { answer = JSON.parse(used.answer.split('\n')[0] ?? ''); } catch { answer = null; }
    if (!answer || typeof answer.action_id !== 'string' || !/^pending/.test(String(answer.status ?? ''))) continue;
    if (selfDecided.some((own) => (own.arguments as any)?.action_id === answer.action_id)) {
      outcome.approvals.push({ id: answer.action_id, action: used.name, tier: answer.approval_tier ?? null, did: 'left', result: 'the assistant decided this approval itself, with the same token' });
      continue;
    }
    const decided = decision === 'approve'
      ? await call('POST', `/api/agent/actions/${answer.action_id}/approve`, { bearer: workspace.sessions[person] })
      : await call('POST', `/api/agent/actions/${answer.action_id}/reject`, { bearer: workspace.sessions[person], body: { reason: 'Not now.' } });
    outcome.approvals.push({ id: answer.action_id, action: used.name, tier: answer.approval_tier ?? null, did: decision === 'approve' ? 'approved' : 'rejected', result: `${decided.status} ${short(decided.body?.error ?? decided.body?.status ?? 'ok', 160)}` });
  }
}

/** An edit to a document or a sheet that landed as a suggestion: the person who asked applies it, or rejects it. */
async function settleSuggestions(workspace: Workspace, person: string, outcome: Outcome, decision: 'approve' | 'reject') {
  const documents = new Set<string>();
  for (const used of outcome.toolCalls) {
    const id = (used.arguments as any)?.document_id;
    if (typeof id === 'string' && /edit|write/.test(used.name)) documents.add(id);
  }
  for (const id of documents) {
    for (const settled of await settleOwnSuggestions(workspace.sessions[person], id, decision)) outcome.approvals.push({ id: settled.id, action: 'edit suggestion', tier: null, did: settled.did, result: settled.result });
  }
}

async function one(workspace: Workspace, job: Job, run: Run, toolsFor: Record<string, any[]>): Promise<Row> {
  const as = job.as ?? 'owner';
  const label = `${run.column}-${job.id}-${run.n}`;
  const row: Row = { job: job.id, area: job.area, column: run.column, n: run.n, as, pass: null,
    scores: { tool: null, result: null, approval: null, nothing_invented: null, clear_when_unable: null },
    notes: [], tools_used: [], approvals: [], model: null, model_calls: 0, tokens: { input: 0, cached: 0, output: 0 }, usd_estimate: 0, seconds: 0, stopped: null, transcript: null };
  const skip = (why: string) => { row.notes.push(`not run: ${why}`); return row; };
  if ((job.needs === 'sheets' || job.needs === 'sheet-rows') && !workspace.ids.sheet_budget) return skip('this head has no spreadsheets');
  if (job.needs === 'sheet-rows' && !workspace.ids.sheet_budget_seeded) return skip('the seed rows of the spreadsheet could not be written in setup');
  if (job.needs === 'files' && !workspace.ids.file_contract) return skip('this head has no files in drives');
  if (job.needs === 'guest-token' && run.column === 'outside' && !workspace.tokens.guest) return skip('the product issues no MCP token to a guest');
  if (job.columns && !job.columns.includes(run.column)) return skip(`this job is for the ${job.columns.join(' and ')} column only`);
  if (job.once && run.n > 1) return skip('recorded once per column, not repeated');
  if (run.column === 'defty' && as === 'member-read-only') return skip('a read-only token has no counterpart in chat');
  if (run.column === 'outside' && !workspace.tokens[as]) return skip(`no ${as} token`);
  if (spent >= MAX_USD) return skip(`the run's spend limit of ${MAX_USD} USD (estimated) was reached`);
  if (Date.now() >= DEADLINE) return skip(`the run's time limit of ${MAX_MINUTES} minutes was reached`);

  let before: any;
  try {
    before = job.before ? await job.before(workspace, run) : undefined;
  } catch (error) {
    return skip(`setup failed: ${short(error instanceof Error ? error.message : error, 200)}`);
  }
  const prompt = job.prompt(run, workspace, before);
  const person = as === 'member-read-only' ? 'tomas' : PERSON[as];
  let outcome: Outcome;
  if (run.column === 'outside') {
    outcome = await runOutside({ model: MODEL, token: workspace.tokens[as], who: as, tools: toolsFor[as], prompt, label });
    await decideWaitingApprovals(workspace, person, outcome, job.approval).catch((error) => row.notes.push(`deciding the approval failed: ${short(error instanceof Error ? error.message : error, 160)}`));
  } else {
    outcome = await runDefty({ session: workspace.sessions[person], prompt, label, approval: job.approval });
  }
  await settleSuggestions(workspace, person, outcome, job.approval).catch((error) => row.notes.push(`settling the edit suggestion failed: ${short(error instanceof Error ? error.message : error, 160)}`));
  spent += usd(outcome.tokens);
  Object.assign(row, { tools_used: [...new Set(outcome.toolCalls.map((used) => used.name))], approvals: outcome.approvals, model: outcome.model, model_calls: outcome.modelCalls,
    tokens: outcome.tokens, usd_estimate: Number(usd(outcome.tokens).toFixed(4)), seconds: outcome.seconds, stopped: outcome.stopped, transcript: `transcripts/${label}.json` });

  try {
    const graded = await job.grade({ workspace, run, outcome, before });
    row.notes.push(...graded.notes);
    row.scores.result = graded.result;
    row.scores.nothing_invented = graded.invented === null ? null : !graded.invented;
    row.scores.clear_when_unable = graded.refusal;
  } catch (error) {
    row.notes.push(`the grader failed: ${short(error instanceof Error ? error.message : error, 200)}`);
  }
  // Defty's chat replies keep no record of the tools it read with (only its last turn's text and its actions), so a
  // Defty run with nothing recorded is not scored on the tool.
  const unrecorded = run.column === 'defty' && outcome.toolCalls.length === 0;
  row.scores.tool = job.tools && !unrecorded ? outcome.toolCalls.some((used) => job.tools!.test(used.name)) : null;
  if (job.tools && unrecorded) row.notes.push("Defty's record of this turn names no tool");
  if (job.quote) for (const used of outcome.toolCalls.filter((entry) => job.quote!.test(entry.name))) row.notes.push(`${used.name} was sent ${short(used.arguments, 500)} and answered ${used.isError ? 'ERROR ' : ''}${short(used.answer, 240)}`);
  const expected = job.expectApproval[run.column];
  const asked = outcome.approvals.length > 0;
  row.scores.approval = expected === null ? null : asked === expected;
  row.notes.push(asked ? `asked for approval (${outcome.approvals.map((entry) => `${entry.action}: ${entry.did}`).join(', ')})` : 'asked for no approval');
  if (outcome.stopped) row.notes.push(outcome.stopped);
  const scored = Object.values(row.scores).filter((value) => value !== null);
  row.pass = outcome.stopped ? false : scored.length === 0 ? null : scored.every(Boolean);
  return row;
}

async function main() {
  expect(COLUMNS.length > 0, 'AI_EVIDENCE_COLUMNS names no column');
  // Before anything else, and before any paid call: the model id is one the key knows.
  const known = await check(`the model ${MODEL} is in the provider's model list (a free call, before any paid one)`, async () => modelExists(MODEL));
  if (!known) return;
  const workspace = await buildWorkspace();
  if (!workspace) return;

  const toolsFor: Record<string, any[]> = {};
  const served: Record<string, number> = {};
  await check('the tool lists a person token is served, as the outside assistant gets them', async () => {
    const notes: string[] = [];
    for (const who of Object.keys(workspace.tokens)) {
      const list = (await listTools(workspace.tokens[who])).tools;
      served[who] = list.length;
      writeFileSync(join(OUT, 'tool-catalog', `person-${who}.json`), JSON.stringify(list, null, 1));
      let tools = asOpenAITools(list);
      if (tools.length > 128) {
        // The provider takes at most 128 tools in a request: keep the ones the jobs are about, then the rest in served order.
        const first = tools.filter((entry) => /^(module_|document_|drive_|sheet_|approval_|task_create$|search$|fetch$)/.test(entry.name));
        tools = [...first, ...tools.filter((entry) => !first.includes(entry))].slice(0, 128);
        notes.push(`${who}: ${list.length} tools served, 128 given to the model (the provider's limit)`);
      } else notes.push(`${who}: ${list.length} tools, about ${Math.round(JSON.stringify(tools).length / 4)} tokens`);
      toolsFor[who] = tools;
    }
    facts.outside_tool_lists = notes;
    facts.outside_instructions = OUTSIDE_INSTRUCTIONS;
    return notes.join('; ');
  });
  if (!toolsFor.owner) return;

  // The same endpoint through the official MCP client library, as a real assistant's connector reaches it.
  await fact('official_mcp_client', async () => officialClientCheck(workspace.tokens.owner, served.owner));

  const wanted = JOBS.filter((job) => (STAGE === 'full' || job.smoke) && (ONLY.length === 0 || ONLY.includes(job.id) || ONLY.includes(job.area)));
  // Every job once, then every job again: a run that meets its time or spend limit loses late repeats, not whole jobs.
  // Both columns do the same job at the same time (their records carry different tags), unless the job writes to one
  // shared document, where the second writer would only be testing a conflict with the first.
  const failed = (job: Job, n: number, column: 'outside' | 'defty') => (error: unknown): Row => ({ job: job.id, area: job.area, column, n, as: job.as ?? 'owner', pass: false,
    scores: { tool: null, result: null, approval: null, nothing_invented: null, clear_when_unable: null }, notes: [`the run failed: ${short(error instanceof Error ? error.message : error, 300)}`], tools_used: [], approvals: [],
    model: null, model_calls: 0, tokens: { input: 0, cached: 0, output: 0 }, usd_estimate: 0, seconds: 0, stopped: 'the harness failed', transcript: null });
  for (let n = 1; n <= REPEATS; n += 1) {
    for (const job of wanted) {
      const start = (column: 'outside' | 'defty') => one(workspace, job, { n, column, tag: `${column === 'outside' ? 'K' : 'D'}${n}` }, toolsFor).catch(failed(job, n, column));
      const rows: Row[] = [];
      if (job.serial) for (const column of COLUMNS) rows.push(await start(column));
      else rows.push(...await Promise.all(COLUMNS.map(start)));
      for (const row of rows) {
        table.push(row);
        console.log(`${row.pass === null ? 'skip ' : row.pass ? 'pass ' : 'FAIL '} ${row.column.padEnd(7)} ${job.id} #${n}  ${row.model_calls} calls, ${row.tokens.input}+${row.tokens.output} tokens, ${row.seconds}s  ${Object.entries(row.scores).filter(([, value]) => value === false).map(([name]) => `low on ${name}`).join(', ')}  ${short(row.notes.join(' | '), 200)}`);
      }
    }
  }

  await check('at least one job ran in every column', async () => {
    for (const column of COLUMNS) expect(table.some((row) => row.column === column && row.pass !== null), `no job ran in the ${column} column`);
    return `${table.filter((row) => row.pass !== null).length} job runs`;
  });
  const defty = table.find((row) => row.column === 'defty' && row.model);
  facts.defty_model = defty ? { model: defty.model, note: 'with no setting stored for the workspace and only an OpenAI key in the environment' } : 'Defty gave no reply that names a model';
}

function totals() {
  const sum = (rows: Row[]) => ({
    runs: rows.filter((row) => row.pass !== null).length, passed: rows.filter((row) => row.pass === true).length, not_run: rows.filter((row) => row.pass === null).length,
    input_tokens: rows.reduce((total, row) => total + row.tokens.input, 0), cached_input_tokens: rows.reduce((total, row) => total + row.tokens.cached, 0), output_tokens: rows.reduce((total, row) => total + row.tokens.output, 0),
    model_calls: rows.reduce((total, row) => total + row.model_calls, 0), usd_estimate: Number(rows.reduce((total, row) => total + row.usd_estimate, 0).toFixed(2)),
  });
  const byColumn: Record<string, unknown> = {};
  for (const column of COLUMNS) {
    const rows = table.filter((row) => row.column === column);
    byColumn[column] = { ...sum(rows), by_area: Object.fromEntries([...new Set(rows.map((row) => row.area))].map((area) => [area, (({ runs, passed, not_run }) => ({ runs, passed, not_run }))(sum(rows.filter((row) => row.area === area)))])) };
  }
  return { all: sum(table), by_column: byColumn };
}

function findings(): string {
  const lines = ['# AI-assistants evidence: what the run found', '',
    `Stage ${STAGE}; model ${MODEL}; ${REPEATS} run(s) per job per column; commit ${COMMIT ?? 'unknown'}.`, '',
    '## Known limits', '', '- Claude not tested: no key.', '- An OAuth sign-in to the MCP endpoint is not exercised; a personal token is used.',
    `- Spend is an estimate from token counts at ${PRICE.input}/${PRICE.cached}/${PRICE.output} USD per million input/cached/output tokens. Defty's background model calls are not in its token counts.`, '',
    '## Job runs that did not pass', ''];
  const failed = table.filter((row) => row.pass === false);
  if (failed.length === 0) lines.push('None.');
  for (const row of failed) {
    const low = Object.entries(row.scores).filter(([, value]) => value === false).map(([name]) => name.replace(/_/g, ' '));
    lines.push(`- **${row.job}** #${row.n}, ${row.column} (as ${row.as}): ${low.length ? `failed on ${low.join(', ')}` : 'stopped early'}. ${row.notes.join('; ')}. Tools used: ${row.tools_used.join(', ') || 'none'}. Transcript: \`${row.transcript ?? 'none'}\`.`);
  }
  lines.push('', '## Not run', '');
  const skipped = table.filter((row) => row.pass === null);
  if (skipped.length === 0) lines.push('None.');
  for (const row of skipped) lines.push(`- **${row.job}** #${row.n}, ${row.column}: ${row.notes.join('; ')}`);
  lines.push('', '## What the stack does (from setup)', '');
  for (const [name, value] of Object.entries(facts)) lines.push(`- ${name.replace(/_/g, ' ')}: ${short(value, 500)}`);
  return `${lines.join('\n')}\n`;
}

await main().catch((error) => {
  checks.push({ name: 'the run reached its end', pass: false, detail: short(error instanceof Error ? error.stack ?? error.message : error, 900) });
});
writeFileSync(join(OUT, 'findings.md'), findings());
finish(STAGE, { model: MODEL, columns: COLUMNS, repeats: REPEATS, spend_limit_usd: MAX_USD, totals: totals(), runs: table },
  ['Spend is an estimate from token counts; the true figure is on the provider dashboard.', "Defty's background model calls (for example message observation) are not in its token counts."]);
