/**
 * Provider-agnostic agent reasoning primitive.
 *
 * Defty's reasoning loops (agent-runner.ts, agent-stream-loop.ts) were written
 * against the Anthropic SDK — Anthropic-shaped `messages`, `tools`, and
 * `tool_use`/`tool_result` content blocks. This module exposes one function,
 * `createAgentMessage`, that accepts that same Anthropic shape but dispatches
 * to whichever provider the org pinned for the `reason` task and returns a
 * normalized Anthropic-shaped response. That lets the loops stay unchanged in
 * their data model while gaining OpenAI / OpenRouter / Ollama support.
 *
 * Both loops use the NON-streaming `messages.create` (they fake-stream the
 * returned text word-by-word), so this primitive is non-streaming too — no SSE
 * delta handling required.
 *
 * Translation responsibilities for non-Anthropic providers:
 *   - request: Anthropic system+messages+tools → OpenAI/Ollama chat shape
 *   - response: OpenAI/Ollama choice → Anthropic content blocks (text + tool_use)
 *   - prompt caching (cache_control) is Anthropic-only and applied here, so
 *     callers pass a plain `system` string + plain `tools`.
 */
import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type { ResolvedReasonProvider } from './org-ai-config.js';
import { anthropicClientAddress, isCustomAiProviderAddress, requireAiProviderAddress } from './ai-provider-address.js';
import { anthropicCallFields, modelForCall } from './anthropic-model.js';
import { assertNotPaused } from './paused-start.js';
import { AiProviderError } from './ai-provider-error.js';

export type AgentMessageResult = {
  content: Anthropic.ContentBlock[];
  stop_reason: string | null;
  usage: { input_tokens: number; output_tokens: number; cache_read?: number; cache_write?: number };
  /** Calls whose details could not be read, by id. Their input is empty here: they are not carried out. */
  unreadable_calls?: string[];
  /** The model the request was sent to, after any retired-id remap (see modelForCall). */
  model: string;
  /** With `writing` only: the tokens as the provider said them, null where it did not. */
  tokens?: { in: number | null; out: number | null };
};

/** One provider adapter's reply; createAgentMessage adds the model it called. */
type ProviderAgentResult = Omit<AgentMessageResult, 'model'>;

export type CreateAgentMessageParams = {
  resolved: ResolvedReasonProvider;
  system: string;
  /**
   * The start of `system` that stays the same between turns. The Anthropic
   * cache marker goes at its end, so what follows (the current time) does not
   * keep it from being reused. Without it the marker covers all of `system`.
   */
  stableSystem?: string;
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  maxTokens: number;
  /** Optional per-call reasoning effort override (e.g. 'low' for implicit followed turns). */
  reasoningEffortOverride?: 'none' | 'low' | 'medium' | 'high';
  /** Chat sorting disables reasoning and needs no extra reasoning tokens. */
  useExactOutputLimit?: boolean;
  abortSignal?: AbortSignal;
  /** Trusted private-turn opt-in; ordinary callers retain existing transport. */
  privateResponseBytes?: number;
  /**
   * Set only by connected writing (lib/connected-writing-question.ts), which
   * takes nothing for finished that the provider did not call finished:
   * `maxTokens` is exact for every provider, `stop_reason` is `end_turn` only
   * when the provider said so, an answer that is not complete or is empty comes
   * back with its end and its `tokens`, and a failure is an AiProviderError
   * with its status and none of the provider's words. Needs
   * `privateResponseBytes`. `contextTokens` is the window Ollama is given.
   */
  writing?: { contextTokens?: number };
};

/** A caller signal (for example a client disconnect) adds to the provider
 * deadline; it must never replace it. */
function providerDeadlineSignal(p: CreateAgentMessageParams, timeoutMs: number): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return p.abortSignal ? AbortSignal.any([p.abortSignal, deadline]) : deadline;
}

type FetchParams = Pick<CreateAgentMessageParams, 'resolved' | 'privateResponseBytes' | 'writing'>;

