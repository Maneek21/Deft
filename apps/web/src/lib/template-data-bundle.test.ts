import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// The browser may load the built-in template definitions only through the
// import-free `@deft/doc-schema/templates-data` subpath: the package's root
// entry loads happy-dom, Yjs and node:crypto (DOCS-UI U12a).
const webRoot = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(fileURLToPath(new URL('../../package.json', import.meta.url)));
const { build } = require('esbuild') as typeof import('esbuild');

const SERVER_ONLY = /happy-dom|[\\/]yjs[\\/]|@tiptap|node:/;

async function bundle(contents: string) {
  return build({
    stdin: { contents, resolveDir: webRoot, loader: 'ts' },
    bundle: true,
    platform: 'browser',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
}

test('the templates-data subpath bundles for the browser with nothing but its own file', async () => {
  const result = await bundle(
    "import { BUILT_IN_TEMPLATES } from '@deft/doc-schema/templates-data'; console.log(BUILT_IN_TEMPLATES.length);",
  );
  assert.deepEqual(result.errors, []);

  const externalNode = Object.values(result.metafile.outputs)
    .flatMap((output) => output.imports)
    .filter((entry) => entry.external && entry.path.startsWith('node:'));
  assert.deepEqual(externalNode, []);

  const inputs = Object.keys(result.metafile.inputs);
  assert.deepEqual(inputs.filter((input) => SERVER_ONLY.test(input)), []);
  assert.equal(inputs.length, 2, `inputs: ${inputs.join(', ')}`);
  assert.ok(inputs.includes('<stdin>'), `inputs: ${inputs.join(', ')}`);
  assert.ok(
    inputs.some((input) => /[\\/]packages[\\/]doc-schema[\\/]src[\\/]templates-data\.ts$/.test(input)),
    `inputs: ${inputs.join(', ')}`,
  );
});

test('the template previews bundle for the browser without server-only modules', { todo: 'U12b' });
