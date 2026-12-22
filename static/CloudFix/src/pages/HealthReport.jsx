import React, { useEffect, useState } from 'react';
import { Bar, Card, CardHead, Icon, PageHeader, ScoreRing, SeverityBadge, sevClass } from '../components';
import {
  SEVERITY_WEIGHT, CATEGORIES, CHECKS, severityCounts, healthScore, totalDetections, distinctProjects, fmt, formatDate, projectsLabel,
} from '../data';
import {
  buildReportHtml, buildFindingsCsv, buildReportJson, downloadFile, exportFileName,
} from '../exportReport';
import { NoScan } from './Overview';
import { JiraCell } from './Findings';

const EXPORTS = [
  { id: 'html', label: 'Report (HTML)', hint: 'Full report with evidence; open it and print to PDF' },
  { id: 'csv', label: 'Findings (CSV)', hint: 'One row per finding, for Excel or Google Sheets' },
  { id: 'json', label: 'Scan data (JSON)', hint: 'Complete scan results for other tools' },
];

function ExportMenu({ scan, findings, resolved, site, notify }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setOpen(false);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [open]);

  const run = (id) => {
    setOpen(false);
    try {
      if (id === 'html') {
        downloadFile(exportFileName(site, scan, 'html'), buildReportHtml({
          scan,
          findings,
          resolved,
          site,
          summary: scan.aiSummary ? scan.aiSummary.summary : executiveSummary(scan, findings),
          priorities: scan.aiSummary ? scan.aiSummary.priorities : [],
          aiAssisted: Boolean(scan.aiSummary),
        }), 'text/html;charset=utf-8');
      } else if (id === 'csv') {
        downloadFile(exportFileName(site, scan, 'csv'), buildFindingsCsv(findings, resolved), 'text/csv;charset=utf-8');
      } else {
        downloadFile(exportFileName(site, scan, 'json'), buildReportJson({ scan, findings, resolved, site }), 'application/json');
      }
      notify('Export downloaded.');
    } catch (e) {
      notify(`Export failed: ${e.message}`, 'error');
    }
  };

  return (
    <div className="help-wrap">
      <button className="btn" onClick={(e) => { e.stopPropagation(); setOpen(!open); }} aria-haspopup="menu" aria-expanded={open}>
        <Icon name="download" />Export<Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="menu export" role="menu" onClick={(e) => e.stopPropagation()}>
          {EXPORTS.map((x) => (
            <button key={x.id} role="menuitem" className="export-item" onClick={() => run(x.id)}>
              <strong>{x.label}</strong><span className="muted tiny">{x.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const SEV_COLORS = {
  Critical: 'var(--critical)', High: 'var(--high)', Medium: 'var(--medium)', Low: 'var(--low)',
};

/** Severity share of the unique findings, as a donut with the total in the middle. */
function SeverityDonut({ counts, total, size = 132 }) {
  const stroke = 18;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  let offset = 0;
  return (
    <div className="ring donut" style={{ width: size, height: size }}>
      <svg width={size} height={size} role="img" aria-label={counts.map((x) => `${x.severity} ${x.count}`).join(', ')}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#e2e5ea" strokeWidth={stroke} />
        {total > 0 && counts.filter((x) => x.count > 0).map(({ severity, count }) => {
          const len = (count / total) * c;
          const seg = (
            <circle key={severity} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={SEV_COLORS[severity]} strokeWidth={stroke}
              strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-offset} transform={`rotate(-90 ${size / 2} ${size / 2})`}>
              <title>{`${severity}: ${count}`}</title>
            </circle>
          );
          offset += len;
          return seg;
        })}
      </svg>
      <div className="ring-label"><strong>{total}</strong><span>findings</span></div>
    </div>
  );
}

function executiveSummary(scan, findings) {
  if (findings.length === 0) return 'The checks found no issues in the selected categories. Your Jira Cloud configuration passed every rule that was evaluated.';
  const c = Object.fromEntries(severityCounts(findings).map((s) => [s.severity, s.count]));
  const largest = CATEGORIES
    .map((cat) => ({ cat, n: findings.filter((f) => f.category === cat).length }))
    .sort((a, b) => b.n - a.n)[0];
  const top = [...findings].sort((a, b) => b.score - a.score)[0];
  const projects = distinctProjects(findings).length;
  const parts = [
    `The checks found ${findings.length} unique findings (${c.Critical} critical, ${c.High} high)${projects ? ` affecting ${projects} projects` : ''}, consolidated from ${totalDetections(findings)} raw detections.`,
    `The largest group is ${largest.cat.toLowerCase()}.`,
    `The highest-priority finding is ${top.id}: ${top.title.charAt(0).toLowerCase()}${top.title.slice(1)}.`,
  ];
  if (scan.unavailable.length) parts.push(`${scan.unavailable.length} areas could not be read, so they were not checked.`);
  return parts.join(' ');
}

export default function HealthReport({ scan, findings, resolved = [], go, openFinding, site, notify }) {
  const header = (
    <PageHeader eyebrow={scan ? `Health report · Scan of ${formatDate(scan.finishedAt)}` : 'Health report'} title="Migration health report"
      subtitle={`Findings summary for ${site.orgName || site.title} (${site.host}).`}
      action={(
        <div className="header-actions">
          {scan && <ExportMenu scan={scan} findings={findings} resolved={resolved} site={site} notify={notify} />}
          {scan && <button className="btn primary" onClick={() => go('scan')}><Icon name="refresh" />Run new scan</button>}
        </div>
      )} />
  );
  if (!scan) return <>{header}<NoScan go={go} /></>;

  const { score } = healthScore(findings);
  const counts = severityCounts(findings);
  const critHigh = findings.filter((f) => f.severity === 'Critical' || f.severity === 'High').length;
  const sorted = [...findings].sort((a, b) => b.score - a.score);
  const unassigned = findings.filter((f) => !f.owner).length;
  const linked = findings.filter((f) => f.jira).length;
  const resolvedCount = findings.filter((f) => f.status === 'Resolved').length + resolved.length;
  const byCategory = CATEGORIES
    .map((cat) => ({ cat, n: findings.filter((f) => f.category === cat).length }))
    .filter((c) => c.n > 0)
    .sort((a, b) => b.n - a.n);
  const weights = Object.entries(SEVERITY_WEIGHT).map(([k, v]) => `${k} ${v}`).join(', ');

  return (
    <>
      {header}
      <Card className="report-hero">
        <div>
          <div className="eyebrow">Migration health score · Diagnostic estimate</div>
          <h2 className="hero-title">{critHigh} of {findings.length} unique findings are critical or high severity</h2>
          <p className="muted">Score = 100 − weighted penalty per unique finding ({weights}). Diagnostic estimate based on rule-based checks of your Jira Cloud configuration{scan.snapshot ? ' and its comparison with the Data Center snapshot' : ''}. It is not a migration guarantee.</p>
          <div className="hero-meta muted small">
            <span className="with-icon"><Icon name="check" size={16} />{fmt(scan.objects)} objects checked</span>
            <span className="with-icon"><Icon name="clock" size={16} />Scanned {formatDate(scan.finishedAt)}</span>
            {scan.checks.length < CHECKS.length && (
              <span className="with-icon"><Icon name="scan" size={16} />{scan.checks.length} of {CHECKS.length} checks: {CHECKS.filter((c) => scan.checks.includes(c.id)).map((c) => c.category).join(', ')}</span>
            )}
          </div>
        </div>
        <ScoreRing score={score} size={108} />
      </Card>

      <div className="grid report-mid">
        <Card>
          <CardHead eyebrow="Severity breakdown" title={`${findings.length} unique findings`} />
          <div className="sev-split">
            <SeverityDonut counts={counts} total={findings.length} />
            <div className="sev-legend">
              {counts.map(({ severity, count }) => (
                <div key={severity} className="legend-row">
                  <span className={`sev-label ${sevClass(severity)}`}><span className="dot" />{severity}</span>
                  <span><strong>{count}</strong><span className="muted tiny pct">{findings.length ? Math.round((count / findings.length) * 100) : 0}%</span></span>
                </div>
              ))}
            </div>
          </div>
          {byCategory.length > 0 && (
            <>
              <div className="section-label plain">By category</div>
              <div className="cat-bars">
                {byCategory.map(({ cat, n }) => (
                  <div key={cat} className="cat-bar">
                    <span className="small">{cat}</span>
                    <Bar value={n} max={byCategory[0].n} />
                    <strong className="small">{n}</strong>
                  </div>
                ))}
              </div>
            </>
          )}
        </Card>

        <Card>
          <div className="ai-head">
            <span className="ai-icon"><Icon name={scan.aiSummary ? 'sparkle' : 'report'} /></span>
            <div>
              <div className="eyebrow">{scan.aiSummary ? 'AI-assisted summary' : 'Summary'}</div>
              <h2 className="card-title">Executive summary</h2>
            </div>
          </div>
          <p className="summary-text">{scan.aiSummary ? scan.aiSummary.summary : executiveSummary(scan, findings)}</p>
          {scan.aiSummary && scan.aiSummary.priorities.length > 0 && (
            <>
              <div className="section-label plain">Recommended next actions</div>
              <ol className="ai-steps">{scan.aiSummary.priorities.map((p) => <li key={p}>{p}</li>)}</ol>
            </>
          )}
          <div className="ai-note">
            <Icon name={scan.aiSummary ? 'sparkle' : 'info'} size={14} />
            <span>{scan.aiSummary
              ? 'Generated by Forge LLM from the scan evidence. It does not certify any configuration.'
              : 'Generated from the scan evidence. It does not certify any configuration.'}</span>
          </div>
        </Card>
      </div>

      <div className="card table-card">
        <div className="card-head padded">
          <div><div className="eyebrow">Findings</div><h2 className="card-title">All findings by priority</h2></div>
          <span className="muted small">{unassigned} unassigned · {linked} linked to Jira · {resolvedCount} resolved with validation</span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Finding</th><th>Severity</th><th>Affected scope</th><th>Score</th><th>Status</th><th>Owner</th><th>Jira issue</th><th /></tr></thead>
            <tbody>
              {sorted.map((f) => (
                <tr key={f.id} className="clickable" onClick={() => openFinding(f.id)}>
                  <td><strong>{f.title}</strong><span className="sub">{f.id} · {f.category}</span></td>
                  <td><SeverityBadge severity={f.severity} /></td>
                  <td>{f.projects.length ? projectsLabel(f.projects) : f.scope}</td>
                  <td><span className="score-chip">{f.score}</span></td>
                  <td><span className={`status-pill status-${f.status.replace(' ', '-').toLowerCase()}`}>{f.status}</span></td>
                  <td>{f.owner ? f.owner.displayName : 'Unassigned'}</td>
                  <td className="small"><JiraCell finding={f} /></td>
                  <td><Icon name="chevronRight" /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {sorted.length === 0 && <div className="empty">No findings in the last scan.</div>}
        </div>
      </div>

      {resolved.length > 0 && (
        <div className="card table-card resolved-card">
          <div className="card-head padded">
            <div><div className="eyebrow">Resolved</div><h2 className="card-title">No longer detected</h2></div>
            <span className="muted small">{resolved.length} finding{resolved.length === 1 ? '' : 's'} from earlier scans that a later scan or re-check no longer finds</span>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Finding</th><th>Severity</th><th>Resolved</th><th>Owner</th><th>Jira issue</th><th /></tr></thead>
              <tbody>
                {resolved.map((f) => (
                  <tr key={f.id} className="clickable" onClick={() => openFinding(f.id)}>
                    <td><strong>{f.title}</strong><span className="sub">{f.id} · {f.category}</span></td>
                    <td><SeverityBadge severity={f.severity} /></td>
                    <td className="small">{formatDate(f.resolvedAt)}</td>
                    <td>{f.owner ? f.owner.displayName : 'Unassigned'}</td>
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
