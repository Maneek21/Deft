// Packs @deft/agent-bridge into the one file this workspace offers for download, so a person can
// run it with npx and never needs this repository:
//   node scripts/agent-bridge/build.mjs [outDir]      (default: public/downloads)
// It writes deft-agent-bridge-<release>.tgz and removes the file of any earlier release. The release
// is in the name because npx keeps what it downloaded by address. next.config.ts reads that name,
// so the screens always point at the file that is really there.
// The package has no dependencies, so npx fetches this file and nothing else.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const bridge = path.join(root, 'packages', 'agent-bridge');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

export const BRIDGE_FILE = /^deft-agent-bridge-[A-Za-z0-9._-]+\.tgz$/;

export function bridgeFileName(release) {
  return `deft-agent-bridge-${release.replace(/[^A-Za-z0-9._-]+/g, '-')}.tgz`;
}

/**
 * The release the server reports: the build's DEFT_RELEASE_VERSION, else this source's version.
 * @param {{ DEFT_RELEASE_VERSION?: string }} env
 */
export function releaseVersion(env = process.env) {
  return env.DEFT_RELEASE_VERSION?.trim() || readJson(path.join(root, 'package.json')).version;
}

/** One ustar entry: plain file, same owner and time everywhere, so the same source packs to the same bytes. */
function tarEntry(name, content, mode) {
  const header = Buffer.alloc(512);
  const octal = (value, at, length) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', at, 'latin1');
  if (Buffer.byteLength(name) > 100) throw new Error(`Name too long for the package: ${name}`);
  header.write(name, 0, 'utf8');
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(content.length, 124, 12);
  octal(499162500, 136, 12); // 1985-10-26, the date npm itself gives packed files
  header.write('        ', 148, 'latin1');
  header.write('0', 156, 'latin1');
  header.write('ustar\x0000', 257, 'latin1');
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7);
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}

export function packBridge(outDir, release = releaseVersion()) {
  const manifest = readJson(path.join(bridge, 'package.json'));
  if (Object.keys(manifest.dependencies ?? {}).length > 0) {
    throw new Error('@deft/agent-bridge must have no dependencies: people run it from this one file.');
  }
  // What only this repository uses stays out of the packed manifest.
  for (const key of ['private', 'scripts', 'files', 'types']) delete manifest[key];
  manifest.exports = Object.fromEntries(Object.entries(manifest.exports).map(([key, value]) => [key, value.import]));

  const work = mkdtempSync(path.join(tmpdir(), 'deft-agent-bridge-'));
  try {
    const built = spawnSync(process.execPath, [
      path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
      '-p', path.join(bridge, 'tsconfig.json'),
      '--outDir', work, '--declaration', 'false',
    ], { stdio: 'inherit' });
    if (built.status !== 0) throw new Error('The agent bridge did not compile.');
    const entries = [
      tarEntry('package/package.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), 0o644),
      tarEntry('package/LICENSE', readFileSync(path.join(root, 'LICENSE')), 0o644),
      ...readdirSync(work).sort().map((name) => (
        tarEntry(`package/dist/${name}`, readFileSync(path.join(work, name)), name === 'cli.js' ? 0o755 : 0o644)
      )),
    ];
    mkdirSync(outDir, { recursive: true });
    for (const name of readdirSync(outDir)) if (BRIDGE_FILE.test(name)) rmSync(path.join(outDir, name));
    const file = path.join(outDir, bridgeFileName(release));
    writeFileSync(file, gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]), { level: 9 }));
    return file;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = packBridge(process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(here, '../../public/downloads'));
  console.log(`Agent bridge packed: ${path.relative(root, file)}`);
}
