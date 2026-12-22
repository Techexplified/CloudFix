import React, { useMemo, useState } from 'react';
import { Icon, PageHeader, SeverityBadge, sevClass } from '../components';
import {
  SEVERITIES, STATUSES, CHECKS, severityCounts, totalDetections, distinctProjects, projectsLabel, formatDate,
} from '../data';
import { NoScan } from './Overview';

/** The linked Jira issue of a finding, with its status in Jira when CloudFix has read it. */
export function JiraCell({ finding: f }) {
  if (!f.jira) return <span className="muted">Not linked</span>;
  const status = f.jiraStatus && f.jiraStatus.key === f.jira.key ? f.jiraStatus.name : null;
  return <><span className="jira-link">{f.jira.key}</span>{status && <span className="sub">{status}</span>}</>;
}

const SEV_RANK = { Critical: 0, High: 1, Medium: 2, Low: 3 };
const SORTS = {
  Priority: (a, b) => b.score - a.score,
  Severity: (a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || b.score - a.score,
  'Finding ID': (a, b) => a.id.localeCompare(b.id),
  Detections: (a, b) => b.detections - a.detections,
};

export function StatusSelect({ finding, update, className = '' }) {
  return (
    <select className={`mini-select ${className} status-${finding.status.replace(/\s+/g, '-').toLowerCase()}`} value={finding.status}
      aria-label={`Status of ${finding.id}`}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => update(finding.id, { status: e.target.value })}>
      {STATUSES.map((s) => (
        <option key={s} value={s} disabled={s === 'Resolved' && !finding.validated}>
          {s}{s === 'Resolved' && !finding.validated ? ' (needs re-check)' : ''}
        </option>
      ))}
    </select>
  );
}

export function OwnerSelect({ finding, update, users, className = 'mini-select owner' }) {
  const options = finding.owner && !users.some((u) => u.accountId === finding.owner.accountId)
    ? [finding.owner, ...users] : users;
  return (
    <select className={className} value={finding.owner ? finding.owner.accountId : ''} aria-label={`Owner of ${finding.id}`}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => update(finding.id, { owner: options.find((u) => u.accountId === e.target.value) || null })}>
      <option value="">Unassigned</option>
      {options.map((u) => <option key={u.accountId} value={u.accountId}>{u.displayName}</option>)}
    </select>
  );
}

