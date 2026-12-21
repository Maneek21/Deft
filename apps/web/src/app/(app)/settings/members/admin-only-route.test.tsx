import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { adminRouteAccess, SettingsPageNotAvailable, UNAVAILABLE_SETTINGS_HREF } from './admin-only-route';

test('only an owner or an admin opens the People settings page', () => {
  assert.equal(adminRouteAccess('owner', false), 'allow');
  assert.equal(adminRouteAccess('admin', false), 'allow');
  for (const role of ['member', 'guest', 'superintendent', '', null, undefined]) {
    assert.equal(adminRouteAccess(role, false), 'deny', String(role));
  }
});

test('nothing is decided while the session loads', () => {
  for (const role of ['owner', 'guest', null]) assert.equal(adminRouteAccess(role, true), 'wait');
});

test('a turned-away reader sees a plain not-available state and is sent to the Settings overview', () => {
  assert.match(renderToStaticMarkup(<SettingsPageNotAvailable />), /This page is not available\./);
  assert.equal(UNAVAILABLE_SETTINGS_HREF, '/settings?unavailable=1');
});
