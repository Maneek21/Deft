# An agent works in the nine starter apps: a trial by hand

Date: 28 December 2026 (workspace time zone Asia/Kolkata; the server's clock still said 27 December, UTC).
Code: branch `claude/apps-page` at `2ee78376b`. It had moved on from `2c882fe3e`, so the newest was used.
No code of Deft was changed. Line numbers are those of `2ee78376b`.

## How it was done

- Postgres from the image that CI pins, `db:push-full`, `db:seed`, then the API from source.
- One workspace: an owner (Maya), three members (Priya, Tom, Noor), a guest (Gil). All nine starters were installed with their sample records by the page's own function (`installAppTemplate`), through the page's own routes.
- 60 more records each in Vendor tracker, Hiring pipeline and Content calendar: dates from about two weeks back to some weeks ahead, owners from the four people or nobody, empty fields, finished records, two records of the same name, 3 or 4 archived. In five other apps some sample records were given a person.
- Agent employee "Otto", made with the values the Connect an agent page sends (Claude Code, conservative, 50 actions a day), and every app set to "Read and write" under Defty and agents.
- All questions were asked through `/api/mcp/v1` with the agent's key. Then each answer was compared with SQL that was written separately.

What limits the result: the one who asked had also made the records and had read parts of the code before asking. The answers were chosen from the tools' descriptions, but a stranger would make more wrong turns. The section "Inputs that look right and are not" tries those turns on purpose. No language model was run in a loop by a separate client.

## Result in short

| | right |
|---|---|
| Agent's key, 27 questions of the starters | 27 of 27 |
| Agent's key, 18 questions of our own | 18 of 18 |
| A person's key with `read:modules` only, the same 45 | 45 of 45 (the 5 about a colleague's first name need another way, see below) |
| Changes asked for, once the key could write | 3 of 3 (one new record, one status and date, one person and link) |
| Changes with the key as the page makes it | 0 of 3 |

The 45 answers took 66 calls. Not counted: what a fresh conversation needs first, `platform_context` (today, time zone, people, apps; 9,791 characters) and `module_schema_get` once per app (12,067 to 23,407 characters). So a one-query question costs 3 calls from cold. The tool list itself is 69 tools and 65,387 characters for the agent, 9 tools and 7,687 characters for the person's small key.

## The questions, app by app

"query" is `module_record_query`, "search" is `module_record_search`, "incoming" is `module_record_incoming`. Size is the text of the answers in characters. "Own" marks our own questions. In the small apps the page size was set to 2, 3 or 4 on purpose, so that the counting question had to follow a cursor. In the three big apps it was the default, 25.

### Vendor tracker (62 vendors)

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| Which renewal dates have passed? | query | 12,245 | 10, the oldest Oak Desk Rental, 8 Dec | right |
| What renews or must be cancelled in the next 7 days? | query x2 | 10,616 | 6 renew, 3 must be cancelled; Design tool is in both | right |
| What has no renewal date or no owner? | query x2 | 21,486 | 7 without a date, 12 without an owner, 2 are in both | right |
| Own: what do we pay a year for active and on hold, per currency? | query x2 | 51,511 | 43 vendors: GBP 67,200, USD 23,640, EUR 21,540; Tax Adviser has no cost | right, added up by the agent |
| Own: which of Priya's vendors renew this week? | query x3 | 2,732 | none; the next is Pixel Proofing, 12 Jan | right; first call refused (`contains` on a person) |

### Hiring pipeline (61 candidates)

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| Who waits for a next step that is late? | query | 17,760 | 14, the oldest Leo Petrov and Ivan Petrov, 16 Dec | right |
| Who do we talk to in the next 7 days? | query | 10,263 | 8, from Yusuf Demir today to three on 2 Jan | right |
| Who has no next step or no owner? | query x2 | 25,646 | 12 without a step, 10 without an owner | right |
| Own: how many candidates per stage and per role? | query x3 | 76,252 | applied 19, phone screen 15, interview 9, offer 3, hired 7, declined 8; designer 30, manager 20, no role 11 | right, counted by the agent |
| Own: what is late for Tom? | query | 3,946 | Mina Shah, Nora Rossi, Chloe Park | right |

