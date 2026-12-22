// Rule-based priority, out of 100: severity (40) + projects affected (30) + objects affected (20)
// + evidence confidence (10).
export const SEVERITY_POINTS = { Critical: 40, High: 30, Medium: 20, Low: 10 };

const MAX_EVIDENCE = 12;
const MAX_OBJECTS = 25;

/** The four parts of a finding's priority score. */
export function priorityOf({
  severity, projects = [], detections = 1, limitation = null, source = 'cloud',
}) {
  return {
    severity: SEVERITY_POINTS[severity],
    // Site-wide objects (groups, statuses, fields) are not tied to a project: they count as half reach.
    reach: projects.length ? Math.min(30, 12 + 6 * projects.length) : 15,
    breadth: Math.min(20, Math.round(Math.log2(detections + 1) * 6)),
    confidence: limitation ? 6 : source === 'snapshot' ? 8 : 10,
  };
}

/**
 * Pages of Jira Cloud administration where an affected object can be opened, relative to the site URL.
 * Objects missing from Cloud link to the page where they can be created.
 */
const enc = encodeURIComponent;
export const adminPath = {
  workflow: (name) => `/secure/admin/workflows/ViewWorkflowSteps.jspa?workflowMode=live&workflowName=${enc(name)}`,
  workflows: () => '/secure/admin/workflows/ListWorkflows.jspa',
  statuses: () => '/secure/admin/ViewStatuses.jspa',
  field: (id) => {
    const n = String(id || '').match(/^customfield_(\d+)$/);
    return n ? `/secure/admin/ConfigureCustomField!default.jspa?customFieldId=${n[1]}` : '/secure/admin/ViewCustomFields.jspa';
  },
  fields: () => '/secure/admin/ViewCustomFields.jspa',
  screen: (id) => `/secure/admin/ConfigureFieldScreen.jspa?id=${enc(id)}`,
  filter: (id) => `/issues/?filter=${enc(id)}`,
  dashboard: (id) => `/jira/dashboards/${enc(id)}`,
  scheme: (id) => `/secure/admin/EditPermissions!default.jspa?schemeId=${enc(id)}`,
  schemes: () => '/secure/admin/ViewPermissionSchemes.jspa',
  project: (key) => `/plugins/servlet/project-config/${enc(key)}/summary`,
};

/**
 * Collapses a list of detections into the configuration objects they affect.
 * `toObject` returns { kind, name, path?, missing?, detail?, unit? }; with `unit` the detail
 * becomes a count of the detections on that object ("3 transitions").
 */
export function uniqueObjects(items, toObject) {
  const seen = new Map();
  items.forEach((item) => {
    const o = toObject(item);
    if (!o || !o.name) return;
    const key = `${o.kind}:${o.name}`;
    if (!seen.has(key)) seen.set(key, { ...o, count: 0 });
    seen.get(key).count += 1;
  });
  return [...seen.values()].map(({ unit, count, ...o }) => {
    const parts = [o.detail, unit ? plural(count, unit) : null].filter(Boolean);
    return { ...o, name: String(o.name), ...(parts.length ? { detail: parts.join(' · ') } : {}) };
  });
}

/** Short stable hash, so a finding keeps the same ID across scans. */
export function shortHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).toUpperCase().padStart(6, '0').slice(-6);
}

/** Lower-cases a name and strips the "(migrated)" suffix that migrations add to duplicates. */
export function normalizeName(name) {
  return String(name || '')
    .replace(/\s*\(migrated(\s*\d+)?\)\s*$/i, '')
    .trim()
    .toLowerCase();
}

export const isMigratedName = (name) => /\(migrated(\s*\d+)?\)\s*$/i.test(String(name || ''));

export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** The ID a finding gets for a given key, so comparison rows can point to it before it is built. */
export const findingId = (prefix, key) => `${prefix}-${shortHash(key)}`;

