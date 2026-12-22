import Resolver from '@forge/resolver';
import { route, isForgePlatformError } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';
import { jira, safely } from './jira';
import { runJqlCheck } from './checks/jql';
import { runConfigCheck } from './checks/config';
import { runWorkflowCheck } from './checks/workflow';
import { runPermissionCheck } from './checks/permission';
import { deadlineFrom } from './checks/common';
import { explainFindings, summarizeScan } from './ai';
import { UserError } from './errors';
import { categoriesFor } from './snapshot-schema';
import {
  beginSnapshot, putChunk, commitSnapshot, removeSnapshot, loadSnapshot, getActiveSnapshot,
} from './snapshot';
import { testSnapshotPage } from './testSnapshot';

const resolver = new Resolver();
// Checks run as async events, so each one has up to 15 minutes instead of a resolver's 25 seconds.
const scanQueue = new Queue({ key: 'cloudfix-scan' });

const CHECKS = {
  config: runConfigCheck,
  jql: runJqlCheck,
  workflow: runWorkflowCheck,
  permission: runPermissionCheck,
};
const CHECK_IDS = Object.keys(CHECKS);
const STATUSES = ['Open', 'In Progress', 'Resolved', 'Accepted Risk'];
const CHECK_PREFIX = { config: 'CFG', jql: 'JQL', workflow: 'WF', permission: 'PRM' };
const checkOfFinding = (id) => CHECK_IDS.find((c) => String(id).startsWith(`${CHECK_PREFIX[c]}-`));
// A finding's status follows its linked Jira issue's status category. A Done issue keeps the
// finding In Progress until a re-check or a scan no longer finds the problem.
const STATUS_FOR_CATEGORY = { new: 'Open', indeterminate: 'In Progress', done: 'In Progress' };
// Findings that scans no longer find are kept, newest first, up to this many.
const MAX_RESOLVED = 100;

const KEY_LATEST = 'scan:latest';
const KEY_EDITS = 'findings:edits';
const partialKey = (scanId, checkId) => `scan:${scanId}:${checkId}`;
const partialCmpKey = (scanId, checkId) => `scan:${scanId}:${checkId}:cmp`;
const latestCmpKey = (checkId) => `scan:latest:cmp:${checkId}`;
const statusKey = (scanId, checkId) => `scan:${scanId}:${checkId}:status`;
const KEY_ACTIVE = 'scan:active';
const KEY_OPEN = 'scan:open'; // scans started and not yet finished, so abandoned ones can be cleaned up
// Set while an administrator has disconnected CloudFix from the site (Connections → Disconnect).
const KEY_CONNECTION = 'connection:state';
const DISCONNECTED_MESSAGE = 'CloudFix is disconnected from this site. Connect it again on Connections.';
const connectionState = async () => (await kvs.get(KEY_CONNECTION)) || null;

// Time budgets. A check in a resolver call stops reading after 20 s (the call is cut off at 25 s);
// a check run by the queue worker (function timeout 900 s) stops after 13 minutes.
const RESOLVER_BUDGET_MS = 20000;
const WORKER_BUDGET_MS = 13 * 60 * 1000;
// A check that has not reported back by then is treated as failed, so the scan can still finish.
const QUEUED_STALE_MS = 10 * 60 * 1000;
const RUNNING_STALE_MS = 16 * 60 * 1000;
const CHECK_NAMES = {
  config: 'Configuration reconciliation',
  jql: 'JQL & filter validation',
  workflow: 'Workflow integrity',
  permission: 'Permission & group validation',
};

// ---------- helpers ----------

/**
 * Checks whether the signed-in user has the Jira "Administer Jira" global permission.
 * Runs as the app (no user token needed): the app asks Jira about the user's account ID,
 * which Forge supplies in the resolver context and the browser cannot change.
 */
async function isJiraAdmin(accountId) {
  if (!accountId) return false;
  const res = await jira(route`/rest/api/3/permissions/check`, {
    method: 'POST',
    body: { accountId, globalPermissions: ['ADMINISTER'] },
  });
  return Boolean(res && Array.isArray(res.globalPermissions) && res.globalPermissions.includes('ADMINISTER'));
}

async function requireAdmin(accountId) {
  if (!(await isJiraAdmin(accountId))) throw new UserError('CloudFix is available to Jira administrators only.');
}

/** True when a request as the user failed only because Forge has no user token. */
const isMissingUserToken = (e) => Boolean(e && (e.errorCode === 'UNAVAILABLE_TOKEN_ERROR'
  || /UNAVAILABLE_TOKEN/.test(String(e.message))));

/**
 * Wraps a resolver so errors reach the UI as { error } instead of a generic failure.
 * While CloudFix is disconnected only resolvers marked `whileDisconnected` run.
 */
function define(name, handler, { adminOnly = true, whileDisconnected = false } = {}) {
  resolver.define(name, async (req) => {
    try {
      const [, connection] = await Promise.all([
        adminOnly ? requireAdmin(req.context && req.context.accountId) : null,
        whileDisconnected ? null : connectionState(),
      ]);
      if (connection && connection.disconnected) throw new UserError(DISCONNECTED_MESSAGE);
      return await handler(req.payload || {}, req.context || {});
    } catch (e) {
      // Forge platform errors (such as the user-consent request) must reach the platform unchanged.
      if (isForgePlatformError(e)) throw e;
      if (e instanceof UserError) return { error: e.message };
      console.error(`${name} failed:`, e);
      return { error: `Something went wrong: ${e.message}` };
    }
  });
}

const validCheck = (id) => {
  if (!CHECK_IDS.includes(id)) throw new UserError(`Unknown check "${id}".`);
  return id;
};
const validScanId = (id) => {
  if (typeof id !== 'string' || !/^[a-z0-9]{8,32}$/.test(id)) throw new UserError('Invalid scan ID.');
  return id;
};

