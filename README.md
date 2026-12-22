# CloudFix

CloudFix is a Forge app for Jira Cloud that finds problems left after a migration from Jira Data Center.
It reads the Cloud configuration through the Jira REST API, optionally compares it with a Data Center
snapshot zip, and reports prioritized findings with evidence, owners, linked Jira issues and a health
report (HTML, CSV or JSON). It runs on Atlassian: no data leaves the platform, and the AI explanations
use Forge LLM.

Jira administrators only (checked on every call).

## What it checks

| Check | Cloud alone | With a Data Center snapshot |
|---|---|---|
| Configuration reconciliation | Duplicate custom fields, leftover "(migrated)" names, required fields missing from create screens | Projects, custom fields, field types, name clashes with built-in fields, select options |
| JQL & filter validation | Shared filter JQL (strict validation), inactive filter and dashboard owners, dashboards shared with deleted projects | Shared filters, shared dashboards, gadgets whose filter is missing or broken |
| Workflow integrity | Transitions to missing statuses, app-provided rules, duplicate statuses, unused workflows | Statuses and categories, workflows, transitions, target statuses, validators, app rules |
| Permission & group validation | Grants to missing groups, anonymous access, inactive or unknown users | Groups (Cloud default groups recognised), permission schemes, grants |

The Data Center side comes from the **exporter** ([exporter/](exporter/README.md)): one file,
`cloudfix-export.mjs`, with no dependencies, downloaded from **Connections → Download exporter**.
It reads the Data Center REST API (and, where the API has gaps, a database export) and writes the
snapshot zip. The format is in [docs/snapshot-format.md](docs/snapshot-format.md).

```sh
node cloudfix-export.mjs --url https://jira.example.com    # asks for a Data Center personal access token
```

Without an export, **Connections → Create test snapshot** builds one from the Cloud site itself;
uploading it should show no differences.

### End-to-end check with your own Cloud data

To send your own Cloud site's data through the Data Center upload path:

1. Connections → **Create test snapshot** (downloads `cloudfix-test-snapshot-<site>-<date>.zip`).
2. `npm run cloud-sample` (uses the newest test snapshot in Downloads), or
   `node scripts/cloud-sample.mjs <zip>`. This writes `static/CloudFix/samples/cloudfix-snapshot-<site>-dc.zip`
   with the same data files and checksums, labelled `jira-datacenter` in `manifest.json`. Both zips are
   opened with the app's upload code, and the script stops if the data read from them differs.
3. Upload that zip in Connections and run the health scan. You should see no Data Center findings, and
   every comparison row should be Matched. Cloud-only findings still appear. Anything the site changed after step 1
   shows as a difference, so make a new test snapshot after changing the configuration.

## Layout

```
manifest.yml                 Forge modules: global page, resolver, scan queue consumer, Forge LLM
src/index.js                 resolvers and the scan queue worker (scanWorker)
src/checks/                  the four checks (+ screens.js, dashboards.js) and shared helpers
src/snapshot*.js             snapshot storage and the shared format/sanitizers
src/testSnapshot.js          reads Cloud pages for a test snapshot
src/ai.js                    Forge LLM explanations and executive summary
static/CloudFix/             Custom UI (React 16 + Vite)
test/                        test suites with mocked Forge APIs (npm test)
docs/snapshot-format.md      snapshot zip format
exporter/                    Data Center exporter (runs next to Data Center, not on Forge)
exporter/dist/               the exporter as one file (scripts/build-exporter.mjs)
scripts/cloud-sample.mjs     test snapshot → sample labelled as a Data Center export
static/CloudFix/samples/     sample snapshot zips
```

## Large sites

A resolver call is cut off after 25 seconds, so each check of a scan runs as a Forge async event
(queue `cloudfix-scan`, function `scan-worker`, `timeoutSeconds: 900`). The four checks run in parallel,
each with up to 13 minutes to read Jira, and Jira rate limits (429/503) are retried. The page polls
`getScanStatus`; if it is closed, the scan keeps running and is picked up when CloudFix is opened again.
A check that stops reporting is marked as not finished and the scan completes with the others.
If the queue is not available, the browser runs the checks one by one within the 25-second limit.

## Development

```sh
npm install                       # repo root (resolver dependencies)
cd static/CloudFix && npm install # Custom UI
cd ../.. && npm run dev           # starts Vite on port 3000, then forge tunnel; Ctrl+C stops both
```

Open CloudFix from Jira's Apps menu while tunneling. After changing `manifest.yml`, run `forge deploy`.

The tunnel serves the page from the Vite dev server on port 3000. If Vite is not running, the tunnel
prints `Error: AggregateError` followed by `TypeError: this.write is not a function` (a Forge CLI bug
when it logs the failed connection). `npm run dev` starts Vite first, which avoids it.

## Deploy

```sh
cd static/CloudFix && npm run build
cd ../.. && forge deploy
forge install --upgrade           # only if Forge asks for it
```

## Tests

```sh
npm test                    # all suites
node test/run.cjs snap ui   # some suites: backend, ai, snap, exporter, ui
```

The suites bundle the real resolver and UI code with esbuild and replace `@forge/api`, `@forge/kvs`,
`@forge/events`, `@forge/llm` and `@forge/bridge` with the stand-ins in `test/mock`. They cover the
checks, background scans, snapshot upload and comparison, the test snapshot round trip (Cloud compared
with itself shows no differences, also when uploaded as a Data Center export), the AI flow, page rendering and the report export. The exporter
suite runs the exporter against a mock Jira Data Center and opens each zip with the app's upload code.
