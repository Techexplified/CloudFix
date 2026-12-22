# CloudFix exporter

Reads the configuration of a Jira Data Center (or Server) site and writes the snapshot zip that
**CloudFix → Connections → Data Center snapshot** accepts. CloudFix then compares it with the
Jira Cloud site you migrated to. The format is described in [../docs/snapshot-format.md](../docs/snapshot-format.md).

The exporter only reads. It makes GET requests to the Jira REST API (and to the workflow
"View XML" page), and writes one zip on the computer it runs on. Nothing is sent anywhere else.
You upload the zip yourself.

## Get it

It ships as **one file**, `cloudfix-export.mjs`, with no dependencies. Download it from
**CloudFix → Connections → Download exporter**, or take [dist/cloudfix-export.mjs](dist/cloudfix-export.mjs).

## Requirements

- Node.js 18.17 or later on any computer that can reach Jira over HTTPS (`node --version`).
- A **Jira administrator** account. Without it, schemes, groups, users and other people's
  filters come out incomplete, and the exporter warns about it.
- Jira 8.6 or later for full results. Older versions work, with the gaps listed below.

## Export

1. In Jira Data Center, create a personal access token with the administrator account:
   **Profile → Personal access tokens → Create token**. Tokens need Jira 8.14 or later. Give it
   a short expiry date, because the exporter only reads.
2. In the folder where the zip should go, run:

   ```sh
   node cloudfix-export.mjs --url https://jira.example.com
   ```

   Paste the token when asked. It is not shown and not saved. To sign in with a username and
   password instead (for example on Jira before 8.14), add `--user <username>`; the password is
   asked for in the same way.
3. The exporter prints each category with its count and status, and writes
   `cloudfix-snapshot-<date>.zip`. Upload it on CloudFix's Connections page, then revoke the token.

For unattended runs, set `CLOUDFIX_JIRA_TOKEN` (or `CLOUDFIX_JIRA_USER` and
`CLOUDFIX_JIRA_PASSWORD`) in the environment. `--token` and `--password` are refused on the
command line, so secrets never end up in the shell history.

| Option | |
|---|---|
| `--out <file>` | Zip to write |
| `--user <name>` | Sign in with a username; the password is asked for |
| `--only a,b` / `--skip a,b` | Export only these categories, or leave some out: `projects`, `statuses`, `workflows`, `customFields`, `filters`, `permissionSchemes`, `groups`, `users`, `dashboards` |
| `--db-export <dir>` | CSV files from the database export (below), used instead of the REST API where present |
| `--write-sql postgres\|generic` | Write the database queries (to `cloudfix-queries.psql` / `.sql`, or `--out`) and stop |
| `--workflow-xml <dir>` | Workflow XML files, named `<workflow name>.xml` |
| `--json <dir>` | Also write the JSON files, so you can review them before uploading |
| `--title <text>` | Snapshot name shown in CloudFix (default: the Jira title) |
| `--product jira-server` | For a Jira Server site (the default is `jira-datacenter`) |
| `--no-member-counts` | Skip counting group members (one request per group) |
| `--concurrency <n>` | Parallel requests, 1–16 (default 4) |
| `--timeout <s>` | Seconds per request (default 60) |

For a certificate from an internal authority, set `NODE_EXTRA_CA_CERTS=/path/ca.pem`
(PowerShell: `$env:NODE_EXTRA_CA_CERTS = 'C:\path\ca.pem'`) before running.

Exit codes: `0` written (possibly with partial categories), `1` export failed, `2` wrong usage.

## What is read, and from where

