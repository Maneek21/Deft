// Custom AI provider base URLs use the workspace's own API key only; the
// install's environment key is used for standard provider addresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCustomAiProviderAddress } from '../src/lib/ai-provider-address.js';
import { createAgentMessage } from '../src/lib/agent-llm.js';
import { resolveReasonProviderFromConfig, selectReasonProvider } from '../src/lib/org-ai-config.js';
import { llm } from '../src/lib/llm.js';
import { embed, resolveEmbedConfig } from '../src/lib/embed.js';
import { encrypt } from '../src/lib/encryption.js';
import { env } from '../src/lib/env.js';

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY'] as const;
type EnvKey = (typeof ENV_KEYS)[number];

async function withSelfHostedEnv(values: Partial<Record<EnvKey, string>>, run: () => Promise<void> | void): Promise<void> {
  const oldEnv: Record<string, string> = {};
  for (const key of ENV_KEYS) oldEnv[key] = env[key];
  const oldHosted = process.env.DEFT_HOSTED;
  delete process.env.DEFT_HOSTED;
  for (const key of ENV_KEYS) env[key] = values[key] ?? '';
  try {
    await run();
  } finally {
    for (const key of ENV_KEYS) env[key] = oldEnv[key]!;
    if (oldHosted === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = oldHosted;
  }
}

type FetchCall = { url: string; headers: Record<string, string> };

async function withFetch(reply: () => Response, run: (calls: FetchCall[]) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    new Headers(rawHeaders).forEach((value, key) => { headers[key] = value; });
    calls.push({ url: input instanceof Request ? input.url : String(input), headers });
    return reply();
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const chatReply = () => Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
const embedReply = () => Response.json({ data: [{ embedding: Array(1536).fill(0.1) }] });
const messages = [{ role: 'user' as const, content: 'hi' }];

// ─── isCustomAiProviderAddress ───

test('isCustomAiProviderAddress: omitted, null and empty addresses are standard', () => {
  for (const provider of ['openai', 'anthropic', 'openrouter'] as const) {
    assert.equal(isCustomAiProviderAddress(provider), false);
    assert.equal(isCustomAiProviderAddress(provider, undefined), false);
    assert.equal(isCustomAiProviderAddress(provider, null), false);
    assert.equal(isCustomAiProviderAddress(provider, ''), false);
    assert.equal(isCustomAiProviderAddress(provider, '   '), false);
  }
});

test('isCustomAiProviderAddress: standard addresses match with trailing slashes and case differences', () => {
  assert.equal(isCustomAiProviderAddress('openai', 'https://api.openai.com/v1'), false);
  assert.equal(isCustomAiProviderAddress('openai', 'https://api.openai.com/v1/'), false);
  assert.equal(isCustomAiProviderAddress('openai', ' HTTPS://API.OpenAI.com/v1// '), false);
  assert.equal(isCustomAiProviderAddress('anthropic', 'https://api.anthropic.com/'), false);
  assert.equal(isCustomAiProviderAddress('openrouter', 'https://OpenRouter.ai/api/v1'), false);
});

test('isCustomAiProviderAddress: other hosts, schemes, ports and paths are custom', () => {
  assert.equal(isCustomAiProviderAddress('openai', 'http://gateway.lan/v1'), true);
  assert.equal(isCustomAiProviderAddress('openai', 'http://api.openai.com/v1'), true);
  assert.equal(isCustomAiProviderAddress('openai', 'https://api.openai.com:8443/v1'), true);
  assert.equal(isCustomAiProviderAddress('openai', 'https://api.openai.com/v2'), true);
  assert.equal(isCustomAiProviderAddress('openai', 'https://other.example/api.openai.com'), true);
  assert.equal(isCustomAiProviderAddress('openai', 'https://openrouter.ai/api/v1'), true);
  assert.equal(isCustomAiProviderAddress('anthropic', 'https://proxy.example'), true);
  assert.equal(isCustomAiProviderAddress('openrouter', 'https://openrouter.example/api/v1'), true);
});

test('isCustomAiProviderAddress: non-string stored values and unknown providers are custom', () => {
  assert.equal(isCustomAiProviderAddress('openai', 42 as any), true);
  assert.equal(isCustomAiProviderAddress('openai', { url: 'x' } as any), true);
  assert.equal(isCustomAiProviderAddress('azure' as any, 'https://api.openai.com/v1'), true);
});

test('isCustomAiProviderAddress: Ollama is never custom (it takes no key)', () => {
  assert.equal(isCustomAiProviderAddress('ollama', 'http://10.0.0.5:11434'), false);
  assert.equal(isCustomAiProviderAddress('ollama'), false);
});

// ─── selectReasonProvider / resolveReasonProviderFromConfig ───

test('reason provider: custom base URL with only an environment key is not ready and has no key', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai', ANTHROPIC_API_KEY: 'env-anthropic', OPENROUTER_API_KEY: 'env-openrouter' }, () => {
    for (const [provider, envKey, label] of [
      ['openai', 'env-openai', 'OpenAI'],
      ['anthropic', 'env-anthropic', 'Anthropic'],
      ['openrouter', 'env-openrouter', 'OpenRouter'],
    ] as const) {
      const route = { provider, model: 'm', baseUrl: 'http://gateway.lan/v1' };
      const selected = selectReasonProvider({ route, envApiKeys: { [provider]: envKey } });
      assert.equal(selected.ready, false);
      assert.equal(selected.reason, `This ${label} route uses a custom address, so it needs a workspace API key. Add one in Settings → AI.`);

      const resolved = resolveReasonProviderFromConfig({ ai_models: { reason: route } });
      assert.equal(resolved.provider, provider);
      assert.equal(resolved.apiKey, '');
      assert.equal(resolved.baseUrl, 'http://gateway.lan/v1');
    }
  });
});

