// Builds the API server into plain JavaScript: one file per process, in
// dist/server, each holding the API's sources and the workspace packages it
// uses. Packages from node_modules stay outside and load as before. The Docker
// build runs this; docker-entrypoint.sh starts dist/server/server.mjs when it
// is there and the sources with tsx when it is not.
//
//   cd apps/api && node --import tsx src/scripts/build-server.ts [outDir]
//
// Finding files from the built server:
// - `import.meta.url` keeps the value it has in the source file it is written
//   in (build-server-paths.ts), so a path worked out from it is the same in
//   both ways of running. The sources stay in the image.
// - A process or worker started from a plain .mjs file next to its helper,
//   `new URL('./name.mjs', import.meta.url)`, therefore works as it is.
// - One written in TypeScript needs an entry of its own in SERVER_ENTRIES, and
//   its helper starts dist/server/<name>.mjs when `isBuiltServer` is true.
// build-server-paths.ts stops the build at anything else.
//
// In one file every package loads before the sources run, whatever their order
// there. What has to come before the packages is in src/server-first.ts, built
// as a file of its own.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Metafile, type Plugin } from 'esbuild';
import { checkServerSource, keepSourceUrls } from './build-server-paths.js';
import { writeTraceFiles } from './build-server-traces.js';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const repoRoot = resolve(apiRoot, '..', '..');
export const DEFAULT_SERVER_OUT_DIR = join(apiRoot, 'dist', 'server');

/** The server, and every process of its own that is written in TypeScript. */
export const SERVER_ENTRIES: Readonly<Record<string, string>> = {
  'server-first': 'apps/api/src/server-first.ts',
  server: 'apps/api/src/server.ts',
  'member-download-process': 'apps/api/src/lib/workspace-export/member-download-process.ts',
};

const toPosix = (path: string) => path.split(sep).join('/');
const inNodeModules = (path: string) => toPosix(path).includes('/node_modules/');

/** Checks each source file and keeps its `import.meta.url`. */
const sourceFiles: Plugin = {
  name: 'source-files',
  setup(api) {
    api.onResolve({ filter: /^\.\/server-first\.js$/ }, () => ({ path: './server-first.mjs', external: true }));
    api.onLoad({ filter: /\.[cm]?[jt]s$/ }, async ({ path }) => {
      if (inNodeModules(path)) return undefined;
      const name = toPosix(relative(repoRoot, path));
      const source = await readFile(path, 'utf8');
      const problems = await checkServerSource(name, source, repoRoot);
      if (problems.length > 0) return { errors: problems.map((text) => ({ text })) };
      return { contents: keepSourceUrls(name, source), loader: path.endsWith('ts') ? 'ts' : 'js' };
    });
  },
};

/**
 * Leaves packages from node_modules outside. A package that only a workspace
 * package depends on is not found from dist/server, so it gets the path of the
 * file that the workspace package would load: the same file, loaded once.
 */
function packagesOutside(outDir: string): Plugin {
  const seen = Symbol('seen');
  return {
    name: 'packages-outside',
    setup(api) {
      api.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData === seen || args.kind === 'entry-point' || args.path.startsWith('node:')) return undefined;
        const { importer, resolveDir, kind } = args;
        const found = await api.resolve(args.path, { importer, resolveDir, kind, pluginData: seen });
        if (found.errors.length > 0 || found.external || !inNodeModules(found.path)) return found;
        const fromApi = await api.resolve(args.path, { resolveDir: join(apiRoot, 'src'), kind, pluginData: seen });
        const path = fromApi.path === found.path ? args.path : toPosix(relative(outDir, found.path));
        return { path, external: true };
      });
    },
  };
}

export async function buildServer(outDir = DEFAULT_SERVER_OUT_DIR): Promise<{ metafile: Metafile }> {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  // From a file in outDir to the repository root, for the paths below.
  const toRoot = toPosix(relative(outDir, repoRoot));
  const { metafile } = await build({
    absWorkingDir: repoRoot,
    entryPoints: Object.fromEntries(Object.entries(SERVER_ENTRIES).map(([name, file]) => [name, join(repoRoot, file)])),
    outdir: outDir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // As Node finds packages: `exports` with the node condition, else `main`.
    conditions: ['node'],
    mainFields: ['main'],
    // The one setting of the tsconfig files that changes the output.
    tsconfigRaw: { compilerOptions: { target: 'ES2022' } },
    define: { __DEFT_BUILT_SERVER__: 'true' },
    banner: { js: `const __deftSourceUrl = (path) => new URL('${toRoot}/' + path, import.meta.url).href;` },
    // For debuggers. The server's stack traces read what writeTraceFiles makes
    // of it, not the map (lib/built-server-traces.ts).
    sourcemap: 'external',
    sourcesContent: false,
    plugins: [sourceFiles, packagesOutside(outDir)],
    metafile: true,
    logLevel: 'warning',
  });
  const server = join(outDir, 'server.mjs');
  // On the line of the banner, so no other line moves.
  await writeFile(server, `import './server-first.mjs';${await readFile(server, 'utf8')}`);
  await writeTraceFiles(server, repoRoot);
  return { metafile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outDir = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_SERVER_OUT_DIR;
  const { metafile } = await buildServer(outDir);
  for (const [file, { bytes }] of Object.entries(metafile.outputs)) console.log(`[build-server] ${file} ${bytes} bytes`);
}
