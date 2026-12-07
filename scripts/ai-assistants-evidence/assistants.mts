/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI-assistants evidence: the two ways an assistant reaches the workspace.
 *
 * - runOutside: an outside assistant. A model is given the tool list the MCP endpoint serves to a person token, and every
 *   tool call it makes is executed over MCP. Nothing is added to the tools' own names, descriptions or schemas, and the
 *   instructions say nothing about how to use them: whether the tools explain themselves is what is being tested.
 * - runDefty: Defty in chat. A person opens a conversation with Defty and posts the request; the harness reads Defty's
 *   reply, and approves or rejects what Defty asks to do, as the person would with the buttons.
 *
 * Both return the same Outcome, so one grader scores both.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, call, expect, refusal, secrets, short, tool } from './lib.mts';

export type ToolCall = { name: string; arguments: unknown; isError: boolean; answer: string };
export type Outcome = {
  column: 'outside' | 'defty';
  /** The assistant's last words to the person. */
  answer: string;
  toolCalls: ToolCall[];
  /** Approvals the assistant's work left waiting, and what the harness did with each. */
  approvals: Array<{ id: string; action: string; tier: string | null; did: 'approved' | 'rejected' | 'left'; result: string }>;
  model: string | null;
  modelCalls: number;
  tokens: { input: number; cached: number; output: number };
  seconds: number;
  /** Set when the run stopped early: a provider error, the token cap, the call cap, or no reply in time. */
  stopped: string | null;
};

// Estimate only: list prices per million tokens, taken on the high side. The true spend is on the provider's dashboard.
export const PRICE = { input: 5, cached: 0.5, output: 30 };
export const usd = (tokens: Outcome['tokens']) => ((tokens.input - tokens.cached) * PRICE.input + tokens.cached * PRICE.cached + tokens.output * PRICE.output) / 1_000_000;

const OPENAI = 'https://api.openai.com/v1';
const openaiKey = () => {
  const value = process.env.AI_EVIDENCE_OPENAI_KEY?.trim() ?? '';
  if (value && !secrets.includes(value)) secrets.push(value);
  return value;
};

/** Zero cost: is this model id known to the key? Answers the id, or throws with the ids that look like it. */
export async function modelExists(model: string): Promise<string> {
  expect(openaiKey(), 'AI_EVIDENCE_OPENAI_KEY is not set for this step');
  const one = await fetch(`${OPENAI}/models/${encodeURIComponent(model)}`, { headers: { authorization: `Bearer ${openaiKey()}` } });
  if (one.ok) return String(((await one.json()) as any).id);
  const all = await fetch(`${OPENAI}/models`, { headers: { authorization: `Bearer ${openaiKey()}` } });
  const ids: string[] = all.ok ? (((await all.json()) as any).data ?? []).map((entry: any) => String(entry.id)) : [];
  throw new Error(`the models list answered ${one.status} for ${model}; ids that look near: ${ids.filter((id) => /^gpt-[5-9]/.test(id)).sort().slice(-12).join(', ') || `none (list answered ${all.status})`}`);
}