function orgNameFromHost(host) {
  const slug = String(host || '').split('.')[0];
  if (!slug) return '';
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

async function siteInfo() {
  const info = await jira(route`/rest/api/3/serverInfo`);
  const host = new URL(info.baseUrl).host;
  const serverTitle = (info.serverTitle || '').trim();
  const orgName = (serverTitle && !/^jira$/i.test(serverTitle))
    ? serverTitle
    : (orgNameFromHost(host) || serverTitle || 'Jira');
  return { baseUrl: info.baseUrl, title: serverTitle || 'Jira', orgName, host };
}

async function currentUser(accountId) {
  const u = await safely(() => jira(route`/rest/api/3/user?accountId=${accountId}`));
  return { accountId, displayName: (u && u.displayName) || 'Jira user' };
}

async function totalOf(makeRoute) {
  const res = await safely(() => jira(makeRoute()));
  if (!res) return null;
  if (typeof res.total === 'number') return res.total;
  if (Array.isArray(res.values)) return res.values.length;
  return null;
}

// ---------- session ----------

define('bootstrap', async (_p, context) => {
  const [site, user, admin] = await Promise.all([siteInfo(), currentUser(context.accountId), isJiraAdmin(context.accountId)]);
  if (!admin) return { site, user, isAdmin: false };
  const [scan, edits, snapshot, active, connection] = await Promise.all([
    kvs.get(KEY_LATEST), kvs.get(KEY_EDITS), getActiveSnapshot(), kvs.get(KEY_ACTIVE), connectionState(),
  ]);
  return {
    site, user, isAdmin: true, scan: scan || null, edits: edits || {}, snapshot, activeScan: active || null, connection,
  };
}, { adminOnly: false, whileDisconnected: true });

define('verifyConnection', async () => {
  const started = Date.now();
  const site = await siteInfo();
  return { site, verifiedAt: new Date().toISOString(), latencyMs: Date.now() - started };
});

define('getInventory', async () => {
  const [workflows, statuses, customFields, screens, filters, dashboards, groups, schemes, projects] = await Promise.all([
    totalOf(() => route`/rest/api/3/workflows/search?maxResults=1`),
    totalOf(() => route`/rest/api/3/statuses/search?maxResults=1`),
    totalOf(() => route`/rest/api/3/field/search?type=custom&maxResults=1`),
    totalOf(() => route`/rest/api/3/screens?maxResults=1`),
    totalOf(() => route`/rest/api/3/filter/search?maxResults=1`),
    totalOf(() => route`/rest/api/3/dashboard/search?maxResults=1`),
    totalOf(() => route`/rest/api/3/group/bulk?maxResults=1`),
    safely(() => jira(route`/rest/api/3/permissionscheme`)).then((r) => (r ? (r.permissionSchemes || []).length : null)),
    totalOf(() => route`/rest/api/3/project/search?maxResults=1`),
  ]);
  return { workflows, statuses, customFields, screens, filters, dashboards, groups, schemes, projects };
});

// ---------- scanning ----------

/**
 * Runs one check and stores its result for finishScan.
 * `budgetMs` is how long the check may keep reading Jira before it reports what it has.
 */
async function executeCheck(scanId, checkId, budgetMs) {
  const started = Date.now();
  // The Data Center snapshot categories this check compares, if a snapshot is uploaded.
  const snapshot = await loadSnapshot(categoriesFor(checkId));
  const { comparison, ...result } = await CHECKS[checkId]({
    deadline: deadlineFrom(started, budgetMs), snapshot, extended: budgetMs > RESOLVER_BUDGET_MS,
  });
  let stored = {
    ...result,
    checkId,
    durationMs: Date.now() - started,
    snapshot: snapshot ? {
      id: snapshot.id, label: snapshot.label, generatedAt: snapshot.generatedAt, product: snapshot.product, version: snapshot.version,
    } : null,
  };
  if (JSON.stringify(stored).length > 200000) {
    stored = { ...stored, findings: stored.findings.map((f) => ({ ...f, evidence: f.evidence.slice(0, 5) })) };
  }
  await kvs.set(partialKey(scanId, checkId), stored);
  if (comparison) await kvs.set(partialCmpKey(scanId, checkId), comparison);
  return {
    checkId,
    objects: result.objects,
    findings: result.findings.length,
    compared: Boolean(comparison),
    durationMs: stored.durationMs,
  };
}

/** Status of every check of a scan; checks that stopped reporting are marked failed. */
async function scanStatus(scanId, meta) {
  const now = Date.now();
  const checks = await Promise.all(meta.checks.map(async (checkId) => {
    const st = (await kvs.get(statusKey(scanId, checkId))) || { state: 'queued', at: meta.startedAt };
    const age = now - new Date(st.at || meta.startedAt).getTime();
    if (st.state === 'queued' && age > QUEUED_STALE_MS) return { checkId, state: 'failed', error: 'The check did not start. Try the scan again.' };
    if (st.state === 'running' && age > RUNNING_STALE_MS) return { checkId, state: 'failed', error: 'The check stopped before it finished.' };
    return { checkId, ...st };
  }));
  return { scanId, checks, done: checks.every((c) => c.state === 'done' || c.state === 'failed') };
}

define('startScan', async ({ checks, background = true }) => {
  if (!Array.isArray(checks) || checks.length === 0) throw new UserError('Select at least one check.');
  checks.forEach(validCheck);
  const scanId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = new Date().toISOString();
  // A new scan replaces any earlier one that did not finish (for example a page closed mid-scan).
  const open = (await kvs.get(KEY_OPEN)) || [];
  await Promise.all(open.map((o) => cleanupScan(o.scanId, o)));
  await kvs.set(KEY_OPEN, [{ scanId, checks }]);
  let queued = false;
  let queueError = null;
  await kvs.set(`scan:${scanId}:meta`, { startedAt, checks, background: Boolean(background) });
  if (background) {
    // Written before the events are pushed, because a worker can start right away.
    await Promise.all(checks.map((c) => kvs.set(statusKey(scanId, c), { state: 'queued', at: startedAt })));
    await kvs.set(KEY_ACTIVE, { scanId, checks, startedAt });
    try {
      await scanQueue.push(checks.map((checkId) => ({ body: { scanId, checkId } })));
      queued = true;
    } catch (e) {
      // Without the queue the browser runs the checks one by one. Forge refuses the push with
      // 400 Bad Request when the deployed app version has no consumer for the "cloudfix-scan" queue:
      // manifest.yml declares it, so the fix is `forge deploy` (and restarting `forge tunnel`).
      queueError = e.message;
      console.warn(
        `Scan queue unavailable, running checks from the browser: ${e.message}`,
        e.errorCode ? `(code ${e.errorCode})` : '',
        e.details ? JSON.stringify(e.details) : '',
        /\b400\b/.test(String(e.message))
          ? '· The deployed app version has no "cloudfix-scan" queue consumer. Run "forge deploy", then restart "forge tunnel".'
          : '',
      );
      await Promise.all([kvs.delete(KEY_ACTIVE), ...checks.map((c) => kvs.delete(statusKey(scanId, c)))]);
      await kvs.set(`scan:${scanId}:meta`, { startedAt, checks, background: false });
    }
  }
  return { scanId, background: queued, ...(queueError ? { queueUnavailable: true } : {}) };
});

// Runs one check inside the resolver's time limit (used when the queue is not available).
define('runCheck', async ({ scanId, checkId }) => {
  validScanId(scanId);
  validCheck(checkId);
  return executeCheck(scanId, checkId, RESOLVER_BUDGET_MS);
});

define('getScanStatus', async ({ scanId }) => {
  validScanId(scanId);
  const meta = await kvs.get(`scan:${scanId}:meta`);
  if (!meta) {
    const latest = await kvs.get(KEY_LATEST);
    if (latest && latest.id === scanId) return { scanId, finished: true, done: true, checks: [] };
    throw new UserError('This scan was not found. Start a new scan.');
  }
  return scanStatus(scanId, meta);
});

/**
 * Queue worker: runs one check of a background scan. Each event carries { scanId, checkId }.
 * A repeated delivery of a finished check, or a check of a scan that was replaced, does nothing.
 */
export async function scanWorker(event) {
  const { scanId, checkId } = (event && event.body) || {};
  if (typeof scanId !== 'string' || !/^[a-z0-9]{8,32}$/.test(scanId) || !CHECK_IDS.includes(checkId)) return;
  const [meta, active, current] = await Promise.all([
    kvs.get(`scan:${scanId}:meta`), kvs.get(KEY_ACTIVE), kvs.get(statusKey(scanId, checkId)),
  ]);
  if (!meta || !active || active.scanId !== scanId) return;
  if (current && (current.state === 'done' || current.state === 'running')) return;
  const connection = await connectionState();
  if (connection && connection.disconnected) return;
  await kvs.set(statusKey(scanId, checkId), { state: 'running', at: new Date().toISOString() });
  try {
    const summary = await executeCheck(scanId, checkId, WORKER_BUDGET_MS);
    await kvs.set(statusKey(scanId, checkId), { state: 'done', at: new Date().toISOString(), ...summary });
  } catch (e) {
    console.error(`Check ${checkId} failed:`, e);
    await kvs.set(statusKey(scanId, checkId), { state: 'failed', at: new Date().toISOString(), error: e instanceof UserError ? e.message : `The check failed: ${e.message}` });
  }
  // If a newer scan started while this one ran, nobody will collect the result.
  const after = await kvs.get(KEY_ACTIVE);
  if (!after || after.scanId !== scanId) {
    await Promise.all([kvs.delete(partialKey(scanId, checkId)), kvs.delete(partialCmpKey(scanId, checkId)), kvs.delete(statusKey(scanId, checkId))]);
  }
}

define('finishScan', async ({ scanId }) => {
  validScanId(scanId);
  const meta = await kvs.get(`scan:${scanId}:meta`);
  if (!meta) throw new UserError('This scan was not found. Start a new scan.');
  const parts = (await Promise.all(meta.checks.map((c) => kvs.get(partialKey(scanId, c))))).filter(Boolean);
  const status = meta.background ? await scanStatus(scanId, meta) : null;
  if (status && !status.done) throw new UserError('The scan is still running.');
  const failed = status ? status.checks.filter((c) => c.state === 'failed') : [];
  if (parts.length === 0) {
    await cleanupScan(scanId, meta);
    throw new UserError(failed.length ? `No check finished: ${failed[0].error}` : 'No check finished. Start a new scan.');
  }

  const findings = parts.flatMap((p) => p.findings).sort((a, b) => b.score - a.score);
  const scan = {
    id: scanId,
    startedAt: meta.startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - new Date(meta.startedAt).getTime(),
    checks: parts.map((p) => p.checkId),
    objects: parts.reduce((n, p) => n + p.objects, 0),
    findings,
    rules: parts.flatMap((p) => p.rules.map((r) => ({ ...r, checkId: p.checkId }))),
    unavailable: [...new Set(parts.flatMap((p) => p.unavailable))],
    limitations: [...new Set([
      ...failed.map((c) => `${CHECK_NAMES[c.checkId]} did not finish, so its results are not included. ${c.error}`),
      ...parts.flatMap((p) => p.limitations),
    ])],
    snapshot: (parts.find((p) => p.snapshot) || {}).snapshot || null,
    comparison: null,
  };

  // Side-by-side Data Center comparisons are stored per check, next to the latest scan.
  const comparisons = await Promise.all(meta.checks.map((c) => kvs.get(partialCmpKey(scanId, c))));
  const counts = {};
  await Promise.all(CHECK_IDS.map(async (c) => {
    const value = comparisons[meta.checks.indexOf(c)];
    if (meta.checks.includes(c) && value) {
      counts[c] = value.counts;
      await kvs.set(latestCmpKey(c), { ...value, scanId });
    } else {
      await kvs.delete(latestCmpKey(c));
    }
  }));
  if (Object.keys(counts).length) scan.comparison = counts;

  // Compared with the previous scan: problems no longer found are resolved, and resolved ones found again reopen.
  const [previous, edits] = await Promise.all([kvs.get(KEY_LATEST), kvs.get(KEY_EDITS)]);
  const tracked = trackResolution(scan, previous, parts, edits || {});
  const stored = fitForStorage(tracked.scan);
  await kvs.set(KEY_LATEST, stored);
  if (tracked.changed) await kvs.set(KEY_EDITS, tracked.edits);
  await cleanupScan(scanId, meta);
  return stored;
});

/** How a finding reopens: In Progress while its Jira issue is being worked on or is Done, else Open. */
const reopenStatus = (edit) => (edit && edit.jiraStatus && ['indeterminate', 'done'].includes(edit.jiraStatus.category) ? 'In Progress' : 'Open');

/**
 * Compares a finished scan with the previous one.
 * - A finding of a check that ran in full and no longer finds the problem is Resolved, and kept in
 *   `scan.resolved` (with its evidence from when it was last found).
 * - A finding a re-check already resolved stays resolved, even when its check did not run this time.
 * - A resolved finding that is found again is reopened.
 * A check that hit its time limit, or could not read an area it read before, proves nothing, and
 * a Data Center comparison finding needs a scan that compared a snapshot.
 */
function trackResolution(scan, previous, parts, edits) {
  const at = scan.finishedAt;
  const before = new Set((previous && previous.unavailable) || []);
  const complete = new Set(parts
    .filter((p) => !p.limitations.some((l) => /time limit/i.test(l)) && p.unavailable.every((a) => before.has(a)))
    .map((p) => p.checkId));
  const compared = new Set(parts.filter((p) => p.snapshot).map((p) => p.checkId));
  const found = new Set(scan.findings.map((f) => f.id));
  const next = { ...edits };
  let changed = false;
  const set = (id, patch) => { next[id] = { ...(next[id] || {}), ...patch, updatedAt: at }; changed = true; };

  const resolvedNow = [];
  for (const f of (previous && previous.findings) || []) {
    if (found.has(f.id)) continue;
    const e = edits[f.id] || {};
    const check = checkOfFinding(f.id);
    const shown = { ...f, lastDetectedAt: previous.finishedAt };
    if (e.validated && e.status === 'Resolved') {
      resolvedNow.push({ ...shown, resolvedAt: e.lastRecheck || at, resolvedIn: scan.id });
    } else if (complete.has(check) && (f.source !== 'snapshot' || compared.has(check))) {
      resolvedNow.push({ ...shown, resolvedAt: at, resolvedIn: scan.id });
      set(f.id, { status: 'Resolved', validated: true, statusChange: { by: 'scan', at, scanId: scan.id } });
    }
  }
  const kept = ((previous && previous.resolved) || []).filter((f) => !found.has(f.id) && !resolvedNow.some((r) => r.id === f.id));

  const reopened = [];
  for (const f of scan.findings) {
    const e = edits[f.id];
    if (!e || !(e.validated || e.status === 'Resolved')) continue;
    if (e.status === 'Resolved') {
      reopened.push(f.id);
      set(f.id, { validated: false, status: reopenStatus(e), statusChange: { by: 'scan', at, scanId: scan.id, reopened: true } });
    } else {
      set(f.id, { validated: false });
    }
  }
  return {
    scan: {
      ...scan,
      resolved: [...resolvedNow, ...kept].slice(0, MAX_RESOLVED),
      changes: { resolved: resolvedNow.map((f) => f.id), reopened },
    },
    edits: next,
    changed,
  };
}

/** Forge storage allows about 240 KB per value: evidence lists are shortened if a scan is larger. */
function fitForStorage(scan) {
  if (JSON.stringify(scan).length <= 200000) return scan;
  const short = (list) => (list || []).map((f) => ({ ...f, evidence: f.evidence.slice(0, 5), objects: (f.objects || []).slice(0, 10) }));
  const value = { ...scan, findings: short(scan.findings), resolved: short(scan.resolved) };
  if (JSON.stringify(value).length <= 200000) return value;
  // Resolved findings are kept without their AI explanations, then fewer of them.
  const lean = { ...value, resolved: value.resolved.map((f) => ({ ...f, ai: undefined })) };
  return JSON.stringify(lean).length <= 200000 ? lean : { ...lean, resolved: lean.resolved.slice(0, 20) };
}

/** Deletes a scan's temporary keys and takes it off the open and active lists. */
async function cleanupScan(scanId, meta) {
  const [active, open] = await Promise.all([kvs.get(KEY_ACTIVE), kvs.get(KEY_OPEN)]);
  const stillOpen = (open || []).filter((o) => o.scanId !== scanId);
  await Promise.all([
    open && stillOpen.length !== open.length ? (stillOpen.length ? kvs.set(KEY_OPEN, stillOpen) : kvs.delete(KEY_OPEN)) : null,
    kvs.delete(`scan:${scanId}:meta`),
    ...meta.checks.map((c) => kvs.delete(partialKey(scanId, c))),
    ...meta.checks.map((c) => kvs.delete(partialCmpKey(scanId, c))),
    ...meta.checks.map((c) => kvs.delete(statusKey(scanId, c))),
    ...(active && active.scanId === scanId ? [kvs.delete(KEY_ACTIVE)] : []),
  ]);
}

// ---------- connection ----------

/**
 * Disconnects CloudFix from the site: it stops reading Jira, and everything it stored is removed
 * (the last scan, finding statuses, owners and issue links, comparisons and the Data Center snapshot).
 * Nothing in Jira changes. The app stays installed; connectSite turns it on again.
 */
define('disconnectSite', async (_p, context) => {
  const active = await kvs.get(KEY_ACTIVE);
  if (active) {
    const meta = await kvs.get(`scan:${active.scanId}:meta`);
    if (meta && !(await scanStatus(active.scanId, meta)).done) throw new UserError('A health scan is running. Disconnect after it finishes.');
  }
  const open = (await kvs.get(KEY_OPEN)) || [];
  await Promise.all(open.map((o) => cleanupScan(o.scanId, o)));
  if (active) await cleanupScan(active.scanId, active);
  await Promise.all([
    kvs.delete(KEY_ACTIVE), kvs.delete(KEY_OPEN), kvs.delete(KEY_LATEST), kvs.delete(KEY_EDITS),
    ...CHECK_IDS.map((c) => kvs.delete(latestCmpKey(c))),
    removeSnapshot(),
  ]);
  const connection = { disconnected: true, at: new Date().toISOString(), by: await currentUser(context.accountId) };
  await kvs.set(KEY_CONNECTION, connection);
  return { connection };
}, { whileDisconnected: true });

/** Connects CloudFix again after a disconnect, once Jira Cloud answers. */
define('connectSite', async () => {
  const started = Date.now();
  const site = await siteInfo();
  await kvs.delete(KEY_CONNECTION);
  return { connection: null, site, verifiedAt: new Date().toISOString(), latencyMs: Date.now() - started };
}, { whileDisconnected: true });

// ---------- AI analysis (Forge LLM) ----------

const AI_BATCH = 6;

/** Saves the latest scan, shortening evidence if it would exceed Forge storage's ~240 KB value limit. */
async function saveLatest(scan) {
  await kvs.set(KEY_LATEST, fitForStorage(scan));
}

/**
 * Adds AI explanations to the next batch of findings in the latest scan that do not have one.
 * The UI calls this repeatedly until `remaining` is 0. Each call stays well inside the time limit.
 */
define('explainFindings', async ({ scanId }) => {
  const scan = await kvs.get(KEY_LATEST);
  if (!scan || scan.id !== scanId) throw new UserError('This scan is no longer the latest scan.');
  const pending = scan.findings.filter((f) => !f.ai);
  if (pending.length === 0) return { explained: 0, remaining: 0 };
  const batch = pending.slice(0, AI_BATCH);
  const answers = await explainFindings(batch);
  // Findings the model skipped are marked so the loop always finishes.
  const updated = {
    ...scan,
    findings: scan.findings.map((f) => (batch.some((b) => b.id === f.id)
      ? { ...f, ai: answers[f.id] || { unavailable: true } }
      : f)),
  };
  await saveLatest(updated);
  return { explained: Object.keys(answers).length, remaining: pending.length - batch.length };
});

/** Writes the AI explanation of one finding again (the Regenerate button). */
define('explainFinding', async ({ findingId }) => {
  const scan = await kvs.get(KEY_LATEST);
  const finding = scan && scan.findings.find((f) => f.id === findingId);
  if (!finding) throw new UserError('This finding is not in the latest scan.');
  const answers = await explainFindings([finding]);
  const ai = answers[finding.id];
  if (!ai) throw new UserError('Forge LLM did not return an explanation for this finding. Try again.');
  await saveLatest({ ...scan, findings: scan.findings.map((f) => (f.id === finding.id ? { ...f, ai } : f)) });
  return { ai };
});

define('summarizeScan', async ({ scanId }) => {
  const scan = await kvs.get(KEY_LATEST);
  if (!scan || scan.id !== scanId) throw new UserError('This scan is no longer the latest scan.');
  if (scan.findings.length === 0) return { scan };
  const aiSummary = await summarizeScan(scan);
  const updated = { ...scan, aiSummary };
  await saveLatest(updated);
  return { scan: updated };
});

// ---------- findings ----------

async function updateEdits(findingId, patch) {
  const edits = (await kvs.get(KEY_EDITS)) || {};
  edits[findingId] = { ...(edits[findingId] || {}), ...patch, updatedAt: new Date().toISOString() };
  await kvs.set(KEY_EDITS, edits);
  return edits[findingId];
}

async function findFinding(findingId) {
  const scan = await kvs.get(KEY_LATEST);
  const finding = scan && scan.findings.find((f) => f.id === findingId);
  if (!finding) throw new UserError('This finding is not in the latest scan.');
  return finding;
}

define('updateFinding', async ({ findingId, patch }) => {
  await findFinding(findingId);
  const clean = {};
  const edits = (await kvs.get(KEY_EDITS)) || {};
  if (patch && 'status' in patch) {
    if (!STATUSES.includes(patch.status)) throw new UserError('Invalid status.');
    if (patch.status === 'Resolved' && !(edits[findingId] && edits[findingId].validated)) {
      throw new UserError('Re-run the check for this finding before marking it Resolved.');
    }
    clean.status = patch.status;
    clean.statusChange = { by: 'user', at: new Date().toISOString() };
  }
  if (patch && 'owner' in patch) {
    if (patch.owner !== null && (typeof patch.owner !== 'object' || typeof patch.owner.accountId !== 'string')) {
      throw new UserError('Invalid owner.');
    }
    clean.owner = patch.owner ? { accountId: patch.owner.accountId, displayName: String(patch.owner.displayName || '') } : null;
  }
  return { edit: await updateEdits(findingId, clean) };
});

define('getComparison', async ({ checkId }) => {
  validCheck(checkId);
  return { comparison: (await kvs.get(latestCmpKey(checkId))) || null };
});

/**
 * Runs a finding's check again. When the problem is no longer found the finding is Resolved;
 * a Resolved finding that is still found is reopened.
 */
define('recheckFinding', async ({ findingId }) => {
  const finding = await findFinding(findingId);
  const checkId = checkOfFinding(findingId);
  const started = Date.now();
  const snapshot = await loadSnapshot(categoriesFor(checkId));
  if (finding.source === 'snapshot' && !snapshot) {
    throw new UserError('This finding comes from the Data Center comparison. Upload a Data Center snapshot again to re-check it.');
  }
  const result = await CHECKS[checkId]({ deadline: deadlineFrom(started, RESOLVER_BUDGET_MS), snapshot });
  const still = result.findings.find((f) => f.id === findingId);
  // If the check could not read everything in time, a missing finding does not prove the fix.
  const incomplete = !still && result.limitations.some((l) => /time limit/i.test(l));
  const validated = !still && !incomplete;
  const at = new Date().toISOString();
  const before = ((await kvs.get(KEY_EDITS)) || {})[findingId] || {};
  const current = before.status || finding.status || 'Open';
  const patch = { validated, lastRecheck: at };
  if (validated && current !== 'Resolved') {
    Object.assign(patch, { status: 'Resolved', statusChange: { by: 'recheck', at } });
  } else if (still && current === 'Resolved') {
    Object.assign(patch, { status: reopenStatus(before), statusChange: { by: 'recheck', at, reopened: true } });
  }
  const edit = await updateEdits(findingId, patch);
  return {
    stillDetected: Boolean(still), inconclusive: incomplete, detections: still ? still.detections : 0, previous: finding.detections, edit,
  };
});

define('getUsers', async () => {
  const users = await jira(route`/rest/api/3/users/search?maxResults=200`);
  return {
    users: (users || [])
      .filter((u) => u.accountType === 'atlassian' && u.active)
      .map((u) => ({ accountId: u.accountId, displayName: u.displayName }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
  };
});

// ---------- Jira issues linked to findings ----------

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,19}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/;
const validProjectKey = (key) => {
  if (typeof key !== 'string' || !PROJECT_KEY.test(key)) throw new UserError('Choose a project.');
  return key;
};

/**
 * Runs a Jira request as the signed-in user, so Jira applies their permissions.
 * Falls back to the app when Forge has no user token for this call.
 */
async function asUserOrApp(request) {
  try {
    return await request(true);
  } catch (e) {
    if (!isMissingUserToken(e)) throw e;
    return request(false);
  }
}

const ISSUE_FIELDS = ['summary', 'issuetype', 'assignee', 'status', 'priority'];
function issueSummary(issue, baseUrl) {
  const f = issue.fields || {};
  return {
    key: issue.key,
    summary: f.summary || '',
    issueType: f.issuetype ? f.issuetype.name : '',
    status: f.status ? f.status.name : '',
    statusCategory: f.status && f.status.statusCategory ? f.status.statusCategory.key : '',
    assignee: f.assignee ? f.assignee.displayName : null,
    assigneeId: f.assignee && f.assignee.accountId ? f.assignee.accountId : null,
    priority: f.priority ? f.priority.name : null,
    url: `${baseUrl}/browse/${issue.key}`,
  };
}

/**
 * The change a linked Jira issue makes to its finding, or null when there is none.
 * The status follows the issue when the issue's status category changes (To Do → Open,
 * In Progress → In Progress), so a status set here by hand stays until the issue moves.
 * Resolved and Accepted Risk stay: a finding is resolved only when a check no longer finds the
 * problem, and an accepted risk is a decision. A Done issue resolves a finding only if a re-check
 * already confirmed the fix; otherwise the finding is In Progress until a re-check or scan does.
 */
function followJira(edit, issue, at) {
  const e = edit || {};
  const category = issue && issue.statusCategory;
  if (!category || !e.jira || e.jira.key !== issue.key) return null;
  const seen = e.jiraStatus && e.jiraStatus.key === issue.key ? e.jiraStatus : null;
  // The owner follows the issue's assignee: when the issue is first linked (if it is assigned),
  // and whenever the assignee changes in Jira. An owner set here stays until Jira's assignee moves.
  const assigneeId = issue.assigneeId || null;
  const seenAssignee = seen && 'assigneeId' in seen ? seen.assigneeId : undefined;
  const assigneeMoved = seenAssignee === undefined ? Boolean(assigneeId) : seenAssignee !== assigneeId;
  if (seen && seen.category === category && seen.name === issue.status && !assigneeMoved) return null;
  const patch = { jiraStatus: { key: issue.key, name: issue.status, category, assigneeId, at } };
  if (assigneeMoved && (e.owner ? e.owner.accountId : null) !== assigneeId) {
    patch.owner = assigneeId ? { accountId: assigneeId, displayName: String(issue.assignee || '') } : null;
  }
  if (seen && seen.category === category) return patch;
  const current = e.status || 'Open';
  if (current === 'Resolved' || current === 'Accepted Risk') return patch;
  // A newly linked issue that is still To Do does not move a finding back to Open.
  if (!seen && category === 'new') return patch;
  const next = category === 'done' && e.validated ? 'Resolved' : STATUS_FOR_CATEGORY[category];
  if (next && next !== current) {
    patch.status = next;
    patch.statusChange = { by: 'jira', key: issue.key, jiraStatus: issue.status, at };
  }
  return patch;
}

/** Saves an issue link on a finding, with the status the issue gives it. */
async function saveLink(findingId, jiraIssue, issue) {
  const edits = (await kvs.get(KEY_EDITS)) || {};
  const linked = { ...(edits[findingId] || {}), jira: jiraIssue, jiraStatus: null };
  const follow = issue ? followJira(linked, issue, new Date().toISOString()) : null;
  return updateEdits(findingId, { jira: jiraIssue, jiraStatus: null, ...(follow || {}) });
}

define('getProjects', async () => {
  const res = await asUserOrApp((asUser) => jira(route`/rest/api/3/project/search?maxResults=100&orderBy=key&action=create`, { asUser }));
  return { projects: (res.values || []).map((p) => ({ key: p.key, name: p.name })) };
});

/** Create-screen fields of an issue type, keyed by field ID. */
async function createFields(projectKey, issueTypeId, asUser) {
  const res = await jira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${issueTypeId}?maxResults=200`, { asUser });
  return new Map(((res && (res.fields || res.values)) || []).map((f) => [f.fieldId || f.key, f]));
}

// Fields CloudFix fills in itself, so they are not reported as "also required".
const FILLED_FIELDS = new Set(['project', 'issuetype', 'summary', 'description', 'reporter', 'priority', 'assignee', 'labels']);

const ACCOUNT_ID = /^[\w:-]{1,128}$/;
const assignableHumans = (users) => (users || []).filter((u) => u && u.accountType === 'atlassian' && u.active !== false)
  .map((u) => ({ accountId: u.accountId, displayName: u.displayName }));

/**
 * What the Create Jira issue form needs for a project: its issue types, and for the chosen type
 * the priorities, assignable people and any other required fields the form cannot fill in.
 * `preferAccountId` (the finding's owner) is looked up on its own when it is not in the first
 * page of assignable people, so the form can preselect them whenever Jira allows it.
 */
define('getIssueFormOptions', async ({ projectKey, issueTypeId, preferAccountId }) => {
  validProjectKey(projectKey);
  const prefer = typeof preferAccountId === 'string' && ACCOUNT_ID.test(preferAccountId) ? preferAccountId : null;
  return asUserOrApp(async (asUser) => {
    const meta = await jira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=100`, { asUser });
    const issueTypes = ((meta && (meta.issueTypes || meta.values)) || [])
      .filter((t) => !t.subtask)
      .map((t) => ({ id: String(t.id), name: t.name }));
    if (!issueTypes.length) throw new UserError(`You cannot create issues in ${projectKey}.`);
    const type = issueTypes.find((t) => t.id === String(issueTypeId))
      || issueTypes.find((t) => /^task$/i.test(t.name)) || issueTypes[0];
    const fields = await createFields(projectKey, type.id, asUser);
    const priority = fields.get('priority');
    let assignees = null;
    if (fields.has('assignee')) {
      assignees = assignableHumans(await safely(() => jira(route`/rest/api/3/user/assignable/search?project=${projectKey}&maxResults=100`, { asUser })));
      if (prefer && !assignees.some((u) => u.accountId === prefer)) {
        const found = assignableHumans(await safely(() => jira(route`/rest/api/3/user/assignable/search?project=${projectKey}&accountId=${prefer}`, { asUser })))
          .find((u) => u.accountId === prefer);
        if (found) assignees.unshift(found);
      }
    }
    return {
      issueTypes,
      issueTypeId: type.id,
      priorities: priority ? (priority.allowedValues || []).map((p) => ({ id: String(p.id), name: p.name })) : [],
      defaultPriorityId: priority && priority.defaultValue ? String(priority.defaultValue.id) : null,
      assignees,
      otherRequired: [...fields.values()]
        .filter((f) => f.required && !f.hasDefaultValue && !FILLED_FIELDS.has(f.fieldId || f.key))
        .map((f) => f.name),
    };
  });
});

