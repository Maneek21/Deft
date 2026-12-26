// A call to Anthropic ends within its deadline, as a call to any other
// provider does.
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAgentMessage } from '../src/lib/agent-llm.js';
import { llm } from '../src/lib/llm.js';

let answer: RequestListener = (_req, res) => { res.end(); };
const server = createServer((req, res) => { req.resume(); answer(req, res); });
let baseUrl = '';
const timeout = AbortSignal.timeout.bind(AbortSignal);
before(async () => {
  await new Promise<void>((ready) => { server.listen(0, '127.0.0.1', ready); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mock.method(AbortSignal, 'timeout', () => timeout(300));
});
after(async () => {
  mock.restoreAll();
  server.closeAllConnections();
  await new Promise((closed) => { server.close(closed); });
});

const route = { provider: 'anthropic', model: 'claude-sonnet-5-5' } as const;
const calls = {
  'a background call': () => llm({
    task: 'classify', messages: [{ role: 'user', content: 'hello' }],
    orgConfig: { api_keys: { anthropic: 'local-test' }, ai_models: { classify: { ...route, baseUrl } } },
  }),
  'a Defty call': () => createAgentMessage({
    resolved: { ...route, apiKey: 'local-test', baseUrl }, system: 'x', messages: [{ role: 'user', content: 'hello' }], tools: [], maxTokens: 10,
  }),
};
const answers: RequestListener[] = [
  (_req, res) => { res.writeHead(429, { 'retry-after': '60' }); res.end('{}'); },
  (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"content":'); },
];
for (const [call, run] of Object.entries(calls)) {
  test(`${call} ends within its deadline`, { timeout: 10_000 }, async () => {
    for (const listener of answers) {
      answer = listener;
      const outcome = await Promise.race([
        run().then(() => 'answered', () => 'failed'),
        new Promise<string>((late) => { setTimeout(late, 3_000, 'still waiting').unref(); }),
      ]);
      assert.equal(outcome, 'failed');
    }
  });
}
