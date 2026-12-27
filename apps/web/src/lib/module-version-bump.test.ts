import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bumpPatchIfUnchanged,
  checkModuleManifestEdit,
  compareVersions,
  fetchModuleCheck,
  nextPatchVersion,
  saveModuleManifestEdit,
  tryModuleManifestEdit,
} from './module-version-bump';

const DIGEST = `sha256:${'b'.repeat(64)}`;

function source(version: string, extra: Record<string, unknown> = {}) {
  return `${JSON.stringify({
    schema_version: '1',
    id: 'workspace.hiring',
    slug: 'hiring',
    version,
    name: 'Hiring',
    collections: [{ key: 'candidates', name: 'Candidates', fields: [{ key: 'name', label: 'Name', type: 'text' }] }],
    ...extra,
  }, null, 2)}\n`;
}

test('the next patch version follows the active one', () => {
  assert.equal(nextPatchVersion('1.2.3'), '1.2.4');
  assert.equal(nextPatchVersion('1.2.3-beta.1'), '1.2.3');
  assert.equal(nextPatchVersion('not a version'), null);
});

test('an unchanged version is bumped in place, keeping the rest of the text', () => {
  const edited = source('1.0.0').replace('"Hiring"', '"Hiring team"');
  const bumped = bumpPatchIfUnchanged(edited, '1.0.0');
  assert.equal(bumped, edited.replace('"version": "1.0.0"', '"version": "1.0.1"'));
  // A version the person changed, and text that is not JSON, are left alone.
  assert.equal(bumpPatchIfUnchanged(source('2.0.0'), '1.0.0'), source('2.0.0'));
  assert.equal(bumpPatchIfUnchanged('{ not json', '1.0.0'), '{ not json');
});

test('only the top-level version is bumped, even when a nested value is also called version', () => {
  const edited = `{"collections":[{"key":"c","name":"C","fields":[{"key":"version","label":"Version","type":"text","default":"1.0.0"}]}],"schema_version":"1","id":"workspace.hiring","slug":"hiring","version":"1.0.0","name":"Hiring"}`;
  const bumped = JSON.parse(bumpPatchIfUnchanged(edited, '1.0.0')) as { version: string; collections: Array<{ fields: Array<{ default: string }> }> };
  assert.equal(bumped.version, '1.0.1');
  assert.equal(bumped.collections[0]!.fields[0]!.default, '1.0.0');
});

test('the check explains a bad edit in plain lines and refuses an identity change', async () => {
  const bad = await checkModuleManifestEdit(source('1.0.0', { script: 'x' }), { version: '1.0.0', moduleId: 'workspace.hiring', slug: 'hiring' });
  assert.equal(bad.ok, false);
  assert.deepEqual(!bad.ok && bad.lines, ['App file: unknown key "script": remove it']);

  const renamed = await checkModuleManifestEdit(source('1.0.0').replace('"slug": "hiring"', '"slug": "hiring-new"'), {
    version: '1.0.0', moduleId: 'workspace.hiring', slug: 'hiring',
  });
  assert.equal(renamed.ok, false);
  assert.match(!renamed.ok ? renamed.lines[0]! : '', /id and slug cannot change/);

  const good = await checkModuleManifestEdit(source('1.0.0'), { version: '1.0.0', moduleId: 'workspace.hiring', slug: 'hiring' });
  assert.equal(good.ok, true);
  assert.equal(good.ok && good.preview.version, '1.0.1');
  assert.equal(good.ok && good.bumped, true);
});