### Content calendar (63 pieces)

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| What should be out by now but is not? | query | 5,064 | 4, the oldest from 13 Dec | right |
| What goes out in the next 7 days? | query | 11,035 | 9 | right |
| What has no date or no author? | query x2 | 26,025 | 6 without a date, 16 without an author | right |
| Own: how many pieces per status and channel? | query x3 | 78,721 | idea 13, drafting 10, review 8, changes 4, scheduled 11, published 17; 2 have no channel | right, counted by the agent |
| Own: what must Noor still finish by the end of this week? | query | 5,128 | 4, one of them late since 13 Dec | right |

### Client work

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| Which client answers are late? | query | 1,286 | New menu layout, Corner bakery, Ines M. | right |
| Which invoices should be paid by now? | query | 2,583 | HL-102 (EUR 1,200), HL-103 (GBP 2,720, in dispute) | right |
| Which retainers renew in the next 30 days? | query | 1,288 | Bakery photos and social posts, GBP 1,800 a month | right |
| Own: how much is still open, per currency? | query x2 | 5,009 | GBP 6,920, EUR 1,200, 4 invoices | right |
| Own: what waits for Ines, and is it late? | query | 2,486 | New menu layout (late), Shop front sign (31 Dec) | right |

### Customer feedback

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| Who still waits for an answer we promised by now? | query | 1,507 | Ines M., the report is too long; Tom answers | right |
| What came in that nobody has looked at? | query | 2,559 | 2, three days and one day old | right |
| Which problems in the last 14 days? | query | 2,771 | 2, both under "Reports are hard to read" | right |
| Own: how many notes per theme and kind? | query x2 | 8,047 | Reports 3 (2 problems, 1 wish), Slow replies 1, One place for files 1, no theme 1 | right |
| Own: what did Karl say that is still open, and is an answer late? | query | 2,828 | 2 notes, none late (1 and 3 Jan) | right |

### Equipment

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| Who should have brought something back? | query | 1,178 | Noor H., Camera 1, 3 days late | right |
| Which items need a check this week or are late? | query | 2,026 | Drone (22 Dec, late), Projector (2 Jan) | right |
| What is free to take? | query | 1,057 | Projector, its check is not late | right |
| Own: how many handovers per state and per item? | query x2 | 6,931 | out 3, back 1, back damaged 1, not back 1; Camera 1 twice | right |
| Own: what did Tom take, and is anything late? | query | 2,431 | Camera 1 and Drone, both back, the Drone damaged | right |

### Shoot planner

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| What is still missing for the next shoot day? | query x2 | 5,586 | 30 Dec: Rain cover (Priya), Hand model (Tom), Overhead camera arm (Priya) | right |
| Which shots should be filmed by now? | query | 1,486 | Pouring the first cup, 27 Dec | right |
| Which must-have shots have no shoot day? | query | 1,453 | Toast at sunset | right |
| Own: how many needs per kind and status? | query x2 | 7,970 | gear: 2 missing, 1 asked, 1 in dispute; people: 1 missing, 1 ready | right |
| Own: what must Priya still get this week? | query | 2,666 | Rain cover, Overhead camera arm | right |

### Event planner

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| Which vendor is late with something? | query | 1,291 | Sound and light crew, Power plan for the stage, 25 Dec | right |
| Which speakers should have answered? | query | 1,242 | Marlon K. | right |
| Who is coming and needs something special? | query x2 | 4,512 | Ines T. (ramp), Dev P. (no nuts) | right |
| Own: what do the vendors cost, per event and currency? | query x3 | 6,222 | open day EUR 2,990 agreed, photographer has no price; team days GBP 3,200 asked | right |
| Own: when is Ines on? | search, incoming | 2,530 | 9 Jan, 09:45, Main hall | right, but Deft said `04:15:00.000Z` |