test('reason provider: custom base URL with a workspace key is ready and uses that key', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, () => {
    const route = { provider: 'openai' as const, model: 'm', baseUrl: 'http://gateway.lan/v1' };
    const selected = selectReasonProvider({ route, orgApiKeys: { openai: 'org-openai' }, envApiKeys: { openai: 'env-openai' } });
    assert.equal(selected.ready, true);
    assert.equal(selected.reason, undefined);

    const resolved = resolveReasonProviderFromConfig({ api_keys: { openai: 'org-openai' }, ai_models: { reason: route } });
    assert.equal(resolved.apiKey, 'org-openai');
    assert.equal(resolved.baseUrl, 'http://gateway.lan/v1');
  });
});

test('reason provider: standard or omitted base URL keeps the environment key fallback', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai', ANTHROPIC_API_KEY: 'env-anthropic' }, () => {
    for (const baseUrl of [undefined, '', '   ', 'https://api.openai.com/v1', 'https://api.openai.com/v1/']) {
      const route = { provider: 'openai' as const, model: 'm', ...(baseUrl === undefined ? {} : { baseUrl }) };
      const selected = selectReasonProvider({ route, envApiKeys: { openai: 'env-openai' } });
      assert.equal(selected.ready, true, String(baseUrl));
      const resolved = resolveReasonProviderFromConfig({ ai_models: { reason: route } });
      assert.equal(resolved.apiKey, 'env-openai', String(baseUrl));
      assert.equal(resolved.baseUrl?.replace(/\/+$/, ''), 'https://api.openai.com/v1', String(baseUrl));
    }

    const anthropic = resolveReasonProviderFromConfig({ ai_models: { reason: { provider: 'anthropic', model: 'm', baseUrl: 'https://api.anthropic.com' } } });
    assert.equal(anthropic.apiKey, 'env-anthropic');

    // No route: the existing environment fallback is unchanged.
    const fallback = resolveReasonProviderFromConfig(null);
    assert.equal(fallback.provider, 'openai');
    assert.equal(fallback.apiKey, 'env-openai');
  });
});

// ─── llm() ───

test('llm(): custom base URL with only an environment key throws before any request', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, async () => {
    await withFetch(chatReply, async (calls) => {
      await assert.rejects(
        llm({ task: 'extract', messages, orgConfig: { ai_models: { extract: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'http://gateway.lan/v1' } } } }),
        /openai API key is not configured/,
      );
      assert.equal(calls.length, 0);
    });
  });
});