/** With `writing`: what came back is a whole JSON object, or the failure says by its status how far it came (0: no answer began). */
async function writingFetch(p: FetchParams, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const failed = (status: number, why: string) => new AiProviderError(p.resolved.provider, status, why);
  let status = 0;
  try {
    const response = await fetch(input, { ...init, redirect: 'error' });
    status = response.status;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw failed(status, 'Model request refused');
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body ?? []) {
      bytes += chunk.byteLength;
      if (bytes > p.privateResponseBytes!) throw failed(status, 'Model response exceeds its bound');
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const value: unknown = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object') throw failed(status, 'Model response is no object');
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  } catch (error) {
    // The text of any other error can hold words of the answer.
    throw error instanceof AiProviderError ? error : failed(status, status ? 'Model response not complete' : 'Model provider not reached');
  }
}

async function agentFetch(p: FetchParams, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (p.writing && p.privateResponseBytes) return writingFetch(p, input, init);
  const response = await fetch(input, p.privateResponseBytes === undefined ? init : { ...init, redirect: 'error' });
  if (p.privateResponseBytes === undefined) return response;
  const limit = p.privateResponseBytes;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 524_288) {
    await response.body?.cancel();
    throw new Error('Private model transport unavailable');
  }
  const reader = response.body?.getReader();
  if (!reader) return response;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('Private model response exceeds its bound');
      chunks.push(value);
    }
    // No untrusted provider error text is surfaced by the private path.
    if (!response.ok) throw new Error('Private model request failed');
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
}

export async function createAgentMessage(params: CreateAgentMessageParams): Promise<AgentMessageResult> {
  assertNotPaused('the language model provider');
  if (params.resolved.baseUrl !== undefined && params.resolved.baseUrl !== null && typeof params.resolved.baseUrl !== 'string') {
    throw new Error('Invalid AI provider base URL');
  }
  const normalizedBaseUrl = typeof params.resolved.baseUrl === 'string'
    ? params.resolved.baseUrl.trim() || undefined
    : undefined;
  // Hosted mode: refuses Ollama and custom addresses, pins standard ones.
  // Self-hosted: the resolved baseUrl is returned unchanged.
  const baseUrl = requireAiProviderAddress(params.resolved.provider, normalizedBaseUrl);
  // A retired Anthropic id or OpenRouter slug (saved route or config) calls its
  // successor. The adapters below send `model`, and the result reports it.
  const model = modelForCall(params.resolved.provider, params.resolved.model);
  const p = baseUrl === params.resolved.baseUrl && model === params.resolved.model
    ? params : { ...params, resolved: { ...params.resolved, baseUrl, model } };
  return { ...await callProviderAgent(p), model };
}

function callProviderAgent(p: CreateAgentMessageParams): Promise<ProviderAgentResult> {
  switch (p.resolved.provider) {
    case 'anthropic':
      return callAnthropicAgent(p);
    case 'openai':
      // GPT-5/6 families + o-series are reasoning models. With function tools +
      // reasoning_effort they're only supported on the Responses API
      // (/v1/responses), not Chat Completions. Route them there.
      return isOpenAIReasoningModel(p.resolved.model)
        ? callOpenAIResponsesAgent(p)
        : callOpenAIAgent(p);
    case 'openrouter':
      return callOpenAIAgent(p);
    case 'ollama':
      return callOllamaAgent(p);
    default:
      throw new Error(`Unsupported agent provider: ${(p.resolved as any).provider}`);
  }
}

/** A number of tokens as a provider said it, or null. */
function tokensSaid(...counts: unknown[]): number | null {
  const [first, ...more] = counts;
  if (typeof first !== 'number') return null;
  const sum = more.reduce<number>((total, count) => total + (typeof count === 'number' ? count : 0), first);
  return Number.isInteger(sum) && sum >= 0 && sum <= 2_147_483_647 ? sum : null;
}

export function isOpenAIReasoningModel(model: string): boolean {
  return /^(gpt-[56](?:[.-]|$)|o1|o3|o4)/i.test(model);
}

// ─── Anthropic (native passthrough + prompt caching) ───

/** Claude models known to offer the one-hour prompt cache; any other keeps the default of five minutes. */
const KEEPS_CACHE_FOR_AN_HOUR = /^claude-(?:(?:opus|sonnet|haiku)-(?:4-[5-9]|5)|(?:fable|mythos)-5)(?!\d)/;

