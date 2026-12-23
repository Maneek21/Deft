import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  dateOrderOf, matchPriority, matchStatus, readDate, readTaskFile, TaskFileError, OWN_EXPORT_HEADERS, type TaskFileField,
} from '../src/lib/task-csv.js';

const bytes = (text: string) => new TextEncoder().encode(text);
const read = (text: string) => readTaskFile(bytes(text));
/** The columns as `header -> field`, those ignored left out. */
const mapped = (text: string) => {
  const file = read(text);
  return file.headers.flatMap((name, at) => (file.guess[at] ? [`${name} -> ${file.guess[at]}`] : []));
};
const cells = (text: string) => read(text).rows.map((row) => row.cells);

describe('reading the file', () => {
  test('UTF-8 with and without a byte order mark, and Windows-1252', () => {
    assert.deepEqual(cells('Title\nCafé €\n'), [['Café €']]);
    assert.deepEqual(read('\uFEFFTitle\nCafé\n').headers, ['Title']);
    const latin = new Uint8Array([...bytes('Title\nCaf'), 0xe9, 0x20, 0x80, 0x0a]);
    assert.deepEqual(readTaskFile(latin).rows[0]!.cells, ['Café €']);
  });

  test('comma, semicolon and tab, whatever the quoted text holds', () => {
    assert.deepEqual(cells('Title,Status\n"a;b;c;d",Done'), [['a;b;c;d', 'Done']]);
    assert.deepEqual(cells('Title;Status\n"a,b,c,d";Done'), [['a,b,c,d', 'Done']]);
    assert.deepEqual(cells('Title\tStatus\na, b, c\tDone'), [['a, b, c', 'Done']]);
  });

  test('each row has its line in the file, and blank rows are not rows', () => {
    const file = read('Title,Description\nOne,"a\nb"\n\n,\nTwo,c\n');
    assert.deepEqual(file.rows.map((row) => [row.line, row.cells[0]]), [[2, 'One'], [6, 'Two']]);
  });

  test('short rows are filled and long rows are cut to the header', () => {
    assert.deepEqual(cells('Title,Status\nOne\nTwo,Done,extra'), [['One', ''], ['Two', 'Done']]);
  });

  test('a plain list of titles keeps its commas, and a row that was cut says so', () => {
    assert.deepEqual(cells('Title\nBuy milk, eggs\nCall; then write'), [['Buy milk, eggs'], ['Call; then write']]);
    assert.deepEqual(read('Title,Status\nOne,Done\nTwo,Done,extra\nThree,Done,').rows.map((row) => row.cut), [false, true, false]);
  });

  test('a first line with a separator is a header, whatever its names are', () => {
    assert.deepEqual(read('Task,Name\nA-1,Write').headers, ['Task', 'Name']);
    assert.deepEqual(read('Card,Name\nA-1,Write').headers, ['Card', 'Name']);
    assert.deepEqual(read('Task;Name\nA-1;Write').headers, ['Task', 'Name']);
    assert.deepEqual(read('Task\tName\nA-1\tWrite').headers, ['Task', 'Name']);
    assert.deepEqual(read('\uFEFFTask,Name\nA-1,Write').rows[0]!.cells, ['A-1', 'Write']);
    assert.deepEqual(read('Title,\nWrite,').headers, ['Title']);
    const board = read('Summary,,,,\nThis week,,,,\nName,Person,Status,Date,Priority\nA,Ana,Done,2024-12-05,High');
    assert.deepEqual(board.headers, ['Name', 'Person', 'Status', 'Date', 'Priority']);
    assert.deepEqual(board.rows.map((row) => row.cells[0]), ['A']);
  });

  test('a cell that says null stays, except in a file with the columns of ClickUp', () => {
    assert.deepEqual(cells('Title,Description\nnull,null'), [['null', 'null']]);
    assert.deepEqual(cells('Task Name,Description\nnull,x'), [['null', 'x']]);
    assert.deepEqual(cells('Task Name,Task Content\nA,null\nnull,null'), [['A', '']]);
  });

  test('refuses what is not a CSV of tasks, with a reason a person can use', () => {
    const refused = (input: Uint8Array, code: string, words: RegExp) =>
      assert.throws(() => readTaskFile(input), (error: TaskFileError) => error instanceof TaskFileError && error.code === code && words.test(error.message));
    refused(bytes(''), 'FILE_EMPTY', /empty/i);
    refused(bytes('Title\n'), 'FILE_EMPTY', /no tasks/i);
    refused(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0]), 'FILE_UNREADABLE', /CSV/);
    refused(new Uint8Array([0xff, 0xfe, 0x54, 0x00]), 'FILE_UNREADABLE', /UTF-8/);
    refused(bytes('Title\nOne\n"never closed'), 'FILE_UNREADABLE', /line 2/);
    refused(bytes(`Title\n${'x\n'.repeat(1001)}`), 'FILE_TOO_LONG', /1,000/);
    refused(new Uint8Array(5 * 1024 * 1024 + 1).fill(65), 'FILE_TOO_LARGE', /5 MB/);
    assert.equal(readTaskFile(bytes(`Title\n${'x\n'.repeat(1000)}`)).rows.length, 1000);
  });
});

