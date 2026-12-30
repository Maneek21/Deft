// Unified multi-model LLM router — all LLM calls in the codebase go through this.
import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { env } from './env.js';
import { AiProviderError } from './ai-provider-error.js';
import { parseModelJsonObject } from './model-json.js';
import { DEFAULT_DEFTY_OPENAI_MODEL, DEFAULT_SMALL_OPENAI_MODEL } from '@deft/shared';
import { createAgentMessage, isOpenAIReasoningModel } from './agent-llm.js';
import { aiProviderAddress, anthropicClientAddress, environmentAiAddress, isCustomAiProviderAddress, requireAiProviderAddress } from './ai-provider-address.js';
import { assertNotPaused } from './paused-start.js';
import { anthropicCallFields, DEFAULT_ANTHROPIC_REASON_MODEL, modelForCall, openRouterModelForCall } from './anthropic-model.js';

export type LLMTask = 'classify' | 'summarize' | 'reason' | 'extract';

export type LLMProvider = 'anthropic' | 'openai' | 'openrouter' | 'ollama';

export type LLMConfig = {
  provider: LLMProvider;
  model: string;
  apiKey?: string;
  reasoning_effort?: string;
  /** Tokens added to the answer's length for a model that always thinks first. Only the defaults below set it. */
  thinking_room?: number;
  baseUrl?: string; // for Ollama or custom endpoints
};

const PROVIDER_ORDER: readonly LLMProvider[] = ['anthropic', 'openai', 'openrouter', 'ollama'];

// Default model routing by provider — used when org has no custom task route.
const PROVIDER_DEFAULT_ROUTES: Record<LLMProvider, Record<LLMTask, LLMConfig>> = {
  anthropic: {
    classify: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
    summarize: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
    reason: { provider: 'anthropic', model: DEFAULT_ANTHROPIC_REASON_MODEL },
    extract: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
  },
  openai: {
    classify: { provider: 'openai', model: DEFAULT_SMALL_OPENAI_MODEL },
    summarize: { provider: 'openai', model: DEFAULT_SMALL_OPENAI_MODEL },
    reason: { provider: 'openai', model: DEFAULT_DEFTY_OPENAI_MODEL },
    extract: { provider: 'openai', model: DEFAULT_SMALL_OPENAI_MODEL },
  },
  openrouter: {
    // Effort `none`: like GPT-4o and 4o mini before them (OpenAI retires both on
    // 14 January 2027), Luna answers without thinking first. Sol always thinks: OpenRouter
    // lists it as `mandatory` and refuses `none`, so it thinks little. See callOpenAI.
    classify: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoning_effort: 'none' },
    summarize: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoning_effort: 'none' },
    reason: { provider: 'openrouter', model: 'openai/gpt-6.2-sol', reasoning_effort: 'low', thinking_room: 4_096 },
    extract: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoning_effort: 'none' },
  },
  ollama: {
    classify: { provider: 'ollama', model: 'llama3.1' },
    summarize: { provider: 'ollama', model: 'llama3.1' },
    reason: { provider: 'ollama', model: 'llama3.1' },
    extract: { provider: 'ollama', model: 'llama3.1' },
  },
};

const DEFAULT_ROUTES = PROVIDER_DEFAULT_ROUTES.anthropic;

function configuredValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function hasOrgProviderConfigured(provider: LLMProvider, orgConfig?: Record<string, any>): boolean {
  if (provider === 'ollama') {
    return aiProviderAddress('ollama').allowed && Boolean(configuredValue(orgConfig?.ollama_url));
  }
  return Boolean(configuredValue(orgConfig?.api_keys?.[provider]));
}

function hasEnvProviderConfigured(provider: LLMProvider): boolean {
  if (provider === 'ollama') {
    return Boolean(configuredValue(environmentAiAddress(env.OLLAMA_URL)));
  }
  return Boolean(resolveApiKey(provider));
}

