import assert from 'node:assert/strict';
import test from 'node:test';
import { trySave } from './try-save';

const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

test('a save says why a text that is too long was refused, and nothing when it worked', async () => {
  assert.equal(await trySave(answer(201, { id: 'c1' }), 'Not saved.'), null);
  const error = 'Comment is too long (50,000 characters max).';
  assert.equal(await trySave(answer(400, { error, code: 'TEXT_TOO_LONG' }), 'Not saved.'), error);
});

test('any other failure, or no answer at all, uses plain words', async () => {
  assert.equal(await trySave(answer(400, { error: 'Invalid input', code: 'VALIDATION_ERROR' }), 'Not saved.'), 'Not saved.');
  assert.equal(await trySave(async () => new Response('<html>', { status: 502 }), 'Not saved.'), 'Not saved.');
  assert.equal(await trySave(async () => { throw new TypeError('Failed to fetch'); }, 'Not saved.'), 'Not saved.');
});
