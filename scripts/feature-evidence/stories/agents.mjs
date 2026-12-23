// Every member's own Claude in Deft. The member's program is played here: it reads the setup code the page gives,
// connects, takes questions and answers over the same API as the real one. No AI and no outside service is used.
import { sleep } from '../lib.mjs';

export const title = 'Your own Claude in Deft';
export const hosted = false;

const GIFT = 'Buy a farewell gift for Leo';

/** Stands in for the program on the member's computer. */
class Program {
  constructor(setupCode) {
    this.settings = JSON.parse(Buffer.from(setupCode.replace(/^deft_setup_/, ''), 'base64url').toString('utf8'));
    this.worker = 'deft-bridge-story';
  }
  async channel(method, path, body) {
    const about = new URLSearchParams({ protocol_version: 'deft.agent_channel.v2', adapter_version: '@deft/agent-bridge/0.1.0', worker_id: this.worker,
      capabilities: 'renewable_leases,fencing_tokens,terminal_outcomes,runtime_reconciliation_v1,runtime_attestation_v1,personal_program_v1' });
    const response = await fetch(`${this.settings.channel_url}${path}${method === 'GET' ? `?${about}` : ''}`, {
      method, headers: { authorization: `Bearer ${this.settings.channel_token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  /** One tool call, for the question `event` when there is one. */
  async tool(name, args = {}, event) {
    const response = await fetch(this.settings.mcp_url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.settings.mcp_token}`, 'content-type': 'application/json', ...(event ? { 'x-deft-channel-event': event } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const answer = await response.json().catch(() => null);
    return { status: response.status, refused: !answer?.result || answer.result.isError === true, text: answer?.result?.content?.[0]?.text ?? '' };
  }
  /** Runs until `stop`. A refusal does not end it: it asks again, as the real window does. */
  start(answer) {
    this.running = true;
    this.done = (async () => {
      while (this.running) {
        this.last = await this.channel('GET', '/connect').then((asked) => asked.status, () => 0);
        const { body } = this.last === 200 ? await this.channel('GET', '/events').catch(() => ({})) : {};
        for (const event of body?.events ?? []) {
          const claim = { event_id: event.id, claim_token: event.claim_token };
          await this.channel('POST', '/ack', { ...claim, state: 'received' });
          await sleep(1_200);
          await this.channel('POST', '/reply', { ...claim, content: await answer(event), outcome: 'completed', idempotency_key: event.id });
        }
        await sleep(700);
      }
    })();
  }
  async stop() { this.running = false; await this.done; }
}

export async function setup({ api, company }) {
  await api('member', 'POST', '/api/tasks', {
    project_id: company.project, title: GIFT, status: 'todo', priority: 'p2', metadata: { visibility: 'restricted', visible_user_ids: [company.people.member.id] },
  });
}

export async function run({ open, photo, video, step, check, seen, api, company, until }) {
  const connections = '/settings/mcp-access';
  const employees = '/settings/agent-employees';
  const design = `/chat?space=${company.spaces.design}`;
  const refused = (call, ...statuses) => call.then(() => false, (error) => (statuses.length ? statuses : [403]).includes(error.status));
  const say = async (page, text) => {
    await page.locator('.deft-composer-editor').filter({ visible: true }).last().click();
    await page.keyboard.type(text, { delay: 55 });
    await page.keyboard.press('Enter');
  };
  const own = async () => (await api('member', 'GET', '/api/personal-agents')).agents[0];
  const card = (page) => page.locator('[data-personal-agents]');
  const titles = [GIFT, ...Object.keys(company.tasks)];
  let program;
  let readInRoom = '';

  /** What the stand-in says. In a room it looks the open tasks up first and names what it was given. */
  const answer = async (event) => {
    if (event.space_id !== company.spaces.design) return /back/i.test(event.payload.content) ? 'Yes, I am back. Nothing had to be set up again.' : 'Hello Priya. I run on your computer, and only you can ask me.';
    readInRoom = (await program.tool('task_query', {}, event.id)).text;
    const open = titles.filter((name) => readInRoom.includes(name) && !['Book the hall', 'Plan the after-party'].includes(name));
    return `Still open for the fair: ${open.join(', ')}.`;
  };

  await video('Priya connects her own Claude and says hello', ['member'], async (priya) => {
    await priya.goto('/settings/profile');
    await priya.getByRole('link', { name: 'Personal AI connections' }).filter({ visible: true }).first().waitFor();

    await step(priya, 'Priya, a member, opens Personal AI connections in Settings');
    await priya.getByRole('link', { name: 'Personal AI connections' }).filter({ visible: true }).first().click();
    await check('The page offers a Claude and a Codex of her own', async () => { await seen(priya, 'Your own Claude and Codex in Deft'); await card(priya).getByRole('button', { name: 'Connect Codex' }).waitFor(); });

    await step(priya, 'She presses Connect Claude and gets a command and a setup code');
    await card(priya).getByRole('button', { name: 'Connect Claude' }).click();
    await check('The command names her agent', () => card(priya).locator('code').filter({ hasText: '--claude-code --agent claude-priya@' }).waitFor());

    await step(priya, 'She copies the setup code');
    await card(priya).getByRole('button', { name: 'Copy setup code' }).click();
    const code = await priya.evaluate(() => navigator.clipboard.readText());
    await check('A setup code is on the clipboard', () => code.startsWith('deft_setup_'));

    await step(priya, 'She runs the command on her computer and pastes the code. Her Claude connects');
    program = new Program(code);
    program.start(answer);
    await check('The page says that it is connected', () => card(priya).getByRole('button', { name: 'Say hello' }).waitFor({ timeout: 30_000 }));

    await step(priya, 'She presses Say hello. Their direct message opens');
    await card(priya).getByRole('button', { name: 'Say hello' }).click();
    await check('The direct message with Claude (Priya) is open', async () => { await priya.waitForURL('**/chat**'); await priya.locator('.deft-composer-editor').filter({ visible: true }).last().waitFor(); });

    await step(priya, 'She writes to it');
    await say(priya, 'Hello, are you there?');
    await check('Her message is there', () => seen(priya, 'Hello, are you there?'));

    await step(priya, 'It answers from her computer');
    await check('The answer is in the direct message', () => priya.getByText('Hello Priya. I run on your computer').filter({ visible: true }).first().waitFor({ timeout: 30_000 }));
  });

  const agent = await own();

  await video('Asked in a room, it uses only what everyone there can see', ['member', 'member2'], async (priya, tomas) => {
    for (const page of [priya, tomas]) { await page.goto(design); await seen(page, 'Agreed, take the green one.'); }

    await step(priya, 'Priya, on the left, opens the members of the room Design');
    await priya.getByTitle('View members').click();
    const members = priya.getByRole('dialog', { name: 'Members' });
    await check('The list of members is open', () => members.getByRole('button', { name: 'Add members' }).waitFor());

    await step(priya, 'She adds her Claude to the room');
    await members.getByRole('button', { name: 'Add members' }).click();
    await members.getByLabel('Search by name or email').pressSequentially('Claude', { delay: 60 });
    await members.getByText('Claude (Priya)').first().click();
    await priya.getByTestId('confirm-add-agent-to-space').click();
    await check('Claude (Priya) is in the room', () => until(async () => (await api('member', 'GET', `/api/spaces/${company.spaces.design}/members`)).some((one) => one.id === agent.user_id), 'it has a seat'));
    await members.getByRole('button', { name: 'Close' }).click();

    await step(priya, 'She asks @claude what is still open for the fair');
    await say(priya, '@claude what is still open for the fair?');
    await check('The question names her Claude', () => seen(priya, /what is still open for the fair\?/));

    await step(priya, 'Claude (Priya) answers in the thread, with only the tasks both of them can see');
    for (const page of [priya, tomas]) await page.getByText(/^1 thread reply/).filter({ visible: true }).first().click({ timeout: 30_000 });
    await check('Both read the answer', () => Promise.all([priya, tomas].map((page) => seen(page, /Still open for the fair: .*Print the posters/))));
    await check('Priya’s private task is not in it, nor in what the program was given', async () => readInRoom.includes('Print the posters') && !readInRoom.includes(GIFT) && await priya.getByText(GIFT).count() === 0);

    await step(tomas, 'Tomas, on the right, closes the thread and asks @claude too');
    await tomas.getByRole('button', { name: /close.*thread|^close$/i }).filter({ visible: true }).click();
    await say(tomas, '@claude and what is done?');
    await check('His question is in the room for both', () => Promise.all([priya, tomas].map((page) => seen(page, '@claude and what is done?'))));

    await step(tomas, 'It reached nobody. Only Tomas reads that he can connect his own');
    await tomas.getByText(/@claude reached nobody/).hover();
    await check('Only Tomas is told how to connect his own', async () => { await seen(tomas, /@claude reached nobody\. Connect your own Claude/); return await priya.getByText(/reached nobody/).count() === 0; });
  });

  await video('The workspace owner pauses it, and turns personal agents off and on', ['owner', 'member'], async (nadia, priya) => {
    await nadia.goto(employees);
    await seen(nadia, 'Claude (Priya)');
    await priya.goto(connections);
    await card(priya).getByRole('button', { name: 'Say hello' }).waitFor();
    // The page reads the state again when it is loaded again.
    const again = async () => { await priya.reload(); await seen(priya, 'Your own Claude and Codex in Deft'); };

    await step(nadia, 'Nadia, the owner, sees whose agent it is and whether it runs. Not what it does');
    await nadia.getByText('Owner: Priya Anand').hover();
    await check('The list says whose it is and how much it did', async () => { await seen(nadia, 'Owner: Priya Anand'); await seen(nadia, /of 50 actions today/); await seen(nadia, 'Only its owner can use it and see what it does.'); });

    await step(nadia, 'She pauses it. Priya, on the right, reads who can resume it');
    await nadia.getByRole('button', { name: 'Pause Claude (Priya)' }).click();
    await check('It is paused', () => nadia.getByRole('button', { name: 'Resume Claude (Priya)' }).waitFor());
    await again();
    await check('Priya cannot resume it herself', async () => { await seen(priya, 'An owner or admin paused it. Ask them to resume it.'); return refused(api('member', 'POST', `/api/agent-employees/${agent.id}/resume`)); });

    await step(nadia, 'Nadia starts it again');
    await nadia.getByRole('button', { name: 'Resume Claude (Priya)' }).click();
    await check('It runs again', () => until(() => program.last === 200, 'the program is let in'));

    await step(nadia, 'She turns personal agents off for the whole workspace');
    await nadia.getByRole('switch', { name: 'Personal agents' }).click();
    await nadia.getByRole('button', { name: 'Turn off' }).click();
    await check('The switch is off', () => nadia.locator('[role="switch"][aria-checked="false"]').waitFor());

    await step(priya, 'Priya’s Claude is refused from then on');
    await again();
    await check('Her page says so', () => seen(priya, 'Personal agents are off in this workspace. An owner or admin can turn them on.'));
    await check('Her program is refused on both of its ways in', () => until(async () => program.last === 403 && (await program.tool('task_query')).status === 403, 'it is refused'));

    await step(nadia, 'Nadia turns them on again');
    await nadia.getByRole('switch', { name: 'Personal agents' }).click();
    await check('The switch is on', () => nadia.locator('[role="switch"][aria-checked="true"]').waitFor());

    await step(priya, 'It works again, without a new setup');
    await again();
    await card(priya).getByRole('button', { name: 'Say hello' }).click({ timeout: 30_000 });
    await priya.waitForURL('**/chat**');
    await say(priya, 'Are you back?');
    await check('It answers', () => priya.getByText('Yes, I am back.').filter({ visible: true }).first().waitFor({ timeout: 30_000 }));
  });

  // Who may not.
  await check('A guest cannot connect one', async () => (await api('guest', 'GET', '/api/personal-agents')).can_connect === false && refused(api('guest', 'POST', '/api/personal-agents', { program: 'claude' })));
  const guest = await open('guest');
  await guest.goto(connections);
  await check('A guest sees no card for one', async () => { await seen(guest, /connection/i); return await card(guest).count() === 0; });
  for (const person of ['owner', 'admin', 'member2']) {
    const name = company.people[person].name;
    await check(`${name} (${company.people[person].role}) cannot open its activity`, () => refused(api(person, 'GET', `/api/agent-employees/${agent.id}/activity`)));
    await check(`${name} gets no answer from it`, async () => {
      const sent = await api(person, 'POST', `/api/messages/${company.spaces.general}`, { content: `<@${agent.user_id}|Claude> hello` });
      return sent.agent_access_notice === 'Claude (Priya) answers only Priya Anand.';
    });
  }
  await check('Someone in another workspace does not find it', async () => await refused(api('outsider', 'GET', `/api/agent-employees/${agent.id}`), 403, 404) && (await api('outsider', 'GET', '/api/personal-agents')).agents.length === 0);

  await check('It cannot write to a room it was not asked in, nor to that room’s knowledge', async () => {
    const calls = [
      await program.tool('send_message', { target: { space_id: company.spaces.general }, content: 'Hi' }),
      await program.tool('send_message', { target: { space_id: company.spaces.design }, content: 'Hi' }),
      await program.tool('wiki_create', { title: 'Notes', content: 'Hi', scope: 'space', space_id: company.spaces.general }),
    ];
    return calls.every((call) => call.status === 200 && call.refused);
  });
  await check('What it proposes waits for Priya, and nobody else sees it', async () => {
    const proposed = await program.tool('task_create', { project_id: company.project, title: 'Order more lamps' });
    const sees = async (person) => JSON.stringify(await api(person, 'GET', '/api/agent/actions/pending')).includes('Order more lamps');
    return !proposed.refused && await sees('member') && !(await sees('owner')) && !(await sees('admin')) && !(await sees('member2'));
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await page.goto(connections);
    await card(page).getByRole('button', { name: 'Say hello' }).waitFor({ timeout: 30_000 });
    await seen(page, 'Connect your first AI app');
    await photo(page, 'Her own Claude, connected', { whole: Boolean(screen.phone) });
    const list = await open('owner', screen);
    await list.goto(employees);
    await seen(list, 'Claude (Priya)');
    await photo(list, 'Whose agents there are, for the owner', { whole: Boolean(screen.phone) });
  }
  const other = await open('member2');
  await other.goto(employees);
  await seen(other, 'Claude (Priya)');
  await check('Another member sees whose it is, and no numbers', async () => { await seen(other, 'Owner: Priya Anand'); return await other.getByText(/actions today/).count() === 0; });
  await photo(other, 'The same list for another member');
  const asked = await open('member2', { phone: true });
  await asked.goto(design);
  await say(asked, '@claude hello?');
  await seen(asked, /@claude reached nobody/);
  await photo(asked, 'The private hint on a phone');
  await program.stop();
}
