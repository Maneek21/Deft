import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { cache, mutate } from 'swr/_internal';
import { refreshModuleCaches, registerModuleInfiniteCacheRevalidator } from '@/hooks/use-modules';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { clearSessionLocalData } from '@/lib/session-local-data';

// Which lists of records count as closed: those are forgotten when a record changes.
const open = (listKey: string, scope = 'ada') => registerModuleInfiniteCacheRevalidator(scope, 'contacts', async () => undefined, { listKey });
/** What the cache still has under `key` after a record of the app has changed. */
async function afterChange(key: string): Promise<unknown> {
  await mutate(key, 'kept', { revalidate: false });
  await refreshModuleCaches('contacts');
  return cache.get(key)?.data;
}
function signedIn(t: TestContext) {
  setActiveSessionCacheScope('ada');
  t.after(() => { clearSessionLocalData(); setActiveSessionCacheScope(null); });
}

test('a list is closed once nobody shows it', async (t) => {
  signedIn(t);
  const [first, second] = [open('one'), open('one')];
  first();
  assert.equal(await afterChange('one'), 'kept');
  second();
  assert.equal(await afterChange('one'), undefined);
});

test('the end of a session forgets the closed lists, and the ones that close with it', async (t) => {
  signedIn(t);
  open('closed before')();
  const shown = open('closed by it');
  setActiveSessionCacheScope(null);
  clearSessionLocalData();
  shown();
  setActiveSessionCacheScope('ben');
  assert.equal(await afterChange('closed before'), 'kept');
  assert.equal(await afterChange('closed by it'), 'kept');
});
