import { route } from '@forge/api';
import { paginate, safely } from '../jira';
import {
  makeFinding, makeRule, unavailableArea, plural, normalizeName, findingId, snapshotLacks,
  uniqueObjects, adminPath,
} from './common';

const CATEGORY = 'JQL & filter validation';
const DC_DASHBOARD_RULE = 'Shared Data Center dashboards exist in Cloud';
const GADGET_RULE = 'Dashboard gadgets point to working filters';

/**
 * Dashboard checks, part of JQL & filter validation.
 * Cloud alone: dashboards owned by deactivated users, and dashboards shared with projects that no longer exist.
 * With a snapshot: shared Data Center dashboards missing in Cloud, and gadgets whose filter is missing
 * or fails JQL validation in Cloud.
 * `cloudFilters` are the filters read by the JQL check (null if they could not be read) and
 * `failedKind` maps a Cloud filter ID to the kind of its JQL error.
 */
export async function checkDashboards({
  deadline, snapshot, cmp, cloudFilters, cloudFiltersComplete, failedKind,
}) {
  const findings = [];
  const rules = [];
  const unavailable = [];
  const limitations = [];

  const res = await safely(
    () => paginate((s, m) => route`/rest/api/3/dashboard/search?expand=owner,sharePermissions&startAt=${s}&maxResults=${m}`, { pageSize: 50, deadline }),
    (e) => unavailable.push(unavailableArea('Dashboards', e)),
  );
  const dashboards = res ? res.items : null;
  if (res && res.truncated) limitations.push(`Only ${dashboards.length} of ${res.total} dashboards were checked before the time limit.`);

  if (!dashboards) {
    rules.push(makeRule('Dashboards', 'Dashboard owner is an active user', 0, 0, [], true));
  } else {
    // Dashboards owned by deactivated users.
    const orphaned = dashboards.filter((d) => d.owner && d.owner.active === false);
    if (orphaned.length) {
      const f = makeFinding({
        prefix: 'JQL',
        key: 'jql:dashboard-inactive-owner',
        title: 'Dashboards are owned by deactivated users',
        severity: 'Low',
        category: CATEGORY,
        type: 'Inactive dashboard owner',
        scope: plural(orphaned.length, 'dashboard'),
        detections: orphaned.length,
        impact: 'Nobody can edit these dashboards or fix their gadgets until ownership is changed.',
        evidence: orphaned.map((d) => `"${d.name}" (dashboard ${d.id}) owned by ${d.owner.displayName || d.owner.accountId}`),
        objects: uniqueObjects(orphaned, (d) => ({ kind: 'DB', name: d.name, path: adminPath.dashboard(d.id), detail: `Owner ${d.owner.displayName || d.owner.accountId} (inactive)` })),
        result: 'Owner account is deactivated',
        recommendation: 'Change the owner in Dashboards → View all dashboards → ⋯ → Change owner.',
        explanation: `${plural(orphaned.length, 'dashboard')} belong to accounts that are no longer active.`,
      });
      findings.push(f);
      rules.push(makeRule('Dashboards', 'Dashboard owner is an active user', dashboards.length, orphaned.length, [f.id]));
    } else {
      rules.push(makeRule('Dashboards', 'Dashboard owner is an active user', dashboards.length, 0));
    }

    // Dashboards shared with a project that Jira no longer knows.
    const lostShares = dashboards.filter((d) => (d.sharePermissions || []).some((p) => p.type === 'project-unknown'));
    if (lostShares.length) {
      const f = makeFinding({
        prefix: 'JQL',
        key: 'jql:dashboard-unknown-project',
        title: 'Dashboards are shared with projects that no longer exist',
        severity: 'Medium',
        category: CATEGORY,
        type: 'Broken dashboard sharing',
        scope: plural(lostShares.length, 'dashboard'),
        detections: lostShares.length,
        impact: 'People who could see these dashboards through the project no longer can, so team dashboards appear to be missing.',
        evidence: lostShares.map((d) => `"${d.name}" (dashboard ${d.id}) is shared with a project that cannot be found`),
        objects: uniqueObjects(lostShares, (d) => ({ kind: 'DB', name: d.name, path: adminPath.dashboard(d.id), detail: 'Shared with a missing project' })),
        result: 'Shared with a project that no longer exists',
        recommendation: 'Edit the dashboard\'s sharing and share it with the project that replaced the old one, or with a group.',
        explanation: `${plural(lostShares.length, 'dashboard')} keep a share to a project that is not on the site.`,
      });
      findings.push(f);
      rules.push(makeRule('Dashboards', 'Dashboard shares point to existing projects', dashboards.length, lostShares.length, [f.id]));
    } else {
      rules.push(makeRule('Dashboards', 'Dashboard shares point to existing projects', dashboards.length, 0));
    }
  }

  let compared = 0;
  if (snapshot) {
    if (snapshotLacks(snapshot, 'dashboards')) {
      [DC_DASHBOARD_RULE, GADGET_RULE].forEach((r) => rules.push(makeRule('Dashboards', r, 0, 0, [], true)));
    } else {
      compared = compareDashboards({
        snapshot, cmp, findings, rules, limitations, dashboards, dashboardsComplete: Boolean(res && !res.truncated),
        cloudFilters, cloudFiltersComplete, failedKind,
      });
    }
  }
  return { findings, rules, unavailable, limitations, objects: (dashboards ? dashboards.length : 0) + compared };
}

