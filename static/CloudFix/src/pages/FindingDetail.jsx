import React, { useEffect, useRef, useState } from 'react';
import { Icon, SeverityBadge } from '../components';
import { call, openUrl } from '../api';
import {
  formatDate, fmt, projectsLabel, PRIORITY_PARTS, OBJECT_KINDS, checkOfFinding,
} from '../data';
import { StatusSelect, OwnerSelect } from './Findings';

// ---------- helpers ----------

const objectLabel = (o) => `${OBJECT_KINDS[o.kind] || 'Object'} · ${o.name}`;

const confidenceNote = (f) => {
  if (f.limitation) return 'The evidence is partial; see the limitation.';
  if (f.source === 'snapshot') return 'Compared with the uploaded Data Center snapshot.';
  return 'Read directly from the Jira Cloud configuration.';
};

/** Plain-text description for a new Jira issue, prefilled from the finding. */
export function issueDescription(f) {
  return [
    `CloudFix finding ${f.id} · ${f.severity} · ${f.type}`,
    `Category: ${f.category}`,
    f.projects.length ? `Affected projects: ${f.projects.join(', ')}` : null,
    `Scope: ${f.scope}`,
    '',
    'Evidence:',
    ...f.evidence.map((e) => `- ${e}`),
    '',
    'Potential impact:',
    f.impact,
    '',
    'Recommended action:',
    f.recommendation,
  ].filter((l) => l !== null).join('\n');
}

// Jira priority names that match each CloudFix severity, best first.
const PRIORITY_FOR = {
  Critical: ['highest', 'critical', 'blocker', 'high'],
  High: ['high', 'major'],
  Medium: ['medium', 'normal'],
  Low: ['low', 'minor', 'lowest'],
};
function priorityFor(severity, priorities, fallback) {
  for (const name of PRIORITY_FOR[severity] || []) {
    const p = priorities.find((x) => x.name.toLowerCase() === name);
    if (p) return p.id;
  }
  return fallback || (priorities[0] && priorities[0].id) || '';
}

function useEscape(onClose) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
}

function Modal({ title, subtitle, onClose, children, footer }) {
  useEscape(onClose);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p className="muted">{subtitle}</p>}
          </div>
          <button className="icon-btn plain" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">{footer}</div>
      </div>
    </div>
  );
}

// ---------- Create Jira issue ----------

