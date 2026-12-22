// Builds a "test snapshot": a zip in the Data Center snapshot format made from this Cloud site.
// Uploading it compares Cloud with its own copy, so every row should match. It lets an admin try
// the comparison (and check CloudFix itself) before a real Data Center export is available.
import { zipSync, strToU8 } from 'fflate';
import { call } from './api';
import { categoryDef } from './snapshotSchema';

const OPTION_TYPES = /(^|:)(select|multiselect|radiobuttons|multicheckboxes|cascadingselect)$/i;
const OPTION_BATCH = 10;
// The same app-rule test the workflow check uses for Cloud rule keys.
const isAppRule = (key) => Boolean(key) && !/^system:/i.test(key) && /^(connect|forge)[:_-]|:/i.test(key);
const appOf = (key) => key.split(':').slice(0, 2).join(':');
const DC_STATUS_CATEGORY = { TODO: 'new', IN_PROGRESS: 'indeterminate', DONE: 'done' };

// Order of reading, and the progress label for each category.
export const TEST_SNAPSHOT_STEPS = ['projects', 'statuses', 'workflows', 'customFields', 'filters', 'permissionSchemes', 'groups', 'users', 'dashboards'];

/** A Cloud rule key as a Data Center rule. System keys with dots are marked as Jira's own. */
function dcRule(key) {
  if (isAppRule(key)) return { type: key, app: appOf(key) };
  return key.includes('.') ? { type: key, app: 'com.atlassian.jira' } : { type: key };
}

async function readAll(category, report) {
  const items = [];
  let startAt = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const page = await call('testSnapshotPage', { category, startAt });
    items.push(...page.items);
    report(items.length, page.total);
    if (page.next === null || page.next === undefined || page.next <= startAt) break;
    startAt = page.next;
  }
  return items;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Reads the site and returns { bytes, fileName, counts, failed }.
 * `onProgress({ category, label, read, total, step, steps })` is called as pages arrive.
 */
export async function buildTestSnapshot({ site, onProgress = () => {} }) {
  const data = {};
  const failed = {};
  const steps = TEST_SNAPSHOT_STEPS.length;
  const progress = (category, step) => (read, total) => onProgress({
    category, label: categoryDef(category).label, read, total, step, steps,
  });
  const read = async (category, step, convert) => {
    try {
      const raw = await readAll(category, progress(category, step));
      data[category] = await convert(raw);
    } catch (e) {
      failed[category] = e.message;
    }
  };

  let keyById = new Map();
  await read('projects', 0, (items) => {
    keyById = new Map(items.map((p) => [p.id, p.key]));
    return items.map((p) => ({ key: p.key, name: p.name }));
  });

  let nameByRef = new Map();
  await read('statuses', 1, (items) => {
    nameByRef = new Map();
    items.forEach((s) => { nameByRef.set(s.ref, s.name); nameByRef.set(s.id, s.name); });
    // One entry per name; a global status wins over a team-managed copy.
    const seen = new Set();
    return items.slice().sort((a, b) => Number(b.global) - Number(a.global)).filter((s) => {
      const k = s.name.trim().toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).map((s) => ({
      id: s.id,
      name: s.name,
      category: DC_STATUS_CATEGORY[String(s.category || '').toUpperCase()] || String(s.category || '').toLowerCase(),
    }));
  });
  const statusName = (ref) => nameByRef.get(String(ref)) || String(ref);

  await read('workflows', 2, (items) => items.map((w) => ({
    name: w.name,
    projects: w.projectIds.map((id) => keyById.get(id)).filter(Boolean),
    statuses: w.statusRefs.map(statusName),
    transitions: w.transitions.map((t) => ({
      name: t.name,
      from: t.from.map(statusName),
      to: t.to ? statusName(t.to) : '',
      validators: t.validators.map(dcRule),
      conditions: t.conditions.map(dcRule),
      postFunctions: t.postFunctions.map(dcRule),
    })),
  })));

  await read('customFields', 3, async (items) => {
    // Options of select fields, read a few fields per call.
    const selectIds = items.filter((f) => OPTION_TYPES.test(f.type)).map((f) => f.id);
    const options = {};
    for (let i = 0; i < selectIds.length; i += OPTION_BATCH) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call('testSnapshotPage', { category: 'fieldOptions', fieldIds: selectIds.slice(i, i + OPTION_BATCH) });
      Object.assign(options, res.options);
      onProgress({ category: 'customFields', label: 'Select options', read: Math.min(i + OPTION_BATCH, selectIds.length), total: selectIds.length, step: 3, steps });
    }
    return items.map((f) => ({
      id: f.id,
      name: f.name,
      type: f.type,
      contexts: (options[f.id] || []).map((c) => ({ name: c.name, projects: [], options: c.options })),
    }));
  });

  await read('filters', 4, (items) => items.map((f) => ({ ...f, shared: true })));
  // Projects are left out of the schemes, so every scheme is compared.
  await read('permissionSchemes', 5, (items) => items.map((s) => ({ name: s.name, projects: [], grants: s.grants })));
  await read('groups', 6, (items) => items);
  await read('users', 7, (items) => items);
  await read('dashboards', 8, (items) => items.map((d) => ({ ...d, shared: true })));

  // The zip: one JSON file per category, and a manifest with counts and checksums.
  const files = {};
  const categories = [];
  for (const name of TEST_SNAPSHOT_STEPS) {
    const def = categoryDef(name);
    if (!data[name]) {
      categories.push({ name, file: def.file, status: 'unavailable', note: `Could not be read from Cloud: ${failed[name] || 'unknown error'}` });
      continue;
    }
    const bytes = strToU8(JSON.stringify(data[name]));
    files[def.file] = bytes;
    // eslint-disable-next-line no-await-in-loop
    categories.push({ name, file: def.file, count: data[name].length, status: 'complete', sha256: await sha256Hex(bytes) });
  }
  const manifest = {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    exporter: { name: 'CloudFix test snapshot', version: '1' },
    source: { product: 'jira-cloud', version: 'Cloud', baseUrl: site.baseUrl, title: `${site.host} (test snapshot)` },
    categories,
  };
  files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));
  const date = manifest.generatedAt.slice(0, 10);
  return {
    bytes: zipSync(files),
    fileName: `cloudfix-test-snapshot-${site.host.replace(/[^a-z0-9]+/gi, '-')}-${date}.zip`,
    counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])),
    failed,
  };
}
