import { route } from '@forge/api';
import { paginate, safely } from '../jira';
import {
  makeFinding, makeRule, unavailableArea, normalizeName, isMigratedName, plural,
  comparison, findingId, snapshotLacks, uniqueObjects, adminPath,
} from './common';
import { checkCreateScreens } from './screens';

const CATEGORY = 'Configuration reconciliation';
const MAX_DUPLICATE_FINDINGS = 25;
const MAX_OPTION_FIELDS = 25;
const MAX_OPTION_FIELDS_EXTENDED = 400;
const OPTION_TYPES = /(^|:)(select|multiselect|radiobuttons|multicheckboxes|cascadingselect)$/i;

// Data Center fields that Jira Cloud replaced, so their absence is expected.
const REPLACED_IN_CLOUD = {
  'epic link': 'Replaced by the Parent field in Jira Cloud',
  'parent link': 'Replaced by the Parent field in Jira Cloud',
  'epic name': 'Replaced by the issue summary in Jira Cloud',
  'epic status': 'Not used in Jira Cloud',
  'epic colour': 'Replaced by Issue color in Jira Cloud',
  'epic color': 'Replaced by Issue color in Jira Cloud',
};

const cloudType = (f) => (f.schema ? (f.schema.custom || f.schema.type || '') : '');
const shortType = (t) => String(t || 'unknown').split(':').pop();
const typeKey = (t) => String(t || '').trim().toLowerCase();
function sameType(a, b) {
  const x = typeKey(a);
  const y = typeKey(b);
  if (!x || !y || x === y) return true; // an unknown type is not compared
  if (!x.includes(':') || !y.includes(':')) return x.split(':').pop() === y.split(':').pop();
  return false;
}
const namespaceOf = (t) => (typeKey(t).includes(':') ? typeKey(t).split(':')[0] : '');
// Field types that Atlassian products and Cloud features add (for example Jira Service Management's
// "Affected services"), as opposed to the generic custom field types.
const BUILT_IN_NAMESPACE = /^(com\.atlassian\.(servicedesk|jpo|teams|jira\.plugins?\.(?!system)|plugins?\.|bonfire|cmdb)|com\.pyxis\.greenhopper|ari:)/;
/**
 * A name clash: the Cloud field with this name is a built-in or locked field from another
 * product rather than a migrated copy of the Data Center field.
 */
function isNameClash(dcType, field) {
  if (field.isLocked) return true;
  const cloudNs = namespaceOf(cloudType(field));
  const dcNs = namespaceOf(dcType);
  return Boolean(cloudNs) && cloudNs !== dcNs && BUILT_IN_NAMESPACE.test(cloudNs);
}
const optionKey = (o) => String(o).trim().toLowerCase();
const preview = (list, n = 5) => `${list.slice(0, n).map((x) => `"${x}"`).join(', ')}${list.length > n ? ` +${list.length - n} more` : ''}`;

/** Top-level options of a Cloud select field across all its contexts; null if they could not be read. */
async function cloudOptionsOf(fieldId, deadline) {
  const contexts = await safely(() => paginate(
    (s, m) => route`/rest/api/3/field/${fieldId}/context?startAt=${s}&maxResults=${m}`,
    { pageSize: 50, deadline, maxItems: 100 },
  ));
  if (!contexts) return null;
  const options = new Set();
  for (const ctx of contexts.items) {
    // eslint-disable-next-line no-await-in-loop
    const res = await safely(() => paginate(
      (s, m) => route`/rest/api/3/field/${fieldId}/context/${ctx.id}/option?startAt=${s}&maxResults=${m}`,
      { pageSize: 100, deadline, maxItems: 3000 },
    ));
    if (!res) return null;
    res.items.filter((o) => !o.optionId).forEach((o) => options.add(o.value));
  }
  return [...options];
}

