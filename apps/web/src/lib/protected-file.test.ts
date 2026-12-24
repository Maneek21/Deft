import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchProtectedFile, fetchProtectedPicture, protectedFilePath } from './protected-file';

test('fetches file bytes through the protected API path derived only from the file id', async () => {
  let requestedPath = '';
  const expected = new Blob(['private attachment'], { type: 'text/plain' });

  const result = await fetchProtectedFile('file/id?spoofed=/evil', async (path) => {
    requestedPath = path;
    return new Response(expected, { status: 200 });
  });

  assert.equal(requestedPath, '/api/files/file%2Fid%3Fspoofed%3D%2Fevil');
  assert.equal(protectedFilePath('file/id?spoofed=/evil'), requestedPath);
  assert.equal(await result.text(), 'private attachment');
});

test('reports a protected file failure without returning an unusable blob', async () => {
  await assert.rejects(
    fetchProtectedFile('missing-file', async () => new Response(
      JSON.stringify({ error: 'File not found' }),
      { status: 404, headers: { 'Content-Type': 'application/json' } },
    )),
    /File not found/,
  );
});

test('a picture is asked for as its preview and says whether the answer is one', async () => {
  const asked: Array<string | null> = [];
  const answer = (headers: Record<string, string>) => async (path: string, options?: RequestInit) => {
    assert.equal(path, '/api/files/pic');
    asked.push(new Headers(options?.headers).get('X-Deft-Picture'));
    return new Response(new Blob(['bytes']), { headers });
  };
  assert.deepEqual((await fetchProtectedPicture('pic', answer({ 'X-Deft-Picture': '4000x3000' }))).original, { id: 'pic', width: 4000, height: 3000 });
  assert.equal((await fetchProtectedPicture('pic', answer({}))).original, null);
  assert.equal((await fetchProtectedPicture('pic', answer({ 'X-Deft-Picture': '0x3000' }))).original, null);
  assert.deepEqual(asked, ['preview', 'preview', 'preview']);
});

test('a preview whose picture size cannot be read is still known as one', async () => {
  const original = async (type: string, headers: Record<string, string>) => (await fetchProtectedPicture('pic',
    async () => new Response(new Blob(['bytes']), { headers: { 'Content-Type': type, ...headers } }))).original;
  assert.deepEqual(await original('image/webp', { 'Content-Disposition': 'attachment; filename="preview.webp"' }), { id: 'pic' });
  assert.deepEqual(await original('image/webp', {}), { id: 'pic' }, 'its name cannot be read either');
  assert.equal(await original('image/webp', { 'Content-Disposition': 'attachment; filename="orchard.webp"' }), null, 'the file itself');
  assert.equal(await original('image/jpeg', {}), null, 'a preview is always WebP');
});
