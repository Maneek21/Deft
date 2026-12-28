import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from '../src/lib/env.js';
import { transcribe } from '../src/lib/transcription.js';
import { clipFormatOfFile, clipFormatOfType } from '../src/lib/clip-format.js';

const TRANSCRIPTION_ENV = [
  'TRANSCRIPTION_PROVIDER',
  'TRANSCRIPTION_OPENAI_BASE_URL',
  'TRANSCRIPTION_OPENAI_MODEL',
  'TRANSCRIPTION_OPENAI_API_KEY',
  'OPENAI_API_KEY',
] as const;

async function withClip(t: import('node:test').TestContext, overrides: Partial<Record<(typeof TRANSCRIPTION_ENV)[number], string>>) {
  const saved = Object.fromEntries(TRANSCRIPTION_ENV.map((key) => [key, env[key]]));
  t.after(() => Object.assign(env, saved));
  Object.assign(env, {
    TRANSCRIPTION_PROVIDER: 'openai',
    TRANSCRIPTION_OPENAI_BASE_URL: '',
    TRANSCRIPTION_OPENAI_MODEL: '',
    TRANSCRIPTION_OPENAI_API_KEY: '',
    OPENAI_API_KEY: '',
    ...overrides,
  });
  const dir = await mkdtemp(join(tmpdir(), 'deft-transcription-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clip = join(dir, 'clip.webm');
  await writeFile(clip, Buffer.from('fake audio'));
  return clip;
}

function captureFetch(t: import('node:test').TestContext) {
  const calls: { url: string; headers: Headers; form: FormData }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), form: init.body as FormData });
    return Response.json({
      text: ' hello ',
      language: 'english',
      duration: 1.5,
      segments: [{ start: 0.2, end: 1.4, text: ' hello ' }],
    });
  });
  return calls;
}

test('openai transcription keeps api.openai.com, whisper-1 and OPENAI_API_KEY by default', async (t) => {
  const clip = await withClip(t, { OPENAI_API_KEY: 'sk-openai' });
  const calls = captureFetch(t);

  const result = await transcribe(clip);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(calls[0].headers.get('authorization'), 'Bearer sk-openai');
  assert.equal(calls[0].form.get('model'), 'whisper-1');
  assert.equal(calls[0].form.get('response_format'), 'verbose_json');
  assert.deepEqual(result, {
    text: ' hello ',
    segments: [{ start: 0.2, end: 1.4, text: 'hello' }],
    language: 'english',
    model: 'whisper-1',
    duration_s: 1.5,
  });
});

test('openai transcription targets a configured OpenAI-compatible endpoint, model and key', async (t) => {
  const clip = await withClip(t, {
    OPENAI_API_KEY: 'sk-openai',
    TRANSCRIPTION_OPENAI_BASE_URL: 'https://llm.example.test/v1/',
    TRANSCRIPTION_OPENAI_MODEL: 'whisper-large-v3-turbo',
    TRANSCRIPTION_OPENAI_API_KEY: 'sk-proxy',
  });
  const calls = captureFetch(t);

  const result = await transcribe(clip);

  assert.equal(calls[0].url, 'https://llm.example.test/v1/audio/transcriptions');
  assert.equal(calls[0].headers.get('authorization'), 'Bearer sk-proxy');
  assert.equal(calls[0].form.get('model'), 'whisper-large-v3-turbo');
  assert.equal(result.model, 'whisper-large-v3-turbo');
});

test('a model that gives the words alone is asked for them alone', async (t) => {
  const clip = await withClip(t, { OPENAI_API_KEY: 'sk-openai', TRANSCRIPTION_OPENAI_MODEL: 'gpt-transcribe' });
  const forms: FormData[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    forms.push(init.body as FormData);
    return Response.json({ text: 'Hallo', languages: [{ code: 'de' }] });
  });
  assert.deepEqual(await transcribe(clip), { text: 'Hallo', segments: [], language: 'de', model: 'gpt-transcribe', duration_s: 0 });
  assert.equal(forms[0]!.get('response_format'), 'json');
  assert.equal(forms[0]!.has('timestamp_granularities[]'), false, 'only whisper-1 takes it');
});

test('a keyless self-hosted endpoint is called without an Authorization header', async (t) => {
  const clip = await withClip(t, { TRANSCRIPTION_OPENAI_BASE_URL: 'http://whisper.internal:8000/v1' });
  const calls = captureFetch(t);

  await transcribe(clip);

  assert.equal(calls[0].url, 'http://whisper.internal:8000/v1/audio/transcriptions');
  assert.equal(calls[0].headers.has('authorization'), false);
});

test('api.openai.com without any key still fails before sending audio', async (t) => {
  const clip = await withClip(t, {});
  const calls = captureFetch(t);

  await assert.rejects(transcribe(clip), /OPENAI_API_KEY not set for transcription/);
  assert.equal(calls.length, 0);
});

