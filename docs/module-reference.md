# App file reference

An App file (`deft.module.json`) describes record types, fields and views. It runs no code. For installation and editing, see [Build your first app](tutorials/first-module.md). For an App package with a runtime, see the [connected App author guide](connected-app-author-guide.md).

## Example of a filter for invoices over 5,000

Save this complete file as `deft.module.json`. The **Over 5,000** filter compares a number. The search result shows the invoice number as its title and the vendor as its subtitle.

```json
{
  "schema_version": "1",
  "id": "community.example.invoices",
  "slug": "invoices",
  "version": "1.0.0",
  "name": "Invoices",
  "collections": [
    {
      "key": "invoices",
      "name": "Invoices",
      "fields": [
        { "key": "invoice_number", "label": "Invoice number", "type": "text", "required": true },
        { "key": "vendor", "label": "Vendor", "type": "text" },
        { "key": "amount", "label": "Amount", "type": "number" }
      ],
      "search": {
        "title_field": "invoice_number",
        "subtitle_fields": ["vendor"],
        "fields": ["invoice_number", "vendor"]
      },
      "views": [
        {
          "key": "all",
          "name": "All invoices",
          "type": "table",
          "fields": ["invoice_number", "vendor", "amount"],
          "quick_filters": [
            {
              "key": "large",
              "name": "Over 5,000",
              "filters": [{ "field": "amount", "operator": "gt", "value": 5000 }]
            }
          ]
        }
      ]
    }
  ],
  "navigation": { "default_collection": "invoices", "default_view": "all" }
}
```

From the Deft source folder, run `pnpm module:check <folder>` with the folder containing the file. This command and the [editor schema](schemas/deft.module.v1.schema.json) cover version 1. Use **Check** in the App editor to try an edit against the file rules and the records you have. An editor schema alone cannot check that references resolve or that a filter matches its field.

## File and collection keys

Use a JSON object with only the properties listed here; Deft refuses any other. JSON has no comments and no comma after the last item. The UTF-8 file and the parsed manifest with defaults must each fit in 128 KiB. Record data with defaults has a separate 256 KiB limit.

| Property | Rule |
| --- | --- |
| `schema_version` | String `"1"` for ordinary Apps. Version `"2"` adds `resource_ref` as described below. |
| `id` | Reverse DNS, 3–128 characters. Use at least two dot-separated parts, each following the slug pattern. Deft reserves `com.deft`, `io.deft` and all IDs beginning with `com.deft.` or `io.deft.`. |
| `slug` | Up to 48 characters. Start with a lowercase ASCII letter, then use lowercase letters and digits with single hyphens between words. Bundled slugs such as `contacts` are reserved. No other installed App may have the same `id` or `slug`, even one that is turned off. |
| `version` | Strict semantic version with three numbers, such as `1.0.0`, up to 64 characters. For an upload update, increase it and keep `id` and `slug` unchanged. |
| `name` | Display name. All names and labels use 1–80 characters, descriptions 1–500. Use trimmed, single-line plain text without angle brackets, control characters, bidirectional controls or invisible characters. Some emoji contain an invisible one. |
| `collections` | 1–8 record types with unique keys. Each needs `key`, `name` and 1–64 `fields`. Optional properties are `singular_name`, `description`, `search`, `views` and `latest_related`. |
| `description`, `icon` | Optional. The icon follows the slug pattern and length limit. Deft draws `book`, `boxes`, `briefcase`, `calendar`, `contact`, `database`, `folder`, `package`, `table` and `users`; any other name shows the `boxes` icon. |
| `navigation` | Optional. Set `default_collection` to a collection key. If supplied, `default_view` must belong to that collection. |
| `$schema` | Optional top-level editor hint. Deft ignores a string of up to 2,048 characters when validating and computing the digest. |