| Category | REST API | Gaps without the database export |
|---|---|---|
| projects | `/rest/api/2/project` | Archived projects are not included |
| statuses | `/rest/api/2/status` | — |
| workflows | `/rest/api/2/workflow`; XML from `/secure/admin/workflows/ViewWorkflowXml.jspa`; projects from `/rest/api/2/project/{key}/workflowscheme` (Jira 8.6+, older versions use the project settings endpoint) | See "Workflow XML" below |
| customFields | `/rest/api/2/field`; scope from `/rest/api/2/customFields`; options from `/rest/api/2/customFields/{id}/options` | Older versions have no options endpoint, so fields come without options (partial) |
| filters | `/rest/api/2/filter/search` with `overrideSharePermissions`, plus `/filter/{id}` and `/filter/{id}/permission` | Versions without filter search give only the exporting user's favourite filters (partial) |
| permissionSchemes | `/rest/api/2/permissionscheme?expand=…`, `/rest/api/2/role`, `/rest/api/2/project/{key}/permissionscheme` | — |
| groups | `/rest/api/2/groups/picker` (searched letter by letter when Jira caps the list); `/rest/api/2/group/member` for counts | Counts need Jira 7+ |
| users | `/rest/api/2/user/search?username=.` | Email addresses are never exported |
| dashboards | `/rest/api/2/dashboard` | The REST API has no gadgets, owners or sharing, so dashboards are partial: add `dashboards.csv` and `gadgets.csv` |

A category that cannot be read at all is written as `unavailable` with the reason, and the
export goes on. CloudFix then skips that comparison and shows the reason on the Connections page.
When a category is partial, the exporter prints how to complete it.

### Workflow XML

Transitions, validators, conditions and post functions come from each workflow's XML. The
exporter downloads it from Jira's "View XML" page. When **secure administrator sessions**
(websudo) or single sign-on block that page, the exporter stops asking, marks workflows as
partial, and still exports their names and projects. Get the XML from the database export
(`workflows.csv`, the most reliable), or with `--workflow-xml <dir>`. For the folder, export
each workflow from **Administration → Workflows → View as XML** and name the file after the
workflow, with `%3A` for `:` and `%2F` for `/`: for example `FIN%3A Approval Workflow.xml`.

### Database export

For data the REST API does not offer, export it from the Jira database with a read-only user,
then run the export again with `--db-export`.

PostgreSQL:

```sh
node cloudfix-export.mjs --write-sql postgres                              # writes cloudfix-queries.psql
psql -h <db-host> -U <db-user> -d <jira-db> -f cloudfix-queries.psql       # writes the CSV files here
node cloudfix-export.mjs --url https://jira.example.com --db-export .
```

MySQL, SQL Server or Oracle: run `node cloudfix-export.mjs --write-sql generic`. Then run each
query in `cloudfix-queries.sql` and save its result as CSV with a header row, named as in its
`file:` line, into one folder. The file's header explains how to do that in each database. Then
run `--db-export <folder>`. Every file is optional:

| File | Replaces | Adds |
|---|---|---|
| workflows.csv | XML download | Reliable workflow XML |
| filters.csv | Filter search | Every filter, including on versions without filter search |
| dashboards.csv | Dashboard list | Owners and sharing |
| gadgets.csv | — | Gadgets and the filters they show |
| field-options.csv | Options endpoint | Options per context on any version |
| groups.csv | Group picker | Every group, with member counts |
| users.csv | User search | Usernames and display names |

## Before you upload

- With `--json <dir>`, the files can be reviewed first. They hold project keys, workflow and
  field configuration, filter JQL, group names, and usernames with display names. They hold no
  passwords, email addresses or issue data.
- The upload page checks the zip, so a damaged or edited file is refused because of the
  checksums in `manifest.json`. A partial category is shown with its note.
- CloudFix limits: zip 25 MB, 40 MB per file, 150 MB in total. On a very large site, leave
  `users` out with `--skip users`: that category only names the people behind old usernames
  in filter JQL.

## Development

The sources are in `bin/` and `lib/`. `node bin/cloudfix-export.mjs` runs them directly.
`node ../scripts/build-exporter.mjs` bundles them into `dist/cloudfix-export.mjs` and gives the
Custom UI its copy for the download button (`static/CloudFix/src/generated/`). It runs
automatically before `npm start` and `npm run build` in `static/CloudFix`.

`node test/run.cjs exporter` (from the repository root) runs the exporter against a mock
Jira Data Center: Jira 9, an older version, websudo, a Cloud site (refused), the database route
and the command line. Every zip is opened with CloudFix's own upload code. The suite also checks
that the bundle is up to date and that the single file works on its own.
