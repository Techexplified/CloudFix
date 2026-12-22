// CloudFix Data Center snapshot format, version 1.
// The same file exists in two places so the browser and the resolver validate a snapshot the same way:
//   src/snapshot-schema.js                    (resolver)
//   static/CloudFix/src/snapshotSchema.js     (upload page)
// Keep both copies identical. The format is described in docs/snapshot-format.md.

export const SCHEMA_MAJOR = 1;
// jira-cloud is accepted for test snapshots that CloudFix creates from the Cloud site itself.
export const PRODUCTS = ['jira-datacenter', 'jira-server', 'jira-cloud'];
export const CATEGORY_STATUSES = ['complete', 'partial', 'unavailable'];

// Largest single entry (as JSON), so every upload chunk fits in Forge storage.
export const MAX_ITEM_CHARS = 150000;

// Each category: its default file, the checks that use it and the most entries CloudFix keeps.
export const CATEGORY_DEFS = [
  { name: 'projects', label: 'Projects', file: 'projects.json', usedBy: ['config', 'workflow', 'permission'], max: 10000 },
  { name: 'statuses', label: 'Statuses', file: 'statuses.json', usedBy: ['workflow'], max: 5000 },
  { name: 'workflows', label: 'Workflows', file: 'workflows.json', usedBy: ['workflow'], max: 3000 },
  { name: 'customFields', label: 'Custom fields', file: 'custom-fields.json', usedBy: ['config'], max: 5000 },
  { name: 'filters', label: 'Shared filters', file: 'filters.json', usedBy: ['jql'], max: 30000 },
  { name: 'permissionSchemes', label: 'Permission schemes', file: 'permission-schemes.json', usedBy: ['permission'], max: 2000 },
  { name: 'groups', label: 'Groups', file: 'groups.json', usedBy: ['permission'], max: 30000 },
  { name: 'users', label: 'Users', file: 'users.json', usedBy: ['jql'], max: 100000 },
  { name: 'dashboards', label: 'Dashboards', file: 'dashboards.json', usedBy: ['jql'], max: 20000 },
];

export const categoryDef = (name) => CATEGORY_DEFS.find((d) => d.name === name);

/** Snapshot categories a check reads. */
export const categoriesFor = (checkId) => CATEGORY_DEFS.filter((d) => d.usedBy.includes(checkId)).map((d) => d.name);

// ---------- value helpers ----------

const str = (v, max = 255) => ((typeof v === 'string' || typeof v === 'number') ? String(v).trim().slice(0, max) : '');
const optStr = (v, max = 255) => str(v, max) || undefined;
const strList = (v, maxItems, maxLen = 255) => (Array.isArray(v)
  ? [...new Set(v.map((x) => str(x, maxLen)).filter(Boolean))].slice(0, maxItems)
  : []);
const count = (v) => {
  const n = Number(v);
  return v !== null && v !== '' && Number.isInteger(n) && n >= 0 ? n : undefined;
};
const bool = (v, fallback) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : fallback);
const list = (v, maxItems, fn) => (Array.isArray(v) ? v.slice(0, maxItems).map(fn).filter(Boolean) : []);

// A workflow rule: { type, app? }. A plain string is accepted as the type.
const rule = (r) => {
  if (typeof r === 'string') return str(r, 300) ? { type: str(r, 300) } : null;
  if (!r || typeof r !== 'object') return null;
  const type = str(r.type, 300);
  if (!type) return null;
  const app = optStr(r.app, 200);
  return app ? { type, app } : { type };
};

// ---------- sanitizers: keep only the documented fields, with bounded sizes ----------
// Each returns the clean entry, or null when a required field is missing.