function routeWithProviderDefaults(provider: LLMProvider, task: LLMTask, orgConfig?: Record<string, any>): LLMConfig {
  const route = PROVIDER_DEFAULT_ROUTES[provider][task];
  if (provider === 'ollama' && !route.baseUrl) {
    return { ...route, baseUrl: configuredValue(orgConfig?.ollama_url) || configuredValue(environmentAiAddress(env.OLLAMA_URL)) };
  }
  return route;
}

// Get the model config for a task, checking org overrides first
export function getModelConfig(task: LLMTask, orgConfig?: Record<string, any>): LLMConfig {
  // If org has custom config for this task, use it
  if (orgConfig?.ai_models?.[task]) {
    const route = orgConfig.ai_models[task] as LLMConfig;
    // For Ollama, ensure baseUrl falls through to org-level ollama_url if the
    // route itself doesn't pin one. Precedence (highest first):
    //   route.baseUrl → orgConfig.ollama_url → env.OLLAMA_URL (callOllama default)
    if (route.provider === 'ollama' && !configuredValue(route.baseUrl)) {
      return { ...route, baseUrl: configuredValue(orgConfig?.ollama_url) || configuredValue(environmentAiAddress(env.OLLAMA_URL)) };
    }
    return route;
  }
  const providerOrder = task === 'reason' ? ['openai', 'anthropic', 'openrouter', 'ollama'] as const : PROVIDER_ORDER;
  for (const provider of providerOrder) {
    if (hasOrgProviderConfigured(provider, orgConfig)) {
      return routeWithProviderDefaults(provider, task, orgConfig);
    }
  }
  for (const provider of providerOrder) {
    if (hasEnvProviderConfigured(provider)) {
      return routeWithProviderDefaults(provider, task, orgConfig);
    }
  }
  return DEFAULT_ROUTES[task];
}

/**
 * Convert Anthropic-style tool definitions to OpenAI function calling format.
 */
function convertToolsToOpenAIFormat(tools: any[]): any[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.input_schema || {},
    },
  }));
}

/**
 * Resolve the API key for a given provider, checking orgConfig first, then env vars.
 * A custom `baseUrl` (anything other than the provider's standard address)
 * only ever receives the workspace's own key: the environment key is used
 * for standard addresses only.
 */
function resolveApiKey(provider: LLMProvider, orgConfig?: Record<string, any>, baseUrl?: string | null): string {
  // Check org-level API keys first
  if (orgConfig?.api_keys) {
    const orgKey = configuredValue(orgConfig.api_keys[provider]);
    if (orgKey) return orgKey;
  }

  if (isCustomAiProviderAddress(provider, baseUrl)) return '';

  // Fall back to environment variables
  switch (provider) {
    case 'anthropic':
      return configuredValue(env.ANTHROPIC_API_KEY);
    case 'openai':
      return configuredValue(env.OPENAI_API_KEY);
    case 'openrouter':
      return configuredValue(env.OPENROUTER_API_KEY);
    case 'ollama':
      return ''; // Ollama doesn't need an API key
    default:
      return '';
  }
}

// Per workspace and process-local. A restart or a saved key gives the small model another try.
const smallModelDeniedUntil = new Map<string, number>();

export function retrySmallModel(orgId: string) {
  smallModelDeniedUntil.delete(orgId);
}

/** Set only for a small job on Deft's own OpenAI default: a route the workspace saved is called as it is. */
function smallModelAccess(task: LLMTask, orgId: string | undefined, route: LLMConfig, orgConfig?: Record<string, any>) {
  if (route.provider !== 'openai' || task === 'reason' || orgConfig?.ai_models?.[task] ||
    isCustomAiProviderAddress(route.provider, route.baseUrl)) return null;
  return { fallback: orgId !== undefined && (smallModelDeniedUntil.get(orgId) ?? 0) > Date.now() };
}