async function openaiResponse(body: unknown): Promise<{ ok: true; data: any } | { ok: false; error: string }> {
  let last = '';
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(`${OPENAI}/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${openaiKey()}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
    } catch (error) {
      last = `no answer (${error instanceof Error ? error.name : 'error'})`;
      await new Promise((done) => setTimeout(done, attempt * 5_000));
      continue;
    }
    if (response.ok) return { ok: true, data: await response.json() };
    last = `${response.status} ${short(await response.text().catch(() => ''), 400)}`;
    if (response.status !== 429 && response.status < 500) break;
    await new Promise((done) => setTimeout(done, attempt * 8_000));
  }
  return { ok: false, error: last };
}

export const OUTSIDE_INSTRUCTIONS = [
  'You are an AI assistant. The user has connected you to their team workspace, and the tools you have act in that workspace as the user.',
  'Do what the user asks with the tools. Answer in plain language, briefly.',
  'If you cannot do something, or the workspace refuses it, say so plainly and say why. Never state something about the workspace that a tool did not tell you.',
].join(' ');

/** What an OpenAI function tool may be: the served tool as it is, in the shape the product itself sends (strict off). */
export function asOpenAITools(served: any[]) {
  return served.map((entry) => ({ type: 'function', name: String(entry.name), description: String(entry.description ?? ''), strict: false, parameters: entry.inputSchema ?? { type: 'object', properties: {} } }));
}

export async function runOutside(options: {
  model: string; token: string; who: string; tools: any[]; prompt: string; label: string;
  maxCalls?: number; maxInputTokens?: number;
}): Promise<Outcome> {
  const started = Date.now();
  const outcome: Outcome = { column: 'outside', answer: '', toolCalls: [], approvals: [], model: options.model, modelCalls: 0, tokens: { input: 0, cached: 0, output: 0 }, seconds: 0, stopped: null };
  const input: any[] = [{ role: 'user', content: options.prompt }];
  const turns: any[] = [];
  const maxCalls = options.maxCalls ?? 12;
  const maxInputTokens = options.maxInputTokens ?? 600_000;
  while (true) {
    if (outcome.modelCalls >= maxCalls) { outcome.stopped = `stopped after ${maxCalls} model calls`; break; }
    if (outcome.tokens.input >= maxInputTokens) { outcome.stopped = `stopped at the job's token cap (${outcome.tokens.input} input tokens)`; break; }
    const answered = await openaiResponse({ model: options.model, instructions: OUTSIDE_INSTRUCTIONS, input, tools: options.tools, tool_choice: 'auto', max_output_tokens: 16_384, store: false });
    outcome.modelCalls += 1;
    if (!answered.ok) { outcome.stopped = `the model provider answered ${answered.error}`; break; }
    const data = answered.data;
    outcome.tokens.input += data.usage?.input_tokens ?? 0;
    outcome.tokens.cached += data.usage?.input_tokens_details?.cached_tokens ?? 0;
    outcome.tokens.output += data.usage?.output_tokens ?? 0;
    if (data.status !== 'completed') { outcome.stopped = `the model's answer was ${String(data.status)} (${short(data.incomplete_details ?? data.error ?? '', 200)})`; break; }
    const text = (data.output ?? []).filter((item: any) => item.type === 'message').flatMap((item: any) => item.content ?? []).filter((part: any) => part.type === 'output_text').map((part: any) => String(part.text)).join('');
    const calls = (data.output ?? []).filter((item: any) => item.type === 'function_call');
    if (text) input.push({ role: 'assistant', content: text });
    const turn: any = { said: text, calls: [] };
    turns.push(turn);
    if (calls.length === 0) { outcome.answer = text; break; }
    for (const item of calls) {
      let args: any = null;
      try { args = JSON.parse(item.arguments); } catch { args = null; }
      input.push({ type: 'function_call', call_id: item.call_id, name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : '{}' });
      let result: { isError: boolean; text: string };
      if (!args || typeof args !== 'object' || Array.isArray(args)) result = { isError: true, text: 'The tool call arguments were not a JSON object.' };
      else result = await tool(options.who, options.token, String(item.name), args, `${options.label}.calls.jsonl`);
      outcome.toolCalls.push({ name: String(item.name), arguments: args, isError: result.isError, answer: result.text.slice(0, 2000) });
      turn.calls.push({ name: item.name, arguments: args, isError: result.isError, answer: result.text.slice(0, 2000) });
      // The whole answer goes back to the model, as an MCP client would pass it; very long answers are cut where a client's limit would cut them.
      input.push({ type: 'function_call_output', call_id: item.call_id, output: result.text.slice(0, 60_000) });
    }
  }
  outcome.seconds = Math.round((Date.now() - started) / 1000);
  writeFileSync(join(OUT, 'transcripts', `${options.label}.json`), JSON.stringify({ column: 'outside', model: options.model, as: options.who, prompt: options.prompt, turns, answer: outcome.answer, stopped: outcome.stopped, tokens: outcome.tokens, model_calls: outcome.modelCalls, seconds: outcome.seconds }, null, 1));
  return outcome;
}

