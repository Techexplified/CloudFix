import React, { useEffect, useState } from 'react';
import { Icon, PageHeader } from '../components';
import { call } from '../api';
import { fmt, formatDate } from '../data';
import { NoScan } from './Overview';

// The four tabs, one per diagnostic check, in the order of the prototype.
const TABS = [
  { id: 'workflow', label: 'Workflow', source: 'Workflows & statuses', target: 'Jira Cloud workflows & statuses' },
  { id: 'config', label: 'Fields', source: 'Projects, custom fields & options', target: 'Cloud projects & field catalog' },
  { id: 'permission', label: 'Permissions', source: 'Permission schemes & groups', target: 'Cloud schemes & directory groups' },
  { id: 'jql', label: 'Filters', source: 'Filters & dashboards', target: 'Cloud filters, dashboards & JQL validator' },
];

const COMPARE_STATES = [
  { key: 'Matched', hint: 'Equivalent in both environments', icon: 'check', cls: 'matched' },
  { key: 'Mismatched', hint: 'Present in both, values differ', glyph: '!', cls: 'mismatched' },
  { key: 'Missing', hint: 'Evidence shows absent in target', icon: 'minus', cls: 'missing' },
  { key: 'Unavailable', hint: 'Data not available to compare', glyph: '?', cls: 'unavailable' },
];

const RULE_STATES = [
  { key: 'Passed', hint: 'No issues found', icon: 'check', cls: 'matched' },
  { key: 'Issues found', hint: 'At least one object failed', glyph: '!', cls: 'missing' },
  { key: 'Unavailable', hint: 'Data could not be read', glyph: '?', cls: 'unavailable' },
];

// How each comparison area is named on the Cloud side, and what "missing" means there.
const AREAS = {
  Projects: { cloud: 'Cloud projects', missing: 'No project with this key in Jira Cloud.' },
  Fields: { cloud: 'Cloud field catalog', missing: 'No custom field with this name in Jira Cloud.' },
  'Field options': { cloud: 'Cloud field contexts', missing: 'The Cloud field has none of these options.' },
  Statuses: { cloud: 'Cloud statuses', missing: 'No status with this name in Jira Cloud.' },
  Workflows: { cloud: 'Cloud workflows', missing: 'No workflow with this name in Jira Cloud.' },
  Transitions: { cloud: 'Cloud workflow transitions', missing: 'The matching Cloud workflow has no transition with this name.' },
  Groups: { cloud: 'Cloud directory groups', missing: 'No group with this name in the Cloud directory.' },
  'Permission schemes': { cloud: 'Cloud permission schemes', missing: 'No permission scheme with this name in Jira Cloud.' },
  Filters: { cloud: 'Cloud filters & JQL validator', missing: 'No shared filter with this name that the app can see in Cloud.' },
  Dashboards: { cloud: 'Cloud dashboards', missing: 'No shared dashboard with this name that the app can see in Cloud.' },
};

const ruleState = (r) => (r.unavailable ? 'Unavailable' : r.failed > 0 ? 'Issues found' : 'Passed');
const rowClass = (status) => ({ Missing: 'row-missing', Mismatched: 'row-mismatched', Unavailable: 'row-unavailable' }[status] || '');

/** Evidence for a comparison row: the check's own note, or what its status means for that area. */
function evidenceOf(r) {
  if (r.note) return r.note;
  if (r.status === 'Missing') return (AREAS[r.area] && AREAS[r.area].missing) || 'Not found in Jira Cloud.';
  if (r.status === 'Mismatched') return 'Present in both, but the values differ.';
  if (r.status === 'Unavailable') return 'The Cloud data could not be read, so it was not compared.';
  return 'Same in Data Center and Cloud.';
}

// One column grid for the page's table: property, two values, status, evidence.
function TableCols() {
  return (
    <colgroup>
      <col className="col-item" /><col className="col-value" /><col className="col-value" /><col className="col-status" /><col className="col-evidence" />
    </colgroup>
  );
}

