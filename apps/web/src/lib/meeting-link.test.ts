import assert from 'node:assert/strict';
import test from 'node:test';
import { meetingButton, meetingLinkChange, webAddress } from './meeting-link';

const button = (hangoutLink: unknown, meeting_channel?: { id: string; name: string | null } | null) => meetingButton({ metadata: { hangoutLink }, meeting_channel });
const label = (link: unknown) => { const shown = button(link); return shown && 'label' in shown ? shown.label : shown; };

test('the button names the service only for its own sites', () => {
  assert.equal(label('https://meet.google.com/abc'), 'Join Google Meet');
  for (const link of ['https://zoom.us/j/1', 'https://us02web.zoom.us/j/1?pwd=x', 'https://ZOOM.us/j/1', 'https://company.zoom.com/j/1']) assert.equal(label(link), 'Join Zoom', link);
  for (const link of ['https://teams.microsoft.com/l/1', 'https://teams.live.com/meet/1']) assert.equal(label(link), 'Join Microsoft Teams', link);
  for (const link of ['https://zoom.us.example.com/j/1', 'https://notzoom.us/j', 'https://example.com/?u=meet.google.com', 'https://meet.google.com@example.com/']) assert.equal(label(link), 'Open meeting link', link);
  assert.deepEqual(button('https://meet.jit.si/Room'), { kind: 'web', href: 'https://meet.jit.si/Room', label: 'Open meeting link', site: 'meet.jit.si' });
});

test('an older http link still opens; anything that is no web address shows nothing', () => {
  assert.equal(label('http://meet.google.com/abc'), 'Join Google Meet');
  for (const link of [null, undefined, '', 7, 'javascript:alert(1)', 'data:text/html,x', 'meet.google.com/a', '//example.com', '/tasks']) assert.equal(button(link), null, String(link));
});

test('a channel is named only when it came with its name', () => {
  assert.deepEqual(button('/chat?space=s1', { id: 's1', name: 'design' }), { kind: 'channel', href: '/chat?space=s1', label: 'Open #design' });
  assert.deepEqual(button('/chat?space=s1', null), { kind: 'closed' });
  assert.deepEqual(button('/chat?space=s1'), { kind: 'closed' });
  // Somebody who can't open it is given no link at all.
  assert.deepEqual(button(undefined, null), { kind: 'closed' });
  assert.deepEqual(button(undefined, { id: 's1', name: 'design' }), { kind: 'channel', href: '/chat?space=s1', label: 'Open #design' });
});

test('a location is a link only when it is one web address and nothing else', () => {
  assert.equal(webAddress(' https://maps.example.test/a ')?.href, 'https://maps.example.test/a');
  assert.equal(webAddress('http://example.test')?.protocol, 'http:');
  for (const text of ['Room 3', 'https://a.test and Room 3', 'example.test', 'javascript:alert(1)', 'ftp://a.test', 'https://', null]) assert.equal(webAddress(text), null, String(text));
});

test('the form sends the link only when it changed', () => {
  const none = { url: '', channel: '' };
  assert.deepEqual(meetingLinkChange(none, none), {});
  assert.deepEqual(meetingLinkChange({ url: 'http://old.test', channel: '' }, { url: 'http://old.test', channel: '' }), {});
  assert.deepEqual(meetingLinkChange(none, { url: ' https://a.test ', channel: '' }), { meeting_link: { url: 'https://a.test' } });
  assert.deepEqual(meetingLinkChange({ url: 'https://a.test', channel: '' }, none), { meeting_link: null });
  assert.deepEqual(meetingLinkChange(none, { url: '', channel: 's1' }), { meeting_link: { space_id: 's1' } });
  assert.deepEqual(meetingLinkChange({ url: '', channel: 's1' }, { url: '', channel: 's1' }), {});
  assert.deepEqual(meetingLinkChange({ url: '', channel: 's1' }, none), { meeting_link: null });
});
