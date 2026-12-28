/** An agent's proposal of a reminder for a date field of an app (app-reminder-proposals.ts). */
export const APP_REMINDER_ACTION = 'app_reminder_propose';

export const APP_REMINDER_DESCRIPTION = 'Propose a reminder for a date field of an installed app, such as "7 days before Renews on, remind the Owner": '
  + 'at 9:00 the person gets one notice naming the records whose date is near. It always waits for an owner or admin. Read the app\'s fields first.';

const text = (description: string) => ({ type: 'string', description });
export const APP_REMINDER_PROPERTIES = {
  module_id: text('Id of the app.'),
  collection_key: text('Key of the record type.'),
  date_field: text('Key of a date field (type date, without a time).'),
  days_before: { type: 'integer', minimum: 0, maximum: 30, description: 'Days before the date; 0 is the day itself.' },
  person_field: text('Key of a field that holds one person, who is reminded. Give this or person.'),
  person: text('User id or full name of the one person to remind. Give this or person_field.'),
  stand_in: text('User id or full name of who is reminded when there is nobody else.'),
  skip_field: text('Optional: key of a single choice field. Give skip_value with it.'),
  skip_value: text('Optional: records with this value of skip_field are left out.'),
};
export const APP_REMINDER_REQUIRED = ['module_id', 'collection_key', 'date_field', 'days_before', 'stand_in'];