### User interviews

| Question | Calls | Size | Answer | Right? |
|---|---|---|---|---|
| Which interviews do we still have to write up? | query | 1,372 | Why Priya left, 6 days ago | right |
| Who are we talking to in the next 7 days? | query | 1,462 | Lucas E., 31 Dec, Noor asks | right |
| Who has not answered for more than a week? | query | 1,109 | Mei C., asked 17 Dec | right |
| Own: which claims have two interviews behind them? | query x2 | 5,606 | 1 of 4: people bring in their own list first | right |
| Own: what must Noor hold or write up by the end of this week? | query | 2,748 | Why Priya left, Lucas brings in his first file | right |

## Inputs that look right and are not

| What was asked | What came back | Does it say so? |
|---|---|---|
| owner `eq` "Priya" | 0 records; she has 9 vendors | no |
| source `neq` "referral" | 44 of the 52 that are not a referral; the 8 with no source are left out | no |
| owner `neq` Priya | 39 of 53; the 14 without an owner are left out | no |
| sort by next step, `desc`, first 3 | three candidates with no next step at all | no |
| pages of 25 while a colleague edits a record on page 2 | 62 rows, but only 61 different ones: the edited record never came and another came twice | no |
| `today` one day early (the UTC date) | the late list of the day before | no, but `platform_context` gives the right day |
| owner `eq` "Priya Nair" | refused: "Member IDs must be unique valid identifiers within the field limit" | yes, not helpful |
| status `eq` "On hold" | refused: "Must match a declared option value" | yes, does not name the values |
| `starts_at` from a plain date | refused: "Must be an ISO 8601 datetime with a timezone" | yes, helpful |
| `this_week`, `last_14_days`, `between` | refused, with the list of what is allowed | yes, helpful |
| role is empty, or role is Product designer | refused: "Reference fields must be queried through the relation endpoint" | yes, but no tool has that name |

## Changing something

The first try, with the key from the Connect an agent page, was refused three times: "Missing MCP scope: write:modules". After a new key was issued through the API with `mcp_resource_scopes: ["write:modules"]` all three went through.

| Asked | Call | Needed an approval | Result |
|---|---|---|---|
| "Lina Vogt, a referral, for the designer role. Noor looks after her, call her on Friday." | create, with the role link | yes | right: applied, Noor, 1 Jan, linked to Product designer |
| "Put Kestrel Security on hold, renews on 15 January." | update of two fields | yes | right |
| "Priya writes 'How we a calmer checkout', it belongs to Meet the studio." | update, with a person and a link | yes | right; the link took the place of the earlier campaign |

- With trust level Conservative every change waits for a person. With Standard the update of a sign-off ran at once and an archive still waited, as the tool's text says.
- The card for the update of the content piece said, word for word: "Otto wants to change a record", "author 0c7991ec-…", "Record not named here, see Details", "campaign id not named here, see Details", "Expected revision 1", "Proposed by Otto, asked by Maya Lind". It names neither the app, nor the record, nor the person, nor the old value. Maya had not asked for anything. Details adds ids only.
- The card for the new record names the app and the candidate, but shows the owner as an id and the role as raw JSON.

Refusals, and whether an agent can mend the next call from them:

