import type { ModuleRecordQueryRequest } from '@deft/shared/modules';

/**
 * What each question of apps/web/src/lib/app-templates/questions.ts asks for, written down as the reads an agent does
 * and the whole answer. Used by app-starter-question-texts-db.test.ts, which also holds the reads against the text.
 * Days are written as in the samples ("today-3"); a day in an answer is its distance from today: -3 is three days late.
 */
export type AskedRead = {
  collection: string;
  filters: ModuleRecordQueryRequest['filters'];
  /** Only the records that link by `field` to a record of this read. */
  within?: { field: string; read: AskedRead };
};
export type Asked = {
  label: string;
  /** Read first; `{{key}}` in a filter of `reads` is that field of its first record. */
  first?: AskedRead & { sort: { field: string; direction: 'asc' | 'desc' } };
  /** A record that any of these finds belongs to the answer, once. */
  reads: AskedRead[];
  /** The order that the text asks for: by the first day of these that made the record part of the answer. */
  order?: { by: string[]; direction: 'asc' | 'desc' };
  /** What the answer says of each record, beside its title. */
  give: string[];
  expected: Array<Array<string | number | null>>;
  /** Records that are near and still no answer. */
  not: string[];
};
export type AskedStarter = {
  /** More records than the samples: the days at both edges, and what must stay out. "$me" is the person who asks. */
  extra: Array<{ collection: string; data: Record<string, unknown>; links?: Record<string, string> }>;
  asked: Asked[];
};

const any = (field: string, ...value: string[]) => ({ field, operator: 'in' as const, value });
const is = (field: string, value: string) => ({ field, operator: 'eq' as const, value });
const day = (field: string, value: 'past' | 'next_7_days' | 'next_30_days') => ({ field, operator: 'date_relative' as const, value });
const none = (field: string) => ({ field, operator: 'is_empty' as const, value: true });
const from = (field: string, value: string) => ({ field, operator: 'gte' as const, value });
const until = (field: string, value: string) => ({ field, operator: 'lte' as const, value });
const asc = (...by: string[]) => ({ by, direction: 'asc' as const });

const HELD = any('status', 'active', 'on_hold');
const UNPUBLISHED = any('status', 'idea', 'drafting', 'review', 'changes', 'scheduled');
const UNDECIDED = any('stage', 'applied', 'phone_screen', 'interview', 'offer');
const TO_FILM = any('status', 'idea', 'planned');