/**
 * The messages with a cache marker on the last block that can carry one
 * (thinking blocks and empty text cannot). Only the copy is marked: a marker
 * left in the caller's history would add up over the steps of one answer.
 */
function withCachedEnd(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  if (!last) return messages;
  const blocks: Anthropic.ContentBlockParam[] = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
  const at = blocks.map((block) => block.type === 'tool_result' || block.type === 'tool_use' || (block.type === 'text' && block.text.trim() !== '')).lastIndexOf(true);
  if (at < 0) return messages;
  const marked = { ...blocks[at]!, cache_control: { type: 'ephemeral' } } as Anthropic.ContentBlockParam;
  return [...messages.slice(0, -1), { ...last, content: blocks.map((block, i) => (i === at ? marked : block)) } as Anthropic.MessageParam];
}

const ANTHROPIC_CLIENT_CACHE_MAX = 32;
const anthropicClientCache = new Map<string, Anthropic>();

function getCachedAnthropicClient(apiKey: string, baseUrl?: string | null, maxRetries = 1): Anthropic {
  const address = anthropicClientAddress(baseUrl);
  const keyHash = createHash('sha256').update(apiKey).digest('hex');
  const cacheKey = `${keyHash}:${address.baseURL ?? ''}:${maxRetries}`;
  const existing = anthropicClientCache.get(cacheKey);
  if (existing) {
    anthropicClientCache.delete(cacheKey);
    anthropicClientCache.set(cacheKey, existing);
    return existing;
  }
  const client = new Anthropic({
    apiKey,
    timeout: 60_000,
    logLevel: 'off',
    maxRetries,
    fetch: (input, init) => globalThis.fetch(input, init),
    ...address,
  });
  anthropicClientCache.set(cacheKey, client);
  while (anthropicClientCache.size > ANTHROPIC_CLIENT_CACHE_MAX) {
    const oldest = anthropicClientCache.keys().next().value;
    if (oldest === undefined) break;
    anthropicClientCache.delete(oldest);
  }
  return client;
}

export function clearAnthropicClientCacheForTest(): void {
  anthropicClientCache.clear();
}

async function callAnthropicAgent(p: CreateAgentMessageParams): Promise<ProviderAgentResult> {
  if (!p.resolved.apiKey) throw new Error('Anthropic API key not configured (org or env)');
  // SDK environment headers are outside the immutable private credential review.
  if (p.privateResponseBytes !== undefined && process.env.ANTHROPIC_CUSTOM_HEADERS?.trim()) {
    throw new Error('Private Anthropic custom headers unavailable');
  }
  const anthropic = p.privateResponseBytes === undefined && !p.writing
    ? getCachedAnthropicClient(p.resolved.apiKey, p.resolved.baseUrl, 1)
    : new Anthropic({ apiKey: p.resolved.apiKey, timeout: 60_000, logLevel: 'off',
        maxRetries: p.privateResponseBytes === undefined ? 1 : 0,
        ...(p.privateResponseBytes === undefined ? anthropicClientAddress(p.resolved.baseUrl) : { baseURL: p.resolved.baseUrl }),
        ...(p.privateResponseBytes === undefined ? {} : { authToken: null }),
        ...(p.privateResponseBytes === undefined ? {} : { fetch: (input, init) => agentFetch(p, input, init) }),
        ...(p.writing ? { openTelemetry: false } : {}),
      });

  // Three cache breakpoints (the API allows four): end of the tools list, end
  // of the stable part of system, and, when tools can lead to another call,
  // the last message, so that call re-reads the conversation before it.
  const stable = p.stableSystem && p.system.startsWith(p.stableSystem) ? p.stableSystem : p.system;
  const changing = p.system.slice(stable.length);
  // Tools and instructions that come back with the next question are kept for
  // an hour instead of five minutes: written at 2x instead of 1.25x the input
  // price, which pays from about one question in two hours. Entries kept longer
  // must come first, so both get it and the last message stays at five minutes.
  const fixed: Anthropic.CacheControlEphemeral = p.tools.length > 0 && stable === p.stableSystem
    && KEEPS_CACHE_FOR_AN_HOUR.test(p.resolved.model) && !isCustomAiProviderAddress('anthropic', anthropic.baseURL)
    ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
  const cachedSystem: Anthropic.TextBlockParam[] = [
    { type: 'text', text: stable, cache_control: fixed },
    ...(changing ? [{ type: 'text' as const, text: changing }] : []),
  ];
  const cachedTools: Anthropic.Tool[] =
    p.tools.length > 0
      ? [...p.tools.slice(0, -1), { ...p.tools[p.tools.length - 1]!, cache_control: fixed }]
      : p.tools;

  const response = await anthropic.messages.create(
    {
      // A retired Sonnet id (saved route or config) calls the current Sonnet,
      // and Sonnet 5.5 gets `thinking: between_tools` (see anthropicCallFields).
      // Its thinking blocks come back in `content`; callers send them back
      // unchanged on the next turn of a tool loop.
      ...anthropicCallFields(p.resolved.model),
      ...(p.writing && p.resolved.reasoningEffort ? { output_config: { effort: p.resolved.reasoningEffort as 'low' } } : {}),
      max_tokens: p.maxTokens,
      system: cachedSystem,
      messages: p.tools.length > 0 ? withCachedEnd(p.messages) : p.messages,
      tools: cachedTools,
    },
    // The SDK's own timeout covers neither the wait before its retry nor the answer's body.
    { signal: providerDeadlineSignal(p, 120_000) },
  ).catch((error: unknown) => {
    // The SDK wraps what `fetch` threw into an error of its own.
    const cause = p.writing && error instanceof Error ? error.cause : undefined;
    throw cause instanceof AiProviderError ? cause : error;
  });

  return {
    content: response.content,
    stop_reason: response.stop_reason,
    usage: {
      input_tokens: response.usage?.input_tokens ?? 0,
      output_tokens: response.usage?.output_tokens ?? 0,
      cache_read: (response.usage as any)?.cache_read_input_tokens ?? 0,
      cache_write: (response.usage as any)?.cache_creation_input_tokens ?? 0,
    },
    ...(p.writing ? { tokens: {
      in: tokensSaid(response.usage?.input_tokens, response.usage?.cache_read_input_tokens, response.usage?.cache_creation_input_tokens),
      out: tokensSaid(response.usage?.output_tokens),
    } } : {}),
  };
}

