import { writeFileSync } from 'fs';
import { handler, scanWorker } from '../../src/index.js';
import { fixtures, calls } from './forge-api.js';
import { store } from './forge-kvs.js';
import { pushed, deliverAll, queueState } from './forge-events.js';

const ctx = { accountId: 'admin-1' };
const run = (name, payload) => handler[name]({ payload, context: ctx });
let failures = 0;
const check = (label, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra !== undefined ? `  → ${JSON.stringify(extra)}` : ''}`);
  if (!cond) failures += 1;
};

const boot = await run('bootstrap', {});
check('bootstrap returns admin + site', boot.isAdmin === true && boot.site.host === 'acme.atlassian.net', boot.site);

const inv = await run('getInventory', {});
check('inventory counts', inv.filters === 4 && inv.customFields === 4 && inv.workflows === 2 && inv.groups === 1 && inv.schemes === 1, inv);

const { scanId } = await run('startScan', { background: false, checks: ['config', 'jql', 'workflow', 'permission'] });
check('startScan returns id', /^[a-z0-9]{8,32}$/.test(scanId), scanId);
for (const c of ['config', 'jql', 'workflow', 'permission']) {
  const r = await run('runCheck', { scanId, checkId: c });
  check(`runCheck ${c}`, !r.error && typeof r.objects === 'number', r);
}
const scan = await run('finishScan', { scanId });
writeFileSync(process.argv[2], JSON.stringify(scan));
check('finishScan ok', !scan.error && Array.isArray(scan.findings), scan.error);
const byType = Object.fromEntries(scan.findings.map((f) => [f.type, f]));
console.log('\nFindings:');
scan.findings.forEach((f) => console.log(`  ${f.id.padEnd(11)} ${f.severity.padEnd(8)} score ${f.score}  ${f.title}  [${f.projects.join(',')}] (${f.detections})`));
console.log('');

check('JQL: unsupported WAS operator found, Critical (has subscriptions)', byType['Unsupported operator'] && byType['Unsupported operator'].severity === 'Critical');
const jqlUser = scan.findings.find((f) => f.id.startsWith('JQL') && f.type === 'Unresolved user');
check('JQL: unresolved user found', !!jqlUser && jqlUser.evidence.some((e) => e.includes('mlee')));
check('JQL: projects extracted from JQL', byType['Unsupported operator'].projects.includes('PMO'), byType['Unsupported operator'].projects);
check('JQL: inactive filter owner found', !!byType['Inactive owner']);
check('CFG: duplicate "Customer tier" High', byType['Duplicate field'] && byType['Duplicate field'].severity === 'High');
check('CFG: leftover (migrated) name found (Region)', byType['Migration naming'] && byType['Migration naming'].evidence[0].includes('Region'));
check('WF: transition to missing status 99 found', byType['Missing status'] && byType['Missing status'].evidence[0].includes('99'));
check('WF: missing status maps project FIN', byType['Missing status'].projects.includes('FIN'));
check('WF: app rule found (connect:com.acme.ledger)', byType['App-provided rule'] && byType['App-provided rule'].title.includes('connect:com.acme.ledger'));
check('WF: system rule NOT reported as app', !scan.findings.some((f) => f.title.includes('system:')));
check('WF: duplicate Done status', !!byType['Duplicate status']);
check('WF: unused workflow "Old workflow"', byType['Unused workflow'] && byType['Unused workflow'].evidence.includes('Old workflow'));
check('PRM: missing group ldap-ops-oncall', byType['Missing group'] && byType['Missing group'].evidence[0].includes('ldap-ops-oncall'));
check('PRM: anonymous BROWSE High', byType['Anonymous access'] && byType['Anonymous access'].severity === 'High');
const pu = scan.findings.find((f) => f.id.startsWith('PRM') && f.type === 'Unresolved user');
check('PRM: inactive + unknown users (2), active user not flagged', pu && pu.detections === 2 && !pu.evidence.join().includes('Sam Lee'), pu && pu.evidence);
const req = byType['Required field not on screen'];
check('CFG: required Story points missing from "Bug Create Screen" for FIN Bug only (Critical)',
  req && req.severity === 'Critical' && req.evidence.length === 1 && /"Story points" \(customfield_3\) is required but not on create screen "Bug Create Screen" · FIN Bug$/.test(req.evidence[0]) && req.projects.join() === 'FIN', req && req.evidence);
check('CFG: hidden required fields, implicit fields and the default configuration are not reported', req && !/Customer tier|Issue Type|Reporter|OPS/.test(req.evidence.join()));
check('CFG: create-screen rule recorded', scan.rules.some((r) => r.rule === 'Required fields are on create screens' && r.checked === 3 && r.failed === 1), scan.rules.filter((r) => r.area === 'Screens'));
check('JQL: dashboard owned by a deactivated user', byType['Inactive dashboard owner'] && /Old ops wall.*Old Admin/.test(byType['Inactive dashboard owner'].evidence[0]) && byType['Inactive dashboard owner'].detections === 1);
check('JQL: dashboard shared with a project that no longer exists', byType['Broken dashboard sharing'] && byType['Broken dashboard sharing'].evidence.length === 1 && /Old ops wall/.test(byType['Broken dashboard sharing'].evidence[0]));
check('Rules recorded for every check', ['config', 'jql', 'workflow', 'permission'].every((c) => scan.rules.some((r) => r.checkId === c)));
check('Scan stored and temp keys cleaned', store.has('scan:latest') && [...store.keys()].every((k) => !k.startsWith(`scan:${scanId}`)), [...store.keys()]);
check('Finding IDs unique', new Set(scan.findings.map((f) => f.id)).size === scan.findings.length);

// Finding page data: score parts, affected objects and the Cloud result
check('every score is the sum of its four parts (max 100)', scan.findings.every((f) => f.priority && f.score === f.priority.severity + f.priority.reach + f.priority.breadth + f.priority.confidence && f.score <= 100),
  scan.findings.filter((f) => !f.priority).map((f) => f.id));
const ms = byType['Missing status'];
check('Critical FIN finding: severity 40, one project 18, one detection 6, direct evidence 10', ms.priority.severity === 40 && ms.priority.reach === 18 && ms.priority.breadth === 6 && ms.priority.confidence === 10 && ms.score === 74, ms.priority);
check('a finding with a limitation has lower evidence confidence', byType['App-provided rule'].priority.confidence === 6 && byType['Required field not on screen'].priority.confidence === 6);
check('site-wide findings count half reach', byType['Duplicate status'].priority.reach === 15 && byType['Duplicate status'].projects.length === 0);
check('every finding lists affected objects and a Cloud result', scan.findings.every((f) => Array.isArray(f.objects) && f.objects.length > 0 && f.objectCount >= f.objects.length && f.result),
  scan.findings.filter((f) => !(f.objects && f.objects.length)).map((f) => f.type));
check('workflow object opens the workflow in Jira admin', ms.objects[0].kind === 'WF' && ms.objects[0].path.startsWith('/secure/admin/workflows/ViewWorkflowSteps.jspa?workflowMode=live&workflowName='), ms.objects);
check('object detail counts the detections on it', /1 broken transition/.test(ms.objects[0].detail), ms.objects[0]);
check('custom field object links to its configuration page', byType['Duplicate field'].objects.every((o) => o.kind === 'CF' && /customFieldId=\d+$/.test(o.path)), byType['Duplicate field'].objects);
check('screen object links to the create screen', byType['Required field not on screen'].objects[0].kind === 'SC' && /ConfigureFieldScreen\.jspa\?id=/.test(byType['Required field not on screen'].objects[0].path) && /Story points/.test(byType['Required field not on screen'].objects[0].detail), byType['Required field not on screen'].objects);
check('filter and dashboard objects link to them', byType['Inactive owner'].objects.every((o) => /^\/issues\/\?filter=/.test(o.path)) && byType['Inactive dashboard owner'].objects.every((o) => /^\/jira\/dashboards\//.test(o.path)));
check('missing group is listed with the scheme that grants it', byType['Missing group'].objects.some((o) => o.kind === 'GR' && o.missing) && byType['Missing group'].objects.some((o) => o.kind === 'PS' && /EditPermissions/.test(o.path)), byType['Missing group'].objects);

// IDs stay stable across scans
const s2 = (await run('startScan', { background: false, checks: ['config'] })).scanId;
await run('runCheck', { scanId: s2, checkId: 'config' });
const scan2 = await run('finishScan', { scanId: s2 });
check('Finding IDs stable across scans', scan2.findings.every((f) => scan.findings.some((g) => g.id === f.id)));
// restore full scan as latest for the following tests
const s3 = (await run('startScan', { background: false, checks: ['config', 'jql', 'workflow', 'permission'] })).scanId;
for (const c of ['config', 'jql', 'workflow', 'permission']) await run('runCheck', { scanId: s3, checkId: c });
await run('finishScan', { scanId: s3 });

// Edits
const fid = byType['Duplicate field'].id;
let r = await run('updateFinding', { findingId: fid, patch: { status: 'Resolved' } });
check('Resolved blocked before re-check', r.error && /re-run/i.test(r.error), r.error);
r = await run('updateFinding', { findingId: fid, patch: { status: 'In Progress', owner: { accountId: 'u-ok', displayName: 'Sam Lee' } } });
check('status + owner saved', r.edit && r.edit.status === 'In Progress' && r.edit.owner.accountId === 'u-ok', r.edit);
r = await run('updateFinding', { findingId: fid, patch: { status: 'Done!' } });
check('invalid status rejected', !!r.error, r.error);

r = await run('recheckFinding', { findingId: fid });
check('re-check while still broken → stillDetected', r.stillDetected === true, r);
fixtures.fields = fixtures.fields.filter((x) => x.id !== 'customfield_2');
r = await run('recheckFinding', { findingId: fid });
check('re-check after fix → validated', r.stillDetected === false && r.edit.validated === true, r.edit);
r = await run('updateFinding', { findingId: fid, patch: { status: 'Resolved' } });
check('Resolved allowed after passing re-check', r.edit && r.edit.status === 'Resolved', r);

// Jira issue
r = await run('createJiraIssue', { findingId: fid, projectKey: 'FIN' });
check('createJiraIssue creates FIN-123 as user with Task type', r.jira && r.jira.key === 'FIN-123' && fixtures.createdIssue.fields.issuetype.id === '3', r);
check('issue created asUser', calls.some((c) => c.url === '/rest/api/3/issue' && c.who === 'user'));
check('an issue created without an assignee reads back as unassigned', r.issue && r.issue.key === 'FIN-123' && r.issue.assignee === null, r.issue);
r = await run('createJiraIssue', { findingId: fid, projectKey: 'fin; drop' });
check('bad project key rejected', !!r.error, r.error);
check('fields on the create screen are set (labels), the others left out', fixtures.createdIssue.fields.labels && fixtures.createdIssue.fields.labels[0] === 'cloudfix' && !fixtures.createdIssue.fields.reporter, fixtures.createdIssue.fields);

// Create Jira issue form
r = await run('getIssueFormOptions', { projectKey: 'FIN' });
check('form options: Task by default, sub-tasks hidden', r.issueTypeId === '3' && r.issueTypes.map((t) => t.name).join() === 'Task,Story', r);
check('form options: priorities and default from the create screen', r.priorities.length === 3 && r.defaultPriorityId === '3', r.priorities);
check('form options: assignable people (humans only)', r.assignees.length === 1 && r.assignees[0].displayName === 'Sam Lee', r.assignees);
check('form options: nothing else required for Task', r.otherRequired.length === 0, r.otherRequired);
r = await run('getIssueFormOptions', { projectKey: 'FIN', issueTypeId: '10' });
check('form options: Story has no priority or assignee field and requires Team', r.issueTypeId === '10' && r.priorities.length === 0 && r.assignees === null && r.otherRequired.join() === 'Team', r);
r = await run('getIssueFormOptions', { projectKey: 'x y' });
check('form options: bad project key rejected', !!r.error, r.error);
delete fixtures.assignableLookups;
r = await run('getIssueFormOptions', { projectKey: 'FIN', preferAccountId: 'u-ok' });
check('form options: an owner already in the list is not looked up again', r.assignees.length === 1 && !fixtures.assignableLookups, fixtures.assignableLookups);
r = await run('getIssueFormOptions', { projectKey: 'FIN', preferAccountId: 'u-far' });
check('form options: an owner beyond the first page is looked up and listed first', r.assignees[0] && r.assignees[0].accountId === 'u-far' && r.assignees[0].displayName === 'Alex Far' && r.assignees.length === 2, r.assignees);
r = await run('getIssueFormOptions', { projectKey: 'FIN', preferAccountId: 'u-gone' });
check('form options: an owner Jira cannot assign is not added', r.assignees.length === 1 && fixtures.assignableLookups.join() === 'u-far,u-gone', r.assignees);
delete fixtures.assignableLookups;
r = await run('getIssueFormOptions', { projectKey: 'FIN', preferAccountId: 'u&x=1' });
check('form options: an invalid owner id is ignored', !r.error && r.assignees.length === 1 && !fixtures.assignableLookups, r);
r = await run('getIssueFormOptions', { projectKey: 'FIN', issueTypeId: '10', preferAccountId: 'u-far' });
check('form options: no assignee lookup when the field is not on the create screen', r.assignees === null && !fixtures.assignableLookups, r);

delete fixtures.createdIssue;
r = await run('createJiraIssue', {
  findingId: fid, projectKey: 'FIN', issueTypeId: '3', summary: 'Fix the duplicate field', description: 'Line one\nLine two\n\nSecond paragraph', priorityId: '2', assigneeId: 'u-ok',
});
const cf = fixtures.createdIssue && fixtures.createdIssue.fields;
check('created with the form values', r.jira && r.jira.summary === 'Fix the duplicate field' && cf.summary === 'Fix the duplicate field' && cf.priority.id === '2' && cf.assignee.id === 'u-ok' && cf.issuetype.id === '3', cf);
check('the created issue is read back from Jira with its assignee', r.issue && r.issue.key === 'FIN-123' && r.issue.assignee === 'Sam Lee' && r.issue.status === 'To Do' && r.issue.issueType === 'Task' && r.issue.url.endsWith('/browse/FIN-123'), r.issue);
check('the finding owner follows the assignee chosen when creating the issue', r.edit && r.edit.owner && r.edit.owner.accountId === 'u-ok' && r.edit.owner.displayName === 'Sam Lee', r.edit);
check('description becomes ADF paragraphs with line breaks', cf.description.content.length === 2 && cf.description.content[0].content.map((n) => n.type).join() === 'text,hardBreak,text', cf.description);
delete fixtures.createdIssue;
r = await run('createJiraIssue', { findingId: fid, projectKey: 'FIN', issueTypeId: '10', summary: 'S', priorityId: '2', assigneeId: 'u-ok' });
check('fields not on the Story create screen are not sent', fixtures.createdIssue && !fixtures.createdIssue.fields.priority && !fixtures.createdIssue.fields.assignee && !fixtures.createdIssue.fields.labels, fixtures.createdIssue && fixtures.createdIssue.fields);
r = await run('createJiraIssue', { findingId: fid, projectKey: 'FIN', issueTypeId: '3', summary: 'S', priorityId: '1; drop' });
check('invalid priority rejected', !!r.error, r.error);

// Link existing Jira issue
r = await run('searchJiraIssues', { query: '' });
check('search with no text lists recent issues (bounded JQL)', r.issues.length === 2 && /updated >= -30d/.test(fixtures.lastSearch.jql) && r.issues[0].status === 'In Progress' && r.issues[0].assignee === 'Sam Lee', fixtures.lastSearch);
r = await run('searchJiraIssues', { query: 'ledger "cutover' });
check('text search escapes quotes', /^text ~ "ledger \\"cutover\*"/.test(fixtures.lastSearch.jql), fixtures.lastSearch.jql);
r = await run('searchJiraIssues', { query: 'itsd-482' });
check('search by key reads the issue', r.issues.length === 1 && r.issues[0].key === 'ITSD-482', r);
r = await run('searchJiraIssues', { query: 'NOPE-1' });
check('search by unknown key returns nothing', r.issues.length === 0, r);
r = await run('linkJiraIssue', { findingId: fid, issueKey: 'NOPE-1' });
check('linking an unknown issue is refused', r.error && /not found/.test(r.error), r.error);
r = await run('linkJiraIssue', { findingId: fid, issueKey: 'bad key' });
check('linking an invalid key is refused', !!r.error, r.error);
r = await run('linkJiraIssue', { findingId: fid, issueKey: 'itsd-482' });
check('linking an existing issue saves it on the finding', r.edit && r.edit.jira.key === 'ITSD-482' && r.edit.jira.summary === 'Issue ITSD-482' && /\/browse\/ITSD-482$/.test(r.edit.jira.url), r);
r = await run('getJiraIssue', { issueKey: 'ITSD-482' });
check('linked issue is read live from Jira', r.issue && r.issue.status === 'In Progress' && r.issue.issueType === 'Task', r);
r = await run('getJiraIssue', { issueKey: 'NOPE-1' });
check('a deleted linked issue is reported as missing', r.missing === true && r.issue === null, r);

// Accepted Risk status
r = await run('updateFinding', { findingId: fid, patch: { status: 'Accepted Risk' } });
check('Accepted Risk status saved', r.edit && r.edit.status === 'Accepted Risk', r);

fixtures.noUserToken = true;
const before = calls.length;
const boot2 = await run('bootstrap', {});
check('bootstrap works with NO user token (admin check runs as app)', boot2.isAdmin === true && !boot2.error, boot2.error);
check('no request was made as the user during bootstrap', calls.slice(before).every((c) => c.who === 'app'));
delete fixtures.createdIssue;
r = await run('createJiraIssue', { findingId: fid, projectKey: 'FIN' });
check('createJiraIssue falls back to app when no user token', r.jira && r.jira.key === 'FIN-123', r);
check('fallback issue records the user as reporter', fixtures.createdIssue && fixtures.createdIssue.fields.reporter && fixtures.createdIssue.fields.reporter.id === 'admin-1', fixtures.createdIssue && fixtures.createdIssue.fields.reporter);
fixtures.noUserToken = false;
const other = await handler.getUsers({ payload: {}, context: { accountId: 'someone-else' } });
check('a different (non-admin) account is blocked', other.error && /administrators only/.test(other.error), other.error);
const u = await run('getUsers', {});
check('getUsers returns only active human users', u.users.length === 1 && u.users[0].displayName === 'Sam Lee', u);

// Security
r = await run('runCheck', { scanId: '../x', checkId: 'config' });
check('invalid scan id rejected', !!r.error, r.error);
r = await run('runCheck', { scanId: s3, checkId: 'evil' });
check('unknown check rejected', !!r.error, r.error);
fixtures.admin = false;
r = await run('getUsers', {});
check('non-admin blocked from resolvers', r.error && /administrators only/.test(r.error), r.error);
const b2 = await run('bootstrap', {});
check('non-admin bootstrap reveals no scan data', b2.isAdmin === false && b2.scan === undefined, Object.keys(b2));
fixtures.admin = true;

// Error handling: an area the app cannot read
const orig = fixtures.schemes;
fixtures.schemes = null;
const s4 = (await run('startScan', { background: false, checks: ['permission'] })).scanId;
const rr = await run('runCheck', { scanId: s4, checkId: 'permission' });
check('permission check survives broken response', !rr.error, rr);
fixtures.schemes = orig;

// ---------- background scans (async events queue) ----------
const keysOf = (p) => [...store.keys()].filter((k) => k.startsWith(p));
const ALL = ['config', 'jql', 'workflow', 'permission'];
let bg = await run('startScan', { checks: ALL });
check('startScan queues one event per check', bg.background === true && pushed.length === 4 && pushed.every((e) => e.queueName === 'cloudfix-scan' && e.body.scanId === bg.scanId), pushed);
let st = await run('getScanStatus', { scanId: bg.scanId });
check('status before the workers run: all queued, not done', !st.done && st.checks.every((c) => c.state === 'queued'), st);
let fin = await run('finishScan', { scanId: bg.scanId });
check('finishScan refuses while checks are still running', fin.error && /still running/.test(fin.error), fin);
const bootMid = await run('bootstrap', {});
check('bootstrap reports the running scan so a reloaded page can resume it', bootMid.activeScan && bootMid.activeScan.scanId === bg.scanId, bootMid.activeScan);
await deliverAll(scanWorker, { twice: true });
st = await run('getScanStatus', { scanId: bg.scanId });
check('after the workers: every check done with counts', st.done && st.checks.every((c) => c.state === 'done' && typeof c.findings === 'number'), st);
fin = await run('finishScan', { scanId: bg.scanId });
check('background scan finishes with the same findings as a browser-driven scan', !fin.error && fin.findings.length === scan.findings.length - 1 /* duplicate field fixed above */, { got: fin.findings && fin.findings.length, want: scan.findings.length - 1 });
check('a repeated event delivery did not duplicate findings', new Set(fin.findings.map((f) => f.id)).size === fin.findings.length);
check('background scan cleans its keys', keysOf(`scan:${bg.scanId}`).length === 0 && !store.has('scan:active'), [...store.keys()]);
st = await run('getScanStatus', { scanId: bg.scanId });
check('status of a finished scan says finished', st.finished === true, st);
check('worker ignores an event for a scan that is finished', (await scanWorker({ body: { scanId: bg.scanId, checkId: 'jql' } })) === undefined && keysOf(`scan:${bg.scanId}`).length === 0);
check('worker ignores malformed events', (await scanWorker({ body: { scanId: '../x', checkId: 'jql' } })) === undefined && (await scanWorker({})) === undefined);

// A check that fails is reported, and the others still produce a scan.
bg = await run('startScan', { checks: ['config', 'permission'] });
const realGet = store.get.bind(store);
fixtures.failFieldSearch = true;
await deliverAll(scanWorker);
fixtures.failFieldSearch = false;
st = await run('getScanStatus', { scanId: bg.scanId });
check('worker records both checks', st.done, st);
fin = await run('finishScan', { scanId: bg.scanId });
check('scan with an unreadable area still finishes', !fin.error, fin.error);

// A worker that stopped reporting is treated as failed after the stale time.
bg = await run('startScan', { checks: ['config', 'jql'] });
pushed.splice(0);
store.set(`scan:${bg.scanId}:config:status`, JSON.stringify({ state: 'running', at: new Date(Date.now() - 20 * 60 * 1000).toISOString() }));
store.set(`scan:${bg.scanId}:jql:status`, JSON.stringify({ state: 'queued', at: new Date(Date.now() - 11 * 60 * 1000).toISOString() }));
st = await run('getScanStatus', { scanId: bg.scanId });
check('stale running and queued checks are reported as failed', st.done && st.checks.every((c) => c.state === 'failed' && c.error), st);
fin = await run('finishScan', { scanId: bg.scanId });
check('a scan where no check finished reports why and is cleaned up', fin.error && /No check finished/.test(fin.error) && keysOf(`scan:${bg.scanId}`).length === 0 && !store.has('scan:active'), fin);

// A newer scan replaces an older one; late results of the old scan are discarded.
const old = await run('startScan', { checks: ['config'] });
const oldEvents = pushed.splice(0);
const nu = await run('startScan', { checks: ['config'] });
for (const e of oldEvents) await scanWorker({ body: e.body });
check('events of a replaced scan do nothing, and its keys are cleaned up', keysOf(`scan:${old.scanId}`).length === 0, keysOf(`scan:${old.scanId}`));
await deliverAll(scanWorker);
fin = await run('finishScan', { scanId: nu.scanId });
check('the newer scan finishes', !fin.error && fin.id === nu.scanId, fin.error);

// Queue not available (for example an older deployment): the browser runs the checks.
queueState.down = true;
bg = await run('startScan', { checks: ['config'] });
check('without the queue, startScan asks the browser to run the checks', bg.background === false && bg.queueUnavailable === true && !store.has('scan:active'), bg);
await run('runCheck', { scanId: bg.scanId, checkId: 'config' });
fin = await run('finishScan', { scanId: bg.scanId });
check('browser-driven fallback scan finishes', !fin.error, fin.error);
queueState.down = false;

// A re-check that runs out of time is not accepted as proof of a fix.
const s5 = (await run('startScan', { background: false, checks: ALL })).scanId;
for (const c of ALL) await run('runCheck', { scanId: s5, checkId: c });
const scan5 = await run('finishScan', { scanId: s5 });
const op = scan5.findings.find((f) => f.type === 'Unsupported operator');
fixtures.slowFilters = true;
r = await run('recheckFinding', { findingId: op.id });
fixtures.slowFilters = false;
check('re-check cut off by the time limit is inconclusive, not validated', r.stillDetected === false && r.inconclusive === true && r.edit.validated === false, r);

// Only the selected checks run, and the scan shows only them.
{
  const s6 = (await run('startScan', { background: false, checks: ['config', 'jql'] })).scanId;
  for (const c of ['config', 'jql']) await run('runCheck', { scanId: s6, checkId: c });
  const scan6 = await run('finishScan', { scanId: s6 });
  check('a scan of two checks lists only those checks, findings and rules', scan6.checks.join() === 'config,jql'
    && scan6.findings.every((f) => ['Configuration reconciliation', 'JQL & filter validation'].includes(f.category))
    && scan6.rules.every((x) => ['config', 'jql'].includes(x.checkId)), { checks: scan6.checks, categories: [...new Set(scan6.findings.map((f) => f.category))] });
  r = await run('runCheck', { scanId: s6, checkId: 'nope' });
  check('an unknown check is refused', /Unknown check/.test(r.error || ''), r);
}

// Re-checks and new scans resolve what they no longer find and reopen what they find again;
// a finding's status follows its linked Jira issue.
{
  const scanOf = async (checks = ALL) => {
    const id = (await run('startScan', { background: false, checks })).scanId;
    for (const c of checks) await run('runCheck', { scanId: id, checkId: c });
    return run('finishScan', { scanId: id });
  };
  const edit = async (id) => (await run('bootstrap', {})).edits[id] || {};
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const restore = { fields: copy(fixtures.fields), workflows: copy(fixtures.workflows) };

  // A full scan that no longer finds a problem resolves it.
  const a = await scanOf();
  const naming = a.findings.find((f) => f.type === 'Migration naming');
  fixtures.fields = fixtures.fields.filter((x) => x.id !== 'customfield_4');
  const b = await scanOf();
  const gone = (b.resolved || []).find((f) => f.id === naming.id);
  check('a scan that no longer finds a problem resolves the finding and lists it under Resolved',
    !b.findings.some((f) => f.id === naming.id) && gone && gone.resolvedAt === b.finishedAt && gone.lastDetectedAt === a.finishedAt && gone.evidence.length > 0 && b.changes.resolved.includes(naming.id), b.changes);
  let e = await edit(naming.id);
  check('… its status is Resolved and validated, set by the scan', e.status === 'Resolved' && e.validated === true && e.statusChange.by === 'scan', e);
  const c = await scanOf(['jql']);
  check('a later scan of other checks keeps it resolved', c.resolved.some((f) => f.id === naming.id && f.resolvedAt === b.finishedAt) && !c.changes.resolved.includes(naming.id), c.changes);
  fixtures.fields = copy(restore.fields);
  const d = await scanOf();
  e = await edit(naming.id);
  check('a scan that finds it again reopens it', d.findings.some((f) => f.id === naming.id) && !d.resolved.some((f) => f.id === naming.id)
    && d.changes.reopened.includes(naming.id) && e.status === 'Open' && e.validated === false && e.statusChange.reopened === true, { changes: d.changes, e });

  // A check that could not read everything proves nothing.
  fixtures.failFieldSearch = true;
  const blind = await scanOf(['config']);
  fixtures.failFieldSearch = false;
  check('a check that could not read an area it read before resolves nothing there', !blind.findings.some((f) => f.id === naming.id)
    && !blind.resolved.some((f) => f.id === naming.id) && (await edit(naming.id)).status === 'Open', blind.unavailable);
  const full = await scanOf();
  const op = full.findings.find((f) => f.type === 'Unsupported operator');
  fixtures.slowFilters = true;
  const slow = await scanOf(['jql']);
  fixtures.slowFilters = false;
  check('a check that hit its time limit resolves nothing', !slow.findings.some((f) => f.id === op.id) && !slow.resolved.some((f) => f.id === op.id)
    && (await edit(op.id)).status !== 'Resolved' && slow.limitations.some((l) => /time limit/.test(l)), slow.limitations);

  // A re-check that passes resolves at once; one that fails reopens.
  const base = await scanOf();
  const unused = base.findings.find((f) => f.type === 'Unused workflow');
  fixtures.workflows = fixtures.workflows.filter((w) => w.id !== 'w2');
  r = await run('recheckFinding', { findingId: unused.id });
  check('a passing re-check resolves the finding at once', r.stillDetected === false && r.edit.status === 'Resolved' && r.edit.validated && r.edit.statusChange.by === 'recheck', r.edit);
  fixtures.workflows = copy(restore.workflows);
  r = await run('recheckFinding', { findingId: unused.id });
  check('a re-check that finds a resolved problem again reopens it', r.stillDetected && r.edit.status === 'Open' && r.edit.validated === false && r.edit.statusChange.reopened === true, r.edit);
  fixtures.workflows = fixtures.workflows.filter((w) => w.id !== 'w2');
  await run('recheckFinding', { findingId: unused.id });
  const cfgOnly = await scanOf(['config']);
  const kept = cfgOnly.resolved.find((f) => f.id === unused.id);
  check('a finding a re-check resolved stays resolved when its check is not in the next scan', kept && kept.resolvedAt === (await edit(unused.id)).lastRecheck && cfgOnly.changes.resolved.includes(unused.id), kept && kept.resolvedAt);
  fixtures.workflows = copy(restore.workflows);
  const again = await scanOf();
  check('… and reopens when a scan finds it again', again.findings.some((f) => f.id === unused.id) && (await edit(unused.id)).status === 'Open' && again.changes.reopened.includes(unused.id), again.changes);

  // The status follows the linked Jira issue.
  const ms = again.findings.find((f) => f.type === 'Missing status');
  await run('updateFinding', { findingId: ms.id, patch: { status: 'Open' } });
  delete fixtures.issueStatus;
  r = await run('linkJiraIssue', { findingId: ms.id, issueKey: 'ITSD-482' });
  check('linking an issue that is In Progress moves the finding to In Progress', r.edit.status === 'In Progress' && r.edit.statusChange.by === 'jira'
    && r.edit.statusChange.key === 'ITSD-482' && r.edit.jiraStatus.category === 'indeterminate' && r.issue.status === 'In Progress', r.edit);
  check('linking an assigned issue makes its assignee the finding owner', r.edit.owner && r.edit.owner.accountId === 'u-ok' && r.edit.owner.displayName === 'Sam Lee', r.edit);
  await run('updateFinding', { findingId: ms.id, patch: { owner: { accountId: 'admin-1', displayName: 'Test Admin' } } });
  await run('syncJiraIssues', {});
  check('an owner set in CloudFix stays while the Jira assignee does not change', (await edit(ms.id)).owner.accountId === 'admin-1');
  fixtures.issueAssignee = { 'ITSD-482': { accountId: 'u-far', displayName: 'Alex Far' } };
  r = await run('syncJiraIssues', {});
  check('reassigning the issue in Jira moves the finding owner', (await edit(ms.id)).owner.accountId === 'u-far' && r.edits[ms.id], r.edits);
  delete fixtures.issueAssignee;
  await run('syncJiraIssues', {});
  fixtures.issueStatus = { 'ITSD-482': { name: 'Done', category: 'done' } };
  r = await run('syncJiraIssues', {});
  e = await edit(ms.id);
  check('a Done issue keeps an unconfirmed finding In Progress until a re-check or scan', e.status === 'In Progress' && e.jiraStatus.name === 'Done' && r.edits[ms.id] && !r.moved.includes(ms.id), r.moved);
  fixtures.issueStatus = { 'ITSD-482': { name: 'To Do', category: 'new' } };
  r = await run('syncJiraIssues', {});
  e = await edit(ms.id);
  check('an issue moved back to To Do moves the finding back to Open', e.status === 'Open' && r.moved.includes(ms.id) && e.statusChange.jiraStatus === 'To Do', r.moved);
  await run('updateFinding', { findingId: ms.id, patch: { status: 'In Progress' } });
  const reads = fixtures.issueReads || 0;
  r = await run('syncJiraIssues', {});
  check('a status set by hand stays while the issue does not move', (await edit(ms.id)).status === 'In Progress' && !r.edits[ms.id] && fixtures.issueReads > reads, r);
  await run('updateFinding', { findingId: ms.id, patch: { status: 'Accepted Risk' } });
  fixtures.issueStatus = { 'ITSD-482': { name: 'In Review', category: 'indeterminate' } };
  await run('syncJiraIssues', {});
  e = await edit(ms.id);
  check('an accepted risk stays when the issue moves', e.status === 'Accepted Risk' && e.jiraStatus.name === 'In Review', e);

  await run('updateFinding', { findingId: ms.id, patch: { status: 'In Progress' } });
  fixtures.issueStatus = { 'ITSD-482': { name: 'Done', category: 'done' } };
  await run('syncJiraIssues', {});
  fixtures.workflows[0].transitions[0].toStatusReference = '2';
  const fixed = await scanOf();
  e = await edit(ms.id);
  check('with the issue Done and the fix made, the next scan resolves the finding', !fixed.findings.some((f) => f.id === ms.id) && fixed.resolved.some((f) => f.id === ms.id) && e.status === 'Resolved', e);
  fixtures.issueStatus = { 'ITSD-482': { name: 'Reopened', category: 'indeterminate' } };
  await run('syncJiraIssues', {});
  e = await edit(ms.id);
  check('a resolved finding stays Resolved when its issue is reopened, and the issue is still read', e.status === 'Resolved' && e.jiraStatus.name === 'Reopened', e);

  const dupStatus = fixed.findings.find((f) => f.type === 'Duplicate status');
  await run('updateFinding', { findingId: dupStatus.id, patch: { status: 'In Progress' } });
  delete fixtures.createdIssue;
  r = await run('createJiraIssue', { findingId: dupStatus.id, projectKey: 'FIN' });
  check('a new To Do issue does not move an In Progress finding back to Open', r.edit.status === 'In Progress' && r.edit.jiraStatus.category === 'new' && r.edit.jira.key === 'FIN-123', r.edit);
  await run('updateFinding', { findingId: dupStatus.id, patch: { status: 'Open' } });
  fixtures.issueStatus = { 'FIN-123': { name: 'In Progress', category: 'indeterminate' } };
  r = await run('getJiraIssue', { issueKey: 'FIN-123', findingId: dupStatus.id });
  check('opening the finding reads its issue and moves the status with it', r.issue.status === 'In Progress' && r.edit && r.edit.status === 'In Progress', r);
  r = await run('getJiraIssue', { issueKey: 'FIN-123', findingId: dupStatus.id });
  check('reading an issue that did not move changes nothing', r.issue && !r.edit, r);
  r = await run('getJiraIssue', { issueKey: 'FIN-123' });
  check('without a finding, getJiraIssue only reads the issue', r.issue && !r.edit, r);
  r = await run('unlinkJiraIssue', { findingId: dupStatus.id });
  check('unlinking keeps the status and forgets the Jira status', r.edit.jira === null && r.edit.jiraStatus === null && r.edit.status === 'In Progress', r.edit);
  await run('updateFinding', { findingId: dupStatus.id, patch: { status: 'Open' } });
  fixtures.issueStatus = { 'MIG-101': { name: 'Done', category: 'done' } };
  r = await run('linkJiraIssue', { findingId: dupStatus.id, issueKey: 'MIG-101' });
  check('linking an issue that is already Done sets In Progress, not Resolved', r.edit.status === 'In Progress', r.edit);
  fixtures.issues = ['ITSD-482', 'FIN-123'];
  fixtures.issueStatus = {};
  r = await run('syncJiraIssues', {});
  check('an issue that cannot be read is skipped, and the others are still read', !r.error && !r.edits[dupStatus.id] && r.read >= 1, r);
  delete fixtures.issues;
  r = await handler.syncJiraIssues({ payload: {}, context: { accountId: 'someone-else' } });
  check('only Jira administrators can sync', /administrators only/.test(r.error || ''), r);

  fixtures.fields = copy(restore.fields);
  fixtures.workflows = copy(restore.workflows);
  delete fixtures.issueStatus;
}

// Disconnect: CloudFix stops reading Jira and removes what it stored; connect turns it on again.
{
  await run('updateFinding', { findingId: (await run('bootstrap', {})).scan.findings[0].id, patch: { status: 'In Progress' } });
  // A running background scan blocks the disconnect.
  const running = await run('startScan', { checks: ['config'] });
  r = await run('disconnectSite', {});
  check('disconnect is refused while a scan is running', /scan is running/.test(r.error || '') && !store.has('connection:state'), r);
  pushed.splice(0);
  store.set(`scan:${running.scanId}:config:status`, JSON.stringify({ state: 'failed', at: new Date().toISOString(), error: 'x' }));

  r = await run('disconnectSite', {});
  check('disconnect records who and when', r.connection && r.connection.disconnected === true && r.connection.by.displayName && !Number.isNaN(Date.parse(r.connection.at)), r);
  const left = [...store.keys()].filter((k) => k.startsWith('scan:') || k.startsWith('findings:') || k.startsWith('snapshot:'));
  check('disconnect removes scans, finding edits, comparisons and the snapshot', left.length === 0, left);
  const b = await run('bootstrap', {});
  check('bootstrap reports the disconnect, with nothing stored', b.isAdmin && b.connection && b.connection.disconnected && b.scan === null && Object.keys(b.edits).length === 0 && !b.snapshot && !b.activeScan, b.connection);
  const blocked = ['getInventory', 'startScan', 'getUsers', 'getProjects', 'createJiraIssue', 'snapshotBegin', 'testSnapshotPage', 'verifyConnection', 'updateFinding'];
  const results = {};
  for (const name of blocked) results[name] = (await run(name, { checks: ['config'], projectKey: 'FIN', findingId: 'X' })).error;
  check('while disconnected, reading Jira, scans, uploads and issue creation are refused', Object.values(results).every((e) => /disconnected from this site/.test(e || '')), results);
  const before = calls.length;
  await scanWorker({ body: { scanId: running.scanId, checkId: 'config' } });
  check('the queue worker does nothing while disconnected', calls.length === before && !store.has(`scan:${running.scanId}:config`), calls.slice(before));
  r = await run('disconnectSite', {});
  check('disconnecting again is harmless', r.connection && r.connection.disconnected, r);

  r = await run('connectSite', {});
  check('connect turns CloudFix on again after Jira answers', r.connection === null && r.site.host === 'acme.atlassian.net' && !store.has('connection:state'), r);
  const inv2 = await run('getInventory', {});
  check('after connecting, Jira is read again', !inv2.error && inv2.filters === 4, inv2);
  const b2 = await run('bootstrap', {});
  check('after connecting, bootstrap has no disconnect and no old data', b2.connection === null && b2.scan === null, b2.connection);
}

void realGet;

console.log(`\n${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
process.exit(failures ? 1 : 0);
