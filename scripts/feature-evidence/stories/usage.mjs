export const title = 'Settings, Usage: what agents did and what Defty used';
export const hosted = false;
// Leo's page asks once more after Leo is no longer an admin, and is refused.
export const expected = [/^403 GET \/api\/usage$/, /^console: Failed to load resource.* 403 .*\/api\/usage$/];

const agents = {};

export async function setup({ api, db, company }) {
  const { owner, member2 } = company.people;
  const make = async (name, job, limit) => (await api('owner', 'POST', '/api/agent-employees', {
    name, role: 'custom', job_title: job, runtime_kind: 'custom', system_prompt: `You are ${name}. Help the team.`, max_daily_actions: limit,
  })).employee.id;
  agents.atlas = await make('Atlas', 'Keeps the board tidy', 40);
  agents.scout = await make('Scout', 'Looks for open questions', 60);
  agents.claude = (await api('member', 'POST', '/api/personal-agents', { program: 'claude' })).agent.id;
  // Tomas set Scout up while an admin, and is a member now.
  await db('UPDATE agent_employees SET created_by = $2 WHERE id = $1', [agents.scout, member2.id]);

  const today = `daily_action_reset_at = now() at time zone 'utc'`;
  await db(`UPDATE agent_employees SET certification_status = 'verified', daily_action_count = 38, ${today}, last_mcp_call_at = now() - interval '4 minutes' WHERE id = $1`, [agents.atlas]);
  await db(`UPDATE agent_employees SET certification_status = 'verified', daily_action_count = 11, ${today}, last_mcp_call_at = now() - interval '2 hours' WHERE id = $1`, [agents.scout]);
  await db(`UPDATE agent_employees SET daily_action_count = 6, ${today} WHERE id = $1`, [agents.claude]);
  await db(`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, status, last_seen_at)
    SELECT gen_random_uuid()::text, org_id, id, 'connected', now() - interval '25 minutes' FROM agent_employees WHERE id = $1
    ON CONFLICT DO NOTHING`, [agents.claude]);

  // Thirty days of actions. Of Scout's, some waited for approval, some of those were refused, and some failed.
  await db(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, source, params, approval_tier, approval_status, approved_by_user_id, error, created_at)
    SELECT gen_random_uuid()::text, a.org_id, a.user_id, a.id, 'task_update', 'mcp', '{}', 'quick',
      CASE WHEN a.id = $2 AND n % 12 = 3 THEN 'rejected' ELSE 'approved' END::approval_status,
      CASE WHEN a.id = $2 AND n % 4 = 3 THEN $3 END,
      CASE WHEN a.id = $2 AND n % 20 = 5 THEN 'The task was not found' END,
      now() - interval '5 minutes' - n * (CASE WHEN a.id = $1 THEN interval '1 hour' ELSE interval '4 hours' END)
    FROM agent_employees a CROSS JOIN generate_series(0, 700) n
    WHERE a.id IN ($1, $2) AND n < CASE WHEN a.id = $1 THEN 640 ELSE 168 END`, [agents.atlas, agents.scout, owner.id]);

  // Thirty days of Defty's answers, fewer at the weekend, by two models.
  await db(`INSERT INTO messages (id, org_id, space_id, user_id, content, metadata, created_at)
    SELECT gen_random_uuid()::text, s.org_id, s.id, (SELECT id FROM users WHERE email = 'deft-agent@system.local'), '<p>Here is the summary of today.</p>',
      jsonb_build_object('is_agent_reply', true, 'model', CASE WHEN n % 4 = 0 THEN 'example-small' ELSE 'example-large' END, 'tokens_in', 5200 + (d * 7 + n * 13) % 9 * 640, 'tokens_out', 240 + (d * 5 + n * 11) % 7 * 85),
      day + make_interval(mins => 5 + n)
    FROM spaces s CROSS JOIN generate_series(0, 29) d
      CROSS JOIN LATERAL (SELECT date_trunc('day', now() at time zone 'utc') - make_interval(days => d) AS day) at
      CROSS JOIN LATERAL generate_series(1, CASE WHEN extract(isodow FROM day) > 5 THEN 2 + d % 2 ELSE 7 + (d * 5) % 8 END) n
    WHERE s.id = $1`, [company.spaces.design]);

  // Ruben owns the other workspace, which has no agent and no answer yet.
  await db(`UPDATE org_members SET role = 'owner' WHERE user_id = $1`, [company.people.outsider.id]);
}

export async function run({ open, photo, video, step, check, seen, api, company, until }) {
  const row = (page, name) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name }) });
  const has = async (place, ...parts) => {
    await place.waitFor();
    await until(async () => { const text = (await place.innerText()).replace(/\s+/g, ' '); return parts.every((part) => text.includes(part)); }, `the page says: ${parts.join('; ')}`, 8_000);
  };
  const noMoney = async (page) => !/\$|cost|budget/i.test(await page.locator('main').last().innerText());
  const refused = (who, address, ...statuses) => () => api(who, 'GET', address).then(() => false, (error) => statuses.includes(error.status));
  const usageOf = (id) => `/settings/agent-employees/${id}/heartbeats`;
  const defty = (page) => page.getByRole('region', { name: 'Defty' });
  const plan = 'Runs on its owner’s plan.';

  // Before the videos, as one of them resets a count.
  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('owner', screen);
    await page.goto('/settings/usage');
    await row(page, 'Atlas').waitFor();
    if (screen.phone) {
      await check('Nothing is wider than the phone', () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await photo(page, 'Usage');
      await defty(page).getByText('Each day as a table').click();
    }
    await photo(page, screen.phone ? 'Usage, the whole page with the table of days' : 'Usage, the whole page', { whole: true });
    await page.goto(usageOf(agents.scout));
    await page.locator('[data-agent-usage]').waitFor();
    await check('Scout’s own page has the same numbers', () => has(page.locator('[data-agent-usage]'), '168 actions', '42 waited for approval, 14 refused, 9 failed'));
    await photo(page, 'One agent’s own page');
  }
  // The whole workspace has members' own agents switched off for a while.
  await api('owner', 'PUT', '/api/personal-agents/setting', { enabled: false });
  for (const screen of [{}, { theme: 'dark' }, { phone: true }, { phone: true, theme: 'dark' }]) {
    const page = await open('owner', screen);
    await page.goto('/settings/usage');
    await check('Priya’s own Claude is shown as paused, Atlas and Scout are not', async () => { await has(row(page, /Claude/), 'Paused'); return !/Paused/.test(await row(page, 'Atlas').innerText() + await row(page, 'Scout').innerText()); });
    await row(page, /Claude/).scrollIntoViewIfNeeded();
    await photo(page, 'Usage while members’ own agents are off');
  }
  await check('It is also paused in the numbers Priya herself gets', async () => (await api('member', 'GET', `/api/agent-employees/${agents.claude}/usage`)).agent.state === 'paused');
  await api('owner', 'PUT', '/api/personal-agents/setting', { enabled: true });
  await check('On again, it is no longer paused', async () => (await api('owner', 'GET', '/api/usage')).agents.find((each) => each.id === agents.claude).state === null);
  await check('The API gives the same numbers for the list and for the agent’s page', async () => {
    const { agents: listed } = await api('owner', 'GET', '/api/usage');
    const { agent } = await api('owner', 'GET', `/api/agent-employees/${agents.scout}/usage`);
    return JSON.stringify(listed.find((each) => each.id === agents.scout)) === JSON.stringify(agent);
  });

  await video('The owner reads what agents did and what Defty used', ['owner'], async (nadia) => {
    await nadia.goto('/settings');
    await seen(nadia, 'Agent employees');

    await step(nadia, 'Nadia owns the workspace and opens Usage in the settings');
    await nadia.getByRole('link', { name: /^Usage/ }).filter({ visible: true }).first().click();
    await check('The page lists the agents', () => row(nadia, 'Atlas').waitFor());

    await step(nadia, 'Atlas is close to its daily limit: 38 of 40 actions today');
    await row(nadia, 'Atlas').getByText('38 of 40 actions').hover();
    await check('Atlas has 38 of 40 actions today and 640 in 30 days', () => has(row(nadia, 'Atlas'), '38 of 40 actions', '640 actions'));

    await step(nadia, 'Scout did less. Some of it waited for approval, was refused or failed');
    await row(nadia, 'Scout').getByText(/failed/).last().hover();
    await check('Scout has 42 that waited, 14 refused and 9 failed in 30 days', () => has(row(nadia, 'Scout'), '168 actions', '42 waited for approval, 14 refused, 9 failed'));

    await step(nadia, 'Priya’s own Claude shows only today’s count, because it is private');
    await row(nadia, /Claude/).getByText('6 of 50 actions').hover();
    await check('It has no 7 or 30 days', async () => { await has(row(nadia, /Claude/), 'A member’s own agent.', '6 of 50 actions'); return !/7 days|30 days/.test(await row(nadia, /Claude/).innerText()); });

    await step(nadia, 'Every agent runs on its owner’s plan, and the page says when the day starts again');
    await nadia.getByText(/The daily count starts again at/).hover();
    await check('Both sentences are there', async () => { await seen(nadia, /The daily count starts again at \d/); return await nadia.getByText(plan).count() === 3; });

    await step(nadia, 'Below are Defty’s answers of the last 30 days');
    await defty(nadia).getByText('By model').scrollIntoViewIfNeeded();
    await check('The three totals and both models show', () => has(defty(nadia), 'Answers', 'Tokens in', 'Tokens out', 'example-large', 'example-small'));

    await step(nadia, 'Nadia points at one day, and all three charts show that day');
    await defty(nadia).locator('[data-usage-chart="answers"] .items-stretch > div').nth(20).hover();
    await check('The charts name the day', async () => await defty(nadia).getByText(/^(Answers|Tokens in|Tokens out) on /).count() === 3);

    await step(nadia, 'Nadia opens the same numbers as a table, the newest day first');
    await defty(nadia).getByText('Each day as a table').click();
    await check('The table has thirty days', async () => await defty(nadia).getByRole('table', { name: /each day/ }).getByRole('row').count() === 31);
    await check('Nothing on the page is an amount of money', () => noMoney(nadia));
  });

  await video('One agent’s page, and a new count for today', ['owner'], async (nadia) => {
    await nadia.goto('/settings/agent-employees');
    await nadia.getByRole('link', { name: 'Usage for Atlas' }).waitFor();

    await step(nadia, 'Nadia opens the usage of Atlas from the list of agents');
    await nadia.getByRole('link', { name: 'Usage for Atlas' }).click();
    await check('The page of Atlas opens', () => nadia.getByRole('heading', { level: 1, name: 'Usage for Atlas' }).waitFor());

    await step(nadia, 'It has the same numbers: 38 of 40 today, 640 actions in 30 days');
    await nadia.getByText('640 actions').hover();
    await check('The numbers are those of the Usage page', async () => { await seen(nadia, '38 / 40'); await has(nadia.locator('[data-agent-usage]'), '640 actions'); });

    await step(nadia, 'It runs on its owner’s plan, so there is no cost and no cost budget');
    await nadia.getByText(plan).hover();
    await check('The page says whose plan it is', () => has(nadia.locator('[data-agent-usage]'), plan));
    await check('There is no cost budget', () => noMoney(nadia));

    await step(nadia, 'Atlas needs more room today, so Nadia resets its count');
    await nadia.getByRole('button', { name: 'Reset action count' }).click();
    await check('Deft asks first', () => seen(nadia, /Reset today’s count for Atlas\?/));

    await step(nadia, 'Nadia confirms');
    await nadia.getByRole('dialog').getByRole('button', { name: 'Reset count' }).click();
    await check('Today is 0 of 40, and the 30 days are as before', async () => { await seen(nadia, '0 / 40'); await has(nadia.locator('[data-agent-usage]'), '640 actions'); });

    await step(nadia, 'Nadia goes back to the list, and it says the same');
    await nadia.getByRole('link', { name: 'All agent employees' }).click();
    await check('The list says 0 of 40 actions today', () => seen(nadia, '0 of 40 actions today'));

    await step(nadia, 'In Settings, Usage, Atlas can work again too');
    await nadia.getByRole('link', { name: /^Usage$/ }).filter({ visible: true }).first().click();
    await check('The page says 0 of 40 actions today', () => has(row(nadia, 'Atlas'), '0 of 40 actions', '640 actions'));

    await step(nadia, 'The other agents are as they were');
    await row(nadia, 'Scout').getByText(/11 of 60/).hover();
    await check('Scout still has 11 of 60', () => has(row(nadia, 'Scout'), '11 of 60 actions'));
  });

  // Tomas made Scout and is a member: its numbers, and nothing of how it is managed.
  for (const screen of [{}, { phone: true }]) {
    const tomas = await open('member2', screen);
    await tomas.goto('/settings/agent-employees');
    await tomas.getByRole('link', { name: 'Usage for Scout' }).waitFor();
    await check('Tomas has a link to Scout only', async () => await tomas.locator('a[href$="/heartbeats"]').count() === 1);
    if (!screen.phone) await photo(tomas, 'The list of agents for a member who owns one');
    await tomas.getByRole('link', { name: 'Usage for Scout' }).click();
    await check('Tomas sees Scout’s numbers', () => has(tomas.locator('[data-agent-usage]'), '168 actions'));
    await photo(tomas, 'The page of an agent for a member who owns it');
  }

  const member = await open('member');
  await member.goto('/settings/usage');
  await check('A member is told who can see the page', () => seen(member, 'Only workspace owners and admins can see this page.'));
  await photo(member, 'Usage for a member');
  await check('The API refuses a member', refused('member', '/api/usage', 403));
  await check('The API refuses a guest', refused('guest', '/api/usage', 403));
  await check('The API refuses a member the numbers of somebody else’s agent', refused('member', `/api/agent-employees/${agents.scout}/usage`, 403));
  await check('The API refuses the owner the page of Priya’s own Claude', refused('owner', `/api/agent-employees/${agents.claude}/usage`, 403));
  await check('For another workspace there is no such agent', refused('outsider', `/api/agent-employees/${agents.scout}/usage`, 404));

  for (const screen of [{}, { phone: true, theme: 'dark' }]) {
    const other = await open('outsider', screen);
    await other.goto('/settings/usage');
    await check('The owner of another workspace sees an empty page', async () => { await seen(other, 'No connected agents yet.'); await seen(other, 'No answers yet.'); return await other.getByText('Atlas').count() === 0; });
    await photo(other, 'Usage in a workspace without agents and answers');
  }

  // Leo is an admin with the page open when Nadia makes Leo a member.
  const leo = await open('admin');
  await leo.goto('/settings/usage');
  await row(leo, 'Atlas').waitFor();
  await api('owner', 'PATCH', `/api/members/${company.people.admin.id}`, { role: 'member' });
  await leo.waitForTimeout(5_500); // The page asks again at most every five seconds.
  await leo.evaluate(() => window.dispatchEvent(new Event('focus')));
  await check('Somebody who is no longer an admin is told so, and the numbers are gone', async () => { await seen(leo, /You can no longer see this\.|Only workspace owners and admins can see this page\./); return await leo.getByText('Atlas').count() === 0; });
  await photo(leo, 'Usage after the role was changed');
}
