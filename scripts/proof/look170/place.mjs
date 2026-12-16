// What the "place" pictures need (170, piece 32): an agent's approval card after the agent's own message.
// In each case Nadia asks a live agent, the server writes its delivery note, the agent answers in its own
// words and then asks for approval, so the order to see is: request, note, the agent's message, card.
//   placeChannel:  #pricing-desk, where Nadia mentions Tally, which answers and proposes a task.
//   placeDm:       a DM with Tally, the same shape.
//   placeThreadRoot: a thread in #pricing-desk (opened with placeChannel), the same shape inside the thread.
//   placeFiles:    a DM with Courier, two pairs, as in the week-2 file case: the first file was approved and
//                  sent (the receipt sits under Courier's file message); the second waits for approval and
//                  Courier has said nothing yet, so its card stays under the request.
// Everything goes through the public API and the agents' MCP keys. An authenticated tools/list call makes an
// agent count as connected ("Sent to…"); initialize alone does not. It runs only for a job that photographs a
// "place" page, so every other job's company is unchanged.
import { McpClient } from '../lib/mcp.mjs';
import { eventually } from '../lib/api.mjs';
import { pick } from './pages.mjs';

const html = (t) => `<p>${t}</p>`;
const idOf = (r) => (typeof r === 'string' ? JSON.parse(r) : r)?.action_id;

/** Whether a job (the workflow's JOB) photographs a page of the group "place", chosen as shoot.mjs chooses pages. */
export function wantsPlace(job) {
  if (!job || !Array.isArray(job.pages) || !job.pages.length) return false;
  return pick(job.pages).some((route) => route.group?.includes('place'));
}

