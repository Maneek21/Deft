import assert from 'node:assert/strict';
import test from 'node:test';
import { currentZoneName, findZones, sameZone, timeZones, zoneText, zoneTime } from '../lib/time-zones';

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

test('others read the place of a zone, or its hours from UTC', () => {
  for (const [zone, read] of [['America/New_York', 'America/New York'], ['Asia/Calcutta', 'Asia/Kolkata'], ['Etc/GMT+8', 'UTC-8'], ['Etc/GMT-14', 'UTC+14'],
    ['Etc/GMT+0', 'UTC'], ['Etc/UTC', 'UTC'], ['Made/Up', 'Made/Up']] as const) assert.equal(zoneText(zone), read, zone);
});

test('two names of one zone are the same zone', () => {
  for (const [one, other] of [['Asia/Calcutta', 'Asia/Kolkata'], ['Europe/Kiev', 'Europe/Kyiv'], ['Etc/UTC', 'GMT'], ['US/Eastern', 'America/New_York'],
    ['Asia/Ulan_Bator', 'Asia/Ulaanbaatar'], ['Europe/Paris', 'Europe/Paris'], ['Made/Up', 'Made/Up']] as const) {
    assert.ok(sameZone(one, other) && sameZone(other, one), one);
  }
  // The same time on the clock does not make them one.
  assert.equal(sameZone('Asia/Kolkata', 'Asia/Colombo'), false);
  assert.equal(sameZone('Made/Up', 'UTC'), false);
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

test('the time shown follows the clock changes there', () => {
  assert.equal(zoneTime('America/New_York', new Date('2037-03-08T06:59:00Z')), '01:59 (GMT-5)');
  assert.equal(zoneTime('America/New_York', new Date('2037-03-08T07:00:00Z')), '03:00 (GMT-4)');
  assert.equal(zoneTime('Asia/Kolkata', new Date('2037-03-08T18:30:00Z')), '00:00 (GMT+5:30)');
  assert.equal(zoneTime('Made/Up', new Date()), '');
});
