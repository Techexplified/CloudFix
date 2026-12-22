import { route } from '@forge/api';
import { jira, paginate, safely } from '../jira';
import {
  makeFinding, makeRule, unavailableArea, plural, normalizeName, comparison, findingId, snapshotLacks,
  uniqueObjects, adminPath,
} from './common';
import { checkDashboards } from './dashboards';

const CATEGORY = 'JQL & filter validation';
const PARSE_BATCH = 50;

// Groups JQL errors into kinds so one finding covers every filter with the same problem.
const KINDS = [
  {
    kind: 'user',
    test: /does not exist for the field '(assignee|reporter|creator|watcher|voter|approvers?)'|user .* does not exist|cannot be found|no user/i,
    title: 'Filters reference users that no longer resolve',
    type: 'Unresolved user',
    base: 'Medium',
    impact: 'These filters return incomplete results, because Jira Cloud matches people by account ID and cannot resolve the old usernames.',
    recommendation: 'Edit each filter and pick the person again from the user picker (or use currentUser() / a group) so the query uses an account ID.',
  },
  {
    kind: 'project',
    test: /does not exist for the field 'project'/i,
    title: 'Filters reference projects that do not exist in Cloud',
    type: 'Missing project',
    base: 'High',
    impact: 'Queries fail or silently return nothing for the missing projects, so boards and dashboards built on them are wrong.',
    recommendation: 'Remove the missing project keys from the filters, or migrate the projects they refer to.',
  },
  {
    kind: 'operator',
    test: /operator '.*' (is not supported|does not support)|not supported by the '.*' operator|cannot be used with/i,
    title: 'Filters use an operator Jira Cloud does not support',
    type: 'Unsupported operator',
    base: 'High',
    impact: 'The whole query fails to run, so every board, gadget and subscription using the filter shows an error.',
    recommendation: 'Rewrite the clause with a supported operator, for example replace sprint WAS … with sprint IN closedSprints().',
  },
  {
    kind: 'function',
    test: /function .*(does not exist|is not supported|not found)|unable to find jql function/i,
    title: 'Filters use a JQL function that is not available',
    type: 'Missing JQL function',
    base: 'High',
    impact: 'The query fails to run. App-provided JQL functions only work if the same app is installed in Cloud.',
    recommendation: 'Install the Cloud version of the app that provides the function, or rewrite the query without it.',
  },
  {
    kind: 'field',
    test: /field '.*' does not exist|does not exist or you do not have permission to view it/i,
    title: 'Filters reference fields that do not exist in Cloud',
    type: 'Missing field',
    base: 'High',
    impact: 'The query fails to run because a field it uses was not migrated or was renamed.',
    recommendation: 'Point the clause at the migrated field (check for "(migrated)" names) or remove it.',
  },
  {
    kind: 'value',
    test: /does not exist for the field/i,
    title: 'Filters reference values that do not exist in Cloud',
    type: 'Missing value',
    base: 'Medium',
    impact: 'Clauses that use values missing in Cloud (statuses, versions, components, options) match nothing.',
    recommendation: 'Update the values in the query to their Cloud equivalents.',
  },
  {
    kind: 'other',
    test: /.*/,
    title: 'Filters contain JQL that does not parse',
    type: 'Invalid JQL',
    base: 'High',
    impact: 'The query fails to run, so anything built on the filter shows an error.',
    recommendation: 'Open each filter in Jira search, fix the reported error and save it.',
  },
];