| Tried | Refusal | Enough? |
|---|---|---|
| status "paused" | "Must match a declared option value", field `status` | half: right field, no list of values |
| date "15 January 2027" | "Must be a real calendar date in YYYY-MM-DD format" | yes |
| owner "Priya" | "names someone who isn't in this workspace" | misleading: she is there, an id is wanted |
| owner is the guest | "names Gil Arnaud, who is a guest. Guests can't be chosen here." | yes |
| cost "1200 GBP" | "Must be a finite number" | yes |
| field `renewal_date` | "This field is not in the app" | half: does not name the nearest or the existing fields |
| status `null` | "Invalid input" | no: `unset_fields` is not mentioned |
| link given in `data` | "Relations must be managed through the relation endpoint, not record data" | misleading: the input `relations` of the same tool does it |
| old manifest digest | "The app changed", with the current digest | yes |
| record changed before the call | "The record changed since it was read", with the current revision | yes: read again, send again |
| record changed while the proposal waited | the person who approves reads the reason, the proposal expires, the record keeps the colleague's change | the agent hears nothing |

## The person's own key and the key without apps

- `read:modules` alone is enough for the 40 questions that name no colleague. For the 5 that do, `member_list`, `platform_context` and `resolve_member` need `read:workspace`. The way round: read the list without the person filter and look at the name labels. That worked 5 of 5 times, but Priya's vendors then cost 54,635 characters. The key also has no tool that says which day it is.
- Keys without `read:modules` (a member's, a task-only one, a guest's) and a guest's key with `read:modules`: every app tool refused, also for ids that do not exist, in the same words. Search, fetch, the linked task, inbox and the approval list gave no name, no count and no app.
- One thing came through. `activity_query` shows a person's whole MCP log to any of their keys with `read:workspace`. A key that may not read apps therefore got record ids, and one task link with both ids, that another key of the same person had used. No record names, values or numbers of records. A guest's key showed only the guest's own refused calls.
- An agent whose app is set to "No access" is told "Agent access is not turned on for this app" for a record that exists and "Record not found" for one that does not. So it can test whether an id exists. Names and counts stay hidden.

## What stood in the way, the most costly first

1. **The key from the page cannot write, whatever the app's setting says.** "Read and write" on the app is not enough, the key also needs `write:modules`, and no page offers it for an agent. A new key from the Developer page does not have it either, and takes it away from an agent that had it (read in the code, not tried). The tool list still shows the write tools.
   Place: `apps/web/src/app/(app)/settings/agent-employees/create/page.tsx:242`, `apps/web/src/app/(app)/settings/agent-employees/[id]/developer/page.tsx:325`; the refusal is `apps/api/src/lib/module-access-policy.ts:47`.
   Mend: a third box "Can change app records" beside the two document boxes, which sends `write:modules`, on both pages. Until then, name the missing right in `docs/modules-and-apps.md:43`.

2. **An update card does not say what it is about.** A person approves blind.
   Place: `apps/api/src/lib/approval-review-facts.ts:317` handles create and bulk create, not update and archive; the words are `apps/web/src/lib/approval-content.ts:104`; "asked by" comes from `apps/api/src/lib/approval-review-facts.ts:418`.
   Mend: for `module_record_update` and `module_record_archive`, look up the record's title and app as the target, and turn ids of people and linked records into names. Leave out "asked by" when no message asked.

3. **No tool counts or adds up.** "How many per stage" took three calls and 76,252 characters for six numbers, and the adding is left to the model. The app's own page has the sums.
   Place: `summarizeModuleRecords`, `apps/api/src/lib/module-service.ts:4362`, is reached only by `apps/api/src/routes/modules.ts:413`; it is not in `packages/shared/src/modules.ts:1519`.
   Mend: a read tool `module_record_summary` on that function, with count as well as sum. Smaller still: a `total` in the answer of `module_record_query`.

4. **A filter with a first name answers "none".** The most dangerous answer of the trial, because it looks finished.
   Place: `packages/shared/src/modules.ts:1190` accepts any single word as an id, used by `apps/api/src/lib/module-service.ts:4109`; the description, `apps/api/src/lib/module-tool-descriptions.ts:12`, does not say how to filter by a person.
   Mend: refuse an id that is no member ("Priya is not a member id; take it from member_list"), and add one sentence to the description: "A person field takes a member id with eq or in."