const FindingChips = ({ ids, openFinding }) => ids.map((id) => (
  <button key={id} className="finding-chip" onClick={() => openFinding(id)}>{id}</button>
));

export function CompareRows({ rows, openFinding, focusId }) {
  return rows.map((r, i) => (
    <tr key={`${r.area}-${r.item}-${i}`} className={`${rowClass(r.status)} ${focusId && r.findingId === focusId ? 'row-focus' : ''}`}>
      <td>{r.item}<span className="sub">{r.area}</span></td>
      <td>{r.dc}</td>
      <td>{r.cloud}</td>
      <td><span className={`tag tag-${r.status.toLowerCase()}`}>{r.status}</span></td>
      <td>
        <span className="evidence-text">{evidenceOf(r)}</span>
        {r.findingId && <FindingChips ids={[r.findingId]} openFinding={openFinding} />}
      </td>
    </tr>
  ));
}

function StateSummary({ states, counts }) {
  return (
    <div className="state-summary" style={{ gridTemplateColumns: `repeat(${states.length}, 1fr)` }}>
      {states.map((s) => (
        <div className="state" key={s.key}>
          <span className={`state-icon st-${s.cls}`}>{s.icon ? <Icon name={s.icon} size={16} /> : s.glyph}</span>
          <div><strong>{fmt(counts[s.key] || 0)} {s.key.toLowerCase()}</strong><span className="muted tiny">{s.hint}</span></div>
        </div>
      ))}
    </div>
  );
}

/** Data Center values next to Cloud for one check: the page's only table when a snapshot was compared. */
function Comparison({ scan, tab, counts, site, diffOnly, openFinding, focusId, clearFocus, cloudOnly }) {
  const [state, setState] = useState({ status: 'loading' });
  const [area, setArea] = useState('all');

  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    setArea('all');
    call('getComparison', { checkId: tab.id })
      .then((res) => live && setState({ status: 'ready', comparison: res.comparison }))
      .catch((e) => live && setState({ status: 'error', error: e.message }));
    return () => { live = false; };
  }, [scan.id, tab.id]);

  const all = state.status === 'ready' && state.comparison ? state.comparison.rows : [];
  const truncated = Boolean(state.status === 'ready' && state.comparison && state.comparison.truncated);
  const areas = [...new Set(all.map((r) => r.area))];
  const inArea = area === 'all' ? all : all.filter((r) => r.area === area);
  const focusRows = focusId ? all.filter((r) => r.findingId === focusId) : [];
  const focused = focusRows.length > 0;
  const shown = focused ? focusRows : inArea.filter((r) => !diffOnly || r.status !== 'Matched');

  // The scan counts every row; the stored rows can be a sample on a large site.
  const shownCounts = area === 'all' ? counts : inArea.reduce((c, r) => ({ ...c, [r.status]: (c[r.status] || 0) + 1 }), {});
  const differences = (shownCounts.Missing || 0) + (shownCounts.Mismatched || 0);
  const diffFindings = new Set(inArea.filter((r) => r.findingId && r.status !== 'Matched').map((r) => r.findingId));
  const dcVersion = scan.snapshot.version ? `Data Center · ${scan.snapshot.version}` : 'Data Center';
  const countIn = (a) => all.filter((r) => r.area === a).length;

  return (
    <>
      <div className="compare-selects">
        <label>Data Center source
          <select value={area} onChange={(e) => setArea(e.target.value)} aria-label="Data Center source">
            <option value="all">{tab.source} · {scan.snapshot.label}</option>
            {areas.map((a) => <option key={a} value={a}>{a} · {fmt(countIn(a))} in Data Center</option>)}
          </select>
        </label>
        <span className="swap-icon"><Icon name="swap" /></span>
        <label>Jira Cloud target
          <select value={area} onChange={(e) => setArea(e.target.value)} aria-label="Jira Cloud target">
            <option value="all">{tab.target} · {site.host}</option>
            {areas.map((a) => <option key={a} value={a}>{(AREAS[a] && AREAS[a].cloud) || `Cloud ${a.toLowerCase()}`}</option>)}
          </select>
        </label>
      </div>

      <StateSummary states={COMPARE_STATES} counts={shownCounts} />

      {state.status === 'ready' && (differences > 0 || focused || cloudOnly.length > 0) && (
        <div className="compare-note">
          {focused ? (
            <>Showing the {fmt(focusRows.length)} {focusRows.length === 1 ? 'row' : 'rows'} behind <strong>{focusId}</strong>. <button className="link small inline" onClick={clearFocus}>Show all rows</button></>
          ) : (
            <>
              {differences > 0 && (
                <>{fmt(differences)} {differences === 1 ? 'difference is' : 'differences are'} grouped into {fmt(diffFindings.size)} {diffFindings.size === 1 ? 'finding' : 'findings'}: each finding covers every row of the same kind. </>
              )}
              {cloudOnly.length > 0 && (
                <span className="cloud-only">
                  {differences > 0 ? 'Checking Cloud alone also found ' : 'Checking Cloud alone found '}
                  <FindingChips ids={cloudOnly} openFinding={openFinding} />
                </span>
              )}
            </>
          )}
        </div>
      )}

      <div className="table-wrap">
        <table className="table compare">
          <TableCols />
          <thead>
            <tr><th>Property</th><th>{dcVersion}</th><th>Jira Cloud</th><th>Status</th><th>Evidence</th></tr>
          </thead>
          <tbody><CompareRows rows={shown} openFinding={openFinding} focusId={focusId} /></tbody>
        </table>
        {state.status === 'loading' && <div className="empty">Loading the comparison…</div>}
        {state.status === 'error' && <div className="empty">The comparison could not be loaded: {state.error}</div>}
        {state.status === 'ready' && !state.comparison && <div className="empty">Run the scan again to load this comparison.</div>}
        {state.status === 'ready' && state.comparison && shown.length === 0 && (
          <div className="empty">{diffOnly ? 'No differences: every compared entry matches Cloud.' : 'Nothing was compared here.'}</div>
        )}
      </div>
      <p className="muted small table-note">
        Snapshot exported {formatDate(scan.snapshot.generatedAt)}, compared with {site.host} in the scan of {formatDate(scan.finishedAt)}.
        Items are marked Missing only when the Cloud data was read completely.
        {truncated ? ` Showing ${fmt(all.length)} rows, differences first; every difference is in the findings.` : ''}
      </p>
    </>
  );
}