test('llm(): custom base URL with a workspace key sends the workspace key', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, async () => {
    await withFetch(chatReply, async (calls) => {
      const result = await llm({ task: 'extract', messages, orgConfig: { api_keys: { openai: 'org-openai' }, ai_models: { extract: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'http://gateway.lan/v1' } } } });
      assert.equal(result.text, 'ok');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.url, 'http://gateway.lan/v1/chat/completions');
      assert.equal(calls[0]!.headers.authorization, 'Bearer org-openai');
    });
  });
});

test('llm(): standard base URL with an environment key sends the environment key', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, async () => {
    await withFetch(chatReply, async (calls) => {
      await llm({ task: 'extract', messages, orgConfig: { ai_models: { extract: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1/' } } } });
      await llm({ task: 'extract', messages, orgConfig: { ai_models: { extract: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: '   ' } } } });
      assert.equal(calls.length, 2);
      assert.equal(calls[0]!.url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(calls[0]!.headers.authorization, 'Bearer env-openai');
      assert.equal(calls[1]!.url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(calls[1]!.headers.authorization, 'Bearer env-openai');
    });
  });
});

test('llm(): OpenRouter honors a custom base URL with a workspace key and refuses the environment key there', async () => {
  await withSelfHostedEnv({ OPENROUTER_API_KEY: 'env-openrouter' }, async () => {
    await withFetch(chatReply, async (calls) => {
      const route = { provider: 'openrouter', model: 'openai/gpt-4o-mini', baseUrl: 'http://router.lan/api/v1' };
      await assert.rejects(llm({ task: 'extract', messages, orgConfig: { ai_models: { extract: route } } }), /openrouter API key is not configured/);
      assert.equal(calls.length, 0);
      await llm({ task: 'extract', messages, orgConfig: { api_keys: { openrouter: 'org-openrouter' }, ai_models: { extract: route } } });
      assert.equal(calls[0]!.url, 'http://router.lan/api/v1/chat/completions');
      assert.equal(calls[0]!.headers.authorization, 'Bearer org-openrouter');
      await llm({ task: 'extract', messages, orgConfig: { ai_models: { extract: { provider: 'openrouter', model: 'openai/gpt-4o-mini' } } } });
      assert.equal(calls[1]!.url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(calls[1]!.headers.authorization, 'Bearer env-openrouter');
    });
  });
});

// ─── embeddings ───

test('resolveEmbedConfig: custom base URL with no workspace key resolves no key', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, () => {
    const cfg = resolveEmbedConfig({ embed: { base_url: 'http://local-vllm:8000/v1' } }, 'env-openai');
    assert.equal(cfg.base_url, 'http://local-vllm:8000/v1');
    assert.equal(cfg.api_key, '');
  });
});

test('resolveEmbedConfig: custom base URL with a workspace key resolves the workspace key', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, () => {
    const cfg = resolveEmbedConfig({ api_keys: { openai: encrypt(' org-openai ') }, embed: { base_url: 'http://local-vllm:8000/v1' } }, 'env-openai');
    assert.equal(cfg.api_key, 'org-openai');
  });
});

test('resolveEmbedConfig: standard OpenAI address keeps the environment key fallback', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, () => {
    assert.equal(resolveEmbedConfig({ embed: { base_url: 'https://api.openai.com/v1' } }, 'env-openai').api_key, 'env-openai');
    assert.equal(resolveEmbedConfig({ embed: { base_url: 'https://api.openai.com/v1/' } }, 'env-openai').api_key, 'env-openai');
    assert.equal(resolveEmbedConfig({ embed: { base_url: 'https://api.openai.com/v1///' } }, 'env-openai').base_url, 'https://api.openai.com/v1');
    assert.equal(resolveEmbedConfig({ embed: { base_url: 'https://api.openai.com/v1///' } }, 'env-openai').api_key, 'env-openai');
    assert.equal(resolveEmbedConfig({ embed: { base_url: '   ' } }, 'env-openai').base_url, 'https://api.openai.com/v1');
    assert.equal(resolveEmbedConfig({ embed: { base_url: '   ' } }, 'env-openai').api_key, 'env-openai');
    assert.equal(resolveEmbedConfig({ embed: { base_url: 42 as any } }, 'env-openai').provider, 'off');
    assert.equal(resolveEmbedConfig({ embed: { base_url: 42 as any } }, 'env-openai').api_key, '');
    assert.equal(resolveEmbedConfig({}, 'env-openai').api_key, 'env-openai');
    // The default argument reads the install's environment key.
    assert.equal(resolveEmbedConfig({}).api_key, 'env-openai');
    // A workspace key still wins on the standard address.
    assert.equal(resolveEmbedConfig({ api_keys: { openai: encrypt('org-openai') } }, 'env-openai').api_key, 'org-openai');
  });
});

