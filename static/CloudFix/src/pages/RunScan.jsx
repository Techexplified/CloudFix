import React from 'react';
import { Card, CardHead, Icon, KV, PageHeader } from '../components';
import { CHECKS, POST_SCAN_STEPS, checkById, fmt, formatDate } from '../data';
import { categoriesFor, categoryDef } from '../snapshotSchema';

/** Snapshot categories a check compares, among those the uploaded snapshot contains. */
const comparedFor = (checkId, snapshot) => (snapshot
  ? categoriesFor(checkId).filter((n) => snapshot.categories.some((c) => c.name === n && c.status !== 'unavailable'))
  : []);

export function RunScan({ selected, setSelected, start, inventory, site, snapshot, go }) {
  const toggle = (id) => setSelected(selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id]);
  const allSelected = selected.length === CHECKS.length;
  const blocker = selected.length === 0 ? 'Select at least one diagnostic check.' : null;

  return (
    <>
      <PageHeader title="Run health scan"
        subtitle={snapshot
          ? 'Choose the diagnostic checks to run against Jira Cloud and compare with your Data Center snapshot.'
          : 'Choose the diagnostic checks to run against your Jira Cloud configuration.'} />
      <div className="grid scan-layout">
        <div className="stack">
          <Card>
            <CardHead eyebrow="Diagnostic checks" title="Select checks"
              right={<button className="link" onClick={() => setSelected(allSelected ? [] : CHECKS.map((c) => c.id))}>{allSelected ? 'Clear all' : 'Select all'}</button>} />
            <div className="check-list">
              {CHECKS.map((c) => {
                const compared = comparedFor(c.id, snapshot);
                const on = selected.includes(c.id);
                return (
                  <label className={`check-row ${on ? '' : 'off'}`} key={c.id}>
                    <input type="checkbox" checked={on} onChange={() => toggle(c.id)} />
                    <div className="check-text">
                      <strong>{c.name}</strong>
                      <span className="muted small">{c.description}</span>
                      {on && compared.length > 0 && <span className="compare-hint">Compares Data Center {compared.map((n) => categoryDef(n).label.toLowerCase()).join(', ')}</span>}
                      {!on && <span className="skip-hint">Not scanned: left out of the results, the comparison and the report</span>}
                    </div>
                    <span className="chip">{inventory ? (c.scope(inventory) || 'Unavailable') : 'Counting…'}</span>
                  </label>
                );
              })}
            </div>
          </Card>
        </div>

        <Card className="sticky">
          <CardHead eyebrow="Scan summary" title={blocker ? 'Not ready' : 'Ready to scan'} />
          <div className="kv-list">
            <KV label="Target" value={site.host} />
            <KV label="Source" value={snapshot ? (snapshot.source.title || 'Data Center snapshot') : 'Jira Cloud configuration'} />
            {snapshot && <KV label="Snapshot exported" value={snapshot.generatedAt ? formatDate(snapshot.generatedAt) : 'Unknown'} />}
            <KV label="Checks selected" value={`${selected.length} of ${CHECKS.length}`} />
            <KV label="Projects on site" value={inventory ? fmt(inventory.projects) : '…'} />
          </div>
          {!snapshot && (
            <p className="muted small snapshot-hint">
              No Data Center snapshot uploaded, so the checks look at Cloud alone.{' '}
              <button className="link small inline" onClick={() => go('connections')}>Upload a snapshot</button>
            </p>
          )}
          <div className="ai-note">
            <Icon name="sparkle" size={14} />
            <div><strong>AI runs after the checks</strong><span>Forge LLM explains each finding and suggests fix steps. It does not detect issues or change configuration.</span></div>
          </div>
          {blocker && <p className="blocker small">{blocker}</p>}
          <button className="btn primary block" disabled={!!blocker} onClick={start}><Icon name="scan" />Start health scan</button>
        </Card>
      </div>
    </>
  );
}

// Which post-scan step (index in POST_SCAN_STEPS) each phase is working on.
const POST_STEP = { post: 1, ai: 2, summary: 3 };
const STEP_ICON = { done: 'check', active: 'scan', failed: 'warning', pending: 'clock' };

