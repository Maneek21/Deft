/**
 * Questions a person can copy and ask Defty about the records of a starter, by
 * starter key: at most three each. `{app}` is the app's name. Each one says
 * which day today is, and asks only for a list or a draft. A name in quotes is
 * a record type, a field or an option of that starter (questions.test.ts).
 */
export type AppTemplateQuestion = {
  /** What the question is about, in a few words. */
  label: string;
  text: string;
};

const TODAY = 'Today is the date on which I ask this, where I am.';
const ONLY_LIST = 'Do not change or send anything.';

/** One question: which app, which day today is, what to list, and that nothing else happens. */
const ask = (label: string, list: string): AppTemplateQuestion => ({ label, text: `Look in the app “{app}”. ${TODAY} ${list} ${ONLY_LIST}` });

export const APP_TEMPLATE_QUESTIONS: Readonly<Record<string, readonly AppTemplateQuestion[]>> = {
  'client-work': [
    ask('Which client answers are late?', 'List the “Sign-offs” whose “Answer due” is before today and whose “State” is “With client” or “Changes asked”. Give the client and who decides, the oldest first.'),
    ask('Which invoices should be paid by now, the oldest first?', 'List the “Invoices” whose “Due on” is before today and whose “State” is “Sent” or “Disputed”. Give the client, amount and currency.'),
    ask('Which retainers renew in the next 30 days?', 'List the “Retainers” that are “Active” and whose “Renews on” is today or one of the 30 days after it. Give the client and the amount per month.'),
  ],
  'customer-feedback': [
    ask('Who still waits for an answer we promised by now?', 'List the “Feedback” whose “Answer by” is before today and whose “State” is “New” or “Sorted”. Say who it is from and who answers.'),
    ask('What came in that nobody has sorted yet, the oldest first?', 'List the “Feedback” whose “State” is “New”, by “Said on”, and say how many days ago each came in.'),
    ask('Which problems did we hear in the last 14 days, the newest first?', 'List the “Feedback” of the kind “Problem” whose “Said on” is today or one of the 14 days before it. Give the theme of each.'),
  ],
  'content-calendar': [
    ask('What is late', 'List the “Content” whose “Publish on” is before today and whose “Status” is not “Published”. Give the status, author and date, the oldest first.'),
    ask('What comes in the next 7 days', 'List the “Content” whose “Publish on” is today or one of the 7 days after it and whose “Status” is not “Published”, by date. Give the channel, status and author.'),
    ask('What has no date or nobody', 'List the “Content” with no “Publish on” or no “Author”, and say which of the two is missing. Leave out what is “Published”.'),
  ],
  'vendor-tracker': [
    ask('What is late', 'List the “Vendors” whose “Renews on” is before today and whose “Status” is “Active” or “On hold”. Give the owner, cost and date, the oldest first.'),
    ask('What comes in the next 7 days', 'List the “Vendors” whose “Cancel by” or “Renews on” is today or one of the 7 days after it and whose “Status” is “Active” or “On hold”. Say which of the two dates it is, the soonest first.'),
    ask('What has no date or nobody', 'List the “Vendors” with no “Renews on” or no “Owner” whose “Status” is “Active” or “On hold”, and say which of the two is missing.'),
  ],
  'equipment': [
    ask('Who should have brought something back by now?', 'List the “Handovers” that are “Out” and whose “Due back” is before today. Give the item and the number of days it is late.'),
    ask('Which items need a check this week or are late for one?', 'List the “Items” whose “Next check” is before today, today or one of the 7 days after it, the oldest first.'),
    ask('What is free to take?', 'List the “Items” whose “State” is “Here”, and say which of them have a “Next check” before today.'),
  ],
  'hiring-pipeline': [
    ask('What is late', 'List the “Candidates” whose “Next step on” is before today and whose “Stage” is not “Hired” or “Declined”. Give the stage, owner and date, the oldest first.'),
    ask('What comes in the next 7 days', 'List the “Candidates” whose “Next step on” is today or one of the 7 days after it, by date. Give the stage and owner. Leave out “Hired” and “Declined”.'),
    ask('What has no date or nobody', 'List the “Candidates” with no “Next step on” or no “Owner”, and say which of the two is missing. Leave out “Hired” and “Declined”.'),
  ],
  'shoot-planner': [
    ask('What is still missing for the next shoot day?', 'The next shoot day is the first “Shoot day” from today on of a shot that is “To plan” or “Planned”. List the “Gear and people” with that day as “Needed on” that are “Missing”, “Asked for” or “In dispute”, and who sorts each.'),
    ask('Which shots should be filmed by now but are not?', 'List the “Shots” whose “Shoot day” is before today and whose “Status” is “To plan” or “Planned”, the oldest first.'),
    ask('Which must-have shots have no shoot day yet?', 'List the “Shots” with the priority “Must have” and no “Shoot day” whose “Status” is “To plan” or “Planned”.'),
  ],
  'event-planner': [
    ask('Which supplier is late with something?', 'List what is “Still owed” whose “Promised for” is before today and whose “Status” is “Waiting” or “In dispute”. Give the supplier and the date, the oldest first.'),
    ask('Which speakers should have answered by now?', 'List the “Guests and speakers” with the role “Speaker” whose “Answer” is “Waiting” and whose “Answer needed by” is before today.'),
    ask('Who is coming and needs something special?', 'List the “Guests and speakers” whose “Answer” is “Coming” and who have something in “Food or access needs”, for events from today on.'),
  ],
  'user-interviews': [
    ask('Which interviews do we still have to write up?', 'List the “Interviews” whose “Status” is “To write up”, and say how many days ago each was held.'),
    ask('Who are we talking to in the next 7 days?', 'List the “Interviews” that are “Planned” and whose “Date” is today or one of the 7 days after it, by date. Give the person and the interviewer.'),
    ask('Who has not answered us for more than a week?', 'List the “People” whose “Status” is “Asked” and whose “Asked on” is more than 7 days before today, the oldest first.'),
  ],
};

/** The questions of one starter, with the app named as the person named it. */
export function appTemplateQuestions(key: string, appName: string, fallbackName = ''): AppTemplateQuestion[] {
  const name = appName.trim() || fallbackName;
  return (APP_TEMPLATE_QUESTIONS[key] ?? []).map(({ label, text }) => ({ label, text: text.replaceAll('{app}', () => name) }));
}
