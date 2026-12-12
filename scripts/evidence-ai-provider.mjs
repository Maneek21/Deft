// Evidence run only. Loaded into the API process (NODE_OPTIONS --import). It
// stands in for one AI provider so the run needs no real key:
//   real     requests go out to the provider unchanged (a made-up key is
//            refused by the provider itself);
//   offline  the provider cannot be reached;
//   accept   the provider accepts the key and a fixed model answers.
// The mode is the first line of the file EVIDENCE_AI_MODE_FILE. Every other
// request leaves unchanged.
import { readFileSync } from 'node:fs';

const realFetch = globalThis.fetch;
const modeFile = process.env.EVIDENCE_AI_MODE_FILE;
const currentMode = () => {
  try { return readFileSync(modeFile, 'utf8').trim() || 'real'; } catch { return 'real'; }
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const textOf = (item) => typeof item?.content === 'string' ? item.content
  : Array.isArray(item?.content) ? item.content.map((part) => part?.text ?? '').join(' ') : '';

function modelAnswer(body) {
  const usage = { input_tokens: 10, output_tokens: 10 };
  const input = Array.isArray(body.input) ? body.input : [];
  const question = textOf(input.filter((item) => item.role === 'user').at(-1));
  const hasTaskTool = (body.tools ?? []).some((tool) => tool.name === 'create_task');
  const toolAnswered = input.some((item) => item.type === 'function_call_output');
  if (hasTaskTool && !toolAnswered && /create a task/i.test(question)) {
    return { status: 'completed', usage, output: [{ type: 'function_call', call_id: 'call_1', name: 'create_task',
      arguments: JSON.stringify({ title: 'Order the new badges' }) }] };
  }
  return { status: 'completed', usage, output: [{ type: 'message', content: [{ type: 'output_text',
    text: hasTaskTool || (body.tools ?? []).length ? 'Good morning! I can answer again. What would you like to look at first?' : '{}' }] }] };
}

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const mode = currentMode();
  if (url.hostname !== 'api.openai.com' || mode === 'real') return realFetch(input, init);
  if (mode === 'offline') throw new TypeError('fetch failed');
  if (url.pathname === '/v1/models') return json({ object: 'list', data: [] });
  if (url.pathname === '/v1/responses') return json(modelAnswer(JSON.parse(String(init?.body ?? '{}'))));
  if (url.pathname === '/v1/chat/completions') {
    return json({ choices: [{ message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  }
  return json({ error: { message: 'Not part of this run' } }, 404);
};
