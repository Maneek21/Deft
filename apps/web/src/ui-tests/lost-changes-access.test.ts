/** Whether the text of a document whose last changes were lost may still be copied (lib/lost-changes.ts). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api } from '@/lib/api';
import { mayStillRead } from '@/lib/lost-changes';

test('an answer that the document may not be read ends the copying; no answer, or a server in trouble, does not', async (t) => {
  let answer: () => Promise<Response>;
  const asked = t.mock.method(api, 'fetch', (_path: string) => answer());
  for (const [status, may] of [[200, true], [401, false], [403, false], [404, false], [429, true], [500, true], [503, true]] as const) {
    answer = async () => new Response(null, { status });
    assert.equal(await mayStillRead('org\ndoc-1'), may, String(status));
  }
  for (const error of [new TypeError('no connection'), new DOMException('too long', 'TimeoutError')]) {
    answer = async () => { throw error; };
    assert.equal(await mayStillRead('org\ndoc-1'), true, error.name);
  }
  assert.equal(asked.mock.calls[0]!.arguments[0], '/api/documents/doc-1');
});