function rememberSmallModelDenial(orgId: string) {
  const now = Date.now();
  for (const [key, until] of smallModelDeniedUntil) {
    if (until <= now) smallModelDeniedUntil.delete(key);
  }
  smallModelDeniedUntil.set(orgId, now + 3_600_000);
}

/** Only the model and its fallback status belong in the admin settings response. */
export function chatSortingStatus(orgId: string, orgConfig: Record<string, unknown>) {
  const route = getModelConfig('classify', orgConfig);
  if (!aiProviderAddress(route.provider, route.baseUrl).allowed) return null;
  const key = resolveApiKey(route.provider, orgConfig, route.baseUrl);
  if (route.provider !== 'ollama' && !key) return null;
  if (route.provider === 'ollama' && !configuredValue(route.baseUrl)) return null;
  const fallback = smallModelAccess('classify', orgId, route, orgConfig)?.fallback ?? false;
  return { model: fallback ? DEFAULT_DEFTY_OPENAI_MODEL : modelForCall(route.provider, route.model), fallback };
}

// The main function — call any LLM with a unified interface
export async function llm(params: {
  task: LLMTask;
  chatSorting?: boolean;
  messages: { role: 'user' | 'assistant' | 'system'; content: string }[];
  system?: string;
  maxTokens?: number;
  tools?: any[];
  orgConfig?: Record<string, any>;
  /** Remembers for this workspace, for an hour, that its key cannot use the small model. */
  orgId?: string;
}): Promise<{
  text: string;
  toolCalls?: any[];
  usage?: { input: number; output: number };
  model: string;
}> {
  assertNotPaused('the language model provider');
  const routed = getModelConfig(params.task, params.orgConfig);
  if (routed.baseUrl !== undefined && routed.baseUrl !== null && typeof routed.baseUrl !== 'string') {
    throw new Error('Invalid AI provider base URL');
  }
  const normalizedBaseUrl = configuredValue(routed.baseUrl) || undefined;
  // Hosted mode: refuses Ollama and custom addresses, pins standard ones.
  // Self-hosted: returns normalizedBaseUrl unchanged.
  const baseUrl = requireAiProviderAddress(routed.provider, normalizedBaseUrl);
  const config = baseUrl === routed.baseUrl ? routed : { ...routed, baseUrl };
  const apiKey = resolveApiKey(config.provider, params.orgConfig, config.baseUrl);
  if (config.provider !== 'ollama' && !apiKey) {
    throw new Error(`${config.provider} API key is not configured`);
  }

  let result: {
    text: string;
    toolCalls?: any[];
    usage?: { input: number; output: number };
    model: string;
  };
  switch (config.provider) {
    case 'anthropic':
      result = await callAnthropic(config, apiKey, params);
      break;
    case 'openai':
    case 'openrouter': {
      const access = smallModelAccess(params.task, params.orgId, config, params.orgConfig);
      const main = access ? { ...config, model: DEFAULT_DEFTY_OPENAI_MODEL } : config;
      if (access && !access.fallback) {
        const sorting = Boolean(params.chatSorting && params.task === 'classify' && params.orgId);
        try {
          return sorting
            ? await callOpenAI({ ...config, reasoning_effort: 'none' }, apiKey, { ...params, maxTokens: 2048 }, true)
            : await callOpenAI(config, apiKey, params);
        } catch (error) {
          if (!(error instanceof AiProviderError)) throw error;
          const denied = error.status === 403 || error.status === 404 ||
            (error.status === 400 && /\bmodel_not_found\b/.test(error.message));
          if (!denied) throw error;
          // A shared permission or key failure must not disable the small model.
          const fallback = await callOpenAI(main, apiKey, params);
          if (sorting) parseModelJsonObject(fallback.text);
          if (params.orgId) rememberSmallModelDenial(params.orgId);
          return fallback;
        }
      }
      result = await callOpenAI(main, apiKey, params);
      break;
    }
    case 'ollama':
      result = await callOllama(config, params);
      break;
    default:
      throw new Error(`Unsupported LLM provider: ${config.provider}`);
  }

  return result;
}

