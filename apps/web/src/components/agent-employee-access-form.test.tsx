import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmployeeAccessForm, PostingChannelList } from './agent-employee-access-form';
import { POST_MESSAGES_ONLY_MARKER, accessCreateFields, accessModeOf, accessSaveBody, channelChoices, fetchChannelChoices } from '@/lib/agent-posting-only';

const channels = [
  { id: 'c-deploys', name: 'deploys', type: 'public' as const },
  { id: 'c-payroll', name: 'payroll-review', type: 'private' as const },
];

test('H2-web-1: an admin sees both choices and, for "Post messages only", the channel checklist', () => {
  const html = renderToStaticMarkup(
    <EmployeeAccessForm employeeName="Build Bot" canEdit mode="post_only" channels={channels} selected={new Set(['c-deploys'])} hiddenListedCount={0} />,
  );
  assert.match(html, /Everything its trust level allows/);
  assert.match(html, /Post messages only/);
  assert.match(html, /It can post only in the channels you tick\. It can(&#x27;|')t read messages, see people or change tasks\./);
  assert.match(html, /deploys/);
  assert.match(html, /payroll-review/);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
  assert.match(html, /every key it has and its channel connection/);
  assert.match(html, />Save</);
});

test('H2-web-2: the checklist is hidden while "Everything" is chosen', () => {
  const html = renderToStaticMarkup(
    <EmployeeAccessForm employeeName="Build Bot" canEdit mode="everything" channels={channels} selected={new Set()} hiddenListedCount={0} />,
  );
  assert.doesNotMatch(html, /type="checkbox"/);
});

test('H2-web-3: a member sees the setting read-only, with no controls', () => {
  const html = renderToStaticMarkup(
    <EmployeeAccessForm employeeName="Build Bot" canEdit={false} mode="post_only" channels={[]} selected={new Set(['c-deploys'])} hiddenListedCount={0} />,
  );
  assert.match(html, /Post messages only/);
  assert.match(html, /can post only in 1 channel/);
  assert.match(html, /Only workspace owners and admins can change this/);
  assert.doesNotMatch(html, /<input|<button/);
});

test('H2-web-4: Save sends the marker and the ticked channels; switching back sends an empty tools list', () => {
  assert.deepEqual(accessSaveBody('post_only', ['c-deploys', 'c-payroll', 'c-deploys']), {
    disabled_tools: [POST_MESSAGES_ONLY_MARKER],
    space_ids: ['c-deploys', 'c-payroll'],
  });
  assert.deepEqual(accessSaveBody('everything', ['c-deploys']), { disabled_tools: [] });
  assert.equal(accessModeOf([POST_MESSAGES_ONLY_MARKER]), 'post_only');
  assert.equal(accessModeOf(['member_list']), 'everything');
  assert.equal(accessModeOf(null), 'everything');
});

test('H2-web-5: the choices are public channels and the admin\'s private channels, never DMs or archived ones', () => {
  const choices = channelChoices(
    [
      { id: 'c-payroll', name: 'payroll-review', type: 'private' },
      { id: 'c-dm', name: 'dm', type: 'dm' },
      { id: 'c-group', name: 'group', type: 'group_dm' },
      { id: 'c-old', name: 'old', type: 'private', is_archived: true },
    ],
    [{ id: 'c-deploys', name: 'deploys' }, { id: 'c-general', name: 'general' }],
  );
  assert.deepEqual(choices.map((c) => c.id), ['c-deploys', 'c-general', 'c-payroll']);
});

test('H2-web-6: listed channels hidden from this admin are named as dropped on save', () => {
  const html = renderToStaticMarkup(
    <EmployeeAccessForm employeeName="Build Bot" canEdit mode="post_only" channels={channels} selected={new Set(['c-deploys', 'c-hidden'])} hiddenListedCount={1} />,
  );
  assert.match(html, /1 channel on its list isn(&#x27;|')t shown here \(a private channel you(&#x27;|')re not in, or an archived one\); saving removes it\./);
  assert.doesNotMatch(html, /is private and hidden/);
});

test('H2-web-7: on create, "Post messages only" sends the marker and the ticked channels; left off, nothing is added', () => {
  assert.deepEqual(accessCreateFields(true, ['c-deploys', 'c-deploys']), {
    disabled_tools: [POST_MESSAGES_ONLY_MARKER],
    space_ids: ['c-deploys'],
  });
  assert.deepEqual(accessCreateFields(true, []), { disabled_tools: [POST_MESSAGES_ONLY_MARKER], space_ids: [] });
  assert.deepEqual(accessCreateFields(false, ['c-deploys']), {});
});

test('H2-web-8: the create screen\'s checklist lists the channels and warns when none is ticked', () => {
  const html = renderToStaticMarkup(<PostingChannelList channels={channels} selected={new Set()} />);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
  assert.match(html, /With no channel ticked it can post nowhere\./);
  assert.doesNotMatch(html, /hidden from you/);
});

test('H2-web-9: with only hidden channels on its list and none ticked here, the empty-list warning shows', () => {
  const html = renderToStaticMarkup(
    <EmployeeAccessForm employeeName="Build Bot" canEdit mode="post_only" channels={channels} selected={new Set(['c-hidden'])} hiddenListedCount={1} />,
  );
  assert.match(html, /With no channel ticked it can post nowhere\./);
});

test('H2-web-10: a read-only note given by the page replaces the default one', () => {
  const html = renderToStaticMarkup(
    <EmployeeAccessForm employeeName="Build Bot" canEdit={false} mode="post_only" channels={[]} selected={new Set(['c-deploys'])} hiddenListedCount={0}
      readOnlyNote="Only this agent's owner can change it." />,
  );
  assert.match(html, /Only this agent(&#x27;|')s owner can change it\./);
  assert.doesNotMatch(html, /Only workspace owners and admins can change this/);
});

test('H2-web-11: the channel list fails loudly when either request fails, so a save never drops channels', async () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const fetchOk = async (path: string) => (path.startsWith('/api/spaces/browse')
    ? ok({ spaces: [{ id: 'c-deploys', name: 'deploys' }] })
    : ok([{ id: 'c-payroll', name: 'payroll-review', type: 'private' }]));
  assert.deepEqual((await fetchChannelChoices(fetchOk)).map((c) => c.id), ['c-deploys', 'c-payroll']);
  for (const failing of ['/api/spaces/browse', '/api/spaces?']) {
    const fetchBad = async (path: string) => ((path + '?').startsWith(failing) ? new Response('{}', { status: 500 }) : fetchOk(path));
    await assert.rejects(fetchChannelChoices(fetchBad), /channel list/i);
  }
});

test('the channel list goes on past the 100 public channels one answer holds', async () => {
  const rooms = Array.from({ length: 230 }, (_, i) => ({ id: `c-${i}`, name: `room-${String(i).padStart(3, '0')}` }));
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const asked: string[] = [];
  const choices = await fetchChannelChoices(async (path) => {
    asked.push(path);
    if (!path.startsWith('/api/spaces/browse')) return ok([]);
    const offset = Number(new URLSearchParams(path.split('?')[1]).get('offset') ?? 0);
    return ok({ spaces: rooms.slice(offset, offset + 100) });
  });
  assert.equal(choices.length, 230);
  assert.equal(asked.length, 4);
});
