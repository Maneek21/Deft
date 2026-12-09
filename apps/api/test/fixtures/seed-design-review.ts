// Seed for the design review screenshots (.github/workflows/design-review-shots.yml). Runs on CI only, against a
// disposable database. Every person and company here is made up.
//
// One workspace, Quillwork Press (a small print and binding studio):
//   Ines Okafor     owner, studio lead
//   Ravi Lund       admin, production manager
//   Mara Ellison    member, designer
//   Tobi Achterberg member, binder
//   Junie Park      member, orders and customers
//   Sol Brennan     guest, freelance illustrator
// Spaces: #general, #print-floor, #orders, #studio, #random, a DM, and #paper-samples (public, Ines is not a member,
// so the public space preview has something to show). Three projects with tasks, one empty project, notes, wiki
// pages, calendar events, reminders, notifications, and one pending invite link.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { inArray } from 'drizzle-orm';
import {
  users, orgs, orgMembers, onboardingState, spaces, spaceMembers, messages, reactions, pinnedMessages,
  projects, projectSpaces, tasks, labels, taskLabels, taskComments, taskActivity, wikiPages, wikiLinks,
  notes, notifications, events, reminders, invites,
} from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Design review fixtures require an explicitly disposable test database');
const output = process.env.DEFT_SHOTS_FIXTURE_PATH;
if (!output) throw new Error('DEFT_SHOTS_FIXTURE_PATH is required');
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) throw new Error('JWT_SECRET is required');

const now = Date.now();
const minutes = (n: number) => new Date(now + n * 60_000);
const days = (n: number, hour = 10, minute = 0) => {
  const d = new Date(now + n * 86_400_000);
  d.setUTCHours(hour, minute, 0, 0);
  return d;
};

