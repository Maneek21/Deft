import assert from 'node:assert/strict';
import test from 'node:test';
import { oauthRedirectTarget, OAUTH_REDIRECT_REFUSED } from './oauth-redirect-target';

// Release 165: the OAuth consent page sends the browser to the client's
// redirect URI on Allow and on Cancel. It goes only to an http or https
// address; anything else leaves the page where it is.

test('an https or http address is navigated to, as the URL reads it', () => {
  assert.equal(oauthRedirectTarget('https://example.test/callback?code=abc&state=1'), 'https://example.test/callback?code=abc&state=1');
  assert.equal(oauthRedirectTarget('http://localhost:3999/callback?code=abc'), 'http://localhost:3999/callback?code=abc');
  assert.equal(oauthRedirectTarget('http://127.0.0.1:53682/callback?error=access_denied'), 'http://127.0.0.1:53682/callback?error=access_denied');
  assert.equal(oauthRedirectTarget('http://[::1]:8080/callback?code=abc'), 'http://[::1]:8080/callback?code=abc');
  assert.equal(oauthRedirectTarget('HTTPS://Example.test/cb'), 'https://example.test/cb');
});

test('any other scheme is refused, whatever its host', () => {
  for (const value of [
    'javascript://localhost/%0aalert(document.domain)//?code=abc',
    'javascript:alert(1)',
    ' javascript:alert(1)',
    'JaVaScRiPt://127.0.0.1/%0aalert(1)',
    'java\tscript://localhost/%0aalert(1)',
    'data://localhost/text/html,hello',
    'data:text/html,<script>alert(1)</script>',
    'vbscript://localhost/msgbox',
    'file://localhost/etc/passwd',
    'blob:https://example.test/1234',
    'about:blank',
    'cursor://anysphere.cursor-mcp/oauth/callback',
  ]) {
    assert.equal(oauthRedirectTarget(value), null, value);
  }
});

test('what is not an address is refused', () => {
  for (const value of [undefined, null, '', '   ', '/settings', 'not a url', 42, {}, ['https://example.test']]) {
    assert.equal(oauthRedirectTarget(value), null, JSON.stringify(value));
  }
});

test('the refusal says what happened without naming the address', () => {
  assert.match(OAUTH_REDIRECT_REFUSED, /return address/);
  assert.equal(OAUTH_REDIRECT_REFUSED.includes('javascript'), false);
});
