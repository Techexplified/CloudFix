// The CloudFix snapshot format, version 1 (docs/snapshot-format.md), as the exporter writes it.
// The limits mirror CATEGORY_DEFS and the sanitizers in the app's snapshot schema; the exporter
// test checks that they match, so a snapshot never loses entries silently on upload.

export const SCHEMA_VERSION = '1.0';

export const CATEGORIES = [
  { name: 'projects', label: 'Projects', file: 'projects.json', max: 10000 },
  { name: 'statuses', label: 'Statuses', file: 'statuses.json', max: 5000 },
  { name: 'workflows', label: 'Workflows', file: 'workflows.json', max: 3000 },
  { name: 'customFields', label: 'Custom fields', file: 'custom-fields.json', max: 5000 },
  { name: 'filters', label: 'Shared filters', file: 'filters.json', max: 30000 },
  { name: 'permissionSchemes', label: 'Permission schemes', file: 'permission-schemes.json', max: 2000 },
  { name: 'groups', label: 'Groups', file: 'groups.json', max: 30000 },
  { name: 'users', label: 'Users', file: 'users.json', max: 100000 },
  { name: 'dashboards', label: 'Dashboards', file: 'dashboards.json', max: 20000 },
];
export const CATEGORY_NAMES = CATEGORIES.map((c) => c.name);

// Upload limits of the CloudFix upload page.
export const LIMITS = {
  zipBytes: 25 * 1024 * 1024,
  fileBytes: 40 * 1024 * 1024,
  totalBytes: 150 * 1024 * 1024,
  itemChars: 150000,
};

// Nested list sizes the app keeps.
const MAX = {
  projectKeys: 2000, statuses: 300, transitions: 300, rules: 60, contexts: 100,
  options: 2000, grants: 2000, gadgets: 100,
};
const cut = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : v);

/**
 * Brings the entries of one category inside the format's limits.
 * Returns { items, notes }: notes say what was shortened or left out.
 */
export function fitCategory(name, items) {
  const def = CATEGORIES.find((c) => c.name === name);
  const notes = [];
  let trimmed = 0;
  const trim = (list, n) => {
    if (list.length > n) { trimmed += 1; return list.slice(0, n); }
    return list;
  };
  const fitted = items.map((x) => {
    switch (name) {
      case 'workflows':
        return {
          ...x,
          name: cut(x.name, 255),
          projects: trim(x.projects, MAX.projectKeys),
          statuses: trim(x.statuses, MAX.statuses),
          transitions: trim(x.transitions, MAX.transitions).map((t) => ({
            ...t,
            validators: trim(t.validators, MAX.rules),
            conditions: trim(t.conditions, MAX.rules),
            postFunctions: trim(t.postFunctions, MAX.rules),
          })),
        };
      case 'customFields':
        return {
          ...x,
          contexts: trim(x.contexts, MAX.contexts).map((c) => ({ ...c, projects: trim(c.projects, MAX.projectKeys), options: trim(c.options, MAX.options) })),
        };
      case 'permissionSchemes':
        return { ...x, projects: trim(x.projects, MAX.projectKeys), grants: trim(x.grants, MAX.grants) };
      case 'dashboards':
        return { ...x, gadgets: trim(x.gadgets, MAX.gadgets) };
      default:
        return x;
    }
  });
  if (trimmed) notes.push(`${trimmed} ${trimmed === 1 ? 'entry was' : 'entries were'} shortened to the format's list limits`);

  const longJql = name === 'filters' ? fitted.filter((f) => (f.jql || '').length > 8000).length : 0;
  if (longJql) notes.push(`${longJql} filter JQL ${longJql === 1 ? 'query is' : 'queries are'} longer than 8,000 characters and will be cut on upload`);

  const kept = fitted.filter((x) => JSON.stringify(x).length <= LIMITS.itemChars);
  if (kept.length < fitted.length) notes.push(`${fitted.length - kept.length} ${fitted.length - kept.length === 1 ? 'entry was' : 'entries were'} left out because ${fitted.length - kept.length === 1 ? 'it is' : 'they are'} larger than 150,000 characters`);
  if (kept.length > def.max) notes.push(`only the first ${def.max.toLocaleString('en')} of ${kept.length.toLocaleString('en')} were kept`);
  return { items: kept.slice(0, def.max), notes, lost: kept.length > def.max || kept.length < fitted.length };
}
