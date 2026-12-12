import assert from 'node:assert/strict';
import test, { beforeEach, mock } from 'node:test';

const clip = { id: 'clip', org_id: 'org', message_id: 'message', space_id: 'space',
  file_key: 'sample.webm', duration_s: 4, context_type: 'project' };
let saved: Record<string, unknown>;
beforeEach(() => { saved = {}; });
const select = {
  from: () => select, innerJoin: () => select, where: () => select, limit: () => [clip],
};
function fake(path: string, namedExports: Record<string, unknown>) {
  mock.module(new URL(`../src/${path}.js`, import.meta.url).href, { namedExports });
}
fake('lib/db', { db: {
  select: () => select,
  update: () => ({ set: (fields: object) => ({ where: () => {
    Object.assign(saved, fields);
    return { returning: () => [] };
  } }) }),
} });
fake('lib/uploaded-media', { clipFiles: { locate: () => '/synthetic/clips/sample.webm' } });
let unavailable = false;
fake('lib/transcription', { transcribe: async (path: string) => {
  if (unavailable) throw new Error(`ENOENT: cannot open '${path}'`);
  return { text: 'Hello.', segments: [], duration_s: 4, model: 'fixture' };
} });
fake('lib/llm', { llm: assert.fail });
fake('lib/org-ai-config', { getOrgAIConfig: assert.fail });
fake('lib/task-visibility', {
  guestTaskScopeSql: assert.fail, unrestrictedTaskCondition: assert.fail, visibleTaskCondition: assert.fail,
});
fake('lib/plain-text', { toPlainText: assert.fail, truncatePlainText: assert.fail });
fake('lib/agent-message-run-details', { emitCurrentMessageToSpaceViewers: assert.fail });
fake('socket', { getIO: assert.fail });

const { handleClipProcess } = await import('../src/workers/handlers/clip-process.js');
const job = { data: { clip_id: clip.id, org_id: clip.org_id } } as never;

test('a missing transcript leaves audio ready with a neutral explanation', async () => {
  unavailable = true;
  await handleClipProcess(job);
  assert.equal(saved.status, 'ready');
  assert.equal(saved.error, 'A transcript is unavailable for this voice clip.');
  assert.doesNotMatch(JSON.stringify(saved), /ENOENT|synthetic/);
});

test('a successful transcription keeps the text without a failure message', async () => {
  unavailable = false;
  await handleClipProcess(job);
  assert.equal(saved.status, 'ready');
  assert.equal(saved.transcript, 'Hello.');
  assert.equal(saved.error, undefined);
});
