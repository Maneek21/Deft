# Runs one part of the checks and writes every failure to quick-out/<part>.md
import os, re, subprocess, sys, yaml, concurrent.futures as cf
part, base = os.environ['PART'], os.environ['BASE']
os.makedirs('quick-out', exist_ok=True)
res = []
def run(name, cmd, env=None, limit=900):
    print('>>', name, flush=True)
    try:
        p = subprocess.run(['bash', '-eo', 'pipefail', '-c', cmd], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env={**os.environ, **(env or {})}, timeout=limit)
        code, out = p.returncode, p.stdout.decode('utf8', 'replace')
    except subprocess.TimeoutExpired as e:
        code, out = 124, (e.stdout or b'').decode('utf8', 'replace') + '\n(stopped: too slow)'
    print(('ok  ' if code == 0 else 'RED ') + name, flush=True)
    return name, code, out
ansi = re.compile(r'\x1b\[[0-9;]*m')
def faults(out):
    L = ansi.sub('', out).split('\n'); keep = set()
    for i, l in enumerate(L):
        if re.search(r'^\s*not ok |error TS\d|^\s*\d+:\d+\s+(error|warning)\s|^/.*\.(tsx?|mjs)$|ELIFECYCLE|Cannot find module', l) and '# TODO' not in l:
            n = 1
            if 'not ok' in l:
                while n < 34 and i + n < len(L) and L[i + n].strip() != '...': n += 1
            keep.update(range(i, min(len(L), i + n)))
    if not keep: keep = set(range(max(0, len(L) - 60), len(L)))
    r, last = [], -2
    for i in sorted(keep):
        if i != last + 1: r.append('...')
        r.append(L[i][:600]); last = i
    return '\n'.join(r[:700])
jobs = yaml.safe_load(open('.github/workflows/ci.yml'))['jobs']
steps = [(s.get('name') or s['run'][:60], s['run'], s.get('env')) for s in jobs['typecheck']['steps'] if 'run' in s and 'if' not in s and 'pnpm install' not in s['run']]
skip = re.compile(r'add-only|additive|tutorial manifest|provenance|release publishing|path classifiers|process supervision|Hermes|authoring contracts|Type check|Lint web')
chat = re.compile(r'thread|chat|message|channel member|huddle|notification|pop-ups|employee access|space preview|composer', re.I)
app = re.compile(r'installed app session')
first = [s for s in steps if not skip.search(s[0]) and not app.search(s[0]) and not chat.search(s[0])]
browser = [s for s in steps if 'playwright install' in s[1]]
if part == 'first':
    with cf.ThreadPoolExecutor(3) as ex:
        res += [f.result() for f in [ex.submit(run, n, c) for n, c in (
            ('Type check API', 'pnpm --filter @deft/api typecheck'), ('Type check Web', 'pnpm --filter @deft/web typecheck'), ('Lint web', 'pnpm --filter @deft/web lint'))]]
    res += [run(*s) for s in first]
elif part == 'apps':
    res += [run(*s) for s in browser + [s for s in steps if app.search(s[0])]]
elif part == 'chat':
    res += [run(*s) for s in browser + [s for s in steps if chat.search(s[0]) and 'playwright install' not in s[1] and not app.search(s[0])]]
elif part.startswith('api') or part.startswith('attn'):
    shard = jobs['test-shard']; env = {k: str(v) for k, v in shard['env'].items()}
    env.update(DEFT_APPS_ENABLED='true', DEFT_APP_DEVELOPER_PAIRING_ENABLED='true')
    img = shard['services']['postgres']['image']
    up = run('Start the database', f'docker run -d --name pg -p 5432:5432 -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=deft_test {img} && for i in $(seq 40); do docker exec pg pg_isready -U postgres -d deft_test && exit 0; sleep 2; done; exit 1')
    res.append(up)
    res.append(run('Prepare the database', 'sleep 3; psql "$DATABASE_URL" -c "CREATE EXTENSION IF NOT EXISTS vector;" && npm exec --yes --package=pnpm@10.33.1 -- pnpm --dir examples/apps/email install --ignore-workspace --frozen-lockfile && pnpm --filter @deft/db push-full && pnpm db:seed && pnpm --filter @deft/api exec tsx src/scripts/seed-test-fixtures.ts', env))
    if part.startswith('attn'):
        n, c, o = run('Attention planning test', 'cd apps/api && pnpm exec tsx --experimental-test-module-mocks --test --test-concurrency=1 --test-force-exit test/attention-visibility-narrowing-db.test.ts', env, 900)
        res.append((n, c, o))
        for l in ansi.sub('', o).split('\n'):
            if 'backend growth planning' in l or l.lstrip().startswith(('ok ', 'not ok ')): print('ATTN', l, flush=True)
        open('quick-out/' + part + '-attention.log', 'w').write(ansi.sub('', o))
        tests = []
    else:
      subprocess.run(['git', 'fetch', '-q', '--depth=1', 'origin', base], check=True)
      ch = subprocess.run(['git', 'diff', '--name-only', '--diff-filter=d', base, 'HEAD', '--', 'apps/api', 'packages'], capture_output=True, text=True).stdout.split('\n')
      tests = {f[9:] for f in ch if re.match(r'apps/api/.*\.test\.ts$', f)}
      # every test that names a changed source file counts too
      names = {re.sub(r'\.ts$', '', f.split('/')[-1]) for f in ch if re.match(r'apps/api/src/.*\.ts$', f) and not f.endswith('.test.ts')}
      for n in names:
          g = subprocess.run(['git', 'grep', '-lE', r"/%s(\.js|\.ts)?['\"]" % re.escape(n), '--', 'apps/api/test/*.test.ts', 'apps/api/src/*.test.ts'], capture_output=True, text=True).stdout.split()
          if len(g) <= 60: tests |= {f[9:] for f in g}
      tests = sorted(t for t in tests if not re.search(r'email-(mailbox|stage)|automation-renewal', t))
      tests = tests[int(part[3]) - 1::3]
    print(len(tests), 'API test files', flush=True)
    for i in range(0, len(tests), 25):
        res.append(run(f'API tests {i + 1}–{min(len(tests), i + 25)}', 'cd apps/api && pnpm exec tsx --experimental-test-module-mocks --test --test-concurrency=1 --test-force-exit ' + ' '.join(tests[i:i + 25]), env, 600))
red = [r for r in res if r[1] != 0]
with open(f'quick-out/{part}.md', 'w') as f:
    f.write(f'## {part}: {len(res) - len(red)} of {len(res)} steps green\n')
    for n, c, o in red: f.write(f'\n### RED {n}\n```\n{faults(o)}\n```\n')
for n, c, o in red: open('quick-out/' + part + '-' + re.sub(r'\W+', '-', n)[:50] + '.log', 'w').write(ansi.sub('', o))
print(open(f'quick-out/{part}.md').read())
sys.exit(1 if red else 0)
