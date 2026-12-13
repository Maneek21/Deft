import assert from 'node:assert/strict';
import test from 'node:test';
import { readSignInResponse } from './sign-in-response';

test('sign-in and sign-up show a temporary service message for a restart page', async () => {
  for (const fallback of ['Login failed', 'Signup failed']) {
    const response = new Response('<html>Restarting</html>', { status: 503 });
    await assert.rejects(readSignInResponse(response, fallback), {
      message: 'Deft is temporarily unavailable. Try again in a moment.',
    });
  }
});

test('structured errors keep their message or the original form fallback', async () => {
  const response = Response.json({ error: 'Example message' }, { status: 400 });
  await assert.rejects(readSignInResponse(response, 'Login failed'), { message: 'Example message' });
  await assert.rejects(readSignInResponse(Response.json({}, { status: 400 }), 'Signup failed'), {
    message: 'Signup failed',
  });
});