test('save posts the bumped file with If-Match and returns the saved text', async () => {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const fetch = async (path: string, init: RequestInit) => {
    calls.push({ path, init });
    return new Response(JSON.stringify({ module: { slug: 'hiring' } }), { status: 200 });
  };
  const result = await saveModuleManifestEdit({ slug: 'hiring', source: source('1.0.0'), activeDigest: DIGEST, activeVersion: '1.0.0', fetch });
  assert.equal(result.version, '1.0.1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, '/api/modules/hiring/upgrade');
  const headers = new Headers(calls[0]!.init.headers);
  assert.equal(headers.get('If-Match'), DIGEST);
  assert.equal(headers.get('Content-Type'), 'application/json');
  assert.equal(JSON.parse(String(calls[0]!.init.body)).version, '1.0.1');
  assert.equal(result.source, calls[0]!.init.body);
});

test('save never sends a file the check refused', async () => {
  let called = false;
  const fetch = async () => { called = true; return new Response('{}'); };
  await assert.rejects(
    () => saveModuleManifestEdit({ slug: 'hiring', source: '{ nope', activeDigest: DIGEST, activeVersion: '1.0.0', fetch }),
    /isn't valid JSON near line 1/,
  );
  assert.equal(called, false);
});

test('a stale digest and records that do not fit come back as readable text', async () => {
  const stale = async () => new Response(JSON.stringify({
    error: 'The app changed before the update started. Refresh and try again.', code: 'MODULE_MANIFEST_STALE',
  }), { status: 409 });
  await assert.rejects(
    () => saveModuleManifestEdit({ slug: 'hiring', source: source('1.0.0'), activeDigest: DIGEST, activeVersion: '1.0.0', fetch: stale }),
    (error: unknown) => error instanceof Error && error.message === 'The app changed before the update started. Refresh and try again.',
  );
  const lines = ['Candidates → Email: now required, but empty in "Dana Example" and "Sam Sample"'];
  const misfit = async () => new Response(JSON.stringify({
    error: lines[0], code: 'MODULE_VALIDATION_ERROR', details: { lines, record_count: 2 },
  }), { status: 400 });
  await assert.rejects(
    () => saveModuleManifestEdit({ slug: 'hiring', source: source('1.0.0'), activeDigest: DIGEST, activeVersion: '1.0.0', fetch: misfit }),
    (error: unknown) => error instanceof Error && error.message === MISFIT_TEXT(2, 'records in this app do', lines[0]!),
  );
});

const MISFIT_TEXT = (count: number, who: string, line: string) => `The file is fine, but ${count} ${who} not fit it:\n${line}\n`
  + 'Nothing was saved. Fix that in the app first, in archived records too, or change the file so that it fits.';

test('Check and Save both name the reminders that the update stops', async () => {
  const answer = async () => new Response(JSON.stringify({ module: {}, stopped_reminders: ['Candidates: 1 day before Interview'] }));
  const edit = { slug: 'hiring', source: source('1.0.0'), activeDigest: DIGEST, activeVersion: '1.0.0' };
  const checked = await tryModuleManifestEdit({ ...edit, fetch: answer });
  assert.equal(checked.ok && checked.stopped, ' A reminder will stop, because the app will no longer have what it needs: Candidates: 1 day before Interview.');
  assert.equal((await saveModuleManifestEdit({ ...edit, fetch: answer })).stopped, ' A reminder stopped, because the app no longer has what it needs: Candidates: 1 day before Interview.');
  const quiet = async () => new Response('{"ok":true}');
  const silent = await tryModuleManifestEdit({ ...edit, fetch: quiet });
  assert.equal(silent.ok && silent.stopped, '');
  assert.equal((await saveModuleManifestEdit({ ...edit, fetch: quiet })).stopped, '');
});

test('Check asks the server for the same update as Save, and answers in the same words', async () => {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  let answer = () => new Response('{"ok":true}');
  const fetch = async (path: string, init: RequestInit) => { calls.push({ path, init }); return answer(); };
  const edit = { slug: 'hiring', source: source('1.0.0'), activeDigest: DIGEST, activeVersion: '1.0.0', fetch };
  const good = await tryModuleManifestEdit(edit);
  assert.equal(good.ok && good.preview.version, '1.0.1');
  await saveModuleManifestEdit(edit);
  assert.deepEqual(calls.map((call) => call.path), ['/api/modules/hiring/upgrade/check', '/api/modules/hiring/upgrade']);
  const { signal, ...checkInit } = calls[0]!.init;
  assert.ok(signal, 'a Check can be stopped');
  assert.deepEqual(checkInit, calls[1]!.init);

  const one = ['Candidates → Stage: has a value the new version does not allow in "Dana Example"'];
  const refusals: Array<[number, unknown, string, string?]> = [
    [429, { error: 'Another check is running. Try again in a few seconds.', code: 'MODULE_CHECK_BUSY' }, 'Another check is running. Try again in a few seconds.'],
    [400, { error: one[0], code: 'MODULE_VALIDATION_ERROR', details: { lines: one, record_count: 1 } }, MISFIT_TEXT(1, 'record in this app does', one[0]!)],
    [409, { error: 'Existing links in role do not fit version 1.0.1 of the app', code: 'MODULE_VALIDATION_ERROR' },
      'The file is fine, but what is already in this app does not fit it:\nExisting links in role do not fit version 1.0.1 of the app\n'
      + 'Nothing was saved. Fix that in the app first, in archived records too, or change the file so that it fits.'],
    [403, { error: 'Only workspace owners and admins can manage apps', code: 'MODULE_ACCESS_DENIED' }, 'Only workspace owners and admins can manage apps'],
    [500, null, 'Unable to save Hiring.', 'Unable to check Hiring.'],
  ];
  for (const [status, body, text, checkText = text] of refusals) {
    answer = () => new Response(JSON.stringify(body), { status });
    const refused = await tryModuleManifestEdit(edit);
    assert.equal(!refused.ok && refused.lines.join('\n'), checkText);
    await assert.rejects(() => saveModuleManifestEdit(edit), (error: unknown) => error instanceof Error && error.message === text);
  }

  // A file that is wrong by itself is never sent.
  const sent = calls.length;
  assert.equal((await tryModuleManifestEdit({ ...edit, source: '{ nope' })).ok, false);
  assert.equal(calls.length, sent);
});

test('a lower version, or one that changes only build metadata, is refused by the check', async () => {
  const lower = await checkModuleManifestEdit(source('0.9.0'), { version: '1.0.0', moduleId: 'workspace.hiring', slug: 'hiring' });
  assert.deepEqual(!lower.ok && lower.lines, ['version: must be higher than the installed 1.0.0, such as 1.0.1']);
  const build = await checkModuleManifestEdit(source('1.0.0+build.7'), { version: '1.0.0', moduleId: 'workspace.hiring', slug: 'hiring' });
  assert.equal(build.ok, false);
  const pre = await checkModuleManifestEdit(source('1.1.0-beta.1'), { version: '1.0.0', moduleId: 'workspace.hiring', slug: 'hiring' });
  assert.equal(pre.ok, true);
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1')! > 0, true);
  assert.equal(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')! < 0, true);
});

test('a Check that gets no answer stops after a minute and says that nothing was saved', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  const silent = (_path: string, init: RequestInit) => { signals.push(init.signal!); return new Promise<Response>(() => {}); };
  const late = /could not be finished\. Nothing was saved\./;
  const asked = [
    tryModuleManifestEdit({ slug: 'hiring', source: source('1.0.0'), activeDigest: DIGEST, activeVersion: '1.0.0', fetch: silent }),
    fetchModuleCheck('/api/modules/hiring/upgrade/check', { method: 'POST' }, silent),
  ].map((check) => check.then(() => 'answered', (error: Error) => error.message));
  while (signals.length < 2) await new Promise((done) => setImmediate(done));
  t.mock.timers.tick(59_000);
  assert.deepEqual(signals.map((signal) => signal.aborted), [false, false]);
  t.mock.timers.tick(1_000);
  for (const said of await Promise.all(asked)) assert.match(said, late);
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true]);
});
