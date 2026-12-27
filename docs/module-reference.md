# App file reference

An App file (`deft.module.json`) describes record types, fields and views. It runs no code. For installation and editing, see [Build your first app](tutorials/first-module.md). For an App package with a runtime, see the [connected App author guide](connected-app-author-guide.md).

## Example of a filter for invoices over 5,000

Save this complete file as `deft.module.json`. The **Over 5,000** filter compares a number. The search result shows the invoice number as its title and the supplier as its subtitle.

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
        { "key": "supplier", "label": "Supplier", "type": "text" },
        { "key": "amount", "label": "Amount", "type": "number" }
      ],
      "search": {
        "title_field": "invoice_number",
        "subtitle_fields": ["supplier"],
        "fields": ["invoice_number", "supplier"]
      },
      "views": [
        {
          "key": "all",
          "name": "All invoices",
          "type": "table",
          "fields": ["invoice_number", "supplier", "amount"],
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

From the Deft source folder, run `pnpm module:check <folder>` with the folder containing the file. This command and the [editor schema](schemas/deft.module.v1.schema.json) cover version 1. Use **Check** in the App editor to validate edits. An editor schema alone cannot check that references resolve or that a filter matches its field.

## File and collection keys

Use a JSON object with only the properties listed here. The UTF-8 file and the parsed manifest with defaults must each fit in 128 KiB. Record data with defaults has a separate 256 KiB limit.

| Property | Rule |
| --- | --- |
| `schema_version` | String `"1"` for ordinary Apps. Version `"2"` adds `resource_ref` as described below. |
| `id` | Reverse DNS, 3–128 characters. Use at least two dot-separated parts, each following the slug pattern. Deft reserves `com.deft`, `io.deft` and all IDs beginning with `com.deft.` or `io.deft.`. |
| `slug` | Up to 48 characters. Start with a lowercase ASCII letter, then use lowercase letters and digits with single hyphens between words. Bundled slugs such as `contacts` are reserved. |
| `version` | Strict semantic version, up to 64 characters. For an upload update, increase it and keep `id` and `slug` unchanged. |
| `name` | Display name. All names and labels use 1–80 characters, descriptions 1–500. Use trimmed, single-line plain text without angle brackets, control characters or bidirectional controls. |
| `collections` | 1–8 record types with unique keys. Each needs `key`, `name` and 1–64 `fields`. Optional properties are `singular_name`, `description`, `search`, `views` and `latest_related`. |
| `description`, `icon` | Optional. The icon follows the slug pattern and length limit. |
| `navigation` | Optional. Set `default_collection` to a collection key. If supplied, `default_view` must belong to that collection. |
| `$schema` | Optional top-level editor hint. Deft ignores a string of up to 2,048 characters when validating and computing the digest. |

Keys and select option values follow the slug pattern with underscores in place of hyphens, up to 48 characters. Refer to keys and option values by their exact spelling. Labels are for display.

Field keys must be unique within their collection. Deft reserves `__proto__`, `constructor`, `prototype`, `id`, `org_id`, `module_id`, `installation_id`, `collection_key`, `revision`, `created_at`, `updated_at` and `archived_at`.

## Fields and defaults

Every field needs `key`, `label` and `type`. A field can have a `description`. The boolean `required` defaults to `false`. For the types in this table, an optional `default` supplies the value when a record omits the field.

| Type | Value |
| --- | --- |
| `text`, `long_text` | Strings up to 10,000 and 100,000 characters respectively. Required text must be nonempty on the record. |
| `email`, `url` | Email address up to 320 characters or absolute HTTP(S) URL up to 2,048. |
| `date` | Real calendar date in `YYYY-MM-DD` form, years 0001–9999. |
| `datetime` | Date and time with a zone, e.g. `2026-08-17T09:30:00+05:30` or `2026-08-17T04:00Z`. Seconds are optional and can include 1–9 fractional digits. Offsets extend to ±14:00. |
| `number`, `boolean` | Finite JSON number or JSON boolean, respectively. |
| `single_select`, `multi_select` | Declare 1–50 `options`, each with a unique `value` and a `label`. Use one declared value for single select or an array of distinct declared values for multi-select. |

### Members, tags and links

These four types do not accept `default`. For `member`, `relation` and `resource_ref`, `multiple` defaults to `false`. Set it to `true` for up to 100 links or member IDs.

- `member` holds one member ID or an array of distinct IDs. IDs start with a letter or digit and may also contain underscores and hyphens.
- `tags` holds up to 50 distinct, nonblank strings of up to 80 characters each.
- `relation` needs a `target_collection` declared in this file. See [Vendor pilot](examples/vendor-pilot/deft.module.json) for a service linked to its vendor.
- `resource_ref` (version 2 only) needs a `target` with `module_id` and `resource_type`. For this App's own ID, the type must be a declared collection key. The only `display` value is `"label"`, the default. See the [campaigns example](../examples/resource-participation-campaigns-app/modules/resource-campaigns/deft.module.json). Declaring a target grants no access.

Both link types must stay optional. Manage links separately from record data.

## Search

For each collection with `search`, choose a `title_field` that is required or has a default. List 1–16 distinct keys in `search.fields` and optionally up to 3 distinct keys in `subtitle_fields`. Use only fields declared in the collection. Exclude `member`, `relation` and `resource_ref`.

**Include the title and every subtitle in `search.fields`.** For example, removing `supplier` from that list above gives `Search fields must include subtitle field: supplier` even though the table still displays it.

## Views and quick filters

A collection can have up to 8 views. Each needs a unique `key`, a `name`, a `type` and a `fields` list of 1–32 distinct field keys from that collection.

- `table`, `form` and `detail` need no other properties.
- `board` needs `group_by` pointing to a `single_select`, `member` or `tags` field. An optional `summary` requires a `number` for `value_field` and `single_select` fields for both `unit_field` and `group_by`.
- `timeline` needs `start_field` and optionally `end_field`. Each must point to a `date` or `datetime` field.

A view can declare up to 8 `quick_filters`, each with a unique `key`, a `name` and 1–16 entries in `filters`. Each entry needs `field`, `operator` and `value`. Choose a field in the collection other than `relation` or `resource_ref`.

| Operator | Accepted field and value |
| --- | --- |
| `eq`, `neq` | Any eligible field. Supply a valid field value, including an array for an array field. |
| `gt`, `gte`, `lt`, `lte` | `number`, `date` or `datetime` with a matching value. For the invoice example, use `gte` to include exactly 5,000. |
| `contains` | String for `text`, `long_text`, `email` or `url`. For `multi_select`, `tags` or a multiple `member`, supply one valid element. |
| `in` | Array of up to 100 strings for any eligible field except `number` and `boolean`. Use valid individual values. Tags and multiple members retain their array limits and uniqueness rules. |
| `is_empty` | Any eligible field. Supply `true` for empty or `false` for nonempty. |
| `date_relative` | `date` only. Use `"past"`, `"today"`, `"next_7_days"` or `"next_30_days"`. The last two count today: today and the 6 days after, or today and the 29 days after. |

`next_30_days` is newer than the other three. A Deft server from before it refuses the whole file, so leave it out of an app that older servers should install. The starters and Contacts do not use it for that reason. Anyone can still pick **Next 30 days** in the filter of a list and keep it in a saved view.

## Latest related records

A collection can declare up to 4 `latest_related` summaries. Each needs a unique `key`, a `label` and the following references. A `description` is optional.

- `source_collection` names the collection to look in.
- Its `relation_field` must link directly back to the collection showing the summary using `relation`. Its `date_field` must be a `date` or `datetime`.
- Optional `where` accepts up to 4 conditions. Each names a `field` of type `single_select` on the source and lists 1–100 declared option values in `values`.

See [Contacts](../modules/bundled/contacts/deft.module.json) for summaries of linked activities and a board that totals deals by currency.
