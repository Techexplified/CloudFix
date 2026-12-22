import React, { useEffect, useRef, useState } from 'react';
import { Card, Icon, PageHeader } from '../components';
import { call } from '../api';
import { fmt, formatDate, CHECKS } from '../data';
import { CATEGORY_DEFS } from '../snapshotSchema';
import { parseSnapshot, readSnapshotFile, uploadSnapshot } from '../snapshot';
import { buildTestSnapshot } from '../testSnapshot';
import { downloadFile } from '../exportReport';
import ExportGuide, { downloadExporter } from './ExportGuide';

function Row({ label, value }) {
  return <div className="conn-row"><span>{label}</span><strong>{value}</strong></div>;
}

const INVENTORY = [
  { key: 'projects', name: 'Projects', detail: 'Used to show affected projects' },
  { key: 'workflows', name: 'Workflows', detail: 'Transitions, validators, conditions and post functions' },
  { key: 'statuses', name: 'Statuses', detail: 'Status names and references' },
  { key: 'customFields', name: 'Custom fields', detail: 'Field names and types' },
  { key: 'screens', name: 'Screens', detail: 'Create screens and required fields' },
  { key: 'filters', name: 'Shared filters', detail: 'JQL, owners and subscriptions' },
  { key: 'dashboards', name: 'Dashboards', detail: 'Owners, sharing and gadget filters' },
  { key: 'schemes', name: 'Permission schemes', detail: 'Group, user and anonymous grants' },
  { key: 'groups', name: 'Groups', detail: 'Used to verify group grants' },
];

