import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';

const bash = process.env.BASH_PATH || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
const posix = path => process.platform === 'win32' ? path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`) : path;
const backup = resolve('docs/examples/operations/backup-release.sh');
const restore = resolve('docs/examples/operations/restore-release.sh');
const docker = `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$TEST_LOG"
case "$*" in
  *'ps -q deft'*) echo fixture-container ;;
  'inspect '*'.Mounts'*) echo fixture-uploads ;;
  'inspect '*) echo sha256:fixture ;;
  'image inspect '*) echo '["ghcr.io/maneek21/deft@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]' ;;
  *'pg_dump'*) test "\${FAIL_DUMP:-0}" != 1 || exit 1; echo 'SELECT 1;' ;;
  *'psql -v ON_ERROR_STOP=1'*) cat > /dev/null ;;
  'exec '*'/app/apps/api/uploads'*) if [ "\${LEGACY_UPLOADS:-0}" = 1 ]; then printf present; fi ;;
  'cp '*'/app/apps/api/uploads/.'*) printf 'legacy attachment' > "\${@: -1}/legacy.txt" ;;
  *'tar -C /source'*) for mount in "$@"; do
      case "$mount" in *:/backup) tar -cf "\${mount%:/backup}/uploads.tar" --files-from /dev/null ;; esac
    done ;;