export async function place({ base, nadia, sql, lit, step, project }) {
  const vars = {};
  const agents = {};

  const channel = await step('place: #pricing-desk', async () => {
    const made = await nadia.post('/api/spaces', { name: 'pricing-desk', type: 'public', description: 'Pricing questions and the work they turn into' });
    return (made.space ?? made).id;
  });

  await step('place: two agents', async () => {
    for (const [key, name, job] of [['tally', 'Tally', 'Pricing agent'], ['courier', 'Courier', 'Reports agent']]) {
      const r = await nadia.post('/api/agent-employees', {
        name, role: 'product_designer', runtime_kind: 'claude_code', job_title: job, wake_mode: 'polling', trust_level: 'standard', max_daily_actions: 40,
        system_prompt: `You are ${name}. You answer Nadia in chat.`, expertise_description: job,
        space_ids: key === 'tally' && channel ? [channel] : [], project_ids: [], mcp_resource_scopes: ['read:workspace', 'write:workspace'],
      });
      agents[key] = { name, userId: r.user_id, employeeId: r.employee?.id, slug: r.employee?.slug, mcp: new McpClient(base, r.api_key, { label: `${name} (scripted client)` }) };
    }
  });
  if (!agents.tally || !agents.courier) return vars;
  const tool = (key, name, args) => agents[key].mcp.call(name, { caller_employee_slug: agents[key].slug, ...args });
  const dm = async (key) => (await nadia.post('/api/spaces', { name: agents[key].name, type: 'dm', user_ids: [agents[key].userId] })).id;
  const say = async (space, content, parent_id) => { const r = await nadia.post(`/api/messages/${space}`, { content: html(content), ...(parent_id ? { parent_id } : {}) }); return (r.message ?? r).id; };
  const mention = (key) => `<@${agents[key].userId}|${agents[key].name}>`;
  // The server's note for this message, once its worker has written it (in the thread `parent`, or at the top):
  // the place holds at least `count` such notes.
  const noteFor = (space, parent = null, count = 1) => eventually(() => Number(sql(`SELECT count(*) FROM messages WHERE space_id = ${lit(space)}
    AND parent_id ${parent ? `= ${lit(parent)}` : 'IS NULL'}
    AND metadata->>'kind' = 'system_note' AND metadata->>'subtype' = 'byoa_mention_received';`)) >= count, { tries: 30, waitMs: 1000 });
  // The agent's waiting card, on the request it was asked in.
  const cardOn = (message) => eventually(() => Number(sql(`SELECT count(*) FROM agent_actions WHERE message_id = ${lit(message)}
    AND approval_status = 'pending';`)) > 0, { tries: 20, waitMs: 1000 });
  const connect = async (key) => { await agents[key].mcp.initialize(); await agents[key].mcp.tools(); };
  // Ask, wait for the note, then the agent answers in its own words and proposes a task (where the answer goes).
  const pair = async ({ space, parent = null, words, answer, title }) => {
    const asked = await say(space, words, parent);
    await noteFor(space, parent);
    await tool('tally', 'fetch_unread', {}).catch(() => {});
    await tool('tally', 'send_message', { target: parent ? { thread_id: parent } : { space_id: space }, content: answer });
    await new Promise((r) => setTimeout(r, 1200));
    await tool('tally', 'request_human_approval', { action: 'task_create', summary: `Create a task: ${title}`,
      params: { source_message_id: asked, ...(project ? { project_id: project } : {}), title, priority: 'p1' } });
    await cardOn(asked);
    return asked;
  };

  await step('place: Tally is live', () => connect('tally'));

  if (channel) {
    await step('place: a request, its note, Tally\'s answer and its card (channel)', async () => {
      await pair({ space: channel, words: `${mention('tally')} please make a task for the pricing answers that are still missing`,
        answer: 'I can add it to the launch project. Please check it first.', title: 'Collect the last three pricing answers' });
      vars.placeChannel = channel;
    });
    await step('place: the same inside a thread (channel)', async () => {
      const root = await say(channel, 'Pricing follow-ups for the Team plan.');
      await pair({ space: channel, parent: root, words: `${mention('tally')} please track the Brindle & Co answer as a task`,
        answer: 'I will track it under the launch project once you approve.', title: 'Get the Brindle & Co pricing answer' });
      vars.placeThreadRoot = root;
    });
  }

  await step('place: a request, its note, Tally\'s answer and its card (DM)', async () => {
    const space = await dm('tally');
    await pair({ space, words: 'Tally, please make a task to send the new price sheet to the beta teams.',
      answer: 'Here is the task I would add. Please check the title.', title: 'Send the new price sheet to the beta teams' });
    vars.placeDm = space;
  });

  await step('place: two file requests to Courier, one sent and one waiting (DM)', async () => {
    await connect('courier');
    const space = await dm('courier');
    const send = (asked, name, body) => tool('courier', 'document_send', { source_message_id: asked, filename: name, mime_type: 'text/markdown',
      content: body, caption: `${name.replace(/\.md$/, '').replace(/-/g, ' ')}, as asked.` });
    // The first: approved and sent, so its receipt sits under Courier's file message.
    const first = await say(space, 'Courier, please send me the QA summary for this week as a file.');
    await noteFor(space);
    await tool('courier', 'fetch_unread', {}).catch(() => {});
    const id = idOf(await send(first, 'QA-summary-week.md', '# QA summary\n\n- 42 checks run\n- 2 flaky, both fixed\n'));
    if (!id) throw new Error('document_send gave no action id');
    await nadia.post(`/api/agent/actions/${id}/approve`, {});
    await eventually(() => Number(sql(`SELECT count(*) FROM messages m WHERE m.space_id = ${lit(space)} AND m.user_id = ${lit(agents.courier.userId)}
      AND EXISTS (SELECT 1 FROM message_attachments a WHERE a.message_id = m.id);`)) > 0, { tries: 20, waitMs: 1000 });
    // The second: waiting. Courier has said nothing after it, so the card stays under the request.
    await new Promise((r) => setTimeout(r, 1500));
    const second = await say(space, 'Courier, and the uptime report for the same week, please.');
    await noteFor(space, null, 2);
    await tool('courier', 'fetch_unread', {}).catch(() => {});
    if (!idOf(await send(second, 'Uptime-week.md', '# Uptime\n\nAll checks above 99.9%.\n'))) throw new Error('the second document_send gave no action id');
    await cardOn(second);
    vars.placeFiles = space;
  });

  await step('place: read marks', async () => {
    for (const space of [vars.placeChannel, vars.placeDm, vars.placeFiles]) if (space) await nadia.post(`/api/spaces/${space}/read`);
  });
  return vars;
}