export default function Findings({ scan, findings, resolved = [], update, openFinding, initialFilter, users, go }) {
  const [q, setQ] = useState('');
  const [severity, setSeverity] = useState(initialFilter.severity || '');
  const [category, setCategory] = useState(initialFilter.category || '');
  const [project, setProject] = useState('');
  const [status, setStatus] = useState(initialFilter.status || '');
  const [owner, setOwner] = useState('');
  const [sort, setSort] = useState('Priority');

  const everything = useMemo(() => [...findings, ...resolved], [findings, resolved]);
  const projects = distinctProjects(everything);
  // Categories of the checks that ran in the last scan; the others were not scanned.
  const categories = CHECKS.filter((c) => !scan || scan.checks.includes(c.id)).map((c) => c.category);
  const counts = severityCounts(findings);
  const owners = [...new Map(everything.filter((f) => f.owner).map((f) => [f.owner.accountId, f.owner])).values()];

  const [rows, resolvedRows] = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const matches = (f) => (!severity || f.severity === severity)
      && (!category || f.category === category)
      && (!project || f.projects.includes(project))
      && (!status || f.status === status)
      && (!owner || (owner === 'unassigned' ? !f.owner : f.owner && f.owner.accountId === owner))
      && (!needle || [f.id, f.title, f.type, f.category, f.scope, ...f.projects, ...f.evidence]
        .some((t) => String(t).toLowerCase().includes(needle)));
    return [findings.filter(matches).sort(SORTS[sort]), resolved.filter(matches).sort(SORTS[sort])];
  }, [findings, resolved, q, severity, category, project, status, owner, sort]);

  const header = <PageHeader title="All findings" subtitle="Unique findings prioritized by a rule-based score of severity, reach and evidence confidence." />;
  if (!scan) return <>{header}<NoScan go={go} /></>;

  const filtered = q || severity || category || project || status || owner;
  const clear = () => { setQ(''); setSeverity(''); setCategory(''); setProject(''); setStatus(''); setOwner(''); };

  return (
    <>
      {header}
      <div className="stat-strip">
        <button className={`stat ${!severity ? 'active' : ''}`} onClick={() => setSeverity('')}>
          <span className="stat-bar neutral" /><div><strong>{findings.length}</strong><span>Unique findings</span></div>
        </button>
        {counts.map(({ severity: s, count }) => (
          <button key={s} className={`stat ${severity === s ? 'active' : ''}`} onClick={() => setSeverity(severity === s ? '' : s)}>
            <span className={`stat-bar ${sevClass(s)}`} /><div><strong>{count}</strong><span>{s}</span></div>
          </button>
        ))}
      </div>

      <div className="callout info with-icon">
        <Icon name="info" size={16} />
        {totalDetections(findings)} raw detections were consolidated into {findings.length} unique findings. A finding&apos;s status follows its linked Jira issue, and it is Resolved when a re-check or a new scan no longer finds the problem.
      </div>

      <div className="card table-card">
        <div className="filters">
          <label className="search">
            <Icon name="search" size={16} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search findings, IDs, projects, or evidence" aria-label="Search findings" />
          </label>
          <select value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Severity">
            <option value="">All severities</option>{SEVERITIES.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
            <option value="">All categories</option>{categories.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
            <option value="">All projects</option>{projects.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>{STATUSES.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Owner">
            <option value="">All owners</option><option value="unassigned">Unassigned</option>
            {owners.map((o) => <option key={o.accountId} value={o.accountId}>{o.displayName}</option>)}
          </select>
          <label className="sort">Sort:
            <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort by">
              {Object.keys(SORTS).map((s) => <option key={s}>{s}</option>)}
            </select>
          </label>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Finding</th><th>Severity</th><th className="col-category">Category</th><th>Affected scope</th><th>Status</th><th>Owner</th><th>Jira issue</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((f) => (
                <tr key={f.id} onClick={() => openFinding(f.id)} className="clickable">
                  <td><strong>{f.title}</strong><span className="sub">{f.id} · {f.type} · {f.detections} detection{f.detections === 1 ? '' : 's'} merged{f.source === 'snapshot' ? ' · vs Data Center' : ''}</span></td>
                  <td><SeverityBadge severity={f.severity} /></td>
                  <td className="col-category">{f.category}</td>
                  <td><strong>{projectsLabel(f.projects)}</strong><span className="sub">{f.scope}</span></td>
                  <td><StatusSelect finding={f} update={update} /></td>
                  <td><OwnerSelect finding={f} update={update} users={users} /></td>
                  <td className="small"><JiraCell finding={f} /></td>
                  <td><Icon name="chevronRight" /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <div className="empty">
              {findings.length === 0 ? 'No findings in the last scan.' : 'No findings match these filters.'}
              {filtered && <> <button className="link" onClick={clear}>Clear filters</button></>}
            </div>
          )}
        </div>
      </div>

      {resolvedRows.length > 0 && (
        <div className="card table-card resolved-card">
          <div className="card-head padded">
            <div><div className="eyebrow">Resolved</div><h2 className="card-title">No longer detected · {resolvedRows.length}</h2></div>
            <span className="muted small">Found by an earlier scan; a later scan or re-check no longer finds the problem. A scan that finds it again reopens it.</span>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Finding</th><th>Severity</th><th className="col-category">Category</th><th>Resolved</th><th>Status</th><th>Owner</th><th>Jira issue</th><th /></tr>
              </thead>
              <tbody>
                {resolvedRows.map((f) => (
                  <tr key={f.id} onClick={() => openFinding(f.id)} className="clickable">
                    <td><strong>{f.title}</strong><span className="sub">{f.id} · {f.type} · last detected {formatDate(f.lastDetectedAt)}</span></td>
                    <td><SeverityBadge severity={f.severity} /></td>
                    <td className="col-category">{f.category}</td>
                    <td className="small">{formatDate(f.resolvedAt)}<span className="sub">{f.statusChange && f.statusChange.by === 'recheck' ? 'Re-check passed' : 'Not found by the scan'}</span></td>
                    <td><span className="status-pill status-resolved">Resolved</span></td>
                    <td className="small">{f.owner ? f.owner.displayName : 'Unassigned'}</td>
                    <td className="small"><JiraCell finding={f} /></td>
                    <td><Icon name="chevronRight" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
