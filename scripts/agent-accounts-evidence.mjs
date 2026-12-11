// Evidence for #898: agent accounts can't sign in or receive password links.
// A made-up workspace "Quarrybright", on GitHub Actions only.
//   Phase 1 (`--phase=1`), against the running API:
//   - each refusal for an agent account (Defty, and agent accounts made for
//     this run) is compared with the answer the same route gives an unknown
//     account or a link that is no good: recovery link, login, refresh, reset
//     link, invite, invite preview and acceptance; Defty's email in signup and
//     invites in any letter case;
//   - a person in the same workspace still gets a recovery link, an invite,
//     and signs in;
//   - screenshots of the members page: Defty's panel has no Recovery link, a
//     person's has one.
//   Phase 2 (`--phase=2`), after the API restarts: the session an agent
//   account still held is ended and its password cleared at startup; the
//   owner's session still works.
// Saved answers keep status and body only; no token or link is kept.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));
const pg = apiRequire('pg');
const jwt = apiRequire('jsonwebtoken');
const bcrypt = apiRequire('bcryptjs');
const output = process.env.DEFT_ACCOUNTS_EVIDENCE_DIR;
const privateDir = process.env.DEFT_ACCOUNTS_PRIVATE_DIR;
if (!output || !privateDir || !process.env.DATABASE_URL || !process.env.JWT_SECRET) throw new Error('Evidence, private, database and JWT settings are required');
const phase = process.argv.find((arg) => arg.startsWith('--phase='))?.split('=')[1];
if (phase !== '1' && phase !== '2') throw new Error('Pass --phase=1 or --phase=2');
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DEFTY_EMAIL = 'deft-agent@system.local';
const OWNER = { name: 'Tomas Reyes', email: 'tomas@quarrybright.test', password: 'quarrybright-evidence-only-1', org: 'Quarrybright' };
const PERSON = { name: 'Ana Lima', email: 'ana@quarrybright.test', password: 'quarrybright-evidence-only-2' };
const AGENT_PASSWORD = 'quarrybright-agent-only-3';
await mkdir(output, { recursive: true });
await mkdir(privateDir, { recursive: true });
const statePath = path.join(privateDir, 'state.json');

const checks = [];
const answers = [];
const screenshots = [];
const check = (name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!passed) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${String(detail).slice(0, 300)})`}`);
};

