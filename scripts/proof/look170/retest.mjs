// What the retest pictures need (170, piece 25), on top of the shared seed:
// - two unread channels for Nadia whose last message, as Home's Unread card is sent it (cut to 80 characters with its
//   markup), ends inside a closing tag: one in "</", one in "</p";
// - three Knowledge pages: two with exactly one link each and one with two, for the "1 link" / "2 links" words;
// - the launch brief made into a Knowledge page, as Defty's "Use in Knowledge" (note_to_wiki) records it, for the
//   Knowledge dot in Drive Recent, its drive and the launch chat's Docs list. That record is written to the run's own
//   throwaway database, because the action is Defty's and there is no model key in these runs.
// Everything else goes through the public API.
const html = (t) => `<p>${t}</p>`;
/** `text` cut or padded with words to exactly `n` characters, so the 80-character cut lands where it should. */
const exactly = (text, n) => {
  let t = text;
  while (t.length < n) t = `${t} ok`.slice(0, n);
  return t.slice(0, n);
};
/** The Unread preview length on the server (apps/api/src/routes/dashboard.ts, UNREAD_PREVIEW_LENGTH). */
const PREVIEW = 80;

export async function retest({ nadia, as, state, sql, lit, step, newId }) {
  const vars = {};
  const kai = as('kai'); const mei = as('mei');

  // "<p>" + text + "</p>": the cut at 80 leaves "</" when the text is 75 long, "</p" when it is 74.
  await step('retest: unread previews cut inside a closing tag', async () => {
    const rooms = [state.ids.spaces.random, state.ids.spaces.customers].filter(Boolean);
    const lines = [
      [exactly('Last check of the in-app banner copy before it goes live. All good from me.', PREVIEW - 3 - 2), '</'],
      [exactly('Thank you all for everything this month. The copy is the best we have had.', PREVIEW - 3 - 3), '</p'],
    ];
    for (const [at, [text, cut]] of lines.entries()) {
      const content = html(text);
      if (!content.slice(0, PREVIEW).endsWith(cut)) throw new Error(`the cut would not land in "${cut}"`);
      let sent = false;
      for (const who of [kai, mei]) {
        try { await who.post(`/api/messages/${rooms[at % rooms.length]}`, { content }); sent = true; break; } catch (e) { if (![403, 404].includes(e.status)) throw e; }
      }
      if (!sent) throw new Error('nobody could post in that channel');
    }
  });

  await step('retest: Knowledge pages with one link and with two', async () => {
    const make = (title, content, related) => nadia.post('/api/wiki', { title, content, type: 'fact', scope: 'org', ...(related ? { related_slugs: related } : {}) });
    const slugOf = (r) => (r.page ?? r).slug;
    const faq = slugOf(await make('Pricing FAQ', 'Answers to the questions beta teams ask most about the Team plan.'));
    const hours = slugOf(await make('Support hours', 'Support answers within one working day, 08:00 to 18:00 UTC.'));
    // Links both: it has two links, and each of the others one.
    vars.retestTwoLinks = slugOf(await make('Launch readiness', 'What has to be true before Wednesday: pricing answers and support hours agreed.', [faq, hours]));
    vars.retestOneLink = faq;
  });

  await step('retest: the launch brief in Knowledge', async () => {
    const doc = state.ids.docs.brief;
    if (!doc) throw new Error('no launch brief in the seed');
    const page = await nadia.post('/api/wiki', { title: 'Beacon 2.0 launch brief', content: 'The launch brief, kept as Knowledge: scope, dates and the pricing answers still due.', type: 'resource', scope: 'org' });
    const pageId = (page.page ?? page).id;
    const org = sql(`SELECT org_id FROM documents WHERE id = ${lit(doc)};`);
    const after = JSON.stringify({ wiki_page_id: pageId, source_document_id: doc });
    sql(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, after_state, result, executed_at, created_at, updated_at)
      VALUES (${lit(newId())}, ${lit(org)}, ${lit(nadia.userId)}, 'note_to_wiki', ${lit(JSON.stringify({ note_id: doc, type: 'resource' }))}::jsonb, 'quick', 'approved',
        ${lit(after)}::jsonb, ${lit(JSON.stringify({ wiki_page_id: pageId }))}::jsonb, now(), now(), now());`);
    vars.retestDoc = doc;
  });
  return vars;
}
