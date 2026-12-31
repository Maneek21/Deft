import assert from 'node:assert/strict';
import test from 'node:test';
import { tryChatWrite } from './chat-write';

const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

test('a pin that is there already is done', async () => {
  assert.deepEqual(await tryChatWrite(answer(409, { error: 'Already pinned', code: 'ALREADY_PINNED' }), [409]), { done: true, said: null });
});

test('an archived space takes no pin: the write is not done and the server\'s sentence is kept', async () => {
  assert.deepEqual(await tryChatWrite(answer(409, { error: 'This space is archived', code: 'SPACE_ARCHIVED' }), [409]),
    { done: false, said: 'This space is archived', archived: true });
});

test('an answer of a settled kind without a body is done', async () => {
  assert.deepEqual(await tryChatWrite(async () => new Response(null, { status: 404 }), [404]), { done: true, said: null });
});
