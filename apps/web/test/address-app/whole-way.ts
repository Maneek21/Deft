// The whole way of an app at its own address, with everything of Deft real: the built web app, the API with its
// database, and the live connection, behind one https proxy, beside the stand-in for the app. By hand:
//
//   createdb deft_way && export DATABASE_URL=postgres://…/deft_way
//   pnpm db:push-full && pnpm db:seed:demo && pnpm --filter @deft/app-kit build
//   NEXT_PUBLIC_APP_URL=__DEFT_APP_URL__ NEXT_PUBLIC_API_URL=__DEFT_API_URL__ NEXT_PUBLIC_WS_URL=__DEFT_WS_URL__ \
//     pnpm --filter @deft/web exec next build --webpack
//   pnpm --filter @deft/web exec tsx test/address-app/whole-way.ts [folder for pictures]
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { request as ask, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BROWSER_ARGS, serve, standIn } from './stand-in';

const web = fileURLToPath(new URL('../..', import.meta.url));
const repo = path.join(web, '../..');
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const pictures = process.argv[2];
const PASSWORD = 'tomato123';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required: a database with the demo seed (see the top of this file)');

const freePort = () => new Promise<number>((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});
const running: ChildProcess[] = [];
function run(name: string, command: string[], cwd: string, env: Record<string, string>) {
  const child = spawn(command[0]!, command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let logs = '';
  for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (part) => { logs = (logs + part).slice(-6000); });
  running.push(child);
  return async (at: string) => {
    for (const end = Date.now() + 90_000; Date.now() < end && child.exitCode === null;) {
      if (await fetch(at).then((answer) => answer.ok, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`${name} did not start: ${logs}`);
  };
}
const step = (what: string) => console.log(`[OK] ${what}`);

async function main() {
  const root = mkdtempSync(path.join(tmpdir(), 'deft-whole-way-'));
  let browser: any;
  const errors: string[] = [];
  let deft: Awaited<ReturnType<typeof serve>> | undefined;
  let app: Awaited<ReturnType<typeof standIn>> | undefined;
  try {
    const [apiPort, webPort] = [await freePort(), await freePort()];
    // As docs/self-hosting-vps-domain-https.md splits them.
    const portFor = (request: IncomingMessage) => (/^\/(api|socket\.io|\.well-known)\/|^\/oauth\/(register|token|revoke)/.test(request.url!) ? apiPort : webPort);
    deft = await serve((request, response) => {
      const onward = ask({ host: '127.0.0.1', port: portFor(request), path: request.url, method: request.method, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode!, answer.rawHeaders);
        answer.pipe(response);
      });
      onward.on('error', () => response.destroy());
      request.pipe(onward);
    });
    deft.server.on('upgrade', (request: IncomingMessage, socket: any, head: Buffer) => {
      const onward = connect(portFor(request), '127.0.0.1', () => {
        const headers = request.rawHeaders.reduce((all, part, i) => all + (i % 2 ? `${part}\r\n` : `${part}: `), '');
        onward.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`);
        onward.write(head);
        onward.pipe(socket).pipe(onward);
      });
      for (const end of [onward, socket]) end.on('error', () => { onward.destroy(); socket.destroy(); });
    });
    const DEFT = `https://team.example:${deft.port}`;
    app = await standIn(() => DEFT);
    const EMAIL = `https://email.team.example:${app.port}`;

    const env = { NEXT_PUBLIC_APP_URL: DEFT, NEXT_PUBLIC_API_URL: DEFT, NEXT_PUBLIC_WS_URL: DEFT };
    cpSync(path.join(web, '.next'), path.join(root, '.next'), { recursive: true, filter: (from) => !/[\\/]\.next[\\/](cache|dev)$/.test(from) });
    for (const file of ['package.json', 'next.config.ts']) cpSync(path.join(web, file), path.join(root, file));
    for (const folder of ['node_modules', 'public']) symlinkSync(path.join(web, folder), path.join(root, folder), 'junction');
    const { injectPublicEnv } = await import(pathToFileURL(path.join(repo, 'scripts/inject-public-env.mjs')).href);
    await injectPublicEnv(path.join(root, '.next'), env);
    const secrets = { JWT_SECRET: 'whole-way-secret-only-here', JWT_REFRESH_SECRET: 'whole-way-refresh-secret-only-here' };
    const apiUp = run('the API', [process.execPath, '--import', 'tsx', 'src/server.ts'], path.join(repo, 'apps/api'), { ...env, ...secrets, API_PORT: String(apiPort) });
    const webUp = run('the web app', [process.execPath, require.resolve('next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', String(webPort)], root, { ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' });
    await Promise.all([apiUp(`http://127.0.0.1:${apiPort}/health`), webUp(`http://127.0.0.1:${webPort}/login`)]);
    step(`Deft at ${DEFT}, the app at ${EMAIL}`);

    browser = await chromium.launch({ headless: true, args: BROWSER_ARGS, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
    const window = async () => {
      const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 860 } })).newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (error: Error) => errors.push(error.message));
      return page;
    };
    const signIn = async (page: any, email: string) => {
      if (!page.url().includes('/login')) await page.goto(`${DEFT}/login`);
      await page.locator('#login-email').fill(email);
      await page.locator('#login-password').fill(PASSWORD);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL((url: URL) => !url.pathname.startsWith('/login'));
    };
    const menu = (page: any) => page.locator('aside').getByRole('link', { name: 'Email' });
    const inside = (page: any) => page.frameLocator('iframe[title="Email"]').frameLocator('iframe');
    const picture = async (page: any, name: string) => { if (pictures) await page.screenshot({ path: path.join(pictures, `${name}.png`) }); };

    const first = await window();
    const second = await window();
    await signIn(first, 'diego@testers-tomatoes.com');
    await first.goto(`${DEFT}/settings/apps`);
    const card = first.getByRole('region', { name: 'Runs on your own server' });
    const dialog = first.getByRole('dialog');
    if (await card.getByRole('button', { name: 'Remove Email' }).isVisible().catch(() => false)) throw new Error('the app is there already: begin with a new database');
    await card.getByRole('button', { name: 'Set up Email' }).click();
    await dialog.getByLabel('Where will Email be?').fill(EMAIL);
    const lines = await dialog.getByRole('region', { name: 'What to type on your server' }).innerText();
    assert.ok(lines.includes(`echo DEFT_URL=${DEFT} > .env`) && lines.includes(`echo DEFT_EMAIL_URL=${EMAIL} >> .env`) && !lines.includes('DEFT_API_URL'), lines);
    await picture(first, '1-set-up');
    await dialog.getByRole('button', { name: 'Check' }).click();
    await dialog.getByText('Email answers.').waitFor();
    await dialog.getByRole('button', { name: 'Add it for everybody' }).click();
    await dialog.getByText('Keep the key').waitFor();
    await dialog.getByRole('button', { name: 'Done' }).click();
    step('set up, checked and added');

    await first.getByRole('link', { name: 'Back to workspace' }).click();
    await menu(first).click();
    await inside(first).getByText(/ in /).waitFor();
    const diego = await inside(first).locator('#now').innerText();
    await inside(first).getByLabel('Words').fill('Dear Mara, the lamps');
    await picture(first, '2-open');
    const loads = app.state.asked.length;
    await first.locator('aside').getByRole('link', { name: 'Tasks' }).click();
    await first.waitForURL('**/tasks**');
    await inside(first).locator('#words').waitFor({ state: 'hidden' });
    await menu(first).click();
    await inside(first).locator('#words').waitFor();
    assert.equal(await inside(first).getByLabel('Words').inputValue(), 'Dear Mara, the lamps');
    assert.equal(app.state.asked.length, loads, 'not loaded again');
    step('the words are still there after Tasks');
    await inside(first).getByRole('button', { name: 'Open the task' }).click();
    await first.waitForURL('**/tasks?task=DEF-7**');
    step('a task is opened out of the app');

    await first.getByRole('button', { name: 'More options' }).click();
    await first.getByRole('menuitem', { name: 'Log out' }).click();
    await first.waitForURL('**/login**');
    assert.equal(await first.locator('iframe').count(), 0);
    const own = await first.context().newPage();
    await own.goto(EMAIL);
    assert.equal(await own.evaluate(() => localStorage.getItem('session')), 'forgotten');
    await own.close();
    step('signed out, and the app has forgotten its session');

    await signIn(first, 'lina@testers-tomatoes.com');
    await menu(first).click();
    await inside(first).getByText(/ in /).waitFor();
    const lina = await inside(first).locator('#now').innerText();
    assert.notEqual(lina, diego);
    assert.equal(await inside(first).getByLabel('Words').inputValue(), '');
    await first.locator('aside').getByRole('link', { name: 'Tasks' }).click();
    await first.waitForURL('**/tasks**');
    step('another person in the same browser has a frame of their own');

    await signIn(second, 'diego@testers-tomatoes.com');
    await second.goto(`${DEFT}/settings/apps`);
    await second.getByRole('button', { name: 'Remove Email' }).click();
    await second.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await second.getByText('Email is removed.').waitFor();
    await first.locator('[data-address-app]').waitFor({ state: 'detached' });
    await menu(first).waitFor({ state: 'detached' });
    await first.goto(`${DEFT}/apps/at/email`);
    await first.getByRole('heading', { name: 'This app is not here' }).waitFor();
    step('removed in a second browser while it was hidden in the first');
    assert.deepEqual(errors, [], 'no page threw an error');
  } finally {
    await browser?.close();
    for (const child of running) if (child.exitCode === null) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* it has ended */ }
    await Promise.all([deft?.close(), app?.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