esac
`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'deft-docs-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/docker'), docker, { mode: 0o755 });
  for (const name of ['.env', 'docker-compose.yml', 'compose.prod.yml', 'compose.release.yml']) writeFileSync(join(dir, name), '# fictional test fixture\n');
  const log = join(dir, 'docker.log');
  return {
    dir,
    run(script, args = [], env = {}) {
      return spawnSync(bash, [posix(script), ...args], {
        cwd: dir, encoding: 'utf8', env: {
          ...process.env, ...env, TEST_LOG: posix(log),
          PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
    },
    log: () => readFileSync(log, 'utf8'),
    cleanup() {
      assert.equal(dirname(dir), tmpdir());
      assert(dir.startsWith(join(tmpdir(), 'deft-docs-')));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('normal backup resumes; upgrade backup stays stopped and retains a verifiable recovery set', () => {
  for (const args of [[], ['--leave-stopped']]) {
    const f = fixture();
    try {
      const result = f.run(backup, args);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert(f.log().includes('stop deft'));
      assert.equal(f.log().includes('start deft'), args.length === 0);
      const folder = join(f.dir, 'backups', readdirSync(join(f.dir, 'backups'))[0]);
      const check = spawnSync(bash, ['-c', 'sha256sum -c SHA256SUMS'], { cwd: folder, encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
    } finally { f.cleanup(); }
  }
});

test('failed database dump leaves the app stopped and returns failure', () => {
  const f = fixture();
  try {
    const result = f.run(backup, [], { FAIL_DUMP: '1' });
    assert.notEqual(result.status, 0);
    assert(f.log().includes('stop deft'));
    assert(!f.log().includes('start deft'));
  } finally { f.cleanup(); }
});

test('operation script paths and arguments remain literal shell data', () => {
  const f = fixture();
  try {
    const script = join(f.dir, "operation ' $() `literal` &;.sh");
    writeFileSync(script, '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@"\n');
    const args = ['space here', '$(echo injected)', '`echo injected`', 'a;b&c'];
    const result = f.run(script, args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, args.join('\n') + '\n');
  } finally { f.cleanup(); }
});

test('backup preserves and checksums legacy container uploads', () => {
  const f = fixture();
  try {
    const result = f.run(backup, ['--leave-stopped'], { LEGACY_UPLOADS: '1' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const recovery = join(f.dir, 'backups', readdirSync(join(f.dir, 'backups'))[0]);
    assert.equal(readFileSync(join(recovery, 'legacy-container-uploads/legacy.txt'), 'utf8'), 'legacy attachment');
    assert.match(readFileSync(join(recovery, 'SHA256SUMS'), 'utf8'), /legacy-container-uploads\/legacy.txt/);
  } finally { f.cleanup(); }
});

test('restore refuses an existing directory before starting containers', () => {
  const f = fixture();
  try {
    assert.equal(f.run(backup).status, 0);
    const recovery = join(f.dir, 'backups', readdirSync(join(f.dir, 'backups'))[0]);
    mkdirSync(join(f.dir, 'already-exists'));
    const result = f.run(restore, [], { RECOVERY: posix(recovery), DEFT_RESTORE_IMAGE: `ghcr.io/maneek21/deft@sha256:${'a'.repeat(64)}`, RESTORE_DIR: 'already-exists' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /RESTORE_DIR already exists/);
    assert(!f.log().includes('up -d postgres'));
  } finally { f.cleanup(); }
});

test('restore uses the chosen target, restores data, and checks services without initialization', () => {
  const f = fixture();
  try {
    assert.equal(f.run(backup, ['--leave-stopped']).status, 0);
    const recovery = join(f.dir, 'backups', readdirSync(join(f.dir, 'backups'))[0]);
    const result = f.run(restore, [], {
      RECOVERY: posix(recovery), DEFT_RESTORE_IMAGE: `ghcr.io/maneek21/deft@sha256:${'a'.repeat(64)}`,
      RESTORE_DIR: 'chosen-restore', RESTORE_PROJECT: 'chosen-project',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const env = readFileSync(join(f.dir, 'chosen-restore', '.env'), 'utf8');
    assert.match(env, /COMPOSE_PROJECT_NAME=chosen-project/);
    assert.match(env, /DEFT_WEB_PORT=127\.0\.0\.1:3400/);
    const log = f.log();
    assert(log.includes('psql -v ON_ERROR_STOP=1 -U postgres deft'));
    assert(log.includes('chosen-project_uploads:/target'));
    assert(log.includes('tar -C /target -xf /backup/uploads.tar\n'));
    assert(log.includes('run --rm doctor'));
    assert(log.includes('run --rm smoke'));
    assert(!log.includes('run --rm init'));
  } finally { f.cleanup(); }
});

test('restore reads the compressed uploads of an older backup, and asks when it finds both or none', () => {
  const f = fixture();
  try {
    assert.equal(f.run(backup, ['--leave-stopped']).status, 0);
    const recovery = join(f.dir, 'backups', readdirSync(join(f.dir, 'backups'))[0]);
    const again = (target) => {
      const sums = spawnSync(bash, ['-c', 'find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS'], { cwd: recovery });
      assert.equal(sums.status, 0);
      return f.run(restore, [], {
        RECOVERY: posix(recovery), DEFT_RESTORE_IMAGE: `ghcr.io/maneek21/deft@sha256:${'a'.repeat(64)}`, RESTORE_DIR: target, RESTORE_PROJECT: target,
      });
    };
    writeFileSync(join(recovery, 'uploads.tar.gz'), 'older');
    const both = again('both');
    assert.notEqual(both.status, 0);
    assert.match(both.stdout, /both uploads\.tar and uploads\.tar\.gz/);
    renameSync(join(recovery, 'uploads.tar'), join(f.dir, 'aside.tar'));
    const older = again('older');
    assert.equal(older.status, 0, older.stderr + older.stdout);
    assert(f.log().includes('tar -C /target -xzf /backup/uploads.tar.gz\n'));
    rmSync(join(recovery, 'uploads.tar.gz'));
    const none = again('none');
    assert.notEqual(none.status, 0);
    assert.match(none.stdout, /neither uploads\.tar nor uploads\.tar\.gz/);
    assert(!existsSync(join(f.dir, 'both')) && !existsSync(join(f.dir, 'none')));
  } finally { f.cleanup(); }
});

const hasCompose = spawnSync('docker', ['compose', 'version']).status === 0;
function publishedPorts(envText, environment = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deft-docs-'));
  try {
    writeFileSync(join(dir, 'docker-compose.yml'), readFileSync('docker-compose.yml'));
    writeFileSync(join(dir, '.env'), envText);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|SystemRoot|ProgramFiles|ProgramData|APPDATA|LOCALAPPDATA|HOME|USERPROFILE|TEMP|TMP)$/i.test(name)));
    const result = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd: dir, encoding: 'utf8', env: { ...env, POSTGRES_PASSWORD: 'fixture', ...environment } });
    assert.equal(result.status, 0, result.stderr);
    const { services } = JSON.parse(result.stdout);
    return [...services.deft.ports, ...services.postgres.ports].map((port) => `${port.host_ip ?? 'every address'}:${port.published}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('published ports: a new install answers on this machine only; an older .env keeps its addresses', { skip: !hasCompose && !process.env.CI }, () => {
  const template = readFileSync('.env.example', 'utf8');
  const older = template.replace(/^DEFT_APP_BIND_HOST=.*\r?\n/m, '');
  assert.deepEqual(publishedPorts(template), ['127.0.0.1:3000', '127.0.0.1:3001', '127.0.0.1:5432']);
  assert.deepEqual(publishedPorts(older), ['every address:3000', 'every address:3001', '127.0.0.1:5432']);
  // An address inside the port setting was the earlier way to do this.
  assert.deepEqual(publishedPorts(older, { DEFT_WEB_PORT: '127.0.0.1:3400' })[0], '127.0.0.1:3400');
  assert.deepEqual(publishedPorts(template, { DEFT_APP_BIND_HOST: '' }).slice(0, 2), ['every address:3000', 'every address:3001']);
});

