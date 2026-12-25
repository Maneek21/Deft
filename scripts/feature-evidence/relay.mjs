// Only Chromium can slow a connection down by itself. For the other browsers this relay stands at the API's address and
// passes every byte on to it, so that its answers can be made slow without the page seeing another address.
import { connect, createServer } from 'node:net';
import { sleep } from './lib.mjs';

let speed = -1;
/** How many bytes a second come from the API from now on; as fast as they do without a number. */
export const setSpeed = (bytes = -1) => { speed = bytes; };

export async function startRelay(from, to) {
  const open = new Set();
  const server = createServer(async (near) => {
    const far = connect(to, 'localhost');
    for (const [one, other] of [[near, far], [far, near]]) {
      open.add(one);
      one.on('error', () => other.destroy());
      one.on('close', () => { open.delete(one); other.destroy(); });
    }
    near.pipe(far);
    try {
      for await (const chunk of far) {
        for (let at = 0; at < chunk.length && !near.destroyed; at += 8_192) {
          const part = chunk.subarray(at, at + 8_192);
          if (!near.write(part)) await new Promise((go) => { near.once('drain', go); near.once('close', go); });
          if (speed > 0) await sleep(part.length / speed * 1_000);
        }
      }
      near.end();
    } catch { near.destroy(); }
  });
  await new Promise((ready, wrong) => { server.once('error', wrong); server.listen(from, 'localhost', ready); });
  return () => new Promise((done) => { setSpeed(); server.close(done); for (const one of open) one.destroy(); });
}
