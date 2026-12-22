import React from 'react';
import ReactDOMServer from 'react-dom/server';
import scanData from '../mock/out/scan.json';
import Overview from '../../static/CloudFix/src/pages/Overview.jsx';
import Connections, { SnapshotValidation } from '../../static/CloudFix/src/pages/Connections.jsx';
import ExportGuide from '../../static/CloudFix/src/pages/ExportGuide.jsx';
import { EXPORTER_FILE } from '../../static/CloudFix/src/generated/exporterInfo.js';
import { RunScan, ScanProgress } from '../../static/CloudFix/src/pages/RunScan.jsx';
import Findings from '../../static/CloudFix/src/pages/Findings.jsx';
import FindingDetail, { CreateIssueModal, LinkIssueModal, issueDescription } from '../../static/CloudFix/src/pages/FindingDetail.jsx';
import Configuration, { CompareRows } from '../../static/CloudFix/src/pages/Configuration.jsx';
import dcData from '../mock/out/scan-dc.json';
import HealthReport from '../../static/CloudFix/src/pages/HealthReport.jsx';
import App from '../../static/CloudFix/src/App.jsx';

const site = { baseUrl: 'https://acme.atlassian.net', title: 'Acme Jira', host: 'acme.atlassian.net' };
const inv = { workflows: 2, statuses: 3, customFields: 4, screens: 7, filters: 4, dashboards: 7, groups: 1, schemes: 1, projects: 2 };
const findings = scanData.findings.map((f, i) => ({ ...f, owner: i === 0 ? { accountId: 'u', displayName: 'Sam Lee' } : null, jira: i === 1 ? { key: 'FIN-1', url: 'x' } : null, validated: i === 0 }));
const fn = () => {};
const p = { scan: scanData, findings, go: fn, openFinding: fn, update: fn, notify: fn, site };
const noScan = { ...p, scan: null, findings: [] };
const emptyScan = { ...p, scan: { ...scanData, findings: [] }, findings: [] };
const aiF = { ...findings[0], ai: { summary: "AI SUMMARY TEXT", steps: ["Do X", "Do Y"] } };
const aiScan = { ...scanData, aiSummary: { summary: "AI EXEC SUMMARY", priorities: ["P1", "P2"] } };
const healthScoreOf = (list) => Math.max(0, Math.round(100 - list.reduce((s, f) => s + ({ Critical: 6, High: 3, Medium: 1.5, Low: 0.5 })[f.severity], 0)));
const dcScan = dcData.scan;
const dcFindings = dcScan.findings.map((f) => ({ ...f, owner: null, jira: null, validated: false }));
const dcProps = { ...p, scan: dcScan, findings: dcFindings };
const dcFinding = dcFindings.find((f) => f.source === 'snapshot');
const me = { accountId: 'u', displayName: 'Sam Lee' };
const detail = (finding, scan = scanData) => <FindingDetail finding={finding} scan={scan} back={fn} backLabel="all findings" go={fn} update={fn} applyEdit={fn} updateAi={fn} notify={fn} users={[me]} user={me} site={site} />;
const wfFinding = dcFindings.find((f) => f.id.startsWith('WF') && f.source === 'snapshot');
const cases = {
  ConnSnapshot: <Connections site={site} inventory={inv} reloadInventory={fn} scan={dcScan} notify={fn} snapshot={dcData.snapshot} setSnapshot={fn} />,
  ConnNoSnapshot: <Connections site={site} inventory={inv} reloadInventory={fn} scan={null} notify={fn} snapshot={null} setSnapshot={fn} />,
  RunScanSnapshot: <RunScan selected={['config', 'workflow']} setSelected={fn} start={fn} inventory={inv} site={site} snapshot={dcData.snapshot} go={fn} />,
  RunScanNoSnapshot: <RunScan selected={['config']} setSelected={fn} start={fn} inventory={inv} site={site} snapshot={null} go={fn} />,
  ConfigCompare: <Configuration {...dcProps} />,
  ConfigNoSnapshot: <Configuration {...p} />,
  CompareRows: <table><tbody><CompareRows rows={dcData.rows} openFinding={fn} /></tbody></table>,
  DetailDC: detail(dcFinding, dcScan),
  CreateModal: <CreateIssueModal finding={findings[0]} site={site} onClose={fn} onCreated={fn} />,
  LinkModal: <LinkIssueModal finding={findings[0]} onClose={fn} onLinked={fn} />,
  ConfigFocus: <Configuration {...dcProps} initialFilter={{ tab: 'workflow', findingId: wfFinding.id }} />,
  ConfigFields: <Configuration {...dcProps} initialFilter={{ tab: 'config' }} />,
  GuideUrl: <ExportGuide notify={fn} dcUrl="https://jira.acme.com/" />,
  GuideBadUrl: <ExportGuide notify={fn} dcUrl="jira.acme" />,
  CompareFocus: <table><tbody><CompareRows rows={dcData.rows} openFinding={fn} focusId={dcData.rows.find((r) => r.findingId).findingId} /></tbody></table>,
  OverviewDC: <Overview {...dcProps} />,
  ReportDC: <HealthReport {...dcProps} />,
  FindingsDC: <Findings {...dcProps} initialFilter={{}} users={[]} />,
  DetailAI: detail(aiF),
  ReportAI: <HealthReport {...p} scan={aiScan} />,
  ProgressAI: <ScanProgress run={{ checks: ["config", "jql"], phase: "ai", status: { config: { state: 'done', objects: 4, findings: 2 }, jql: { state: 'done', objects: 4, findings: 3 } }, aiDone: 3, aiTotal: 5 }} />,
  ProgressSummary: <ScanProgress run={{ checks: ["config"], phase: "summary", status: { config: { state: 'done', objects: 4, findings: 2 } }, aiDone: 5, aiTotal: 5 }} />,
  ProgressBackground: <ScanProgress run={{ checks: ['config', 'jql', 'workflow', 'permission'], phase: 'checks', background: true, status: { config: { state: 'done', objects: 1200, findings: 2 }, jql: { state: 'running' }, workflow: { state: 'running' }, permission: { state: 'failed', error: 'The check stopped before it finished.' } } }} />,
  ProgressOneRunning: <ScanProgress run={{ checks: ['config', 'jql'], phase: 'checks', background: false, status: { config: { state: 'done', objects: 4, findings: 2 }, jql: { state: 'running' } } }} />,
  ProgressNoQueue: <ScanProgress run={{ checks: ['config', 'jql'], phase: 'checks', background: false, queueUnavailable: true, status: { config: { state: 'running' } } }} />,
  RunScanNew:<RunScan selected={["config"]} setSelected={fn} start={fn} inventory={inv} site={site} />,
  App: <App />,
  Overview: <Overview {...p} />, OverviewNoScan: <Overview {...noScan} />, OverviewClean: <Overview {...emptyScan} />,
  Connections: <Connections site={site} inventory={inv} reloadInventory={fn} scan={scanData} notify={fn} />,
  ConnectionsLoading: <Connections site={site} inventory={null} reloadInventory={fn} scan={null} notify={fn} />,
  RunScan: <RunScan selected={['config', 'jql']} setSelected={fn} start={fn} inventory={inv} site={site} />,
  RunScanNoInv: <RunScan selected={[]} setSelected={fn} start={fn} inventory={null} site={site} />,
  ProgressCheck: <ScanProgress run={{ checks: ['config', 'jql', 'workflow'], phase: 'checks', status: { config: { state: 'done', objects: 4, findings: 2 } } }} />,
  ProgressPost: <ScanProgress run={{ checks: ['config'], phase: 'post', status: { config: { state: 'done', objects: 4, findings: 2 } } }} />,
  Findings: <Findings {...p} initialFilter={{ severity: 'High' }} users={[{ accountId: 'u', displayName: 'Sam Lee' }]} />,
  FindingsNoScan: <Findings {...noScan} initialFilter={{}} users={[]} />,
  DetailLinked: detail(findings[1]),
  DetailValidated: detail(findings[0]),
  DetailOldScan: detail({ ...findings[2], priority: undefined, objects: undefined, objectCount: undefined, result: undefined }),
  Config: <Configuration {...p} />, ConfigNoScan: <Configuration {...noScan} />,
  Report: <HealthReport {...p} />, ReportClean: <HealthReport {...emptyScan} />, ReportNoScan: <HealthReport {...noScan} />,
};
let bad = 0;
const dump = [];
for (const [k, el] of Object.entries(cases)) {
  try {
    const t = ReactDOMServer.renderToString(el).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    console.log(k.padEnd(18), 'OK  |', t.slice(0, 110));
    dump.push(`===== ${k}\n${t}\n`);
  } catch (e) { bad += 1; console.log(k.padEnd(18), 'FAIL', e.message); }
}
const has = (k, txt) => { const h = ReactDOMServer.renderToString(cases[k]).replace(/<!-- -->/g, '').replace(/&#x27;/g, "'"); const ok = h.includes(txt); if (!ok) bad += 1; console.log((ok ? "PASS " : "FAIL ") + k + " contains " + txt); };
has("DetailAI", "AI SUMMARY TEXT"); has("DetailAI", "Do Y"); has('DetailAI', 'AI explanation · Forge LLM'); has('DetailAI', 'Regenerate'); has('DetailAI', 'Suggested investigation steps'); has("ReportAI", "AI EXEC SUMMARY"); has("ReportAI", "AI-assisted summary"); has("ProgressAI", "AI is explaining findings (3 of 5)"); has("ProgressSummary", "Writing the executive summary");
const rs = ReactDOMServer.renderToString(cases.RunScanNew); console.log((!/Step 1|Step 2|Post-scan processing/.test(rs) ? "PASS" : (bad += 1, "FAIL")) + " Run scan page has no Step 1/Step 2 box");
has('ConnSnapshot', 'Acme DC'); has('ConnSnapshot', 'Replace snapshot'); has('ConnSnapshot', 'Jira Data Center 9.12.0'); has('ConnSnapshot', 'Test Admin'); has('ConnSnapshot', 'Uploaded');
has('ConnNoSnapshot', 'Choose zip file'); has('ConnNoSnapshot', 'Not uploaded');
['Download exporter', 'Create the snapshot in Jira Data Center', 'node cloudfix-export.mjs --url https://jira.example.com', 'node --version', 'Personal access tokens',
  'Paste the token when asked', `version ${EXPORTER_FILE.version}`, 'Upload the zip', 'Show the database export and other options'].forEach((t) => has('ConnNoSnapshot', t));
{
  const g = ReactDOMServer.renderToString(cases.ConnNoSnapshot);
  const s = ReactDOMServer.renderToString(cases.ConnSnapshot);
  const ok = !/SHA-256|sha256sum|Get-FileHash/.test(g) && !s.includes('Base URL') && !s.includes('>Exporter<') && !s.includes('env-badge');
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} no SHA-256 in the export steps; no Base URL or Exporter row on the snapshot card`);
}
{
  const n = (ReactDOMServer.renderToString(cases.ConnNoSnapshot).match(/Download exporter/g) || []).length;
  const ok = n === 2;
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} Download exporter in the snapshot card and the guide (${n})`);
}
has('ConnSnapshot', 'Show steps'); has('ConnSnapshot', 'Download exporter'); has('ConnNoSnapshot', 'Hide steps'); has('ConnNoSnapshot', 'aria-expanded="true"');
{
  const h = ReactDOMServer.renderToString(cases.ConnSnapshot);
  const ok = !h.includes('Paste the token when asked') && !h.includes('single read-only script') && !h.includes('Data Center base URL');
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} guide steps are collapsed once a Data Center snapshot is uploaded`);
}
has('GuideUrl', 'node cloudfix-export.mjs --url https://jira.acme.com<'); has('GuideBadUrl', 'Enter the full address'); has('GuideBadUrl', '--url https://jira.example.com');
has('ConnSnapshot', 'Snapshot validation'); has('ConnSnapshot', 'Upload successful'); has('ConnSnapshot', 'Validation passed'); has('ConnSnapshot', 'Detected configuration categories');
has('ConnSnapshot', 'Workflows &amp; statuses'); has('ConnSnapshot', 'Groups &amp; permission schemes'); has('ConnSnapshot', 'Validation warnings'); has('ConnSnapshot', 'Unavailable data'); has('ConnSnapshot', 'Marketplace app configuration');
{
  const html = ReactDOMServer.renderToString(cases.ConnNoSnapshot);
  const ok = !html.includes('Snapshot validation');
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} no validation card without a snapshot`);
  const render = (props) => ReactDOMServer.renderToString(<SnapshotValidation {...props} />).replace(/<!-- -->/g, '');
  const full = dcData.snapshot.categories.map((c) => ({ ...c, status: 'complete' }));
  const cases2 = [
    ['clean snapshot → Ready for diagnostics', render({ categories: full, warnings: [], uploaded: true }), ['Ready for diagnostics', 'Validation passed<', 'No warnings.']],
    ['missing dashboards → limited, and says which check skips it', render({ categories: full.filter((c) => c.name !== 'dashboards'), warnings: [], uploaded: true }),
      ['Usable for diagnostics, with limitations', 'Dashboards (not in this snapshot) · not compared in JQL &amp; filter validation', 'dashboards not included']],
    ['partial users → group Partial', render({ categories: full.map((c) => (c.name === 'users' ? { ...c, status: 'partial', note: 'Active users only' } : c)), warnings: ['W1'], uploaded: true }),
      ['Validation passed · 1 warning', 'users (partial)', 'Users (partial: Active users only)', 'tag-partial']],
    ['errors before upload → Cannot be used', render({ categories: [], warnings: [], errors: ['Bad manifest'], uploaded: false }),
      ['Cannot be used for diagnostics', 'Validation failed · 1 error', 'Bad manifest', 'Not uploaded yet']],
  ];
  cases2.forEach(([label, h, wants]) => {
    const miss = wants.filter((w) => !h.includes(w));
    if (miss.length) bad += 1;
    console.log(`${miss.length ? 'FAIL' : 'PASS'} validation: ${label}${miss.length ? ` (missing ${miss.join(' | ')})` : ''}`);
  });
}
has('RunScanSnapshot', 'Compares Data Center projects, custom fields'); has('RunScanSnapshot', 'Compares Data Center projects, statuses, workflows'); has('RunScanSnapshot', 'Snapshot exported');
has('RunScanNoSnapshot', 'Upload a snapshot');
has('ConfigCompare', 'Data Center source'); has('ConfigCompare', 'Jira Cloud target'); has('ConfigCompare', 'Show differences only'); has('ConfigCompare', 'Loading the comparison');
['Workflow', 'Fields', 'Permissions', 'Filters'].forEach((t) => has('ConfigCompare', `class="tab${t === 'Workflow' ? ' active' : ' '}">${t}<`));
['Property', 'Jira Cloud', 'Evidence', 'Equivalent in both environments', 'Present in both, values differ', 'Evidence shows absent in target', 'Data not available to compare'].forEach((t) => has('ConfigCompare', t));
has('ConfigFields', 'Projects, custom fields &amp; options');
['ConfigCompare', 'ConfigFields', 'ConfigNoSnapshot', 'ConfigFocus'].forEach((k) => {
  const h = ReactDOMServer.renderToString(cases[k]);
  const tables = (h.match(/<table/g) || []).length;
  const ok = tables === 1 && !h.includes('Rule checks');
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${k} shows one table (${tables})`);
});
has('ConfigNoSnapshot', 'to see Data Center and Cloud values side by side'); has('ConfigNoSnapshot', 'Show issues only'); has('ConfigNoSnapshot', 'Objects checked');
has('CompareRows', 'Ops Workflow'); has('CompareRows', 'tag-mismatched'); has('CompareRows', 'Target status changed'); has('CompareRows', 'evidence-text'); has('CompareRows', 'Status category changed'); has('CompareFocus', 'row-focus');
has('DetailDC', 'Data Center comparison'); has('DetailDC', 'Data Center object'); has('DetailDC', 'Back to all findings'); has('DetailDC', 'Compare configuration');
has('DetailDC', 'Deterministic check result'); has('DetailDC', 'Cloud result'); has('DetailDC', dcFinding.result); has('DetailDC', 'Objects in scope'); has('DetailDC', 'Rule-based priority');
['Severity', 'Projects affected', 'Objects affected', 'Evidence confidence'].forEach((t) => has('DetailDC', t));
has('DetailDC', 'Accepted Risk'); has('DetailDC', 'Create Jira issue'); has('DetailDC', 'Link existing Jira issue'); has('DetailDC', 'Assign to me'); has('DetailDC', 'None yet');
has('DetailDC', 'Compared with the uploaded Data Center snapshot.'); has('DetailDC', 'Rule: ');
has('DetailLinked', 'FIN-1'); has('DetailLinked', 'Unlink'); has('DetailLinked', 'Open in Jira');
has('DetailValidated', 'Passed'); has('DetailValidated', 'Assigned to you');
has('DetailOldScan', 'Run a new health scan to see how this score is made up'); has('DetailOldScan', 'Run a new health scan to list the objects');
has('CreateModal', 'Prefilled from finding'); has('CreateModal', 'Loading projects'); has('CreateModal', 'Issue type'); has('CreateModal', 'Priority'); has('CreateModal', 'Assignee'); has('CreateModal', 'as you, with your Jira permissions');
has('LinkModal', 'The finding status then follows the issue in Jira'); has('LinkModal', 'Searching Jira');
has('ConfigFocus', 'aria-selected="true" class="tab active">Workflow<');
{
  const objs = dcFindings.flatMap((f) => f.objects || []);
  const ok = (label, cond) => { if (!cond) bad += 1; console.log(`${cond ? 'PASS' : 'FAIL'} ${label}`); };
  ok('Data Center findings list their objects; missing ones are flagged', dcFindings.every((f) => f.objects && f.objects.length) && objs.some((o) => o.missing));
  const html = ReactDOMServer.renderToString(cases.DetailDC);
  ok('missing objects show "Not in Cloud"', !dcFinding.objects.some((o) => o.missing) || html.includes('Not in Cloud'));
  ok('objects with a Jira page have an Open in Jira action', !dcFindings.flatMap((f) => f.objects).some((o) => o.path && !o.missing) || ReactDOMServer.renderToString(detail(dcFindings.find((f) => f.objects.some((o) => o.path && !o.missing)), dcScan)).includes('Open in Jira'));
  const d = issueDescription(findings[0]);
  ok('issue description has the finding, evidence and action', d.startsWith(`CloudFix finding ${findings[0].id}`) && findings[0].evidence.every((e) => d.includes(`- ${e}`)) && d.includes(findings[0].recommendation));
}
has('OverviewDC', 'Data Center snapshot'); has('ReportDC', 'By category'); has('ConnNoSnapshot', 'Download example'); has('ConnNoSnapshot', "Can't run the exporter?"); has('FindingsDC', 'vs Data Center');
has('ReportDC', 'Export'); has('ReportDC', 'Run new scan'); has('ReportNoScan', 'Run health scan');
{
  // With no scan, the page offers one button to run a scan, not a second "Run new scan" in the header.
  const h = ReactDOMServer.renderToString(cases.ReportNoScan);
  const ok = !h.includes('Run new scan');
  if (!ok) bad += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ReportNoScan has no "Run new scan" header button`);
}
has('ProgressBackground', 'Running 2 checks'); has('ProgressBackground', '1,200 objects checked so far'); has('ProgressBackground', '2 of 4 checks finished');
has('ProgressBackground', 'Configuration Reconciliation · 2 findings'); has('ProgressBackground', 'did not finish'); has('ProgressBackground', 'You can leave this page');
has('ProgressOneRunning', 'Running JQL'); has('ProgressOneRunning', 'Keep this page open until the scan finishes');
has('ProgressNoQueue', 'The background queue is not available, so the checks run from this page'); has('ProgressCheck', 'Starting the checks'); has('ProgressPost', 'Consolidating and prioritizing findings');
{
  const { buildReportHtml, buildFindingsCsv, buildReportJson, exportFileName } = require('../../static/CloudFix/src/exportReport.js');
  const ok = (label, cond) => { if (!cond) bad += 1; console.log(`${cond ? 'PASS' : 'FAIL'} export: ${label}`); };
  const evil = { ...dcFindings[0], id: 'X-1', title: '<script>alert(1)</script> "quoted"', evidence: ['=HYPERLINK("http://x")', 'a, b'], owner: { displayName: 'Sam Lee' }, jira: { key: 'FIN-9' }, ai: { summary: 'AI says', steps: ['Step one'] } };
  const fs = [evil, ...dcFindings.slice(1)];
  const html = buildReportHtml({ scan: dcScan, findings: fs, site, summary: 'Summary <b>text</b>', priorities: ['First action'], aiAssisted: true });
  ok('HTML is a full document', html.startsWith('<!DOCTYPE html>') && html.includes('</html>'));
  ok('HTML escapes finding text', !html.includes('<script>alert(1)</script>') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && html.includes('Summary &lt;b&gt;text&lt;/b&gt;'));
  ok('HTML has every finding, details, AI, snapshot and print button', fs.every((f) => html.includes(f.id)) && html.includes('Finding details') && html.includes('Step one') && html.includes('First action') && html.includes('Acme DC') && html.includes('Print / Save as PDF') && html.includes('Data Center comparison'));
  ok('HTML score matches app', html.includes(`>${healthScoreOf(fs)}<small>`));
  ok('HTML lists limitations', dcScan.limitations.every((l) => html.includes(l.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'))));
  const csv = buildFindingsCsv(fs);
  const lines = csv.trim().split('\r\n');
  ok('CSV has BOM, header and one row per finding', csv.charCodeAt(0) === 0xFEFF && lines[0].includes('"Severity"') && lines.length === fs.length + 1);
  ok('CSV quotes commas/quotes and neutralizes formulas', csv.includes('""quoted""') && csv.includes(`"'=HYPERLINK(""http://x"") | a, b"`) && csv.includes('"Sam Lee"') && csv.includes('"FIN-9"'));
  const json = JSON.parse(buildReportJson({ scan: dcScan, findings: fs, site }));
  ok('JSON includes edits and score', json.scan.findings[0].owner.displayName === 'Sam Lee' && typeof json.score === 'number' && json.site.host === site.host);
  ok('file name', exportFileName(site, dcScan, 'html') === `cloudfix-health-report-acme-atlassian-net-${dcScan.finishedAt.slice(0, 10)}.html`);
  require('fs').writeFileSync(__dirname + '/report-sample.html', html);
  const two = { ...scanData, checks: ['config', 'jql'] };
  const h2 = buildReportHtml({ scan: two, findings, site, summary: 'S', priorities: [], aiAssisted: false });
  ok('HTML names the checks that ran', h2.includes('Checks (2 of 4): Configuration reconciliation, JQL &amp; filter validation') && html.includes('Checks (4 of 4)'));
}
{
  // Only the checks of the last scan appear; the others were not scanned.
  const okc = (label, cond) => { if (!cond) bad += 1; console.log(`${cond ? 'PASS' : 'FAIL'} selected checks: ${label}`); };
  const two = { ...scanData, checks: ['config', 'jql'] };
  const twoFindings = findings.filter((f) => ['Configuration reconciliation', 'JQL & filter validation'].includes(f.category));
  const render = (el) => ReactDOMServer.renderToString(el).replace(/<!-- -->/g, '');
  const cfg = render(<Configuration {...p} scan={two} findings={twoFindings} />);
  okc('Configuration shows only the Fields and Filters tabs, Fields first', cfg.includes('class="tab active">Fields<') && cfg.includes('>Filters<') && !cfg.includes('>Workflow<') && !cfg.includes('>Permissions<'));
  const cfgTab = render(<Configuration {...p} scan={two} findings={twoFindings} initialFilter={{ tab: 'workflow' }} />);
  okc('a tab of a check that did not run falls back to the first one', cfgTab.includes('class="tab active">Fields<') && !cfgTab.includes('was not part of the last scan'));
  const fnd = render(<Findings {...p} scan={two} findings={twoFindings} initialFilter={{}} users={[]} />);
  okc('All findings offers only the categories that ran', fnd.includes('<option>Configuration reconciliation</option>') && fnd.includes('<option>JQL &amp; filter validation</option>') && !fnd.includes('<option>Workflow integrity</option>') && !fnd.includes('<option>Permission &amp; group validation</option>'));
  const all = render(<Findings {...p} initialFilter={{}} users={[]} />);
  okc('a full scan offers all four categories', ['Configuration reconciliation', 'JQL &amp; filter validation', 'Workflow integrity', 'Permission &amp; group validation'].every((c) => all.includes(`<option>${c}</option>`)));
  const rpt = render(<HealthReport {...p} scan={two} findings={twoFindings} />);
  okc('Health report names the checks that ran', rpt.includes('2 of 4 checks: Configuration reconciliation, JQL &amp; filter validation') && !render(<HealthReport {...p} />).includes('of 4 checks:'));
  const rs = render(cases.RunScan);
  okc('Run scan dims the checks that are not selected', (rs.match(/class="check-row off"/g) || []).length === 2 && (rs.match(/Not scanned: left out/g) || []).length === 2 && (rs.match(/class="check-row "/g) || []).length === 2);
}
{
  // Disconnect on the Jira Cloud card.
  const okd = (label, cond) => { if (!cond) bad += 1; console.log(`${cond ? 'PASS' : 'FAIL'} disconnect: ${label}`); };
  const render = (el) => ReactDOMServer.renderToString(el).replace(/<!-- -->/g, '');
  const on = render(cases.ConnSnapshot);
  okd('a connected site offers Verify connection and Disconnect', on.includes('Verify connection') && on.includes('class="link danger">Disconnect<') && on.includes('>Connected<'));
  const busy = render(<Connections site={site} inventory={inv} reloadInventory={fn} scan={dcScan} notify={fn} snapshot={dcData.snapshot} setSnapshot={fn} scanning />);
  okd('Disconnect is off while a scan runs', busy.includes('disabled="" title="Wait for the scan to finish">Disconnect<'));
  const conn = { disconnected: true, at: '2026-12-18T10:00:00.000Z', by: { accountId: 'u', displayName: 'Sam Lee' } };
  const off = render(<Connections site={site} inventory={null} reloadInventory={fn} scan={null} notify={fn} snapshot={null} setSnapshot={fn} connection={conn} />);
  okd('a disconnected site shows Disconnected, who did it, and Connect', off.includes('>Disconnected<') && off.includes('Sam Lee') && off.includes('None while disconnected') && />Connect<\/button>/.test(off) && !off.includes('Verify connection'));
  okd('while disconnected, uploads, the export guide and data coverage are hidden', off.includes('Snapshot uploads are off') && !off.includes('Choose zip file') && !off.includes('Download exporter') && !off.includes('Data coverage') && off.includes('Manage apps'));
}
{
  // Resolved by a scan or re-check, and statuses that follow the linked Jira issue.
  const okr = (label, cond) => { if (!cond) bad += 1; console.log(`${cond ? 'PASS' : 'FAIL'} resolution: ${label}`); };
  const render = (el) => ReactDOMServer.renderToString(el).replace(/<!-- -->/g, '').replace(/&#x27;/g, "'");
  const at = '2026-12-18T09:00:00.000Z';
  const gone = {
    ...findings[2], status: 'Resolved', validated: true, noLongerDetected: true, lastDetectedAt: '2026-12-10T10:00:00.000Z', resolvedAt: at,
    statusChange: { by: 'scan', at }, owner: me, jira: { key: 'FIN-7', url: 'x' }, jiraStatus: { key: 'FIN-7', name: 'Done', category: 'done' },
  };
  const det = render(detail(gone));
  okr('a finding no longer detected opens read-only, with when it was last found', det.includes('no longer found this problem, so CloudFix marked it Resolved') && det.includes('Last detected in the scan of')
    && det.includes('status-pill status-resolved') && !det.includes('Re-run check') && !det.includes('>Unlink<') && !det.includes('Assign to me') && !det.includes('Regenerate') && !det.includes('>Generate<') && det.includes('Open in Jira') && det.includes('Sam Lee'));
  const done = {
    ...findings[1], status: 'In Progress', jira: { key: 'FIN-1', url: 'x' }, jiraStatus: { key: 'FIN-1', name: 'Done', category: 'done' },
    statusChange: { by: 'jira', key: 'FIN-1', jiraStatus: 'In Progress', at },
  };
  const dd = render(detail(done));
  okr('a Done issue asks for a re-check, and the status says where it came from', dd.includes('FIN-1 is Done in Jira. Re-run the check to confirm the fix') && dd.includes('Set from FIN-1 (In Progress in Jira)')
    && /class="btn primary"><svg(?:(?!<\/button>)[^])*Re-run check/.test(dd) && dd.includes('The status follows the linked Jira issue'));
  okr('a re-check that passed says so', render(detail({ ...findings[0], status: 'Resolved', validated: true, lastRecheck: at, statusChange: { by: 'recheck', at } })).includes('Re-check passed'));
  const list = render(<Findings {...p} findings={[{ ...findings[1], jiraStatus: { key: 'FIN-1', name: 'In Review', category: 'indeterminate' } }, ...findings.slice(2)]} resolved={[gone]} initialFilter={{}} users={[]} />);
  okr('All findings lists findings no longer detected under Resolved, with the Jira status of linked issues', list.includes('No longer detected · 1') && list.includes(gone.title) && list.includes('Not found by the scan')
    && list.includes('FIN-7</span><span class="sub">Done') && list.includes('FIN-1</span><span class="sub">In Review') && list.includes('status follows its linked Jira issue'));
  const onlyOpen = render(<Findings {...p} resolved={[gone]} initialFilter={{ status: 'Open' }} users={[]} />);
  okr('a status filter other than Resolved hides the Resolved section', !onlyOpen.includes('No longer detected'));
  const rpt = render(<HealthReport {...p} scan={{ ...scanData, changes: { resolved: ['A', 'B'], reopened: ['C'] } }} resolved={[gone]} />);
  okr('Health report lists what was resolved, without the since-last-scan line', !rpt.includes('Since the last scan') && rpt.includes('No longer detected') && rpt.includes(gone.id));
  const ov = render(<Overview {...p} resolved={[gone]} />);
  okr('Overview links to the resolved findings', /\d+ resolved/.test(ov) && ov.includes('resolved-link'));
  const { buildReportHtml, buildFindingsCsv, buildReportJson } = require('../../static/CloudFix/src/exportReport.js');
  const html = buildReportHtml({ scan: scanData, findings, resolved: [gone], site, summary: 'S' });
  const csv = buildFindingsCsv(findings, [gone]).trim().split('\r\n');
  const json = JSON.parse(buildReportJson({ scan: scanData, findings, resolved: [gone], site }));
  okr('exports include the resolved findings', html.includes('Resolved: no longer detected') && html.includes(gone.id)
    && csv[0].includes('"Jira status"') && csv[0].includes('"Resolved on"') && csv.length === findings.length + 2 && csv[csv.length - 1].includes('"Resolved"') && csv[csv.length - 1].includes('"2026-12-18"')
    && json.scan.resolved.length === 1);
}
const rep = ReactDOMServer.renderToString(cases.Report).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
console.log('\nSUMMARY:', rep.match(/The checks found[^]*?\. The highest[^.]*\./)[0]);
require('fs').writeFileSync(__dirname + '/pages.txt', dump.join('\n'));
if (/simulat/i.test(dump.join('\n'))) { bad += 1; console.log('FAIL a page mentions "simulated"'); } else console.log('PASS no page mentions "simulated"');
console.log(bad ? `${bad} FAILED` : 'ALL RENDERED');
process.exit(bad ? 1 : 0);