5. **The agent does not learn how its proposal ended.** After a rejection or an expiry, `poll_pending_work` and `fetch_unread` are empty, though `request_human_approval` says to poll there. Sending the same call with the same key again made a new proposal of the change that a person had just refused.
   Place: `apps/api/src/lib/mcp-tools/modules.ts:339` looks only for pending and approved proposals; `apps/api/src/lib/mcp-tools/cooperative.ts:604` lists only pending ones. For agents of the kinds Claude Code and Codex (`apps/api/src/lib/agent-personal-program.ts:24`) `apps/api/src/lib/agent-personal-work.ts:186` hides even the pending ones; an agent of another kind saw them.
   Mend: include `rejected` and `expired` at line 339 and answer with the state and the reason. Say in the "queued" answer (`apps/api/src/lib/agent-approval.ts:346`) that the same call with the same key tells how it ended.

6. **Paging can lose a record.** The cursor is a row number and the order is "last changed first", so an edit between two pages moves rows across the border.
   Place: `apps/api/src/lib/module-service.ts:725`, `4415`, `4551`.
   Mend: when no order is asked for, sort by `created_at` and id. Better: a cursor that holds the last value and id.

7. **"Is not" leaves out empty fields.**
   Place: `apps/api/src/lib/module-service.ts:4270` (`NOT (a = b)` is unknown for an empty field).
   Mend: `IS DISTINCT FROM`, or one sentence in the description. The first changes what saved lists show, so check those.

8. **Too much text for each record.** About 1,200 characters a record, of which the installation id, module id, digest, both ids and the time stamps are the same or not needed in a list. `module_schema_get` sends the views (up to 11,599 characters) and the same 2,526 characters of input rules that the tool list already holds.
   Place: `apps/api/src/lib/module-service.ts:633`, `1968`.
   Mend: say installation, module, collection and digest once for each page; leave `operation_contracts` out of the schema answer. Keep the quick filters: they were the best help of all, see below.

9. **Links cannot be filtered, and the refusal names no tool.** "Open candidates without a role" needs all 47 open candidates (58,339 characters). `module_record_incoming` has no filter, so "who is late for the designer role" is 39,580 characters for 7 people.
   Place: `apps/api/src/lib/module-service.ts:4098`, `packages/shared/src/modules.ts:256`.
   Mend: allow `is_empty` and `eq` with a record id on link fields. At once: write "use module_record_incoming" in the refusal.

10. **Empty dates come first when the order is descending.** Place: `apps/api/src/lib/module-service.ts:4415`. Mend: `NULLS LAST` in both directions.

11. **Times come in UTC without a word.** "Run of the day" said 04:15 for a talk at 09:45. An agent must know to join it with `time_zone` from another tool, and the person's small key does not have that tool.
    Place: `apps/api/src/lib/module-tool-descriptions.ts:12`. Mend: "Times are in UTC; tell people the workspace's local time", and give the time zone and today's date in the answer of `module_list`.

12. **Refusals that stop half-way.** Options are not listed (`packages/shared/src/modules.ts:1159`), `null` does not point to `unset_fields`, a link in `data` points to an "endpoint". Mend: list up to 12 option values; name the input that does the job.

13. **A key without apps sees record ids in the log.** Place: `apps/api/src/lib/mcp-tools/human/domains/triage.ts:253`. Mend: drop `target_id` and `mutation_result` of `module_*` calls when the key lacks `read:modules`. For the test on ids: `apps/api/src/lib/module-access-policy.ts:68` could answer "Record not found" for a single record.

## What worked well

- The quick filters in the schema ("Late", "Next 7 days", "Nobody has it") are nearly the starters' questions, so the right filter could be copied; `date_relative` with `today` kept the day right across the UTC border.
- Links and people come back with their names, so only 3 of the 45 answers needed a look into a second record type.
- Writing is safe: a wrong value, an old digest and an old revision were all refused before anybody was asked, and sending an approved call again did not write twice.
