// Exporter test: runs the exporter against a mock Jira Data Center and opens every zip with the
// CloudFix upload code (parseSnapshot), so the exporter's output and the app's reader stay in step.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSnapshot } from '../../static/CloudFix/src/snapshot.js';
import { CATEGORY_DEFS, sanitizeItems } from '../../static/CloudFix/src/snapshotSchema.js';
import { ExportError, runExport } from '../../exporter/lib/export.mjs';
import { CATEGORIES, fitCategory } from '../../exporter/lib/format.mjs';
import { JiraError } from '../../exporter/lib/jira.mjs';
import { convertDescriptor } from '../../exporter/lib/workflow.mjs';
import { parseCsv } from '../../exporter/lib/csv.mjs';
import { parseXml } from '../../exporter/lib/xml.mjs';
import { QUERIES, renderGeneric, renderPsql } from '../../exporter/lib/sql.mjs';
import { createHash } from 'node:crypto';
import exporterSource from '../../static/CloudFix/src/generated/exporterSource.js';
import { EXPORTER_FILE } from '../../static/CloudFix/src/generated/exporterInfo.js';
import { FIN_XML, GROUPS, TOKEN, USERS, startMockDc } from './mock-dc.mjs';

// The bundle runs from test/exporter/out.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tmp = join(root, 'test', 'exporter', 'out', 'tmp');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

