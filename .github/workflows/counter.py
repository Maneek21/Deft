"""Takes one fix out at a time: the tests written for it must then fail. Usage: counter.py web|api <name>..."""
import pathlib, re, subprocess, sys
D = 'apps/web/src/lib/deft-app.ts'; C = 'apps/web/src/components/browser-notification-settings.tsx'; I = 'apps/web/src/app/(app)/inbox/page.tsx'
R = 'apps/api/src/routes/push.ts'
M = {
 'late-enable': (D, """    // The answer was late, and what follows here (the person's settings) would be done as whoever is signed in now.
    if (!isSameWebSession(session, readStoredAccessToken())) throw new Error('You have been signed out');
""", ""),
 'signout-at-once': (D, """  off.catch(() => undefined);
  giveUp();
""", """  off.catch(() => undefined);
"""),
 'remove-both': (D, "own?.account === account && own.id !== id ? [id, own.hash] : [id]", "[id]"),
 'removed-elsewhere': (D, "  if (!onServer(own.hash)) {", "  if (!state && !onServer(own.hash)) {"),
 'replaces': (D, "replaces: others.map((row) => row.endpoint), renews }", "renews }"),
 'expired': (D, "const { devices, expired = [] } = server;", "const { devices } = server; const expired: string[] = [];"),
 'ask-the-phone': (D, "  if (!subscription || ended) {", "  if (!subscription) {"),
 'forget-replaced': (D, "  for (const row of others) forgetRow(row.hash); // The server has just removed them.\n", ""),
 'removed-while-away': (D, "  if (!onServer(own.hash)) {", "  if (state.subscription && !onServer(own.hash)) {"),
 'press-before-known': (C, " || isAppDevice(account, id))", ")"),
 'unsure': (D, "  removeLater({ account, endpoint, hash, unsure: true });\n", ""),
 'unsure-kept': (D, "    if (row.unsure && (await pushState(app)).subscription?.endpoint === row.endpoint) continue;\n", ""),
 'leave-list': (I, """  useEffect(() => () => {
    autoSeen.current?.stop.abort();
    autoSeen.current = null;
  }, [lane, sessionCacheScope]);
""", ""),
 'same-again': (D, "  if (ended || subscription.endpoint", "  if (subscription.endpoint"),
 'renews': (D, "session, subscription, own.hash);", "session, subscription);"),
 'stays-removed': (D, "  if (body.code === 'DEVICE_REMOVED') return staysRemoved(app);\n", ""),
 'lost-renewal': (D, "    if (!renewed) return staysRemoved(app);", "    if (server) return staysRemoved(app);\n    if (!renewed) return;"),
 # The server.
 'phones-only': (R, "![parsed.data.endpoint, ...replaces].every(isPhoneEndpoint)", "replaces.length > 20"),
 'phones-only-new': (R, "![parsed.data.endpoint, ...replaces].every(isPhoneEndpoint)", "!replaces.every(isPhoneEndpoint)"),
 'renew-own': (R, """      existing ? eq(webPushSubscriptions.id, existing.id) : eq(webPushSubscriptions.endpoint_hash, renews),
      eq(webPushSubscriptions.org_id, user.org_id),
      eq(webPushSubscriptions.user_id, user.id),
""", """      existing ? eq(webPushSubscriptions.id, existing.id) : eq(webPushSubscriptions.endpoint_hash, renews),
"""),
 'renew-again': (R, "existing ? eq(webPushSubscriptions.id, existing.id) : eq(webPushSubscriptions.endpoint_hash, renews)", "eq(webPushSubscriptions.endpoint_hash, renews)"),
 'renew-ignored': (R, "  const [device] = renews\n", "  const [device] = renews && existing\n"),
}
PUSH = 'src/ui-tests/deft-app-push.test.ts'; PAGE = 'src/ui-tests/notifications-mounted.test.ts'
side = sys.argv[1]


def run(files):
    out = subprocess.run(['pnpm', '--filter', f'@deft/{side}', 'exec', 'tsx', '--test', '--test-reporter=tap', *files], capture_output=True, text=True).stdout
    return re.findall(r'^ok \d+ - (.*)$', out, re.M), re.findall(r'^not ok \d+ - (.*)$', out, re.M), out


wrong = 0
for name in sys.argv[2:]:
    if name == 'none':
        ok, bad, out = run([PUSH, PAGE] if side == 'web' else ['test/push-endpoint-db.test.ts', 'test/push-endpoint.test.ts', 'test/web-push-shown-in-app.test.ts'])
        print(f'none: {len(ok)} passed, {len(bad)} failed', *bad, sep='\n  ', flush=True)
        if bad or not ok or '# skipped 0' not in out:
            print(out[-30000:])
            wrong += 1
        continue
    path, old, new = M[name]
    file = pathlib.Path(path)
    kept = file.read_bytes()
    text = kept.decode().replace('\r\n', '\n')
    assert text.count(old) == 1, name
    file.write_text(text.replace(old, new))
    ok, bad, _ = run(['test/push-endpoint-db.test.ts'] if side == 'api' else [PAGE if name == 'leave-list' else PUSH])
    file.write_bytes(kept)
    print(f'{name}: {len(ok)} passed, {len(bad)} failed', *bad, sep='\n  ', flush=True)
    wrong += not bad
sys.exit(1 if wrong else 0)