describe('guessing the columns', () => {
  test("Deft's own export needs no guess, and gets the guard before a formula taken off", () => {
    assert.equal(OWN_EXPORT_HEADERS.join(', '),
      'Key, Title, Description, Status, Priority, Assignee, Other assignees, Start date, Due date, Estimate, Labels, Project, Parent key, Created, Updated, Completed');
    const file = read(`${OWN_EXPORT_HEADERS.join(',')}\nA-1,'=SUM(A1),'-3 left,Done,P1,'@ana,,,,,'+plus,Site,,,,\nA-2,'quoted',,,,,,,,,,,,,,`);
    assert.equal(file.ownExport, true);
    const fields: Array<TaskFileField | null> = ['key', 'title', 'description', 'status', 'priority', 'assignee', 'other_assignees',
      'start_date', 'due_date', 'estimate', 'labels', null, 'parent_key', null, null, null];
    assert.deepEqual(file.guess, fields);
    assert.deepEqual([1, 2, 5, 10].map((at) => file.rows[0]!.cells[at]), ['=SUM(A1)', '-3 left', '@ana', '+plus']);
    assert.equal(file.rows[1]!.cells[1], "'quoted'");
    assert.equal(read("Title\n'=x").rows[0]!.cells[0], "'=x", 'only our own export has the guard');
  });

  test('Asana', () => {
    assert.deepEqual(mapped('Task ID,Created At,Completed At,Last Modified,Name,Section/Column,Assignee,Assignee Email,Start Date,Due Date,Tags,Notes,Projects,Parent task,Blocked By (Dependencies),Blocking (Dependencies)\n1,,,,A,Doing,,,,,,,,,,'),
      ['Task ID -> key', 'Name -> title', 'Section/Column -> status', 'Assignee -> assignee', 'Start Date -> start_date', 'Due Date -> due_date',
        'Tags -> labels', 'Notes -> description', 'Parent task -> parent_key']);
  });

  test('Trello', () => {
    assert.deepEqual(mapped('Card ID,Card Name,Card URL,Card Description,Labels,Members,Due Date,Attachment Count,Last Activity Date,List ID,List Name,Board ID,Board Name,Archived,Start Date,Due Complete\n1,A,,,,,,,,,To Do,,,,,'),
      ['Card ID -> key', 'Card Name -> title', 'Card Description -> description', 'Labels -> labels', 'Members -> assignee', 'Due Date -> due_date',
        'List Name -> status', 'Start Date -> start_date']);
  });

  test('Jira, with a column for every label', () => {
    assert.deepEqual(mapped('Summary,Issue key,Issue id,Issue Type,Status,Project key,Priority,Assignee,Assignee Id,Reporter,Created,Due date,Labels,Labels,Labels,Description,Original estimate,Custom field (Start date),Custom field (Story Points),Parent,Parent key,Parent summary\nA,X-1,1,Task,To Do,X,High,,,,,,a,b,,,3600,,,,,'),
      ['Summary -> title', 'Issue key -> key', 'Status -> status', 'Priority -> priority', 'Assignee -> assignee', 'Due date -> due_date',
        'Labels -> labels', 'Labels -> labels', 'Labels -> labels', 'Description -> description', 'Custom field (Start date) -> start_date',
        'Custom field (Story Points) -> estimate', 'Parent key -> parent_key']);
  });

  test('Linear', () => {
    assert.deepEqual(mapped('ID,Team,Title,Description,Status,Estimate,Priority,Project ID,Project,Creator,Assignee,Labels,Cycle Number,Created,Updated,Started,Completed,Canceled,Due Date,Parent issue\nE-1,E,A,,Todo,2,High,,,,,,,,,,,,,'),
      ['ID -> key', 'Title -> title', 'Description -> description', 'Status -> status', 'Estimate -> estimate', 'Priority -> priority',
        'Assignee -> assignee', 'Labels -> labels', 'Due Date -> due_date', 'Parent issue -> parent_key']);
  });

  test('ClickUp, whose empty cells say null', () => {
    const text = 'Task ID,Task Custom ID,Task Name,Task Content,Status,Date Created,Due Date,Due Date Text,Start Date,Start Date Text,Parent ID,Assignees,Tags,Priority,List Name,Time Estimated,Time Estimated Text\na1,null,A,null,Open,,1733356800000,,null,,null,[Ana,Bo],[x],1,L,null,2h';
    assert.deepEqual(mapped(text), ['Task ID -> key', 'Task Name -> title', 'Task Content -> description', 'Status -> status', 'Due Date -> due_date',
      'Start Date -> start_date', 'Parent ID -> parent_key', 'Assignees -> assignee', 'Tags -> labels', 'Priority -> priority', 'Time Estimated Text -> estimate']);
    assert.equal(cells(text)[0]![3], '');
  });

  test('monday.com, whose header follows the board name and comes back for each group', () => {
    const file = read('Launch,,,,\nThis week,,,,\nName,Person,Status,Date,Priority\nA,Ana,Working on it,2024-12-05,High\n,,,,\nNext week,,,,\nName,Person,Status,Date,Priority\nB,,Done,,Low');
    assert.deepEqual(file.headers, ['Name', 'Person', 'Status', 'Date', 'Priority']);
    assert.deepEqual(file.guess, ['title', 'assignee', 'status', 'due_date', 'priority']);
    assert.deepEqual(file.rows.map((row) => [row.line, row.cells[0]]), [[4, 'A'], [8, 'B']]);
    assert.deepEqual(read('Name,Timeline - Start,Timeline - End\nA,,').guess, ['title', 'start_date', 'due_date']);
  });

  test('monday.com, whose subitems have a header of their own', () => {
    const file = read('Launch,,,,\nName,Person,Status,Date\nA,Ana,Done,2024-12-05\nSubitems,Name,Owner,Status\n,Part of A,Ana,Done\nB,Bo,Done,');
    assert.deepEqual(file.rows.map((row) => [row.line, row.cells[0]]), [[3, 'A'], [5, ''], [6, 'B']]);
    assert.deepEqual(read('Name,Notes\nSubitems,Check the list').rows.map((row) => row.cells[0]), ['Subitems']);
  });

  test('a file nothing is known about keeps every column, unmatched', () => {
    const file = read('Foo,Bar\n1,2');
    assert.deepEqual(file.guess, [null, null]);
    assert.equal(file.rows.length, 1);
  });
});

