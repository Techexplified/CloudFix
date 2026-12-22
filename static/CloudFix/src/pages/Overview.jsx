import React, { useState } from 'react';
import { Card, CardHead, Icon, Bar, ScoreRing, KV, PageHeader, SeverityBadge, sevClass } from '../components';
import {
  CATEGORIES, CHECKS, SEVERITIES, SEVERITY_WEIGHT,
  severityCounts, healthScore, scoreLabel, totalDetections, fmt, formatDate, formatDuration, projectsLabel,
} from '../data';

export function ScoreBasis({ findings }) {
  const { penalty, score } = healthScore(findings);
  return (
    <div className="score-basis">
      <p className="muted small">100 minus a weighted penalty per unique finding (not per raw detection).</p>
      {severityCounts(findings).map(({ severity, count }) => (
        <div className="basis-row" key={severity}>
          <span>{count} {severity} × {SEVERITY_WEIGHT[severity]}</span>
          <strong>−{count * SEVERITY_WEIGHT[severity]}</strong>
        </div>
      ))}
      <div className="basis-row total"><span>100 − {penalty}</span><strong>{score}</strong></div>
    </div>
  );
}

export function NoScan({ go }) {
  return (
    <Card className="empty-state">
      <div className="empty-icon"><Icon name="scan" size={26} /></div>
      <h2 className="card-title">No health scan yet</h2>
      <p className="muted">Run a health scan to check your Jira Cloud workflows, fields, filters and permissions for migration issues.</p>
      <button className="btn primary" onClick={() => go('scan')}><Icon name="scan" />Run health scan</button>
    </Card>
  );
}

const highestSeverity = (list) => SEVERITIES.find((s) => list.some((f) => f.severity === s));

export default function Overview({ scan, findings, resolved = [], go, openFinding }) {
  const [showBasis, setShowBasis] = useState(false);
  const header = (
    <PageHeader
      title="Migration overview"
      subtitle={scan && scan.snapshot
        ? `Diagnostic summary of your Jira Cloud configuration compared with the Data Center snapshot ${scan.snapshot.label}.`
        : 'Diagnostic summary of your Jira Cloud configuration after migration.'}
      action={<button className="btn primary" onClick={() => go('scan')}><Icon name="scan" />Run health scan</button>}
    />
  );
  if (!scan) return <>{header}<NoScan go={go} /></>;

  const { score } = healthScore(findings);
  const counts = severityCounts(findings);
  const critHigh = findings.filter((f) => f.severity === 'Critical' || f.severity === 'High').length;
  const top = [...findings].sort((a, b) => b.score - a.score).slice(0, 4);
  const categories = CATEGORIES.filter((cat) => scan.checks.includes(CHECKS.find((c) => c.category === cat).id));
  const resolvedCount = findings.filter((f) => f.status === 'Resolved').length + resolved.length;

  return (
    <>
      {header}
      <div className="grid overview-top">
        <Card>
          <CardHead eyebrow="Migration health score" title={scoreLabel(score)}
            right={<span className="pill info"><span className="dot" />Diagnostic estimate</span>} />
          <div className="score-row">
            <ScoreRing score={score} />
            <div className="score-text">
              <p><strong>{critHigh} critical or high</strong> findings among {findings.length} unique findings.</p>
              <button className="link" onClick={() => setShowBasis(!showBasis)} aria-expanded={showBasis}>
                {showBasis ? 'Hide score basis' : 'How is this calculated?'}
                <Icon name={showBasis ? 'chevronDown' : 'chevronRight'} size={16} />
              </button>
              <p className="muted small with-icon"><Icon name="clock" size={16} />Scan: {formatDate(scan.finishedAt)} · {formatDuration(scan.durationMs)}</p>
            </div>
          </div>
          <div className="card-foot">
            {showBasis ? <ScoreBasis findings={findings} /> : (
              <p className="muted small">Diagnostic estimate based on rule-based checks of your Jira Cloud configuration{scan.snapshot ? ' and its comparison with the Data Center snapshot' : ''}. It is not a migration guarantee.</p>
            )}
          </div>
        </Card>

        <Card>
          <CardHead eyebrow="Unique findings" title={`${findings.length} total`}
            right={<button className="icon-btn" aria-label="View all findings" onClick={() => go('findings')}><Icon name="chevronRight" /></button>} />
          <div className="sev-bars">
            {counts.map(({ severity, count }) => (
              <button className="sev-bar-row" key={severity} onClick={() => go('findings', { severity })}>
                <span className={`sev-label ${sevClass(severity)}`}><span className="dot" />{severity}</span>
                <Bar value={count} max={Math.max(1, findings.length)} colorClass={sevClass(severity)} />
                <strong>{count}</strong>
              </button>
            ))}
          </div>
          {resolvedCount > 0 && (
            <button className="link mt-auto resolved-link" onClick={() => go('findings', { status: 'Resolved' })}>
              <Icon name="check" size={16} />{resolvedCount} resolved <Icon name="arrowRight" size={16} />
            </button>
          )}
        </Card>

        <Card>
          <CardHead eyebrow="Scan coverage" title={`${fmt(scan.objects)} objects checked`} />
          <div className="kv-list">
            <KV label="Diagnostic checks" value={`${scan.checks.length} of ${CHECKS.length}`} />
            <KV label="Rules evaluated" value={fmt(scan.rules.length)} />
            <KV label="Raw detections" value={`${fmt(totalDetections(findings))} → ${findings.length} unique`} />
            <KV label="Data Center snapshot" value={scan.snapshot ? scan.snapshot.label : 'Not used'} />
            <KV label="Unavailable data" value={scan.unavailable.length ? `${scan.unavailable.length} areas` : 'None'} />
          </div>
          <button className="link mt-auto" onClick={() => go('connections')}>View data coverage <Icon name="arrowRight" size={16} /></button>
        </Card>
      </div>

      <div className="grid overview-bottom">
        <Card>
          <CardHead eyebrow="Findings by diagnostic category" title="Where to focus" />
          <div className="cat-list">
            {categories.map((cat) => {
              const list = findings.filter((f) => f.category === cat);
              const sev = highestSeverity(list);
              return (
                <button className="cat-row" key={cat} onClick={() => go('findings', { category: cat })}>
                  <div className="cat-line"><span>{cat}</span><strong>{list.length}</strong></div>
                  <Bar value={list.length} max={Math.max(1, findings.length)} colorClass={sev ? sevClass(sev) : ''} />
                </button>
              );
            })}
          </div>
        </Card>

        <Card>
          <CardHead eyebrow="Highest priority" title="Top findings by rule-based score"
            right={<button className="link" onClick={() => go('findings')}>View all</button>} />
          <div className="top-list">
            {top.length === 0 && <p className="muted">No findings in the last scan. Your configuration passed every rule that was checked.</p>}
            {top.map((f) => (
              <button className="top-row" key={f.id} onClick={() => openFinding(f.id)}>
                <SeverityBadge severity={f.severity} />
                <div className="top-text">
                  <strong>{f.title}</strong>
                  <span className="muted small">{f.id}{f.projects.length ? ` · ${projectsLabel(f.projects)}` : ''} · score {f.score}</span>
                </div>
                <Icon name="chevronRight" />
              </button>
            ))}
          </div>
        </Card>
      </div>
    </>
  );
}