const ANTHROPIC_CLIENT_CACHE_MAX = 32;
const anthropicClientCache = new Map<string, Anthropic>();

function getAnthropicClient(apiKey: string, baseUrl?: string | null): Anthropic {
  const address = anthropicClientAddress(baseUrl);
  const keyHash = createHash('sha256').update(apiKey).digest('hex');
  const cacheKey = `${keyHash}:${address.baseURL ?? ''}`;
  const existing = anthropicClientCache.get(cacheKey);
  if (existing) {
    anthropicClientCache.delete(cacheKey);
    anthropicClientCache.set(cacheKey, existing);
    return existing;
  }
  const client = new Anthropic({
    apiKey,
    timeout: 60_000,
    maxRetries: 1,
    fetch: (input, init) => globalThis.fetch(input, init),
    ...address,
    logLevel: 'off',
  });
  anthropicClientCache.set(cacheKey, client);
  while (anthropicClientCache.size > ANTHROPIC_CLIENT_CACHE_MAX) {
    const oldest = anthropicClientCache.keys().next().value;
    if (oldest === undefined) break;
    anthropicClientCache.delete(oldest);
  }
  return client;
}

async function callAnthropic(
  config: LLMConfig,
  apiKey: string,
  params: {
    messages: { role: 'user' | 'assistant' | 'system'; content: string }[];
    system?: string;
    maxTokens?: number;
    tools?: any[];
  },
): Promise<{ text: string; toolCalls?: any[]; usage?: { input: number; output: number }; model: string }> {
  const client = getAnthropicClient(apiKey, config.baseUrl);

  // Filter out system messages — Anthropic uses the system parameter instead
  const nonSystemMessages = params.messages.filter((m) => m.role !== 'system');

  // A retired Sonnet id (saved route or config) calls the current Sonnet, and
  // Sonnet 5.5 gets `thinking: between_tools` (see anthropicCallFields).
  const fields = anthropicCallFields(config.model);
  const model = fields.model;
  const createParams: any = {
    ...fields,
    max_tokens: params.maxTokens || 1024,
    messages: nonSystemMessages,
  };

  if (params.system) {
    createParams.system = params.system.length >= 4096
      ? [{ type: 'text', text: params.system, cache_control: { type: 'ephemeral' } }]
      : params.system;
  }

  if (params.tools && params.tools.length > 0) {
    createParams.tools = params.tools;
  }

  // The SDK's own timeout is per try, and covers neither the wait before the second one nor the answer's body.
  const response = await client.messages.create(createParams, { signal: AbortSignal.timeout(120_000) });

  // Extract text blocks
  const textBlocks = response.content.filter((b: any) => b.type === 'text');
  const text = textBlocks.map((b: any) => b.text).join('');

  // Extract tool_use blocks
  const toolUseBlocks = response.content.filter((b: any) => b.type === 'tool_use');
  const toolCalls = toolUseBlocks.length > 0
    ? toolUseBlocks.map((b: any) => ({ id: b.id, name: b.name, input: b.input }))
    : undefined;

  return {
    text,
    toolCalls,
    usage: {
      input: response.usage?.input_tokens ?? 0,
      output: response.usage?.output_tokens ?? 0,
    },
    model,
  };
}