const SANITIZERS = {
  projects: (p) => {
    const key = str(p.key, 20).toUpperCase();
    if (!key) return null;
    return { key, name: str(p.name, 255) || key };
  },
  statuses: (s) => {
    const name = str(s.name, 255);
    if (!name) return null;
    const out = { name };
    const id = optStr(s.id, 40);
    const category = optStr(s.category, 40);
    if (id) out.id = id;
    if (category) out.category = category;
    return out;
  },
  workflows: (w) => {
    const name = str(w.name, 255);
    if (!name) return null;
    return {
      name,
      projects: strList(w.projects, 2000, 20).map((k) => k.toUpperCase()),
      statuses: strList(w.statuses, 300),
      transitions: list(w.transitions, 300, (t) => {
        if (!t || typeof t !== 'object') return null;
        const tName = str(t.name, 255);
        if (!tName) return null;
        return {
          name: tName,
          from: strList(t.from, 300),
          to: str(t.to, 255),
          validators: list(t.validators, 60, rule),
          conditions: list(t.conditions, 60, rule),
          postFunctions: list(t.postFunctions, 60, rule),
        };
      }),
    };
  },
  customFields: (f) => {
    const name = str(f.name, 255);
    if (!name) return null;
    return {
      id: str(f.id, 60),
      name,
      type: str(f.type, 300),
      contexts: list(f.contexts, 100, (c) => (c && typeof c === 'object' ? {
        name: str(c.name, 255),
        projects: strList(c.projects, 2000, 20).map((k) => k.toUpperCase()),
        options: strList(c.options, 2000),
      } : null)),
    };
  },
  filters: (f) => {
    const name = str(f.name, 255);
    if (!name) return null;
    const out = { id: str(f.id, 40), name, jql: str(f.jql, 8000), shared: bool(f.shared, true) };
    const owner = optStr(f.owner, 255);
    if (owner) out.owner = owner;
    return out;
  },
  permissionSchemes: (s) => {
    const name = str(s.name, 255);
    if (!name) return null;
    return {
      name,
      projects: strList(s.projects, 2000, 20).map((k) => k.toUpperCase()),
      grants: list(s.grants, 2000, (g) => {
        if (!g || typeof g !== 'object') return null;
        const permission = str(g.permission, 100).toUpperCase();
        const holderType = str(g.holderType, 60);
        if (!permission || !holderType) return null;
        const holder = optStr(g.holder, 255);
        return holder ? { permission, holderType, holder } : { permission, holderType };
      }),
    };
  },
  dashboards: (d) => {
    const name = str(d.name, 255);
    if (!name) return null;
    const out = {
      id: str(d.id, 40),
      name,
      shared: bool(d.shared, true),
      gadgets: list(d.gadgets, 100, (g) => {
        if (!g || typeof g !== 'object') return null;
        const gadget = { title: str(g.title, 255), type: str(g.type, 300) };
        const filterId = optStr(g.filterId, 40);
        const filterName = optStr(g.filterName, 255);
        if (filterId) gadget.filterId = filterId;
        if (filterName) gadget.filterName = filterName;
        return gadget.title || gadget.type || filterId || filterName ? gadget : null;
      }),
    };
    const owner = optStr(d.owner, 255);
    if (owner) out.owner = owner;
    return out;
  },
  groups: (g) => {
    const name = str(g.name, 255);
    if (!name) return null;
    const memberCount = count(g.memberCount);
    return memberCount === undefined ? { name } : { name, memberCount };
  },
  users: (u) => {
    const username = str(u.username, 255);
    if (!username) return null;
    return { username, displayName: str(u.displayName, 255) || username, active: bool(u.active, true) };
  },
};

/**
 * Cleans the entries of one category.
 * Returns { items, invalid, tooLarge, truncated }: entries without required fields are dropped
 * and counted, oversized entries are dropped, and anything over the category maximum is cut.
 */
export function sanitizeItems(category, items) {
  const def = categoryDef(category);
  const fn = SANITIZERS[category];
  if (!def || !fn || !Array.isArray(items)) return { items: [], invalid: Array.isArray(items) ? items.length : 0, tooLarge: 0, truncated: 0 };
  const out = [];
  let invalid = 0;
  let tooLarge = 0;
  const truncated = Math.max(0, items.length - def.max);
  items.slice(0, def.max).forEach((raw) => {
    const clean = raw && typeof raw === 'object' && !Array.isArray(raw) ? fn(raw) : null;
    if (!clean) { invalid += 1; return; }
    if (JSON.stringify(clean).length > MAX_ITEM_CHARS) { tooLarge += 1; return; }
    out.push(clean);
  });
  return { items: out, invalid, tooLarge, truncated };
}