let failed = 0;
const ok = (label, cond, extra = '') => {
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${!cond && extra ? ` (${extra})` : ''}`);
};
// Deep equality that ignores key order.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const quiet = () => {};

/** Runs the exporter and opens the zip like the CloudFix upload page does. */
async function exportAndOpen(server, name, extra = {}) {
  const out = join(tmp, `${name}.zip`);
  const res = await runExport({ url: server.url, token: TOKEN, out, log: quiet, ...extra });
  const parsed = await parseSnapshot(new Uint8Array(readFileSync(out)), `${name}.zip`);
  const files = {};
  // The JSON as written, to compare with what the app keeps after sanitizing.
  const jsonDir = extra.jsonDir;
  if (jsonDir) CATEGORIES.forEach((c) => { const f = join(jsonDir, c.file); if (existsSync(f)) files[c.name] = JSON.parse(readFileSync(f, 'utf8')); });
  return { res, parsed, files, cat: (n) => res.manifest.categories.find((c) => c.name === n) };
}

// ---------- format: the exporter's limits match the app ----------
ok('exporter categories match the app schema (names, files, limits)', same(
  CATEGORIES.map((c) => [c.name, c.file, c.max]),
  CATEGORY_DEFS.map((c) => [c.name, c.file, c.max]),
));
{
  const big = { name: 'Big', projects: [], statuses: [], transitions: Array.from({ length: 350 }, (_, i) => ({ name: `T${i}`, from: [], to: 'Done', validators: [], conditions: [], postFunctions: [] })) };
  const f = fitCategory('workflows', [big]);
  ok('fitCategory cuts transitions to the app limit (300)', f.items[0].transitions.length === 300 && f.notes.length === 1);
  const huge = { name: 'Huge', projects: [], statuses: [], transitions: [{ name: 'x'.repeat(10), from: Array.from({ length: 300 }, (_, i) => `${'s'.repeat(600)}${i}`), to: '', validators: [], conditions: [], postFunctions: [] }] };
  const g = fitCategory('workflows', [huge, big]);
  ok('fitCategory drops entries over 150,000 characters', g.items.length === 1 && g.lost);
}

// ---------- database queries ----------
{
  // The columns each CSV reader needs (collect.mjs), and the optional ones it uses.
  const NEEDS = {
    'workflows.csv': ['workflowname', 'descriptor'],
    'filters.csv': ['id', 'name', 'owner', 'jql', 'shared'],
    'dashboards.csv': ['id', 'name', 'owner', 'shared'],
    'gadgets.csv': ['dashboard_id', 'gadget_type', 'filter'],
    'field-options.csv': ['field_id', 'context', 'project_key', 'option_value'],
    'groups.csv': ['name', 'member_count'],
    'users.csv': ['username', 'display_name', 'active'],
  };
  ok('SQL: one query per CSV the exporter reads', same(QUERIES.map((q) => q.file).sort(), Object.keys(NEEDS).sort()));
  QUERIES.forEach((q) => {
    const select = q.sql;
    const missing = NEEDS[q.file].filter((c) => !new RegExp(`(\\bAS ${c}\\b|\\.${c}\\b|^SELECT ${c}\\b|, ${c}\\b)`, 'mi').test(select));
    ok(`SQL: ${q.file} selects ${NEEDS[q.file].join(', ')}`, missing.length === 0, `missing ${missing.join(', ')}`);
  });
  const psql = renderPsql();
  const copies = psql.split('\n').filter((l) => l.startsWith('\\copy '));
  ok('SQL: the psql script has one single-line \\copy per file, with a header row', copies.length === QUERIES.length && copies.every((l) => / TO '[\w-]+\.csv' WITH \(FORMAT csv, HEADER\)$/.test(l)));
  ok('SQL: the psql script stops at the first error', psql.includes('\\set ON_ERROR_STOP on'));
  ok('SQL: the generic file names every CSV', QUERIES.every((q) => renderGeneric().includes(`-- file: ${q.file}`)));
}

// ---------- XML and workflow conversion ----------
{
  const el = parseXml('<?xml version="1.0"?><!DOCTYPE x [ <!ENTITY e SYSTEM "file:///etc/passwd"> ]><a b="1 &amp; 2"><c>&lt;x&gt; &#65;&#x42;</c><![CDATA[&e;]]></a>');
  ok('XML: attributes, entities and CDATA', el.attrs.b === '1 & 2' && el.children[0].text === '<x> AB' && el.text === '&e;');
  let threw = false;
  try { parseXml('<a><b></a>'); } catch { threw = true; }
  ok('XML: mismatched tags are rejected', threw);
}
{
  const names = { 1: 'To Do', 3: 'In Progress', 10001: 'Done', 10100: 'Awaiting Approval', 10102: 'Rejected' };
  const wf = convertDescriptor(FIN_XML, (id) => names[id] || '');
  const t = Object.fromEntries(wf.transitions.map((x) => [x.name, x]));
  ok('workflow: statuses are status names, not step names', same(wf.statuses, ['To Do', 'Awaiting Approval', 'Done', 'Rejected']));
  ok('workflow: initial and global transitions have no "from"', same(t.Create.from, []) && t.Create.to === 'To Do' && same(t.Reject.from, []) && t.Reject.to === 'Rejected');
  ok('workflow: a common action is one transition from every step that uses it', same(t['Submit for approval'].from, ['To Do', 'Rejected']) && t['Submit for approval'].to === 'Awaiting Approval');
  ok('workflow: step actions start at their step', same(t.Approve.from, ['Awaiting Approval']) && t.Approve.to === 'Done');
  ok('workflow: nested conditions are flattened', same(t['Submit for approval'].conditions.map((c) => c.type.split('.').pop()), ['AllowOnlyReporter', 'GroovyCondition', 'UserInGroupCondition']));
  ok('workflow: app rules carry the plugin key, Jira rules do not', same(t['Submit for approval'].conditions.map((c) => c.app || null), [null, 'com.onresolve.jira.groovy.groovyrunner', null])
    && t['Submit for approval'].validators[0].app === 'com.innovalog.jmwe.jira-misc-workflow-extensions'
    && same(t['Submit for approval'].postFunctions.map((f) => f.app || null), ['com.innovalog.jmwe.jira-misc-workflow-extensions', null]));
  ok('workflow: validators and post functions of the initial action', t.Create.validators[0].type.endsWith('PermissionValidator') && t.Create.postFunctions[0].type.endsWith('IssueCreateFunction'));
  const unknown = convertDescriptor(FIN_XML, () => '');
  ok('workflow: unknown status IDs fall back to the step name and are reported', unknown.statuses.includes('Awaiting Approval step') && unknown.unknownStatusIds.length === 4);
}
{
  const rows = parseCsv('\uFEFFName,Descriptor\r\n"a","<x y=""1"">\nline 2</x>"\r\nb,\r\n');
  ok('CSV: header, quotes, line breaks inside fields, BOM', rows.length === 2 && rows[0].descriptor === '<x y="1">\nline 2</x>' && rows[1].name === 'b');
}

// ---------- full export from Jira 9 ----------
const server = await startMockDc({ mode: 'ok' });
try {
  const jsonDir = join(tmp, 'json-ok');
  const { res, parsed, files, cat } = await exportAndOpen(server, 'ok', { jsonDir });
  ok('Jira 9: the CloudFix upload page accepts the zip', parsed.ok, (parsed.errors || []).join(' | '));
  ok('Jira 9: manifest names the source', res.manifest.source.product === 'jira-datacenter' && res.manifest.source.version === '9.12.7' && res.manifest.source.title === 'Example Jira' && res.manifest.source.baseUrl === 'https://jira.example.com');
  ok('Jira 9: every category exported', res.manifest.categories.length === 9 && res.manifest.categories.every((c) => c.status !== 'unavailable'));
  ok('Jira 9: only dashboards are partial (gadgets need the database)', same(res.manifest.categories.filter((c) => c.status === 'partial').map((c) => c.name), ['dashboards']));
  ok('Jira 9: the only upload warning is the partial dashboards', parsed.warnings.length === 1 && /Dashboards are marked as partial/.test(parsed.warnings[0]), parsed.warnings.join(' | '));
  ok('Jira 9: checksums and counts verified on upload', res.manifest.categories.every((c) => /^[a-f0-9]{64}$/.test(c.sha256)) && parsed.categories.every((c) => c.count === c.declaredCount));
  // Nothing the exporter writes is changed or dropped by the app's sanitizers.
  CATEGORIES.forEach((c) => {
    const clean = sanitizeItems(c.name, files[c.name]);
    ok(`Jira 9: ${c.name} pass the app's sanitizer unchanged`, same(clean.items, files[c.name]) && clean.invalid === 0);
  });
  const d = parsed.data;
  ok('Jira 9: projects', same(d.projects.map((p) => p.key), ['FIN', 'OPS']));
  ok('Jira 9: statuses with categories', d.statuses.length === 5 && d.statuses.find((s) => s.name === 'Rejected').category === 'done');
  const wf = Object.fromEntries(d.workflows.map((w) => [w.name, w]));
  ok('Jira 9: workflows list the projects of their schemes', same(wf['FIN: Approval Workflow'].projects, ['FIN']) && same(wf.jira.projects, ['FIN']) && same(wf['OPS: Incident Workflow'].projects, ['OPS']) && same(wf['Old Workflow'].projects, []));
  ok('Jira 9: workflow transitions from the downloaded XML', wf['FIN: Approval Workflow'].transitions.length === 4 && wf.jira.transitions.length === 3);
  const cf = Object.fromEntries(d.customFields.map((f) => [f.name, f]));
  ok('Jira 9: custom fields with type keys', d.customFields.length === 3 && cf['Story Points'].type.endsWith(':float') && same(cf['Story Points'].contexts, []));
  ok('Jira 9: global select options, disabled ones included', same(cf['Cost Center'].contexts, [{ name: 'Global context', projects: [], options: ['CC-100 Finance', 'CC-200 IT'] }]));
  ok('Jira 9: project contexts with the same options are grouped', same(cf.Region.contexts, [{ name: 'Project context', projects: ['FIN', 'OPS'], options: ['EMEA', 'APAC'] }]));
  const fl = Object.fromEntries(d.filters.map((f) => [f.id, f]));
  ok('Jira 9: filters over two pages, sharing from sharePermissions', d.filters.length === 3 && fl['10200'].shared && !fl['10201'].shared && fl['10200'].owner === 'u0001');
  ok('Jira 9: JQL, owner and sharing read per filter when the search leaves them out', fl['10202'].jql === 'project = OPS AND resolution = Unresolved' && fl['10202'].owner === 'u0003' && fl['10202'].shared === true);
  const ps = Object.fromEntries(d.permissionSchemes.map((s) => [s.name, s]));
  const grants = ps['Default Permission Scheme'].grants;
  ok('Jira 9: grants: group, role by name, anyone, user by username, assignee', same(grants, [
    { permission: 'BROWSE_PROJECTS', holderType: 'group', holder: 'jira-software-users' },
    { permission: 'CREATE_ISSUES', holderType: 'projectRole', holder: 'Administrators' },
    { permission: 'BROWSE_PROJECTS', holderType: 'anyone' },
    { permission: 'DELETE_ISSUES', holderType: 'user', holder: 'u0001' },
    { permission: 'ASSIGNABLE_USER', holderType: 'assignee' },
  ]));
  ok('Jira 9: schemes listed without permissions are read on their own; projects per scheme', same(ps['FIN Permission Scheme'].grants, [{ permission: 'TRANSITION_ISSUES', holderType: 'projectRole', holder: 'Developers' }]) && same(ps['FIN Permission Scheme'].projects, ['FIN']) && same(ps['Default Permission Scheme'].projects, ['OPS']));
  ok('Jira 9: every group, although the picker answers 20 at a time', d.groups.length === GROUPS.length);
  ok('Jira 9: group member counts', d.groups.every((g) => g.memberCount === g.name.length));
  ok('Jira 9: users over two pages, active flags, no email addresses', d.users.length === USERS.length && d.users.filter((u) => !u.active).length === 150 && !readFileSync(join(jsonDir, 'users.json'), 'utf8').includes('@'));
  ok('Jira 9: the system dashboard is left out', same(d.dashboards.map((x) => x.name), ['Finance approvals', 'Ops wall']));
  ok('Jira 9: the manifest note says why dashboards are partial', /gadgets/.test(cat('dashboards').note || ''));
  ok('Jira 9: no request asks for more than the read-only endpoints', server.calls.every((c) => c.startsWith('/rest/api/2/') || c.startsWith('/secure/admin/workflows/ViewWorkflowXml.jspa')));

  // --only, and member counts off
  const only = await exportAndOpen(server, 'only', { categories: ['workflows', 'groups'], memberCounts: false });
  ok('--only: just the chosen categories', same(only.res.manifest.categories.map((c) => c.name), ['workflows', 'groups']) && only.parsed.ok);
  ok('--no-member-counts: groups without counts', only.parsed.data.groups.every((g) => g.memberCount === undefined));

  // Database export instead of REST for what REST cannot give.
  const db = join(tmp, 'db');
  mkdirSync(db, { recursive: true });
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  writeFileSync(join(db, 'workflows.csv'), `workflowname,descriptor\r\n${q('FIN: Approval Workflow')},${q(FIN_XML)}\r\n${q('jira')},${q('<workflow><steps><step id="1" name="Open"><meta name="jira.status.id">1</meta></step></steps></workflow>')}\r\n`);
  writeFileSync(join(db, 'filters.csv'), 'id,name,owner,jql,shared\n10200,FIN - Awaiting approval,u0001,"project = FIN AND status = ""Awaiting Approval""",1\n10203,Private one,u0002,assignee = u0002,0\n');
  writeFileSync(join(db, 'dashboards.csv'), 'id,name,owner,shared\n10300,Finance approvals,u0001,1\n10302,Alex personal,u0001,0\n');
  writeFileSync(join(db, 'gadgets.csv'), 'dashboard_id,gadget_type,filter\n10300,rest/gadgets/1.0/g/com.atlassian.jira.gadgets:filter-results-gadget/gadgets/filter-results-gadget.xml,filter-10200\n10300,com.atlassian.jira.gadgets:created-vs-resolved-issues-chart-gadget,10200\n10300,rest/gadgets/1.0/g/com.atlassian.jira.gadgets:two-dimensional-stats-gadget/gadgets/two-dimensional-stats-gadget.xml,\n');
  writeFileSync(join(db, 'field-options.csv'), 'field_id,context,project_key,option_value,sequence\n10100,Default Configuration Scheme for Cost Center,,CC-100 Finance,0\n10100,Default Configuration Scheme for Cost Center,,CC-300 People,1\n10102,Region for FIN,FIN,EMEA,0\n10102,Region for FIN,OPS,EMEA,0\n');
  writeFileSync(join(db, 'groups.csv'), 'name,member_count\nfinance-team,18\nfinance-team,20\nops,\n');
  writeFileSync(join(db, 'users.csv'), 'username,display_name,active\nasmith,Alex Smith,1\nbkhan,Bilal Khan,0\nASMITH,Duplicate,1\n');
  const before = server.calls.length;
  const dbx = await exportAndOpen(server, 'db', { dbDir: db, jsonDir: join(tmp, 'json-db') });
  const dd = dbx.parsed.data;
  const newCalls = server.calls.slice(before);
  ok('database export: the zip is accepted with no warnings', dbx.parsed.ok && dbx.parsed.warnings.length === 0, [...(dbx.parsed.errors || []), ...dbx.parsed.warnings].join(' | '));
  ok('database export: workflows from the descriptor column, no XML downloads', dd.workflows.length === 2 && dd.workflows.find((w) => w.name === 'FIN: Approval Workflow').transitions.length === 4 && !newCalls.some((c) => c.includes('ViewWorkflowXml')));
  ok('database export: filters with sharing flags, no filter search', same(dd.filters.map((f) => [f.id, f.shared]), [['10200', true], ['10203', false]]) && dd.filters[0].jql === 'project = FIN AND status = "Awaiting Approval"' && !newCalls.some((c) => c.includes('filter/search')));
  const fin = dd.dashboards.find((x) => x.id === '10300');
  ok('database export: dashboards with owners, sharing and gadgets', fin.owner === 'u0001' && fin.shared && !dd.dashboards.find((x) => x.id === '10302').shared && fin.gadgets.length === 3);
  ok('database export: gadget types and filter IDs', same(fin.gadgets.map((g) => [g.type, g.filterId || null]), [
    ['com.atlassian.jira.gadgets:filter-results-gadget', '10200'],
    ['com.atlassian.jira.gadgets:created-vs-resolved-issues-chart-gadget', '10200'],
    ['com.atlassian.jira.gadgets:two-dimensional-stats-gadget', null],
  ]) && fin.gadgets[0].title === 'filter results');
  const dcf = Object.fromEntries(dd.customFields.map((f) => [f.name, f]));
  ok('database export: field options per context, numeric field IDs matched', same(dcf['Cost Center'].contexts, [{ name: 'Default Configuration Scheme for Cost Center', projects: [], options: ['CC-100 Finance', 'CC-300 People'] }])
    && same(dcf.Region.contexts, [{ name: 'Region for FIN', projects: ['FIN', 'OPS'], options: ['EMEA'] }]));
  ok('database export: groups merged across directories', same(dd.groups, [{ name: 'finance-team', memberCount: 20 }, { name: 'ops' }]));
  ok('database export: users, one per username', same(dd.users, [{ username: 'asmith', displayName: 'Alex Smith', active: true }, { username: 'bkhan', displayName: 'Bilal Khan', active: false }]));
  ok('database export: nothing partial', dbx.res.manifest.categories.every((c) => c.status === 'complete'));

  // Workflow XML from a folder
  const xmlDir = join(tmp, 'xml');
  mkdirSync(xmlDir, { recursive: true });
  writeFileSync(join(xmlDir, `${encodeURIComponent('FIN: Approval Workflow')}.xml`), FIN_XML);
  const xmlRun = await exportAndOpen(server, 'xml', { xmlDir, categories: ['workflows'] });
  ok('--workflow-xml: %3A in the file name matches "FIN: Approval Workflow"', xmlRun.parsed.data.workflows.find((w) => w.name === 'FIN: Approval Workflow').transitions.length === 4);

  // The command line
  const bin = join(root, 'exporter', 'bin', 'cloudfix-export.mjs');
  // Async, so the mock server in this process can answer the CLI.
  const cli = (args, env = {}) => new Promise((done) => {
    const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, CLOUDFIX_JIRA_TOKEN: '', CLOUDFIX_JIRA_USER: '', CLOUDFIX_JIRA_PASSWORD: '', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill(), 60000);
    child.on('close', (status) => { clearTimeout(timer); done({ status, stdout, stderr }); });
  });
  const help = await cli(['--help']);
  ok('CLI: --help', help.status === 0 && help.stdout.includes('--db-export'));
  const tok = await cli(['--url', server.url, '--token', 'x']);
  ok('CLI: a token on the command line is refused', tok.status === 2 && /shell history/.test(tok.stderr));
  const noAuth = await cli(['--url', server.url]);
  ok('CLI: missing credentials are explained', noAuth.status === 2 && /CLOUDFIX_JIRA_TOKEN/.test(noAuth.stderr));
  const badCat = await cli(['--url', server.url, '--only', 'widgets'], { CLOUDFIX_JIRA_TOKEN: TOKEN });
  ok('CLI: unknown categories are refused', badCat.status === 2 && /unknown widgets/.test(badCat.stderr));
  const cliOut = join(tmp, 'cli.zip');
  const run = await cli(['--url', server.url, '--out', cliOut, '--skip', 'users', '--quiet'], { CLOUDFIX_JIRA_TOKEN: TOKEN });
  ok('CLI: a full run writes the zip and lists the categories', run.status === 0 && existsSync(cliOut) && /permissionSchemes\s+2\s+complete/.test(run.stdout) && !/^\s+users\s+\d/m.test(run.stdout), run.stderr || run.stdout);
  const wrong = await cli(['--url', server.url, '--out', join(tmp, 'x.zip')], { CLOUDFIX_JIRA_TOKEN: 'wrong' });
  ok('CLI: rejected credentials end with a clear message', wrong.status === 1 && /401/.test(wrong.stderr) && !existsSync(join(tmp, 'x.zip')));

  // The single-file bundle: what Connections → Download exporter gives.
  const dist = join(root, 'exporter', 'dist', 'cloudfix-export.mjs');
  const check = await new Promise((done) => {
    const c = spawn(process.execPath, [join(root, 'scripts', 'build-exporter.mjs'), '--check']);
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (status) => done({ status, err }));
  });
  ok('bundle: exporter/dist and the UI copy are up to date with the sources', check.status === 0, check.err.trim());
  const distText = readFileSync(dist, 'utf8');
  ok('bundle: the download is byte for byte the dist file, with its size and SHA-256', exporterSource === distText
    && EXPORTER_FILE.bytes === Buffer.byteLength(distText) && EXPORTER_FILE.sha256 === createHash('sha256').update(distText).digest('hex') && EXPORTER_FILE.name === 'cloudfix-export.mjs');
  ok('bundle: one file without imports of its own (Node built-ins only)', !/from\s+["'](?!node:)[^"']+["']/.test(distText) && !/require\(/.test(distText) && distText.startsWith('#!/usr/bin/env node'));
  const runDist = (args, env = {}) => new Promise((done) => {
    const child = spawn(process.execPath, [dist, ...args], { cwd: tmp, env: { ...process.env, CLOUDFIX_JIRA_TOKEN: '', CLOUDFIX_JIRA_USER: '', CLOUDFIX_JIRA_PASSWORD: '', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
  const distOut = join(tmp, 'dist.zip');
  const dr = await runDist(['--url', server.url, '--out', distOut], { CLOUDFIX_JIRA_TOKEN: TOKEN });
  const distParsed = existsSync(distOut) ? await parseSnapshot(new Uint8Array(readFileSync(distOut)), 'dist.zip') : { ok: false };
  ok('bundle: a full export with the single file is accepted by the upload page', dr.status === 0 && distParsed.ok && distParsed.categories.length === 9, dr.stderr);
  ok('bundle: partial dashboards point to --write-sql', /--write-sql postgres/.test(dr.stdout));
  const ws = await runDist(['--write-sql', 'postgres']);
  const psql = existsSync(join(tmp, 'cloudfix-queries.psql')) ? readFileSync(join(tmp, 'cloudfix-queries.psql'), 'utf8') : '';
  ok('--write-sql postgres: writes cloudfix-queries.psql in the current folder', ws.status === 0 && psql === renderPsql());
  const wg = await runDist(['--write-sql', 'generic', '--out', join(tmp, 'q.sql')]);
  ok('--write-sql generic --out: writes the plain queries', wg.status === 0 && readFileSync(join(tmp, 'q.sql'), 'utf8') === renderGeneric());
  const wb = await runDist(['--write-sql', 'oracle']);
  ok('--write-sql: unknown dialects are refused', wb.status === 2);
} finally {
  await server.close();
}

// ---------- older Jira: endpoints missing ----------
{
  const s = await startMockDc({ mode: 'old' });
  try {
    const { res, parsed } = await exportAndOpen(s, 'old');
    const st = Object.fromEntries(res.manifest.categories.map((c) => [c.name, c]));
    ok('older Jira: the zip is still accepted', parsed.ok, (parsed.errors || []).join(' | '));
    ok('older Jira: workflow schemes from the project settings endpoint', same(parsed.data.workflows.find((w) => w.name === 'FIN: Approval Workflow').projects, ['FIN']) && st.workflows.status === 'complete');
    ok('older Jira: no filter search → favourites only, marked partial', st.filters.status === 'partial' && parsed.data.filters.length === 1 && /favourite/.test(st.filters.note));
    ok('older Jira: no options endpoint → fields partial, with a note', st.customFields.status === 'partial' && /database export/.test(st.customFields.note) && parsed.data.customFields.every((f) => f.contexts.length === 0));
    ok('older Jira: no member counts, without failing', st.groups.status === 'complete' && parsed.data.groups.every((g) => g.memberCount === undefined));
  } finally {
    await s.close();
  }
}

// ---------- secure administrator sessions block the workflow XML ----------
{
  const s = await startMockDc({ mode: 'websudo' });
  try {
    const { res, parsed } = await exportAndOpen(s, 'websudo', { categories: ['workflows'] });
    const w = res.manifest.categories[0];
    ok('websudo: workflows partial, names and projects kept', parsed.ok && w.status === 'partial' && parsed.data.workflows.length === 4 && parsed.data.workflows.every((x) => x.transitions.length === 0) && same(parsed.data.workflows.find((x) => x.name === 'jira').projects, ['FIN']));
    ok('websudo: the note says how to get the XML', /--workflow-xml or the database export/.test(w.note));
    ok('websudo: stops asking after the first refusal', s.calls.filter((c) => c.includes('ViewWorkflowXml')).length <= 4);
  } finally {
    await s.close();
  }
}

// ---------- refusals ----------
{
  const s = await startMockDc({ mode: 'cloud' });
  try {
    let err = null;
    try { await runExport({ url: s.url, token: TOKEN, out: join(tmp, 'cloud.zip'), log: quiet }); } catch (e) { err = e; }
    ok('a Jira Cloud site is refused', err instanceof ExportError && /Cloud site/.test(err.message) && !existsSync(join(tmp, 'cloud.zip')));
    err = null;
    try { await runExport({ url: s.url, token: 'nope', out: join(tmp, 'bad.zip'), log: quiet }); } catch (e) { err = e; }
    ok('wrong credentials stop the export', err instanceof JiraError && err.status === 401);
  } finally {
    await s.close();
  }
}

console.log(failed ? `${failed} failed` : 'all passed');
process.exitCode = failed ? 1 : 0;