test('resolveEmbedConfig: an address that only mentions api.openai.com in its path is custom', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, () => {
    const cfg = resolveEmbedConfig({ embed: { base_url: 'https://custom.local/api.openai.com' } }, 'env-openai');
    assert.equal(cfg.api_key, '');
  });
});

test('embed(): standard address sends the environment key; no key on the standard address sends nothing', async () => {
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, async () => {
    await withFetch(embedReply, async (calls) => {
      const vec = await embed('hello', null);
      assert.equal(vec?.length, 1536);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.url, 'https://api.openai.com/v1/embeddings');
      assert.equal(calls[0]!.headers.authorization, 'Bearer env-openai');
    });
  });
  await withSelfHostedEnv({}, async () => {
    await withFetch(embedReply, async (calls) => {
      assert.equal(await embed('hello', null), null);
      assert.equal(calls.length, 0);
    });
  });
});

test('OpenAI reasoning models normalize whitespace-only baseUrl to standard address in llm() and createAgentMessage()', async () => {
  const responsesReply = () => Response.json({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  await withSelfHostedEnv({ OPENAI_API_KEY: 'env-openai' }, async () => {
    await withFetch(responsesReply, async (calls) => {
      const res1 = await llm({
        task: 'reason',
        messages,
        orgConfig: { ai_models: { reason: { provider: 'openai', model: 'gpt-5', baseUrl: '   ' } } },
      });
      assert.equal(res1.text, 'ok');
      const res2 = await createAgentMessage({
        resolved: { provider: 'openai', model: 'gpt-5', apiKey: 'env-openai', baseUrl: '   ' },
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxTokens: 64,
      });
      assert.equal(res2.content[0]?.type, 'text');
      assert.equal(calls.length, 2);
      assert.equal(calls[0]!.url, 'https://api.openai.com/v1/responses');
      assert.equal(calls[0]!.headers.authorization, 'Bearer env-openai');
      assert.equal(calls[1]!.url, 'https://api.openai.com/v1/responses');
      assert.equal(calls[1]!.headers.authorization, 'Bearer env-openai');
    });
  });
});

test('Anthropic custom baseUrl uses workspace key at custom address and refuses environment key fallback', async () => {
  const anthropicReply = () => Response.json({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5-20251001',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  await withSelfHostedEnv({ ANTHROPIC_API_KEY: 'env-anthropic' }, async () => {
    await withFetch(anthropicReply, async (calls) => {
      const route = { provider: 'anthropic' as const, model: 'claude-haiku-4-5-20251001', baseUrl: 'http://anthropic-gateway.lan/' };
      await assert.rejects(
        llm({ task: 'extract', messages, orgConfig: { ai_models: { extract: route } } }),
        /anthropic API key is not configured/,
      );
      assert.equal(calls.length, 0);

      const llmRes = await llm({
        task: 'extract',
        messages,
        orgConfig: { api_keys: { anthropic: 'org-anthropic' }, ai_models: { extract: route } },
      });
      assert.equal(llmRes.text, 'ok');

      const resolved = resolveReasonProviderFromConfig({
        api_keys: { anthropic: 'org-anthropic' },
        ai_models: { reason: route },
      });
      await createAgentMessage({
        resolved,
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxTokens: 64,
      });

      assert.equal(calls.length, 2);
      assert.equal(calls[0]!.url, 'http://anthropic-gateway.lan/v1/messages');
      assert.equal(calls[0]!.headers.authorization, 'Bearer org-anthropic');
      assert.equal(calls[1]!.url, 'http://anthropic-gateway.lan/v1/messages');
      assert.equal(calls[1]!.headers.authorization, 'Bearer org-anthropic');
    });
  });
});
