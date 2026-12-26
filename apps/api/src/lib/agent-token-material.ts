import { randomBytes } from 'node:crypto';
import { keyHashing } from './password-hashing.js';

const CHANNEL_TOKEN_ROUNDS = 10;

export async function prepareAgentChannelToken() {
  const raw = `deft_ch_${randomBytes(32).toString('base64url')}`;
  return { raw, hash: await keyHashing.hash(raw, CHANNEL_TOKEN_ROUNDS) };
}

export async function prepareEmployeeApiKey() {
  const raw = `deft_${randomBytes(32).toString('hex')}`;
  return { raw, hash: await keyHashing.hash(raw, 12) };
}

// With a burst of rotations some keys are hashed on the event loop
// (password-hashing.ts), where their time slices add up, starving active
// transactions while other requests wait for a connection. Pace only preparation outside the management lock.
// Keep neither a key nor a failed request in the queue tail.
let rotationReady = Promise.resolve();
export function prepareRotatedToken(kind: 'channel' | 'mcp') {
  const prepared = rotationReady.then(kind === 'channel' ? prepareAgentChannelToken : prepareEmployeeApiKey);
  rotationReady = prepared.then(() => undefined, () => undefined);
  return prepared;
}
