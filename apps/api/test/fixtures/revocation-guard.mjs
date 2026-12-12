// Preload in a dedicated process, before importing any application or package code.
// A caught exception must never turn an unexpected service call into a passing test.
import { isBuiltin, registerHooks, syncBuiltinESMExports } from 'node:module';
import { writeSync } from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import tls from 'node:tls';
import dns from 'node:dns';
import dgram from 'node:dgram';

function stop(reason) {
  writeSync(2, `Unexpected access: ${reason}\n`);
  process.exit(86);
}
if (!process.permission || ['child', 'worker', 'addons', 'fs.write'].some(p => process.permission.has(p))
    || Object.keys(process.env).some(k => !['SYSTEMROOT', 'WINDIR'].includes(k.toUpperCase()))) {
  stop('process settings');
}
const deny = () => stop('network');
globalThis.fetch = globalThis.WebSocket = deny;
tls.connect = https.get = https.request = http2.connect = dgram.createSocket = deny;
for (const resolver of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(resolver)) {
    if (/^(resolve|reverse|lookup)/.test(name)) resolver[name] = deny;
  }
}

// Socket.IO uses exactly one ephemeral HTTP listener and WebSocket transport.
const local = '127.0.0.1';
dns.lookup = (host, options, callback) => {
  if (host !== local) deny();
  process.nextTick(callback ?? options, null, local, 4);
};
let listener;
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (listener || !(this instanceof http.Server) || !this.listenerCount('upgrade')
      || args[0] !== 0 || args[1] !== local) deny();
  listener = this;
  this.once('close', () => { listener = undefined; });
  return listen.apply(this, args);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!listener?.listening || options?.path || options?.host !== local
      || Number(options.port) !== listener.address().port) deny();
  return connect.apply(this, args);
};
syncBuiltinESMExports();
process.on('exit', code => {
  if (!code && listener) process.exitCode = 87;
});

const url = path => new URL(path, import.meta.url).href;
const socket = url('../../src/socket.ts');
const sources = new Set([
  socket, url('../../src/huddle-rooms.ts'), url('../../src/lib/task-realtime.ts'),
  url('../../../web/src/lib/space-socket.ts'),
  url('../../src/routes/members.ts'), url('../../src/routes/spaces.ts'),
  url('./revocation-routes.mjs'), url('./revocation-fakes.mjs'),
]);
const fakePackages = new Set(['@deft/db/schema', '@deft/db/documents', '@deft/db/two-step', 'drizzle-orm', 'jsonwebtoken']);
const client = /^(?:pg\b|postgres|@deft\/|dotenv|nodemailer|redis|ioredis|undici|@aws-sdk)/;
registerHooks({
  resolve(id, context, next) {
    if (isBuiltin(id)) return next(id, context);
    if (sources.has(context.parentURL)) {
      if (context.parentURL === socket && id === './lib/db.js') {
        return { shortCircuit: true, url: url('./revocation-fakes.mjs?socket') };
      }
      if (fakePackages.has(id) || (/^\.\.?\/lib\//.test(id) && id !== './lib/task-realtime.js')) {
        return { shortCircuit: true, url: url('./revocation-fakes.mjs') };
      }
      if (id.endsWith('.js') && id.startsWith('.')) id = id.slice(0, -3) + '.ts';
    }
    if (client.test(id)) stop('client import');
    const result = next(id, context);
    if (sources.has(result.url)) return result;
    const dependency = result.url.split('/node_modules/').at(-1);
    if (dependency === result.url || client.test(dependency) || result.url.endsWith('.node')) stop('unexpected module');
    return result;
  },
});