export const ASKED: Record<string, AskedStarter> = {
  'client-work': {
    extra: [
      { collection: 'sign_offs', data: { title: 'Due yesterday', state: 'with_client', decider: 'Karl B.', due_on: 'today-1' }, links: { client_id: 'Bike shop' } },
      { collection: 'sign_offs', data: { title: 'Due today', state: 'with_client', decider: 'Karl B.', due_on: 'today' }, links: { client_id: 'Bike shop' } },
      { collection: 'sign_offs', data: { title: 'The client asked for changes', state: 'changes_asked', decider: 'Karl B.', due_on: 'today-5' }, links: { client_id: 'Bike shop' } },
      { collection: 'invoices', data: { number: 'HL-201', state: 'sent', amount: 100, currency: 'usd', due_on: 'today-1' }, links: { client_id: 'Bike shop' } },
      { collection: 'invoices', data: { number: 'HL-202', state: 'sent', amount: 200, currency: 'usd', due_on: 'today' }, links: { client_id: 'Bike shop' } },
      { collection: 'invoices', data: { number: 'HL-203', state: 'draft', amount: 300, currency: 'usd', due_on: 'today-3' }, links: { client_id: 'Bike shop' } },
      { collection: 'retainers', data: { name: 'Renews today', state: 'active', monthly_amount: 50, currency: 'eur', renews_on: 'today' }, links: { client_id: 'Bike shop' } },
      { collection: 'retainers', data: { name: 'Renews on the 30th day', state: 'active', monthly_amount: 60, currency: 'usd', renews_on: 'today+29' }, links: { client_id: 'Bike shop' } },
      { collection: 'retainers', data: { name: 'Renews on the 31st day', state: 'active', renews_on: 'today+30' } },
      { collection: 'retainers', data: { name: 'Paused', state: 'paused', renews_on: 'today+3' } },
    ],
    asked: [{
      label: 'Which client answers are late?',
      reads: [{ collection: 'sign_offs', filters: [is('state', 'with_client'), day('due_on', 'past')] }],
      order: asc('due_on'), give: ['client_id', 'decider', 'due_on'],
      expected: [['New menu layout', 'Corner bakery', 'Ines M.', -4], ['Due yesterday', 'Bike shop', 'Karl B.', -1]],
      not: ['Due today', 'The client asked for changes', 'Appointment page text'],
    }, {
      label: 'Which invoices should be paid by now, the oldest first?',
      reads: [{ collection: 'invoices', filters: [any('state', 'sent', 'disputed'), day('due_on', 'past')] }],
      order: asc('due_on'), give: ['client_id', 'amount', 'currency', 'due_on'],
      expected: [['HL-102', 'Bike shop', 1200, 'EUR', -9], ['HL-103', 'Dental practice', 2720, 'GBP', -7], ['HL-201', 'Bike shop', 100, 'USD', -1]],
      not: ['HL-101', 'HL-202', 'HL-203'],
    }, {
      label: 'Which retainers renew in the next 30 days?',
      reads: [{ collection: 'retainers', filters: [is('state', 'active'), day('renews_on', 'next_30_days')] }],
      order: asc('renews_on'), give: ['client_id', 'monthly_amount', 'currency', 'renews_on'],
      expected: [['Renews today', 'Bike shop', 50, 'EUR', 0], ['Bakery photos and social posts', 'Corner bakery', 1800, 'GBP', 5], ['Renews on the 30th day', 'Bike shop', 60, 'USD', 29]],
      not: ['Renews on the 31st day', 'Paused', 'Flower shop web updates', 'Book shop newsletter'],
    }],
  },
  'customer-feedback': {
    extra: [
      { collection: 'feedback', data: { title: 'Answer due yesterday', said_by: 'Omar K., Flower shop', kind: 'question', state: 'new', said_on: 'today-2', answer_by: 'today-1', owner: '$me' } },
      { collection: 'feedback', data: { title: 'Answer due today', kind: 'question', state: 'sorted', said_on: 'today-2', answer_by: 'today' } },
      { collection: 'feedback', data: { title: 'Answered', kind: 'question', state: 'answered', answer_by: 'today-5' } },
      { collection: 'feedback', data: { title: 'A problem of today', kind: 'problem', state: 'answered', said_on: 'today' } },
      { collection: 'feedback', data: { title: 'A problem on the first of 14 days', kind: 'problem', state: 'answered', said_on: 'today-13' }, links: { theme_id: 'Slow replies' } },
      { collection: 'feedback', data: { title: 'A problem one day before those', kind: 'problem', state: 'answered', said_on: 'today-14' } },
    ],
    asked: [{
      label: 'Who still waits for an answer we promised by now?',
      reads: [{ collection: 'feedback', filters: [any('state', 'new', 'sorted'), day('answer_by', 'past')] }],
      give: ['said_by', 'owner'],
      expected: [['The monthly report is too long', 'Ines M., Corner bakery', null], ['Answer due yesterday', 'Omar K., Flower shop', 'Owner']],
      not: ['Answer due today', 'Answered'],
    }, {
      label: 'What came in that nobody has looked at yet, the oldest first?',
      reads: [{ collection: 'feedback', filters: [is('state', 'new')] }],
      order: asc('said_on'), give: ['said_on'],
      expected: [['Could you run our ads too?', -3], ['Answer due yesterday', -2], ['Send one page, not twelve', -1]],
      not: ['Answer due today'],
    }, {
      label: 'Which problems did we hear in the last 14 days, the newest first?',
      reads: [{ collection: 'feedback', filters: [is('kind', 'problem'), from('said_on', 'today-13'), until('said_on', 'today')] }],
      order: { by: ['said_on'], direction: 'desc' }, give: ['theme_id', 'said_on'],
      expected: [['A problem of today', null, 0], ['I cannot see what changed this month', 'Reports are hard to read', -6], ['The monthly report is too long', 'Reports are hard to read', -9], ['A problem on the first of 14 days', 'Slow replies', -13]],
      not: ['A problem one day before those', 'Waited three days for a reply', 'Could you run our ads too?'],
    }],
  },
  'content-calendar': {
    extra: [
      { collection: 'pieces', data: { title: 'Yesterday', status: 'scheduled', channel: 'blog', publish_on: 'today-1', author: '$me' } },
      { collection: 'pieces', data: { title: 'Today', status: 'idea', channel: 'blog', publish_on: 'today', author: '$me' } },
      { collection: 'pieces', data: { title: 'The seventh day', status: 'review', channel: 'video', publish_on: 'today+6', author: '$me' } },
      { collection: 'pieces', data: { title: 'The eighth day', status: 'review', channel: 'video', publish_on: 'today+7', author: '$me' } },
      { collection: 'pieces', data: { title: 'Out already', status: 'published', publish_on: 'today' } },
      { collection: 'pieces', data: { title: 'An author and no date', status: 'drafting', author: '$me' } },
    ],
    asked: [{
      label: 'What should be out by now but is not?',
      reads: [{ collection: 'pieces', filters: [UNPUBLISHED, day('publish_on', 'past')] }],
      order: asc('publish_on'), give: ['status', 'author', 'publish_on'],
      expected: [['How we redesigned a bakery menu', 'Drafting', null, -2], ['Yesterday', 'Scheduled', 'Owner', -1]],
      not: ['Today', 'Five photos from the bakery'],
    }, {
      label: 'What goes out in the next 7 days, in order?',
      reads: [{ collection: 'pieces', filters: [UNPUBLISHED, day('publish_on', 'next_7_days')] }],
      order: asc('publish_on'), give: ['channel', 'status', 'author', 'publish_on'],
      expected: [['Today', 'Blog', 'Idea', 'Owner', 0], ['Studio newsletter', 'Newsletter', 'Scheduled', null, 3], ['What a new website costs', 'Blog', 'Changes asked', null, 5], ['The seventh day', 'Video', 'In review', 'Owner', 6]],
      not: ['Yesterday', 'The eighth day', 'Out already'],
    }, {
      label: 'What has no date or no author?',
      reads: [{ collection: 'pieces', filters: [UNPUBLISHED, none('publish_on')] }, { collection: 'pieces', filters: [UNPUBLISHED, none('author')] }],
      give: ['publish_on', 'author'],
      expected: [['Two-minute studio tour', null, null], ['An author and no date', null, 'Owner'], ['Workshop invitation', 9, null], ['What a new website costs', 5, null], ['Studio newsletter', 3, null], ['How we redesigned a bakery menu', -2, null]],
      not: ['Out already', 'Today'],
    }],
  },
  'vendor-tracker': {
    extra: [
      { collection: 'vendors', data: { name: 'Renewed yesterday', status: 'active', annual_cost: 10, currency: 'gbp', renews_on: 'today-1', owner: '$me' } },
      { collection: 'vendors', data: { name: 'Renews today', status: 'on_hold', renews_on: 'today', owner: '$me' } },
      { collection: 'vendors', data: { name: 'Renews on the 30th day', status: 'active', renews_on: 'today+29', owner: '$me' } },
      { collection: 'vendors', data: { name: 'Renews on the 31st day', status: 'active', renews_on: 'today+30', owner: '$me' } },
      { collection: 'vendors', data: { name: 'Cancel by the 30th day', status: 'active', renews_on: 'today+60', cancel_by: 'today+29', owner: '$me' } },
      { collection: 'vendors', data: { name: 'Cancel by the 31st day', status: 'active', renews_on: 'today+61', cancel_by: 'today+30', owner: '$me' } },
      { collection: 'vendors', data: { name: 'Too late to cancel', status: 'active', renews_on: 'today+40', cancel_by: 'today-1', owner: '$me' } },
      { collection: 'vendors', data: { name: 'An owner and no date', status: 'active', owner: '$me' } },
      { collection: 'vendors', data: { name: 'Ended', status: 'ended', renews_on: 'today+3' } },
      { collection: 'vendors', data: { name: 'Ended long ago', status: 'ended', renews_on: 'today-90' } },
    ],
    asked: [{
      label: 'Which renewal dates have passed?',
      reads: [{ collection: 'vendors', filters: [HELD, day('renews_on', 'past')] }],
      order: asc('renews_on'), give: ['owner', 'annual_cost', 'currency', 'renews_on'],
      expected: [['Newsletter tool', null, 900, 'USD', -11], ['Renewed yesterday', 'Owner', 10, 'GBP', -1]],
      not: ['Renews today', 'Ended long ago'],
    }, {
      label: 'What renews or must be cancelled in the next 30 days?',
      reads: [{ collection: 'vendors', filters: [HELD, day('cancel_by', 'next_30_days')] }, { collection: 'vendors', filters: [HELD, day('renews_on', 'next_30_days')] }],
      order: asc('cancel_by', 'renews_on'), give: ['cancel_by', 'renews_on'],
      expected: [['Renews today', null, 0], ['Acme Hosting', 3, 24], ['Design tool', 5, 6], ['Cancel by the 30th day', 29, 60], ['Renews on the 30th day', null, 29]],
      not: ['Renews on the 31st day', 'Cancel by the 31st day', 'Too late to cancel', 'Ended', 'Newsletter tool'],
    }, {
      label: 'What has no renewal date or no owner?',
      reads: [{ collection: 'vendors', filters: [HELD, none('renews_on')] }, { collection: 'vendors', filters: [HELD, none('owner')] }],
      give: ['renews_on', 'owner'],
      expected: [['Office insurance', null, null], ['An owner and no date', null, 'Owner'], ['Office internet', 60, null], ['Acme Hosting', 24, null], ['Design tool', 6, null], ['Newsletter tool', -11, null]],
      not: ['Office cleaning', 'Ended', 'Renews today'],
    }],
  },
  equipment: {
    extra: [
      { collection: 'handovers', data: { person: 'Due yesterday', state: 'out', due_back: 'today-1' }, links: { item_id: 'Projector' } },
      { collection: 'handovers', data: { person: 'Due today', state: 'out', due_back: 'today' }, links: { item_id: 'Projector' } },
      { collection: 'items', data: { name: 'Check was yesterday', state: 'here', check_on: 'today-1' } },
      { collection: 'items', data: { name: 'Check today', state: 'here', check_on: 'today' } },
      { collection: 'items', data: { name: 'Check on the seventh day', state: 'out', check_on: 'today+6' } },
      { collection: 'items', data: { name: 'Check on the eighth day', state: 'here', check_on: 'today+7' } },
    ],
    asked: [{
      label: 'Who should have brought something back by now?',
      reads: [{ collection: 'handovers', filters: [is('state', 'out'), day('due_back', 'past')] }],
      give: ['item_id', 'due_back'],
      expected: [['Noor H.', 'Camera 1', -3], ['Due yesterday', 'Projector', -1]],
      not: ['Due today', 'Sam R., freelancer', 'Priya N.'],
    }, {
      label: 'Which items need a check in the next 7 days or are late for one?',
      reads: [{ collection: 'items', filters: [day('check_on', 'past')] }, { collection: 'items', filters: [day('check_on', 'next_7_days')] }],
      order: asc('check_on'), give: ['check_on'],
      expected: [['Drone', -6], ['Check was yesterday', -1], ['Check today', 0], ['Projector', 5], ['Check on the seventh day', 6]],
      not: ['Check on the eighth day', 'Camera 1'],
    }, {
      label: 'What is free to take?',
      reads: [{ collection: 'items', filters: [is('state', 'here')] }],
      give: ['check_on'],
      expected: [['Projector', 5], ['Check was yesterday', -1], ['Check today', 0], ['Check on the eighth day', 7]],
      not: ['Drone', 'Camera 1', 'Check on the seventh day'],
    }],
  },
  'hiring-pipeline': {
    extra: [
      { collection: 'candidates', data: { name: 'Step was yesterday', stage: 'offer', next_step_on: 'today-1', owner: '$me' } },
      { collection: 'candidates', data: { name: 'Step today', stage: 'applied', next_step_on: 'today', owner: '$me' } },
      { collection: 'candidates', data: { name: 'Step on the seventh day', stage: 'interview', next_step_on: 'today+6', owner: '$me' } },
      { collection: 'candidates', data: { name: 'Step on the eighth day', stage: 'interview', next_step_on: 'today+7', owner: '$me' } },
      { collection: 'candidates', data: { name: 'Hired last week', stage: 'hired', next_step_on: 'today-4' } },
      { collection: 'candidates', data: { name: 'Hired, starts soon', stage: 'hired', next_step_on: 'today+3' } },
      { collection: 'candidates', data: { name: 'An owner and no step', stage: 'applied', owner: '$me' } },
    ],
    asked: [{
      label: 'Who waits for a next step that is late?',
      reads: [{ collection: 'candidates', filters: [UNDECIDED, day('next_step_on', 'past')] }],
      order: asc('next_step_on'), give: ['stage', 'owner', 'next_step_on'],
      expected: [['Dana W.', 'Interview', null, -3], ['Step was yesterday', 'Offer', 'Owner', -1]],
      not: ['Step today', 'Hired last week', 'Alex P.'],
    }, {
      label: 'Who has a next step in the next 7 days, in order?',
      reads: [{ collection: 'candidates', filters: [UNDECIDED, day('next_step_on', 'next_7_days')] }],
      order: asc('next_step_on'), give: ['stage', 'owner', 'next_step_on'],
      expected: [['Step today', 'Applied', 'Owner', 0], ['Sam O.', 'Offer', null, 2], ['Riley C.', 'Phone screen', null, 5], ['Step on the seventh day', 'Interview', 'Owner', 6]],
      not: ['Step was yesterday', 'Step on the eighth day', 'Hired, starts soon'],
    }, {
      label: 'Who has no next step or no owner?',
      reads: [{ collection: 'candidates', filters: [UNDECIDED, none('next_step_on')] }, { collection: 'candidates', filters: [UNDECIDED, none('owner')] }],
      give: ['next_step_on', 'owner'],
      expected: [['Jo L.', null, null], ['An owner and no step', null, 'Owner'], ['Riley C.', 5, null], ['Sam O.', 2, null], ['Dana W.', -3, null]],
      not: ['Hired last week', 'Alex P.', 'Step today'],
    }],
  },
  'shoot-planner': {
    extra: [
      { collection: 'shots', data: { name: 'Planned for today', status: 'planned', priority: 'nice', shoot_on: 'today' } },
      { collection: 'shots', data: { name: 'To plan since last week', status: 'idea', priority: 'nice', shoot_on: 'today-7' } },
      { collection: 'shots', data: { name: 'Dropped', status: 'dropped', priority: 'must' } },
      { collection: 'shots', data: { name: 'Nice, without a day', status: 'idea', priority: 'nice' } },
      { collection: 'needs', data: { name: 'Spare battery', status: 'missing', needed_on: 'today', owner: '$me' } },
      { collection: 'needs', data: { name: 'Microphone', status: 'asked', needed_on: 'today' } },
      { collection: 'needs', data: { name: 'Tent', status: 'disputed', needed_on: 'today' } },
      { collection: 'needs', data: { name: 'Tape', status: 'ready', needed_on: 'today' } },
    ],
    asked: [{
      label: 'What is not ready for the next shoot day?',
      first: { collection: 'shots', filters: [TO_FILM, from('shoot_on', 'today')], sort: { field: 'shoot_on', direction: 'asc' } },
      reads: [{ collection: 'needs', filters: [any('status', 'missing', 'asked', 'disputed'), is('needed_on', '{{shoot_on}}')] }],
      give: ['status', 'owner'],
      expected: [['Spare battery', 'Missing', 'Owner'], ['Microphone', 'Asked for', null], ['Tent', 'In dispute', null]],
      not: ['Tape', 'Hand model', 'Close-up lens'],
    }, {
      label: 'Which shots should be filmed by now but are not?',
      reads: [{ collection: 'shots', filters: [TO_FILM, day('shoot_on', 'past')] }],
      order: asc('shoot_on'), give: ['shoot_on'],
      expected: [['To plan since last week', -7], ['Pouring the first cup', -1]],
      not: ['Planned for today', 'Steam rises from the kettle'],
    }, {
      label: 'Which must-have shots have no shoot day yet?',
      reads: [{ collection: 'shots', filters: [TO_FILM, is('priority', 'must'), none('shoot_on')] }],
      give: ['priority'],
      expected: [['Toast at sunset', 'Must have']],
      not: ['Dropped', 'Nice, without a day'],
    }],
  },
  'event-planner': {
    extra: [
      { collection: 'events', data: { name: 'Breakfast today', status: 'confirmed', held_on: 'today' } },
      { collection: 'events', data: { name: 'A walk that is off', status: 'called_off', held_on: 'today+3' } },
      { collection: 'to_come', data: { name: 'Second bill', status: 'disputed', due_on: 'today-1' }, links: { supplier_id: 'Print shop' } },
      { collection: 'to_come', data: { name: 'Due today', status: 'waiting', due_on: 'today' }, links: { supplier_id: 'Print shop' } },
      { collection: 'guests', data: { name: 'Speaker, answer due today', role: 'speaker', answer: 'waiting', answer_by: 'today' } },
      { collection: 'guests', data: { name: 'Speaker to invite', role: 'speaker', answer: 'to_invite', answer_by: 'today-3' } },
      { collection: 'guests', data: { name: 'Guest who is late', role: 'guest', answer: 'waiting', answer_by: 'today-3' } },
      { collection: 'guests', data: { name: 'Guest of today', role: 'guest', answer: 'yes', needs: 'No milk' }, links: { event_id: 'Breakfast today' } },
      { collection: 'guests', data: { name: 'Guest of a past event', role: 'guest', answer: 'yes', needs: 'Vegan' }, links: { event_id: 'Evening reading' } },
      { collection: 'guests', data: { name: 'Guest of an event that is off', role: 'guest', answer: 'yes', needs: 'Vegan' }, links: { event_id: 'A walk that is off' } },
      { collection: 'guests', data: { name: 'Not coming, with needs', role: 'guest', answer: 'no', needs: 'Vegan' }, links: { event_id: 'Customer open day' } },
    ],
    asked: [{
      label: 'Which vendor is late with something?',
      reads: [{ collection: 'to_come', filters: [any('status', 'waiting', 'disputed'), day('due_on', 'past')] }],
      order: asc('due_on'), give: ['supplier_id', 'due_on'],
      expected: [['Power plan for the stage', 'Sound and light crew', -3], ['Second bill', 'Print shop', -1]],
      not: ['Due today', 'Signed contract'],
    }, {
      label: 'Which speakers should have answered by now?',
      reads: [{ collection: 'guests', filters: [is('role', 'speaker'), is('answer', 'waiting'), day('answer_by', 'past')] }],
      give: ['answer_by'],
      expected: [['Marlon K.', -2]],
      not: ['Speaker, answer due today', 'Speaker to invite', 'Guest who is late', 'Ines T.'],
    }, {
      label: 'Who is coming and needs something special?',
      reads: [{
        collection: 'guests', filters: [is('answer', 'yes'), { field: 'needs', operator: 'is_empty', value: false }],
        within: { field: 'event_id', read: { collection: 'events', filters: [any('status', 'planning', 'confirmed'), from('held_on', 'today')] } },
      }],
      give: ['needs', 'event_id'],
      expected: [['Dev P.', 'No nuts', 'Customer open day'], ['Ines T.', 'Ramp to the stage', 'Customer open day'], ['Guest of today', 'No milk', 'Breakfast today']],
      not: ['Guest of a past event', 'Guest of an event that is off', 'Not coming, with needs', 'Olga R.'],
    }],
  },
  'user-interviews': {
    extra: [
      { collection: 'interviews', data: { name: 'Held yesterday', status: 'held', held_on: 'today-1' } },
      { collection: 'interviews', data: { name: 'Talk today', status: 'planned', held_on: 'today', interviewer: '$me' }, links: { person_id: 'Tomas W.' } },
      { collection: 'interviews', data: { name: 'Talk on the seventh day', status: 'planned', held_on: 'today+6' }, links: { person_id: 'Nadia F.' } },
      { collection: 'interviews', data: { name: 'Talk on the eighth day', status: 'planned', held_on: 'today+7' } },
      { collection: 'interviews', data: { name: 'Called off for tomorrow', status: 'missed', held_on: 'today+1' } },
      { collection: 'people', data: { name: 'Asked a week ago', status: 'asked', asked_on: 'today-7' } },
      { collection: 'people', data: { name: 'Asked eight days ago', status: 'asked', asked_on: 'today-8' } },
      { collection: 'people', data: { name: 'Said no', status: 'declined', asked_on: 'today-30' } },
    ],
    asked: [{
      label: 'Which interviews do we still have to write up?',
      reads: [{ collection: 'interviews', filters: [is('status', 'held')] }],
      give: ['held_on'],
      expected: [['Why Priya left', -6], ['Held yesterday', -1]],
      not: ['First call with Lucas', 'How Tomas sets up his team'],
    }, {
      label: 'Who are we talking to in the next 7 days?',
      reads: [{ collection: 'interviews', filters: [is('status', 'planned'), day('held_on', 'next_7_days')] }],
      order: asc('held_on'), give: ['person_id', 'interviewer', 'held_on'],
      expected: [['Talk today', 'Tomas W.', 'Owner', 0], ['Lucas brings in his first file', 'Lucas E.', null, 3], ['Talk on the seventh day', 'Nadia F.', null, 6]],
      not: ['Talk on the eighth day', 'First call with Lucas', 'Called off for tomorrow'],
    }, {
      label: 'Who has not answered us for more than a week?',
      reads: [{ collection: 'people', filters: [is('status', 'asked'), { field: 'asked_on', operator: 'lt', value: 'today-7' }] }],
      order: asc('asked_on'), give: ['asked_on'],
      expected: [['Mei C.', -11], ['Asked eight days ago', -8]],
      not: ['Asked a week ago', 'Jonas D.', 'Said no', 'Lucas E.'],
    }],
  },
};
