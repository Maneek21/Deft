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
    ask('Which client answers are late?', 'List the “Sign-offs” whose “Answer due” is before today and whose “Status” is “With client”. Give the client and who decides, the oldest first.'),
    ask('Which invoices should be paid by now, the oldest first?', 'List the “Invoices” whose “Due on” is before today and whose “Status” is “Sent” or “In dispute”. Give the client, amount, currency and due date, the oldest first.'),
    ask('Which retainers renew in the next 30 days?', 'List the “Retainers” that are “Active” and whose “Renews on” is today or one of the 29 days after it. Give the client, the amount per month, the currency and the date, the soonest first.'),
  ],
  'customer-feedback': [
    ask('Who still waits for an answer we promised by now?', 'List the “Feedback” whose “Answer due” is before today and whose “Status” is “New” or “Looked at”. Say who it is from and who answers.'),
    ask('What came in that nobody has looked at yet, the oldest first?', 'List the “Feedback” whose “Status” is “New”, the oldest first by “Said on”, and say how many days ago each came in.'),
    ask('Which problems did we hear in the last 14 days, the newest first?', 'List the “Feedback” of the kind “Problem” whose “Said on” is today or one of the 13 days before it. Give the theme and date of each, the newest first.'),
  ],
  'content-calendar': [
    ask('What should be out by now but is not?', 'List the “Content” whose “Publish on” is before today and whose “Status” is not “Published”. Give the status, author and date, the oldest first.'),
    ask('What goes out in the next 7 days, in order?', 'List the “Content” whose “Publish on” is today or one of the 6 days after it and whose “Status” is not “Published”, by date. Give the channel, status and author.'),
    ask('What has no date or no author?', 'List the “Content” with no “Publish on” or no “Author”, and say which of the two is missing. Leave out what is “Published”.'),
  ],
  'vendor-tracker': [
    ask('Which renewal dates have passed?', 'List the “Vendors” whose “Renews on” is before today and whose “Status” is “Active” or “On hold”. Give the owner, cost and date, the oldest first.'),
    ask('What renews or must be cancelled in the next 30 days?', 'List the “Vendors” whose “Cancel by” or “Renews on” is today or one of the 29 days after it and whose “Status” is “Active” or “On hold”. Say which of the two dates it is, the soonest first.'),
    ask('What has no renewal date or no owner?', 'List the “Vendors” with no “Renews on” or no “Owner” whose “Status” is “Active” or “On hold”, and say which of the two is missing.'),
  ],
  'equipment': [
    ask('Who should have brought something back by now?', 'List the “Handovers” that are “Out” and whose “Due back” is before today. Give the item and the number of days it is late.'),
    ask('Which items need a check in the next 7 days or are late for one?', 'List the “Items” whose “Next check” is before today, today or one of the 6 days after it, the oldest first.'),
    ask('What is free to take?', 'List the “Items” whose “Status” is “Here”, and say which of them have a “Next check” before today.'),
  ],
  'hiring-pipeline': [
    ask('Who waits for a next step that is late?', 'List the “Candidates” whose “Next step on” is before today and whose “Stage” is not “Hired” or “Declined”. Give the stage, owner and date, the oldest first.'),
    ask('Who has a next step in the next 7 days, in order?', 'List the “Candidates” whose “Next step on” is today or one of the 6 days after it, by date. Give the stage and owner. Leave out “Hired” and “Declined”.'),
    ask('Who has no next step or no owner?', 'List the “Candidates” with no “Next step on” or no “Owner”, and say which of the two is missing. Leave out “Hired” and “Declined”.'),
  ],
  'shoot-planner': [
    ask('What is not ready for the next shoot day?', 'The next shoot day is the first “Shoot day” from today on of a shot that is “To plan” or “Planned”. List the “Gear and people” with that day as “Shoot day” that are “Missing”, “Asked for” or “In dispute”, and the owner of each.'),
    ask('Which shots should be filmed by now but are not?', 'List the “Shots” whose “Shoot day” is before today and whose “Status” is “To plan” or “Planned”, the oldest first.'),
    ask('Which must-have shots have no shoot day yet?', 'List the “Shots” with the priority “Must have” and no “Shoot day” whose “Status” is “To plan” or “Planned”.'),
  ],
  'event-planner': [
    ask('Which vendor is late with something?', 'List what is “Still to come” whose “Due on” is before today and whose “Status” is “Waiting” or “In dispute”. Give the vendor and the date, the oldest first.'),
    ask('Which speakers should have answered by now?', 'List the “Guests and speakers” with the role “Speaker” whose “Answer” is “Waiting” and whose “Answer due” is before today.'),
    ask('Who is coming and needs something special?', 'List the “Guests and speakers” whose “Answer” is “Coming” and who have something in “Food or access needs”, for “Events” whose “Date” is today or later and whose “Status” is “Planning” or “Confirmed”. Give what each needs, and the event.'),
  ],
  'user-interviews': [
    ask('Which interviews do we still have to write up?', 'List the “Interviews” whose “Status” is “To write up”, and say how many days ago each was held.'),
    ask('Who are we talking to in the next 7 days?', 'List the “Interviews” that are “Planned” and whose “Date” is today or one of the 6 days after it, by date. Give the person and the interviewer.'),
    ask('Who has not answered us for more than a week?', 'List the “People” whose “Status” is “Asked” and whose “Asked on” is more than 7 days before today, the oldest first.'),
  ],
};

/** The questions of one starter, with the app named as the person named it. */
export function appTemplateQuestions(key: string, appName: string, fallbackName = ''): AppTemplateQuestion[] {
  const name = appName.trim() || fallbackName;
  return (APP_TEMPLATE_QUESTIONS[key] ?? []).map(({ label, text }) => ({ label, text: text.replaceAll('{app}', () => name) }));
}
