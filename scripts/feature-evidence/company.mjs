// The made-up company every story starts with: five people, three rooms and one project. A sixth person belongs to
// another workspace of the same install. Every name, address and text is invented.
import { Session } from './lib.mjs';

const PASSWORD = 'made-up-people-only-1';
const person = (name, role, title, at = 'fernhill.example') => ({ name, role, title, email: `${name.split(' ')[0].toLowerCase()}@${at}`, password: PASSWORD });

export async function makeCompany(install) {
  const people = {
    owner: person('Nadia Okafor', 'owner', 'Studio lead'),
    admin: person('Leo Marchetti', 'admin', 'Producer'),
    member: person('Priya Anand', 'member', 'Designer'),
    member2: person('Tomas Lindqvist', 'member', 'Engineer'),
    guest: person('Hana Mori', 'guest', 'Photographer'),
    outsider: person('Ruben Alvarez', 'member', 'Editor', 'northgate.example'),
  };
  const as = Object.fromEntries(Object.entries(people).map(([key, value]) => [key, new Session(value)]));
  await as.owner.take(await as.owner.call('POST', '/api/auth/signup', {
    name: people.owner.name, email: people.owner.email, password: PASSWORD, org_name: 'Fernhill Studio', ...(install.setupToken ? { setup_token: install.setupToken } : {}),
  }));
  for (const key of ['admin', 'member', 'member2', 'guest']) {
    const { name, email, role } = people[key];
    const invite = await as.owner.call('POST', '/api/members/invite', { email, role });
    const token = new URLSearchParams(new URL(invite.invite_url).hash.slice(1)).get('token');
    await as[key].take(await as[key].call('POST', '/api/invites/accept', { token, name, password: PASSWORD }));
  }

  // Another workspace cannot be made through the app, so it is written to the database.
  const [org] = await install.query(`INSERT INTO orgs (id, name, slug) VALUES (gen_random_uuid()::text, 'Northgate Press', 'northgate-press') RETURNING id`);
  const [outsider] = await install.query(`INSERT INTO users (id, name, email, password_hash, email_verified) SELECT gen_random_uuid()::text, $1, $2, password_hash, true FROM users WHERE id = $3 RETURNING id`, [people.outsider.name, people.outsider.email, people.owner.id]);
  await install.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'member')`, [org.id, outsider.id]);
  await install.query(`INSERT INTO onboarding_state (id, user_id, org_created) VALUES (gen_random_uuid()::text, $1, true)`, [outsider.id]);
  await as.outsider.login();

  for (const [key, session] of Object.entries(as)) {
    await session.call('PATCH', '/api/auth/onboarding', { completed: true });
    await session.call('PATCH', '/api/auth/me', { title: people[key].title });
  }
  const members = await as.owner.call('GET', '/api/members');
  const list = Array.isArray(members) ? members : members.members;
  for (const value of Object.values(people)) value.id = list.find((row) => row.email === value.email)?.id ?? outsider.id;

  const listed = await as.owner.call('GET', '/api/spaces');
  const spaces = { general: (Array.isArray(listed) ? listed : listed.spaces).find((space) => space.name === 'general').id };
  for (const [name, description] of [['launch', 'Everything for the autumn fair'], ['design', 'Drafts and reviews']]) {
    spaces[name] = (await as.owner.call('POST', '/api/spaces', { name, type: 'public', description })).id;
  }
  for (const [space, keys] of [['general', ['admin', 'member', 'member2']], ['launch', ['admin', 'member', 'member2', 'guest']], ['design', ['admin', 'member', 'member2']]]) {
    for (const key of keys) {
      await as.owner.call('POST', `/api/spaces/${spaces[space]}/members`, { user_id: people[key].id }).catch((error) => { if (![400, 409].includes(error.status)) throw error; });
    }
  }
  for (const [key, space, text] of [
    ['owner', 'general', 'Good morning. The fair opens in two weeks.'], ['admin', 'general', 'The hall is booked and the caterer said yes.'],
    ['member2', 'general', 'I will bring the big screen.'], ['member', 'launch', 'The poster draft is ready for a first look.'],
    ['admin', 'launch', 'Thanks, reading it now.'], ['guest', 'launch', 'I can take photos from ten.'],
    ['member', 'design', 'Two colours for the banner. The green one reads better.'], ['owner', 'design', 'Agreed, take the green one.'],
  ]) await as[key].call('POST', `/api/messages/${spaces[space]}`, { content: `<p>${text}</p>` });

  const project = await as.owner.call('POST', '/api/projects', { name: 'Autumn fair', prefix: 'FAIR', description: 'Doors open on Saturday', color: '#0f766e' });
  const tasks = {};
  for (const [title, status, priority, key] of [
    ['Print the posters', 'todo', 'p2', 'admin'], ['Order the name badges', 'todo', 'p2', 'member'], ['Draw the floor plan', 'in_progress', 'p1', 'member'],
    ['Test the ticket page', 'in_review', 'p1', 'member2'], ['Book the hall', 'done', 'p0', 'admin'], ['Plan the after-party', 'backlog', 'p3', 'owner'],
  ]) tasks[title] = (await as.owner.call('POST', '/api/tasks', { project_id: project.id, title, status, priority, assignee_id: people[key].id })).id;

  // The app's own work on all this is done before the story starts.
  for (let n = 0; n < 60; n += 1) {
    const [{ count }] = await install.query(`SELECT count(*)::int AS count FROM job_queue WHERE status NOT IN ('completed', 'failed') AND run_at <= now() at time zone 'utc'`);
    if (!count) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return { sessions: as, company: { name: 'Fernhill Studio', otherName: 'Northgate Press', people, spaces, project: project.id, tasks } };
}
