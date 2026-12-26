import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { knownAppName } from '../src/lib/person-app-name.js';

after(async () => { await (await import('../src/lib/db.js')).closeDb(); });

test('a known app is named in one spelling, whatever its capitals, version or brackets', () => {
  for (const [given, shown] of [
    ['Claude', 'Claude'], ['claude', 'Claude'], ['Claude.ai', 'Claude'], ['Claude\u202e', 'Claude'], ['Claude Desktop', 'Claude Desktop'],
    ['claude-code', 'Claude Code'], ['Claude Code/2.1.3', 'Claude Code'], ['Claude Code (deft)', 'Claude Code'], ['ChatGPT', 'ChatGPT'], ['CHATGPT 5', 'ChatGPT'],
    ['Codex', 'Codex'], ['codex_cli 0.46.0-alpha.4', 'Codex'], ['Cursor v1.4.0', 'Cursor'], ['Visual Studio Code 1.99', 'Visual Studio Code'],
    ['Cursor / Grok Build editor', 'Cursor / Grok Build editor'], ['T3 Code', 'T3 Code'],
  ]) assert.equal(knownAppName(given), shown, given);
});

test('any other name is not shown', () => {
  for (const given of [
    'Remote AI app', 'My assistant', 'Claude of Ana', 'Ana’s Claude', 'Claude 4 the salary talks', 'Not Claude', 'Claude Claude', 'Claude\nApproved by Ana',
    'Claude (a) (b) c', '(Claude)', 'Cläude', 'constructor', '2.0', '', '   ', null, undefined, 7, { name: 'Claude' }, `Claude (${'x'.repeat(400)})`,
  ]) assert.equal(knownAppName(given), null, String(given));
});

test('a long name is read at once', () => {
  for (const length of [160, 300]) {
    const fill = (part: string) => part.repeat(length).slice(0, length - 12);
    for (const given of [
      `claude 1a${fill('1')}!`, `claude 1a${fill('1.')}!`, `claude 1${fill('1')}!`, `claude 1${fill('.1')}!`, `claude 1${fill('a')}!`, `claude 1a${fill('a1')}!`,
      `claude${fill(' ')}!`, `claude${fill(' 1')}!`, `claude${fill(' 1a1')}!`, `claude${fill(' / ')}!`, `claude${fill('/1')}!`,
      `claude ${fill('(')}!`, `claude ${fill(')')}!`, `claude ${fill('()')}!`, `claude ${fill(' (')}!`, `claude ${fill(' (1a.1)')}!`,
    ]) {
      const from = performance.now();
      assert.equal(knownAppName(given), null, given);
      const took = performance.now() - from;
      assert.ok(took < 50, `${given.slice(0, 20)} (${length}) took ${took} ms`);
    }
  }
  assert.equal(knownAppName(`claude 1a${'1'.repeat(280)}`), 'Claude');
  assert.equal(knownAppName(`claude 1a.${'1.'.repeat(140)}1`), 'Claude');
});