async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
async function call(method, apiPath, body, bearer) {
  const response = await fetch(`${apiBase}${apiPath}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json };
}
/** Status and body, with any token or link replaced, as kept in the evidence. */
const kept = (res) => ({
  status: res.status,
  body: res.json && typeof res.json === 'object'
    ? Object.fromEntries(Object.entries(res.json).map(([key, value]) => [key,
      /token|url/i.test(key) && typeof value === 'string' ? '<made, not kept>' : value]))
    : res.json,
});
const same = (a, b) => JSON.stringify({ s: a.status, j: a.json }) === JSON.stringify({ s: b.status, j: b.json });
/** Saves the agent's answer next to the unknown account's and checks they match. */
function compare(name, route, agent, unknown) {
  answers.push({ case: name, route, agent_account: kept(agent), unknown_account: kept(unknown) });
  check(`${name}: the same answer as for an unknown account`, same(agent, unknown), `${agent.status} vs ${unknown.status}`);
}
async function agentAccount(orgId, name, { password = true } = {}) {
  const id = randomUUID();
  const email = `${name.toLowerCase().replace(/\s+/g, '-')}@agents.quarrybright.test`;
  await query(`INSERT INTO users (id, name, email, kind, is_agent, email_verified, password_hash) VALUES ($1, $2, $3, 'agent', true, true, $4)`,
    [id, name, email, password ? await bcrypt.hash(AGENT_PASSWORD, 4) : null]);
  await query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), orgId, id]);
  return { id, email };
}
const passwordOf = async (id) => (await query('SELECT password_hash FROM users WHERE id = $1', [id]))[0]?.password_hash ?? null;
const openSessions = async (id) => (await query('SELECT count(*)::int AS n FROM web_sessions WHERE user_id = $1 AND revoked_at IS NULL', [id]))[0].n;

async function phaseOne() {
  const [{ n: before }] = await query('SELECT count(*)::int AS n FROM orgs');
  check('The install starts with no workspace', before === 0, `${before} workspaces`);
  const signup = await call('POST', '/api/auth/signup', { name: OWNER.name, email: OWNER.email, password: OWNER.password, org_name: OWNER.org });
  check('The workspace is set up', (signup.status === 200 || signup.status === 201) && Boolean(signup.json?.accessToken), signup.status);
  const owner = signup.json.accessToken;
  const [{ org_id: orgId }] = await query('SELECT m.org_id FROM org_members m JOIN users u ON u.id = m.user_id WHERE u.email = $1', [OWNER.email]);
  const [defty] = await query(`SELECT u.id, u.kind FROM users u JOIN org_members m ON m.user_id = u.id AND m.org_id = $1 AND m.is_active WHERE u.email = $2`, [orgId, DEFTY_EMAIL]);
  check('Defty is a member of the workspace, as an agent account', defty?.kind === 'agent', defty?.kind);

  // A person, invited and signed in, for contrast.
  const invited = await call('POST', '/api/members/invite', { email: PERSON.email, role: 'member' }, owner);
  check('A person is invited', invited.status === 200 || invited.status === 201, invited.status);
  const inviteToken = new URL(invited.json.invite_url).hash.replace(/^#token=/, '');
  const accepted = await call('POST', '/api/invites/accept', { token: decodeURIComponent(inviteToken), name: PERSON.name, password: PERSON.password });
  check('The person accepts and is signed in', (accepted.status === 200 || accepted.status === 201) && Boolean(accepted.json?.accessToken), accepted.status);
  const [person] = await query('SELECT id FROM users WHERE email = $1', [PERSON.email]);

  // Recovery link.
  const unknownRecovery = await call('POST', `/api/members/${randomUUID()}/recovery-url`, {}, owner);
  compare('Recovery link for Defty', 'POST /api/members/:id/recovery-url', await call('POST', `/api/members/${defty.id}/recovery-url`, {}, owner), unknownRecovery);
  const helper = await agentAccount(orgId, 'Ledger Bot');
  compare('Recovery link for an agent account with a password', 'POST /api/members/:id/recovery-url', await call('POST', `/api/members/${helper.id}/recovery-url`, {}, owner), unknownRecovery);
  const personRecovery = await call('POST', `/api/members/${person.id}/recovery-url`, {}, owner);
  answers.push({ case: 'Recovery link for a person (unchanged)', route: 'POST /api/members/:id/recovery-url', person: kept(personRecovery) });
  check('A person still gets a recovery link', personRecovery.status === 200 && Boolean(personRecovery.json?.recovery_url), personRecovery.status);

  // Login.
  const unknownLogin = await call('POST', '/api/auth/login', { email: 'nobody@quarrybright.test', password: AGENT_PASSWORD });
  compare('Login as Defty', 'POST /api/auth/login', await call('POST', '/api/auth/login', { email: DEFTY_EMAIL, password: AGENT_PASSWORD }), unknownLogin);
  compare('Login as an agent account with the right password', 'POST /api/auth/login', await call('POST', '/api/auth/login', { email: helper.email, password: AGENT_PASSWORD }), unknownLogin);
  const personLogin = await call('POST', '/api/auth/login', { email: PERSON.email, password: PERSON.password });
  check('A person still signs in', personLogin.status === 200 && Boolean(personLogin.json?.accessToken), personLogin.status);

  // Reset link, as an earlier release would have made it.
  const [helperRow] = await query('SELECT password_version, password_hash FROM users WHERE id = $1', [helper.id]);
  const resetToken = jwt.sign({ id: helper.id, email: helper.email, org_id: orgId, purpose: 'password-reset', password_version: helperRow.password_version, issued_by: 'operator' },
    process.env.JWT_SECRET, { expiresIn: '1h' });
  compare('Reset link made for an agent account', 'POST /api/auth/reset-password',
    await call('POST', '/api/auth/reset-password', { token: resetToken, password: 'quarrybright-new-password-4' }),
    await call('POST', '/api/auth/reset-password', { token: 'not-a-token', password: 'quarrybright-new-password-4' }));
  check('The agent account keeps the password it had', (await passwordOf(helper.id)) === helperRow.password_hash);

  // Invite acceptance and preview, with a link made as an earlier release would have.
  const pager = await agentAccount(orgId, 'Pager Bot', { password: false });
  const [pagerRow] = await query('SELECT id FROM users WHERE id = $1', [pager.id]);
  const [ownerRow] = await query('SELECT id FROM users WHERE email = $1', [OWNER.email]);
  const agentInvite = jwt.sign({ purpose: 'invite-accept', password_version: 0, user_id: pagerRow.id, org_id: orgId, email: pager.email,
    inviter_id: ownerRow.id, role: 'member', nonce: randomUUID() }, process.env.JWT_SECRET, { expiresIn: '1h' });
  await query(`INSERT INTO invites (id, org_id, email, token, type, invited_by, expires_at) VALUES ($1, $2, $3, $4, 'email', $5, now() + interval '1 hour')`,
    [randomUUID(), orgId, pager.email, agentInvite, ownerRow.id]);
  compare('Invite preview for an agent account', 'POST /api/invites/preview',
    await call('POST', '/api/invites/preview', { token: agentInvite }), await call('POST', '/api/invites/preview', { token: 'not-a-token' }));
  compare('Invite acceptance for an agent account', 'POST /api/invites/accept',
    await call('POST', '/api/invites/accept', { token: agentInvite, password: 'quarrybright-new-password-5' }),
    await call('POST', '/api/invites/accept', { token: 'not-a-token', password: 'quarrybright-new-password-5' }));
  check('No password was set on the agent account', (await passwordOf(pager.id)) === null);

  // Invites and signup with Defty's email or an agent account's email.
  const badInvite = await call('POST', '/api/members/invite', { email: 'not-an-email', role: 'member' }, owner);
  for (const email of [DEFTY_EMAIL, DEFTY_EMAIL.toUpperCase(), 'Deft-Agent@System.Local']) {
    const refused = await call('POST', '/api/members/invite', { email, role: 'member' }, owner);
    answers.push({ case: `Invite ${email}`, route: 'POST /api/members/invite', agent_account: kept(refused), malformed_email: kept(badInvite) });
    check(`Invite ${email}: the answer a malformed email gets`, same(refused, badInvite), refused.status);
  }
  const helperInvite = await call('POST', '/api/members/invite', { email: helper.email, role: 'member' }, owner);
  answers.push({ case: 'Invite an agent account', route: 'POST /api/members/invite', agent_account: kept(helperInvite), malformed_email: kept(badInvite) });
  check('Invite an agent account: the answer a malformed email gets', same(helperInvite, badInvite), helperInvite.status);
  const [{ n: copies }] = await query(`SELECT count(*)::int AS n FROM users WHERE lower(email) = $1 AND email <> $2`, [DEFTY_EMAIL, DEFTY_EMAIL]);
  check("No second account with Defty's email in another case", copies === 0, copies);
  const badSignup = await call('POST', '/api/auth/signup', { name: 'Someone', email: 'not-an-email', password: OWNER.password, org_name: 'Another' });
  for (const email of [DEFTY_EMAIL, DEFTY_EMAIL.toUpperCase()]) {
    const refused = await call('POST', '/api/auth/signup', { name: 'Someone', email, password: OWNER.password, org_name: 'Another' });
    answers.push({ case: `Signup with ${email}`, route: 'POST /api/auth/signup', agent_account: kept(refused), malformed_email: kept(badSignup) });
    check(`Signup with ${email}: the answer a malformed email gets`, same(refused, badSignup), refused.status);
  }

  // Refresh: a session held from when the account was a person's.
  const turned = { id: randomUUID(), email: 'iris@quarrybright.test', password: 'quarrybright-evidence-only-6' };
  await query(`INSERT INTO users (id, name, email, email_verified, password_hash) VALUES ($1, 'Iris Okoro', $2, true, $3)`, [turned.id, turned.email, await bcrypt.hash(turned.password, 4)]);
  await query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), orgId, turned.id]);
  const turnedLogin = await call('POST', '/api/auth/login', { email: turned.email, password: turned.password });
  check('Signed in while a person', Boolean(turnedLogin.json?.refreshToken), turnedLogin.status);
  await query(`UPDATE users SET kind = 'agent', is_agent = true WHERE id = $1`, [turned.id]);
  compare('Refresh for a session an agent account holds', 'POST /api/auth/refresh',
    await call('POST', '/api/auth/refresh', { refreshToken: turnedLogin.json.refreshToken }),
    await call('POST', '/api/auth/refresh', { refreshToken: 'not-a-token' }));
  check('That session is ended', (await openSessions(turned.id)) === 0);

  // For phase 2: an account that holds a session and a password when the API restarts.
  const later = { id: randomUUID(), email: 'milo@quarrybright.test', password: 'quarrybright-evidence-only-7' };
  await query(`INSERT INTO users (id, name, email, email_verified, password_hash) VALUES ($1, 'Milo Brandt', $2, true, $3)`, [later.id, later.email, await bcrypt.hash(later.password, 4)]);
  await query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), orgId, later.id]);
  const laterLogin = await call('POST', '/api/auth/login', { email: later.email, password: later.password });
  check('A second account signs in while a person', Boolean(laterLogin.json?.refreshToken), laterLogin.status);
  await query(`UPDATE users SET kind = 'agent', is_agent = true WHERE id = $1`, [later.id]);
  check('Before the restart it still holds a session and a password', (await openSessions(later.id)) === 1 && Boolean(await passwordOf(later.id)));

  // The members page: Defty's panel and a person's.
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const made = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', colorScheme: 'light' });
    made.setDefaultTimeout(60_000);
    made.setDefaultNavigationTimeout(120_000);
    const page = await made.newPage();
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
    await page.locator('#login-email').fill(OWNER.email);
    await page.locator('#login-password').fill(OWNER.password);
    await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
      page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
    ]);
    await page.waitForURL((url) => !url.pathname.includes('login'));
    await page.goto(`${base}/settings/members`, { waitUntil: 'domcontentloaded' });
    for (const [who, expectRecovery] of [['Defty', false], [PERSON.name, true]]) {
      // The row in the members list (its name line), not a sidebar entry.
      await page.locator('button').filter({ has: page.locator('p.text-\\[14px\\]', { hasText: who }) }).first().click();
      await page.waitForFunction((who) => document.querySelector('aside h3')?.textContent?.trim() === who, who);
      await page.waitForTimeout(2000);
      // The member's own panel (the one whose heading is their name), not the app's sidebar.
      const { found, labels } = await page.evaluate((who) => {
        const aside = Array.from(document.querySelectorAll('aside')).find((el) => el.querySelector('h3')?.textContent?.trim() === who);
        const actions = Array.from(aside?.querySelectorAll('div.rounded-md') ?? []).find((el) => el.textContent?.includes('Admin actions'));
        const shown = Array.from(actions?.querySelectorAll('button') ?? []).filter((button) => button.getClientRects().length > 0);
        return { found: Boolean(actions), labels: shown.map((button) => button.textContent?.trim() ?? '') };
      }, who);
      check(`Members page, ${who}: the Admin actions box is shown`, found, labels.join(', '));
      check(`Members page, ${who}: ${expectRecovery ? 'a Recovery link' : 'no Recovery link'}`, labels.includes('Recovery link') === expectRecovery, labels.join(', '));
      await page.waitForTimeout(800);
      const name = `${String(screenshots.length + 1).padStart(2, '0')}-members-${who === 'Defty' ? 'defty-no-recovery-link' : 'person-recovery-link'}.png`;
      await page.screenshot({ path: path.join(output, name), fullPage: false });
      screenshots.push(name);
    }
    await made.close();
  } finally {
    await browser.close();
  }

  await writeFile(statePath, JSON.stringify({ owner, later }), { mode: 0o600 });
}

async function phaseTwo() {
  const { owner, later } = JSON.parse(await readFile(statePath, 'utf8'));
  check('After the restart, the session the agent account held is ended', (await openSessions(later.id)) === 0);
  check('After the restart, its password is cleared', (await passwordOf(later.id)) === null);
  const [{ n: agentPasswords }] = await query(`SELECT count(*)::int AS n FROM users WHERE kind <> 'human' AND password_hash IS NOT NULL`);
  check('No agent account has a password', agentPasswords === 0, agentPasswords);
  const login = await call('POST', '/api/auth/login', { email: later.email, password: later.password });
  const unknown = await call('POST', '/api/auth/login', { email: 'nobody@quarrybright.test', password: later.password });
  compare('Login after the restart with the old password', 'POST /api/auth/login', login, unknown);
  const me = await call('GET', '/api/auth/me', undefined, owner);
  check("The owner's session still works", me.status === 200, me.status);
}

let failed = null;
const summaryPath = path.join(output, `summary-phase-${phase}.json`);
try {
  if (phase === '1') await phaseOne(); else await phaseTwo();
} catch (error) {
  failed = error;
} finally {
  const passedCount = checks.filter((entry) => entry.passed).length;
  await writeFile(path.join(output, `api-answers-phase-${phase}.json`), JSON.stringify(answers, null, 2));
  await writeFile(summaryPath, JSON.stringify({
    pr: 898, phase: Number(phase),
    passed: `${passedCount}/${checks.length}`,
    allPassed: failed === null && checks.length > 0 && passedCount === checks.length,
    failure: failed ? String(failed.message ?? failed) : null,
    screenshots, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Agent accounts evidence phase ${phase} passed: ${checks.length} checks.`);