export function ScanProgress({ run }) {
  const { checks, phase, status = {}, background, aiDone = 0, aiTotal = 0 } = run;
  const states = checks.map((id) => (status[id] || { state: 'queued' }));
  const finished = states.filter((s) => s.state === 'done' || s.state === 'failed').length;
  const running = checks.filter((id, i) => states[i].state === 'running');
  // Checks take the first 70% of the bar; post-scan processing the rest.
  const checkPart = phase === 'checks' ? (finished + running.length * 0.4) / checks.length : 1;
  const postPart = phase === 'checks' ? 0
    : phase === 'post' ? 0.2
      : phase === 'ai' ? 0.2 + 0.7 * (aiTotal ? aiDone / aiTotal : 1)
        : 0.95;
  const progress = Math.min(99, Math.round(checkPart * 70 + postPart * 30));
  const objects = states.reduce((n, s) => n + (s.objects || 0), 0);
  let current;
  if (phase === 'checks') {
    if (running.length === 1) current = `Running ${checkById(running[0]).name}`;
    else if (running.length > 1) current = `Running ${running.length} checks`;
    else current = finished === checks.length ? 'Checks finished' : 'Starting the checks';
  } else {
    current = {
      post: 'Consolidating and prioritizing findings',
      ai: `AI is explaining findings (${aiDone} of ${aiTotal})`,
      summary: 'Writing the executive summary',
    }[phase];
  }
  const activePost = POST_STEP[phase] ?? -1;
  const state = (done, active) => (done ? 'done' : active ? 'active' : 'pending');

  return (
    <div className="progress-page">
      <h1>Health scan in progress</h1>
      <p className="muted">Diagnostic checks run first. Prioritization, AI explanations and the report are generated afterwards.</p>
      <Card className="progress-card">
        <div className="spinner"><Icon name={phase === 'ai' || phase === 'summary' ? 'sparkle' : 'scan'} size={28} /></div>
        <h2 className="card-title">{current}</h2>
        <p className="muted small">{fmt(objects)} objects checked{phase === 'checks' && finished < checks.length ? ' so far' : ''}</p>
        <div className="progress"><div className="progress-fill" style={{ width: `${progress}%` }} /></div>
        <div className="progress-meta">
          <strong>{progress}%</strong>
          <span className="muted small">{phase === 'checks' ? `${finished} of ${checks.length} checks finished` : 'Post-scan processing'}</span>
        </div>
        <div className="grid two progress-lists">
          <div>
            <div className="section-label">Diagnostic checks</div>
            {checks.map((id, i) => {
              const st = states[i];
              const s = st.state === 'done' ? 'done' : st.state === 'failed' ? 'failed' : st.state === 'running' ? 'active' : 'pending';
              return (
                <div className={`step ${s}`} key={id} title={st.error || undefined}>
                  <Icon name={STEP_ICON[s]} size={16} />
                  <span>
                    {checkById(id).name}
                    {st.state === 'done' && ` · ${st.findings} finding${st.findings === 1 ? '' : 's'}`}
                    {st.state === 'failed' && ' · did not finish'}
                  </span>
                </div>
              );
            })}
          </div>
          <div>
            <div className="section-label">Post-scan processing</div>
            {POST_SCAN_STEPS.map((p, i) => {
              // Steps 0 and 1 (de-duplication, prioritization) run together in one call.
              const done = activePost > (i === 0 ? 1 : i);
              const active = !done && (activePost === i || (i === 0 && activePost === 1));
              const s = state(done, active);
              return <div className={`step ${s}`} key={p.name}><Icon name={STEP_ICON[s]} size={16} />{p.name}</div>;
            })}
          </div>
        </div>
        {background && phase === 'checks' && (
          <p className="muted small progress-foot">The checks run on Atlassian's servers with up to 15 minutes each, so large sites are read in full. You can leave this page; open CloudFix again to see the results.</p>
        )}
        {background === false && phase === 'checks' && (
          <p className="muted small progress-foot">
            {run.queueUnavailable ? 'The background queue is not available, so the' : 'The'} checks run from this page, one at a time, with about 20 seconds each.
            Keep this page open until the scan finishes. On a large site, anything not read in time is listed in the scan limitations.
          </p>
        )}
      </Card>
    </div>
  );
}
