// What the "settled" pictures need (170, piece 31): delivery notes the server writes when
// Nadia writes to a connected agent, some followed by the agent's own answer.
//   settledReply:   a DM with Quill. Quill's runtime is offline, so the note says "Queued for Quill. Their
//                   runtime is offline…"; Quill then reconnects and replies.
//   settledFile:    a DM with Relay. Relay is live, so the note says "Sent to Relay…"; Relay then sends a
//                   file (document_send, approved by Nadia), as in the month simulation.
//   settledWaiting: a DM with Atlas, which never connected: the note stays "Queued for Atlas. Connect…".
//   settledChannel: #handoffs, where Nadia mentions Quill while it is offline and Quill replies: a channel
//                   keeps its note as written.
// The notes come from the server's own worker; the agents answer through their MCP keys. Only the
// "offline" time is set in the run's throwaway database, because a seed cannot wait five minutes.
import { McpClient } from '../lib/mcp.mjs';
import { eventually } from '../lib/api.mjs';

const html = (t) => `<p>${t}</p>`;

export async function settled({ base, nadia, sql, lit, step }) {
  const vars = {};
  const agents = {};

  const channel = await step('settled: #handoffs', async () => {
    const made = await nadia.post('/api/spaces', { name: 'handoffs', type: 'public', description: 'Work handed to agents and back' });
    return (made.space ?? made).id;
  });
  if (channel) vars.settledChannel = channel;

  await step('settled: three agents', async () => {
    for (const [key, name, job] of [['quill', 'Quill', 'Writing agent'], ['relay', 'Relay', 'Reporting agent'], ['atlas', 'Atlas', 'Planning agent']]) {
      const r = await nadia.post('/api/agent-employees', {
        name, role: 'product_designer', runtime_kind: 'claude_code', job_title: job, wake_mode: 'polling', trust_level: 'standard', max_daily_actions: 40,
        system_prompt: `You are ${name}. You answer Nadia in chat.`, expertise_description: job,
        space_ids: key === 'quill' && channel ? [channel] : [], project_ids: [], mcp_resource_scopes: ['read:workspace', 'write:workspace'],
      });
      agents[key] = { name, userId: r.user_id, employeeId: r.employee?.id, slug: r.employee?.slug, mcp: new McpClient(base, r.api_key, { label: `${name} (scripted client)` }) };
    }
  });
  const tool = (key, name, args) => agents[key].mcp.call(name, { caller_employee_slug: agents[key].slug, ...args });
  const dm = async (key) => (await nadia.post('/api/spaces', { name: agents[key].name, type: 'dm', user_ids: [agents[key].userId] })).id;
  const say = async (space, content) => { const r = await nadia.post(`/api/messages/${space}`, { content: html(content) }); return (r.message ?? r).id; };
  // The server's note for this message, once its worker has written it.
  const noteFor = (space, state) => eventually(() => Number(sql(`SELECT count(*) FROM messages WHERE space_id = ${lit(space)}
    AND metadata->>'kind' = 'system_note' AND metadata->>'subtype' = 'byoa_mention_received' AND metadata->>'delivery_state' = ${lit(state)};`)) > 0, { tries: 30, waitMs: 1000 });

  await step('settled: Quill was last seen hours ago', async () => {
    await agents.quill.mcp.initialize();
    sql(`UPDATE agent_employees SET last_mcp_call_at = now() - interval '3 hours' WHERE id = ${lit(agents.quill.employeeId)};
      UPDATE agent_channel_connections SET last_seen_at = now() - interval '3 hours' WHERE agent_employee_id = ${lit(agents.quill.employeeId)};`);
  });

  await step('settled: a queued note, then Quill replies (DM)', async () => {
    const space = await dm('quill'); vars.settledReply = space;
    await say(space, 'Quill, can you draft the customer note about the new status page? Two short paragraphs.');
    await noteFor(space, 'queued');
    if (channel) {
      await say(channel, `<@${agents.quill.userId}|Quill> please add the status page note to the handoff list.`);
      await noteFor(channel, 'queued');
    }
    await tool('quill', 'fetch_unread', {}).catch(() => {});
    await tool('quill', 'send_message', { target: { space_id: space }, content: 'Here is the draft. The first paragraph says what changed, the second where to find the page. I kept it under 90 words.' });
    if (channel) await tool('quill', 'send_message', { target: { space_id: channel }, content: 'Added: the status page note, due Thursday.' });
  });

  await step('settled: a "Sent to" note, then a file from Relay (DM)', async () => {
    await agents.relay.mcp.initialize();
    const space = await dm('relay'); vars.settledFile = space;
    const ask = await say(space, 'Relay, please send me the uptime numbers for last week as a file.');
    await noteFor(space, 'sent');
    await tool('relay', 'fetch_unread', {}).catch(() => {});
    const sent = await tool('relay', 'document_send', { source_message_id: ask, filename: 'uptime-last-week.csv', mime_type: 'text/csv',
      content: 'Day,Uptime\nMonday,100.00%\nTuesday,99.98%\nWednesday,100.00%\nThursday,99.95%\nFriday,100.00%\n', caption: 'Uptime for last week, one row per day.' });
    const id = (typeof sent === 'string' ? JSON.parse(sent) : sent)?.action_id;
    if (!id) throw new Error('document_send gave no action id');
    await nadia.post(`/api/agent/actions/${id}/approve`, {});
    await eventually(() => Number(sql(`SELECT count(*) FROM messages WHERE space_id = ${lit(space)} AND user_id = ${lit(agents.relay.userId)};`)) > 0, { tries: 20, waitMs: 1000 });
  });

  await step('settled: a queued note with no reply yet (DM)', async () => {
    const space = await dm('atlas'); vars.settledWaiting = space;
    await say(space, 'Atlas, when you are connected, please plan the January release dates.');
    await noteFor(space, 'queued');
  });

  await step('settled: read marks', async () => {
    for (const space of [vars.settledReply, vars.settledFile, vars.settledWaiting, vars.settledChannel]) if (space) await nadia.post(`/api/spaces/${space}/read`);
  });
  return vars;
}
