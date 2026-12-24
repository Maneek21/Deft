// Runs bcrypt for password-hashing.ts in a worker thread. Plain JavaScript that
// needs only bcryptjs. A failure is answered without its cause.
import { parentPort } from 'node:worker_threads';
import bcrypt from 'bcryptjs';

parentPort.on('message', ({ value, hash, rounds }) => {
  let answer;
  try {
    answer = { ok: true, result: hash === undefined ? bcrypt.hashSync(value, rounds) : bcrypt.compareSync(value, hash) };
  } catch {
    answer = { ok: false };
  }
  parentPort.postMessage(answer);
});
