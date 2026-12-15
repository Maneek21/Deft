// What the chat pictures need, in #design: every kind of message a channel can hold, pins, saved and scheduled
// messages and reminders. Kai also keeps a public channel Nadia has not joined. Three voice messages and one link
// card are written to the run's own throwaway database, because no speech model and no other website is reached here.
const html = (t) => `<p>${t}</p>`;

export async function talk({ base, nadia, as, state, sql, lit, step, newId }) {
  const vars = { talk: state.ids.spaces.design };
  const room = vars.talk; const kai = as('kai'); const mei = as('mei');
  const post = async (who, content, extra = {}) => { const r = await who.post(`/api/messages/${room}`, { content, ...extra }); return (r.message ?? r).id; };
  const org = sql(`SELECT org_id FROM spaces WHERE id = ${lit(room)};`);

  await step('talk: an edited message, a deleted one and a quote', async () => {
    const edited = await post(kai, html('The amber day on the status strip is hard to see in dark mode.'));
    await kai.patch(`/api/messages/${edited}`, { content: html('The amber day on the status strip is hard to see in dark mode. Could it get a small mark as well?') });
    const gone = await post(mei, html('Wrong channel, sorry.'));
    await mei.req('DELETE', `/api/messages/${gone}`);
    vars.talkEdited = edited;
    vars.talkPinned = await post(mei, `<blockquote><p><strong>Kai Moreno</strong>: Could it get a small mark as well?</p></blockquote>${html('Yes. A dot under the day, so colour is never the only sign.')}`);
    for (const who of [nadia, kai]) await who.post(`/api/messages/${vars.talkPinned}/reactions`, { emoji: '👍' });
    await nadia.post(`/api/messages/${vars.talkPinned}/reactions`, { emoji: '🎉' });
  });

  await step('talk: a file, a document and a link', async () => {
    const form = new FormData();
    form.append('file', new Blob(['Day,Colour,Mark\nAmber,#b45309,dot\nRed,#b91c1c,dot\n'.repeat(30)], { type: 'text/csv' }), 'status-strip-colours.csv');
    const up = await fetch(`${mei.base}/api/upload`, { method: 'POST', headers: { authorization: `Bearer ${mei.access}` }, body: form });
    const file = await up.json();
    if (!up.ok) throw new Error(`upload said ${up.status} ${file.code}`);
    await post(mei, html('All colours with their marks:'), { file_ids: [(file.file ?? file).id] });
    await post(nadia, html('The scope did not change, see the brief.'), { document_ids: [state.ids.docs.brief] });
    const link = await post(kai, html('Good reading on colour and charts: <a href="https://example.com/colour-is-not-enough">https://example.com/colour-is-not-enough</a>'));
    const card = [{ url: 'https://example.com/colour-is-not-enough', title: 'Colour is not enough: marks, shapes and words in small charts', description: 'Why one reader in twelve misses the red bar, and three cheap ways to help.', image: null, favicon: null, siteName: 'Example Journal' }];
    await new Promise((r) => setTimeout(r, 3000)); // the app looks the link up first, and finds nothing
    sql(`UPDATE messages SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || jsonb_build_object('link_previews', ${lit(JSON.stringify(card))}::jsonb) WHERE id = ${lit(link)};`);
  });

  await step('talk: a webhook', async () => {
    const made = await nadia.post(`/api/spaces/${room}/hooks`, { name: 'Design checks' });
    const at = JSON.stringify(made).match(/\/api\/hooks\/[^"\\]+/)?.[0];
    if (!at) throw new Error(`no address in ${Object.keys(made).join(', ')}`);
    const r = await fetch(`${base}${at}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Contrast check passed: 48 pairs, the lowest is 4.6 to 1.' }) });
    if (!r.ok) throw new Error(`the webhook said ${r.status}`);
  });

  await step('talk: voice messages', async () => {
    const clip = (who, name, status, at, text) => {
      const id = newId(); const message = newId(); const ready = status === 'ready'; const shown = status === 'transcribing' ? 'processing' : status;
      const summary = { tldr: 'The dot stays. Mei tries it on a phone today.', decisions: ['A dot under amber and red days'], actions: ['Mei: check it at 360 wide'], blockers: [] };
      const meta = { clip_id: id, clip_status: shown, ...(ready ? { clip_summary: summary, clip_duration_s: 48, clip_user_name: name, clip_has_transcript: true } : {}) };
      sql(`BEGIN;
        INSERT INTO messages (id, org_id, space_id, user_id, content, metadata, created_at, updated_at) VALUES (${lit(message)}, ${lit(org)}, ${lit(room)}, ${lit(who.userId)}, ${lit(`[[clip:${id}:${shown}]]`)}, ${lit(JSON.stringify(meta))}::jsonb, now() + interval '${at} seconds', now() + interval '${at} seconds');
        INSERT INTO clips (id, org_id, space_id, message_id, context_type, context_id, created_by, duration_s, file_key, file_size, status, transcript, segments, summary, created_at, updated_at)
          VALUES (${lit(id)}, ${lit(org)}, ${lit(room)}, ${lit(message)}, 'space', ${lit(room)}, ${lit(who.userId)}, 48, 'look/none.webm', 48000, '${status}', ${ready ? lit(text) : 'NULL'}, ${ready ? `${lit(JSON.stringify([{ start: 0, end: 21, text: text.slice(0, 92) }, { start: 21, end: 48, text: text.slice(92) }]))}::jsonb` : 'NULL'}, ${ready ? `${lit(JSON.stringify(summary))}::jsonb` : 'NULL'}, now(), now());
        COMMIT;`);
    };
    clip(mei, 'Mei Lin Zhang', 'ready', 0, 'I tried the dot on the laptop and it reads well, also in the dark. I will try it on a phone today. If it holds at that size we keep it, and I change the component list tomorrow morning.');
    clip(kai, 'Kai Moreno', 'transcribing', 1);
    clip(nadia, 'Nadia Okafor', 'failed', 2);
    await new Promise((r) => setTimeout(r, 3500));
  });

  await step('talk: the newest messages', async () => {
    await post(mei, html(`<@${nadia.userId}|Nadia Okafor> can you look at the dot before noon?`));
    vars.talkMine = await post(nadia, html(`<@${kai.userId}|Kai Moreno> I like the dot. Please keep it at that size.`));
    await nadia.patch(`/api/messages/${vars.talkMine}`, { content: html(`<@${kai.userId}|Kai Moreno> I like the dot. Please keep it at that size, also on a phone.`) });
    await kai.post(`/api/messages/${vars.talkMine}/reactions`, { emoji: '🙌' });
    await kai.post(`/api/messages/${room}`, { content: html('Will do.'), parent_id: vars.talkMine });
  });

  await step('talk: pins, saved, scheduled and reminders', async () => {
    for (const id of [vars.talkEdited, vars.talkPinned]) await nadia.post(`/api/spaces/${room}/pins`, { message_id: id });
    for (const id of [vars.talkPinned, vars.talkEdited]) await nadia.post('/api/bookmarks', { message_id: id, space_id: room });
    await nadia.post('/api/scheduled-messages', { space_id: room, content: html('Design review moves to 11:00 today.'), scheduled_for: '2026-12-15T09:00:00.000Z' });
    await nadia.post('/api/scheduled-messages', { space_id: room, content: html('Please add your notes on the status page before lunch, so that Mei can work them in this afternoon.'), scheduled_for: '2026-12-16T09:30:00.000Z' });
    for (const [content, remind_at] of [['Ask Larkspur Health for a date', '2026-12-15T10:00:00.000Z'], ['Read the blog post once more, out loud', '2026-12-16T08:30:00.000Z']]) await nadia.post('/api/reminders', { content, remind_at });
    await nadia.post(`/api/spaces/${room}/read`);
  });

  await step('talk: a public channel Nadia has not joined', async () => {
    const made = await kai.post('/api/spaces', { name: 'cycling', type: 'public', description: 'Rides on Sunday, parts on Monday', user_ids: [mei.userId] });
    vars.club = (made.space ?? made).id;
    // user_ids names the members of a DM only: Mei joins the public channel herself, as a person would.
    await mei.post(`/api/spaces/${vars.club}/join`);
    const say = async (who, content, parent_id) => { const r = await who.post(`/api/messages/${vars.club}`, { content: html(content), ...(parent_id ? { parent_id } : {}) }); return (r.message ?? r).id; };
    await say(kai, 'Sunday, 9:00, the long way round the lake. About 60 km, two coffee stops.');
    vars.clubThread = await say(mei, 'Is the gravel part dry again?');
    await say(kai, 'Dry since Thursday. Bring lights, the tunnel is dark.', vars.clubThread);
    await say(mei, 'Then I am in.', vars.clubThread);
  });
  return vars;
}