test('a refused transcription never carries the provider response, which can quote part of the key (12.5.4)', async (t) => {
  // The failure message is stored on the clip, which every viewer of the clip
  // can read. OpenAI's answer to a rejected key quotes the key's last characters.
  const clip = await withClip(t, { OPENAI_API_KEY: 'sk-proj-secretQ7xZ' });
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { error: { message: 'Incorrect API key provided: sk-proj-********Q7xZ.', code: 'invalid_api_key' } },
    { status: 401 },
  ));
  await assert.rejects(transcribe(clip), (error: Error) => {
    assert.doesNotMatch(error.message, /Q7xZ|Incorrect API key/);
    assert.match(error.message, /401/);
    return true;
  });
  const saved = env.TRANSCRIPTION_PROVIDER;
  t.after(() => { env.TRANSCRIPTION_PROVIDER = saved; });
  const savedDeepgram = env.DEEPGRAM_API_KEY;
  t.after(() => { env.DEEPGRAM_API_KEY = savedDeepgram; });
  Object.assign(env, { TRANSCRIPTION_PROVIDER: 'deepgram', DEEPGRAM_API_KEY: 'dg-secretK3yQ' });
  t.mock.method(globalThis, 'fetch', async () => new Response('{"err_msg":"Invalid credentials: dg-...K3yQ"}', { status: 401 }));
  await assert.rejects(transcribe(clip), (error: Error) => {
    assert.doesNotMatch(error.message, /K3yQ|Invalid credentials/);
    return true;
  });
});

test('a recording is sent to each provider as the format it is in, not always as webm', async (t) => {
  // Safari before 18.4 records mp4 (169).
  const webm = await withClip(t, { OPENAI_API_KEY: 'sk-openai' });
  const mp4 = webm.replace(/webm$/, 'mp4');
  await writeFile(mp4, Buffer.from('fake audio'));
  const saved = { DEEPGRAM_API_KEY: env.DEEPGRAM_API_KEY, WHISPER_URL: env.WHISPER_URL };
  t.after(() => Object.assign(env, saved));
  Object.assign(env, { DEEPGRAM_API_KEY: 'dg-key', WHISPER_URL: 'http://whisper.internal:9000' });
  const calls = captureFetch(t);
  for (const provider of ['openai', 'local', 'deepgram'] as const) {
    env.TRANSCRIPTION_PROVIDER = provider;
    await transcribe(webm);
    await transcribe(mp4);
  }
  const sent = calls.map(({ headers, form }) => (form instanceof FormData ? (form.get('file') as File).name : headers.get('content-type')));
  assert.deepEqual(sent, ['audio.webm', 'audio.mp4', 'audio.webm', 'audio.mp4', 'audio/webm', 'audio/mp4']);
});

test('the stored format follows the type the browser gave; anything unknown is kept as webm', () => {
  for (const [type, format] of [['audio/webm;codecs=opus', 'webm'], ['audio/mp4;codecs=mp4a.40.2', 'mp4'], ['AUDIO/MP4', 'mp4'],
    ['audio/ogg;codecs=opus', 'ogg'], ['', 'webm'], ['text/html', 'webm'], ['audio/../../x', 'webm']] as const) {
    assert.equal(clipFormatOfType(type), format, type);
  }
  assert.equal(clipFormatOfFile('1b.mp4'), 'mp4');
  assert.equal(clipFormatOfFile('1b.webm'), 'webm');
  assert.equal(clipFormatOfFile('1b.constructor'), 'webm');
});

test('the day OpenAI ends whisper-1, the default goes on with its successor by itself', async (t) => {
  // Last in the process of this file: from then on whisper-1 is not asked again.
  const clip = await withClip(t, { TRANSCRIPTION_OPENAI_BASE_URL: 'http://whisper.internal:8000/v1', OPENAI_API_KEY: 'sk-openai' });
  const asked: string[] = [];
  let refusal: { status: number; code: string } = { status: 404, code: 'model_not_found' };
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const model = String((init.body as FormData).get('model'));
    asked.push(model);
    return model === 'whisper-1' ? Response.json({ error: { code: refusal.code } }, { status: refusal.status }) : Response.json({ text: 'Hello' });
  });
  const askedFor = async () => { asked.length = 0; await transcribe(clip).catch(() => undefined); return asked.join(); };

  assert.equal(await askedFor(), 'whisper-1', 'another service answers for its own models');
  env.TRANSCRIPTION_OPENAI_BASE_URL = '';
  for (refusal of [{ status: 401, code: 'invalid_api_key' }, { status: 429, code: 'insufficient_quota' }, { status: 400, code: 'invalid_file' }, { status: 500, code: '' }]) {
    assert.equal(await askedFor(), 'whisper-1', `${refusal.status} is no word on the model`);
  }
  env.TRANSCRIPTION_OPENAI_MODEL = 'whisper-1';
  refusal = { status: 404, code: 'model_not_found' };
  assert.equal(await askedFor(), 'whisper-1', 'a model somebody chose is never replaced');
  env.TRANSCRIPTION_OPENAI_MODEL = '';
  refusal = { status: 404, code: '' };
  for (const time of ['once', 'again']) assert.equal(await askedFor(), 'whisper-1,gpt-transcribe', `a 404 without a word on the model, ${time}`);
  refusal = { status: 403, code: 'model_not_found' };
  assert.equal(await askedFor(), 'whisper-1,gpt-transcribe');
  assert.equal((await transcribe(clip)).text, 'Hello');
  assert.equal(await askedFor(), 'gpt-transcribe', 'and is not asked for the old one each time');
});
