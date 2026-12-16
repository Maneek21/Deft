// What the pictures of screen fixes batch 1 (group sim1) need on top of the rest of the seed:
//   - an agent that never connected and has used all of its actions today (the key wording, and the daily limit)
//   - a DM with the connected agent, with an approval card waiting in it (toasts on a phone)
//   - who each person is, so a page row can mention them or name their own saved Home layout
// Everything goes through APIs that exist before and after the change; only the day's action count is written
// to the run's own throwaway database, because nothing here spends twelve real actions.
export async function sim1({ nadia, state, scout, tool, sql, lit, step, people }) {
  const vars = {};
  const launch = state.ids.spaces.launch;
  const idOf = (r) => (r?.message ?? r)?.id;

  await step('sim1: an agent that never connected, at its daily limit', async () => {
    const made = await nadia.post('/api/agent-employees', { name: 'Tally', role: 'engineering_lead', runtime_kind: 'claude_code', job_title: 'Release notes agent', wake_mode: 'polling', trust_level: 'standard', max_daily_actions: 12,
      system_prompt: 'You are Tally. You collect what changed for the release notes.', expertise_description: 'Collects what changed for the release notes.', mcp_resource_scopes: ['read:workspace'] });
    vars.newAgent = made.employee.id;
    sql(`UPDATE agent_employees SET daily_action_count = max_daily_actions WHERE id = ${lit(vars.newAgent)};`);
  });

  await step('sim1: a DM with the agent, with an approval waiting', async () => {
    const dm = await nadia.post('/api/spaces', { name: 'Scout', type: 'dm', user_ids: [scout.userId] });
    vars.agentDm = (dm.space ?? dm).id;
    const asked = await nadia.post(`/api/messages/${vars.agentDm}`, { content: '<p>Please remind the launch channel that the release notes close at three. Show me the message first.</p>' });
    await tool('fetch_unread', {}).catch(() => {});
    await tool('send_message', { target: { space_id: vars.agentDm }, content: 'Here it is. I will post it when you approve.' });
    await tool('request_human_approval', { action: 'send_message', summary: 'Post the release notes reminder in the launch channel',
      params: { source_message_id: idOf(asked), target: { space_id: launch }, content: 'Reminder: the release notes close at 15:00 today. Add your part before then.' } });
    await new Promise((r) => setTimeout(r, 1500));
    await nadia.post(`/api/spaces/${vars.agentDm}/read`).catch(() => {});
  });

  // {me} and {myName} in a page row are the person who opens it.
  for (const [part, key] of [['owner', 'nadia'], ['admin', 'kai'], ['member', 'mei'], ['guest', 'aria']]) {
    vars[part] = { me: state.sessions[key]?.userId ?? null, myName: people[key]?.name ?? null };
  }
  return vars;
}