for (const guide of ['docs/self-hosting.md', 'docs/self-hosting-vps-domain-https.md']) {
  test(`port upgrade examples in ${guide} bind each port to loopback once`, { skip: !hasCompose && !process.env.CI }, () => {
    const text = readFileSync(guide, 'utf8').replaceAll('\r\n', '\n');
    const examples = [...text.matchAll(/^```bash\n([\s\S]*?)^```/gm)]
      .map(([, block]) => block.split('\n').filter(line => /^DEFT_(WEB_PORT|API_PORT|APP_BIND_HOST)=/.test(line)).join('\n'));
    const legacy = examples.find(example => example.includes('DEFT_WEB_PORT=127.0.0.1:'));
    const current = examples.findLast(example => example.includes('DEFT_APP_BIND_HOST=127.0.0.1'));
    assert.ok(legacy && current, 'show the complete old and new port settings');
    // Apply the older settings to a fresh template, then upgrade in place.
    const settings = { DEFT_APP_BIND_HOST: '127.0.0.1' };
    for (const example of [legacy, current]) {
      assert.match(example, /^DEFT_WEB_PORT=.+$/m);
      assert.match(example, /^DEFT_API_PORT=.+$/m);
      Object.assign(settings, Object.fromEntries(example.split('\n').map(line => line.split('='))));
      assert.deepEqual(publishedPorts('', settings).slice(0, 2), ['127.0.0.1:3000', '127.0.0.1:3001']);
    }
  });
}

test('the restore rehearsal publishes on this machine only, whatever the saved .env says', () => {
  const script = readFileSync(restore, 'utf8');
  const settings = Object.fromEntries([...script.matchAll(/^export (DEFT_[A-Z_]+)=(\S*)$/gm)].map((match) => [match[1], match[2]]));
  assert.match(script, /^DEFT_APP_BIND_HOST=\$DEFT_APP_BIND_HOST$/m);
  if (!hasCompose) return;
  delete settings.DEFT_IMAGE;
  assert.deepEqual(publishedPorts(readFileSync('.env.example', 'utf8'), settings), ['127.0.0.1:3400', '127.0.0.1:3401', '127.0.0.1:55432']);
});

test('the demo overlay steps set up the database before the checks', () => {
  const steps = readFileSync('deploy/demo/README.md', 'utf8');
  const at = (service) => steps.indexOf(`run --rm ${service}`);
  assert.ok(at('init') > steps.indexOf('up -d --build') && at('init') < at('doctor'), 'init comes after up and before doctor');
});

test('the HTTPS guide says that Deft is down while an upgrade prepares the image', () => {
  const plan = readFileSync('scripts/selfhost-upgrade.ts', 'utf8');
  assert.ok(plan.indexOf("'Stop app writes'") < plan.indexOf("'Build target app and upgrade tool images'"));
  const guide = readFileSync('docs/self-hosting-vps-domain-https.md', 'utf8').replace(/\s+/g, ' ');
  assert.doesNotMatch(guide, /prepares the image before downtime/);
  assert.match(guide, /stops Deft, takes a complete backup, builds or pulls the image/);
});
