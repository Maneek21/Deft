"""Takes one fix out at a time: the tests written for it must then fail. Usage: run.py <name>..."""
import pathlib, re, subprocess, sys
D = 'apps/web/src/lib/deft-app.ts'; C = 'apps/web/src/components/browser-notification-settings.tsx'; I = 'apps/web/src/app/(app)/inbox/page.tsx'
M = {
 'late-enable': (D, """    // The answer was late, and what follows here (the person's settings) would be done as whoever is signed in now.
    if (!isSameWebSession(session, readStoredAccessToken())) throw new Error('You have been signed out');
""", ""),
 'signout-at-once': (D, """  off.catch(() => undefined);
  giveUp();
""", """  off.catch(() => undefined);
"""),
 'remove-both': (D, "own?.account === account && own.id !== id ? [id, own.hash] : [id]", "[id]"),
 'removed-elsewhere': (D, "  if (!expired && !server.devices", "  if (!expired && !state && !server.devices"),
 'replaces': (D, "device_name: appDeviceName(app), replaces: others.map((row) => row.endpoint) }", "device_name: appDeviceName(app) }"),
 'expired': (D, "const expired = server.expired?.includes(own.hash);", "const expired = false;"),
 'ask-the-phone': (D, "  if (!subscription || expired) {", "  if (!subscription) {"),
 'forget-replaced': (D, "  for (const row of others) forgetRow(row.hash); // The server has just removed them.\n", ""),
 'removed-while-away': (D, "  if (!expired && !server.devices", "  if (state.subscription && !expired && !server.devices"),
 'press-before-known': (C, " || isAppDevice(account, id))", ")"),
 'unsure': (D, "  removeLater({ account, endpoint, hash, unsure: true });\n", ""),
 'unsure-kept': (D, "    if (row.unsure && (await pushState(app)).subscription?.endpoint === row.endpoint) continue;\n", ""),
 'leave-list': (I, """  useEffect(() => () => {
    autoSeen.current?.stop.abort();
    autoSeen.current = null;
  }, [lane, sessionCacheScope]);
""", ""),
}

PUSH = 'src/ui-tests/deft-app-push.test.ts'; PAGE = 'src/ui-tests/notifications-mounted.test.ts'


def run(files):
    out = subprocess.run(['pnpm', '--filter', '@deft/web', 'exec', 'tsx', '--test', '--test-reporter=tap', *files], capture_output=True, text=True).stdout
    return re.findall(r'^ok \d+ - (.*)$', out, re.M), re.findall(r'^not ok \d+ - (.*)$', out, re.M), out


wrong = 0
for name in sys.argv[1:]:
    if name == 'none':
        ok, bad, out = run([PUSH, PAGE])
        print(f'none: {len(ok)} passed, {len(bad)} failed', *bad, sep='\n  ')
        if bad or not ok:
            print(out[-30000:])
            wrong += 1
        continue
    path, old, new = M[name]
    file = pathlib.Path(path)
    kept = file.read_bytes()
    text = kept.decode().replace('\r\n', '\n')
    assert text.count(old) == 1, name
    file.write_text(text.replace(old, new))
    ok, bad, _ = run([PAGE if name == 'leave-list' else PUSH])
    file.write_bytes(kept)
    print(f'{name}: {len(ok)} passed, {len(bad)} failed', *bad, sep='\n  ', flush=True)
    wrong += not bad
sys.exit(1 if wrong else 0)