describe('guessing the values', () => {
  test('statuses: the usual names of the six, and nothing by chance', () => {
    const all = Object.fromEntries(['To Do', 'Open', 'Selected for Development', 'in_progress', 'Working on it', 'DOING', 'Code Review', '✅ Done', 'Closed',
      'Canceled', "Won't do", 'Icebox', 'Waiting for client', 'Stuck', 'Undone', ''].map((value) => [value, matchStatus(value)]));
    assert.deepEqual(all, { 'To Do': 'todo', Open: 'todo', 'Selected for Development': 'todo', in_progress: 'in_progress', 'Working on it': 'in_progress', DOING: 'in_progress',
      'Code Review': 'in_review', '✅ Done': 'done', Closed: 'done', Canceled: 'cancelled', "Won't do": 'cancelled', Icebox: 'backlog',
      'Waiting for client': null, Stuck: null, Undone: null, '': null });
  });

  test('priorities', () => {
    assert.deepEqual(['P0', 'Urgent', 'Highest', '1', 'High', 'Medium', 'normal', 'No priority', '4', 'Lowest', 'purple'].map(matchPriority),
      ['p0', 'p0', 'p0', 'p0', 'p1', 'p2', 'p2', 'p2', 'p3', 'p3', null]);
  });

  test('dates: every usual form, read in the order that was chosen', () => {
    for (const [text, day] of Object.entries({
      '2024-12-05': '2024-12-05', '2024-12-05T23:30:00Z': '2024-12-05', '2024/12/05': '2024-12-05', '05.12.2024': '2024-12-05', '5 Dec 2024': '2024-12-05',
      'Dec 5, 2024': '2024-12-05', 'December 5th, 2024 at 4pm': '2024-12-05', '05/Dec/24 3:45 PM': '2024-12-05', 'Fri Dec 06 2024 10:30:00 GMT+0000 (GMT)': '2024-12-06',
      'Thursday, December 5th 2024': '2024-12-05', 1733356800000: '2024-12-05', '25/12/2024': '2024-12-25',
    })) assert.equal(readDate(text, 'dmy'), day, text);
    assert.equal(readDate('03/04/2024', 'dmy'), '2024-04-03');
    assert.equal(readDate('03/04/24', 'mdy'), '2024-03-04');
    for (const text of ['soon', '2024-02-30', '31/31/2024', '25/12/2024x', '12', '99999-01-01', '0001-01-01']) assert.equal(readDate(text, 'mdy'), null, text);
  });

  test('day and month: settled by a date that reads only one way, else to be asked', () => {
    assert.deepEqual(dateOrderOf(['03/04/2024', '25/04/2024']), { order: 'dmy', example: null });
    assert.deepEqual(dateOrderOf(['03/04/2024', '04/25/2024']), { order: 'mdy', example: null });
    assert.deepEqual(dateOrderOf(['2024-03-04', '05/05/2024', '03.04.2024']), { order: 'dmy', example: null });
    assert.deepEqual(dateOrderOf(['', '03/04/2024']), { order: null, example: '03/04/2024' });
    assert.deepEqual(dateOrderOf(['25/04/2024', '04/25/2024', '03/04/2024']), { order: null, example: '03/04/2024' });
  });

  test('day and month: a weekday in front is no obstacle, and what is no day or month settles nothing', () => {
    assert.deepEqual(dateOrderOf(['Fri, 25/04/2024', '03/04/2024']), { order: 'dmy', example: null });
    assert.deepEqual(dateOrderOf(['Wednesday 03/04/2024']), { order: null, example: '03/04/2024' });
    assert.deepEqual(dateOrderOf(['45/04/2024', '03/04/2024']), { order: null, example: '03/04/2024' });
    assert.deepEqual(dateOrderOf(['04/32/2024', '03/04/2024']), { order: null, example: '03/04/2024' });
    assert.deepEqual(dateOrderOf(['00/04/2024', '04/00/2024']), { order: 'dmy', example: null });
  });
});