async function callOpenAI(
  config: LLMConfig,
  apiKey: string,
  params: {
    messages: { role: 'user' | 'assistant' | 'system'; content: string }[];
    system?: string;
    maxTokens?: number;
    tools?: any[];
  },
  useExactOutputLimit = false,
): Promise<{ text: string; toolCalls?: any[]; usage?: { input: number; output: number }; model: string }> {
  if (config.provider === 'openai' && isOpenAIReasoningModel(config.model)) {
    // Share Defty's Responses contract, including incomplete/malformed output rejection.
    const result = await createAgentMessage({
      resolved: { provider: 'openai', model: config.model, apiKey, baseUrl: config.baseUrl, reasoningEffort: config.reasoning_effort },
      system: [params.system, ...params.messages.filter(m => m.role === 'system').map(m => m.content)].filter(Boolean).join('\n'),
      messages: params.messages.filter(m => m.role !== 'system') as any,
      tools: params.tools ?? [], maxTokens: params.maxTokens ?? 1024,
      useExactOutputLimit,
    });
    const toolCalls = result.content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, input: b.input }));
    return { text: result.content.filter(b => b.type === 'text').map(b => b.text).join('\n'),
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: { input: result.usage.input_tokens, output: result.usage.output_tokens }, model: config.model };
  }
  // Same address handling as the agent loop (agent-llm.ts): a route's
  // baseUrl is honored for both OpenAI and OpenRouter.
  const baseURL = (
    configuredValue(config.baseUrl)
    || (config.provider === 'openrouter' ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')
  ).replace(/\/+$/, '');

  // Build messages array — OpenAI uses system role in the messages array
  const apiMessages: { role: string; content: string }[] = [];
  if (params.system) {
    apiMessages.push({ role: 'system', content: params.system });
  }
  apiMessages.push(...params.messages);

  // A retired Anthropic slug saved as an OpenRouter route calls its successor.
  const model = config.provider === 'openrouter' ? openRouterModelForCall(config.model) : config.model;
  const body: any = {
    model,
    messages: apiMessages,
    max_tokens: params.maxTokens || 1024,
  };
  // Thinking counts against max_tokens, which callers size for the answer alone
  // (some ask for 256): a model that thinks by default could return no text.
  if (config.provider === 'openrouter' && (config.reasoning_effort === 'none' || config.thinking_room)) {
    body.reasoning = { effort: config.reasoning_effort };
    body.max_tokens += config.thinking_room ?? 0;
  }

  if (params.tools && params.tools.length > 0) {
    body.tools = convertToolsToOpenAIFormat(params.tools);
  }

  const response = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];

  const text = choice?.message?.content || '';
  const toolCalls = choice?.message?.tool_calls?.length > 0
    ? choice.message.tool_calls.map((tc: any) => ({
        id: tc.id,
        name: tc.function.name,
        input: JSON.parse(tc.function.arguments || '{}'),
      }))
    : undefined;
  // The whole length went into thinking: the callers have words of their own for a failed call, none for an empty one.
  if (choice?.finish_reason === 'length' && !text.trim() && !toolCalls) {
    throw new Error('AI provider response incomplete; retry the request.');
  }

  return {
    text,
    toolCalls,
    usage: data.usage
      ? { input: data.usage.prompt_tokens, output: data.usage.completion_tokens }
      : undefined,
    model,
  };
}

async function callOllama(
  config: LLMConfig,
  params: {
    messages: { role: 'user' | 'assistant' | 'system'; content: string }[];
    system?: string;
    maxTokens?: number;
  },
): Promise<{ text: string; toolCalls?: any[]; usage?: { input: number; output: number }; model: string }> {
  const baseURL = (config.baseUrl || environmentAiAddress(env.OLLAMA_URL)).replace(/\/+$/u, '');
  if (!baseURL) {
    throw new Error('Ollama URL is not configured');
  }

  // Build messages array
  const apiMessages: { role: string; content: string }[] = [];
  if (params.system) {
    apiMessages.push({ role: 'system', content: params.system });
  }
  apiMessages.push(...params.messages);

  const response = await fetch(`${baseURL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.model,
      messages: apiMessages,
      stream: false,
    }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Ollama API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();

  return {
    text: data.message?.content || '',
    usage: data.eval_count
      ? { input: data.prompt_eval_count || 0, output: data.eval_count || 0 }
      : undefined,
    model: config.model,
  };
}
