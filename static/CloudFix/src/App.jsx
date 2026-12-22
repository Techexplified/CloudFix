import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './styles.css';
import { Icon, PageHeader } from './components';
import { call } from './api';
import { CHECKS, formatDate } from './data';
import Overview from './pages/Overview';
import Connections from './pages/Connections';
import { RunScan, ScanProgress } from './pages/RunScan';
import Findings from './pages/Findings';
import FindingDetail from './pages/FindingDetail';
import Configuration from './pages/Configuration';
import HealthReport from './pages/HealthReport';

const NAV = [
  { id: 'overview', label: 'Overview', icon: 'overview' },
  { id: 'connections', label: 'Connections', icon: 'link' },
  { id: 'scan', label: 'Run scan', icon: 'scan' },
  { id: 'findings', label: 'All findings', icon: 'warning', badge: true },
  { id: 'config', label: 'Configuration', icon: 'swap' },
  { id: 'report', label: 'Health report', icon: 'report' },
];

const ALL_CHECK_IDS = CHECKS.map((c) => c.id);
const PAGE_NAMES = {
  overview: 'overview', findings: 'all findings', config: 'configuration', report: 'health report', scan: 'run scan', connections: 'connections',
};
const POLL_MS = 3000;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const initials = (name) => (name || '?').split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();

function FullPageMessage({ title, children }) {
  return (
    <div className="full-message">
      <div className="logo" aria-hidden="true"><LogoMark /></div>
      <h1>{title}</h1>
      <div className="muted">{children}</div>
    </div>
  );
}

/** Shown in place of every page but Connections while CloudFix is disconnected. */
function DisconnectedPage({ go }) {
  return (
    <>
      <PageHeader title="CloudFix is disconnected" subtitle="CloudFix is not reading this Jira Cloud site. Scans, snapshot uploads and issue creation are off until you connect it again." />
      <section className="card disconnected-card">
        <p className="muted small">The results stored before the disconnect were removed. Connect CloudFix, then run a health scan to see findings again.</p>
        <button className="btn primary" onClick={() => go('connections')}><Icon name="link" />Go to Connections</button>
      </section>
    </>
  );
}