const PRODUCT = { 'jira-datacenter': 'Jira Data Center', 'jira-server': 'Jira Server', 'jira-cloud': 'Jira Cloud (test snapshot)' };
const fileSize = (n) => (typeof n !== 'number' ? '—' : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const hostOf = (url) => { try { return new URL(url).host; } catch (e) { return ''; } };

function daysAgo(iso) {
  if (!iso) return '';
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days < 1) return 'today';
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

// The snapshot categories, grouped the way the checks use them.
const CATEGORY_GROUPS = [
  { label: 'Projects', cats: ['projects'], detail: 'Project keys and names' },
  { label: 'Workflows & statuses', cats: ['workflows', 'statuses'], detail: 'Transitions, validators, conditions and post-function references' },
  { label: 'Custom fields', cats: ['customFields'], detail: 'Field types, contexts and select options' },
  { label: 'Filters & dashboards', cats: ['filters', 'dashboards'], detail: 'JQL text, owners and gadget filter references' },
  { label: 'Groups & permission schemes', cats: ['groups', 'permissionSchemes'], detail: 'Role, group and user grants' },
  { label: 'Users', cats: ['users'], detail: 'Usernames, display names and active flag' },
];
const UNITS = {
  projects: ['project', 'projects'],
  statuses: ['status', 'statuses'],
  workflows: ['workflow', 'workflows'],
  customFields: ['custom field', 'custom fields'],
  filters: ['filter', 'filters'],
  dashboards: ['dashboard', 'dashboards'],
  permissionSchemes: ['scheme', 'schemes'],
  groups: ['group', 'groups'],
  users: ['user', 'users'],
};
const unitOf = (name, n) => UNITS[name][n === 1 ? 0 : 1];
// Data the snapshot format never contains, and how the checks work without it.
const NOT_IN_FORMAT = [
  'Marketplace app configuration (not part of the snapshot; workflow app rules are compared by their module references)',
  'User last-login dates (not part of the snapshot; inactive users are recognized by the active flag)',
];

const stateOf = (c) => (!c ? 'Not included' : c.status === 'unavailable' ? 'Unavailable' : c.status === 'partial' ? 'Partial' : 'Detected');
const TAG = { Detected: 'detected', Partial: 'partial', Unavailable: 'unavailable', 'Not included': 'unavailable' };

/** One row per category group: what the snapshot holds and whether it is complete. */
function CategoryGroups({ categories }) {
  return CATEGORY_GROUPS.map((g) => {
    const items = g.cats.map((name) => ({ name, c: categories.find((x) => x.name === name) }));
    const states = items.map(({ c }) => stateOf(c));
    let state = 'Detected';
    if (states.every((s) => s === 'Not included')) state = 'Not included';
    else if (states.every((s) => s === 'Unavailable' || s === 'Not included')) state = 'Unavailable';
    else if (states.some((s) => s !== 'Detected')) state = 'Partial';
    const counts = items.map(({ name, c }) => {
      if (!c) return `${UNITS[name][1]} not included`;
      if (c.status === 'unavailable') return `${UNITS[name][1]} unavailable`;
      return `${fmt(c.count)} ${unitOf(name, c.count)}${c.status === 'partial' ? ' (partial)' : ''}`;
    });
    return (
      <div className="detect-row" key={g.label}>
        <div>
          <strong>{g.label}</strong>
          <span className="muted small">{counts.join(' · ')} · {g.detail}</span>
        </div>
        <span className={`tag tag-${TAG[state]}`}>{state}</span>
      </div>
    );
  });
}

/** The checks that skip their comparison when a category is missing. */
const usedByText = (name) => {
  const def = CATEGORY_DEFS.find((d) => d.name === name);
  return def ? def.usedBy.map((id) => (CHECKS.find((c) => c.id === id) || {}).category).filter(Boolean).join(', ') : '';
};

/**
 * Snapshot validation: whether the snapshot can be used, what it holds, its warnings and the data it lacks.
 * Shown for an uploaded snapshot and for a file being reviewed before upload.
 */
export function SnapshotValidation({ categories = [], warnings = [], errors = [], uploaded }) {
  const [allWarnings, setAllWarnings] = useState(false);
  const missing = CATEGORY_DEFS.map((d) => ({ d, c: categories.find((x) => x.name === d.name) }))
    .filter(({ c }) => !c || c.status === 'unavailable');
  const partial = categories.filter((c) => c.status === 'partial');
  const limited = warnings.length > 0 || missing.length > 0 || partial.length > 0;
  const title = errors.length ? 'Cannot be used for diagnostics'
    : limited ? 'Usable for diagnostics, with limitations' : 'Ready for diagnostics';
  const shownWarnings = allWarnings ? warnings : warnings.slice(0, 5);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  return (
    <section className="card validation-card">
      <div className="card-head">
        <div>
          <div className="eyebrow">Snapshot validation</div>
          <h2 className="validation-title">{title}</h2>
        </div>
        <div className="pill-group">
          {uploaded
            ? <span className="pill success"><Icon name="check" size={12} />Upload successful</span>
            : <span className="pill info"><span className="dot" />Not uploaded yet</span>}
          {errors.length
            ? <span className="pill danger">Validation failed · {plural(errors.length, 'error')}</span>
            : <span className={`pill ${warnings.length ? 'warning' : 'success'}`}>Validation passed{warnings.length ? ` · ${plural(warnings.length, 'warning')}` : ''}</span>}
        </div>
      </div>
      <p className="muted small">
        {uploaded
          ? 'A successful upload only means the file was received. Scans compare Cloud only with the categories that passed validation; anything unavailable is left out of the comparison and listed in the scan limitations.'
          : 'Checked in your browser; nothing is stored until you upload it.'}
      </p>

      <div className="grid validation">
        <div>
          <div className="section-label">Detected configuration categories</div>
          {categories.length > 0 ? <CategoryGroups categories={categories} /> : <div className="callout neutral">No category could be read.</div>}
        </div>
        <div>
          {errors.length > 0 && (
            <>
              <div className="section-label">Validation errors</div>
              {errors.map((e) => <div className="callout danger" key={e}>{e}</div>)}
            </>
          )}
          <div className={`section-label ${errors.length ? 'spaced' : ''}`}>Validation warnings</div>
          {warnings.length === 0 && <div className="callout neutral">No warnings.</div>}
          {shownWarnings.map((w) => <div className="callout warning" key={w}>{w}</div>)}
          {warnings.length > 5 && (
            <button className="link small mt" onClick={() => setAllWarnings(!allWarnings)}>{allWarnings ? 'Show fewer' : `Show all ${warnings.length} warnings`}</button>
          )}
          <div className="section-label spaced">Unavailable data</div>
          {missing.map(({ d, c }) => (
            <div className="callout neutral" key={d.name}>
              {d.label} ({c ? (c.note || 'the exporter could not read it') : 'not in this snapshot'}){usedByText(d.name) ? ` · not compared in ${usedByText(d.name)}` : ''}
            </div>
          ))}
          {partial.map((c) => (
            <div className="callout neutral" key={c.name}>{(CATEGORY_DEFS.find((d) => d.name === c.name) || {}).label || c.name} (partial{c.note ? `: ${c.note}` : ' export'}) · only the exported entries are compared</div>
          ))}
          {NOT_IN_FORMAT.map((t) => <div className="callout neutral" key={t}>{t}</div>)}
        </div>
      </div>
    </section>
  );
}

function SourceRows({ info, fileName, sizeBytes }) {
  const source = info.source || {};
  return (
    <>
      <Row label="Source" value={source.title || hostOf(source.baseUrl) || 'Jira Data Center'} />
      <Row label="Version" value={`${PRODUCT[source.product] || 'Jira'}${source.version ? ` ${source.version}` : ''}`} />
      <Row label="Exported" value={info.generatedAt ? `${formatDate(info.generatedAt)} · ${daysAgo(info.generatedAt)}` : 'Unknown'} />
      <Row label="File" value={`${fileName} · ${fileSize(sizeBytes)}`} />
    </>
  );
}

function SnapshotCard({ snapshot, setSnapshot, notify, site, onReview }) {
  const inputRef = useRef(null);
  const [stage, setStage] = useState('idle'); // idle | reading | building | review | uploading
  const [build, setBuild] = useState(null);
  const [parsed, setParsed] = useState(null);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [dragging, setDragging] = useState(false);

  // The file being reviewed is validated in the full-width card below.
  useEffect(() => { onReview(stage === 'review' ? parsed : null); }, [stage, parsed, onReview]);

  const choose = () => inputRef.current && inputRef.current.click();
  const read = async (file) => {
    if (!file) return;
    setStage('reading');
    setConfirmRemove(false);
    try {
      const result = await readSnapshotFile(file);
      setParsed(result);
      setStage('review');
    } catch (e) {
      setParsed({ ok: false, errors: [`The file could not be read: ${e.message}`], warnings: [], categories: [], fileName: file.name, sizeBytes: file.size });
      setStage('review');
    }
  };
  const cancel = () => { setParsed(null); setStage('idle'); };
  // A snapshot made from this Cloud site: downloaded, then shown for review so it can be uploaded.
  const createTest = async () => {
    setStage('building');
    setConfirmRemove(false);
    setBuild(null);
    try {
      const built = await buildTestSnapshot({ site, onProgress: setBuild });
      downloadFile(built.fileName, built.bytes, 'application/zip');
      setParsed(await parseSnapshot(built.bytes, built.fileName));
      setStage('review');
      const failed = Object.keys(built.failed).length;
      notify(failed
        ? `Test snapshot downloaded. ${failed} ${failed === 1 ? 'category' : 'categories'} could not be read and ${failed === 1 ? 'is' : 'are'} marked unavailable.`
        : 'Test snapshot downloaded. Upload it to compare Cloud with its own copy.', failed ? 'error' : 'info');
    } catch (e) {
      setStage('idle');
      notify(`The test snapshot could not be created: ${e.message}`, 'error');
    }
  };
  const upload = async () => {
    setStage('uploading');
    setProgress({ done: 0, total: 0 });
    try {
      const saved = await uploadSnapshot(parsed, (done, total) => setProgress({ done, total }));
      setSnapshot(saved);
      setParsed(null);
      setStage('idle');
      notify('Data Center snapshot uploaded. Run a health scan to compare it with Cloud.');
    } catch (e) {
      setStage('review');
      notify(`Upload failed: ${e.message}`, 'error');
    }
  };
  const remove = async () => {
    try {
      await call('snapshotRemove');
      setSnapshot(null);
      setConfirmRemove(false);
      notify('Data Center snapshot removed. Scans now check Jira Cloud only.');
    } catch (e) {
      notify(e.message, 'error');
    }
  };
  const onDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    if (stage === 'idle' || stage === 'review') read(e.dataTransfer.files && e.dataTransfer.files[0]);
  };

  const pill = stage === 'review' && parsed
    ? (parsed.ok ? <span className="pill info"><span className="dot" />Ready to upload</span> : <span className="pill warning"><span className="dot" />Cannot be used</span>)
    : snapshot ? <span className="pill success"><span className="dot" />Uploaded</span>
      : <span className="pill neutral"><span className="dot" />Not uploaded</span>;

  let body;
  if (stage === 'reading') {
    body = <p className="muted small with-icon"><Icon name="refresh" className="spin" size={14} />Reading and checking the zip…</p>;
  } else if (stage === 'building') {
    const pct = build ? Math.round((build.step / build.steps) * 100) : 0;
    body = (
      <>
        <p className="muted small with-icon">
          <Icon name="refresh" className="spin" size={14} />
          {build ? `Reading ${build.label.toLowerCase()} from Cloud · ${fmt(build.read)}${build.total ? ` of ${fmt(build.total)}` : ''}` : 'Reading Cloud configuration…'}
        </p>
        <div className="progress"><div className="progress-fill" style={{ width: `${pct}%` }} /></div>
      </>
    );
  } else if (stage === 'uploading') {
    const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
    body = (
      <>
        <p className="muted small">Uploading to CloudFix storage{progress.total ? ` · part ${Math.min(progress.done + 1, progress.total)} of ${progress.total}` : ''}…</p>
        <div className="progress"><div className="progress-fill" style={{ width: `${pct}%` }} /></div>
      </>
    );
  } else if (stage === 'review' && parsed) {
    body = (
      <>
        {parsed.summary && <SourceRows info={parsed.summary} fileName={parsed.fileName} sizeBytes={parsed.sizeBytes} />}
        {!parsed.summary && <Row label="File" value={`${parsed.fileName} · ${fileSize(parsed.sizeBytes)}`} />}
        {parsed.summary && parsed.summary.source.product === 'jira-cloud' && (
          <div className="callout neutral">Test snapshot made from this Cloud site. Every comparison row should match; any difference points to a problem in the comparison, not in your migration.</div>
        )}
        <p className={`small mt ${parsed.ok ? 'muted' : 'text-danger'}`}>
          {parsed.ok ? 'Checked: see Snapshot validation below before uploading.' : 'This file cannot be used: see Snapshot validation below.'}
        </p>
        {parsed.ok && snapshot && <p className="muted small">This replaces the snapshot uploaded {formatDate(snapshot.uploadedAt)}.</p>}
        <div className="conn-spacer" />
        <div className="conn-actions">
          {parsed.ok
            ? <button className="btn primary" onClick={upload}><Icon name="upload" />Upload snapshot</button>
            : <button className="btn primary" onClick={choose}><Icon name="upload" />Choose another file</button>}
          <button className="link" onClick={cancel}>Cancel</button>
        </div>
      </>
    );
  } else if (snapshot) {
    body = (
      <>
        <SourceRows info={snapshot} fileName={snapshot.fileName} sizeBytes={snapshot.sizeBytes} />
        <Row label="Uploaded" value={`${formatDate(snapshot.uploadedAt)}${snapshot.uploadedBy ? ` · ${snapshot.uploadedBy.displayName}` : ''}`} />
        <div className="conn-spacer" />
        {confirmRemove ? (
          <div className="confirm-row">
            <span className="small">Remove the snapshot? Scans will check Jira Cloud only.</span>
            <button className="btn small danger" onClick={remove}>Remove</button>
            <button className="link small" onClick={() => setConfirmRemove(false)}>Keep</button>
          </div>
        ) : (
          <div className="conn-actions">
            <button className="btn" onClick={choose}><Icon name="upload" />Replace snapshot</button>
            <button className="link" onClick={createTest}>Create test snapshot</button>
            <button className="link danger" onClick={() => setConfirmRemove(true)}>Remove</button>
          </div>
        )}
      </>
    );
  } else {
    body = (
      <div className={`dropzone ${dragging ? 'over' : ''}`}>
        <Icon name="upload" size={22} />
        <p><strong>Upload the snapshot zip from Jira Data Center</strong></p>
        <p className="muted small">Create it with the CloudFix exporter (steps below). It is checked in your browser before upload.</p>
        <div className="dropzone-actions">
          <button className="btn primary" onClick={choose}><Icon name="upload" />Choose zip file</button>
          <button className="btn" onClick={() => downloadExporter(notify)}><Icon name="download" />Download exporter</button>
        </div>
        <span className="muted tiny">or drop it here · up to 25 MB</span>
        <p className="muted small test-snapshot-hint">
          No export yet? <button className="link small inline" onClick={createTest}>Create a test snapshot</button> from this Cloud site.
        </p>
      </div>
    );
  }

  return (
    <Card className="conn-card">
      <div
        className="conn-drop"
        onDragOver={(e) => { e.preventDefault(); if (!dragging) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <div className="conn-head">
          <div className="avatar-box purple">DC</div>
          <div><h2 className="card-title">Data Center snapshot</h2><p className="muted">Source environment</p></div>
          {pill}
        </div>
        <div className="conn-body">{body}</div>
        <input
          ref={inputRef}
          type="file"
          accept=".zip,application/zip,application/x-zip-compressed"
          className="hidden-input"
          onChange={(e) => { const file = e.target.files && e.target.files[0]; e.target.value = ''; read(file); }}
        />
      </div>
    </Card>
  );
}

export default function Connections({
  site, inventory, reloadInventory, scan, notify, snapshot, setSnapshot, connection = null, onDisconnect, onConnect, scanning = false,
}) {
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [switching, setSwitching] = useState(false); // connecting or disconnecting
  const disconnected = Boolean(connection && connection.disconnected);
  const [refreshing, setRefreshing] = useState(false);
  const refreshCounts = async () => {
    setRefreshing(true);
    const ok = await reloadInventory();
    setRefreshing(false);
    if (ok) notify('Data coverage counts refreshed from Jira Cloud.');
  };
  const [review, setReview] = useState(null); // a snapshot file checked but not uploaded yet
  // An uploaded Data Center export (not a test snapshot made from Cloud).
  const dcSnapshot = snapshot && snapshot.source && snapshot.source.product !== 'jira-cloud' ? snapshot : null;

  const verify = async () => {
    setVerifying(true);
    try {
      const res = await call('verifyConnection');
      setVerified(res);
      reloadInventory();
      notify(`Connection to ${res.site.host} verified (${res.latencyMs} ms).`);
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setVerifying(false);
    }
  };
  const disconnect = async () => {
    setSwitching(true);
    try {
      await onDisconnect();
      setConfirmDisconnect(false);
      setVerified(null);
      notify('CloudFix is disconnected from this site. Its stored results and snapshot were removed.');
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setSwitching(false);
    }
  };
  const connect = async () => {
    setSwitching(true);
    try {
      const res = await onConnect();
      setVerified(res);
      notify(`CloudFix is connected to ${res.site.host}. Run a health scan to check the configuration.`);
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setSwitching(false);
    }
  };

  return (
    <>
      <PageHeader title="Connections" subtitle="The Jira Cloud site CloudFix reads and the Data Center snapshot it compares against." />

      <div className="grid two conn-grid">
        <Card className="conn-card">
          <div className="conn-head">
            <div className="avatar-box blue">C</div>
            <div><h2 className="card-title">Jira Cloud</h2><p className="muted">Target environment</p></div>
            {disconnected
              ? <span className="pill neutral"><span className="dot" />Disconnected</span>
              : <span className="pill success"><span className="dot" />Connected</span>}
          </div>
          <div className="conn-body">
            <Row label="Organization" value={site.orgName || site.title} />
            <Row label="Site" value={site.host} />
            {disconnected ? (
              <>
                <Row label="Access" value="None while disconnected" />
                <Row label="Disconnected" value={`${formatDate(connection.at)}${connection.by ? ` · ${connection.by.displayName}` : ''}`} />
              </>
            ) : (
              <>
                <Row label="Access" value="Read configuration · create linked issues" />
                <Row label="Last verified" value={verified ? formatDate(verified.verifiedAt) : 'On load'} />
              </>
            )}
            <div className="conn-spacer" />
            {disconnected && (
              <div className="conn-actions">
                <button className="btn primary" onClick={connect} disabled={switching}>
                  <Icon name={switching ? 'refresh' : 'link'} className={switching ? 'spin' : ''} />{switching ? 'Connecting…' : 'Connect'}
                </button>
              </div>
            )}
            {!disconnected && confirmDisconnect && (
              <div className="confirm-row">
                <span className="small">
                  Disconnect CloudFix? It stops reading Jira and removes what it stored: the last scan, finding statuses, owners and issue links,
                  and the Data Center snapshot. Nothing in Jira changes.
                </span>
                <button className="btn small danger" onClick={disconnect} disabled={switching}>{switching ? 'Disconnecting…' : 'Disconnect'}</button>
                <button className="link small" onClick={() => setConfirmDisconnect(false)} disabled={switching}>Keep connected</button>
              </div>
            )}
            {!disconnected && !confirmDisconnect && (
              <div className="conn-actions">
                <button className="btn" onClick={verify} disabled={verifying}>
                  <Icon name="refresh" className={verifying ? 'spin' : ''} />Verify connection
                </button>
                <button className="link danger" onClick={() => setConfirmDisconnect(true)} disabled={scanning}
                  title={scanning ? 'Wait for the scan to finish' : undefined}>Disconnect</button>
              </div>
            )}
          </div>
        </Card>

        {disconnected ? (
          <Card className="conn-card">
            <div className="conn-head">
              <div className="avatar-box purple">DC</div>
              <div><h2 className="card-title">Data Center snapshot</h2><p className="muted">Source environment</p></div>
              <span className="pill neutral"><span className="dot" />Not uploaded</span>
            </div>
            <div className="conn-body">
              <p className="muted small">Snapshot uploads are off while CloudFix is disconnected. Connect it to upload a snapshot and compare it with Cloud.</p>
            </div>
          </Card>
        ) : <SnapshotCard snapshot={snapshot} setSnapshot={setSnapshot} notify={notify} site={site} onReview={setReview} />}
      </div>

      {disconnected && (
        <p className="muted small">To remove CloudFix from this site completely, uninstall it in Jira under Apps → Manage apps.</p>
      )}

      {!disconnected && review && <SnapshotValidation categories={review.categories} warnings={review.warnings} errors={review.errors} uploaded={false} />}
      {!disconnected && !review && snapshot && <SnapshotValidation categories={snapshot.categories} warnings={snapshot.warnings || []} uploaded />}

      {!disconnected && <ExportGuide notify={notify} collapsed={Boolean(dcSnapshot)} dcUrl={dcSnapshot && dcSnapshot.source ? dcSnapshot.source.baseUrl || '' : ''} key={dcSnapshot ? dcSnapshot.uploadedAt : 'none'} />}

      {!disconnected && (
        <Card>
          <div className="card-head">
            <div>
              <div className="eyebrow">Data coverage</div>
              <h2 className="card-title">What CloudFix can read on this site</h2>
            </div>
            <button className="link" onClick={refreshCounts} disabled={refreshing}>
              <Icon name="refresh" size={14} className={refreshing ? 'spin' : ''} />{refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
          <p className="muted small">Counts come straight from the Jira Cloud REST API. Areas the app cannot read are marked Unavailable.</p>

          <div className="grid validation">
            <div>
              <div className="section-label">Jira Cloud configuration</div>
              {INVENTORY.map((c) => {
                const value = inventory ? inventory[c.key] : undefined;
                const state = !inventory ? 'Loading' : value === null ? 'Unavailable' : 'Detected';
                return (
                  <div className="detect-row" key={c.key}>
                    <div><strong>{c.name}</strong><span className="muted small">{typeof value === 'number' ? `${fmt(value)} · ` : ''}{c.detail}</span></div>
                    <span className={`tag tag-${state.toLowerCase()}`}>{state}</span>
                  </div>
                );
              })}
            </div>
            <div>
              <div className="section-label">Last scan limitations</div>
              {!scan && <div className="callout neutral">Run a scan to see its limitations.</div>}
              {scan && scan.limitations.length === 0 && <div className="callout neutral">No limitations in the last scan.</div>}
              {scan && scan.limitations.map((w) => <div className="callout warning" key={w}>{w}</div>)}
              <div className="section-label spaced">Unavailable data</div>
              {(!scan || scan.unavailable.length === 0) && <div className="callout neutral">{scan ? 'Every area could be read.' : 'Run a scan to check.'}</div>}
              {scan && scan.unavailable.map((u) => <div className="callout neutral" key={u}>{u}</div>)}
            </div>
          </div>
        </Card>
      )}
    </>
  );
}