/**
 * Checks manifest.json. Returns { errors, warnings, summary, categories }, where categories lists
 * the categories CloudFix uses, in manifest order, with their file and declared status.
 */
export function validateManifest(m) {
  const errors = [];
  const warnings = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    return { errors: ['manifest.json must contain a JSON object.'], warnings, summary: null, categories: [] };
  }

  const schemaVersion = str(m.schemaVersion, 20);
  if (!schemaVersion) errors.push('manifest.json has no schemaVersion.');
  else if (Number(schemaVersion.split('.')[0]) !== SCHEMA_MAJOR) {
    errors.push(`Snapshot format version ${schemaVersion} is not supported. CloudFix reads version ${SCHEMA_MAJOR}.x.`);
  }

  const source = m.source && typeof m.source === 'object' ? m.source : {};
  const product = str(source.product, 40).toLowerCase();
  if (!PRODUCTS.includes(product)) errors.push('manifest.json source.product must be "jira-datacenter" or "jira-server" (or "jira-cloud" for a test snapshot).');
  const baseUrl = str(source.baseUrl, 300);
  const exporter = m.exporter && typeof m.exporter === 'object' ? m.exporter : {};
  const generatedAt = str(m.generatedAt, 40);
  if (!generatedAt) warnings.push('manifest.json has no generatedAt date, so the snapshot age is unknown.');
  else if (Number.isNaN(Date.parse(generatedAt))) warnings.push('manifest.json generatedAt is not a valid date.');

  const summary = {
    schemaVersion,
    generatedAt: generatedAt && !Number.isNaN(Date.parse(generatedAt)) ? new Date(generatedAt).toISOString() : null,
    exporter: { name: str(exporter.name, 100), version: str(exporter.version, 40) },
    source: {
      product,
      version: str(source.version, 40),
      baseUrl: /^https?:\/\//i.test(baseUrl) ? baseUrl : '',
      title: str(source.title, 200),
    },
  };

  const categories = [];
  if (!Array.isArray(m.categories) || m.categories.length === 0) {
    errors.push('manifest.json lists no categories.');
    return { errors, warnings, summary, categories };
  }
  const seen = new Set();
  m.categories.slice(0, 50).forEach((c, i) => {
    const name = c && typeof c === 'object' ? str(c.name, 60) : '';
    const def = categoryDef(name);
    if (!def) {
      warnings.push(`Category "${name || `#${i + 1}`}" is not used by CloudFix and was ignored.`);
      return;
    }
    if (seen.has(name)) { errors.push(`Category "${name}" is listed more than once in manifest.json.`); return; }
    seen.add(name);
    let status = str(c.status, 20).toLowerCase() || 'complete';
    if (!CATEGORY_STATUSES.includes(status)) {
      warnings.push(`Category "${name}" has an unknown status "${status}"; it was read as complete.`);
      status = 'complete';
    }
    const file = str(c.file, 200) || def.file;
    if (status !== 'unavailable' && (!/^[\w./ -]+\.json$/i.test(file) || file.split('/').includes('..'))) {
      errors.push(`Category "${name}" has an invalid file name "${file}".`);
      return;
    }
    const sha256 = str(c.sha256, 64).toLowerCase();
    categories.push({
      name,
      label: def.label,
      file,
      status,
      declaredCount: count(c.count),
      sha256: /^[a-f0-9]{64}$/.test(sha256) ? sha256 : undefined,
      note: optStr(c.note, 300),
    });
  });
  if (!categories.some((c) => c.status !== 'unavailable')) {
    errors.push('manifest.json contains no category CloudFix can compare.');
  }
  return { errors, warnings, summary, categories };
}