export function CreateIssueModal({ finding: f, site, onClose, onCreated }) {
  const [projects, setProjects] = useState(null);
  const [projectKey, setProjectKey] = useState('');
  const [issueTypeId, setIssueTypeId] = useState('');
  const [options, setOptions] = useState(null);
  const [summary, setSummary] = useState(`[CloudFix ${f.id}] ${f.title}`.slice(0, 250));
  const [description, setDescription] = useState(() => issueDescription(f));
  const [priorityId, setPriorityId] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  // The finding's owner is the default assignee, until another person is chosen here.
  const ownerId = f.owner && f.owner.accountId ? f.owner.accountId : '';
  const chosen = useRef(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    call('getProjects')
      .then((r) => {
        if (!live) return;
        setProjects(r.projects);
        // Prefer a project the finding is about, else the first one.
        const own = r.projects.find((p) => f.projects.includes(p.key));
        setProjectKey((own || r.projects[0] || {}).key || '');
      })
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [f.projects]);

  useEffect(() => {
    if (!projectKey) return undefined;
    let live = true;
    setOptions(null);
    setError(null);
    call('getIssueFormOptions', { projectKey, issueTypeId: issueTypeId || undefined, preferAccountId: ownerId || undefined })
      .then((o) => {
        if (!live) return;
        setOptions(o);
        if (o.issueTypeId !== issueTypeId) setIssueTypeId(o.issueTypeId);
        setPriorityId((current) => (o.priorities.some((p) => p.id === current) ? current : priorityFor(f.severity, o.priorities, o.defaultPriorityId)));
        const assignable = (id) => Boolean(id && o.assignees && o.assignees.some((u) => u.accountId === id));
        setAssigneeId((current) => {
          if (chosen.current) return assignable(current) ? current : '';
          return assignable(ownerId) ? ownerId : '';
        });
      })
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [projectKey, issueTypeId, f.severity, ownerId]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await call('createJiraIssue', {
        findingId: f.id, projectKey, issueTypeId, summary, description, priorityId: priorityId || null, assigneeId: assigneeId || null,
      });
      onCreated(res);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const ready = Boolean(projectKey && options && issueTypeId && summary.trim());
  return (
    <Modal
      title="Create Jira issue"
      subtitle={`Prefilled from finding ${f.id}. Review and edit before creating.`}
      onClose={onClose}
      footer={(
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn primary" onClick={create} disabled={!ready || busy}>{busy ? 'Creating…' : 'Create issue'}</button>
        </>
      )}
    >
      <div className="callout info with-icon"><Icon name="info" size={16} />The issue is created in {site.host} as you, with your Jira permissions, and linked to {f.id}.</div>
      <div className="form-grid">
        <label className="field">Project
          <select value={projectKey} onChange={(e) => { setProjectKey(e.target.value); setIssueTypeId(''); }} disabled={!projects || busy}>
            {!projects && <option>Loading projects…</option>}
            {projects && projects.length === 0 && <option value="">No projects you can create issues in</option>}
            {projects && projects.map((p) => <option key={p.key} value={p.key}>{p.name} ({p.key})</option>)}
          </select>
        </label>
        <label className="field">Issue type
          <select value={issueTypeId} onChange={(e) => setIssueTypeId(e.target.value)} disabled={!options || busy}>
            {!options && <option>Loading…</option>}
            {options && options.issueTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        <label className="field span-2">Summary
          <input value={summary} maxLength={250} onChange={(e) => setSummary(e.target.value)} disabled={busy} />
        </label>
        <label className="field span-2">Description
          <textarea rows={8} value={description} onChange={(e) => setDescription(e.target.value)} disabled={busy} />
        </label>
        <label className="field">Priority
          {options && options.priorities.length === 0
            ? <span className="field-note">Not on this issue type&apos;s create screen</span>
            : (
              <select value={priorityId} onChange={(e) => setPriorityId(e.target.value)} disabled={!options || busy}>
                {options && options.priorities.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            )}
        </label>
        <label className="field">Assignee
          {options && options.assignees === null
            ? <span className="field-note">Not on this issue type&apos;s create screen</span>
            : (
              <select value={assigneeId} onChange={(e) => { chosen.current = true; setAssigneeId(e.target.value); }} disabled={!options || busy}>
                <option value="">Unassigned</option>
                {options && options.assignees.map((u) => <option key={u.accountId} value={u.accountId}>{u.displayName}{u.accountId === ownerId ? ' (finding owner)' : ''}</option>)}
              </select>
            )}
          {options && options.assignees && ownerId && !options.assignees.some((u) => u.accountId === ownerId) && (
            <span className="field-note">{f.owner.displayName || 'The finding owner'} cannot be assigned issues in {projectKey}.</span>
          )}
          {options && options.assignees === null && ownerId && (
            <span className="field-note">Assign {f.owner.displayName || 'the owner'} in Jira after creating the issue.</span>
          )}
        </label>
      </div>
      {options && options.otherRequired.length > 0 && (
        <div className="callout warning">
          This issue type also requires {options.otherRequired.join(', ')}, which this form cannot fill in. Choose another issue type, or create the issue in Jira and link it.
        </div>
      )}
      {error && <div className="callout danger">{error}</div>}
    </Modal>
  );
}

// ---------- Link existing Jira issue ----------

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/;

function IssueMeta({ issue }) {
  return (
    <span className="muted small">
      {[issue.issueType, issue.assignee ? `Assignee: ${issue.assignee}` : 'Unassigned', issue.status ? `Jira status: ${issue.status}` : null].filter(Boolean).join(' · ')}
    </span>
  );
}

export function LinkIssueModal({ finding: f, onClose, onLinked }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      setResults(null);
      call('searchJiraIssues', { query })
        .then((r) => live && setResults(r.issues))
        .catch((e) => { if (live) { setResults([]); setError(e.message); } });
    }, query ? 300 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [query]);

  const typedKey = query.trim().toUpperCase();
  const key = selected || (ISSUE_KEY.test(typedKey) ? typedKey : '');
  const link = async () => {
    setBusy(true);
    setError(null);
    try {
      onLinked(await call('linkJiraIssue', { findingId: f.id, issueKey: key }));
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Link existing Jira issue"
      subtitle={`Link one primary issue to finding ${f.id}. The finding status then follows the issue in Jira.`}
      onClose={onClose}
      footer={(
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn primary" onClick={link} disabled={!key || busy}>{busy ? 'Linking…' : `Link ${key || 'issue'}`}</button>
        </>
      )}
    >
      <label className="field">Issue key or text
        <input value={query} placeholder="e.g. ITSD-482, or words from the summary" autoFocus
          onChange={(e) => { setQuery(e.target.value); setSelected(''); setError(null); }} />
      </label>
      <div className="issue-results" role="listbox" aria-label="Jira issues">
        {results === null && <div className="empty small">Searching Jira…</div>}
        {results && results.length === 0 && (
          <div className="empty small">{query ? 'No issues you can see match this search.' : 'No issues were updated in the last 30 days.'}</div>
        )}
        {results && results.map((i) => (
          <button key={i.key} role="option" aria-selected={selected === i.key}
            className={`issue-option ${selected === i.key ? 'selected' : ''}`} onClick={() => setSelected(i.key)}>
            <strong>{i.key} · {i.summary}</strong>
            <IssueMeta issue={i} />
          </button>
        ))}
      </div>
      {!query && results && results.length > 0 && <p className="muted small">Recently updated issues you can see. Search by key or text to find others.</p>}
      {error && <div className="callout danger">{error}</div>}
    </Modal>
  );
}

// ---------- cards ----------

/** Why a finding has its status, when CloudFix or Jira set it. */
export function statusNote(f) {
  const c = f.statusChange;
  if (!c || c.by === 'user') return null;
  const when = formatDate(c.at);
  if (c.by === 'jira') return `Set from ${c.key} (${c.jiraStatus} in Jira) · ${when}`;
  if (c.by === 'recheck') return c.reopened ? `Re-check found it again · ${when}` : `Re-check passed · ${when}`;
  if (c.by === 'scan') return c.reopened ? `Found again by the scan of ${when}` : `No longer found by the scan of ${when}`;
  return null;
}

function EvidenceCard({ finding: f, scan }) {
  const objects = f.objects || [];
  const first = objects[0];
  const more = (f.objectCount || objects.length) - 1;
  const rules = (scan.rules || []).filter((r) => r.findingIds.includes(f.id)).map((r) => r.rule);
  const scannedAt = f.noLongerDetected ? f.lastDetectedAt : scan.finishedAt;
  const source = f.source === 'snapshot' && scan.snapshot
    ? `Data Center snapshot ${scan.snapshot.label}${scan.snapshot.generatedAt ? ` exported ${formatDate(scan.snapshot.generatedAt)}` : ''} compared with Jira Cloud`
    : 'Jira Cloud REST API';
  return (
    <section className="card detail-card">
      <div className="detail-card-head">
        <span className="detail-icon ok"><Icon name="check" size={16} /></span>
        <div>
          <div className="eyebrow">Deterministic check result</div>
          <h2 className="card-title">Evidence</h2>
        </div>
      </div>
      <div className="detail-card-body">
        <p>{f.explanation}</p>
        <div className="result-box">
          <div>
            <span className="muted tiny">{f.source === 'snapshot' ? 'Data Center object' : 'Cloud object'}</span>
            <strong>{first ? objectLabel(first) : f.scope}</strong>
            {first && more > 0 && <span className="muted small">and {fmt(more)} more</span>}
          </div>
          <Icon name="arrowRight" size={16} className="muted" />
          <div>
            <span className="muted tiny">Cloud result</span>
            <strong>{f.result || f.type}</strong>
          </div>
        </div>
        <dl className="kv-box">
          <dt>Affected projects</dt><dd>{f.projects.length ? f.projects.join(', ') : 'Site-wide'}</dd>
          <dt>Affected scope</dt><dd>{f.scope}</dd>
          <dt>Detections merged</dt><dd>{fmt(f.detections)} raw detection{f.detections === 1 ? '' : 's'}</dd>
          <dt>Potential impact</dt><dd>{f.impact}</dd>
        </dl>
        <h3 className="detail-sub">Detections</h3>
        <ul className="evidence">{f.evidence.map((e) => <li key={e}>{e}</li>)}</ul>
        {f.limitation && <div className="callout warning">Limitation: {f.limitation}</div>}
        <h3 className="detail-sub">Recommended action</h3>
        <p>{f.recommendation}</p>
        <p className="rule-ref"><Icon name="info" size={13} />{rules.length ? `Rule: ${rules.join('; ')} · ` : ''}Source: {source} · Scan of {formatDate(scannedAt)}</p>
      </div>
    </section>
  );
}

function AiCard({ finding: f, updateAi, notify, readOnly }) {
  const [busy, setBusy] = useState(false);
  const ai = f.ai && !f.ai.unavailable ? f.ai : null;
  const regenerate = async () => {
    setBusy(true);
    try {
      const res = await call('explainFinding', { findingId: f.id });
      updateAi(f.id, res.ai);
      notify(`AI explanation for ${f.id} updated.`);
    } catch (e) {
      notify(`AI explanation unavailable: ${e.message}`, 'error');
    }
    setBusy(false);
  };
  return (
    <section className="card detail-card ai-card">
      <div className="detail-card-head">
        <span className="detail-icon ai"><Icon name="sparkle" size={16} /></span>
        <div>
          <div className="eyebrow">AI explanation · Forge LLM</div>
          <h2 className="card-title">Why this matters</h2>
        </div>
        {!readOnly && (
          <button className="link" onClick={regenerate} disabled={busy}>
            <Icon name="refresh" className={busy ? 'spin' : ''} />{busy ? 'Writing…' : ai ? 'Regenerate' : 'Generate'}
          </button>
        )}
      </div>
      <div className="detail-card-body">
        {ai ? (
          <>
            <p>{ai.summary}</p>
            {ai.steps.length > 0 && (
              <>
                <h3 className="detail-sub">Suggested investigation steps</h3>
                <ol className="ai-steps">{ai.steps.map((s) => <li key={s}>{s}</li>)}</ol>
              </>
            )}
          </>
        ) : readOnly ? (
          <p className="muted">No AI explanation was written while this finding was detected.</p>
        ) : (
          <p className="muted">{f.ai ? 'Forge LLM did not return an explanation for this finding.' : 'No AI explanation yet.'} Select {f.ai ? 'Regenerate' : 'Generate'} to write one from the evidence.</p>
        )}
        <div className="ai-note">
          <Icon name="sparkle" size={12} />
          <span>
            {ai ? `Written by ${ai.model || 'Forge LLM'}${ai.generatedAt ? ` on ${formatDate(ai.generatedAt)}` : ''} from the evidence above. ` : 'Written from the evidence above. '}
            AI does not detect issues or certify configurations.
          </span>
        </div>
      </div>
    </section>
  );
}

function ObjectsCard({ finding: f, site }) {
  const objects = f.objects || [];
  const hidden = (f.objectCount || objects.length) - objects.length;
  return (
    <section className="card detail-card">
      <div className="detail-card-head plain">
        <div>
          <div className="eyebrow">Affected configurations</div>
          <h2 className="card-title">Objects in scope</h2>
        </div>
        {f.objectCount > 0 && <span className="muted small">{fmt(f.objectCount)} object{f.objectCount === 1 ? '' : 's'}</span>}
      </div>
      {objects.length === 0 && <p className="muted small detail-card-body">Run a new health scan to list the objects this finding affects.</p>}
      {objects.length > 0 && (
        <ul className="object-list">
          {objects.map((o) => {
            const open = o.path ? () => openUrl(`${site.baseUrl}${o.path}`) : null;
            const inner = (
              <>
                <span className="object-kind" title={OBJECT_KINDS[o.kind]}>{o.kind}</span>
                <span className="object-text">
                  <strong>{o.name}</strong>
                  <span className="muted small">{[OBJECT_KINDS[o.kind], o.detail].filter(Boolean).join(' · ')}</span>
                </span>
                {o.missing && <span className="tag tag-missing">Not in Cloud</span>}
                {open && <span className="object-open">{o.missing ? 'Create in Jira' : 'Open in Jira'}<Icon name="external" size={13} /></span>}
              </>
            );
            return (
              <li key={`${o.kind}:${o.name}`}>
                {open ? <button className="object-row" onClick={open}>{inner}</button> : <div className="object-row">{inner}</div>}
              </li>
            );
          })}
        </ul>
      )}
      {hidden > 0 && <p className="muted small table-note">{fmt(hidden)} more not listed. Every detection is in the evidence.</p>}
    </section>
  );
}

function PriorityCard({ finding: f }) {
  const p = f.priority;
  return (
    <section className="card side-card">
      <div className="eyebrow">Rule-based priority</div>
      <div className="big-score">{f.score}<span>/100</span></div>
      {p ? (
        <div className="kv-list">
          {PRIORITY_PARTS.map((part) => (
            <div className="kv" key={part.key}>
              <span>{part.label}</span>
              <strong>{p[part.key]} <em>{part.key === 'severity' ? f.severity : `max ${part.max}`}</em></strong>
            </div>
          ))}
        </div>
      ) : null}
      <p className="muted small">
        {p
          ? `${f.severity} severity; ${f.projects.length ? `affects ${projectsLabel(f.projects)}` : 'site-wide objects'} · ${f.scope}. ${confidenceNote(f)}`
          : 'Run a new health scan to see how this score is made up.'}
      </p>
    </section>
  );
}

function validationText(f, lastResult) {
  if (f.noLongerDetected) return `No longer found ${formatDate(f.resolvedAt)}`;
  if (f.validated && !f.lastRecheck) return 'Passed';
  if (f.validated) return `Passed ${formatDate(f.lastRecheck)}`;
  if (lastResult && lastResult.inconclusive) return 'Not confirmed';
  if (lastResult && lastResult.stillDetected) return 'Still detected';
  if (f.lastRecheck) return `Failed ${formatDate(f.lastRecheck)}`;
  return 'None yet';
}

function FindingCard({ finding: f, scan, update, applyEdit, notify, users, user, readOnly }) {
  const [checking, setChecking] = useState(false);
  const [lastResult, setLastResult] = useState(null);
  const recheck = async () => {
    setChecking(true);
    try {
      const res = await call('recheckFinding', { findingId: f.id });
      applyEdit(f.id, res.edit);
      setLastResult(res);
      const n = `${res.detections} detection${res.detections === 1 ? '' : 's'}`;
      if (res.inconclusive) notify(`${f.id} was not found, but the check ran out of time before reading everything, so the fix is not confirmed. Run a new health scan to confirm it.`, 'error');
      else if (!res.stillDetected) notify(`${f.id} is no longer detected, so it is now Resolved.`);
      else if (f.status === 'Resolved') notify(`${f.id} is still detected (${n}), so it is ${res.edit.status} again.`, 'error');
      else notify(`${f.id} is still detected (${n}).`, 'error');
    } catch (e) {
      notify(e.message, 'error');
    }
    setChecking(false);
  };
  const mine = f.owner && user && f.owner.accountId === user.accountId;
  const note = statusNote(f);
  const jiraDone = f.jira && f.jiraStatus && f.jiraStatus.key === f.jira.key && f.jiraStatus.category === 'done' && f.status !== 'Resolved';
  return (
    <section className="card side-card">
      <div className="eyebrow">CloudFix finding</div>
      <div className="kv-list">
        <div className="kv"><span>Finding ID</span><strong>{f.id}</strong></div>
        <div className="kv">
          <span>Status</span>
          <span className="kv-value"><strong>{f.status}</strong>{note && <span className="tiny">{note}</span>}</span>
        </div>
        {readOnly ? (
          <div className="kv"><span>Owner</span><strong>{f.owner ? f.owner.displayName : 'Unassigned'}</strong></div>
        ) : (
          <div className="kv stacked-kv">
            <span>Owner</span>
            <OwnerSelect finding={f} update={update} users={users} className="field-select" />
            <button className="btn block-sm" disabled={!user || mine} onClick={() => update(f.id, { owner: { accountId: user.accountId, displayName: user.displayName } })}>
              {mine ? 'Assigned to you' : 'Assign to me'}
            </button>
          </div>
        )}
        <div className="kv"><span>Affected projects</span><strong>{f.projects.length ? projectsLabel(f.projects) : 'Site-wide'}</strong></div>
        <div className="kv"><span>{readOnly ? 'Last detected' : 'Detected'}</span><strong>{formatDate(readOnly ? f.lastDetectedAt : scan.finishedAt)}</strong></div>
        <div className="kv"><span>Validation</span><strong className={f.validated ? 'text-green' : ''}>{validationText(f, lastResult)}</strong></div>
      </div>
      {lastResult && lastResult.inconclusive && !f.validated && (
        <div className="callout warning">The re-check ran out of time before reading all of the site. Run a new health scan to confirm the fix.</div>
      )}
      {jiraDone && (
        <div className="callout neutral">{f.jira.key} is {f.jiraStatus.name} in Jira. Re-run the check to confirm the fix; the finding is Resolved when the check no longer finds the problem.</div>
      )}
      {!readOnly && (
        <button className={`btn ${jiraDone ? 'primary' : ''}`} onClick={recheck} disabled={checking}>
          <Icon name="refresh" className={checking ? 'spin' : ''} />{checking ? 'Re-checking…' : 'Re-run check'}
        </button>
      )}
      <p className="muted small side-note">
        {readOnly
          ? 'A new scan reopens this finding if it finds the problem again.'
          : 'The status follows the linked Jira issue: To Do is Open, In Progress is In Progress. A re-check or scan that no longer finds the problem marks it Resolved.'}
      </p>
    </section>
  );
}

function JiraCard({ finding: f, site, applyEdit, notify, readOnly }) {
  const [dialog, setDialog] = useState(null);
  const [live, setLive] = useState(null);
  const [busy, setBusy] = useState(false);
  const key = f.jira ? f.jira.key : null;
  const id = f.id;
  // A just-created or just-linked issue, as Jira returned it: shown without reading it again.
  const fresh = useRef(null);

  // The issue is read as it is now in Jira; the finding's status follows it.
  useEffect(() => {
    if (!key) { setLive(null); return undefined; }
    if (fresh.current && fresh.current.key === key) { setLive(fresh.current); fresh.current = null; return undefined; }
    let on = true;
    setLive({ loading: true });
    call('getJiraIssue', { issueKey: key, findingId: id })
      .then((r) => {
        if (!on) return;
        setLive(r.issue ? r.issue : { missing: true });
        if (r.edit) applyEdit(id, r.edit);
      })
      .catch(() => on && setLive({ error: true }));
    return () => { on = false; };
  }, [key, id, applyEdit]);

  const done = (res, created) => {
    fresh.current = res.issue && res.issue.key === res.jira.key ? res.issue : null;
    applyEdit(f.id, res.edit);
    setDialog(null);
    const to = res.issue && res.issue.assignee ? ` (assigned to ${res.issue.assignee})` : '';
    const moved = res.edit && res.edit.status !== f.status && res.edit.statusChange && res.edit.statusChange.by === 'jira'
      ? ` ${f.id} is now ${res.edit.status}, following the issue.` : '';
    const owner = !created && res.edit && res.edit.owner && res.issue && res.issue.assignee ? ` Owner set to ${res.issue.assignee}.` : '';
    notify(created ? `Created ${res.jira.key}${to} and linked it to ${f.id}.${moved}` : `Linked ${res.jira.key} to ${f.id}.${owner}${moved}`);
  };
  const unlink = async () => {
    setBusy(true);
    try { applyEdit(f.id, (await call('unlinkJiraIssue', { findingId: f.id })).edit); } catch (e) { notify(e.message, 'error'); }
    setBusy(false);
  };

  return (
    <section className="card side-card">
      <div className="eyebrow">Linked Jira issue</div>
      {f.jira ? (
        <>
          <div className="linked-issue">
            <button className="link" onClick={() => openUrl(f.jira.url)}>{f.jira.key}<Icon name="external" size={12} /></button>
            <strong>{(live && live.summary) || f.jira.summary || ''}</strong>
            {live && live.loading && <span className="muted small">Reading the issue from Jira…</span>}
            {live && live.key && <IssueMeta issue={f.jiraStatus && f.jiraStatus.key === live.key ? { ...live, status: f.jiraStatus.name } : live} />}
            {live && live.missing && <span className="small text-danger">This issue was deleted, or you cannot see it.</span>}
            {live && live.error && <span className="muted small">The issue could not be read from Jira.</span>}
          </div>
          <div className="side-actions">
            <button className="btn" onClick={() => openUrl(f.jira.url)}>Open in Jira</button>
            {!readOnly && <button className="btn" onClick={unlink} disabled={busy}>Unlink</button>}
          </div>
          <p className="muted small side-note">
            {readOnly
              ? 'The finding stays Resolved when this issue changes, because the problem is no longer found.'
              : 'The finding status follows this issue. When the issue is Done, re-run the check to resolve the finding.'}
          </p>
        </>
      ) : readOnly ? (
        <p className="small muted">No Jira issue was linked to this finding.</p>
      ) : (
        <>
          <p className="small">No Jira issue linked. One primary issue can be linked per finding. Assigning an owner never creates an issue.</p>
          <button className="btn primary block" onClick={() => setDialog('create')}>Create Jira issue</button>
          <button className="btn block" onClick={() => setDialog('link')}>Link existing Jira issue</button>
          <p className="muted small side-note">Issues are created in {site.host} with your Jira permissions.</p>
        </>
      )}
      {dialog === 'create' && <CreateIssueModal finding={f} site={site} onClose={() => setDialog(null)} onCreated={(res) => done(res, true)} />}
      {dialog === 'link' && <LinkIssueModal finding={f} onClose={() => setDialog(null)} onLinked={(res) => done(res, false)} />}
    </section>
  );
}

// ---------- page ----------

export default function FindingDetail({
  finding: f, scan, back, backLabel, go, update, applyEdit, updateAi, notify, users, user, site,
}) {
  // A finding that scans no longer find is shown as it was when last found, and cannot be changed.
  const readOnly = Boolean(f.noLongerDetected);
  const check = checkOfFinding(f.id);
  const compare = () => go('config', readOnly || !scan.checks.includes(check) ? { tab: check } : { tab: check, findingId: f.id });
  return (
    <>
      <button className="link back-link" onClick={back}><Icon name="chevronRight" size={14} className="flip" />Back to {backLabel}</button>
      <header className="page-header detail-header">
        <div>
          <div className="pill-group">
            <SeverityBadge severity={f.severity} />
            <span className="chip strong">{f.id}</span>
            <span className="chip strong">{f.type}</span>
            {f.source === 'snapshot' && <span className="chip">Data Center comparison</span>}
          </div>
          <h1>{f.title}</h1>
          <p>
            {f.category} · {readOnly
              ? `Last detected in the scan of ${formatDate(f.lastDetectedAt)} · Resolved ${formatDate(f.resolvedAt)}`
              : `Detected in the scan of ${formatDate(scan.finishedAt)}`}
          </p>
        </div>
        <div className="header-actions">
          {readOnly
            ? <span className="status-pill status-resolved detail-pill">Resolved</span>
            : <StatusSelect finding={f} update={update} className="detail-select" />}
          <button className="btn primary" onClick={compare}>
            Compare configuration <Icon name="swap" />
          </button>
        </div>
      </header>
      {readOnly && (
        <div className="callout success with-icon resolved-banner">
          <Icon name="check" size={16} />
          <span>
            {f.statusChange && f.statusChange.by === 'recheck'
              ? `A re-check on ${formatDate(f.resolvedAt)} no longer found this problem, so CloudFix marked it Resolved.`
              : `The scan of ${formatDate(f.resolvedAt)} no longer found this problem, so CloudFix marked it Resolved.`}
            {' '}The evidence below is from the scan of {formatDate(f.lastDetectedAt)}, when it was last found.
          </span>
        </div>
      )}

      <div className="detail-layout">
        <div className="stack">
          <EvidenceCard finding={f} scan={scan} />
          <AiCard finding={f} updateAi={updateAi} notify={notify} readOnly={readOnly} />
          <ObjectsCard finding={f} site={site} />
        </div>
        <div className="stack">
          <PriorityCard finding={f} />
          <FindingCard finding={f} scan={scan} update={update} applyEdit={applyEdit} notify={notify} users={users} user={user} readOnly={readOnly} />
          <JiraCard finding={f} site={site} applyEdit={applyEdit} notify={notify} readOnly={readOnly} />
        </div>
      </div>
    </>
  );
}
