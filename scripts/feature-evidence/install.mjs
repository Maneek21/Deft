// One fresh install for one story: an empty database, the API and the web app as in production, and beside a hosted one
// the fake hosting service. No setting of the person or machine that runs this is passed on to the app.
import { execFileSync, fork, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import path from 'node:path';
import { API, ENGINE, HERE, HOSTING, WEB, plain, sleep } from './lib.mjs';
import { startRelay } from './relay.mjs';

const SERVER = process.env.FEATURE_EVIDENCE_POSTGRES ?? 'postgres://postgres:postgres@localhost:5432';
const TEMPLATE = 'feature_evidence_template_test';
const DATABASE = 'feature_evidence_test';
if (!['localhost', '127.0.0.1'].includes(new URL(SERVER).hostname)) throw new Error('The database server must be on this machine');
const RELAYED = ENGINE !== 'chromium';
const secret = () => randomBytes(32).toString('hex');
const clean = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, TZ: process.env.TZ, LANG: 'C.UTF-8', NEXT_TELEMETRY_DISABLED: '1', DEFT_TELEMETRY: 'off' });

async function admin(app, ...statements) {
  const { Client } = createRequire(path.join(app, 'packages/db/package.json'))('pg');
  const client = new Client({ connectionString: `${SERVER}/postgres` });
  await client.connect();
  try { for (const statement of statements) await client.query(statement); } finally { await client.end(); }
}

/** The empty database every story starts from a copy of. */
export async function prepareDatabase(app) {
  await admin(app, `DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`, `CREATE DATABASE ${TEMPLATE}`);
  // build.sh has just installed the packages. pnpm checks that before it runs a script, and with the few variables passed
  // on here it can take the install for an outdated one and start another, which fails without a terminal.
  const env = { ...clean(), pnpm_config_verify_deps_before_run: 'false', DATABASE_URL: `${SERVER}/${TEMPLATE}`, JWT_SECRET: secret(), JWT_REFRESH_SECRET: secret() };
  for (const task of ['db:push-full', 'db:seed']) {
    try { execFileSync('pnpm', [task], { cwd: app, env, stdio: 'pipe' }); } catch (error) {
      // Without the lines of a stack trace, so that the message itself is not cut off.
      const said = [error.stdout, error.stderr].map((text) => String(text).split('\n').filter((line) => !/^\s+at /.test(line)).join('\n').slice(-2500));
      throw new Error(plain(`${task} failed: ${said.join('\n')}`));
    }
  }
}

/** Loaded into the API first: requests to these outside addresses go to a stand-in on this machine. */
function standInLoader(standIns) {
  for (const to of Object.values(standIns)) if (new URL(to).hostname !== 'localhost') throw new Error('A stand-in must be on this machine');
  const code = `const to = ${JSON.stringify(standIns)}, real = globalThis.fetch; globalThis.fetch = (input, init) => {
    const url = new URL(input?.url ?? input); return to[url.origin] ? real(new URL(url.pathname + url.search, to[url.origin]), init) : real(input, init); };`;
  return ['--import', `data:text/javascript,${encodeURIComponent(code)}`];
}

