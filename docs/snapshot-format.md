# CloudFix Data Center snapshot format (version 1)

A snapshot is a **zip file** with the configuration of a Jira Data Center (or Server) site, saved as JSON.
An administrator uploads it on **CloudFix → Connections → Data Center snapshot**. The next health scan
compares it with the Jira Cloud site and reports what did not survive the migration.

The exporter that creates the zip ([exporter/](../exporter/README.md)) runs next to Data Center: it reads
the Data Center REST API, the workflow XML and, where the API has gaps, a database export, and turns
everything into the JSON described here. CloudFix never contacts Data Center itself.

Sample: `static/CloudFix/samples/cloudfix-snapshot-sample.zip` (regenerate with `npm run sample-snapshot` in `static/CloudFix`).

---

## 1. Zip layout

```
cloudfix-snapshot.zip
├── manifest.json               required
├── projects.json
├── statuses.json
├── workflows.json
├── custom-fields.json
├── filters.json
├── permission-schemes.json
├── groups.json
├── users.json
└── dashboards.json
```

- `manifest.json` may be at the top of the zip or inside one folder; data files are read from the same folder.
- Every data file is a **JSON array**. UTF-8; a byte-order mark is accepted.
- Only the categories listed in the manifest are read. A category may be left out; its comparison is then skipped.
- Other files are ignored (with a warning). Hidden files and `__MACOSX/` are ignored silently.

## 2. manifest.json

```json
{
  "schemaVersion": "1.0",
  "generatedAt": "2026-12-01T10:00:00Z",
  "exporter": { "name": "cloudfix-exporter", "version": "1.0.0" },
  "source": {
    "product": "jira-datacenter",
    "version": "9.12.4",
    "baseUrl": "https://jira.example.com",
    "title": "Example Corp Jira"
  },
  "categories": [
    { "name": "workflows", "file": "workflows.json", "count": 42, "status": "complete",
      "sha256": "9f2c…64 hex characters…" },
    { "name": "filters", "file": "filters.json", "count": 0, "status": "unavailable",
      "note": "No database access" }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `schemaVersion` | yes | `"1.x"`. CloudFix rejects other major versions. |
| `generatedAt` | recommended | ISO 8601 time of the export. Shown as the snapshot age. |
| `exporter.name`, `exporter.version` | no | Shown on the Connections page. |
| `source.product` | yes | `"jira-datacenter"` or `"jira-server"`. `"jira-cloud"` is used only by the test snapshots CloudFix makes from Cloud (section 7). |
| `source.version`, `source.baseUrl`, `source.title` | recommended | Identify the source site in the UI. `title` is the snapshot's display name. |
| `categories[]` | yes | One entry per category in the zip. |
| `categories[].name` | yes | One of the names in section 3. Unknown names are ignored with a warning. |
| `categories[].file` | no | File name; defaults to the name in section 3. |
| `categories[].count` | recommended | Number of entries. A mismatch with the file is a warning. |
| `categories[].status` | no | `complete` (default), `partial` (some entries could not be read: warning) or `unavailable` (no file; the comparison for it is skipped). |
| `categories[].sha256` | recommended | SHA-256 of the file's bytes, lowercase hex. A mismatch rejects the snapshot. |
| `categories[].note` | no | Shown next to the category, for example why it is partial or unavailable. |

## 3. Categories

| Name | Default file | Used by check | Compared with Cloud |
|---|---|---|---|
| `projects` | projects.json | Configuration (also scopes workflows and schemes) | Project keys exist |
| `statuses` | statuses.json | Workflow | Statuses exist by name; status category |
| `workflows` | workflows.json | Workflow | Workflows exist by name; transitions; target status; validators; app rules |
| `customFields` | custom-fields.json | Configuration | Fields exist by name; field type; select options |
| `filters` | filters.json | JQL & filters | Shared filters exist by name; JQL still validates |
| `permissionSchemes` | permission-schemes.json | Permission | Schemes exist by name; grants |
| `groups` | groups.json | Permission | Groups exist by name |
| `users` | users.json | JQL & filters | Names the people behind old usernames in JQL errors |
| `dashboards` | dashboards.json | JQL & filters | Shared dashboards exist by name; the filters their gadgets use exist and validate |

Fields marked **required** must be present, or the entry is skipped with a warning. Unknown fields are dropped.

### projects

```json
[{ "key": "FIN", "name": "Finance Operations" }]
```
`key` required.

### statuses

```json
[{ "id": "10100", "name": "Awaiting Approval", "category": "indeterminate" }]
```
`name` required. `category`: the status category key (`new`, `indeterminate`, `done`) or name (`To Do`, `In Progress`, `Done`).

### workflows

```json
[{
  "name": "FIN: Approval Workflow",
  "projects": ["FIN"],
  "statuses": ["To Do", "Awaiting Approval", "Done"],
  "transitions": [{
    "name": "Submit for approval",
    "from": ["To Do"],
    "to": "Awaiting Approval",
    "validators":    [{ "type": "com.atlassian.jira.workflow.validator.FieldRequiredValidator" }],
    "conditions":    [{ "type": "com.atlassian.jira.workflow.condition.AllowOnlyReporter" }],
    "postFunctions": [{ "type": "com.innovalog.jmwe.plugins.functions.SetFieldValueFunction",
                        "app": "com.innovalog.jmwe.jira-misc-workflow-extensions" }]
  }]
}]
```

- `name` required. Transition `name` required.
- `projects`: keys of the projects whose workflow scheme uses this workflow. Workflows used by no project, or only by projects that are not in Cloud, are not compared. If no workflow lists projects, all are compared.
- `statuses`, `from`, `to`: **status names**, not step names or IDs. `from` is empty for global and initial transitions.
- Rules: `type` is the class name (`class.name` argument). `app` is the app's plugin key, the part of `full.module.key` before `:`. Leave `app` out for Jira's own rules. Without `app`, a class outside Jira's packages (`com.atlassian.jira…`, `com.atlassian.servicedesk…`, GreenHopper, OSWorkflow) is treated as app-provided.

Mapping from the workflow XML (OSWorkflow descriptor):

| JSON | XML |
|---|---|
| `statuses` | `<step>` → `<meta name="jira.status.id">` → status name |
| transition | `<action>` in `<initial-actions>`, `<global-actions>`, `<common-actions>` and each `<step><actions>` |
| `from` | names of the statuses of the steps that contain the action (or reference it with `<common-action id>`) |
| `to` | status of the step in `<results><unconditional-result step="…">` |
| `conditions` | `<restrict-to><conditions><condition>` (flatten nested groups) |
| `validators` | `<validators><validator>` |
| `postFunctions` | `<post-functions><function>` in the unconditional result |

### customFields

```json
[{
  "id": "customfield_10100",
  "name": "Cost Center",
  "type": "com.atlassian.jira.plugin.system.customfieldtypes:select",
  "contexts": [{ "name": "Default", "projects": ["FIN"], "options": ["CC-100 Finance", "CC-200 IT"] }]
}]
```
`name` required. `type` is the full custom field type key (`schema.custom` in the REST API). For select lists, radio buttons, checkboxes and multi-selects, list the option values per context; for cascading selects list only the parent options. `projects` is empty for a global context.

### filters

```json
[{ "id": "10200", "name": "FIN - Awaiting approval", "owner": "asmith",
   "jql": "project = FIN AND status = \"Awaiting Approval\"", "shared": true }]
