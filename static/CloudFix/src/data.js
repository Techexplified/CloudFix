// Definitions and calculations shared by the CloudFix screens.
// Live data (scan results, inventory, users) comes from the resolvers in /src.

export const SEVERITIES = ['Critical', 'High', 'Medium', 'Low'];

// Penalty per unique finding used by the migration health score.
export const SEVERITY_WEIGHT = { Critical: 6, High: 3, Medium: 1.5, Low: 0.5 };

export const STATUSES = ['Open', 'In Progress', 'Resolved', 'Accepted Risk'];

// The four parts of a finding's rule-based priority (see src/checks/common.js priorityOf).
export const PRIORITY_PARTS = [
  { key: 'severity', label: 'Severity', max: 40 },
  { key: 'reach', label: 'Projects affected', max: 30 },
  { key: 'breadth', label: 'Objects affected', max: 20 },
  { key: 'confidence', label: 'Evidence confidence', max: 10 },
];

// Kinds of affected configuration objects.
export const OBJECT_KINDS = {
  WF: 'Workflow',
  ST: 'Status',
  CF: 'Custom field',
  SC: 'Screen',
  FL: 'Filter',
  DB: 'Dashboard',
  PS: 'Permission scheme',
  GR: 'Group',
  PR: 'Project',
};

/** The check a finding belongs to, from its ID prefix. */
export const checkOfFinding = (id) => ({ CFG: 'config', JQL: 'jql', WF: 'workflow', PRM: 'permission' }[String(id).split('-')[0]] || 'config');

// The four diagnostic checks. `scope` describes what each check reads, from the live inventory.
export const CHECKS = [
  {
    id: 'config',
    name: 'Configuration Reconciliation',
    category: 'Configuration reconciliation',
    description: 'Check custom fields, select options, create screens and required fields; find duplicates left by the migration',
    scope: (inv) => [count(inv.customFields, 'custom field'), count(inv.screens, 'screen')].filter(Boolean).join(' · '),
  },
  {
    id: 'jql',
    name: 'JQL & Filter Validation',
    category: 'JQL & filter validation',
    description: 'Validate shared filter JQL, filter and dashboard owners, and the filters dashboard gadgets use',
    scope: (inv) => [count(inv.filters, 'filter'), count(inv.dashboards, 'dashboard')].filter(Boolean).join(' · '),
  },
  {
    id: 'workflow',
    name: 'Workflow Integrity Checks',
    category: 'Workflow integrity',
    description: 'Check transitions, statuses, validators, conditions, post functions and app-provided rules',
    scope: (inv) => [count(inv.workflows, 'workflow'), count(inv.statuses, 'status', 'statuses')].filter(Boolean).join(' · '),
  },
  {
    id: 'permission',
    name: 'Permission & Group Validation',
    category: 'Permission & group validation',
    description: 'Check permission scheme grants to groups, project roles, users and anonymous access',
    scope: (inv) => [count(inv.schemes, 'scheme'), count(inv.groups, 'group')].filter(Boolean).join(' · '),
  },
];

export const CATEGORIES = CHECKS.map((c) => c.category);
export const checkById = (id) => CHECKS.find((c) => c.id === id);

export const POST_SCAN_STEPS = [
  { name: 'Issue detection & de-duplication', description: 'Groups related detections into unique findings' },
  { name: 'Risk-based prioritization', description: 'Rule-based score from severity, reach and evidence confidence' },
  { name: 'AI explanations', description: 'Forge LLM explains each finding and suggests fix steps' },
  { name: 'Health report', description: 'Consolidated report with evidence and corrective actions' },
];

// ---------- formatting ----------

export const fmt = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : '—');

function count(n, word, many = `${word}s`) {
  if (typeof n !== 'number') return '';
  return `${fmt(n)} ${n === 1 ? word : many}`;
}

export const formatDate = (iso) => (iso
  ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  : '—');

export function formatDuration(ms) {
  const secs = Math.max(1, Math.round((ms || 0) / 1000));
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

// ---------- derived values ----------

export function severityCounts(findings) {
  return SEVERITIES.map((s) => ({ severity: s, count: findings.filter((f) => f.severity === s).length }));
}

export function healthScore(findings) {
  const penalty = findings.reduce((sum, f) => sum + SEVERITY_WEIGHT[f.severity], 0);
  return { penalty, score: Math.max(0, Math.round(100 - penalty)) };
}

export function scoreLabel(score) {
  if (score >= 85) return 'Healthy';
  if (score >= 60) return 'Needs attention';
  return 'At risk';
}

export const totalDetections = (findings) => findings.reduce((s, f) => s + f.detections, 0);

export const distinctProjects = (findings) => [...new Set(findings.flatMap((f) => f.projects))].sort();

export const projectsLabel = (projects) => {
  if (!projects || projects.length === 0) return '—';
  return projects.length > 3 ? `${projects.slice(0, 3).join(', ')} +${projects.length - 3}` : projects.join(', ');
};
