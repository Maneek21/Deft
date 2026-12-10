/**
 * OAuth redirect URIs (release 165): a client's redirect URI must use https,
 * or http on a loopback host (localhost, 127.0.0.1, [::1]). Any other scheme
 * is refused, whatever its host, as are userinfo and a fragment.
 *
 * No database. The routes are covered in oauth-redirect-uri-db.test.ts.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/oauth-redirect-uri.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSafeRedirectUri } from '../src/lib/oauth-mcp.js';

test('https anywhere, and http on a loopback host, are allowed', () => {
  for (const uri of [
    'https://claude.ai/api/mcp/auth_callback',
    'https://example.test/oauth/callback?client=1',
    'https://localhost/callback',
    'http://localhost:3999/callback',
    'http://localhost/callback',
    'http://127.0.0.1:53682/callback',
    'http://[::1]:8080/callback',
    'HTTP://LOCALHOST:3999/callback',
    'http://127.0.0.1:8080/cb',
    'https://example.test:443/cb',
    'https://EXAMPLE.test/cb',
  ]) {
    assert.equal(isSafeRedirectUri(uri), true, uri);
  }
});

test('any other scheme is refused, also with a loopback host', () => {
  for (const uri of [
    'javascript://localhost/%0aalert(document.domain)//',
    'javascript://127.0.0.1/%0aalert(1)',
    'JavaScript://LocalHost/%0aalert(1)',
    'javascript://[::1]/%0aalert(1)',
    'data://localhost/text/html,hello',
    'data://127.0.0.1/x',
    'vbscript://localhost/msgbox',
    'file://localhost/etc/passwd',
    'file://127.0.0.1/c:/windows',
    'ftp://localhost/callback',
    'ws://localhost:3999/callback',
    'blob:http://localhost/1234',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'myapp://localhost/callback',
  ]) {
    assert.equal(isSafeRedirectUri(uri), false, uri);
  }
});

test('http is refused for any host that is not loopback', () => {
  for (const uri of [
    'http://example.test/callback',
    'http://localhost.example.test/callback',
    'http://127.0.0.1.example.test/callback',
    'http://127.0.0.2/callback',
    'http://0.0.0.0/callback',
    'http://[::2]/callback',
  ]) {
    assert.equal(isSafeRedirectUri(uri), false, uri);
  }
});

test('userinfo and a fragment are refused', () => {
  for (const uri of [
    'https://user@example.test/callback',
    'https://user:pass@example.test/callback',
    'http://localhost@example.test/callback',
    'http://user@localhost:3999/callback',
    'https://example.test/callback#frag',
    'http://localhost:3999/callback#',
    'https://example.test/callback?x=1#',
  ]) {
    assert.equal(isSafeRedirectUri(uri), false, uri);
  }
});

test('an empty user name is refused too', () => {
  for (const uri of [
    'https://@example.test/cb',
    'https://:@example.test/cb',
    'http://@localhost:3999/cb',
    'http://:@127.0.0.1/cb',
    'https:///@example.test/callback',
    'https:////@example.test/callback',
    'https:/\\@example.test/callback',
    'https://\\@example.test/callback',
    'http:///@localhost:3999/cb',
    'http:///localhost:3999/cb',
  ]) {
    assert.equal(isSafeRedirectUri(uri), false, uri);
  }
});

test('control characters and spaces are refused anywhere in the URI', () => {
  for (const uri of [
    'https://\t/@example.test/cb',
    'https://\r/@example.test/cb',
    'https://\n/@example.test/cb',
    'https://\t\\@example.test/cb',
    'https://exa\tmple.test/cb',
    'http://local\nhost:3999/cb',
    'ht\ttps://example.test/cb',
    ' https://example.test/cb',
    'https://example.test/cb ',
    'https://example.test/c b',
    'https://example.test/cb\u0000',
    'https://example.test/cb\u007f',
  ]) {
    assert.equal(isSafeRedirectUri(uri), false, uri);
  }
});

test('http names its loopback host exactly as localhost, 127.0.0.1 or [::1]', () => {
  for (const uri of [
    'http://127.1/cb',
    'http://2130706433/cb',
    'http://0x7f.1/cb',
    'http://0x7f000001/cb',
    'http://0177.0.0.1/cb',
    'http://127.000.000.001/cb',
    'http://%6cocalhost/cb',
    'http://localhost./cb',
    'http://[0:0:0:0:0:0:0:1]/cb',
    'http://[0000::1]:8080/cb',
    'http://[::ffff:127.0.0.1]/cb',
  ]) {
    assert.equal(isSafeRedirectUri(uri), false, uri);
  }
});

test('what is not a URL is refused', () => {
  for (const uri of ['', 'localhost:3999/callback', '/callback', 'not a url', 'https://', 'http://']) {
    assert.equal(isSafeRedirectUri(uri), false, JSON.stringify(uri));
  }
});