Keys and select option values follow the slug pattern with underscores in place of hyphens, up to 48 characters. They start with a letter, so a rating needs a value such as `five` or `stars_5`, not `5`. Refer to keys and option values by their exact spelling. Labels are for display.

Field keys must be unique within their collection. Deft reserves `__proto__`, `constructor`, `prototype`, `id`, `org_id`, `module_id`, `installation_id`, `collection_key`, `revision`, `created_at`, `updated_at` and `archived_at`.

## Fields and defaults

Every field needs `key`, `label` and `type`. A field can have a `description`. The boolean `required` defaults to `false`. For the types in this table, an optional `default` supplies the value when a record omits the field. The default must itself be a valid value for the field. It fills only a missing value, not a stored empty text. An empty default does not help a required text: Deft refuses the record.

| Type | Value |
| --- | --- |
| `text`, `long_text` | Strings up to 10,000 and 100,000 characters respectively. Required text must be nonempty on the record. |
| `email`, `url` | Email address up to 320 characters, with a dot after the `@`, or absolute HTTP(S) URL up to 2,048. |
| `date` | Real calendar date in `YYYY-MM-DD` form, years 0001–9999. It is a plain day without a time or zone, the same for everyone. Use `datetime` for a moment. |
| `datetime` | Date and time with a zone, e.g. `2026-08-17T09:30:00+05:30` or `2026-08-17T04:00Z`. Seconds are optional and can include 1–9 fractional digits. Offsets extend to ±14:00. |
| `number`, `boolean` | Finite JSON number or JSON boolean, respectively. A boolean left empty is neither true nor false, so give it a `default`. |
| `single_select`, `multi_select` | Declare 1–50 `options`, each with a unique `value` and a `label`. Use one declared value for single select or an array of distinct declared values for multi-select. |

### Members, tags and links

These four types do not accept `default`. For `member`, `relation` and `resource_ref`, `multiple` defaults to `false`. Set it to `true` for up to 100 links or member IDs.

- `member` holds one member ID or an array of distinct IDs. IDs start with a letter or digit and may also contain underscores and hyphens.
- `tags` holds up to 50 distinct, nonblank strings of up to 80 characters each.
- `relation` needs a `target_collection` declared in this file. See [Vendor pilot](examples/vendor-pilot/deft.module.json) for a service linked to its vendor.
- `resource_ref` (version 2 only) needs a `target` with `module_id` and `resource_type`. For this App's own ID, the type must be a declared collection key. The only `display` value is `"label"`, the default. See the [campaigns example](../examples/resource-participation-campaigns-app/modules/resource-campaigns/deft.module.json). Declaring a target grants no access: a person or agent sees what a link leads to only if they could open that record themselves. An agent needs read access in both Apps. The page of the linked record lists what links to it from other Apps.

Both link types must stay optional. Manage links separately from record data.

A list shows only the name of a linked record. Its search also finds a record by the title of a record it links to in the same App. Filters, sorting and groups cannot use a link. If a list needs more of it, such as its status, give the record a field of its own.

## Search

For each collection with `search`, choose a `title_field` that is required or has a default. List 1–16 distinct keys in `search.fields` and optionally up to 3 distinct keys in `subtitle_fields`. Use only fields declared in the collection. Every type except `member`, `relation` and `resource_ref` is allowed. Search finds a choice by its label.

**Include the title and every subtitle in `search.fields`.** For example, removing `vendor` from that list above gives `Search fields must include subtitle field: vendor` even though the table still displays it.

Without `search`, a record is named by its first `text` field with the key or label `title` or `name`, otherwise by its first field, and search finds it by that name and the titles of its links only.

## Views and quick filters

A collection can have up to 8 views. Each needs a unique `key`, a `name`, a `type` and a `fields` list of 1–32 distinct field keys from that collection, links included.