/** Rule results for one check: the page's table when there is no Data Center comparison. */
function Rules({ rules, issuesOnly, openFinding, focusId }) {
  const shown = rules.filter((r) => !issuesOnly || ruleState(r) !== 'Passed');
  const counts = rules.reduce((c, r) => ({ ...c, [ruleState(r)]: (c[ruleState(r)] || 0) + 1 }), {});
  return (
    <>
      <StateSummary states={RULE_STATES} counts={counts} />
      <div className="table-wrap">
        <table className="table compare">
          <TableCols />
          <thead>
            <tr><th>Rule</th><th>Objects checked</th><th>Failed</th><th>Status</th><th>Evidence</th></tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const st = ruleState(r);
              return (
                <tr key={`${r.area}-${r.rule}`} className={`${st === 'Issues found' ? 'row-missing' : st === 'Unavailable' ? 'row-unavailable' : ''} ${focusId && r.findingIds.includes(focusId) ? 'row-focus' : ''}`}>
                  <td>{r.rule}<span className="sub">{r.area}</span></td>
                  <td>{r.unavailable ? '—' : fmt(r.checked)}</td>
                  <td>{r.unavailable ? '—' : fmt(r.failed)}</td>
                  <td><span className={`tag tag-${st === 'Passed' ? 'matched' : st === 'Issues found' ? 'missing' : 'unavailable'}`}>{st}</span></td>
                  <td>
                    <span className="evidence-text">
                      {st === 'Unavailable' ? 'The data could not be read.' : st === 'Passed' ? `All ${fmt(r.checked)} passed.` : `${fmt(r.failed)} of ${fmt(r.checked)} failed.`}
                    </span>
                    <FindingChips ids={r.findingIds} openFinding={openFinding} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {shown.length === 0 && <div className="empty">{rules.length === 0 ? 'No rules were evaluated.' : 'Every rule in this area passed.'}</div>}
      </div>
    </>
  );
}

export default function Configuration({
  scan, go, openFinding, site, initialFilter = {}, onTab,
}) {
  // Only the checks that ran in the last scan get a tab; the others were not scanned.
  const tabs = scan ? TABS.filter((t) => scan.checks.includes(t.id)) : TABS;
  const [tabId, setTabId] = useState(() => (tabs.some((t) => t.id === initialFilter.tab) ? initialFilter.tab : (tabs[0] || TABS[0]).id));
  const [diffOnly, setDiffOnly] = useState(true);
  // Opened from a finding's "Compare configuration": its rows are shown.
  const [focusId, setFocusId] = useState(initialFilter.findingId || null);

  const header = (
    <PageHeader eyebrow="Configuration reconciliation" title="Configuration comparison"
      subtitle={scan && scan.snapshot
        ? `Data Center snapshot ${scan.snapshot.label} compared with Jira Cloud. Items are marked Missing only when the evidence supports it.`
        : 'Every rule CloudFix evaluated in Jira Cloud. Upload a Data Center snapshot to compare the two side by side.'}
      action={scan && <button className="btn primary" onClick={() => go('report')}>View health report <Icon name="arrowRight" /></button>} />
  );
  if (!scan) return <>{header}<NoScan go={go} /></>;

  if (tabs.length === 0) return <>{header}<section className="card"><div className="empty">No diagnostic check finished in the last scan. Run a new scan to compare the configuration.</div></section></>;
  const tab = tabs.find((t) => t.id === tabId) || tabs[0];
  const ran = scan.checks.includes(tab.id);
  const counts = scan.comparison && scan.comparison[tab.id];
  const compared = Boolean(ran && scan.snapshot && counts);
  const rules = scan.rules.filter((r) => r.checkId === tab.id);
  // Findings of this check that come from Cloud alone (not from a comparison row).
  const cloudOnly = [...new Set(scan.findings.filter((f) => f.source !== 'snapshot' && rules.some((r) => r.findingIds.includes(f.id))).map((f) => f.id))];

  return (
    <>
      {header}
      <section className="card table-card compare-card">
        <div className="compare-tabs">
          <div className="tabs" role="tablist">
            {tabs.map((t) => (
              <button key={t.id} role="tab" aria-selected={tab.id === t.id} className={`tab ${tab.id === t.id ? 'active' : ''}`}
                onClick={() => { setTabId(t.id); setFocusId(null); if (onTab) onTab(t.id); }}>{t.label}</button>
            ))}
          </div>
          {ran && (
            <label className="toggle">
              {compared ? 'Show differences only' : 'Show issues only'}
              <input type="checkbox" checked={diffOnly} onChange={(e) => setDiffOnly(e.target.checked)} />
              <span className="switch" />
            </label>
          )}
        </div>

        {!ran && <div className="empty">This check was not part of the last scan. Select it on Run scan to include it.</div>}
        {ran && compared && (
          <Comparison scan={scan} tab={tab} counts={counts} site={site} diffOnly={diffOnly} openFinding={openFinding}
            focusId={focusId} clearFocus={() => setFocusId(null)} cloudOnly={cloudOnly} />
        )}
        {ran && !compared && (
          <>
            <div className="compare-note">
              {scan.snapshot
                ? 'The Data Center snapshot has no data for this check, so these are the rules checked in Jira Cloud.'
                : <>No Data Center snapshot was compared in this scan. <button className="link small inline" onClick={() => go('connections')}>Upload a snapshot</button> to see Data Center and Cloud values side by side.</>}
            </div>
            <Rules rules={rules} issuesOnly={diffOnly} openFinding={openFinding} focusId={focusId} />
          </>
        )}
      </section>
    </>
  );
}
