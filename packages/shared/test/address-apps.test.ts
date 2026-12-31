import assert from 'node:assert/strict';
import test from 'node:test';
import { ADDRESS_APPS, addressApp, isFrameOrigin, isThisComputer, readAppAddress } from '../src/address-apps.js';

const plain = { local: false, taken: [] };
const read = (text: string, rules: { local: boolean; taken: readonly string[] } = plain) => {
  const answer = readAppAddress(text, rules);
  return answer.ok ? answer.origin : answer.error;
};

test('an address is kept as its origin', () => {
  for (const [typed, kept] of [
    ['https://email.team.example', 'https://email.team.example'],
    ['https://email.team.example/', 'https://email.team.example'],
    ['  https://Email.Team.Example  ', 'https://email.team.example'],
    ['https://email.team.example:443', 'https://email.team.example'],
    ['https://email.team.example:8443', 'https://email.team.example:8443'],
    ['https://mail-2.team.example', 'https://mail-2.team.example'],
    ['https://post.bücher.example', 'https://post.xn--bcher-kva.example'],
    ['https://192.168.1.5:8790', 'https://192.168.1.5:8790'],
    ['https://box', 'https://box'],
  ] as const) assert.equal(read(typed), kept, typed);
});

test('a host that a page policy could read as more than one name is refused', () => {
  for (const typed of [
    'https://*', 'https://*.team.example', 'https://a;sandbox', 'https://a,b.example', 'https://a"b', "https://a'b.example", 'https://a_b.example',
    'https://[::1]', 'https://[2001:db8::1]:8443', 'https://team.example.', 'https://team..example', 'https://-a.example', 'https://a-.example',
    'https://a.-b.example', 'https://a!b.example', 'https://a$b.example', 'https://a&b.example', 'https://a(b).example', 'https://a=b.example', 'https://a~b.example', 'https://a+b.example', 'https://a`b.example', 'https://a{b}.example',
  ]) assert.match(read(typed), /^Use a name made of letters, digits, hyphens and single dots, /, typed);
});

test('a name, a password, a path, a query or a fragment is refused, and the address itself is shown', () => {
  for (const typed of [
    'https://ada@email.team.example', 'https://ada:secret@email.team.example', 'https://:secret@email.team.example', 'https://email.team.example/inbox', 'https://email.team.example//',
    'https://email.team.example?a=1', 'https://email.team.example/?', 'https://email.team.example#top', 'https://email.team.example/#',
  ]) assert.equal(read(typed), 'Write only the address itself, with nothing before or after the name: https://email.team.example', typed);
});

test('only https, and plain http on this computer when Deft is only there too', () => {
  const https = 'The address has to begin with https://.';
  const orHere = 'The address has to begin with http://127.0.0.1: and a number, or with https://.';
  for (const typed of ['http://email.team.example', 'ftp://email.team.example', 'javascript:alert(1)', 'data:text/html,x', 'email.team.example:8790', 'blob:https://email.team.example/x', 'file:///etc/hosts']) {
    assert.equal(read(typed), https, typed);
    assert.equal(read(typed, { local: true, taken: [] }), orHere, typed);
  }
  for (const typed of ['http://localhost:8790', 'http://127.0.0.1:8790']) {
    assert.equal(read(typed), https);
    assert.equal(read(typed, { local: true, taken: [] }), typed);
  }
  for (const typed of ['http://127.0.0.2:8790', 'http://localhost.team.example', 'http://[::1]:8790', 'http://192.168.1.5:8790']) assert.equal(read(typed, { local: true, taken: [] }), orHere, typed);
  for (const typed of ['', 'email.team.example', 'https://', '//email.team.example', 'https://a b.example', 'https://a<b']) {
    assert.equal(read(typed), 'This is not an address. Write it like https://app.team.example.', typed);
  }
});

test('an address Deft answers at is refused, however it is written', () => {
  const taken = ['https://team.example', 'https://api.team.example:8443'];
  for (const typed of ['https://team.example', 'https://TEAM.example:443/', 'https://api.team.example:8443']) {
    assert.equal(read(typed, { local: false, taken }), 'This is an address of Deft itself. The app needs a name of its own, like https://app.team.example.', typed);
  }
  assert.equal(read('https://api.team.example', { local: false, taken }), 'https://api.team.example');
});

test('a frame takes exactly a saved https address', () => {
  for (const origin of ['https://email.team.example', 'https://email.team.example:8443']) assert.equal(isFrameOrigin(origin), true, origin);
  for (const origin of ['', 'https://email.team.example/', 'https://Email.team.example', 'https://email.team.example:443', ' https://email.team.example', 'https://email.team.example; script-src *',
    'https://a https://b', 'https://*', "'self'", '*', 'http://email.team.example', 'http://localhost:8790', 'http://127.0.0.1:8790', 'https://ada@email.team.example', 'https://[::1]', 'null', 'data:']) {
    assert.equal(isFrameOrigin(origin), false, origin);
  }
});

test('this computer is plain http on localhost or 127.0.0.1', () => {
  assert.deepEqual(['http://localhost:3000', 'http://127.0.0.1', 'http://127.0.0.1:3000/base'].map(isThisComputer), [true, true, true]);
  assert.deepEqual(['https://localhost:3000', 'http://192.168.1.5:3000', 'http://localhost.example', 'http://127.0.0.1.example', '', 'localhost:3000'].map(isThisComputer), [false, false, false, false, false, false]);
});

test('what to type on the server names both addresses and the workspace', () => {
  assert.equal(new Set(ADDRESS_APPS.map((app) => app.id)).size, ADDRESS_APPS.length);
  assert.equal(addressApp('other'), undefined);
  const { start } = addressApp('email')!;
  const at = { deft: 'https://team.example', api: null, origin: 'https://email.team.example', workspace: 'ws-1' };
  assert.deepEqual(start.lines(at), [
    'git clone -c advice.detachedHead=false --branch mail-v0.3.0 https://github.com/Maneek21/deft-email',
    'cd deft-email/mail',
    'echo DEFT_URL=https://team.example >> .env',
    'echo DEFT_EMAIL_URL=https://email.team.example >> .env',
    'echo DEFT_EMAIL_WORKSPACE=ws-1 >> .env',
    'docker compose up -d --wait',
  ]);
  assert.ok(start.lines({ ...at, api: 'https://api.team.example' }).includes('echo DEFT_API_URL=https://api.team.example >> .env'));
  assert.deepEqual(start.move(at), ['cd deft-email/mail', 'echo DEFT_EMAIL_URL=https://email.team.example >> .env', 'docker compose up -d --wait'], 'nothing else in the file is touched');
});