/** Plain text (as typed in the form) as an Atlassian Document Format document. */
function textToAdf(text) {
  const paragraphs = String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return {
    type: 'doc',
    version: 1,
    content: paragraphs.map((p) => ({
      type: 'paragraph',
      content: p.split('\n').flatMap((line, i) => [
        ...(i ? [{ type: 'hardBreak' }] : []),
        ...(line ? [{ type: 'text', text: line }] : []),
      ]),
    })),
  };
}

define('createJiraIssue', async ({
  findingId, projectKey, issueTypeId, summary, description, priorityId, assigneeId,
}, context) => {
  validProjectKey(projectKey);
  const finding = await findFinding(findingId);
  const title = String(summary || `[CloudFix ${finding.id}] ${finding.title}`).trim().slice(0, 250);
  if (!title) throw new UserError('Enter a summary.');
  const text = String(description || '').slice(0, 30000);
  if (priorityId !== undefined && priorityId !== null && !/^\d{1,10}$/.test(String(priorityId))) throw new UserError('Invalid priority.');
  if (assigneeId && !ACCOUNT_ID.test(String(assigneeId))) throw new UserError('Invalid assignee.');

  const create = async (asUser) => {
    const meta = await jira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=100`, { asUser });
    const types = ((meta && (meta.issueTypes || meta.values)) || []).filter((t) => !t.subtask);
    const type = types.find((t) => String(t.id) === String(issueTypeId))
      || (!issueTypeId && (types.find((t) => /^task$/i.test(t.name)) || types[0]));
    if (!type) throw new UserError(`That issue type cannot be created in ${projectKey}.`);
    // Only fields on the create screen can be set; the others are left out.
    const onScreen = await createFields(projectKey, type.id, asUser);
    const fields = { project: { key: projectKey }, issuetype: { id: String(type.id) }, summary: title };
    if (onScreen.has('description') && text.trim()) fields.description = textToAdf(text);
    if (onScreen.has('labels')) fields.labels = ['cloudfix'];
    if (onScreen.has('priority') && priorityId) fields.priority = { id: String(priorityId) };
    if (onScreen.has('assignee') && assigneeId) fields.assignee = { id: String(assigneeId) };
    if (!asUser && onScreen.has('reporter') && context.accountId) fields.reporter = { id: context.accountId };
    const created = await jira(route`/rest/api/3/issue`, { method: 'POST', asUser, body: { fields } });
    // Read back as Jira has it (assignee, status, priority), so the linked issue shows at once.
    const read = created && created.key
      ? await safely(() => jira(route`/rest/api/3/issue/${created.key}?fields=${ISSUE_FIELDS.join(',')}`, { asUser }))
      : null;
    return { created, read };
  };

  // Created as the user, so Jira applies their permissions and shows them as the reporter.
  const { created, read } = await asUserOrApp(create);
  const site = await siteInfo();
  const issue = read ? issueSummary(read, site.baseUrl) : null;
  const jiraIssue = { key: created.key, url: `${site.baseUrl}/browse/${created.key}`, summary: (issue && issue.summary) || title };
  const edit = await saveLink(findingId, jiraIssue, issue);
  return { jira: jiraIssue, issue, edit };
});

/** Issues to offer in the Link existing Jira issue dialog: by key, by text, or recently updated. */
define('searchJiraIssues', async ({ query }) => {
  const q = String(query || '').trim().slice(0, 100);
  const site = await siteInfo();
  return asUserOrApp(async (asUser) => {
    if (ISSUE_KEY.test(q.toUpperCase())) {
      const issue = await safely(() => jira(route`/rest/api/3/issue/${q.toUpperCase()}?fields=${ISSUE_FIELDS.join(',')}`, { asUser }));
      return { issues: issue ? [issueSummary(issue, site.baseUrl)] : [] };
    }
    const escaped = q.replace(/[\\"]/g, (c) => `\\${c}`).replace(/[^\w\s\-.\\"']/g, ' ').trim();
    const jql = escaped
      ? `text ~ "${escaped}*" ORDER BY updated DESC`
      : 'updated >= -30d ORDER BY updated DESC';
    const res = await jira(route`/rest/api/3/search/jql`, {
      method: 'POST', asUser, body: { jql, maxResults: 8, fields: ISSUE_FIELDS },
    });
    return { issues: ((res && res.issues) || []).map((i) => issueSummary(i, site.baseUrl)) };
  });
});

define('linkJiraIssue', async ({ findingId, issueKey }) => {
  await findFinding(findingId);
  const key = String(issueKey || '').trim().toUpperCase();
  if (!ISSUE_KEY.test(key)) throw new UserError('Enter an issue key such as ITSD-482.');
  const site = await siteInfo();
  let issue;
  try {
    issue = await asUserOrApp((asUser) => jira(route`/rest/api/3/issue/${key}?fields=${ISSUE_FIELDS.join(',')}`, { asUser }));
  } catch (e) {
    if (e && (e.status === 404 || e.status === 403)) throw new UserError(`${key} was not found, or you do not have permission to see it.`);
    throw e;
  }
  const s = issueSummary(issue, site.baseUrl);
  const jiraIssue = { key: s.key, url: s.url, summary: s.summary };
  return { jira: jiraIssue, issue: s, edit: await saveLink(findingId, jiraIssue, s) };
});

const readIssue = (key) => asUserOrApp((asUser) => jira(route`/rest/api/3/issue/${key}?fields=${ISSUE_FIELDS.join(',')}`, { asUser }));

/**
 * The linked issue as it is now in Jira (status and assignee change there). With `findingId`,
 * the finding's status follows the issue, and the changed finding is returned as `edit`.
 */
define('getJiraIssue', async ({ issueKey, findingId }) => {
  const key = String(issueKey || '').trim().toUpperCase();
  if (!ISSUE_KEY.test(key)) throw new UserError('Invalid issue key.');
  const site = await siteInfo();
  let issue;
  try {
    issue = issueSummary(await readIssue(key), site.baseUrl);
  } catch (e) {
    if (e && (e.status === 404 || e.status === 403)) return { issue: null, missing: true };
    throw e;
  }
  if (typeof findingId !== 'string') return { issue };
  const follow = followJira(((await kvs.get(KEY_EDITS)) || {})[findingId], issue, new Date().toISOString());
  return follow ? { issue, edit: await updateEdits(findingId, follow) } : { issue };
});

// Linked issues read per sync, ten at a time, within the resolver's time limit.
const SYNC_MAX_ISSUES = 100;
const SYNC_BUDGET_MS = 15000;

/**
 * Reads the Jira issues linked to the latest scan's findings, and moves each finding's status
 * with its issue (see followJira). Returns the findings that changed, and which of them moved.
 */
define('syncJiraIssues', async () => {
  const [scan, edits] = await Promise.all([kvs.get(KEY_LATEST), kvs.get(KEY_EDITS)]);
  const known = new Set([...((scan && scan.findings) || []), ...((scan && scan.resolved) || [])].map((f) => f.id));
  const keys = [...new Set(Object.entries(edits || {})
    .filter(([id, e]) => known.has(id) && e && e.jira && ISSUE_KEY.test(e.jira.key))
    .map(([, e]) => e.jira.key))].slice(0, SYNC_MAX_ISSUES);
  if (!keys.length) return { edits: {}, moved: [], read: 0 };
  const site = await siteInfo();
  const issues = {};
  const started = Date.now();
  for (let i = 0; i < keys.length && Date.now() - started < SYNC_BUDGET_MS; i += 10) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(keys.slice(i, i + 10).map(async (key) => {
      // An issue that cannot be read now is left as it was, and read again at the next sync.
      const issue = await safely(() => readIssue(key));
      if (issue) issues[key] = issueSummary(issue, site.baseUrl);
    }));
  }
  const at = new Date().toISOString();
  const latest = (await kvs.get(KEY_EDITS)) || {};
  const changed = {};
  const moved = [];
  Object.entries(latest).forEach(([id, e]) => {
    if (!known.has(id) || !e || !e.jira) return;
    const follow = followJira(e, issues[e.jira.key], at);
    if (!follow) return;
    latest[id] = { ...e, ...follow, updatedAt: at };
    changed[id] = latest[id];
    if (follow.status) moved.push(id);
  });
  if (Object.keys(changed).length) await kvs.set(KEY_EDITS, latest);
  return { edits: changed, moved, read: Object.keys(issues).length };
});

define('unlinkJiraIssue', async ({ findingId }) => {
  await findFinding(findingId);
  return { edit: await updateEdits(findingId, { jira: null, jiraStatus: null }) };
});

// ---------- Data Center snapshot ----------
// The browser unzips and checks the snapshot, then sends it in chunks:
// snapshotBegin → snapshotPut (one call per chunk) → snapshotCommit.

define('getSnapshot', async () => ({ snapshot: await getActiveSnapshot() }));

define('snapshotBegin', async (payload) => beginSnapshot(payload));

define('snapshotPut', async (payload) => putChunk(payload));

define('snapshotCommit', async (payload, context) => ({
  snapshot: await commitSnapshot(payload, await currentUser(context.accountId)),
}));

define('snapshotRemove', async () => removeSnapshot());

// One page of Cloud data for a test snapshot (see testSnapshot.js).
define('testSnapshotPage', async (payload) => testSnapshotPage(payload));

export const handler = resolver.getDefinitions();