function compareDashboards({
  snapshot, cmp, findings, rules, limitations, dashboards, dashboardsComplete, cloudFilters, cloudFiltersComplete, failedKind,
}) {
  const dcShared = snapshot.data.dashboards.filter((d) => d.shared);
  const privateCount = snapshot.data.dashboards.length - dcShared.length;
  if (privateCount) limitations.push(`${plural(privateCount, 'private Data Center dashboard')} ${privateCount === 1 ? 'was' : 'were'} not compared, because the app cannot see private dashboards in Cloud.`);

  // Data Center filter names, for gadgets that refer to a filter by ID.
  const dcFilterName = new Map((snapshot.has('filters') ? snapshot.data.filters : []).filter((f) => f.id).map((f) => [String(f.id), f.name]));
  const cloudFilterByName = new Map();
  (cloudFilters || []).forEach((f) => {
    const k = normalizeName(f.name);
    if (!cloudFilterByName.has(k)) cloudFilterByName.set(k, []);
    cloudFilterByName.get(k).push(f);
  });
  // The Cloud filter with the same name, preferring an exact match over a "(migrated)" copy.
  const cloudFilter = (name) => {
    const list = cloudFilterByName.get(normalizeName(name)) || [];
    return list.find((f) => f.name === name) || list[0];
  };
  const cloudByName = new Map();
  (dashboards || []).forEach((d) => {
    const k = normalizeName(d.name);
    if (!cloudByName.has(k)) cloudByName.set(k, []);
    cloudByName.get(k).push(d);
  });

  const missingId = findingId('JQL', 'jql:dc-missing-dashboard');
  const gadgetId = findingId('JQL', 'jql:dc-gadget-filter');
  const missing = [];
  const broken = [];
  let gadgetsChecked = 0;
  const canCompareDashboards = dashboards && dashboardsComplete;
  const canCompareGadgets = cloudFilters && cloudFiltersComplete;
  if (!canCompareDashboards) limitations.push('Cloud dashboards could not all be read, so missing dashboards were not reported.');
  if (!canCompareGadgets) limitations.push('Cloud filters could not all be read, so gadget filters were not compared.');

  dcShared.forEach((d) => {
    const gadgetIssues = [];
    if (canCompareGadgets) {
      d.gadgets.forEach((g) => {
        // Data Center gadget preferences write the ID as filter-10200.
        const name = g.filterName || (g.filterId && dcFilterName.get(String(g.filterId).replace(/^filter-/i, '')));
        if (!name) return;
        gadgetsChecked += 1;
        const c = cloudFilter(name);
        const label = g.title || g.type || 'gadget';
        if (!c) gadgetIssues.push({ d, label, filter: name, problem: 'is not in Cloud' });
        else if (failedKind.has(c.id)) gadgetIssues.push({ d, label, filter: name, problem: `fails JQL validation in Cloud (filter ${c.id})`, kind: failedKind.get(c.id) });
      });
    }
    broken.push(...gadgetIssues);
    const gadgetNote = gadgetIssues.length ? `${plural(gadgetIssues.length, 'gadget')} with a broken filter` : undefined;
    if (!canCompareDashboards) {
      cmp.add({ area: 'Dashboards', item: d.name, dc: plural(d.gadgets.length, 'gadget'), cloud: 'Not read', status: 'Unavailable' });
      return;
    }
    const c = (cloudByName.get(normalizeName(d.name)) || []).sort((a, b) => Number(b.name === d.name) - Number(a.name === d.name))[0];
    if (!c) {
      missing.push(d);
      cmp.add({ area: 'Dashboards', item: d.name, dc: plural(d.gadgets.length, 'gadget'), cloud: 'Not found', status: 'Missing', findingId: missingId, note: gadgetNote });
      return;
    }
    cmp.add({
      area: 'Dashboards',
      item: d.name,
      dc: plural(d.gadgets.length, 'gadget'),
      cloud: `Dashboard ${c.id}`,
      status: gadgetIssues.length ? 'Mismatched' : 'Matched',
      note: gadgetNote || (c.name !== d.name ? `Cloud name "${c.name}"` : undefined),
      findingId: gadgetIssues.length ? gadgetId : undefined,
    });
  });

  if (missing.length) {
    findings.push(makeFinding({
      prefix: 'JQL',
      key: 'jql:dc-missing-dashboard',
      source: 'snapshot',
      title: 'Shared dashboards from Data Center are missing in Cloud',
      severity: missing.length >= 10 ? 'High' : 'Medium',
      category: CATEGORY,
      type: 'Dashboard not migrated',
      scope: plural(missing.length, 'dashboard'),
      detections: missing.length,
      impact: 'Teams that used these dashboards to track work lost them, along with the reports their gadgets showed.',
      evidence: missing.map((d) => `"${d.name}"${d.owner ? ` · owner ${d.owner}` : ''} · ${plural(d.gadgets.length, 'gadget')}`),
      objects: uniqueObjects(missing, (d) => ({ kind: 'DB', name: d.name, missing: true, detail: plural(d.gadgets.length, 'gadget') })),
      result: 'No shared dashboard with this name in Cloud',
      limitation: 'A dashboard that is in Cloud but not shared with the app also appears as missing.',
      recommendation: 'Recreate the dashboards that are still needed, or migrate them again, then share them with the same groups or projects.',
      explanation: `${plural(missing.length, 'shared dashboard')} from the Data Center snapshot ${missing.length === 1 ? 'has' : 'have'} no dashboard with the same name that the app can see in Cloud.`,
    }));
  }
  if (broken.length) {
    const lost = broken.filter((b) => !b.kind);
    findings.push(makeFinding({
      prefix: 'JQL',
      key: 'jql:dc-gadget-filter',
      source: 'snapshot',
      title: 'Dashboard gadgets point to filters that are missing or broken in Cloud',
      severity: 'High',
      category: CATEGORY,
      type: 'Broken gadget filter',
      scope: `${plural(broken.length, 'gadget')} · ${plural(new Set(broken.map((b) => b.d.name)).size, 'dashboard')}`,
      detections: broken.length,
      impact: lost.length
        ? 'These gadgets show an error or no data, because the filter they are built on did not reach Cloud or no longer runs.'
        : 'These gadgets show an error, because the filter they are built on fails in Cloud.',
      evidence: broken.map((b) => `Dashboard "${b.d.name}" · gadget "${b.label}" → filter "${b.filter}" ${b.problem}`),
      objects: uniqueObjects(broken, (b) => {
        const c = (cloudByName.get(normalizeName(b.d.name)) || [])[0];
        return c
          ? { kind: 'DB', name: c.name, path: adminPath.dashboard(c.id), unit: 'broken gadget' }
          : { kind: 'DB', name: b.d.name, missing: true, unit: 'broken gadget' };
      }),
      result: 'Gadget filter missing or failing in Cloud',
      recommendation: 'Fix or recreate each filter (see the related filter findings), then edit the gadget and select the filter again.',
      explanation: `${plural(broken.length, 'gadget')} on Data Center dashboards use a filter that is missing in Cloud or fails JQL validation there.`,
    }));
  }
  rules.push(makeRule('Dashboards', DC_DASHBOARD_RULE, canCompareDashboards ? dcShared.length : 0, missing.length, missing.length ? [missingId] : [], !canCompareDashboards));
  rules.push(makeRule('Dashboards', GADGET_RULE, gadgetsChecked, broken.length, broken.length ? [gadgetId] : [], !canCompareGadgets));
  return dcShared.length;
}