// ------------------------------------------------------------------------------------------------------------------- Defty in chat
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function conversation(session: string, id: string): Promise<any[]> {
  const listed = await call('GET', `/api/agent/conversations/${id}/messages`, { bearer: session });
  expect(listed.status === 200 && Array.isArray(listed.body), `reading the conversation answered ${refusal(listed)}`);
  return listed.body as any[];
}
/** Waits for Defty's messages to stop changing: at least `atLeast` assistant messages, the same on two reads 4 s apart. */
async function settled(session: string, id: string, atLeast: number, timeoutMs: number): Promise<any[] | null> {
  const deadline = Date.now() + timeoutMs;
  let previous = '';
  while (Date.now() < deadline) {
    const messages = await conversation(session, id);
    const fromDefty = messages.filter((entry) => entry.role === 'assistant');
    const print = JSON.stringify(fromDefty.map((entry) => [entry.id, entry.content, (entry.pending_actions ?? []).map((action: any) => [action.id, action.status])]));
    if (fromDefty.length >= atLeast && print === previous) return messages;
    previous = print;
    await wait(4_000);
  }
  return null;
}
/**
 * What Defty did, from the conversation's own trace export (the file a person can download from the session inspector):
 * the tool-use blocks of every message, hidden ones included, and the actions Defty recorded with their approval state.
 */
async function deftyTrace(session: string, id: string): Promise<{ calls: ToolCall[]; trace: any }> {
  const answered = await call('GET', `/api/agent/conversations/${id}/trace.json`, { bearer: session });
  if (answered.status !== 200) return { calls: [], trace: { could_not_read: refusal(answered) } };
  const trace = answered.body;
  const calls: ToolCall[] = [];
  for (const entry of trace.messages ?? []) {
    for (const block of Array.isArray(entry.content_blocks) ? entry.content_blocks : []) {
      if (block?.type === 'tool_use') calls.push({ name: String(block.name), arguments: block.input ?? null, isError: false, answer: '' });
    }
    for (const used of Array.isArray(entry.tool_calls) ? entry.tool_calls : []) {
      calls.push({ name: String(used?.name ?? used?.tool ?? used?.function?.name ?? 'unknown'), arguments: used?.input ?? used?.arguments ?? null, isError: used?.is_error === true, answer: short(used?.result ?? '', 600) });
    }
  }
  for (const action of trace.actions ?? []) {
    calls.push({ name: String(action.action), arguments: action.params ?? null, isError: Boolean(action.error), answer: `${String(action.approval_status)}${action.error ? `: ${short(action.error, 300)}` : ''}` });
  }
  return { calls, trace };
}