export async function startInstall({ app, hosted, settings = {}, logs, standIns, address }) {
  mkdirSync(logs, { recursive: true });
  // Something else on these ports would be tested instead of this install.
  for (const port of [4010, 4011, ...(address ? [4012] : []), 4013, ...(RELAYED ? [4019] : [])]) {
    const taken = await new Promise((resolve) => { const socket = connect(port, 'localhost', () => { socket.destroy(); resolve(true); }); socket.once('error', () => resolve(false)); });
    if (taken) throw new Error(`Port ${port} is in use. Stop what runs there; two runs on one machine are not possible`);
  }
  const uploads = path.join(app, 'apps/api/uploads');
  rmSync(uploads, { recursive: true, force: true });
  await admin(app, `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`, `CREATE DATABASE ${DATABASE} TEMPLATE ${TEMPLATE}`);
  const env = {
    ...clean(), NODE_ENV: 'production', API_PORT: RELAYED ? '4019' : '4011', DATABASE_URL: `${SERVER}/${DATABASE}`,
    NEXT_PUBLIC_APP_URL: WEB, NEXT_PUBLIC_API_URL: API, NEXT_PUBLIC_WS_URL: API, NEXT_PUBLIC_FEATURE_HUDDLES: 'true',
    JWT_SECRET: secret(), JWT_REFRESH_SECRET: secret(), ENCRYPTION_KEY: secret(),
    // Everyone in a story shares one address, so the limits per address are raised.
    ...Object.fromEntries(['AUTH', 'INVITE', 'LOGIN_IP', 'UPLOAD', 'DEFAULT'].map((name) => [`DEFT_${name}_RATE_LIMIT_PER_MINUTE`, '100000'])),
    // Deft has one public address, the made-up one; the pages still ask the API where the build says.
    ...(address ? { NEXT_PUBLIC_APP_URL: address, DEFT_PUBLIC_URL: address } : {}),
    // What a story's feature needs switched on.
    ...settings,
  };
  const processes = [];
  let stopRelay;
  const install = { hosted, setupToken: null, askHosting: null };
  const { Pool } = createRequire(path.join(app, 'packages/db/package.json'))('pg');
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 2 });
  pool.on('error', () => {});
  install.query = async (text, values) => (await pool.query(text, values)).rows;
  /** The same, in a transaction that PostgreSQL lets change nothing. */
  install.read = async (text, values) => {
    const client = await pool.connect();
    try { await client.query('BEGIN READ ONLY'); return (await client.query(text, values)).rows; } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
  };
  install.stop = async () => {
    await stopRelay?.();
    await pool.end().catch(() => {});
    await Promise.all(processes.map((child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode) return resolve();
      const force = setTimeout(() => child.kill('SIGKILL'), 8_000);
      child.once('exit', () => { clearTimeout(force); resolve(); });
      child.kill('SIGTERM');
    })));
  };
  const start = (name, cwd, args, more = {}) => {
    const log = openSync(path.join(logs, `${name}.log`), 'w');
    const child = spawn(process.execPath, args, { cwd: path.join(app, cwd), env: { ...env, ...more }, stdio: ['ignore', log, log] });
    child.once('error', () => {});
    processes.push(child);
    return child;
  };

  try {
    if (hosted) {
      const [cert, key] = ['cert.pem', 'key.pem'].map((file) => path.join(logs, file));
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
      const log = openSync(path.join(logs, 'hosting.log'), 'w');
      const child = fork(path.join(HERE, 'hosting-service.mjs'), [app, cert, key], { cwd: path.join(app, 'apps/api'), env, execArgv: ['--import', 'tsx'], stdio: ['ignore', log, log, 'ipc'] });
      processes.push(child);
      const waiting = new Map();
      child.on('message', ({ id, value }) => { waiting.get(id)?.(value); waiting.delete(id); });
      const answer = (id) => new Promise((resolve, reject) => {
        waiting.set(id, resolve);
        setTimeout(() => reject(new Error('The fake hosting service does not answer')), 30_000).unref();
      });
      const ready = await answer('ready');
      let asked = 0;
      install.askHosting = (ask) => { asked += 1; const reply = answer(asked); child.send({ id: asked, ask }); return reply; };
      install.setupToken = secret();
      Object.assign(env, {
        DEFT_HOSTED: 'true', DEFT_CELL_ID: ready.cellId, DEFT_SEAT_PUBLIC_KEYS: ready.publicKey, DEFT_SEAT_FETCH_TOKEN: ready.fetchToken,
        DEFT_SEAT_STATEMENT_URL: `${HOSTING}/v1/cells/${ready.cellId}/seat-statement`, NODE_EXTRA_CA_CERTS: cert,
        DEFT_SETUP_TOKEN_SHA256: createHash('sha256').update(install.setupToken).digest('hex'), DEFT_SETUP_TOKEN_EXPIRES_AT: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const api = start('api', 'apps/api', [...(standIns ? standInLoader(standIns) : []), '--import', 'tsx', 'src/server.ts']);
    if (RELAYED) stopRelay = await startRelay(4011, 4019);
    const web = start('web', 'apps/web', ['node_modules/next/dist/bin/next', 'start', '-p', '4010']);
    const up = (address) => fetch(address).then((answer) => answer.ok, () => false);
    for (let second = 0; ; second += 1) {
      const gone = [api, web].some((child) => child.exitCode !== null);
      if (!gone && await up(`${API}/health/ready`) && await up(`${WEB}/login`)) return install;
      if (gone || second > 120) {
        const tail = ['api', 'web'].map((name) => readFileSync(path.join(logs, `${name}.log`), 'utf8').split('\n').slice(-15).join('\n')).join('\n');
        throw new Error(`The app did not start. ${plain(tail)}`);
      }
      await sleep(1_000);
    }
  } catch (error) {
    await install.stop();
    throw error;
  }
}
