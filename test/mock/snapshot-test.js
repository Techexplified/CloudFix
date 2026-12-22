// End-to-end test: the browser's snapshot code (parse + upload) talks to the real resolvers.
import { zipSync, strToU8 } from 'fflate';
import { createHash } from 'node:crypto';
import { handler } from '../../src/index.js';
import { parseSnapshot, uploadSnapshot } from '../../static/CloudFix/src/snapshot.js';
import example from '../../static/CloudFix/src/generated/exampleSnapshot.js';
import { fixtures } from './forge-api.js';
import { store } from './forge-kvs.js';
import { bridgeLog, bridgeContext } from './bridge-backend.js';

const ctx = { accountId: 'admin-1' };
const run = (name, payload) => handler[name]({ payload, context: ctx });
let failures = 0;
const check = (label, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && extra !== undefined ? `  → ${JSON.stringify(extra).slice(0, 400)}` : ''}`);
  if (!cond) failures += 1;
};
const keys = (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix));

// Cloud statuses with categories, as /statuses/search returns them.
fixtures.statuses = [
  { id: '1', name: 'Open', statusReference: '1', statusCategory: 'TODO' },
  { id: '2', name: 'Done', statusReference: '2', statusCategory: 'DONE' },
  { id: '3', name: 'Done (migrated)', statusReference: '3', statusCategory: 'DONE' },
];
fixtures.fieldOptions = { customfield_1: ['Gold', 'Silver'], customfield_2: ['Gold'], customfield_4: ['EU'] };

const T = 'com.atlassian.jira.plugin.system.customfieldtypes';
const dc = {
  projects: [{ key: 'FIN', name: 'Finance' }, { key: 'OPS', name: 'Ops' }, { key: 'HR', name: 'People' }],
  statuses: [
    { name: 'Open', category: 'indeterminate' }, { name: 'Done', category: 'done' },
    { name: 'In Review', category: 'indeterminate' }, { name: 'Waiting', category: 'new' },
  ],
  workflows: [
    {
      name: 'Finance Core', projects: ['FIN'], statuses: ['Open', 'In Review', 'Done'], transitions: [
        { name: 'Approve', from: ['Open'], to: 'Done', validators: [
          { type: 'com.atlassian.jira.workflow.validator.PermissionValidator' },
          { type: 'com.innovalog.jmwe.plugins.validators.FieldRequiredValidator', app: 'com.innovalog.jmwe.jira-misc-workflow-extensions' },
          { type: 'com.acme.ledger.LedgerValidator', app: 'com.acme.ledger' },
        ], conditions: [], postFunctions: [] },
        { name: 'Close', from: [], to: 'Done', validators: [{ type: 'com.atlassian.jira.workflow.validator.FieldRequiredValidator' }], conditions: [], postFunctions: [{ type: 'com.atlassian.jira.workflow.function.issue.UpdateIssueStatusFunction' }] },
        { name: 'Review', from: ['Open'], to: 'In Review', validators: [], conditions: [], postFunctions: [] },
      ],
    },
    { name: 'Ops Workflow', projects: ['OPS'], statuses: ['Open', 'Done'], transitions: [{ name: 'Finish', from: ['Open'], to: 'Done', validators: [], conditions: [], postFunctions: [] }] },
    { name: 'HR Flow', projects: ['HR'], statuses: [], transitions: [] },
    { name: 'Unused DC', projects: [], statuses: [], transitions: [] },
  ],
  customFields: [
    { id: 'customfield_10010', name: 'Customer tier', type: `${T}:select`, contexts: [{ name: 'Default', projects: ['FIN'], options: ['Gold', 'Silver', 'Bronze'] }] },
    { id: 'customfield_10011', name: 'Story points', type: `${T}:float`, contexts: [] },
    { id: 'customfield_10012', name: 'Region', type: `${T}:multiselect`, contexts: [{ name: 'Default', projects: ['OPS'], options: ['EU', 'US'] }] },
    { id: 'customfield_10013', name: 'Legacy cost center', type: `${T}:textfield`, contexts: [{ name: 'Default', projects: ['FIN'], options: [] }] },
    { id: 'customfield_10014', name: 'Epic Link', type: 'com.pyxis.greenhopper.jira:gh-epic-link', contexts: [] },
    { name: '', type: 'broken entry without a name' },
  ],
  filters: [
    { id: '1', name: 'PMO carry-over', owner: 'jdoe', jql: 'project = PMO AND sprint WAS "PMO Sprint 41"', shared: true },
    { id: '3', name: 'Finance backlog', owner: 'jdoe', jql: 'project = FIN AND status != Done', shared: true },
    { id: '9', name: 'Release blockers', owner: 'mlee', jql: 'project = FIN AND priority = Blocker', shared: true },
    { id: '10', name: 'My private', owner: 'jdoe', jql: 'assignee = jdoe', shared: false },
  ],
  users: [{ username: 'mlee', displayName: 'Maria Lee', active: false }, { username: 'jdoe', displayName: 'John Doe', active: true }],
  dashboards: [
    { id: '200', name: 'Finance board', owner: 'jdoe', shared: true, gadgets: [
      { title: 'Backlog', type: 'filter-results', filterId: '3' },
      { title: 'Carry-over', type: 'filter-results', filterName: 'PMO carry-over' },
      { title: 'Blockers', type: 'pie-chart', filterId: 'filter-9' },
      { title: 'Welcome', type: 'intro' },
    ] },
    { id: '201', name: 'Exec overview', owner: 'mlee', shared: true, gadgets: [{ title: 'Road map', type: 'roadmap' }] },
    { id: '202', name: 'My stuff', shared: false, gadgets: [] },
  ],
  groups: [{ name: 'jira-users', memberCount: 120 }, { name: 'ldap-ops-oncall', memberCount: 8 }, { name: 'finance-approvers', memberCount: 5 }, { name: 'old-contractors', memberCount: 0 }],
  permissionSchemes: [
    { name: 'Default scheme', projects: ['FIN', 'OPS'], grants: [
      { permission: 'BROWSE_PROJECTS', holderType: 'group', holder: 'jira-users' },
      { permission: 'EDIT_ISSUES', holderType: 'group', holder: 'ldap-ops-oncall' },
      { permission: 'CREATE_ISSUES', holderType: 'group', holder: 'jira-users' },
      { permission: 'TRANSITION_ISSUES', holderType: 'projectRole', holder: 'Developers' },
      { permission: 'DELETE_ISSUES', holderType: 'user', holder: 'jsmith' },
      { permission: 'BROWSE_PROJECTS', holderType: 'anyone' },
    ] },
    { name: 'Finance scheme', projects: ['FIN'], grants: [{ permission: 'ADMINISTER_PROJECTS', holderType: 'group', holder: 'finance-approvers' }] },
    { name: 'HR scheme', projects: ['HR'], grants: [] },
  ],
};
const FILES = { projects: 'projects.json', statuses: 'statuses.json', workflows: 'workflows.json', customFields: 'custom-fields.json', filters: 'filters.json', users: 'users.json', groups: 'groups.json', permissionSchemes: 'permission-schemes.json', dashboards: 'dashboards.json' };

/** Builds a snapshot zip. `tweak(manifest, files)` may change it before zipping. */
function makeZip(data, { folder = '', tweak, withHash = true } = {}) {
  const files = {};
  const categories = Object.keys(data).map((name) => {
    const bytes = strToU8(JSON.stringify(data[name]));
    files[folder + FILES[name]] = bytes;
    return { name, file: FILES[name], count: data[name].length, status: 'complete', ...(withHash ? { sha256: createHash('sha256').update(bytes).digest('hex') } : {}) };
  });
  const manifest = {
    schemaVersion: '1.0', generatedAt: '2026-12-01T10:00:00Z',
    exporter: { name: 'test-exporter', version: '0.1' },
    source: { product: 'jira-datacenter', version: '9.12.0', baseUrl: 'https://jira.acme.local', title: 'Acme DC' },
    categories,
  };
  if (tweak) tweak(manifest, files);
  files[`${folder}manifest.json`] = files[`${folder}manifest.json`] || strToU8(JSON.stringify(manifest));
  return zipSync(files);
}

// ---------- 1. reading the zip in the browser ----------
let p = await parseSnapshot(makeZip(dc), 'acme.zip');
check('valid snapshot parses', p.ok, p.errors);
check('all 9 categories read', p.categories.length === 9 && Object.keys(p.data).length === 9, p.categories.map((c) => c.name));
check('entry without a name is skipped with a warning', p.data.customFields.length === 5 && p.warnings.some((w) => /1 of 6 entries in custom-fields.json were skipped/.test(w)), p.warnings);
check('sanitizer strips unknown fields', !('broken' in p.data.customFields[0]) && Object.keys(p.data.users[0]).sort().join() === 'active,displayName,username');

{
  // The example snapshot offered in Connections: valid as is, and still valid after a hand edit.
  const zipOf = (files) => zipSync(Object.fromEntries(Object.entries(files).map(([f, t]) => [f, strToU8(t)])));
  let ex = await parseSnapshot(zipOf(example), 'cloudfix-example-snapshot.zip');
  check('the example snapshot passes validation', ex.ok && ex.errors.length === 0 && ex.categories.length === 9, ex.errors);
  const edited = { ...example, 'projects.json': JSON.stringify([...JSON.parse(example['projects.json']), { key: 'NEW', name: 'Added by hand' }]) };
  ex = await parseSnapshot(zipOf(edited), 'edited.zip');
  check('an example file edited by hand still passes (no checksums)', ex.ok && ex.data.projects.length === JSON.parse(example['projects.json']).length + 1, ex.errors);
}
p = await parseSnapshot(strToU8('hello'), 'x.zip');
check('non-zip rejected', !p.ok && /not a zip/.test(p.errors[0]), p.errors);
p = await parseSnapshot(zipSync({ 'projects.json': strToU8('[]') }), 'x.zip');
check('zip without manifest.json rejected', !p.ok && /manifest.json was not found/.test(p.errors[0]), p.errors);
p = await parseSnapshot(makeZip(dc, { tweak: (m) => { m.schemaVersion = '2.0'; } }), 'x.zip');
check('unsupported schema version rejected', !p.ok && /version 2.0 is not supported/.test(p.errors[0]), p.errors);
p = await parseSnapshot(makeZip(dc, { tweak: (m) => { m.source.product = 'confluence'; } }), 'x.zip');
check('wrong product rejected', !p.ok && /source.product/.test(p.errors[0]), p.errors);
p = await parseSnapshot(makeZip(dc, { tweak: (m, f) => { delete f['groups.json']; } }), 'x.zip');
check('file listed in manifest but missing → error', !p.ok && p.errors.some((e) => /groups.json \(Groups\) is listed/.test(e)), p.errors);
p = await parseSnapshot(makeZip(dc, { tweak: (m, f) => { f['users.json'] = strToU8(JSON.stringify([{ username: 'evil', displayName: 'Changed' }])); } }), 'x.zip');
check('checksum mismatch → error', !p.ok && p.errors.some((e) => /users.json does not match the checksum/.test(e)), p.errors);
p = await parseSnapshot(makeZip({ projects: dc.projects }, { withHash: false, tweak: (m, f) => { f['projects.json'] = strToU8('{"key":"FIN"}'); } }), 'x.zip');
check('file that is not an array → error', !p.ok && /must contain a JSON array/.test(p.errors[0]), p.errors);
p = await parseSnapshot(makeZip({ projects: dc.projects }, { withHash: false, tweak: (m, f) => { f['projects.json'] = strToU8('[{"key":'); } }), 'x.zip');
check('invalid JSON → error', !p.ok && /projects.json is not valid JSON/.test(p.errors[0]), p.errors);
p = await parseSnapshot(makeZip({ projects: dc.projects }, { tweak: (m, f) => { f['manifest.json'] = strToU8(`\uFEFF${JSON.stringify(m)}`); } }), 'x.zip');
check('manifest with a Windows byte-order mark is accepted', p.ok, p.errors);
p = await parseSnapshot(makeZip({ projects: dc.projects }, { folder: 'export-2026/', tweak: (m, f) => { f['__MACOSX/export-2026/._manifest.json'] = strToU8('junk'); } }), 'x.zip');
check('manifest inside a folder found; macOS metadata ignored', p.ok && p.data.projects.length === 3, p.errors);
p = await parseSnapshot(makeZip({ projects: dc.projects }, { tweak: (m, f) => { m.categories[0].count = 99; m.categories.push({ name: 'boards', file: 'boards.json', status: 'unavailable' }); f['notes.json'] = strToU8('[]'); } }), 'x.zip');
check('count mismatch, unknown category and extra file are warnings, not errors',
  p.ok && p.warnings.some((w) => /says projects.json has 99/.test(w)) && p.warnings.some((w) => /"boards" is not used/.test(w)) && p.warnings.some((w) => /notes.json/.test(w)), p.warnings);
p = await parseSnapshot(makeZip({ groups: dc.groups }, { tweak: (m) => { m.categories[0].status = 'unavailable'; } }), 'x.zip');
check('snapshot with only unavailable categories rejected', !p.ok, p.errors);
p = await parseSnapshot(makeZip({ projects: [{ name: 'no key' }] }), 'x.zip');
check('category where no entry has required fields → error', !p.ok && /None of the 1 entries/.test(p.errors[0]), p.errors);

// ---------- 2. uploading ----------
const parsed = await parseSnapshot(makeZip(dc), 'acme.zip');
const progress = [];
const snap = await uploadSnapshot(parsed, (done, total) => progress.push(`${done}/${total}`));
check('upload returns snapshot details', snap && snap.id && snap.source.title === 'Acme DC' && snap.fileName === 'acme.zip', snap);
check('uploadedBy is the signed-in user', snap.uploadedBy && snap.uploadedBy.displayName === 'Test Admin', snap.uploadedBy);
check('category counts stored', snap.categories.find((c) => c.name === 'customFields').count === 5 && snap.categories.find((c) => c.name === 'users').count === 2, snap.categories);
check('progress reported to the end', progress[progress.length - 1] === '9/9', progress);
check('no pending upload left', !store.has('snapshot:pending'));
check('chunks stored under the snapshot id', keys(`snapshot:${snap.id}:`).length === 9, keys('snapshot:'));
const boot = await run('bootstrap', {});
check('bootstrap returns the active snapshot', boot.snapshot && boot.snapshot.id === snap.id);
check('getSnapshot returns it', (await run('getSnapshot', {})).snapshot.id === snap.id);

// ---------- 3. scan with the snapshot ----------
const scanAll = async (checks = ['config', 'jql', 'workflow', 'permission']) => {
  const { scanId } = await run('startScan', { background: false, checks });
  for (const c of checks) {
    const r = await run('runCheck', { scanId, checkId: c });
    if (r.error) throw new Error(`${c}: ${r.error}`);
  }
  return run('finishScan', { scanId });
};
const scan = await scanAll();
check('scan ok', !scan.error && Array.isArray(scan.findings), scan.error);
// Saved for the UI render test.
const { writeFileSync } = await import('node:fs');
writeFileSync(new URL('./scan-dc.json', import.meta.url), JSON.stringify({
  scan, snapshot: snap, rows: (await run('getComparison', { checkId: 'workflow' })).comparison.rows,
}));
const dcF = scan.findings.filter((f) => f.source === 'snapshot');
const byType = (t) => scan.findings.filter((f) => f.type === t);
console.log('\nData Center comparison findings:');
dcF.forEach((f) => console.log(`  ${f.id.padEnd(10)} ${f.severity.padEnd(8)} ${f.title} (${f.detections}) [${f.projects.join(',')}]`));
console.log('');

const ev = (t) => (byType(t)[0] ? byType(t)[0].evidence.join(' | ') : '');
check('CFG project not migrated: HR only', byType('Project not migrated').length === 1 && /HR/.test(ev('Project not migrated')) && !/FIN|OPS/.test(ev('Project not migrated')), ev('Project not migrated'));
check('CFG field not migrated: Legacy cost center (High), Epic Link not reported', /Legacy cost center/.test(ev('Field not migrated')) && !/Epic Link/.test(ev('Field not migrated')) && byType('Field not migrated')[0].severity === 'High', ev('Field not migrated'));
check('CFG field type changed: Region multiselect → select', /Region: multiselect in Data Center → select/.test(ev('Field type changed')), ev('Field type changed'));
check('CFG option missing: Customer tier "Bronze"', /Customer tier.*"Bronze"/.test(ev('Options not migrated')) && !/Silver/.test(ev('Options not migrated')), ev('Options not migrated'));
check('WF status not migrated: In Review + Waiting, High (used)', byType('Status not migrated')[0] && byType('Status not migrated')[0].severity === 'High' && /In Review/.test(ev('Status not migrated')) && /Waiting/.test(ev('Status not migrated')), ev('Status not migrated'));
check('WF status category changed: Open In Progress → To Do', /Open: In Progress in Data Center → To Do in Cloud/.test(ev('Status category changed')), ev('Status category changed'));
check('WF workflow not migrated: Ops Workflow only', /Ops Workflow/.test(ev('Workflow not migrated')) && !/HR Flow|Unused DC|Finance Core/.test(ev('Workflow not migrated')), ev('Workflow not migrated'));
check('WF transition not migrated: Finance Core · Review', /Finance Core · "Review"/.test(ev('Transition not migrated')) && byType('Transition not migrated')[0].detections === 1, ev('Transition not migrated'));
check('WF transition target changed: Approve', /"Approve": → Done in Data Center/.test(ev('Transition target changed')), ev('Transition target changed'));
check('WF app rules dropped: Approve validators 2 → 1', /"Approve" · validators: 2 in Data Center .* → 1 in Cloud/.test(ev('App rules dropped')), ev('App rules dropped'));
check('WF validators dropped: Close (permission validator ignored)', /"Close": 1 in Data Center \(FieldRequiredValidator\) → 0 in Cloud/.test(ev('Validators dropped')) && !/Approve/.test(ev('Validators dropped')), ev('Validators dropped'));
check('WF unused/not-migrated DC workflows explained in limitations', scan.limitations.some((l) => /1 Data Center workflow not used/.test(l)) && scan.limitations.some((l) => /none of its projects exist in Cloud/.test(l)), scan.limitations);
check('JQL filter not migrated: Release blockers only (private skipped)', /Release blockers/.test(ev('Filter not migrated')) && !/My private|Finance backlog|PMO/.test(ev('Filter not migrated')), ev('Filter not migrated'));
check('JQL filter owner shown with Data Center name', /owner Maria Lee/.test(ev('Filter not migrated')), ev('Filter not migrated'));
check('JQL unresolved user enriched with Data Center user', /mlee.*Data Center user Maria Lee \(inactive in Data Center\)/.test(scan.findings.find((f) => f.id.startsWith('JQL') && f.type === 'Unresolved user').evidence.join('|')));
check('PRM groups used in DC grants: ldap-ops-oncall + finance-approvers, High', (() => { const f = scan.findings.find((x) => x.title.startsWith('Groups used in Data Center')); return f && f.severity === 'High' && f.detections === 2 && /ldap-ops-oncall/.test(f.evidence.join()) && /finance-approvers/.test(f.evidence.join()); })());
check('PRM unused missing group: old-contractors, Low', (() => { const f = scan.findings.find((x) => x.title === 'Data Center groups are missing in Cloud'); return f && f.severity === 'Low' && f.evidence.join() === 'old-contractors (0 members)'; })());
check('PRM scheme not migrated: Finance scheme (HR scheme skipped)', /Finance scheme/.test(ev('Scheme not migrated')) && !/HR scheme/.test(ev('Scheme not migrated')), ev('Scheme not migrated'));
check('PRM grants not migrated: CREATE_ISSUES + projectRole Developers, High; missing group and user grants excluded',
  byType('Grant not migrated')[0] && byType('Grant not migrated')[0].severity === 'High' && byType('Grant not migrated')[0].detections === 2
  && /create issues → group "jira-users"/.test(ev('Grant not migrated')) && /transition issues → projectRole "Developers"/.test(ev('Grant not migrated')), ev('Grant not migrated'));
check('PRM user grants limitation', scan.limitations.some((l) => /1 single-user grant/.test(l)), scan.limitations);
check('Cloud-only findings still reported', byType('Duplicate field').length === 1 && byType('Unsupported operator').length === 1 && byType('Missing status').length === 1);
check('Cloud-only findings marked source cloud', scan.findings.filter((f) => f.source !== 'snapshot').every((f) => f.source === 'cloud'));
check('Finding IDs unique', new Set(scan.findings.map((f) => f.id)).size === scan.findings.length);
check('scan records the snapshot used', scan.snapshot && scan.snapshot.id === snap.id && scan.snapshot.label === 'Acme DC', scan.snapshot);
check('scan has comparison counts for all 4 checks', scan.comparison && ['config', 'jql', 'workflow', 'permission'].every((c) => scan.comparison[c] && typeof scan.comparison[c].Matched === 'number'), scan.comparison);
check('DC rules added to the rules table', scan.rules.some((r) => r.rule === 'Data Center workflows exist in Cloud' && r.failed === 1) && scan.rules.some((r) => r.rule === 'Data Center grants are present in Cloud' && r.failed === 2));

// ---------- 4. side-by-side rows ----------
const ids = new Set(scan.findings.map((f) => f.id));
let allLinked = true;
for (const c of ['config', 'jql', 'workflow', 'permission']) {
  const { comparison } = await run('getComparison', { checkId: c });
  const diffs = comparison.rows.filter((r) => r.status === 'Mismatched' || r.status === 'Missing');
  if (!diffs.every((r) => r.findingId && ids.has(r.findingId))) { allLinked = false; console.log('unlinked', c, diffs.filter((r) => !ids.has(r.findingId))); }
  if (comparison.scanId !== scan.id) allLinked = false;
}
check('every Missing/Mismatched row links to a finding in the scan', allLinked);
const wf = (await run('getComparison', { checkId: 'workflow' })).comparison;
const row = (item) => wf.rows.find((r) => r.item === item);
check('workflow rows: Ops Workflow Missing, Approve target Mismatched, Done Matched',
  row('Ops Workflow').status === 'Missing' && row('Finance Core · Approve').status === 'Mismatched' && row('Done').status === 'Matched' && row('Open').status === 'Mismatched', wf.rows.map((r) => `${r.item}:${r.status}`));
const cfg = (await run('getComparison', { checkId: 'config' })).comparison;
check('config rows: Epic Link matched with replacement note', cfg.rows.some((r) => r.item === 'Epic Link' && r.status === 'Matched' && /Parent/.test(r.note)));
const jq = (await run('getComparison', { checkId: 'jql' })).comparison;
const jrow = (item) => jq.rows.find((r) => r.item === item) || {};
check('jql rows: PMO carry-over Matched (migrated) with a note and a link to the JQL finding',
  jrow('PMO carry-over').status === 'Matched' && /fails validation/.test(jrow('PMO carry-over').note) && ids.has(jrow('PMO carry-over').findingId), jrow('PMO carry-over'));
check('jql rows: Finance board Mismatched (2 broken gadgets), Exec overview Missing, counts add up',
  jrow('Finance board').status === 'Mismatched' && /2 gadgets/.test(jrow('Finance board').note) && jrow('Exec overview').status === 'Missing'
  && jq.counts.Missing === 2 && jq.counts.Matched === 2 && jq.counts.Mismatched === 1, jq.counts);
check('JQL dashboard not migrated: Exec overview only (private skipped)', /Exec overview/.test(ev('Dashboard not migrated')) && !/Finance board|My stuff/.test(ev('Dashboard not migrated')), ev('Dashboard not migrated'));
check('JQL broken gadget filters: Carry-over fails validation, Blockers filter missing; Backlog and Welcome fine',
  /gadget "Carry-over" → filter "PMO carry-over" fails JQL validation/.test(ev('Broken gadget filter')) && /gadget "Blockers" → filter "Release blockers" is not in Cloud/.test(ev('Broken gadget filter'))
  && !/Backlog|Welcome/.test(ev('Broken gadget filter')) && byType('Broken gadget filter')[0].severity === 'High', ev('Broken gadget filter'));
const bad = await run('getComparison', { checkId: 'nope' });
check('getComparison rejects unknown check', !!bad.error);

// ---------- 5. re-check a Data Center finding ----------
const missingField = byType('Field not migrated')[0];
let r = await run('recheckFinding', { findingId: missingField.id });
check('re-check DC finding while still missing', r.stillDetected === true, r);
fixtures.fields.push({ id: 'customfield_9', name: 'Legacy cost center', schema: { custom: 'textfield' } });
r = await run('recheckFinding', { findingId: missingField.id });
check('re-check DC finding after the field is created → validated', r.stillDetected === false && r.edit.validated === true, r);
fixtures.fields.pop();

// ---------- 6. upload safety ----------
bridgeContext.accountId = 'someone-else';
let res;
try { res = await uploadSnapshot(parsed); } catch (e) { res = e; }
check('non-admin cannot upload', res instanceof Error && /administrators only/.test(res.message), String(res));
bridgeContext.accountId = 'admin-1';

res = await run('snapshotBegin', { manifest: { schemaVersion: '1.0', source: { product: 'jira-datacenter' }, categories: [{ name: 'projects' }] }, categories: [{ name: 'groups', chunks: 1 }] });
check('begin rejects a category not in the manifest', res.error && /not in manifest.json/.test(res.error), res);
res = await run('snapshotBegin', { manifest: { schemaVersion: '9', source: { product: 'jira-datacenter' }, categories: [{ name: 'projects' }] }, categories: [{ name: 'projects', chunks: 1 }] });
check('begin re-checks the manifest on the server', res.error && /not supported/.test(res.error), res);
const m1 = { schemaVersion: '1.0', source: { product: 'jira-datacenter', title: 'Try' }, categories: [{ name: 'projects' }, { name: 'groups' }] };
const begin1 = await run('snapshotBegin', { manifest: m1, fileName: 'a.zip', categories: [{ name: 'projects', chunks: 2 }, { name: 'groups', chunks: 1 }] });
res = await run('snapshotPut', { uploadId: begin1.uploadId, category: 'projects', index: 5, items: [] });
check('put rejects a chunk number outside the plan', res.error && /chunk number/.test(res.error), res);
res = await run('snapshotPut', { uploadId: begin1.uploadId, category: 'projects', index: 0, items: [{ key: 'fin', name: 'F', secret: 'x', __proto__x: 1 }, { nope: true }] });
check('put accepts a chunk', !res.error, res);
const stored = JSON.parse(store.get(`snapshot:${begin1.uploadId}:projects:0`));
check('server re-cleans chunk entries (extra fields dropped, invalid dropped, key upper-cased)', stored.length === 1 && stored[0].key === 'FIN' && !('secret' in stored[0]), stored);
res = await run('snapshotPut', { uploadId: begin1.uploadId, category: 'projects', index: 1, items: [{ key: 'X', name: 'y'.repeat(250000) }] });
check('oversized entry is trimmed by the sanitizer', !res.error && JSON.parse(store.get(`snapshot:${begin1.uploadId}:projects:1`))[0].name.length === 255, res);
res = await run('snapshotCommit', { uploadId: begin1.uploadId });
check('commit refuses an incomplete upload', res.error && /did not finish/.test(res.error), res);
check('active snapshot unchanged by the unfinished upload', (await run('getSnapshot', {})).snapshot.id === snap.id);
const begin2 = await run('snapshotBegin', { manifest: m1, fileName: 'b.zip', categories: [{ name: 'projects', chunks: 1 }] });
check('a new upload clears the abandoned upload\'s chunks', keys(`snapshot:${begin1.uploadId}:`).length === 0, keys(`snapshot:${begin1.uploadId}:`));
res = await run('snapshotPut', { uploadId: begin1.uploadId, category: 'projects', index: 0, items: [] });
check('the replaced upload can no longer send chunks', res.error && /replaced or has expired/.test(res.error), res);
await run('snapshotRemove', {});
check('remove also clears an upload in progress', !store.has('snapshot:pending') && keys(`snapshot:${begin2.uploadId}:`).length === 0);

// ---------- 7. large snapshot in several chunks, and replacing a snapshot ----------
const before = bridgeLog.length;
const many = Array.from({ length: 20000 }, (_, i) => ({ username: `user${i}`, displayName: `User Number ${i}`, active: i % 7 !== 0 }));
const bigParsed = await parseSnapshot(makeZip({ ...dc, users: many }), 'big.zip');
const big = await uploadSnapshot(bigParsed);
const puts = bridgeLog.slice(before).filter((l) => l.name === 'snapshotPut');
check('20,000 users uploaded in several chunks under 100 KB each', puts.length > 8 && puts.every((l) => l.bytes < 100000) && big.categories.find((c) => c.name === 'users').count === 20000, { puts: puts.length, max: Math.max(...puts.map((l) => l.bytes)) });
const userChunks = keys(`snapshot:${big.id}:users:`);
check('every stored chunk fits a storage value', [...store.entries()].filter(([k]) => k.startsWith(`snapshot:${big.id}:`)).every(([, v]) => v.length < 240 * 1024) && userChunks.length > 1);
const scan2 = await scanAll(['jql']);
check('scan reads every chunk back (users from the last chunk resolve)', !scan2.error && scan2.snapshot.id === big.id);
const second = await uploadSnapshot(parsed);
check('replacing the snapshot deletes the previous chunks', keys(`snapshot:${big.id}:`).length === 0 && keys(`snapshot:${second.id}:`).length === 9);

// ---------- 8. partial snapshot ----------
const partial = await uploadSnapshot(await parseSnapshot(makeZip({ statuses: dc.statuses }), 'statuses-only.zip'));
const scan3 = await scanAll(['workflow', 'permission']);
check('partial snapshot: statuses compared', scan3.findings.some((f) => f.type === 'Status not migrated'));
check('partial snapshot: workflow and permission comparisons marked unavailable',
  scan3.rules.some((r) => r.rule === 'Data Center workflows exist in Cloud' && r.unavailable) && scan3.rules.some((r) => r.rule === 'Data Center groups exist in Cloud' && r.unavailable));
check('partial snapshot: no workflow/permission DC findings', !scan3.findings.some((f) => ['Workflow not migrated', 'Grant not migrated', 'Group not migrated'].includes(f.type)));
check('partial snapshot details', partial.categories.length === 1 && partial.categories[0].name === 'statuses');
check('comparisons of checks not in the scan are cleared', !store.has('scan:latest:cmp:config') && store.has('scan:latest:cmp:workflow'));

// ---------- 9. removing the snapshot ----------
const wfFinding = scan3.findings.find((f) => f.type === 'Status not migrated');
r = await run('snapshotRemove', {});
check('remove reports removal and clears storage', r.removed === true && keys('snapshot:').length === 0, keys('snapshot:'));
r = await run('recheckFinding', { findingId: wfFinding.id });
check('re-check of a DC finding without a snapshot explains what to do', r.error && /Upload a Data Center snapshot again/.test(r.error), r);
const scan4 = await scanAll();
check('scan without a snapshot: no comparison and no DC findings', scan4.comparison === null && scan4.snapshot === null && !scan4.findings.some((f) => f.source === 'snapshot'), { c: scan4.comparison, s: scan4.snapshot });
check('scan without a snapshot clears stored comparisons', keys('scan:latest:cmp:').length === 0, keys('scan:latest:cmp:'));
check('no temporary scan keys left', keys('scan:').every((k) => k === 'scan:latest'), keys('scan:'));

// ---------- 10. the sample zip shipped with the app ----------
const { readFileSync } = await import('node:fs');
const sample = await parseSnapshot(new Uint8Array(readFileSync(new URL('../../../static/CloudFix/samples/cloudfix-snapshot-sample.zip', import.meta.url))), 'cloudfix-snapshot-sample.zip');
check('sample snapshot zip is valid (9 categories, checksums verified, no warnings)', sample.ok && sample.categories.length === 9 && sample.warnings.length === 0, { e: sample.errors, w: sample.warnings });
const sampleUp = await uploadSnapshot(sample);
check('sample snapshot uploads', sampleUp && sampleUp.categories.length === 9 && sampleUp.source.title === 'Example Corp Jira (sample)', sampleUp);
const scan5 = await scanAll();
check('scan with the sample snapshot completes', !scan5.error && scan5.findings.some((f) => f.source === 'snapshot'), scan5.error);
console.log(`  sample scan: ${scan5.findings.filter((f) => f.source === 'snapshot').length} comparison findings, counts ${JSON.stringify(scan5.comparison)}`);

// ---------- 11. Cloud defaults: default groups, built-in fields, team-managed statuses ----------
await run('snapshotRemove', {});
const saved = { groups: fixtures.groups, fields: fixtures.fields, statuses: fixtures.statuses, allStatuses: fixtures.allStatuses, schemes: fixtures.schemes };
fixtures.groups = [
  { name: 'jira-admins-explified', groupId: 'ga' }, { name: 'jira-software-users-explified', groupId: 'gs' },
  { name: 'jira-servicemanagement-users-explified', groupId: 'gj' }, { name: 'site-admins', groupId: 'gx' },
];
fixtures.schemes = [{ id: 7, name: 'Default Permission Scheme', permissions: [
  { id: 1, permission: 'ADMINISTER_PROJECTS', holder: { type: 'group', parameter: 'jira-admins-explified', value: 'ga', group: { name: 'jira-admins-explified', groupId: 'ga' } } },
  { id: 2, permission: 'BROWSE_PROJECTS', holder: { type: 'group', parameter: 'jira-software-users-explified', value: 'gs', group: { name: 'jira-software-users-explified', groupId: 'gs' } } },
] }];
fixtures.fields = [
  { id: 'customfield_10273', name: 'Affected services', schema: { custom: 'com.atlassian.jira.plugins.service-entity:service-entity-field-cftype' } },
  { id: 'customfield_10300', name: 'Severity', schema: { custom: `${T}:select` } },
];
fixtures.statuses = [{ id: '1', name: 'Done', statusReference: '1', statusCategory: 'DONE', scope: { type: 'GLOBAL' } }];
fixtures.allStatuses = [
  { id: '1', name: 'Done', statusCategory: { key: 'done' }, scope: { type: 'GLOBAL' } },
  { id: '10001', name: 'To Do', statusCategory: { key: 'new' }, scope: { type: 'PROJECT', project: { id: '10000' } } },
  { id: '10002', name: 'To Do', statusCategory: { key: 'new' }, scope: { type: 'PROJECT', project: { id: '10001' } } },
  { id: '10003', name: 'In Progress', statusCategory: { key: 'indeterminate' }, scope: { type: 'PROJECT', project: { id: '10001' } } },
];
const defaults = {
  projects: [{ key: 'FIN', name: 'Finance' }],
  statuses: [{ name: 'To Do', category: 'new' }, { name: 'In Progress', category: 'indeterminate' }, { name: 'Done', category: 'done' }],
  customFields: [
    { id: 'customfield_10500', name: 'Affected Services', type: `${T}:multiselect`, contexts: [] },
    { id: 'customfield_10501', name: 'Severity', type: `${T}:multiselect`, contexts: [] },
  ],
  groups: [{ name: 'jira-administrators', memberCount: 3 }, { name: 'jira-software-users', memberCount: 50 }, { name: 'jira-servicedesk-users', memberCount: 4 }, { name: 'jira-developers', memberCount: 9 }],
  permissionSchemes: [{ name: 'Default Permission Scheme', projects: ['FIN'], grants: [
    { permission: 'ADMINISTER_PROJECTS', holderType: 'group', holder: 'jira-administrators' },
    { permission: 'BROWSE_PROJECTS', holderType: 'group', holder: 'jira-software-users' },
  ] }],
};
await uploadSnapshot(await parseSnapshot(makeZip(defaults), 'defaults.zip'));
const scan6 = await scanAll(['config', 'workflow', 'permission']);
const t6 = (t) => scan6.findings.filter((f) => f.type === t);
const ev6 = (t) => t6(t).map((f) => f.evidence.join(' | ')).join(' || ');
check('default groups: jira-administrators / jira-software-users / jira-servicedesk-users match Cloud defaults',
  !/jira-administrators|jira-software-users|jira-servicedesk-users/.test(ev6('Group not migrated')) && /jira-developers/.test(ev6('Group not migrated')), ev6('Group not migrated'));
const prm6 = (await run('getComparison', { checkId: 'permission' })).comparison.rows;
check('default group row notes the Cloud group', prm6.some((r) => r.item === 'jira-administrators' && r.status === 'Matched' && /jira-admins-explified/.test(r.note)), prm6);
check('grants to default groups match the Cloud default groups', t6('Grant not migrated').length === 0, ev6('Grant not migrated'));
check('built-in JSM field with the same name → name clash, not type change',
  /Affected Services: multiselect in Data Center · Cloud has built-in service-entity-field-cftype/.test(ev6('Field name clash')) && !/Affected/.test(ev6('Field type changed')), { clash: ev6('Field name clash'), type: ev6('Field type changed') });
check('same-namespace type difference still reported as a type change', /Severity: multiselect in Data Center → select/.test(ev6('Field type changed')), ev6('Field type changed'));
check('team-managed "To Do" and "In Progress" found in Cloud', t6('Status not migrated').length === 0 && t6('Status category changed').length === 0, ev6('Status not migrated'));
check('team-managed copies are not reported as duplicate statuses', t6('Duplicate status').length === 0, ev6('Duplicate status'));
Object.assign(fixtures, saved);

// ---------- 11b. a group used only by a scheme whose projects are not in Cloud is not High ----------
await run('snapshotRemove', {});
await uploadSnapshot(await parseSnapshot(makeZip({
  projects: [{ key: 'FIN', name: 'Finance' }, { key: 'XYZ', name: 'Not migrated' }],
  groups: [{ name: 'finance-team', memberCount: 18 }, { name: 'ldap-ops-oncall', memberCount: 8 }],
  permissionSchemes: [
    { name: 'XYZ scheme', projects: ['XYZ'], grants: [{ permission: 'BROWSE_PROJECTS', holderType: 'group', holder: 'finance-team' }] },
    { name: 'Default scheme', projects: ['FIN'], grants: [{ permission: 'EDIT_ISSUES', holderType: 'group', holder: 'ldap-ops-oncall' }] },
  ],
}), 'scope.zip'));
const scan11b = await scanAll(['permission']);
const used11b = scan11b.findings.find((f) => f.key === undefined && f.title.startsWith('Groups used in Data Center'));
const other11b = scan11b.findings.find((f) => f.title === 'Data Center groups are missing in Cloud');
check('group used only by a scheme of a project not in Cloud is reported as Low, a group used in Cloud as High',
  used11b && /ldap-ops-oncall/.test(used11b.evidence.join()) && !/finance-team/.test(used11b.evidence.join())
  && other11b && /finance-team/.test(other11b.evidence.join()), { used: used11b && used11b.evidence, other: other11b && other11b.evidence });

// ---------- 12. test snapshot made from Cloud: comparing Cloud with itself shows no differences ----------
await run('snapshotRemove', {});
const saved12 = { allStatuses: fixtures.allStatuses, gadgets: fixtures.gadgets, workflows: fixtures.workflows, schemes: fixtures.schemes, fields: fixtures.fields, fieldOptions: fixtures.fieldOptions };
// Two select fields with exactly the same name and type, with different options.
fixtures.fields = [...fixtures.fields, { id: 'customfield_5', name: 'Customer tier', schema: { custom: 'select' } }];
fixtures.fieldOptions = { ...fixtures.fieldOptions, customfield_5: ['Platinum'] };
fixtures.allStatuses = [
  { id: '1', name: 'Open', statusCategory: { key: 'new' }, scope: { type: 'GLOBAL' } },
  { id: '10001', name: 'To Do', statusCategory: { key: 'new' }, scope: { type: 'PROJECT', project: { id: '10000' } } },
  { id: '10002', name: 'To Do', statusCategory: { key: 'new' }, scope: { type: 'PROJECT', project: { id: '10001' } } },
  { id: '10003', name: 'Review', statusCategory: { key: 'indeterminate' }, scope: { type: 'PROJECT', project: { id: '10001' } } },
];
fixtures.gadgets = { 100: [{ id: 1, title: 'Carry-over', moduleKey: 'com.atlassian.jira.gadgets:filter-results-gadget' }, { id: 2, title: 'Intro', uri: 'rest/gadgets/1.0/g/intro.xml' }] };
// A second workflow with app rules, a global transition and duplicate transition names.
fixtures.workflows = [...fixtures.workflows, {
  id: 'w3', name: 'Ops Flow', statuses: [{ statusReference: '1' }, { statusReference: '10002' }, { statusReference: '2' }],
  transitions: [
    { id: '21', name: 'Start', toStatusReference: '10002', links: [{ fromStatusReference: '1' }], validators: [{ ruleKey: 'system:validate-field-value' }, { ruleKey: 'forge:app-x:check' }], actions: [{ ruleKey: 'connect:com.jmwe:copy-field' }], conditions: { conditions: [{ ruleKey: 'system:restrict-issue-transition' }], conditionGroups: [{ conditions: [{ ruleKey: 'connect:com.sr:cond' }] }] } },
    { id: '22', name: 'Done', toStatusReference: '2', links: [{ fromStatusReference: '10002' }], validators: [], actions: [], conditions: null },
    { id: '23', name: 'Done', toStatusReference: '3', links: [], validators: [{ ruleKey: 'com.example.dotted.rule' }], actions: [], conditions: null },
  ],
  usages: [{ projectId: '10001', issueTypeIds: [] }],
}, {
  // Same name as the workflow above, used by another project (as team-managed spaces do), with other transitions.
  id: 'w4', name: 'Ops Flow', statuses: [{ statusReference: '1' }, { statusReference: '2' }],
  transitions: [{ id: '31', name: 'Escalate', toStatusReference: '2', links: [{ fromStatusReference: '1' }], validators: [], actions: [], conditions: null }],
  usages: [{ projectId: '10000', issueTypeIds: ['2'] }],
}];
fixtures.schemes = [...fixtures.schemes, { id: 2, name: 'Ops scheme', permissions: [
  { id: 1, permission: 'BROWSE_PROJECTS', holder: { type: 'projectRole', parameter: '10002', projectRole: { name: 'Developers' } } },
  { id: 2, permission: 'ADMINISTER_PROJECTS', holder: { type: 'projectLead' } },
  { id: 3, permission: 'CREATE_ISSUES', holder: { type: 'group', value: 'g1', group: { name: 'jira-users', groupId: 'g1' } } },
] }];
const { buildTestSnapshot } = await import('../../static/CloudFix/src/testSnapshot.js');
const steps12 = [];
const built = await buildTestSnapshot({ site: { baseUrl: 'https://acme.atlassian.net', host: 'acme.atlassian.net' }, onProgress: (p) => steps12.push(p.category) });
check('test snapshot built with every category and no failures', Object.keys(built.failed).length === 0 && Object.keys(built.counts).length === 9, { failed: built.failed, counts: built.counts });
check('test snapshot reports progress for each category', ['projects', 'statuses', 'workflows', 'customFields', 'filters', 'permissionSchemes', 'groups', 'users', 'dashboards'].every((c) => steps12.includes(c)), [...new Set(steps12)]);
check('test snapshot file name', built.fileName.startsWith('cloudfix-test-snapshot-acme-atlassian-net-') && built.fileName.endsWith('.zip'), built.fileName);
const tp = await parseSnapshot(built.bytes, built.fileName);
check('test snapshot parses with no errors or warnings, product jira-cloud', tp.ok && tp.warnings.length === 0 && tp.summary.source.product === 'jira-cloud' && tp.categories.length === 9, { e: tp.errors, w: tp.warnings });
check('team-managed "To Do" copies become one status', tp.data.statuses.filter((s) => s.name === 'To Do').length === 1 && tp.data.statuses.find((s) => s.name === 'To Do').category === 'new', tp.data.statuses);
check('workflow rules carry their app, system rules none', (() => {
  const t = tp.data.workflows.find((w) => w.name === 'Ops Flow').transitions[0];
  return t.validators.find((r) => r.type === 'forge:app-x:check').app === 'forge:app-x' && !t.validators.find((r) => r.type === 'system:validate-field-value').app
    && t.conditions.length === 2 && t.postFunctions[0].app === 'connect:com.jmwe' && t.from[0] === 'Open' && t.to === 'To Do';
})(), tp.data.workflows);
check('select options exported per context', tp.data.customFields.find((f) => f.name === 'Customer tier').contexts[0].options.join() === 'Gold,Silver');
check('dashboard gadgets exported', tp.data.dashboards.find((d) => d.name === 'Finance board').gadgets.length === 2);
await uploadSnapshot(tp);
const self = await scanAll();
const selfDc = self.findings.filter((f) => f.source === 'snapshot');
console.log(`  self-comparison counts ${JSON.stringify(self.comparison)}`);
check('comparing Cloud with its own test snapshot: no Data Center findings', selfDc.length === 0, selfDc.map((f) => `${f.title}: ${f.evidence.join(' | ')}`));
check('comparing Cloud with its own test snapshot: every row Matched, none missing, mismatched or unavailable',
  ['config', 'jql', 'workflow', 'permission'].every((c) => self.comparison[c].Mismatched === 0 && self.comparison[c].Missing === 0 && self.comparison[c].Unavailable === 0 && self.comparison[c].Matched > 0), self.comparison);
for (const c of ['config', 'jql', 'workflow', 'permission']) {
  const rows = (await run('getComparison', { checkId: c })).comparison.rows.filter((r) => r.status !== 'Matched');
  if (rows.length) console.log('  unexpected rows', c, rows);
}
check('Cloud-only findings are still reported next to the clean comparison', self.findings.some((f) => f.type === 'Missing status') && self.findings.some((f) => f.type === 'Unsupported operator'));
const selfJql = (await run('getComparison', { checkId: 'jql' })).comparison.rows;
check('a migrated filter with failing JQL is Matched with a note and a link', selfJql.some((r) => r.item === 'PMO carry-over' && r.status === 'Matched' && /fails validation/.test(r.note) && r.findingId), selfJql.filter((r) => r.item === 'PMO carry-over'));

// ---------- 12b. the same test snapshot labelled as a Data Center export (scripts/cloud-sample.mjs) ----------
const { relabelAsDataCenter } = await import('../../scripts/lib/sample.mjs');
const dcCopy = relabelAsDataCenter(built.bytes);
const dp = await parseSnapshot(dcCopy.bytes, 'cloudfix-snapshot-acme-atlassian-net-dc.zip');
check('relabelled sample parses with no errors or warnings, product jira-datacenter', dp.ok && dp.warnings.length === 0 && dp.summary.source.product === 'jira-datacenter' && dp.categories.length === 9, { e: dp.errors, w: dp.warnings });
check('relabelled sample keeps every data file and checksum', dp.manifest.categories.every((c) => {
  const t = tp.manifest.categories.find((x) => x.name === c.name);
  return t && t.sha256 === c.sha256 && t.count === c.count && t.status === c.status;
}), dp.manifest.categories);
check('relabelled sample gives the app exactly the same data', Object.keys(tp.data).every((c) => JSON.stringify(tp.data[c]) === JSON.stringify(dp.data[c])) && Object.keys(dp.data).length === Object.keys(tp.data).length);
check('relabelled sample title names the site', dp.summary.source.title === 'acme.atlassian.net (Cloud data in Data Center format)', dp.summary.source);
let notCloud = '';
try { relabelAsDataCenter(dcCopy.bytes); } catch (e) { notCloud = e.message; }
check('a zip that is not a Cloud test snapshot is refused', /not a Cloud test snapshot/.test(notCloud), notCloud);
await uploadSnapshot(dp);
check('stored snapshot is the Data Center one', (await run('getSnapshot', {})).snapshot.source.product === 'jira-datacenter', (await run('getSnapshot', {})).snapshot.source);
const asDc = await scanAll();
const asDcFindings = asDc.findings.filter((f) => f.source === 'snapshot');
console.log(`  as Data Center: comparison counts ${JSON.stringify(asDc.comparison)}`);
check('Cloud data uploaded as a Data Center export: no Data Center findings', asDcFindings.length === 0, asDcFindings.map((f) => `${f.title}: ${f.evidence.join(' | ')}`));
check('Cloud data uploaded as a Data Center export: same comparison counts as the test snapshot', JSON.stringify(asDc.comparison) === JSON.stringify(self.comparison), { dc: asDc.comparison, cloud: self.comparison });
check('Cloud data uploaded as a Data Center export: same findings as the test snapshot',
  JSON.stringify(asDc.findings.map((f) => [f.id, f.type, f.detections])) === JSON.stringify(self.findings.map((f) => [f.id, f.type, f.detections])));

// The command-line script, on a test snapshot file.
{
  const { mkdirSync: mk, writeFileSync: wf, readFileSync: rf, existsSync: ex } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const dir = fileURLToPath(new URL('./sample/', import.meta.url));
  mk(dir, { recursive: true });
  wf(`${dir}cloudfix-test-snapshot-acme.zip`, built.bytes);
  const script = fileURLToPath(new URL('../../../scripts/cloud-sample.mjs', import.meta.url));
  const cli = spawnSync(process.execPath, [script, `${dir}cloudfix-test-snapshot-acme.zip`, '--out', `${dir}acme-dc.zip`], { encoding: 'utf8' });
  check('cloud-sample script writes the Data Center sample', cli.status === 0 && ex(`${dir}acme-dc.zip`) && /labelled as Jira Data Center/.test(cli.stdout), { status: cli.status, out: cli.stdout, err: cli.stderr });
  const cp = await parseSnapshot(new Uint8Array(rf(`${dir}acme-dc.zip`)), 'acme-dc.zip');
  check('script output opens in the app as Data Center with the same data', cp.ok && cp.summary.source.product === 'jira-datacenter' && Object.keys(tp.data).every((c) => JSON.stringify(tp.data[c]) === JSON.stringify(cp.data[c])), cp.errors);
  const again = spawnSync(process.execPath, [script, `${dir}acme-dc.zip`, '--out', `${dir}again.zip`], { encoding: 'utf8' });
  check('script refuses a zip that is already labelled as Data Center', again.status === 1 && /not a Cloud test snapshot/.test(again.stderr) && !ex(`${dir}again.zip`), { status: again.status, err: again.stderr });
}
Object.assign(fixtures, saved12);

// Disconnect removes the uploaded snapshot (all its chunks) with the scan results.
{
  const had = (await run('getSnapshot', {})).snapshot;
  const r = await run('disconnectSite', {});
  const left = keys('snapshot:');
  check('disconnect removes the uploaded snapshot and every chunk', Boolean(had) && r.connection && r.connection.disconnected && left.length === 0 && keys('scan:').length === 0, left);
  const up = await run('snapshotBegin', {});
  check('a snapshot cannot be uploaded while disconnected', /disconnected from this site/.test(up.error || ''), up);
  const c = await run('connectSite', {});
  check('after connecting, no snapshot is active', c.connection === null && (await run('getSnapshot', {})).snapshot === null);
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
process.exit(failures ? 1 : 0);
