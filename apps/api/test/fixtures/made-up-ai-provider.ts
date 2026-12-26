import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export type AskedProvider = { path: string; headers: IncomingMessage['headers']; body: any };
export type MadeUpKind = 'anthropic' | 'openai' | 'openai-responses' | 'ollama';

/** What `/api/show` of Ollama says about an ordinary model on its own server. */
export const OLLAMA_MODEL = {
  template: '{{ if .System }}<|system|>{{ .System }}{{ end }}{{ range .Messages }}<|{{ .Role }}|>{{ .Content }}{{ end }}', details: { format: 'gguf', family: 'llama' },
  model_info: { 'general.architecture': 'llama', 'llama.context_length': 131_072 },
};

/** A finished answer in the shape each provider has. `change` goes over it. */
export function madeUpAnswer(kind: MadeUpKind, text: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  const plain = {
    anthropic: { id: 'msg_1', type: 'message', role: 'assistant', model: 'made-up', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 120, output_tokens: 30 } },
    openai: { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 30 } },
    'openai-responses': { status: 'completed', output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 120, output_tokens: 30 } },
    ollama: { message: { role: 'assistant', content: text }, done: true, done_reason: 'stop', prompt_eval_count: 120, eval_count: 30 },
  }[kind];
  return { ...plain, ...change };
}

/**
 * An AI provider on this machine that answers as `answer` says. It keeps what
 * it was asked. `/api/show` of Ollama is answered from `model`, and is in
 * `shown`, not in `asked`.
 */
export async function madeUpProvider(kind: MadeUpKind, answer?: (req: IncomingMessage, res: ServerResponse, asked: AskedProvider) => unknown) {
  const provider = {
    url: '', baseUrl: '', asked: [] as AskedProvider[], shown: [] as AskedProvider[], model: OLLAMA_MODEL as Record<string, unknown>,
    answer: answer ?? (() => madeUpAnswer(kind, 'Friday suits me.')),
    /** Resolves when there have been `count` questions. */
    async until(count: number) { while (provider.asked.length < count) await new Promise((resolve) => setImmediate(resolve)); },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const asked = { path: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') };
      if (req.url!.endsWith('/api/show')) {
        provider.shown.push(asked);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(provider.model));
        return;
      }
      provider.asked.push(asked);
      const said = await provider.answer(req, res, asked);
      if (said === undefined || res.writableEnded) return;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(said));
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  provider.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  provider.baseUrl = kind === 'openai' || kind === 'openai-responses' ? `${provider.url}/v1` : provider.url;
  return provider;
}