// ─── OpenAI / OpenRouter (OpenAI-compatible chat/completions) ───

async function callOpenAIAgent(p: CreateAgentMessageParams): Promise<ProviderAgentResult> {
  if (!p.resolved.apiKey) {
    throw new Error(`${p.resolved.provider} API key not configured (org or env)`);
  }
  const baseURL = (
    p.resolved.baseUrl?.trim()
    || (p.resolved.provider === 'openrouter' ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')
  ).replace(/\/+$/, '');

  // GPT-5/6 families + o-series are reasoning models: they reject `max_tokens`
  // (require `max_completion_tokens`), accept `reasoning_effort`, and need a
  // larger budget since hidden reasoning tokens count against the limit.
  const isReasoning = isOpenAIReasoningModel(p.resolved.model.replace(/^openai\//, ''));

  const body: any = {
    // Already remapped by createAgentMessage (modelForCall).
    model: p.resolved.model,
    messages: toOpenAIMessages(p.system, p.messages),
  };
  if (isReasoning) {
    body.max_completion_tokens = p.writing ? p.maxTokens : Math.max(p.maxTokens, 16384);
    const effort = p.reasoningEffortOverride ?? p.resolved.reasoningEffort;
    if (effort) body.reasoning_effort = effort;
  } else {
    body.max_tokens = p.maxTokens;
  }
  if (p.tools.length > 0) {
    body.tools = toOpenAITools(p.tools);
    body.tool_choice = 'auto';
  }

  const res = await agentFetch(p, `${baseURL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${p.resolved.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: providerDeadlineSignal(p, 60_000),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new AiProviderError(p.resolved.provider, res.status, `${p.resolved.provider} API error (${res.status}): ${t.slice(0, 500)}`);
  }

  const data = await res.json();
  const choice = data.choices?.[0];
  const chatCachedTokens = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    ...fromOpenAIMessage(choice?.message),
    stop_reason: p.writing && (!choice?.finish_reason || choice.message?.refusal) ? null : mapFinishReason(choice?.finish_reason),
    usage: {
      input_tokens: data.usage?.prompt_tokens ?? 0,
      output_tokens: data.usage?.completion_tokens ?? 0,
      ...(chatCachedTokens > 0 ? { cache_read: chatCachedTokens } : {}),
    },
    ...(p.writing ? { tokens: { in: tokensSaid(data.usage?.prompt_tokens), out: tokensSaid(data.usage?.completion_tokens) } } : {}),
  };
}

// ─── OpenAI Responses API (/v1/responses — reasoning models w/ tools) ───

async function callOpenAIResponsesAgent(p: CreateAgentMessageParams): Promise<ProviderAgentResult> {
  if (!p.resolved.apiKey) throw new Error('openai API key not configured (org or env)');
  const baseURL = (p.resolved.baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');

  const body: any = {
    model: p.resolved.model,
    instructions: p.system,
    input: toResponsesInput(p.messages),
    // Reasoning tokens count against this budget — keep headroom above the
    // caller's output target so tool-calling turns aren't starved.
    max_output_tokens: p.useExactOutputLimit || p.writing ? p.maxTokens : Math.max(p.maxTokens, 16384),
    store: false,
  };
  const effort = p.reasoningEffortOverride ?? p.resolved.reasoningEffort;
  if (effort) body.reasoning = { effort };
  if (p.tools.length > 0) {
    body.tools = toResponsesTools(p.tools);
    body.tool_choice = 'auto';
  }

  const res = await agentFetch(p, `${baseURL}/responses`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${p.resolved.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: providerDeadlineSignal(p, 120_000),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => '');
    // The machine code can follow a long message. Keep the error bounded.
    const detail = res.status === 400 && t.length > 500 && /\bmodel_not_found\b/.test(t)
      ? 'model_not_found' : t.slice(0, 500);
    throw new AiProviderError('openai', res.status, `openai responses API error (${res.status}): ${detail}`);
  }

  const data = await res.json();
  // HTTP success does not mean generation completed. Never turn truncated
  // function arguments (or a failed/empty response) into executable tool calls.
  if (data.status !== 'completed' && !p.writing) {
    throw new Error('AI provider response incomplete; retry the request.');
  }
  // What a model says on its way (`commentary`) is no part of what it was asked to write.
  const content = fromResponsesOutput(p.writing ? { output: (data.output ?? []).filter((item: any) => item.phase !== 'commentary') } : data);
  if (!p.writing && !content.some((block) => block.type === 'tool_use' || (block.type === 'text' && block.text.trim()))) {
    throw new Error('AI provider returned an empty response; retry the request.');
  }
  const hasToolCall = (data.output ?? []).some((o: any) => o.type === 'function_call');
  const responsesCachedTokens = data.usage?.input_tokens_details?.cached_tokens ?? 0;
  return {
    content,
    stop_reason: hasToolCall ? 'tool_use' : data.status === 'completed' && (!p.writing || isWhole(data)) ? 'end_turn'
      : data.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : null,
    usage: {
      input_tokens: data.usage?.input_tokens ?? 0,
      output_tokens: data.usage?.output_tokens ?? 0,
      ...(responsesCachedTokens > 0 ? { cache_read: responsesCachedTokens } : {}),
    },
    ...(p.writing ? { tokens: { in: tokensSaid(data.usage?.input_tokens), out: tokensSaid(data.usage?.output_tokens) } } : {}),
  };
}

// ─── Ollama (/api/chat, OpenAI-ish tool calling on capable models) ───

async function callOllamaAgent(p: CreateAgentMessageParams): Promise<ProviderAgentResult> {
  const baseURL = (p.resolved.baseUrl || 'http://localhost:11434').replace(/\/+$/u, '');

  const body: any = {
    model: p.resolved.model,
    messages: toOllamaMessages(p.system, p.messages),
    stream: false,
    // Without these two, Ollama cuts what does not fit into its window and says nothing.
    ...(p.writing ? { truncate: false, shift: false, options: { num_predict: p.maxTokens, num_ctx: p.writing.contextTokens } } : {}),
  };
  if (p.tools.length > 0) {
    body.tools = toOpenAITools(p.tools);
  }

  const res = await agentFetch(p, `${baseURL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: providerDeadlineSignal(p, 120_000),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`ollama API error (${res.status}): ${t.slice(0, 500)}`);
  }

  const data = await res.json();
  return {
    ...fromOllamaMessage(data.message),
    stop_reason: (data.message?.tool_calls?.length ?? 0) > 0 && data.done_reason !== 'length' ? 'tool_use'
      : p.writing && data.done_reason !== 'length' && !(data.done === true && data.done_reason === 'stop') ? null : mapFinishReason(data.done_reason),
    usage: {
      input_tokens: data.prompt_eval_count ?? 0,
      output_tokens: data.eval_count ?? 0,
    },
    ...(p.writing ? { tokens: { in: tokensSaid(data.prompt_eval_count), out: tokensSaid(data.eval_count) } } : {}),
  };
}

/** What Ollama says about the model it is to use, with `writing` and the rules of the call itself. */
export async function showOllamaModel(p: FetchParams & { abortSignal?: AbortSignal }): Promise<Record<string, unknown>> {
  assertNotPaused('the language model provider');
  const baseURL = requireAiProviderAddress('ollama', p.resolved.baseUrl)!.replace(/\/+$/u, '');
  const res = await agentFetch(p, `${baseURL}/api/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: p.resolved.model }),
    signal: p.abortSignal,
  });
  return await res.json();
}

// ─── Request translation ───

function toOpenAITools(tools: Anthropic.Tool[]): any[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: (t as any).description || '',
      parameters: (t as any).input_schema || { type: 'object', properties: {} },
    },
  }));
}

/**
 * Anthropic message history → OpenAI chat messages.
 *   - string content passes through
 *   - assistant blocks → { content, tool_calls:[{id, function:{name, arguments}}] }
 *   - user tool_result blocks → one { role:'tool', tool_call_id, content } each
 */
function toOpenAIMessages(system: string, messages: Anthropic.MessageParam[]): any[] {
  const out: any[] = [];
  if (system) out.push({ role: 'system', content: system });

  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = m.content as any[];

    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const toolUses = blocks.filter((b) => b.type === 'tool_use');
      const msg: any = { role: 'assistant', content: text || null };
      if (toolUses.length > 0) {
        msg.tool_calls = toolUses.map((b) => ({
          id: b.id,
          type: 'function',
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        }));
      }
      out.push(msg);
    } else {
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      if (toolResults.length > 0) {
        for (const tr of toolResults) {
          out.push({ role: 'tool', tool_call_id: tr.tool_use_id, content: contentToString(tr.content) });
        }
      } else {
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        out.push({ role: 'user', content: text });
      }
    }
  }
  return out;
}

/**
 * Like toOpenAIMessages but for Ollama: tool results are matched by order/name,
 * not id, so we emit { role:'tool', content } without tool_call_id and pass
 * tool_calls arguments as objects (Ollama's native shape).
 */
function toOllamaMessages(system: string, messages: Anthropic.MessageParam[]): any[] {
  const out: any[] = [];
  if (system) out.push({ role: 'system', content: system });

  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = m.content as any[];

    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const toolUses = blocks.filter((b) => b.type === 'tool_use');
      const msg: any = { role: 'assistant', content: text || '' };
      if (toolUses.length > 0) {
        msg.tool_calls = toolUses.map((b) => ({
          function: { name: b.name, arguments: b.input ?? {} },
        }));
      }
      out.push(msg);
    } else {
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      if (toolResults.length > 0) {
        for (const tr of toolResults) {
          out.push({ role: 'tool', content: contentToString(tr.content) });
        }
      } else {
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        out.push({ role: 'user', content: text });
      }
    }
  }
  return out;
}

// Responses API uses flat function tools (no nested `function` wrapper).
function toResponsesTools(tools: Anthropic.Tool[]): any[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: (t as any).description || '',
    // Shared tools include optional fields and manifest-defined dictionaries.
    // Preserve that contract instead of letting Responses normalize it to
    // strict mode. The host still validates arguments before executing tools.
    strict: false,
    parameters: (t as any).input_schema || { type: 'object', properties: {} },
  }));
}

/**
 * Anthropic message history → Responses API `input` items.
 *   - string content → { role, content }
 *   - assistant text → message item; assistant tool_use → function_call items
 *   - user tool_result → function_call_output items (matched by call_id)
 */
function toResponsesInput(messages: Anthropic.MessageParam[]): any[] {
  const out: any[] = [];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = m.content as any[];

    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      if (text) out.push({ role: 'assistant', content: text });
      for (const b of blocks.filter((b) => b.type === 'tool_use')) {
        out.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) });
      }
    } else {
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      if (toolResults.length > 0) {
        for (const tr of toolResults) {
          out.push({ type: 'function_call_output', call_id: tr.tool_use_id, output: contentToString(tr.content) });
        }
      } else {
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        out.push({ role: 'user', content: text });
      }
    }
  }
  return out;
}

function contentToString(c: any): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((b: any) => (typeof b === 'string' ? b : b.text ?? JSON.stringify(b))).join('\n');
  }
  return JSON.stringify(c ?? '');
}

// ─── Response translation ───

type ReadMessage = Pick<ProviderAgentResult, 'content' | 'unreadable_calls'>;

function fromOpenAIMessage(message: any): ReadMessage {
  const blocks: any[] = [];
  const unreadable: string[] = [];
  if (message?.content) blocks.push({ type: 'text', text: message.content });
  for (const tc of message?.tool_calls ?? []) {
    const id = tc.id || `call_${blocks.length}`;
    const input = readableArguments(tc.function?.arguments);
    if (!input) unreadable.push(id);
    blocks.push({ type: 'tool_use', id, name: tc.function?.name, input: input ?? {} });
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  return { content: blocks as Anthropic.ContentBlock[], ...(unreadable.length > 0 ? { unreadable_calls: unreadable } : {}) };
}

/** Not when one of its messages was cut, or a refusal stands next to the text. */
const isWhole = (data: any): boolean => (data.output ?? []).every((item: any) => item.type !== 'message'
  || ((item.status ?? 'completed') === 'completed' && !(item.content ?? []).some((part: any) => part.type === 'refusal')));

function fromResponsesOutput(data: any): Anthropic.ContentBlock[] {
  const blocks: any[] = [];
  for (const item of data.output ?? []) {
    if (item.type === 'message') {
      const text = (item.content ?? [])
        .filter((c: any) => c.type === 'output_text')
        .map((c: any) => c.text)
        .join('');
      if (text) blocks.push({ type: 'text', text });
    } else if (item.type === 'function_call') {
      let input: unknown;
      try { input = JSON.parse(item.arguments); }
      catch { throw new Error('AI provider returned an invalid tool call; retry the request.'); }
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || typeof item.call_id !== 'string' || !item.call_id
        || typeof item.name !== 'string' || !item.name) {
        throw new Error('AI provider returned an invalid tool call; retry the request.');
      }
      blocks.push({ type: 'tool_use', id: item.call_id, name: item.name, input });
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  return blocks as Anthropic.ContentBlock[];
}

function fromOllamaMessage(message: any): ReadMessage {
  const blocks: any[] = [];
  const unreadable: string[] = [];
  if (message?.content) blocks.push({ type: 'text', text: message.content });
  (message?.tool_calls ?? []).forEach((tc: any, i: number) => {
    // Ollama returns arguments as an object (not a JSON string) and gives no id.
    const input = readableArguments(tc.function?.arguments);
    if (!input) unreadable.push(`call_${i}`);
    blocks.push({ type: 'tool_use', id: `call_${i}`, name: tc.function?.name, input: input ?? {} });
  });
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  return { content: blocks as Anthropic.ContentBlock[], ...(unreadable.length > 0 ? { unreadable_calls: unreadable } : {}) };
}

/** The details of a call, as text or already read, or null when they are not an object, as when their end is missing. None at all is an empty object. */
function readableArguments(given: unknown): Record<string, unknown> | null {
  try {
    const value: unknown = typeof given === 'string' ? JSON.parse(given || '{}') : given ?? {};
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Ends an answer that stopped at its length limit (stop_reason 'max_tokens'), so it is not read as complete. */
export const ANSWER_CUT_OFF = 'This answer reached its length limit and stops here. Ask me to continue, or for one part at a time.';

function mapFinishReason(finish: string | undefined | null): string {
  switch (finish) {
    case 'tool_calls':
      return 'tool_use';
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    default:
      return finish || 'end_turn';
  }
}