- `table`, `form` and `detail` need no other properties. Deft uses the first `form` and the first `detail` view of a collection. A form also asks for required fields that it does not list.
- `board` needs `group_by` pointing to a `single_select`, `member` or `tags` field. An optional `summary` adds up a number per column and unit: `"summary": { "value_field": "amount", "unit_field": "currency" }`. Its `value_field` must be a `number`, and both its `unit_field` and the board's `group_by` a `single_select`.
- `timeline` needs `start_field` and optionally `end_field`. Each must point to a `date` or `datetime` field. Until a person chooses an order, the list stands by `start_field`, the earliest first and records without a date last.

A view can declare up to 8 `quick_filters`, each with a unique `key`, a `name` and 1–16 entries in `filters`. Each entry needs `field`, `operator` and `value`. A record must match every entry. Choose a field in the collection other than `relation` or `resource_ref`.

| Operator | Accepted field and value |
| --- | --- |
| `eq`, `neq` | Any eligible field. Supply a valid field value, including an array for an array field, which matches only the same values in the same order. **A record without a value matches neither:** “status is not done” leaves out records without a status. Make the field required with a `default` to include them. A stored empty text or empty list is a value, so `neq` finds it. |
| `gt`, `gte`, `lt`, `lte` | `number`, `date` or `datetime` with a matching value. For the invoice example, use `gte` to include exactly 5,000. |
| `contains` | String for `text`, `long_text`, `email` or `url`. For `multi_select`, `tags` or a multiple `member`, supply one valid element. |
| `in` | Array of up to 100 strings for any eligible field except `number` and `boolean`. Use valid individual values. Tags and multiple members retain their array limits and uniqueness rules. |
| `is_empty` | Any eligible field. Supply `true` for empty or `false` for nonempty. |
| `date_relative` | `date` only. Use `"past"`, `"today"`, `"next_7_days"` or `"next_30_days"`. The last two count today: today and the 6 days after, or today and the 29 days after. The day is that of the person who looks. |

`next_30_days` is newer than the other three. A Deft server from before it refuses the whole file, so leave it out of an app that older servers should install. Contacts does not use it for that reason. Three of the starters do: Client work, Event planner and Vendor tracker. Anyone can still pick **Next 30 days** in the filter of a list and keep it in a saved view.

## Latest related records

A collection can declare up to 4 `latest_related` summaries. Each needs a unique `key`, a `label` and the following references. A `description` is optional.

- `source_collection` names the collection to look in.
- Its `relation_field` must link directly back to the collection showing the summary using `relation`. Its `date_field` must be a `date` or `datetime`. The summary shows the newest record up to now and never one with a future date, so use a view for the next deadline.
- Optional `where` accepts up to 4 conditions. Each names a `field` of type `single_select` on the source and lists 1–100 declared option values in `values`. A record must match them all: `"where": [{ "field": "status", "values": ["done"] }]`.

See [Contacts](../modules/bundled/contacts/deft.module.json) for summaries of linked activities and a board that totals deals by currency.

## Change an App that has records

An update keeps every record, or Deft refuses it and names what does not fit. Archived records count too. **Check** in the App editor tells you before you save.

- **Remove a field, a choice or a record type:** Deft never deletes its values for you. First clear the field, choose another option or remove the links in every record that uses it, then update. A record type can go only when it never held a record, because an archived record still counts. A `resource_ref` field that ever held a link stays.
- **Make a field required:** fill it in every record first, or give it a `default`. An update writes a new default into every record that has no value.
- **Change a type, a link's target or `multiple`:** every stored value and link must still fit. A `member` field that has values can't switch between one and `multiple`.
- **Name records by another field:** without `search`, no record that has a name may end up without one. A changed label counts: a `text` field newly labelled `Title` or `Name` can become the title. Deft does not check this when the old or the new file has `search` for that record type.
- **Rename:** change the `label` or `name` freely. A changed `key` or option `value` is a removal and an addition.
- **Saved views:** a field or choice that someone's saved view uses can't be removed until that view is changed or deleted.
