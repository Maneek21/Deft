/** Child live-editing server on an ephemeral port for interrupted-save tests. */
import { createServer } from 'node:http';
import { setCollabLimitsForTest } from '../../src/collab/limits.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';
import { setEncodeCallObserver } from './size-warning-wrapper.js';

process.once('disconnect', () => process.exit(1));

if (!safeTestDatabaseUrl()) {
  throw new Error('Set DEFT_TEST_DATABASE_URL to a disposable test database');
}

setEncodeCallObserver((call, mismatch) => {
  process.send?.({
    phase: 'encode',
    stateBase64: Buffer.from(call.state).toString('base64'),
    expectedBytes: call.expectedBytes,
    hadNoticeBefore: call.hadNoticeBefore,
    hasNoticeAfter: call.hasNoticeAfter,
    mismatch,
  });
});

const warnBytes = process.env.DEFT_TEST_WARN_BYTES ? Number(process.env.DEFT_TEST_WARN_BYTES) : undefined;
setCollabLimitsForTest({
  unloadAfterMs: 200,
  ...(warnBytes !== undefined && Number.isFinite(warnBytes) ? { docWarnBytes: warnBytes } : {}),
});

const { collabTestSeams, getCollabServer } = await import('../../src/collab/server.js');
const { setupSocket } = await import('../../src/socket.js');
collabTestSeams.derivedEveryMs = 0;

const server = createServer();
setupSocket(server, { recordLastSeen: () => {} });
getCollabServer().attach(server);

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as { port: number }).port;
process.send?.({ phase: 'ready', url: `ws://127.0.0.1:${port}/api/collab` });
