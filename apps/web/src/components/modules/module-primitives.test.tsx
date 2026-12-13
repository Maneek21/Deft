import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModuleErrorState } from './module-primitives';

function renderError(isGuest: boolean) {
  return renderToStaticMarkup(createElement(ModuleErrorState, {
    isGuest,
    message: 'App not found',
    onRetry: () => {},
  }));
}

test('guest app links explain membership without suggesting a retry or a lookup result', () => {
  const html = renderError(true);
  assert.match(html, /Guests can’t open workspace apps/);
  assert.match(html, /workspace admin.*member/);
  assert.doesNotMatch(html, /App not found|Retry|<button/);
});

test('members still see the app error and retry action', () => {
  const html = renderError(false);
  assert.match(html, /App not found/);
  assert.match(html, /<button.*Retry/);
  assert.doesNotMatch(html, /Guests/);
});