function LogoMark() {
  return <svg viewBox="0 0 24 24" width="18" height="18"><path d="M5 18 11 6l3 6 2-3 3 9" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

export default function App() {
  const [boot, setBoot] = useState({ status: 'loading' });
  const [page, setPage] = useState('overview');
  const [filter, setFilter] = useState({ key: 0 });
  const [scan, setScan] = useState(null);
  const [edits, setEdits] = useState({});
  const [inventory, setInventory] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [users, setUsers] = useState([]);
  const [connection, setConnection] = useState(null); // { disconnected, at, by } while disconnected
  const [selected, setSelected] = useState(ALL_CHECK_IDS);
  const [run, setRun] = useState(null); // active scan: { scanId, checks, phase, status, background, aiDone, aiTotal }
  const [openId, setOpenId] = useState(null);
  const [returnTo, setReturnTo] = useState({ page: 'findings', filter: { key: 0 } });
  const [toast, setToast] = useState(null);
  const [menu, setMenu] = useState(null);
  const mainRef = useRef(null);
  const resumed = useRef(false);
  const lastSync = useRef(0);
  const live = useRef({ edits: {}, disconnected: false });

  const notify = useCallback((msg, tone = 'info') => setToast({ msg, tone, at: Date.now() }), []);
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  // Resolves to true when the counts were read.
  const loadInventory = useCallback(() => call('getInventory')
    .then((inv) => { setInventory(inv); return true; })
    .catch((e) => { notify(e.message, 'error'); return false; }), [notify]);

  // Finding statuses follow their linked Jira issues; Jira is read when the app opens and when it is shown again.
  const syncJira = useCallback(async () => {
    lastSync.current = Date.now();
    try {
      const res = await call('syncJiraIssues');
      if (!Object.keys(res.edits || {}).length) return;
      setEdits((all) => ({ ...all, ...res.edits }));
      const moved = res.moved || [];
      if (moved.length === 1) notify(`${moved[0]} is now ${res.edits[moved[0]].status}, following ${res.edits[moved[0]].jira.key} in Jira.`);
      else if (moved.length > 1) notify(`${moved.length} finding statuses were updated from their Jira issues.`);
    } catch {
      // The linked issues are read again the next time CloudFix is shown.
    }
  }, [notify]);

  const applyBoot = useCallback((res) => {
    if (!res.isAdmin) { setBoot({ status: 'denied', site: res.site, user: res.user }); return; }
    setBoot({ status: 'ready', site: res.site, user: res.user, activeScan: res.activeScan || null });
    setScan(res.scan);
    setEdits(res.edits || {});
    setSnapshot(res.snapshot || null);
    setConnection(res.connection || null);
    if (res.scan) setSelected(res.scan.checks);
    if (res.connection && res.connection.disconnected) { setInventory(null); setUsers([]); setPage('connections'); return; }
    loadInventory();
    call('getUsers').then((r) => setUsers(r.users)).catch(() => setUsers([]));
    if (Object.values(res.edits || {}).some((e) => e && e.jira)) syncJira();
  }, [loadInventory, syncJira]);

  useEffect(() => {
    call('bootstrap').then(applyBoot).catch((e) => setBoot({ status: 'error', error: e.message }));
  }, [applyBoot]);

  // Disconnect removes everything CloudFix stored; connect turns it on again and reloads.
  const disconnect = useCallback(async () => {
    const res = await call('disconnectSite');
    setConnection(res.connection);
    setScan(null);
    setEdits({});
    setSnapshot(null);
    setInventory(null);
    setUsers([]);
    setSelected(ALL_CHECK_IDS);
    setOpenId(null);
  }, []);
  const connect = useCallback(async () => {
    const res = await call('connectSite');
    applyBoot(await call('bootstrap'));
    return res;
  }, [applyBoot]);

  // Findings from the latest scan merged with saved status, owner, Jira link and validation.
  const findings = useMemo(() => (scan ? scan.findings.map((f) => {
    const e = edits[f.id] || {};
    return {
      ...f, status: e.status || f.status, owner: e.owner || null, jira: e.jira || null, validated: Boolean(e.validated), lastRecheck: e.lastRecheck || null,
      jiraStatus: e.jiraStatus || null, statusChange: e.statusChange || null,
    };
  }) : []), [scan, edits]);
  // Findings that earlier scans found and later scans or re-checks no longer find.
  const resolved = useMemo(() => (scan && scan.resolved ? scan.resolved.map((f) => {
    const e = edits[f.id] || {};
    return {
      ...f, status: 'Resolved', owner: e.owner || null, jira: e.jira || null, validated: true, lastRecheck: e.lastRecheck || null,
      jiraStatus: e.jiraStatus || null, statusChange: e.statusChange || null, noLongerDetected: true,
    };
  }) : []), [scan, edits]);

  useEffect(() => {
    live.current = { edits, disconnected: Boolean(connection && connection.disconnected) };
  }, [edits, connection]);
  useEffect(() => {
    const shown = () => {
      if (document.visibilityState === 'hidden' || Date.now() - lastSync.current < 30000) return;
      const { edits: all, disconnected } = live.current;
      if (!disconnected && Object.values(all).some((e) => e && e.jira)) syncJira();
    };
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('focus', shown);
    return () => { document.removeEventListener('visibilitychange', shown); window.removeEventListener('focus', shown); };
  }, [syncJira]);

  const go = useCallback((target, preset = {}) => {
    setPage(target);
    setFilter((f) => ({ ...preset, key: f.key + 1 }));
    setMenu(null);
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, []);

  const applyEdit = useCallback((id, edit) => setEdits((all) => ({ ...all, [id]: edit })), []);

  // A finding opens as its own page; Back returns to the page (and filters) it was opened from.
  const openFinding = useCallback((id) => {
    setReturnTo({ page, filter });
    setOpenId(id);
    setPage('finding');
    setMenu(null);
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [page, filter]);
  const closeFinding = useCallback(() => {
    setPage(returnTo.page);
    setFilter({ ...returnTo.filter, key: returnTo.filter.key + 1 });
    setOpenId(null);
  }, [returnTo]);
  const updateAi = useCallback((id, ai) => setScan((s) => (s ? { ...s, findings: s.findings.map((f) => (f.id === id ? { ...f, ai } : f)) } : s)), []);

  const update = useCallback(async (id, patch) => {
    const before = edits[id] || {};
    applyEdit(id, { ...before, ...patch });
    try {
      const res = await call('updateFinding', { findingId: id, patch });
      applyEdit(id, res.edit);
    } catch (e) {
      applyEdit(id, before);
      notify(e.message, 'error');
    }
  }, [edits, applyEdit, notify]);

  /**
   * Follows a scan to the end: waits for the checks (in the background, or one by one from here),
   * then consolidates the findings and adds the AI explanations and summary.
   */
  const followScan = useCallback(async (scanId, checks, background, queueUnavailable = false) => {
    let status = Object.fromEntries(checks.map((c) => [c, { state: 'queued' }]));
    const show = (patch) => setRun((r) => ({ ...(r || {}), scanId, checks, background, queueUnavailable, ...patch }));
    show({ phase: 'checks', status });
    try {
      let finishedElsewhere = false;
      if (background) {
        // Each check runs in its own background job; poll until all have reported.
        for (;;) {
          // eslint-disable-next-line no-await-in-loop
          const st = await call('getScanStatus', { scanId });
          if (st.finished) { finishedElsewhere = true; break; }
          status = Object.fromEntries(st.checks.map((c) => [c.checkId, c]));
          show({ phase: 'checks', status });
          if (st.done) break;
          // eslint-disable-next-line no-await-in-loop
          await sleep(POLL_MS);
        }
      } else {
        // Checks run one at a time so each stays within the resolver's time limit.
        for (const c of checks) {
          status = { ...status, [c]: { state: 'running' } };
          show({ phase: 'checks', status });
          // eslint-disable-next-line no-await-in-loop
          const r = await call('runCheck', { scanId, checkId: c });
          status = { ...status, [c]: { state: 'done', ...r } };
        }
        show({ phase: 'checks', status });
      }

      show({ phase: 'post', status });
      let finished = null;
      if (!finishedElsewhere) {
        try {
          finished = await call('finishScan', { scanId });
        } catch (e) {
          // Another tab may have finished the same scan.
          const fresh = await call('bootstrap');
          if (!(fresh.scan && fresh.scan.id === scanId)) throw e;
          finishedElsewhere = true;
        }
      }
      if (finishedElsewhere) {
        const fresh = await call('bootstrap');
        setScan(fresh.scan);
        setEdits(fresh.edits || {});
        setRun(null);
        go('report');
        return;
      }
      setScan(finished);

      // AI analysis with Forge LLM, in small batches. If it fails, the rule-based results still stand.
      let aiError = null;
      const aiTotal = finished.findings.length;
      try {
        let remaining = aiTotal;
        while (remaining > 0) {
          show({ phase: 'ai', status, aiDone: aiTotal - remaining, aiTotal });
          // eslint-disable-next-line no-await-in-loop
          const res = await call('explainFindings', { scanId });
          if (res.remaining >= remaining) break; // no progress; stop instead of looping
          remaining = res.remaining;
        }
        if (aiTotal > 0) {
          show({ phase: 'summary', status, aiDone: aiTotal, aiTotal });
          finished = (await call('summarizeScan', { scanId })).scan;
        }
      } catch (e) {
        aiError = e.message;
      }
      // Reload so the scan includes every AI explanation saved by the batches.
      const fresh = await call('bootstrap');
      setScan(fresh.scan || finished);
      setEdits(fresh.edits || {});
      setRun(null);
      const failed = checks.filter((c) => status[c] && status[c].state === 'failed').length;
      const changes = finished.changes || {};
      const since = [
        changes.resolved && changes.resolved.length ? `${changes.resolved.length} resolved` : null,
        changes.reopened && changes.reopened.length ? `${changes.reopened.length} found again` : null,
      ].filter(Boolean).join(', ');
      const total = `${finished.findings.length} findings${since ? ` (${since} since the last scan)` : ''}`;
      let msg = `Health scan complete: ${total}.`;
      if (failed) msg = `Scan complete with ${failed} check${failed === 1 ? '' : 's'} not finished: ${total}.`;
      if (aiError) msg = `${msg} AI explanations unavailable: ${aiError}`;
      notify(msg, aiError || failed ? 'error' : 'info');
      go('report');
    } catch (e) {
      setRun(null);
      notify(`Scan failed: ${e.message}`, 'error');
    }
  }, [go, notify]);

  const startScan = useCallback(async () => {
    const checks = CHECKS.filter((c) => selected.includes(c.id)).map((c) => c.id);
    setRun({ checks, phase: 'checks', status: Object.fromEntries(checks.map((c) => [c, { state: 'queued' }])), background: true });
    try {
      const { scanId, background, queueUnavailable } = await call('startScan', { checks });
      await followScan(scanId, checks, background, Boolean(queueUnavailable));
    } catch (e) {
      setRun(null);
      notify(`Scan failed: ${e.message}`, 'error');
    }
  }, [selected, followScan, notify]);

  // A background scan that was running when the page was closed or reloaded is picked up again.
  useEffect(() => {
    if (boot.status !== 'ready' || !boot.activeScan || resumed.current) return;
    resumed.current = true;
    setPage('scan');
    followScan(boot.activeScan.scanId, boot.activeScan.checks, true);
  }, [boot, followScan]);

  if (boot.status === 'loading') return <FullPageMessage title="Loading CloudFix">Reading your Jira Cloud site…</FullPageMessage>;
  if (boot.status === 'error') return <FullPageMessage title="CloudFix could not load">{boot.error}</FullPageMessage>;
  if (boot.status === 'denied') {
    return (
      <FullPageMessage title="Jira administrator access required">
        CloudFix reads site-wide configuration, so it is available to Jira administrators only.
        Ask an administrator of {boot.site ? boot.site.host : 'this site'} to run the scan.
      </FullPageMessage>
    );
  }

  const { site, user } = boot;
  const orgName = site.orgName || site.title;
  const scanning = run !== null;
  const disconnected = Boolean(connection && connection.disconnected);
  const opened = page === 'finding' ? findings.find((f) => f.id === openId) || resolved.find((f) => f.id === openId) || null : null;
  const pageProps = { scan, findings, resolved, go, openFinding, update, notify, site };
  const activeNav = page === 'finding' ? (returnTo.page === 'finding' ? 'findings' : returnTo.page) : page;

  let content;
  if (disconnected && page !== 'connections') {
    content = <DisconnectedPage go={go} />;
  } else if (page === 'finding' && opened) {
    content = (
      <FindingDetail finding={opened} scan={scan} back={closeFinding} backLabel={PAGE_NAMES[returnTo.page] || 'all findings'} go={go}
        update={update} applyEdit={applyEdit} updateAi={updateAi} notify={notify} users={users} user={user} site={site} />
    );
  } else if (page === 'finding') content = <Findings key={filter.key} initialFilter={filter} users={users} {...pageProps} />;
  else if (page === 'scan' && scanning) content = <ScanProgress run={run} inventory={inventory} />;
  else if (page === 'scan') content = <RunScan selected={selected} setSelected={setSelected} start={startScan} inventory={inventory} site={site} snapshot={snapshot} go={go} />;
  else if (page === 'connections') {
    content = (
      <Connections site={site} inventory={inventory} reloadInventory={loadInventory} scan={scan} notify={notify} snapshot={snapshot} setSnapshot={setSnapshot}
        connection={connection} onDisconnect={disconnect} onConnect={connect} scanning={scanning} />
    );
  }
  else if (page === 'findings') content = <Findings key={filter.key} initialFilter={filter} users={users} {...pageProps} />;
  else if (page === 'config') {
    // The chosen tab is kept in the filter, so Back from a finding returns to it.
    content = <Configuration key={filter.key} initialFilter={filter} onTab={(tab) => setFilter((f) => ({ ...f, tab, findingId: null }))} {...pageProps} />;
  }
  else if (page === 'report') content = <HealthReport {...pageProps} />;
  else content = <Overview {...pageProps} />;

  return (
    <div className="app" onClick={() => menu && setMenu(null)}>
      <aside className="sidebar">
        <div className="brand">
          <div className="logo" aria-hidden="true"><LogoMark /></div>
          <div><strong>CloudFix</strong><span>Migration diagnostics</span></div>
        </div>
        <nav>
          {NAV.map((n) => (
            <button key={n.id} className={`nav-item ${activeNav === n.id ? 'active' : ''}`} onClick={() => go(n.id)} aria-current={activeNav === n.id ? 'page' : undefined}>
              <Icon name={n.icon} size={20} />
              <span>{n.label}</span>
              {n.badge && scan && <span className="nav-badge">{findings.length}</span>}
              {n.id === 'scan' && scanning && <span className="nav-badge live">Running</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="org">
            <span className="initials purple">{initials(orgName)}</span>
            <div><span className="eyebrow">Organization</span><strong>{orgName}</strong><span className="muted small">{site.host}</span></div>
          </div>
          <div className="user">
            <span className="initials peach">{initials(user.displayName)}</span>
            <div><span className="eyebrow">Signed in as</span><strong>{user.displayName}</strong><span className="muted small">Jira administrator</span></div>
          </div>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          {disconnected ? (
            <span className="status-line"><span className="status-dot off" />Disconnected from Jira Cloud</span>
          ) : (
            <span className="status-line">
              <span className="status-dot ok" />
              {scanning ? 'Scan running' : 'Connected to Jira Cloud'}<span className="sep">·</span>
              {scan ? `Last scan ${formatDate(scan.finishedAt)}` : 'No scan yet'}
              {snapshot && <><span className="sep">·</span>Data Center snapshot uploaded</>}
            </span>
          )}
          <div className="topbar-right">
            <div className="help-wrap">
              <button className="icon-btn plain" aria-label="Help" onClick={(e) => { e.stopPropagation(); setMenu(menu === 'help' ? null : 'help'); }}>?</button>
              {menu === 'help' && (
                <div className="menu help" onClick={(e) => e.stopPropagation()}>
                  <strong>How CloudFix works</strong>
                  <ol>
                    <li>Optionally upload a Data Center snapshot zip on Connections.</li>
                    <li>Choose the diagnostic checks and run a health scan.</li>
                    <li>CloudFix reads your Jira Cloud configuration through the Jira REST API and compares it with the snapshot.</li>
                    <li>Review prioritized findings, assign owners, and link Jira issues.</li>
                    <li>A finding&apos;s status follows its linked Jira issue. When a re-check or a new scan no longer finds the problem, it is Resolved.</li>
                  </ol>
                  <span className="muted small">CloudFix only reads configuration. The only change it makes is creating the Jira issues you ask for.</span>
                </div>
              )}
            </div>
          </div>
        </header>
        <main className="content" ref={mainRef}>{content}</main>
      </div>

      {toast && <div className={`toast ${toast.tone}`} role="status">{toast.msg}</div>}
    </div>
  );
}