try {
  const orgId = randomUUID();
  const password = 'design-review-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const suffix = randomUUID().slice(0, 6);
  const person = (name: string, slug: string, title: string) => ({
    id: randomUUID(), name, title, email: `${slug}-${suffix}@example.test`,
  });
  const ines = person('Ines Okafor', 'ines', 'Studio lead');
  const ravi = person('Ravi Lund', 'ravi', 'Production manager');
  const mara = person('Mara Ellison', 'mara', 'Designer');
  const tobi = person('Tobi Achterberg', 'tobi', 'Binder');
  const junie = person('Junie Park', 'junie', 'Orders and customers');
  const sol = person('Sol Brennan', 'sol', 'Freelance illustrator');
  const people = [ines, ravi, mara, tobi, junie, sol];
  const team = [ines, ravi, mara, tobi, junie];

  await db.insert(orgs).values({
    id: orgId, name: 'Quillwork Press', slug: `quillwork-${orgId.slice(0, 8)}`, timezone: 'UTC', trust_level: 'standard',
  });
  await db.insert(users).values(people.map((p) => ({
    id: p.id, name: p.name, email: p.email, title: p.title, kind: 'human' as const, password_hash: passwordHash,
    email_verified: true, timezone: 'UTC',
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: ines.id, role: 'owner' as const },
    { org_id: orgId, user_id: ravi.id, role: 'admin' as const },
    { org_id: orgId, user_id: mara.id, role: 'member' as const },
    { org_id: orgId, user_id: tobi.id, role: 'member' as const },
    { org_id: orgId, user_id: junie.id, role: 'member' as const },
    { org_id: orgId, user_id: sol.id, role: 'guest' as const },
  ]);
  await db.insert(onboardingState).values(people.map((p) => ({
    user_id: p.id, org_created: p.id === ines.id, profile_set: true, first_space_created: true,
    first_message_sent: true, first_task_created: true, completed: true,
  })));

  // ── Spaces ──
  const space = async (name: string, description: string, createdBy: string, members: typeof people, extra: Partial<typeof spaces.$inferInsert> = {}) => {
    const id = randomUUID();
    await db.insert(spaces).values({ id, org_id: orgId, name, description, type: 'public', created_by: createdBy, ...extra });
    await db.insert(spaceMembers).values(members.map((m) => ({ space_id: id, user_id: m.id })));
    return id;
  };
  const general = await space('general', 'Studio-wide notes and the weekly plan', ines.id, people, { is_default: true });
  const printFloor = await space('print-floor', 'Press schedule, paper stock and machine upkeep', ravi.id, team);
  const ordersSpace = await space('orders', 'Customer orders, quotes and delivery dates', junie.id, team);
  const studio = await space('studio', 'Covers, layouts and proofs', mara.id, [ines, mara, ravi, sol]);
  const random = await space('random', 'Lunch, playlists and anything else', tobi.id, team);
  const paperSamples = await space('paper-samples', 'Swatches and test prints from paper mills', ravi.id, [ravi, mara, tobi]);
  const dm = randomUUID();
  await db.insert(spaces).values({ id: dm, org_id: orgId, name: 'Ines Okafor, Ravi Lund', type: 'dm', created_by: ines.id });
  await db.insert(spaceMembers).values([{ space_id: dm, user_id: ines.id }, { space_id: dm, user_id: ravi.id }]);

  // ── Messages ──
  let offset = -3 * 24 * 60;
  const msg = async (spaceId: string, userId: string, content: string, opts: { parent?: string; step?: number } = {}) => {
    offset += opts.step ?? 7;
    const id = randomUUID();
    await db.insert(messages).values({ id, org_id: orgId, space_id: spaceId, user_id: userId, content, parent_id: opts.parent, created_at: minutes(offset) });
    return id;
  };
  const g1 = await msg(general, ines.id, 'Morning all. This week: the Harbor Lit Fest programmes go to press Wednesday, the Okafor-Lund wedding stationery proofs are due Thursday, and the new guillotine blade arrives Friday.');
  await msg(general, ravi.id, 'Press 2 is booked solid Tuesday and Wednesday for the programmes. If anything else needs the big press, tell me by Monday noon.');
  await msg(general, junie.id, 'Two new quotes came in over the weekend: 300 letterpress business cards for a bakery, and 40 hand-bound guest books for a hotel. Both want answers by Friday.');
  await msg(general, mara.id, 'I can turn the business card proof around by Tuesday if the bakery sends their logo as vector.');
  await msg(general, tobi.id, 'Guest books are doable. 40 is about four days of binding with the current thread stock. I would need to order more waxed linen.');
  await msg(general, ines.id, 'Good. Junie, send both quotes today. Tobi, order the linen now so we are not waiting on it.');
  const pf1 = await msg(printFloor, ravi.id, 'Press 2 roller is leaving a faint streak on solids again. I cleaned it twice. I think the rubber is glazed and needs replacing before the programme run.', { step: 40 });
  await msg(printFloor, tobi.id, 'We have one spare roller in the back cabinet, second shelf. It is the right size.');
  await msg(printFloor, ravi.id, 'Found it. Swapping it this afternoon and running a test sheet on the 120gsm cream.');
  await msg(printFloor, mara.id, 'Can you keep the test sheet? I want to check the blue on the cover against the proof.');
  await msg(printFloor, ravi.id, 'Test sheet is clean. Streak gone. Leaving it on the light table for Mara.', { step: 90 });
  const o1 = await msg(ordersSpace, junie.id, 'Harbor Lit Fest order: 1,200 programmes, 24 pages, saddle stitched, 120gsm cream inside, 250gsm cover. Delivery by Saturday 9am at the festival office.', { step: 60 });
  await msg(ordersSpace, ines.id, 'Confirmed. Ravi, that is the Wednesday press slot. Tobi, stitching Thursday.');
  await msg(ordersSpace, junie.id, 'The hotel replied. They want linen covers in sage, not grey. Price stays the same.');
  await msg(ordersSpace, tobi.id, 'Sage linen is in stock. Enough for about 50 covers.');
  const s1 = await msg(studio, mara.id, 'First pass of the wedding invitation is up in the proofs folder. Two options for the monogram, one serif and one hand-drawn.', { step: 45 });
  await msg(studio, sol.id, 'I can redraw the hand-drawn monogram with a finer line if they pick that one. Needs about a day.');
  await msg(studio, ines.id, 'Send both to the couple. The serif one will print more cleanly on the cotton stock, so say that in the note.');
  await msg(random, tobi.id, 'Lunch from the noodle place on Friday? I will collect orders Thursday afternoon.', { step: 30 });
  await msg(random, junie.id, 'Yes please. Vegetable udon for me.');
  await msg(random, ravi.id, 'Same as last time. You know the one.');
  await msg(dm, ines.id, 'Can we talk about the second press on Thursday? The quote from the dealer is in my notes.', { step: 20 });
  await msg(dm, ravi.id, 'Sure. 3pm works. I will bring the service history for Press 1 so we can compare.');
  await msg(paperSamples, ravi.id, 'New swatch book from the mill arrived. The 300gsm cotton is lovely but marks easily.', { step: 15 });
  await msg(paperSamples, mara.id, 'Pinning the cotton for wedding work. Not for anything that gets handled a lot.');
  await msg(printFloor, tobi.id, 'Do we keep the old roller or recycle it?', { parent: pf1, step: 3 });
  await msg(printFloor, ravi.id, 'Keep it for proofing on the small press. It is fine for short runs.', { parent: pf1, step: 3 });
  await msg(printFloor, ines.id, 'Agreed. Label it so nobody puts it back in Press 2.', { parent: pf1, step: 3 });

  await db.insert(reactions).values([
    { message_id: g1, user_id: ravi.id, emoji: '👍' }, { message_id: g1, user_id: junie.id, emoji: '👍' },
    { message_id: pf1, user_id: ines.id, emoji: '👀' }, { message_id: o1, user_id: ines.id, emoji: '✅' },
    { message_id: s1, user_id: sol.id, emoji: '🙌' },
  ]);
  await db.insert(pinnedMessages).values([
    { message_id: o1, space_id: ordersSpace, pinned_by: junie.id },
    { message_id: g1, space_id: general, pinned_by: ines.id },
  ]);

  // ── Projects and tasks ──
  const project = async (name: string, description: string, prefix: string, color: string, lead: string, count: number) => {
    const id = randomUUID();
    await db.insert(projects).values({ id, org_id: orgId, name, description, prefix, color, lead_id: lead, task_counter: count });
    return id;
  };
  type Status = 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled';
  type Priority = 'p0' | 'p1' | 'p2' | 'p3';
  type Def = [number, string, string, Status, Priority, string | null, number | null];
  const taskIds: Record<string, string> = {};
  const addTasks = async (projectId: string, prefix: string, creator: string, defs: Def[]) => {
    for (const [num, title, description, status, priority, assignee, due] of defs) {
      const id = randomUUID();
      await db.insert(tasks).values({
        id, org_id: orgId, project_id: projectId, number: num, title, description, status, priority,
        assignee_id: assignee, created_by: creator, sort_order: num, due_date: due === null ? undefined : days(due, 17),
      });
      taskIds[`${prefix}-${num}`] = id;
    }
  };
  const fest = await project('Harbor Lit Fest programmes', '1,200 saddle-stitched programmes for the festival, delivered Saturday', 'FEST', '#2f6f73', ravi.id, 8);
  await addTasks(fest, 'FEST', ines.id, [
    [1, 'Final page proofs signed off by the festival', 'All 24 pages, including the sponsor page and the map. Signed PDF goes in the job folder.', 'done', 'p1', mara.id, -3],
    [2, 'Replace Press 2 roller before the run', 'Glazed roller was streaking solids. Spare is in the back cabinet.', 'done', 'p0', ravi.id, -1],
    [3, 'Print run on Press 2', '1,200 copies plus 60 overs. 120gsm cream inside, 250gsm cover. Check the blue against the proof every 200 sheets.', 'in_progress', 'p0', ravi.id, 1],
    [4, 'Saddle stitch and trim', 'Two staples, trim to A5. Pack in boxes of 100.', 'todo', 'p1', tobi.id, 2],
    [5, 'Book the van for Saturday 7am', 'Festival office opens at 8. Loading bay is round the back.', 'todo', 'p2', junie.id, 3],
    [6, 'Send the invoice after delivery', 'Net 14. Include the 60 overs as a courtesy line at no charge.', 'backlog', 'p2', junie.id, 5],
    [7, 'Spot-check colour on the cover run', 'Pull one cover every 200 and compare with the signed proof under the daylight lamp.', 'in_review', 'p1', mara.id, 1],
    [8, 'Order 250gsm cover stock top-up', 'We will be about 40 sheets short with overs.', 'done', 'p2', ravi.id, -2],
  ]);
  const wedding = await project('Wedding stationery', 'Invitations, place cards and menus for an autumn wedding, letterpress on cotton', 'WED', '#8a5a44', mara.id, 6);
  await addTasks(wedding, 'WED', ines.id, [
    [1, 'Send two monogram options to the couple', 'Serif and hand-drawn. Note that the serif prints more cleanly on cotton.', 'in_review', 'p1', mara.id, 0],
    [2, 'Redraw the hand-drawn monogram with a finer line', 'Only if they choose the hand-drawn option.', 'backlog', 'p2', sol.id, 4],
    [3, 'Make the photopolymer plates', 'One plate for the invitation, one for place cards and menus.', 'todo', 'p1', ravi.id, 6],
    [4, 'Order 300gsm cotton, 200 sheets', 'Check the mill lead time first. Last order took nine days.', 'in_progress', 'p1', ravi.id, 2],
    [5, 'Envelope liners in sage', 'Cut from the leftover sage text weight.', 'todo', 'p3', tobi.id, 8],
    [6, 'Agree the final guest count', 'Couple said between 110 and 120.', 'todo', 'p2', junie.id, -1],
  ]);
  const books = await project('Guest books for the hotel', '40 hand-bound guest books with sage linen covers', 'BOOK', '#5b6b3a', tobi.id, 5);
  await addTasks(books, 'BOOK', junie.id, [
    [1, 'Send the quote', '40 books, sage linen, 120 pages each, blind-debossed logo on the cover.', 'done', 'p1', junie.id, -2],
    [2, 'Order waxed linen thread', 'Natural colour. Two spools.', 'in_progress', 'p2', tobi.id, 1],
    [3, 'Make the deboss die from their logo', 'Need the logo as vector.', 'todo', 'p2', mara.id, 5],
    [4, 'Bind the first ten as a sample batch', 'Send one to the hotel for approval before binding the rest.', 'todo', 'p1', tobi.id, 7],
    [5, 'Agree the delivery date', 'They want them before the spring opening.', 'backlog', 'p3', junie.id, null],
  ]);
  const emptyProject = await project('Shop window display', 'Spring window: printed paper flowers and a type specimen wall', 'SHOP', '#6b6b6b', ines.id, 0);
  await db.insert(projectSpaces).values([
    { project_id: fest, space_id: ordersSpace }, { project_id: fest, space_id: printFloor },
    { project_id: wedding, space_id: studio }, { project_id: books, space_id: ordersSpace },
  ]);
  // Ines owns a few tasks too, so My Tasks, the dashboard and the calendar are not empty.
  await db.update(tasks).set({ assignee_id: ines.id }).where(inArray(tasks.id, [taskIds['WED-6']!, taskIds['FEST-6']!, taskIds['BOOK-5']!]));

  const labelRow = async (name: string, color: string) => {
    const id = randomUUID();
    await db.insert(labels).values({ id, org_id: orgId, name, color });
    return id;
  };
  const rush = await labelRow('rush', '#b42318');
  const paper = await labelRow('paper stock', '#7a5c2e');
  const customer = await labelRow('customer', '#2f6f73');
  await db.insert(taskLabels).values([
    { task_id: taskIds['FEST-3']!, label_id: rush }, { task_id: taskIds['FEST-8']!, label_id: paper },
    { task_id: taskIds['WED-4']!, label_id: paper }, { task_id: taskIds['WED-1']!, label_id: customer },
    { task_id: taskIds['BOOK-1']!, label_id: customer },
  ]);
  await db.insert(taskComments).values([
    { org_id: orgId, task_id: taskIds['FEST-3']!, user_id: ravi.id, content: 'First 200 off the press. Blue is a touch light, nudged the ink up one notch.' },
    { org_id: orgId, task_id: taskIds['FEST-3']!, user_id: mara.id, content: 'Checked sheet 400 against the proof. Matches now.' },
    { org_id: orgId, task_id: taskIds['FEST-3']!, user_id: ines.id, content: 'Thanks both. Keep pulling one every 200.' },
    { org_id: orgId, task_id: taskIds['WED-1']!, user_id: mara.id, content: 'Sent both options this morning with the note about the cotton.' },
  ]);
  await db.insert(taskActivity).values([
    { org_id: orgId, task_id: taskIds['FEST-3']!, user_id: ines.id, action: 'created' },
    { org_id: orgId, task_id: taskIds['FEST-3']!, user_id: ines.id, action: 'assigned', field: 'assignee_id', old_value: null, new_value: ravi.id },
    { org_id: orgId, task_id: taskIds['FEST-3']!, user_id: ravi.id, action: 'status_changed', field: 'status', old_value: 'todo', new_value: 'in_progress' },
    { org_id: orgId, task_id: taskIds['FEST-3']!, user_id: ines.id, action: 'priority_changed', field: 'priority', old_value: 'p1', new_value: 'p0' },
  ]);

  // ── Wiki pages ──
  const wiki = async (type: 'resource' | 'procedure' | 'entity', title: string, summary: string, content: string, tags: string[]) => {
    const id = randomUUID();
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    await db.insert(wikiPages).values({ id, org_id: orgId, scope: 'org', type, title, slug, summary, content, tags, confidence: 0.9 });
    return id;
  };
  const wPaper = await wiki('resource', 'Paper stock guide', 'Which paper we keep, what it is good for and where it lives.',
    '<h1>Paper stock guide</h1><h2>Text weights</h2><ul><li><strong>120gsm cream</strong>: programmes and booklets. Shelf B2.</li><li><strong>100gsm white</strong>: flyers and inserts. Shelf B1.</li></ul><h2>Cover and card</h2><ul><li><strong>250gsm cover</strong>: booklet covers. Shelf C1.</li><li><strong>300gsm cotton</strong>: letterpress and wedding work. Marks easily, handle with gloves. Flat file 3.</li></ul>',
    ['paper', 'stock']);
  const wPress = await wiki('procedure', 'Press 2 roller swap', 'How to replace a glazed roller on Press 2.',
    '<h1>Press 2 roller swap</h1><ol><li>Wash up the press and let the rollers dry.</li><li>Release the roller locks on both sides.</li><li>Lift the old roller out by the cores, never by the rubber.</li><li>Seat the new roller and set the height with a paper strip test.</li><li>Run a test sheet on scrap before the job stock.</li></ol>',
    ['press', 'maintenance']);
  const wBinding = await wiki('procedure', 'Hand binding a guest book', 'Our standard case binding for guest books and journals.',
    '<h1>Hand binding a guest book</h1><p>Signatures of four sheets, sewn on three tapes with waxed linen. Rounded spine, sage or grey linen over 2mm board.</p>',
    ['binding']);
  await wiki('entity', 'Harbor Lit Fest', 'Annual festival, our largest repeat customer.',
    '<h1>Harbor Lit Fest</h1><p>Programmes every year since 2023. Contact is the festival office. Delivery to the loading bay round the back, 8am opening.</p>',
    ['customer']);
  await db.insert(wikiLinks).values([
    { org_id: orgId, source_page_id: wPress, target_page_id: wPaper, context: 'Test sheets use scrap from the paper guide' },
    { org_id: orgId, source_page_id: wBinding, target_page_id: wPaper, context: 'Text weight for guest book pages' },
  ]);

  // ── Notes ──
  const noteIds: string[] = [];
  for (const [userId, title, content, pinned, visibility] of [
    [ines.id, 'Second press: dealer quote', '<h1>Second press</h1><p>Dealer quote for a refurbished platen press, including delivery and one service visit. Compare with the Press 1 service history before Thursday.</p><ul><li>Floor space: the corner by the window, after moving the paper rack.</li><li>Power: needs its own circuit.</li></ul>', true, 'private'],
    [ines.id, 'Weekly plan', '<h1>This week</h1><ul><li>Programmes to press Wednesday</li><li>Wedding proofs Thursday</li><li>Guillotine blade Friday</li></ul>', false, 'org'],
    [mara.id, 'Wedding monogram notes', '<h1>Monogram</h1><p>Serif option set in a high-contrast face, 18mm wide. Hand-drawn option needs a finer line for letterpress.</p>', false, 'org'],
    [ravi.id, 'Press 1 service history', '<h1>Press 1</h1><p>Serviced in March and September. Platen re-levelled in September.</p>', false, 'org'],
  ] as const) {
    const id = randomUUID();
    await db.insert(notes).values({ id, org_id: orgId, user_id: userId, title, content, is_pinned: pinned, visibility });
    noteIds.push(id);
  }

  // ── Calendar events (native) ──
  const event = async (title: string, start: Date, minutesLong: number, location: string | null) => {
    await db.insert(events).values({
      org_id: orgId, source: 'native', event_type: 'calendar_event', title, body: null, actor: ines.email,
      timestamp: start, user_id: ines.id,
      metadata: { start: start.toISOString(), end: new Date(start.getTime() + minutesLong * 60_000).toISOString(), location, attendees: [], status: 'confirmed', allDay: false },
    });
  };
  await event('Programme press check', days(1, 9, 30), 30, 'Print floor');
  await event('Second press: decide with Ravi', days(2, 15), 45, 'Studio');
  await event('Wedding proof review', days(3, 11), 60, 'Studio');
  await event('Van pick-up', days(4, 7), 30, 'Loading bay');
  await event('Supplier call: paper mill', days(0, 14), 30, null);
  await event('Hotel sample handover', days(7, 10), 30, 'Hotel lobby');

  await db.insert(reminders).values([
    { org_id: orgId, user_id: ines.id, message: 'Chase the bakery for their vector logo', remind_at: days(1, 9) },
    { org_id: orgId, user_id: ines.id, message: 'Check guillotine blade delivery', remind_at: days(4, 8) },
  ]);

  await db.insert(notifications).values([
    { org_id: orgId, user_id: ines.id, type: 'mention', title: 'Junie in #orders', body: 'The hotel replied. They want linen covers in sage, not grey.', link: `/chat?space=${ordersSpace}`, is_read: false },
    { org_id: orgId, user_id: ines.id, type: 'task_assigned', title: 'Junie assigned you BOOK-5', body: 'Agree the delivery date', link: '/tasks?task=BOOK-5', is_read: false },
    { org_id: orgId, user_id: ines.id, type: 'task_updated', title: 'Ravi moved FEST-3 to In progress', body: 'Print run on Press 2', link: '/tasks?task=FEST-3', is_read: true },
    { org_id: orgId, user_id: ines.id, type: 'message', title: 'Ravi in a direct message', body: 'Sure. 3pm works.', link: `/chat?space=${dm}`, is_read: false },
  ]);

  // ── One pending invite (a new member who has not set a password yet) ──
  const invitee = { id: randomUUID(), email: `ada-${suffix}@example.test` };
  await db.insert(users).values({ id: invitee.id, name: 'ada', email: invitee.email, password_hash: null });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: invitee.id, role: 'member' as const });
  await db.insert(spaceMembers).values({ space_id: general, user_id: invitee.id });
  const inviteToken = jwt.sign({
    purpose: 'invite-accept', password_version: 0, user_id: invitee.id, org_id: orgId, email: invitee.email,
    inviter_id: ines.id, role: 'member', nonce: randomUUID(),
  }, jwtSecret, { expiresIn: '7d' });
  await db.insert(invites).values({
    org_id: orgId, email: invitee.email, token: inviteToken, type: 'email', invited_by: ines.id, expires_at: days(7, 23),
  });

  await writeFile(output, JSON.stringify({
    orgId, orgName: 'Quillwork Press', password, owner: ines, member: mara, guest: sol,
    spaces: { general, printFloor, ordersSpace, studio, random, paperSamples, dm },
    threadParent: pf1, projects: { fest, wedding, books, empty: emptyProject },
    taskKey: 'FEST-3', noteId: noteIds[0], inviteToken,
  }, null, 2));
  console.log('Synthetic design review fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
