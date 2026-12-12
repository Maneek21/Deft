// Does each test fail when what it guards is broken? Runs each test as it is (must pass), then with one line of the
// product code broken (must fail, and by that test), and puts the line back.
// Usage: node scripts/proof/tests-notice.mjs <report.json>
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const WEB = (file, name) => ['pnpm', ['--filter', '@deft/web', 'exec', 'tsx', '--test', '--test-name-pattern', name, file]];
const API = (file, name) => ['pnpm', ['--filter', '@deft/api', 'exec', 'tsx', '--test', '--test-name-pattern', name, file]];
const tests = {
  print: WEB('src/lib/document-page-mounted.test.ts', 'Print / Save as PDF prints'),
  stop: WEB('src/lib/agent-management-mounted.test.ts', 'a stopped agent'),
  stopClear: API('test/protected-agent-db.test.ts', 'managed only by the owner'),
  storage: WEB('src/lib/drive-upload-queue-mounted.test.ts', 'file storage full'),
  storageNotice: API('test/workspace-limit-notice-db.test.ts', 'full file storage|hooked up'),
  pdfOff: WEB('src/lib/drive-file-page-mounted.test.ts', 'PDF viewer switched off'),
};
const HEARTBEATS = 'apps/web/src/app/(app)/settings/agent-employees/[id]/heartbeats/page.tsx';
const breaks = [
  ['print', 'the print styles are gone', 'apps/web/src/app/globals.css', '@media print {', '@media speech {'],
  ['print', 'the app shell still cuts the page at one screen', 'apps/web/src/app/globals.css', '  [data-print-shell-main],', '  [data-print-nothing],'],
  ['print', 'the sidebar and panels are printed', 'apps/web/src/app/globals.css', '  [data-print-hide],\n', ''],
  ['print', 'the app layout loses a mark the print styles need', 'apps/web/src/app/(app)/layout.tsx', '<main data-print-shell-main="" ', '<main '],
  ['stop', 'Mark healthy sends nothing that clears the stop', HEARTBEATS, 'mark_healthy: true', 'mark_healthy: false'],
  ['stop', 'the list no longer says why', 'apps/web/src/lib/agent-employee-status.ts', "detail: emp.unhealthy_reason || 'runtime health check failed'", "detail: 'runtime health check failed'"],
  ['stopClear', 'the route leaves the agent stopped', 'apps/api/src/routes/agent-employees.ts', '.set({ unhealthy: false, unhealthy_reason: null })', '.set({ unhealthy_reason: null })'],
  ['storage', 'chat hides the server\'s reason', 'apps/web/src/components/file-upload.tsx', "throw new Error(data.error || 'Upload failed')", "throw new Error('Upload failed')"],
  ['storage', 'chat drops the reason after a batch', 'apps/web/src/components/file-upload.tsx', "if (refused.length > 0) keep(refused.join(' · '));", ''],
  ['storage', 'Drive hides the server\'s reason', 'apps/web/src/lib/drive-files.ts', "  if (typeof error === 'string' && error.trim()) return error;\n  if (status === 0)", '  if (status === 0)'],
  ['storageNotice', 'members get the notice too', 'apps/api/src/lib/workspace-limit-notice.ts', "['owner', 'admin']", "['owner', 'admin', 'member']"],
  ['storageNotice', 'agents get the notice too', 'apps/api/src/lib/workspace-limit-notice.ts', ", eq(users.kind, 'human')", ''],
  ['storageNotice', 'the notice is not hooked up at start', 'apps/api/src/index.ts', 'setWorkspaceLimitNotifier(noticeWorkspaceAdmins);', ''],
  ['storageNotice', 'nobody is told', 'apps/api/src/lib/workspace-limit-notice.ts', 'for (const admin of admins) {', 'for (const admin of admins.slice(0, 0)) {'],
  ['pdfOff', 'the card does not say the preview is off', 'apps/web/src/components/drive/drive-file-page.tsx', 'PDF preview is turned off on this server.', 'PDF preview is coming soon.'],
];

const run = (key) => {
  const [cmd, args] = tests[key];
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 8 * 60_000, env: { ...process.env, NODE_OPTIONS: '' } });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const count = (word) => Number((out.match(new RegExp(`^(?:# |\\u2139 )${word} (\\d+)`, 'm')) ?? [])[1] ?? -1);
  return { code: r.status, pass: count('pass'), fail: count('fail'), tail: out.slice(-1500) };
};

const report = [];
const failsUnbroken = new Set();
let bad = 0;
const note = (ok, row) => { report.push({ ok, ...row }); if (!ok) bad += 1; console.log(`${ok ? 'OK  ' : 'BAD '} ${row.test} :: ${row.what} (exit ${row.code}, ${row.pass} passed, ${row.fail} failed)`); };
for (const key of Object.keys(tests)) {
  const r = run(key);
  const ok = r.code === 0 && r.pass >= 1 && r.fail === 0;
  note(ok, { test: key, what: 'as it is', code: r.code, pass: r.pass, fail: r.fail });
  if (!ok) { failsUnbroken.add(key); console.log(r.tail); }
}
for (const [key, what, file, from, to] of breaks) {
  if (failsUnbroken.has(key)) { note(false, { test: key, what: `${what}: proves nothing, the test fails without a break`, code: null, pass: 0, fail: 0 }); continue; }
  const was = fs.readFileSync(file, 'utf8');
  if (was.split(from).length !== 2) { note(false, { test: key, what: `${what}: the line was not found once in ${file}`, code: null, pass: 0, fail: 0 }); continue; }
  fs.writeFileSync(file, was.replace(from, () => to));
  const r = run(key);
  fs.writeFileSync(file, was);
  const reason = (r.tail.match(/(AssertionError[^\n]*|TimeoutError[^\n]*|Error: [^\n]*)/) ?? [])[0] ?? null;
  const ok = r.code !== 0 && r.fail >= 1;
  note(ok, { test: key, what: `broken: ${what}`, code: r.code, pass: r.pass, fail: r.fail, reason });
  console.log(`       ${reason}`);
}
fs.writeFileSync(process.argv[2], JSON.stringify({ ok: bad === 0, report }, null, 2));
process.exit(bad ? 1 : 0);