const projectKeysIn = (jql) => {
  const keys = [];
  const re = /project\s*(?:=|in)\s*\(?\s*([^)]+?)\s*(?:\)|\s+(?:and|or|order)\b|$)/gi;
  let m;
  while ((m = re.exec(jql))) {
    m[1].split(',').forEach((t) => {
      const k = t.trim().replace(/^["']|["']$/g, '');
      if (/^[A-Z][A-Z0-9_]{1,9}$/.test(k)) keys.push(k);
    });
  }
  return keys;
};

const subscriptionCount = (f) => (f.subscriptions && (f.subscriptions.size ?? (f.subscriptions.items || []).length)) || 0;
const sameJql = (a, b) => String(a || '').replace(/\s+/g, ' ').trim().toLowerCase() === String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
const short = (text, n = 80) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const MISSING_FILTER_RULE = 'Shared Data Center filters exist in Cloud';

export async function runJqlCheck({ deadline, snapshot = null }) {
  const unavailable = [];
  const limitations = [];
  const rules = [];
  const findings = [];
  const cmp = comparison();

  // Data Center users by username, to name the people behind old usernames in JQL errors.
  const dcUsers = snapshot && snapshot.has('users')
    ? new Map(snapshot.data.users.map((u) => [u.username.toLowerCase(), u]))
    : null;
  const dcUserNote = (msg) => {
    if (!dcUsers) return '';
    const m = msg.match(/value '([^']+)'/i) || msg.match(/user '([^']+)'/i);
    const u = m && dcUsers.get(m[1].toLowerCase());
    return u ? ` · Data Center user ${u.displayName}${u.active ? '' : ' (inactive in Data Center)'}` : '';
  };
  const ownerLabel = (username) => {
    const u = dcUsers && dcUsers.get(String(username).toLowerCase());
    return u ? u.displayName : username;
  };

  const result = await safely(
    () => paginate(
      (s, m) => route`/rest/api/3/filter/search?expand=jql,owner,subscriptions&startAt=${s}&maxResults=${m}`,
      { pageSize: 100, deadline },
    ),
    (e) => unavailable.push(unavailableArea('Filters', e)),
  );
  if (!result) {
    rules.push(makeRule('Filters', 'JQL parses without errors', 0, 0, [], true));
    if (snapshot) {
      rules.push(makeRule('Filters', MISSING_FILTER_RULE, 0, 0, [], true));
      if (snapshot.has('filters')) {
        snapshot.data.filters.filter((f) => f.shared).forEach((d) => cmp.add({ area: 'Filters', item: d.name, dc: 'Shared', cloud: 'Not read', status: 'Unavailable' }));
      }
    }
    const dash = await checkDashboards({ deadline, snapshot, cmp, cloudFilters: null, cloudFiltersComplete: false, failedKind: new Map() });
    return {
      objects: dash.objects,
      findings: [...findings, ...dash.findings],
      rules: [...rules, ...dash.rules],
      unavailable: [...unavailable, ...dash.unavailable],
      limitations: [...limitations, ...dash.limitations],
      comparison: snapshot ? cmp.result(snapshot.id) : null,
    };
  }
  const filters = result.items;
  if (result.truncated) limitations.push(`Only ${filters.length} of ${result.total} filters were checked before the time limit.`);
  limitations.push('Private filters that are not shared are not visible to the app.');

  // Validate JQL in batches.
  const withJql = filters.filter((f) => f.jql && f.jql.trim());
  const byKind = new Map();
  const failedKind = new Map(); // filter ID → kind of its first error
  let failedFilters = 0;
  let parsed = 0;
  for (let i = 0; i < withJql.length; i += PARSE_BATCH) {
    if (Date.now() > deadline) {
      limitations.push(`JQL was validated for ${parsed} of ${withJql.length} filters before the time limit.`);
      break;
    }
    const batch = withJql.slice(i, i + PARSE_BATCH);
    const res = await safely(
      () => jira(route`/rest/api/3/jql/parse?validation=strict`, { method: 'POST', body: { queries: batch.map((f) => f.jql) } }),
      (e) => unavailable.push(unavailableArea('JQL validation', e)),
    );
    if (!res) break;
    parsed += batch.length;
    (res.queries || []).forEach((q, idx) => {
      const filter = batch[idx];
      const errors = q.errors || [];
      if (errors.length === 0) return;
      failedFilters += 1;
      const seen = new Set();
      errors.forEach((msg) => {
        const def = KINDS.find((k) => k.test.test(msg));
        if (!byKind.has(def.kind)) byKind.set(def.kind, { def, filters: new Map(), evidence: [], count: 0 });
        const group = byKind.get(def.kind);
        group.count += 1;
        group.evidence.push(`"${filter.name}" (filter ${filter.id}): ${msg}${def.kind === 'user' ? dcUserNote(msg) : ''}`);
        if (!seen.has(def.kind)) { group.filters.set(filter.id, filter); seen.add(def.kind); }
        if (!failedKind.has(filter.id)) failedKind.set(filter.id, def.kind);
      });
    });
  }

  const jqlFindingIds = [];
  byKind.forEach(({ def, filters: affected, evidence, count }) => {
    const list = [...affected.values()];
    const subs = list.reduce((n, f) => n + subscriptionCount(f), 0);
    let severity = def.base;
    if (list.length >= 10 || subs > 0) severity = def.base === 'Medium' ? 'High' : 'Critical';
    const finding = makeFinding({
      prefix: 'JQL',
      key: `jql:${def.kind}`,
      title: def.title,
      severity,
      category: CATEGORY,
      type: def.type,
      projects: list.flatMap((f) => projectKeysIn(f.jql)),
      scope: `${plural(list.length, 'filter')}${subs ? ` · ${plural(subs, 'subscription')}` : ''}`,
      detections: count,
      impact: def.impact,
      evidence,
      objects: uniqueObjects(list, (f) => ({
        kind: 'FL', name: f.name, path: adminPath.filter(f.id),
        detail: [`Filter ${f.id}`, subscriptionCount(f) ? plural(subscriptionCount(f), 'subscription') : null].filter(Boolean).join(' · '),
      })),
      result: `JQL fails strict validation (${def.type.toLowerCase()})`,
      recommendation: def.recommendation,
      explanation: `${plural(list.length, 'saved filter')} failed strict JQL validation in Jira Cloud with the error type "${def.type}".${subs ? ` ${plural(subs, 'email subscription')} depend on them.` : ''}`,
    });
    findings.push(finding);
    jqlFindingIds.push(finding.id);
  });
  rules.push(makeRule('Filters', 'JQL parses without errors (strict validation)', parsed, failedFilters, jqlFindingIds));

  // Shared filters owned by deactivated users.
  const orphaned = filters.filter((f) => f.owner && f.owner.active === false);
  if (orphaned.length) {
    const f = makeFinding({
      prefix: 'JQL',
      key: 'jql:inactive-owner',
      title: 'Shared filters are owned by deactivated users',
      severity: 'Low',
      category: CATEGORY,
      type: 'Inactive owner',
      projects: orphaned.flatMap((x) => projectKeysIn(x.jql || '')),
      scope: plural(orphaned.length, 'filter'),
      detections: orphaned.length,
      impact: 'Nobody can edit these filters until ownership is changed; they still run for people they are shared with.',
      evidence: orphaned.map((x) => `"${x.name}" (filter ${x.id}) owned by ${x.owner.displayName || x.owner.accountId}`),
      objects: uniqueObjects(orphaned, (x) => ({ kind: 'FL', name: x.name, path: adminPath.filter(x.id), detail: `Owner ${x.owner.displayName || x.owner.accountId} (inactive)` })),
      result: 'Owner account is deactivated',
      recommendation: 'Change the owner in Filters → View all filters → ⋯ → Change owner.',
      explanation: `${plural(orphaned.length, 'shared filter')} belong to accounts that are no longer active.`,
    });
    findings.push(f);
    rules.push(makeRule('Filters', 'Filter owner is an active user', filters.length, orphaned.length, [f.id]));
  } else {
    rules.push(makeRule('Filters', 'Filter owner is an active user', filters.length, 0));
  }

  // ---------- Data Center filters ----------
  let compared = 0;
  if (snapshot) {
    if (snapshotLacks(snapshot, 'filters')) {
      rules.push(makeRule('Filters', MISSING_FILTER_RULE, 0, 0, [], true));
    } else {
      const dcShared = snapshot.data.filters.filter((f) => f.shared);
      const privateCount = snapshot.data.filters.length - dcShared.length;
      if (privateCount) {
        limitations.push(`${plural(privateCount, 'private Data Center filter')} ${privateCount === 1 ? 'was' : 'were'} not compared, because the app cannot see private filters in Cloud.`);
      }
      if (result.truncated) {
        limitations.push('Not every Cloud filter was read before the time limit, so missing filters were not reported.');
        dcShared.forEach((d) => cmp.add({ area: 'Filters', item: d.name, dc: 'Shared', cloud: 'Not read', status: 'Unavailable' }));
        rules.push(makeRule('Filters', MISSING_FILTER_RULE, 0, 0, [], true));
      } else {
        compared = dcShared.length;
        const cloudByName = new Map();
        filters.forEach((f) => {
          const k = normalizeName(f.name);
          if (!cloudByName.has(k)) cloudByName.set(k, []);
          cloudByName.get(k).push(f);
        });
        const id = findingId('JQL', 'jql:dc-missing-filter');
        const missing = [];
        dcShared.forEach((d) => {
          const owner = d.owner ? `Owner ${ownerLabel(d.owner)}` : 'Shared';
          const candidates = cloudByName.get(normalizeName(d.name)) || [];
          const c = candidates.find((x) => x.name === d.name) || candidates[0];
          if (!c) {
            missing.push(d);
            cmp.add({ area: 'Filters', item: d.name, dc: owner, cloud: 'Not found', status: 'Missing', findingId: id });
            return;
          }
          // The filter was migrated; a JQL error is reported by the JQL rules and linked from the row.
          const kind = failedKind.get(c.id);
          if (kind) {
            cmp.add({ area: 'Filters', item: d.name, dc: owner, cloud: `Filter ${c.id}`, status: 'Matched', note: 'Migrated, but the JQL fails validation in Cloud', findingId: findingId('JQL', `jql:${kind}`) });
            return;
          }
          cmp.add({ area: 'Filters', item: d.name, dc: owner, cloud: `Filter ${c.id}`, status: 'Matched', note: d.jql && !sameJql(d.jql, c.jql) ? 'JQL rewritten by the migration' : undefined });
        });
        if (missing.length) {
          findings.push(makeFinding({
            prefix: 'JQL',
            key: 'jql:dc-missing-filter',
            source: 'snapshot',
            title: 'Shared filters from Data Center are missing in Cloud',
            severity: missing.length >= 10 ? 'High' : 'Medium',
            category: CATEGORY,
            type: 'Filter not migrated',
            projects: missing.flatMap((d) => projectKeysIn(d.jql)),
            scope: plural(missing.length, 'filter'),
            detections: missing.length,
            impact: 'Boards, dashboards, email subscriptions and people who relied on these shared filters lost them in Cloud.',
            evidence: missing.map((d) => `"${d.name}"${d.owner ? ` · owner ${ownerLabel(d.owner)}` : ''}${d.jql ? ` · ${short(d.jql)}` : ''}`),
            objects: uniqueObjects(missing, (d) => ({ kind: 'FL', name: d.name, missing: true, detail: d.owner ? `Owner ${ownerLabel(d.owner)}` : 'Shared' })),
            result: 'No shared filter with this name in Cloud',
            limitation: 'A filter that is in Cloud but not shared with the app also appears as missing.',
            recommendation: 'Recreate the filters that are still needed (the JQL is in the evidence), share them again and reconnect the boards and gadgets that used them.',
            explanation: `${plural(missing.length, 'shared filter')} from the Data Center snapshot ${missing.length === 1 ? 'has' : 'have'} no filter with the same name that the app can see in Cloud.`,
          }));
        }
        rules.push(makeRule('Filters', MISSING_FILTER_RULE, dcShared.length, missing.length, missing.length ? [id] : []));
      }
    }
  }

  const dash = await checkDashboards({
    deadline, snapshot, cmp, cloudFilters: filters, cloudFiltersComplete: !result.truncated, failedKind,
  });
  findings.push(...dash.findings);
  rules.push(...dash.rules);
  unavailable.push(...dash.unavailable);
  limitations.push(...dash.limitations);

  return {
    objects: filters.length + compared + dash.objects,
    findings,
    rules,
    unavailable,
    limitations,
    comparison: snapshot ? cmp.result(snapshot.id) : null,
  };
}
