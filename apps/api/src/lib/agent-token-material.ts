import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';

const CHANNEL_TOKEN_ROUNDS = 10;

export async function prepareAgentChannelToken() {
  const raw = `deft_ch_${randomBytes(32).toString('base64url')}`;
  return { raw, hash: await bcrypt.hash(raw, CHANNEL_TOKEN_ROUNDS) };
}

export async function prepareEmployeeApiKey() {
  const raw = `deft_${randomBytes(32).toString('hex')}`;
  return { raw, hash: await bcrypt.hash(raw, 12) };
}
