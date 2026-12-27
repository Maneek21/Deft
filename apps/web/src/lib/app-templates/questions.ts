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

export const APP_TEMPLATE_QUESTIONS: Readonly<Record<string, readonly AppTemplateQuestion[]>> = {
  'hiring-pipeline': [
    {
      label: 'What is late',
      text: `In the app “{app}”, which “Candidates” are late? ${TODAY} Late means that “Next step on” is before today and “Stage” is not “Hired” or “Declined”. List each name with its stage, owner and date, the oldest first. ${ONLY_LIST}`,
    },
    {
      label: 'What comes in the next 7 days',
      text: `In the app “{app}”, which “Candidates” have a next step soon? ${TODAY} Soon means that “Next step on” is today or one of the 7 days after it. Leave out the stages “Hired” and “Declined”. List them by date, with the stage and owner. ${ONLY_LIST}`,
    },
    {
      label: 'What has no date or nobody',
      text: `In the app “{app}”, which “Candidates” have been left without a plan? ${TODAY} List those with no “Next step on” or no “Owner”, and say which of the two is missing. Leave out the stages “Hired” and “Declined”. ${ONLY_LIST}`,
    },
  ],
  'vendor-tracker': [
    {
      label: 'What is late',
      text: `In the app “{app}”, which “Vendors” have a renewal date that has passed? ${TODAY} Passed means that “Renews on” is before today and “Status” is not “Ended”. List each name with its owner, annual cost and date, the oldest first. ${ONLY_LIST}`,
    },
    {
      label: 'What comes in the next 7 days',
      text: `In the app “{app}”, what renews or ends soon? ${TODAY} Soon means today or one of the 7 days after it. List the “Vendors” by “Renews on” and the “Contracts” by “Ends on”. Leave out vendors that are “Ended” and contracts that are “Expired”. ${ONLY_LIST}`,
    },
    {
      label: 'What has no date or nobody',
      text: `In the app “{app}”, which “Vendors” have something missing? ${TODAY} List those with no “Renews on” or no “Owner”, and say which of the two is missing. Leave out the status “Ended”. ${ONLY_LIST}`,
    },
  ],
  'content-calendar': [
    {
      label: 'What is late',
      text: `In the app “{app}”, which “Content” is late? ${TODAY} Late means that “Publish on” is before today and “Status” is not “Published”. List each title with its status, author and date, the oldest first. ${ONLY_LIST}`,
    },
    {
      label: 'What comes in the next 7 days',
      text: `In the app “{app}”, which “Content” goes out soon? ${TODAY} Soon means that “Publish on” is today or one of the 7 days after it, and “Status” is not “Published”. List the titles by date, with the channel, status and author. ${ONLY_LIST}`,
    },
    {
      label: 'What has no date or nobody',
      text: `In the app “{app}”, which “Content” has something missing? ${TODAY} List the titles with no “Publish on” or no “Author”, and say which of the two is missing. Leave out the status “Published”. ${ONLY_LIST}`,
    },
  ],
};

/** The questions of one starter, with the app named as the person named it. */
export function appTemplateQuestions(key: string, appName: string, fallbackName = ''): AppTemplateQuestion[] {
  const name = appName.trim() || fallbackName;
  return (APP_TEMPLATE_QUESTIONS[key] ?? []).map(({ label, text }) => ({ label, text: text.replaceAll('{app}', () => name) }));
}
