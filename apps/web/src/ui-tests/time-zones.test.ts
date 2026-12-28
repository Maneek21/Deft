import assert from 'node:assert/strict';
import test from 'node:test';
import { currentZoneName, findZones, timeZones } from '../lib/time-zones';

test('the list has every zone once, under its current name', () => {
  const zones = timeZones();
  assert.ok(zones.length > 300);
  assert.equal(new Set(zones).size, zones.length);
  for (const zone of ['UTC', 'Asia/Kolkata', 'Europe/Kyiv', 'America/New_York']) assert.ok(zones.includes(zone), zone);
  for (const zone of ['Asia/Calcutta', 'Europe/Kiev']) assert.ok(!zones.includes(zone), zone);
  assert.ok(timeZones('Made/Up').includes('Made/Up'), 'the saved zone is always there');
  assert.equal(currentZoneName('Asia/Calcutta'), 'Asia/Kolkata');
  assert.equal(currentZoneName('Europe/Paris'), 'Europe/Paris');
});

test('a zone is found by any part of its name, now or before', () => {
  const zones = timeZones();
  assert.deepEqual(findZones(zones, 'kolk'), ['Asia/Kolkata']);
  assert.deepEqual(findZones(zones, 'Calcutta'), ['Asia/Kolkata']);
  assert.deepEqual(findZones(zones, 'new york'), ['America/New_York']);
  assert.deepEqual(findZones(zones, 'york, america'), ['America/New_York']);
  assert.deepEqual(findZones(zones, 'zzz'), []);
  assert.equal(findZones(zones, ' ').length, zones.length);
});