```
`name` required. `owner` is the Data Center username. Only `shared: true` filters are compared, because the app cannot see private filters in Cloud. `shared` defaults to true.

### permissionSchemes

```json
[{
  "name": "FIN Permission Scheme",
  "projects": ["FIN"],
  "grants": [
    { "permission": "BROWSE_PROJECTS", "holderType": "group", "holder": "finance-team" },
    { "permission": "TRANSITION_ISSUES", "holderType": "projectRole", "holder": "Approvers" },
    { "permission": "BROWSE_PROJECTS", "holderType": "anyone" }
  ]
}]
```
`name` required; grant `permission` and `holderType` required. `permission` is the permission key (`BROWSE_PROJECTS`, `EDIT_ISSUES`…). `holderType` is the holder `type` from the REST API: `group`, `projectRole`, `user`, `anyone`, `applicationRole`, `reporter`, `assignee`, `projectLead`, `userCustomField`, `groupCustomField`. `holder` is the group name, the project role **name** or the username. Grants to single users are not compared, because Data Center usernames cannot be matched to Cloud accounts.

### groups

```json
[{ "name": "finance-team", "memberCount": 18 }]
```
`name` required.

### users

```json
[{ "username": "asmith", "displayName": "Alex Smith", "active": true }]
```
`username` required. Do not include email addresses; CloudFix does not use them.

### dashboards

```json
[{
  "id": "10300",
  "name": "Finance approvals",
  "owner": "asmith",
  "shared": true,
  "gadgets": [
    { "title": "Awaiting approval", "type": "com.atlassian.jira.gadgets:filter-results-gadget", "filterId": "10200" },
    { "title": "Created vs resolved", "type": "com.atlassian.jira.gadgets:created-vs-resolved-issues-chart-gadget", "filterName": "FIN - Awaiting approval" }
  ]
}]
```
`name` required. Only `shared: true` dashboards are compared (the app cannot see private dashboards in Cloud); `shared` defaults to true. `gadgets` lists at most 100 gadgets: `title` and `type` (the gadget module key or URI) describe the gadget, and `filterId` or `filterName` the saved filter it shows, if any. A `filterId` is looked up in filters.json, so include the filter there. In Data Center the filter is in the gadget's user preferences (`filterId` or `projectOrFilterId`, written like `filter-10200`); the `filter-` prefix may be kept. Gadgets that show a project instead of a filter need no `filterId`.

## 4. Matching

- Names are compared without case. For workflows, statuses, custom fields, filters and permission schemes, a trailing `(migrated)` or `(migrated 2)` that the migration adds is also ignored.
- Projects are matched by key; workflows, statuses, fields, filters, dashboards, schemes and groups by name, preferring an exact name over a "(migrated)" copy; transitions by name within the matching workflow. When a workflow has several transitions with the same name, the one with the same target status and the same "from" statuses is used.
- Data Center default groups match the Cloud default groups that replace them, which usually carry the site name: `jira-administrators` → `jira-admins-<site>`, `site-admins` or `administrators`; `jira-software-users` ↔ `jira-users-<site>`; `jira-servicedesk-users` → `jira-servicemanagement-users-<site>`; `jira-core-users` → `jira-work-management-users-<site>`. Grants to these groups are compared with the Cloud group.
- Statuses are looked up among global statuses and the statuses of team-managed spaces (for example their own "To Do"), preferring one in the same category.
- A custom field whose name is taken in Cloud by a built-in or locked field of another product (for example Jira Service Management's "Affected services") is reported as a **name clash**, not as a type change. A different type within the same app or the standard custom field types is a **type change**.
- Validators and app rules are compared by count per transition, because rule keys differ between Data Center and Cloud. Permission validators are not compared.
- Data Center fields that Cloud replaced (Epic Link, Parent Link, Epic Name, Epic Status, Epic Colour) are not reported as missing.

## 5. Limits

| Limit | Value |
|---|---|
| Zip size | 25 MB |
| One file, unzipped | 40 MB |
| All files, unzipped | 150 MB |
| One entry, as JSON | 150,000 characters |
| Entries kept per category | projects 10,000 · statuses 5,000 · workflows 3,000 · custom fields 5,000 · filters 30,000 · permission schemes 2,000 · groups 30,000 · users 100,000 · dashboards 20,000 (100 gadgets each) |
| Text values | names 255 characters, JQL 8,000, rule types 300 |

## 6. What CloudFix does with the zip

1. The browser opens the zip, checks the manifest, files, checksums and entry shapes, and shows the contents and any problems before anything is stored.
2. On **Upload snapshot**, the entries are sent to the app in chunks of about 90 KB and checked again by the resolver.
3. The snapshot is stored in the app's Forge storage (it stays inside Atlassian). It replaces the previous snapshot only once every chunk has arrived.
4. Each check of the next health scan loads the categories it needs and adds comparison findings, marked **Data Center comparison**, plus side-by-side rows on the Configuration page.
5. **Remove** on the Connections page deletes the snapshot; later scans check Cloud alone.

Errors (the snapshot cannot be used): not a zip, no `manifest.json`, unsupported `schemaVersion`, wrong `source.product`, a listed file missing, invalid JSON, a file that is not an array, a checksum mismatch, a category in which no entry has the required fields, or no usable category.
Warnings (the snapshot can still be uploaded): skipped entries, count mismatch, partial categories, unknown categories, unlisted files.

## 7. Test snapshots made from Cloud

Before a Data Center export exists, **Create test snapshot** on the Connections page builds a zip in this format from the Cloud site itself, downloads it and shows it ready to upload. It has `source.product: "jira-cloud"` and reads:

| Category | From Cloud |
|---|---|
| projects | All projects the app can see |
| statuses | Global statuses and those of team-managed spaces, one per name |
| workflows | Workflows with their transitions, rule keys and the projects that use them |
| customFields | Custom fields, with the top-level options of every select list per context |
| filters | Filters shared with the app; the owner is the account ID |
| permissionSchemes | Schemes and grants (without projects, so every scheme is compared) |
| groups | All groups (without member counts) |
| users | Active and inactive Atlassian accounts; the account ID stands in for the username |
| dashboards | Dashboards shared with the app and their gadget titles |

Uploading it compares Cloud with its own copy, so every comparison row should be **Matched** and no Data Center finding should appear. Any difference points to a problem in the comparison rather than in the migration. Cloud-only findings (for example invalid JQL) still appear, because they do not depend on the snapshot. A category that cannot be read is marked `unavailable` in the manifest.