export async function runConfigCheck({ deadline, snapshot = null, extended = false }) {
  // A background scan has more time, so more select fields get their options compared.
  const optionLimit = extended ? MAX_OPTION_FIELDS_EXTENDED : MAX_OPTION_FIELDS;
  const unavailable = [];
  const limitations = [];
  const rules = [];
  const findings = [];
  const cmp = comparison();
  let compared = 0;

  const result = await safely(
    () => paginate((s, m) => route`/rest/api/3/field/search?type=custom&startAt=${s}&maxResults=${m}`, { pageSize: 100, deadline }),
    (e) => unavailable.push(unavailableArea('Custom fields', e)),
  );
  const fields = result ? result.items : null;
  const groups = new Map();

  if (!result) {
    rules.push(makeRule('Fields', 'Custom field names are unique', 0, 0, [], true));
  } else {
    if (result.truncated) limitations.push(`Only ${fields.length} of ${result.total} custom fields were checked before the time limit.`);

    // Duplicate custom fields (same name once "(migrated)" is ignored).
    fields.forEach((f) => {
      const key = normalizeName(f.name);
      if (!key) return;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    });
    const duplicates = [...groups.values()].filter((g) => g.length > 1)
      .sort((a, b) => b.length - a.length);

    const dupIds = [];
    duplicates.slice(0, MAX_DUPLICATE_FINDINGS).forEach((group) => {
      const original = group.find((f) => !isMigratedName(f.name)) || group[0];
      const migrated = group.some((f) => isMigratedName(f.name));
      const oneType = new Set(group.map((f) => f.schema && f.schema.custom)).size === 1;
      const finding = makeFinding({
        prefix: 'CFG',
        key: `config:duplicate:${normalizeName(original.name)}`,
        title: `Duplicate custom field "${original.name}"`,
        severity: migrated && oneType ? 'High' : 'Medium',
        category: CATEGORY,
        type: 'Duplicate field',
        scope: `${plural(group.length, 'field')} with the same name`,
        detections: group.length,
        impact: 'Data is split between the copies, so filters, reports and automation that use one copy miss values stored in the other.',
        evidence: group.map((f) => `${f.name} (${f.id}) · type ${f.schema ? (f.schema.custom || f.schema.type) : 'unknown'}`),
        objects: uniqueObjects(group, (f) => ({ kind: 'CF', name: `${f.name} (${f.id})`, path: adminPath.field(f.id), detail: shortType(cloudType(f)) })),
        result: 'Several fields share this name',
        recommendation: migrated
          ? 'Decide which copy to keep, move values with a bulk edit or the field merge tool, update filters and screens, then delete the extra copy.'
          : 'Rename or merge the fields so each name is unique; check which projects use each one first.',
        explanation: `${plural(group.length, 'custom field')} share the name "${original.name}"${migrated ? ', and at least one was created by the migration ("(migrated)")' : ''}.`,
      });
      findings.push(finding);
      dupIds.push(finding.id);
    });
    if (duplicates.length > MAX_DUPLICATE_FINDINGS) {
      limitations.push(`${duplicates.length} duplicate field names were found; the first ${MAX_DUPLICATE_FINDINGS} are listed.`);
    }
    rules.push(makeRule('Fields', 'Custom field names are unique', fields.length, duplicates.reduce((n, g) => n + g.length, 0), dupIds));

    // Fields renamed by the migration that have no duplicate left.
    const duplicateIds = new Set(duplicates.flat().map((f) => f.id));
    const renamed = fields.filter((f) => isMigratedName(f.name) && !duplicateIds.has(f.id));
    if (renamed.length) {
      const f = makeFinding({
        prefix: 'CFG',
        key: 'config:migrated-suffix',
        title: 'Custom fields still carry the "(migrated)" suffix',
        severity: 'Low',
        category: CATEGORY,
        type: 'Migration naming',
        scope: plural(renamed.length, 'field'),
        detections: renamed.length,
        impact: 'Users see confusing field names, and JQL written with the original name does not match.',
        evidence: renamed.map((x) => `${x.name} (${x.id})`),
        objects: uniqueObjects(renamed, (x) => ({ kind: 'CF', name: x.name, path: adminPath.field(x.id), detail: x.id })),
        result: 'Name still ends with "(migrated)"',
        recommendation: 'Rename each field back to its original name once you have confirmed there is no clash.',
        explanation: `${plural(renamed.length, 'field')} were renamed during migration and were never renamed back.`,
      });
      findings.push(f);
      rules.push(makeRule('Fields', 'No leftover "(migrated)" names', fields.length, renamed.length, [f.id]));
    } else {
      rules.push(makeRule('Fields', 'No leftover "(migrated)" names', fields.length, 0));
    }
  }

  // Required fields that are not on the create screen block issue creation.
  const screens = await checkCreateScreens({ deadline, extended });
  findings.push(...screens.findings);
  rules.push(...screens.rules);
  unavailable.push(...screens.unavailable);
  limitations.push(...screens.limitations);
  compared += screens.objects;

  if (snapshot) {
    // ---------- Data Center projects ----------
    if (snapshotLacks(snapshot, 'projects')) {
      rules.push(makeRule('Projects', 'Data Center projects exist in Cloud', 0, 0, [], true));
    } else {
      const dcProjects = snapshot.data.projects;
      const cloudProjects = await safely(
        () => paginate((s, m) => route`/rest/api/3/project/search?startAt=${s}&maxResults=${m}`, { pageSize: 50, deadline }),
        (e) => unavailable.push(unavailableArea('Projects', e)),
      );
      if (!cloudProjects || cloudProjects.truncated) {
        if (cloudProjects) limitations.push('Not every Cloud project was read before the time limit, so missing projects were not reported.');
        dcProjects.forEach((p) => cmp.add({ area: 'Projects', item: p.key, dc: p.name, cloud: 'Not read', status: 'Unavailable' }));
        rules.push(makeRule('Projects', 'Data Center projects exist in Cloud', 0, 0, [], true));
      } else {
        compared += dcProjects.length;
        const byKey = new Map(cloudProjects.items.map((p) => [String(p.key).toUpperCase(), p]));
        const id = findingId('CFG', 'config:dc-missing-project');
        const missing = [];
        dcProjects.forEach((p) => {
          const c = byKey.get(p.key);
          if (!c) {
            missing.push(p);
            cmp.add({ area: 'Projects', item: p.key, dc: p.name, cloud: 'Not found', status: 'Missing', findingId: id });
          } else {
            cmp.add({ area: 'Projects', item: p.key, dc: p.name, cloud: c.name, status: 'Matched', note: c.name !== p.name ? 'Renamed in Cloud' : undefined });
          }
        });
        if (missing.length) {
          findings.push(makeFinding({
            prefix: 'CFG',
            key: 'config:dc-missing-project',
            source: 'snapshot',
            title: 'Data Center projects are missing in Cloud',
            severity: 'Medium',
            category: CATEGORY,
            type: 'Project not migrated',
            projects: missing.map((p) => p.key),
            scope: plural(missing.length, 'project'),
            detections: missing.length,
            impact: 'Issues, boards and filters of these projects are not in Cloud. If they were meant to move, their data is missing; if they were left out on purpose, filters and dashboards that still use them need updating.',
            evidence: missing.map((p) => `${p.key} · ${p.name}`),
            objects: uniqueObjects(missing, (p) => ({ kind: 'PR', name: `${p.key} · ${p.name}`, missing: true })),
            result: 'No project with this key in Cloud',
            recommendation: 'Confirm each project was left out on purpose (for example, archived). Otherwise migrate it, then re-run the check.',
            explanation: `${plural(missing.length, 'project')} in the Data Center snapshot ${missing.length === 1 ? 'has' : 'have'} no project with the same key in Jira Cloud.`,
          }));
        }
        rules.push(makeRule('Projects', 'Data Center projects exist in Cloud', dcProjects.length, missing.length, missing.length ? [id] : []));
      }
    }

    // ---------- Data Center custom fields ----------
    const fieldRules = ['Data Center fields exist in Cloud', 'Field types match Data Center', 'Select options match Data Center'];
    if (snapshotLacks(snapshot, 'customFields') || !fields) {
      [...fieldRules, 'Field names do not clash with built-in Cloud fields'].forEach((r) => rules.push(makeRule('Fields', r, 0, 0, [], true)));
      if (fields === null && snapshot.has('customFields')) {
        snapshot.data.customFields.forEach((d) => cmp.add({ area: 'Fields', item: d.name, dc: shortType(d.type), cloud: 'Not read', status: 'Unavailable' }));
      }
    } else {
      const dcFields = snapshot.data.customFields;
      compared += dcFields.length;
      const missingId = findingId('CFG', 'config:dc-missing-field');
      const typeId = findingId('CFG', 'config:dc-field-type');
      const clashId = findingId('CFG', 'config:dc-field-clash');
      const clashes = [];
      const optionsId = findingId('CFG', 'config:dc-missing-options');
      const missing = [];
      const changed = [];
      const withOptions = [];

      dcFields.forEach((d) => {
        // Prefer the same name, then the same field ID (several fields can share a name).
        const exact = (c) => Number(c.name.toLowerCase() === d.name.toLowerCase());
        const sameId = (c) => Number(Boolean(d.id) && c.id === d.id);
        const candidates = (groups.get(normalizeName(d.name)) || [])
          .slice().sort((a, b) => (exact(b) - exact(a)) || (sameId(b) - sameId(a)));
        if (candidates.length === 0) {
          const replaced = REPLACED_IN_CLOUD[d.name.trim().toLowerCase()];
          if (replaced) {
            cmp.add({ area: 'Fields', item: d.name, dc: shortType(d.type), cloud: 'Not used', status: 'Matched', note: replaced });
            return;
          }
          missing.push(d);
          cmp.add({ area: 'Fields', item: d.name, dc: shortType(d.type), cloud: 'Not found', status: 'Missing', findingId: missingId });
          return;
        }
        const match = candidates.find((c) => sameType(d.type, cloudType(c)));
        if (!match) {
          const c = candidates[0];
          if (candidates.every((x) => isNameClash(d.type, x))) {
            clashes.push({ d, c });
            cmp.add({ area: 'Fields', item: d.name, dc: shortType(d.type), cloud: `${shortType(cloudType(c))} · ${c.id}`, status: 'Missing', note: 'Name used by a built-in Cloud field', findingId: clashId });
            return;
          }
          changed.push({ d, c });
          cmp.add({ area: 'Fields', item: d.name, dc: shortType(d.type), cloud: `${shortType(cloudType(c))} · ${c.id}`, status: 'Mismatched', note: 'Field type changed', findingId: typeId });
          return;
        }
        cmp.add({ area: 'Fields', item: d.name, dc: shortType(d.type), cloud: `${shortType(cloudType(match))} · ${match.id}`, status: 'Matched', note: match.name !== d.name ? `Cloud name "${match.name}"` : undefined });
        const dcOptions = [...new Set(d.contexts.flatMap((c) => c.options))];
        if (dcOptions.length && OPTION_TYPES.test(d.type || cloudType(match))) withOptions.push({ d, c: match, dcOptions });
      });

      if (missing.length) {
        findings.push(makeFinding({
          prefix: 'CFG',
          key: 'config:dc-missing-field',
          source: 'snapshot',
          title: 'Custom fields from Data Center are missing in Cloud',
          severity: 'High',
          category: CATEGORY,
          type: 'Field not migrated',
          projects: missing.flatMap((d) => d.contexts.flatMap((c) => c.projects)),
          scope: plural(missing.length, 'field'),
          detections: missing.length,
          impact: 'Values stored in these fields in Data Center are not in Cloud, and screens, filters and automation that used them no longer work.',
          evidence: missing.map((d) => `${d.name}${d.id ? ` (${d.id})` : ''} · type ${shortType(d.type)}`),
          objects: uniqueObjects(missing, (d) => ({ kind: 'CF', name: d.name, missing: true, path: adminPath.fields(), detail: shortType(d.type) })),
          result: 'No field with this name in Cloud',
          recommendation: 'Check whether the field came from an app that is not installed in Cloud. Create or migrate the field, then move its values before users rely on it.',
          explanation: `${plural(missing.length, 'custom field')} in the Data Center snapshot ${missing.length === 1 ? 'has' : 'have'} no field with the same name in Jira Cloud.`,
        }));
      }
      if (changed.length) {
        findings.push(makeFinding({
          prefix: 'CFG',
          key: 'config:dc-field-type',
          source: 'snapshot',
          title: 'Custom fields changed type during migration',
          severity: 'High',
          category: CATEGORY,
          type: 'Field type changed',
          projects: changed.flatMap(({ d }) => d.contexts.flatMap((c) => c.projects)),
          scope: plural(changed.length, 'field'),
          detections: changed.length,
          impact: 'Values may have been converted or dropped, and JQL, reports and integrations that expect the old type return wrong results.',
          evidence: changed.map(({ d, c }) => `${d.name}: ${shortType(d.type)} in Data Center → ${shortType(cloudType(c))} in Cloud (${c.id})`),
          objects: uniqueObjects(changed, ({ d, c }) => ({ kind: 'CF', name: `${c.name} (${c.id})`, path: adminPath.field(c.id), detail: `${shortType(d.type)} in Data Center → ${shortType(cloudType(c))} in Cloud` })),
          result: 'Cloud field has a different type',
          recommendation: 'Compare a few issues in both systems. If values were lost, create a field of the original type and move the values back.',
          explanation: `${plural(changed.length, 'field')} exist in Cloud under the same name but with a different field type.`,
        }));
      }

      if (clashes.length) {
        findings.push(makeFinding({
          prefix: 'CFG',
          key: 'config:dc-field-clash',
          source: 'snapshot',
          title: 'Data Center field names clash with built-in Cloud fields',
          severity: 'High',
          category: CATEGORY,
          type: 'Field name clash',
          projects: clashes.flatMap(({ d }) => d.contexts.flatMap((c) => c.projects)),
          scope: plural(clashes.length, 'field'),
          detections: clashes.length,
          impact: 'The Cloud field with this name belongs to another product or feature, so it does not hold the Data Center values. JQL, filters and automation that use the name now point at the built-in field.',
          evidence: clashes.map(({ d, c }) => `${d.name}: ${shortType(d.type)} in Data Center · Cloud has built-in ${shortType(cloudType(c))} (${c.id})`),
          objects: uniqueObjects(clashes, ({ d, c }) => ({ kind: 'CF', name: `${c.name} (${c.id})`, path: adminPath.field(c.id), detail: `Built-in ${shortType(cloudType(c))} · Data Center ${shortType(d.type)}` })),
          result: 'Name taken by a built-in Cloud field',
          recommendation: 'Check whether the Data Center field was migrated under another name (for example with "(migrated)"). If not, create it with a distinct name, move its values, and update JQL that uses the old name.',
          explanation: `${plural(clashes.length, 'Data Center field')} ${clashes.length === 1 ? 'shares its name' : 'share their names'} with built-in Jira Cloud fields of another type, and no migrated copy was found.`,
        }));
      }

      // Select options, read from Cloud field contexts.
      let optionChecked = 0;
      const gaps = [];
      for (const { d, c, dcOptions } of withOptions.slice(0, optionLimit)) {
        if (Date.now() > deadline) {
          limitations.push(`Select options were compared for ${optionChecked} of ${withOptions.length} select fields before the time limit.`);
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        const cloudOptions = await cloudOptionsOf(c.id, deadline);
        if (!cloudOptions) {
          cmp.add({ area: 'Field options', item: d.name, dc: plural(dcOptions.length, 'option'), cloud: 'Not read', status: 'Unavailable' });
          continue;
        }
        optionChecked += 1;
        const have = new Set(cloudOptions.map(optionKey));
        const lacking = dcOptions.filter((o) => !have.has(optionKey(o)));
        if (lacking.length) {
          gaps.push({ d, c, lacking });
          cmp.add({ area: 'Field options', item: d.name, dc: plural(dcOptions.length, 'option'), cloud: plural(cloudOptions.length, 'option'), status: 'Mismatched', note: `Missing ${preview(lacking)}`, findingId: optionsId });
        } else {
          cmp.add({ area: 'Field options', item: d.name, dc: plural(dcOptions.length, 'option'), cloud: plural(cloudOptions.length, 'option'), status: 'Matched' });
        }
      }
      if (withOptions.length > optionLimit) {
        limitations.push(`Select options were compared for the first ${optionLimit} of ${withOptions.length} select fields.`);
      }
      if (gaps.length) {
        findings.push(makeFinding({
          prefix: 'CFG',
          key: 'config:dc-missing-options',
          source: 'snapshot',
          title: 'Select list options from Data Center are missing in Cloud',
          severity: 'Medium',
          category: CATEGORY,
          type: 'Options not migrated',
          projects: gaps.flatMap(({ d }) => d.contexts.flatMap((c) => c.projects)),
          scope: `${plural(gaps.reduce((n, g) => n + g.lacking.length, 0), 'option')} · ${plural(gaps.length, 'field')}`,
          detections: gaps.reduce((n, g) => n + g.lacking.length, 0),
          impact: 'Issues that used these options lost their value or cannot be set to it, and filters that search for the options match nothing.',
          evidence: gaps.map(({ d, c, lacking }) => `${d.name} (${c.id}): missing ${preview(lacking, 8)}`),
          objects: uniqueObjects(gaps, ({ c, lacking }) => ({ kind: 'CF', name: `${c.name} (${c.id})`, path: adminPath.field(c.id), detail: `${plural(lacking.length, 'option')} missing` })),
          result: 'Options missing from the Cloud field',
          recommendation: 'Add the missing options to the field context in Cloud (or map them to existing options), then check issues that used them.',
          explanation: `${plural(gaps.length, 'select field')} in Cloud lack options that exist in the Data Center snapshot.`,
        }));
      }

      rules.push(makeRule('Fields', fieldRules[0], dcFields.length, missing.length, missing.length ? [missingId] : []));
      rules.push(makeRule('Fields', 'Field names do not clash with built-in Cloud fields', dcFields.length - missing.length, clashes.length, clashes.length ? [clashId] : []));
      rules.push(makeRule('Fields', fieldRules[1], dcFields.length - missing.length - clashes.length, changed.length, changed.length ? [typeId] : []));
      rules.push(makeRule('Fields', fieldRules[2], optionChecked, gaps.length, gaps.length ? [optionsId] : [], withOptions.length > 0 && optionChecked === 0));
    }
  }

  return {
    objects: (fields ? fields.length : 0) + compared,
    findings,
    rules,
    unavailable,
    limitations,
    comparison: snapshot ? cmp.result(snapshot.id) : null,
  };
}