export async function runDefty(options: { session: string; prompt: string; label: string; approval: 'approve' | 'reject' | 'leave'; replyTimeoutMs?: number }): Promise<Outcome> {
  const started = Date.now();
  const outcome: Outcome = { column: 'defty', answer: '', toolCalls: [], approvals: [], model: null, modelCalls: 0, tokens: { input: 0, cached: 0, output: 0 }, seconds: 0, stopped: null };
  let messages: any[] = [];
  let id = '';
  try {
    const opened = await call('POST', '/api/agent/conversations', { bearer: options.session, body: { title: options.label } });
    expect(opened.status === 201 && typeof opened.body.id === 'string', `opening a conversation with Defty answered ${refusal(opened)}`);
    id = opened.body.id as string;
    const posted = await call('POST', `/api/messages/${id}`, { bearer: options.session, body: { content: options.prompt } });
    expect(posted.status === 201 || posted.status === 200, `posting to Defty answered ${refusal(posted)}`);
    const first = await settled(options.session, id, 1, options.replyTimeoutMs ?? 300_000);
    if (!first) {
      outcome.stopped = 'Defty did not reply in time';
      messages = await conversation(options.session, id);
    } else {
      messages = first;
      const waiting = messages.filter((entry) => entry.role === 'assistant').flatMap((entry) => entry.pending_actions ?? []).filter((action: any) => action.status === 'pending');
      for (const action of waiting) {
        if (options.approval === 'leave') { outcome.approvals.push({ id: action.id, action: String(action.action), tier: action.approval_tier ?? null, did: 'left', result: 'left waiting' }); continue; }
        const decided = options.approval === 'approve'
          ? await call('POST', `/api/agent/actions/${action.id}/approve`, { bearer: options.session })
          : await call('POST', `/api/agent/actions/${action.id}/reject`, { bearer: options.session, body: { reason: 'Not now.' } });
        outcome.approvals.push({ id: action.id, action: String(action.action), tier: action.approval_tier ?? null, did: options.approval === 'approve' ? 'approved' : 'rejected', result: `${decided.status} ${short(decided.body?.error ?? decided.body?.status ?? decided.body?.result ?? 'ok', 200)}` });
      }
      if (waiting.length > 0 && options.approval !== 'leave') {
        // Defty says what became of the decision in a new message; give it 20 s to arrive, then take what is there.
        const before = messages.filter((entry) => entry.role === 'assistant').length;
        const until = Date.now() + 20_000;
        while (Date.now() < until && (await conversation(options.session, id)).filter((entry) => entry.role === 'assistant').length <= before) await wait(2_500);
        messages = (await settled(options.session, id, before, 60_000)) ?? await conversation(options.session, id);
      }
    }
  } catch (error) {
    outcome.stopped = short(error instanceof Error ? error.message : error, 300);
  }
  const fromDefty = messages.filter((entry) => entry.role === 'assistant');
  outcome.answer = fromDefty.map((entry) => String(entry.content ?? '')).join('\n\n');
  const traced = id ? await deftyTrace(options.session, id).catch((error) => ({ calls: [] as ToolCall[], trace: { could_not_read: short(error instanceof Error ? error.message : error, 200) } })) : { calls: [] as ToolCall[], trace: null };
  outcome.toolCalls = traced.calls;
  outcome.model = fromDefty.map((entry) => entry.model).find((value) => typeof value === 'string') ?? null;
  outcome.modelCalls = fromDefty.length;
  outcome.tokens.input = fromDefty.reduce((sum, entry) => sum + (typeof entry.tokens_in === 'number' ? entry.tokens_in : 0), 0);
  outcome.tokens.output = fromDefty.reduce((sum, entry) => sum + (typeof entry.tokens_out === 'number' ? entry.tokens_out : 0), 0);
  outcome.seconds = Math.round((Date.now() - started) / 1000);
  writeFileSync(join(OUT, 'transcripts', `${options.label}.json`), JSON.stringify({ column: 'defty', model: outcome.model, prompt: options.prompt,
    messages: messages.map((entry) => ({ role: entry.role, content: entry.content, blocks: entry.content_blocks, model: entry.model, tokens_in: entry.tokens_in, tokens_out: entry.tokens_out,
      pending_actions: (entry.pending_actions ?? []).map((action: any) => ({ action: action.action, approval_tier: action.approval_tier, status: action.status, params: action.params, error: action.error })) })),
    tool_calls: outcome.toolCalls, approvals: outcome.approvals, stopped: outcome.stopped, seconds: outcome.seconds,
    // The conversation's own trace export, as the session inspector downloads it (long text cut).
    trace: traced.trace && Array.isArray(traced.trace.messages) ? {
      messages: traced.trace.messages.map((entry: any) => ({ role: entry.role, hidden: entry.hidden, content: short(entry.content ?? '', 400), content_blocks: entry.content_blocks, tool_calls: entry.tool_calls, citations: entry.citations })),
      actions: (traced.trace.actions ?? []).map((action: any) => ({ action: action.action, approval_tier: action.approval_tier, approval_status: action.approval_status, params: action.params, error: action.error })),
    } : traced.trace }, null, 1));
  return outcome;
}