/**
 * Builds a finding. The rule-based score (see priorityOf) adds up severity, the projects and
 * objects affected, and how complete the evidence is.
 * `source` is 'cloud' for checks of the Cloud configuration alone and
 * 'snapshot' for differences found by comparing with the Data Center snapshot.
 * `objects` lists the configuration objects affected (see uniqueObjects) and `result`
 * says in a few words what the check found in Cloud.
 */
export function makeFinding({
  prefix, key, title, severity, category, type, projects = [], scope, detections,
  impact, evidence, limitation = null, recommendation, explanation, source = 'cloud',
  objects = [], result = null,
}) {
  const shownEvidence = evidence.slice(0, MAX_EVIDENCE);
  if (evidence.length > MAX_EVIDENCE) shownEvidence.push(`…and ${evidence.length - MAX_EVIDENCE} more.`);
  const uniqueProjects = [...new Set(projects)].sort();
  const priority = priorityOf({
    severity, projects: uniqueProjects, detections, limitation, source,
  });
  return {
    id: findingId(prefix, key),
    title,
    severity,
    category,
    type,
    source,
    projects: uniqueProjects,
    scope,
    detections,
    score: priority.severity + priority.reach + priority.breadth + priority.confidence,
    priority,
    status: 'Open',
    impact,
    evidence: shownEvidence,
    objects: objects.slice(0, MAX_OBJECTS),
    objectCount: objects.length,
    result: result || type,
    limitation,
    recommendation,
    explanation,
  };
}

// ---------- Data Center comparison ----------

const MAX_DIFF_ROWS = 250;
const MAX_MATCHED_ROWS = 80;
const MAX_ROWS_CHARS = 150000; // the rows are stored in one Forge storage value

/**
 * Collects the side-by-side rows shown on the Configuration page.
 * Every row is counted; the stored list keeps the differences first and a sample of matches.
 * A row: { area, item, dc, cloud, status, note?, findingId? }.
 */
export function comparison() {
  const counts = { Matched: 0, Mismatched: 0, Missing: 0, Unavailable: 0 };
  const diffs = [];
  const matched = [];
  return {
    add(row) {
      counts[row.status] += 1;
      (row.status === 'Matched' ? matched : diffs).push(row);
    },
    result(snapshotId) {
      const candidates = [...diffs.slice(0, MAX_DIFF_ROWS), ...matched.slice(0, MAX_MATCHED_ROWS)];
      const rows = [];
      let size = 0;
      for (const row of candidates) {
        size += JSON.stringify(row).length + 1;
        if (size > MAX_ROWS_CHARS) break;
        rows.push(row);
      }
      return { snapshotId, counts, rows, truncated: rows.length < diffs.length + matched.length };
    },
  };
}

/** Maps Data Center (new / indeterminate / done) and Cloud (TODO / IN_PROGRESS / DONE) status categories to one key. */
export function statusCategoryKey(value) {
  const v = String((value && typeof value === 'object' ? (value.key || value.name) : value) || '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!v) return '';
  if (['new', 'todo', 'open'].includes(v)) return 'To Do';
  if (['indeterminate', 'inprogress'].includes(v)) return 'In Progress';
  if (['done', 'complete', 'completed'].includes(v)) return 'Done';
  return '';
}

/** Rule row used when a snapshot is uploaded but lacks the category a comparison needs. */
export const snapshotLacks = (snapshot, name) => Boolean(snapshot) && !snapshot.has(name);

/** A row on the Configuration page: one rule, how many objects it checked and how many failed. */
export function makeRule(area, rule, checked, failed, findingIds = [], unavailable = false) {
  return { area, rule, checked, failed, findingIds, unavailable };
}

/** Describes an area the scan could not read, for the "Unavailable data" list. */
export function unavailableArea(area, error) {
  const status = error && error.status;
  const reason = status === 403 || status === 401
    ? 'the app does not have permission to read it'
    : status === 404 ? 'the API is not available on this site'
      : 'the request failed';
  return `${area} (${reason})`;
}

export const deadlineFrom = (start, ms = 20000) => start + ms;
