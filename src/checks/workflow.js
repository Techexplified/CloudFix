import { route } from '@forge/api';
import { jira, paginate, safely } from '../jira';
import {
  makeFinding, makeRule, unavailableArea, normalizeName, isMigratedName, plural,
  comparison, findingId, snapshotLacks, statusCategoryKey, uniqueObjects, adminPath,
} from './common';

const CATEGORY = 'Workflow integrity';

// Flattens a transition's condition tree into a list of rules.
function conditionRules(group) {
  if (!group) return [];
  return [
    ...(group.conditions || group.rules || []),
    ...(group.conditionGroups || []).flatMap(conditionRules),
  ];
}

const ruleKeyOf = (r) => (r && (r.ruleKey || r.type)) || '';
const isAppRule = (key) => key && !/^system:/i.test(key) && /^(connect|forge)[:_-]|:/i.test(key);
const appOf = (key) => key.split(':').slice(0, 2).join(':');

// Data Center rules: the app is given by the exporter, or guessed from a class outside Jira's own packages.
const SYSTEM_PACKAGES = /^(com\.atlassian\.(jira|servicedesk|greenhopper)|com\.pyxis\.greenhopper|com\.opensymphony)\b/i;
function dcAppOf(r) {
  if (r.app) return SYSTEM_PACKAGES.test(r.app) ? null : r.app;
  if (!r.type.includes('.') || SYSTEM_PACKAGES.test(r.type)) return null;
  return r.type.split('.').slice(0, 3).join('.');
}
// Permission validators are checked by Jira Cloud's transition permissions instead.
const isComparableValidator = (r) => !dcAppOf(r) && !/PermissionValidator$/i.test(r.type);

const RULE_KINDS = [
  { kind: 'validators', label: 'validators', cloud: (t) => t.validators || [] },
  { kind: 'conditions', label: 'conditions', cloud: (t) => conditionRules(t.conditions) },
  { kind: 'postFunctions', label: 'post functions', cloud: (t) => t.actions || [] },
];

const wfName = (wf) => (wf.id && wf.id.name) || wf.name;

export async function runWorkflowCheck({ deadline, snapshot = null }) {
  const unavailable = [];
  const limitations = [];
  const rules = [];
  const findings = [];

  // Project ID → key, for the "affected projects" column.
  const projects = await safely(
    () => paginate((s, m) => route`/rest/api/3/project/search?startAt=${s}&maxResults=${m}`, { pageSize: 50, deadline }),
    (e) => unavailable.push(unavailableArea('Projects', e)),
  );
  const projectKey = new Map((projects ? projects.items : []).map((p) => [String(p.id), p.key]));

  // All statuses on the site.
  const statusResult = await safely(
    () => paginate((s, m) => route`/rest/api/3/statuses/search?startAt=${s}&maxResults=${m}`, { pageSize: 200, deadline }),
    (e) => unavailable.push(unavailableArea('Statuses', e)),
  );
  // Statuses that belong to team-managed spaces (for example their own "To Do") are listed by
  // /status, which returns every status used by an active workflow.
  const allStatuses = await safely(() => jira(route`/rest/api/3/status`));
  const statuses = mergeStatuses(statusResult ? statusResult.items : [], Array.isArray(allStatuses) ? allStatuses : []);
  const globalStatuses = statuses.filter(isGlobalStatus);

  // Workflows with transitions and the projects that use them.
  const wfResult = await safely(
    () => paginate(
      (s, m) => route`/rest/api/3/workflows/search?expand=values.transitions,values.usages&startAt=${s}&maxResults=${m}`,
      { pageSize: 50, deadline },
    ),
    (e) => unavailable.push(unavailableArea('Workflows', e)),
  );
  const workflows = wfResult ? wfResult.items : [];

  // Status references known on the site (by reference and by ID), and their names.
  const knownRefs = new Set();
  const statusNameByRef = new Map();
  statuses.forEach((s) => {
    [s.id, s.statusReference].filter(Boolean).forEach((ref) => {
      knownRefs.add(String(ref));
      statusNameByRef.set(String(ref), s.name);
    });
  });

  if (!wfResult) {
    rules.push(makeRule('Workflows', 'Transitions point to existing statuses', 0, 0, [], true));
  } else {
    if (wfResult.truncated) limitations.push(`Only ${workflows.length} of ${wfResult.total} workflows were checked before the time limit.`);
    const projectsOf = (wf) => (wf.usages || []).map((u) => projectKey.get(String(u.projectId))).filter(Boolean);

    const broken = [];
    const appRules = new Map();
    let transitionCount = 0;

    workflows.forEach((wf) => {
      const name = wfName(wf);
      const own = new Set();
      (wf.statuses || []).forEach((s) => {
        if (s.statusReference) own.add(String(s.statusReference));
        if (s.id) own.add(String(s.id));
      });
      const resolvable = (ref) => !ref || own.has(String(ref)) || knownRefs.has(String(ref));

      (wf.transitions || []).forEach((t) => {
        transitionCount += 1;
        const to = t.toStatusReference || (t.to && (t.to.statusReference || t.to.id));
        const froms = (t.links || []).map((l) => l.fromStatusReference).filter(Boolean);
        [to, ...froms].forEach((ref) => {
          if (ref && !resolvable(ref)) broken.push({ wf: name, transition: t.name, ref, projects: projectsOf(wf) });
        });

        [...(t.validators || []), ...(t.actions || []), ...conditionRules(t.conditions)].forEach((r) => {
          const key = ruleKeyOf(r);
          if (!isAppRule(key)) return;
          const app = appOf(key);
          if (!appRules.has(app)) appRules.set(app, []);
          appRules.get(app).push({ wf: name, transition: t.name, key, projects: projectsOf(wf) });
        });
      });
    });

    // 1. Transitions that point to statuses that do not exist.
    if (broken.length) {
      const f = makeFinding({
        prefix: 'WF',
        key: 'workflow:missing-status',
        title: 'Workflow transitions point to statuses that do not exist',
        severity: 'Critical',
        category: CATEGORY,
        type: 'Missing status',
        projects: broken.flatMap((b) => b.projects),
        scope: `${plural(broken.length, 'transition')} · ${plural(new Set(broken.map((b) => b.wf)).size, 'workflow')}`,
        detections: broken.length,
        impact: 'Issues cannot move through these transitions, which blocks work in every project that uses the workflow.',
        evidence: broken.map((b) => `${b.wf} · transition "${b.transition}" → status ${b.ref}`),
        objects: uniqueObjects(broken, (b) => ({ kind: 'WF', name: b.wf, path: adminPath.workflow(b.wf), unit: 'broken transition' })),
        result: 'Target status not found in Cloud',
        recommendation: 'Create or map the missing status, then edit the workflow so each transition targets an existing status.',
        explanation: 'Some workflow transitions reference a status that Jira Cloud cannot find.',
      });
      findings.push(f);
      rules.push(makeRule('Workflows', 'Transitions point to existing statuses', transitionCount, broken.length, [f.id]));
    } else {
      rules.push(makeRule('Workflows', 'Transitions point to existing statuses', transitionCount, 0));
    }

    // 2. Rules provided by apps.
    const appIds = [];
    appRules.forEach((uses, app) => {
      const f = makeFinding({
        prefix: 'WF',
        key: `workflow:app-rule:${app}`,
        title: `Workflow rules depend on an app (${app})`,
        severity: 'Medium',
        category: CATEGORY,
        type: 'App-provided rule',
        projects: uses.flatMap((u) => u.projects),
        scope: `${plural(uses.length, 'rule')} · ${plural(new Set(uses.map((u) => u.wf)).size, 'workflow')}`,
        detections: uses.length,
        impact: 'If the app is not installed, licensed and configured in Cloud, these conditions, validators or post functions are skipped or block the transition.',
        evidence: uses.map((u) => `${u.wf} · "${u.transition}" uses ${u.key}`),
        objects: uniqueObjects(uses, (u) => ({ kind: 'WF', name: u.wf, path: adminPath.workflow(u.wf), unit: 'app rule' })),
        result: `Needs ${app} installed in Cloud`,
        limitation: 'The Jira API does not list installed Marketplace apps, so the app itself could not be verified.',
        recommendation: 'Confirm the app is installed and configured in Cloud, then test each listed transition.',
        explanation: `${plural(uses.length, 'workflow rule')} come from ${app} rather than from Jira itself.`,
      });
      findings.push(f);
      appIds.push(f.id);
    });
    const ruleTotal = [...appRules.values()].reduce((n, u) => n + u.length, 0);
    rules.push(makeRule('Workflows', 'Workflow rules provided by apps (needs verification)', transitionCount, ruleTotal, appIds));
  }

  // 3. Duplicate status names. Team-managed spaces each have their own copies, which is expected.
  const byName = new Map();
  globalStatuses.forEach((s) => {
    const key = normalizeName(s.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(s);
  });
  const dupStatuses = [...byName.values()].filter((g) => g.length > 1);
  if (dupStatuses.length) {
    const count = dupStatuses.reduce((n, g) => n + g.length, 0);
    const f = makeFinding({
      prefix: 'WF',
      key: 'workflow:duplicate-status',
      title: 'Duplicate statuses with the same name',
      severity: dupStatuses.some((g) => g.some((s) => isMigratedName(s.name))) ? 'Medium' : 'Low',
      category: CATEGORY,
      type: 'Duplicate status',
      scope: `${plural(dupStatuses.length, 'status name')} · ${plural(count, 'status', 'statuses')}`,
      detections: count,
      impact: 'Filters and reports that search by status name match only one of the copies, and boards may show the wrong column.',
      evidence: dupStatuses.map((g) => g.map((s) => `${s.name} (ID ${s.id})`).join(' · ')),
      objects: uniqueObjects(dupStatuses.flat(), (s) => ({ kind: 'ST', name: s.name, detail: `ID ${s.id}`, path: adminPath.statuses() })),
      result: 'Same name used by several statuses',
      recommendation: 'Keep one status per name, update workflows to use it and delete the extra copies.',
      explanation: `${plural(dupStatuses.length, 'status name')} exist more than once on the site.`,
    });
    findings.push(f);
    rules.push(makeRule('Statuses', 'Status names are unique', globalStatuses.length, count, [f.id]));
  } else {
    rules.push(makeRule('Statuses', 'Status names are unique', globalStatuses.length, 0, [], !statusResult));
  }

  // 4. Workflows not used by any project.
  if (wfResult) {
    const unused = workflows.filter((wf) => Array.isArray(wf.usages) && wf.usages.length === 0).map(wfName);
    if (unused.length) {
      const f = makeFinding({
        prefix: 'WF',
        key: 'workflow:unused',
        title: 'Workflows are not used by any project',
        severity: 'Low',
        category: CATEGORY,
        type: 'Unused workflow',
        scope: plural(unused.length, 'workflow'),
        detections: unused.length,
        impact: 'Unused copies make it harder to find the workflow a project really uses, and are often leftovers from migration.',
        evidence: unused.map((n) => n),
        objects: uniqueObjects(unused, (n) => ({ kind: 'WF', name: n, path: adminPath.workflow(n), detail: 'Not used by any project' })),
        result: 'Not used by any project',
        recommendation: 'Confirm each workflow is not needed, then delete it to keep the configuration clean.',
        explanation: `${plural(unused.length, 'workflow')} are not linked to any project through a workflow scheme.`,
      });
      findings.push(f);
      rules.push(makeRule('Workflows', 'Workflow is used by at least one project', workflows.length, unused.length, [f.id]));
    } else {
      rules.push(makeRule('Workflows', 'Workflow is used by at least one project', workflows.length, 0));
    }
  }

  const cmp = comparison();
  let compared = 0;
  if (snapshot) {
    compared = compareWithSnapshot({
      snapshot, cmp, findings, rules, limitations, projects, statuses, statusOk: Boolean(statusResult),
      workflows, workflowsOk: Boolean(wfResult) && !wfResult.truncated, statusNameByRef,
    });
  }

  return {
    objects: workflows.length + statuses.length + compared,
    findings,
    rules,
    unavailable,
    limitations,
    comparison: snapshot ? cmp.result(snapshot.id) : null,
  };
}

const isGlobalStatus = (s) => !s.scope || String(s.scope.type || '').toUpperCase() === 'GLOBAL';

/** Joins the two status lists by ID. */
function mergeStatuses(searched, listed) {
  const byId = new Map();
  searched.forEach((s) => byId.set(String(s.id), s));
  listed.forEach((s) => {
    const id = String(s.id);
    if (byId.has(id)) return;
    byId.set(id, { id, name: s.name, statusCategory: s.statusCategory, scope: s.scope });
  });
  return [...byId.values()];
}

/** Compares the Data Center statuses and workflows with Cloud. Returns how many Data Center entries were compared. */
function compareWithSnapshot({
  snapshot, cmp, findings, rules, limitations, projects, statuses, statusOk, workflows, workflowsOk, statusNameByRef,
}) {
  let compared = 0;
  const cloudKeys = projects ? new Set(projects.items.map((p) => String(p.key).toUpperCase())) : null;

  // Data Center workflows worth comparing: used by a project that exists in Cloud.
  const dcWorkflows = snapshot.has('workflows') ? snapshot.data.workflows : [];
  const hasUsage = dcWorkflows.some((w) => w.projects.length);
  const inScope = !hasUsage ? dcWorkflows
    : dcWorkflows.filter((w) => w.projects.length && (!cloudKeys || w.projects.some((k) => cloudKeys.has(k))));
  if (snapshot.has('workflows')) {
    if (!hasUsage && dcWorkflows.length) limitations.push('The snapshot does not say which projects use each workflow, so every Data Center workflow was compared.');
    const unusedDc = hasUsage ? dcWorkflows.filter((w) => !w.projects.length).length : 0;
    const notMigrated = dcWorkflows.length - inScope.length - unusedDc;
    if (unusedDc) limitations.push(`${plural(unusedDc, 'Data Center workflow')} not used by any project ${unusedDc === 1 ? 'was' : 'were'} not compared.`);
    if (notMigrated) limitations.push(`${plural(notMigrated, 'Data Center workflow')} ${notMigrated === 1 ? 'was' : 'were'} not compared because none of ${notMigrated === 1 ? 'its' : 'their'} projects exist in Cloud.`);
  }

  // ---------- statuses ----------
  const statusRules = ['Data Center statuses exist in Cloud', 'Status categories match Data Center'];
  if (snapshotLacks(snapshot, 'statuses') || !statusOk) {
    statusRules.forEach((r) => rules.push(makeRule('Statuses', r, 0, 0, [], true)));
    if (!statusOk && snapshot.has('statuses')) {
      snapshot.data.statuses.forEach((s) => cmp.add({ area: 'Statuses', item: s.name, dc: s.category || '—', cloud: 'Not read', status: 'Unavailable' }));
    }
  } else {
    const dcStatuses = snapshot.data.statuses;
    compared += dcStatuses.length;
    const cloudByName = new Map();
    statuses.forEach((s) => { const k = normalizeName(s.name); if (!cloudByName.has(k)) cloudByName.set(k, []); cloudByName.get(k).push(s); });
    // Prefer the same name, then the same category, then a global status.
    const pick = (dc) => {
      const list = cloudByName.get(normalizeName(dc.name));
      if (!list) return null;
      const cat = statusCategoryKey(dc.category);
      const rank = (c) => (c.name === dc.name ? 4 : c.name.toLowerCase() === dc.name.toLowerCase() ? 3 : 0)
        + (cat && statusCategoryKey(c.statusCategory) === cat ? 2 : 0) + (isGlobalStatus(c) ? 1 : 0);
      return list.slice().sort((a, b) => rank(b) - rank(a))[0];
    };
    const used = new Set(inScope.flatMap((w) => [...w.statuses, ...w.transitions.flatMap((t) => [t.to, ...t.from])]).map(normalizeName));
    const missingId = findingId('WF', 'workflow:dc-missing-status');
    const categoryId = findingId('WF', 'workflow:dc-status-category');
    const missing = [];
    const recategorized = [];
    dcStatuses.forEach((s) => {
      const c = pick(s);
      const dcCat = statusCategoryKey(s.category);
      if (!c) {
        missing.push(s);
        cmp.add({ area: 'Statuses', item: s.name, dc: dcCat || '—', cloud: 'Not found', status: 'Missing', findingId: missingId, note: used.has(normalizeName(s.name)) ? 'Used by a compared workflow' : undefined });
        return;
      }
      const cloudCat = statusCategoryKey(c.statusCategory);
      if (dcCat && cloudCat && dcCat !== cloudCat) {
        recategorized.push({ s, c, dcCat, cloudCat });
        cmp.add({ area: 'Statuses', item: s.name, dc: dcCat, cloud: cloudCat, status: 'Mismatched', note: 'Status category changed', findingId: categoryId });
        return;
      }
      cmp.add({ area: 'Statuses', item: s.name, dc: dcCat || '—', cloud: cloudCat || '—', status: 'Matched', note: c.name !== s.name ? `Cloud name "${c.name}"` : undefined });
    });
    if (missing.length) {
      const usedMissing = missing.filter((s) => used.has(normalizeName(s.name)));
      findings.push(makeFinding({
        prefix: 'WF',
        key: 'workflow:dc-missing-status',
        source: 'snapshot',
        title: 'Statuses from Data Center are missing in Cloud',
        severity: usedMissing.length ? 'High' : 'Medium',
        category: CATEGORY,
        type: 'Status not migrated',
        projects: inScope.filter((w) => w.statuses.some((n) => missing.some((s) => normalizeName(s.name) === normalizeName(n)))).flatMap((w) => w.projects),
        scope: `${plural(missing.length, 'status', 'statuses')}${usedMissing.length ? ` · ${usedMissing.length} used by workflows` : ''}`,
        detections: missing.length,
        impact: 'Issues that were in these statuses were moved to another status during migration, and boards, filters and reports that use the status names no longer match.',
        evidence: missing.map((s) => `${s.name}${s.category ? ` (${statusCategoryKey(s.category) || s.category})` : ''}${used.has(normalizeName(s.name)) ? ' · used by a workflow' : ''}`),
        objects: uniqueObjects(missing, (s) => ({
          kind: 'ST', name: s.name, missing: true, path: adminPath.statuses(),
          detail: [statusCategoryKey(s.category), used.has(normalizeName(s.name)) ? 'Used by a workflow' : null].filter(Boolean).join(' · '),
        })),
        result: 'No status with this name in Cloud',
        recommendation: 'Create the missing statuses (or decide which Cloud status replaces each one), add them to the workflows, then update boards and filters.',
        explanation: `${plural(missing.length, 'status', 'statuses')} in the Data Center snapshot ${missing.length === 1 ? 'has' : 'have'} no status with the same name in Jira Cloud.`,
      }));
    }
    if (recategorized.length) {
      findings.push(makeFinding({
        prefix: 'WF',
        key: 'workflow:dc-status-category',
        source: 'snapshot',
        title: 'Statuses changed category during migration',
        severity: 'Medium',
        category: CATEGORY,
        type: 'Status category changed',
        scope: plural(recategorized.length, 'status', 'statuses'),
        detections: recategorized.length,
        impact: 'Boards, sprint reports and "resolved" counts use the status category, so issues in these statuses are counted as open or done differently than before.',
        evidence: recategorized.map(({ s, dcCat, cloudCat }) => `${s.name}: ${dcCat} in Data Center → ${cloudCat} in Cloud`),
        objects: uniqueObjects(recategorized, ({ c, dcCat, cloudCat }) => ({ kind: 'ST', name: c.name, path: adminPath.statuses(), detail: `${dcCat} in Data Center → ${cloudCat} in Cloud` })),
        result: 'Status category differs in Cloud',
        recommendation: 'Change the status category back in Settings → Issues → Statuses, or confirm the new category is intended.',
        explanation: `${plural(recategorized.length, 'status', 'statuses')} belong to a different status category in Cloud than in Data Center.`,
      }));
    }
    rules.push(makeRule('Statuses', statusRules[0], dcStatuses.length, missing.length, missing.length ? [missingId] : []));
    rules.push(makeRule('Statuses', statusRules[1], dcStatuses.length - missing.length, recategorized.length, recategorized.length ? [categoryId] : []));
  }

  // ---------- workflows and transitions ----------
  const wfRules = [
    'Data Center workflows exist in Cloud',
    'Data Center transitions exist in Cloud',
    'Transitions keep their target status',
    'App rules from Data Center are present in Cloud',
    'Validators from Data Center are present in Cloud',
  ];
  if (snapshotLacks(snapshot, 'workflows') || !workflowsOk) {
    if (snapshot.has('workflows') && !workflowsOk) {
      limitations.push('Cloud workflows could not be read completely, so the Data Center workflows were not compared.');
      inScope.forEach((w) => cmp.add({ area: 'Workflows', item: w.name, dc: plural(w.transitions.length, 'transition'), cloud: 'Not read', status: 'Unavailable' }));
    }
    wfRules.forEach((r) => rules.push(makeRule('Workflows', r, 0, 0, [], true)));
    return compared;
  }

  compared += inScope.length;
  const cloudByName = new Map();
  workflows.forEach((wf) => { const k = normalizeName(wfName(wf)); if (!cloudByName.has(k)) cloudByName.set(k, []); cloudByName.get(k).push(wf); });
  // Several Cloud workflows can share a name (team-managed spaces have their own). Prefer one
  // used by the same projects, then the same name.
  const keyOfProject = new Map((projects ? projects.items : []).map((p) => [String(p.id), String(p.key).toUpperCase()]));
  const pickWorkflow = (w) => {
    const list = cloudByName.get(normalizeName(w.name));
    if (!list) return null;
    const dcKeys = new Set(w.projects.map((k) => String(k).toUpperCase()));
    const rank = (c) => ((c.usages || []).some((u) => dcKeys.has(keyOfProject.get(String(u.projectId)))) ? 2 : 0) + (wfName(c) === w.name ? 1 : 0);
    return list.slice().sort((a, b) => rank(b) - rank(a))[0];
  };
  const statusName = (ref) => (ref ? statusNameByRef.get(String(ref)) || String(ref) : '');

  const ids = {
    missingWf: findingId('WF', 'workflow:dc-missing-workflow'),
    missingT: findingId('WF', 'workflow:dc-missing-transition'),
    target: findingId('WF', 'workflow:dc-transition-target'),
    app: findingId('WF', 'workflow:dc-app-rules'),
    validators: findingId('WF', 'workflow:dc-validators'),
  };
  const missingWf = [];
  const missingT = [];
  const targetDiff = [];
  const appDrop = [];
  const validatorDrop = [];
  let transitionsCompared = 0;

  inScope.forEach((w) => {
    const cw = pickWorkflow(w);
    if (!cw) {
      missingWf.push(w);
      cmp.add({ area: 'Workflows', item: w.name, dc: plural(w.transitions.length, 'transition'), cloud: 'Not found', status: 'Missing', findingId: ids.missingWf, note: w.projects.length ? `Projects ${w.projects.slice(0, 4).join(', ')}${w.projects.length > 4 ? ' …' : ''}` : undefined });
      return;
    }
    const cloudTransitions = (cw.transitions || []).map((t) => ({
      raw: t,
      name: t.name,
      to: statusName(t.toStatusReference || (t.to && (t.to.statusReference || t.to.id))),
      from: (t.links || []).map((l) => normalizeName(statusName(l.fromStatusReference))).sort().join('|'),
    }));
    // Workflows often have several transitions with the same name (for example "Done" from
    // different statuses). Pick the Cloud transition that best matches the Data Center one.
    const matchScore = (dt, ct) => {
      let s = 0;
      if (ct.to === dt.to) s += 8;
      else if (normalizeName(ct.to) === normalizeName(dt.to)) s += 4;
      if (ct.from === dt.from.map(normalizeName).sort().join('|')) s += 2;
      if ((ct.raw.validators || []).length === dt.validators.length) s += 1;
      return s;
    };
    let differences = 0;
    w.transitions.forEach((dt) => {
      transitionsCompared += 1;
      const item = `${w.name} · ${dt.name}`;
      const candidates = cloudTransitions.filter((ct) => normalizeName(ct.name) === normalizeName(dt.name));
      if (candidates.length === 0) {
        differences += 1;
        missingT.push({ w, dt, cw });
        cmp.add({ area: 'Transitions', item, dc: dt.to ? `→ ${dt.to}` : 'Present', cloud: 'Not found', status: 'Missing', findingId: ids.missingT });
        return;
      }
      const ranked = candidates.slice().sort((a, b) => matchScore(dt, b) - matchScore(dt, a));
      const best = ranked.find((c) => !dt.to || normalizeName(c.to) === normalizeName(dt.to));
      const ct = best || ranked[0];
      let ok = true;
      if (!best) {
        ok = false;
        targetDiff.push({ w, dt, ct, cw });
        cmp.add({ area: 'Transitions', item, dc: `→ ${dt.to}`, cloud: `→ ${ct.to || 'unknown'}`, status: 'Mismatched', note: 'Target status changed', findingId: ids.target });
      }
      RULE_KINDS.forEach(({ kind, label, cloud }) => {
        const dcApp = dt[kind].filter(dcAppOf);
        const cloudApp = cloud(ct.raw).filter((r) => isAppRule(ruleKeyOf(r)));
        if (dcApp.length > cloudApp.length) {
          ok = false;
          appDrop.push({ w, dt, cw, label, kind, dcApp, cloudCount: cloudApp.length });
          const apps = [...new Set(dcApp.map(dcAppOf))];
          cmp.add({ area: 'Transitions', item: `${item} · app ${label}`, dc: `${dcApp.length} (${apps.join(', ')})`, cloud: String(cloudApp.length), status: 'Mismatched', note: 'App rules not carried over', findingId: ids.app });
        }
      });
      const dcValidators = dt.validators.filter(isComparableValidator);
      const cloudValidators = (ct.raw.validators || []).filter((r) => !isAppRule(ruleKeyOf(r)));
      if (dcValidators.length > cloudValidators.length) {
        ok = false;
        validatorDrop.push({ w, dt, cw, dcValidators, cloudCount: cloudValidators.length });
        cmp.add({ area: 'Transitions', item: `${item} · validators`, dc: String(dcValidators.length), cloud: String(cloudValidators.length), status: 'Mismatched', note: 'Validators not carried over', findingId: ids.validators });
      }
      if (!ok) differences += 1;
    });
    if (differences === 0) {
      cmp.add({ area: 'Workflows', item: w.name, dc: plural(w.transitions.length, 'transition'), cloud: plural(cloudTransitions.length, 'transition'), status: 'Matched', note: wfName(cw) !== w.name ? `Cloud name "${wfName(cw)}"` : undefined });
    }
  });

  const usedProjects = (list) => list.flatMap((x) => (x.w || x).projects);
  const projectsNote = (w) => (w.projects.length ? `Used by ${w.projects.slice(0, 4).join(', ')}${w.projects.length > 4 ? ' …' : ''}` : null);
  // The Cloud workflows that matched Data Center ones, listed once each.
  const cloudWorkflows = (list, unit) => uniqueObjects(list, ({ w, cw }) => ({
    kind: 'WF', name: wfName(cw), path: adminPath.workflow(wfName(cw)), detail: projectsNote(w), unit,
  }));
  if (missingWf.length) {
    findings.push(makeFinding({
      prefix: 'WF',
      key: 'workflow:dc-missing-workflow',
      source: 'snapshot',
      title: 'Workflows from Data Center are missing in Cloud',
      severity: 'High',
      category: CATEGORY,
      type: 'Workflow not migrated',
      projects: usedProjects(missingWf),
      scope: plural(missingWf.length, 'workflow'),
      detections: missingWf.length,
      impact: 'Projects that used these workflows now follow a different process in Cloud, so statuses, transitions and their rules may not match how teams work.',
      evidence: missingWf.map((w) => `${w.name} · ${plural(w.transitions.length, 'transition')}${w.projects.length ? ` · used by ${w.projects.slice(0, 5).join(', ')}${w.projects.length > 5 ? ' …' : ''}` : ''}`),
      objects: uniqueObjects(missingWf, (w) => ({ kind: 'WF', name: w.name, missing: true, path: adminPath.workflows(), detail: [plural(w.transitions.length, 'transition'), projectsNote(w)].filter(Boolean).join(' · ') })),
      result: 'No workflow with this name in Cloud',
      recommendation: 'Check which workflow each project uses in Cloud. Recreate the missing workflow, or confirm the replacement covers every status and transition.',
      explanation: `${plural(missingWf.length, 'workflow')} used in Data Center ${missingWf.length === 1 ? 'has' : 'have'} no workflow with the same name in Jira Cloud.`,
    }));
  }
  if (missingT.length) {
    findings.push(makeFinding({
      prefix: 'WF',
      key: 'workflow:dc-missing-transition',
      source: 'snapshot',
      title: 'Workflow transitions from Data Center are missing in Cloud',
      severity: 'High',
      category: CATEGORY,
      type: 'Transition not migrated',
      projects: usedProjects(missingT),
      scope: `${plural(missingT.length, 'transition')} · ${plural(new Set(missingT.map((x) => x.w.name)).size, 'workflow')}`,
      detections: missingT.length,
      impact: 'Users cannot move issues the way they did in Data Center, and automation or integrations that call these transitions fail.',
      evidence: missingT.map(({ w, dt }) => `${w.name} · "${dt.name}"${dt.from.length ? ` from ${dt.from.join(', ')}` : ''}${dt.to ? ` → ${dt.to}` : ''}`),
      objects: cloudWorkflows(missingT, 'missing transition'),
      result: 'Transition not found in the Cloud workflow',
      recommendation: 'Add the missing transitions to the Cloud workflow, with the same conditions, validators and post functions.',
      explanation: `${plural(missingT.length, 'transition')} in Data Center workflows ${missingT.length === 1 ? 'has' : 'have'} no transition with the same name in the matching Cloud workflow.`,
    }));
  }
  if (targetDiff.length) {
    findings.push(makeFinding({
      prefix: 'WF',
      key: 'workflow:dc-transition-target',
      source: 'snapshot',
      title: 'Workflow transitions lead to a different status in Cloud',
      severity: 'Medium',
      category: CATEGORY,
      type: 'Transition target changed',
      projects: usedProjects(targetDiff),
      scope: plural(targetDiff.length, 'transition'),
      detections: targetDiff.length,
      impact: 'Issues end up in a different status than in Data Center, which changes board columns, reports and anything that reacts to the status.',
      evidence: targetDiff.map(({ w, dt, ct }) => `${w.name} · "${dt.name}": → ${dt.to} in Data Center, → ${ct.to || 'unknown'} in Cloud`),
      objects: cloudWorkflows(targetDiff, 'changed transition'),
      result: 'Transition leads to a different status',
      recommendation: 'Edit the Cloud transitions so they lead to the original status, or confirm the change is intended.',
      explanation: `${plural(targetDiff.length, 'transition')} exist in Cloud but lead to a different status than in Data Center.`,
    }));
  }
  if (appDrop.length) {
    const apps = [...new Set(appDrop.flatMap((x) => x.dcApp.map(dcAppOf)))];
    findings.push(makeFinding({
      prefix: 'WF',
      key: 'workflow:dc-app-rules',
      source: 'snapshot',
      title: 'App-provided workflow rules were not carried over to Cloud',
      severity: 'High',
      category: CATEGORY,
      type: 'App rules dropped',
      projects: usedProjects(appDrop),
      scope: `${plural(appDrop.reduce((n, x) => n + x.dcApp.length - x.cloudCount, 0), 'rule')} · ${plural(new Set(appDrop.map((x) => x.w.name)).size, 'workflow')}`,
      detections: appDrop.reduce((n, x) => n + x.dcApp.length - x.cloudCount, 0),
      impact: 'Checks and automatic updates that apps performed on these transitions in Data Center (for example setting fields or blocking invalid moves) no longer happen in Cloud.',
      evidence: appDrop.map(({ w, dt, label, dcApp, cloudCount }) => `${w.name} · "${dt.name}" · ${label}: ${dcApp.length} in Data Center (${[...new Set(dcApp.map(dcAppOf))].join(', ')}) → ${cloudCount} in Cloud`),
      objects: cloudWorkflows(appDrop, 'transition'),
      result: 'App rules missing on the Cloud transitions',
      limitation: `Rules are compared by count, because app rule keys differ between Data Center and Cloud. Apps involved: ${apps.slice(0, 6).join(', ')}${apps.length > 6 ? ' …' : ''}.`,
      recommendation: 'Install the Cloud version of each app, recreate the rules on the listed transitions (or replace them with Jira automation), then test each transition.',
      explanation: `${plural(appDrop.length, 'transition')} had more app-provided rules in Data Center than they have in Cloud.`,
    }));
  }
  if (validatorDrop.length) {
    findings.push(makeFinding({
      prefix: 'WF',
      key: 'workflow:dc-validators',
      source: 'snapshot',
      title: 'Workflow validators from Data Center are missing in Cloud',
      severity: 'Medium',
      category: CATEGORY,
      type: 'Validators dropped',
      projects: usedProjects(validatorDrop),
      scope: plural(validatorDrop.length, 'transition'),
      detections: validatorDrop.reduce((n, x) => n + x.dcValidators.length - x.cloudCount, 0),
      impact: 'Transitions that checked required fields or values in Data Center now let issues through without that check, so incomplete data reaches later steps.',
      evidence: validatorDrop.map(({ w, dt, dcValidators, cloudCount }) => `${w.name} · "${dt.name}": ${dcValidators.length} in Data Center (${[...new Set(dcValidators.map((r) => r.type.split('.').pop()))].join(', ')}) → ${cloudCount} in Cloud`),
      objects: cloudWorkflows(validatorDrop, 'transition'),
      result: 'Validators missing on the Cloud transitions',
      limitation: 'Validators are compared by count. Permission validators are not compared, because Jira Cloud checks transition permissions separately.',
      recommendation: 'Add the missing validators to the Cloud transitions (for example "Field required" or "Regular expression check").',
      explanation: `${plural(validatorDrop.length, 'transition')} had more validators in Data Center than they have in Cloud.`,
    }));
  }

  const found = inScope.length - missingWf.length;
  rules.push(makeRule('Workflows', wfRules[0], inScope.length, missingWf.length, missingWf.length ? [ids.missingWf] : []));
  rules.push(makeRule('Workflows', wfRules[1], transitionsCompared, missingT.length, missingT.length ? [ids.missingT] : [], found === 0 && inScope.length > 0));
  rules.push(makeRule('Workflows', wfRules[2], transitionsCompared - missingT.length, targetDiff.length, targetDiff.length ? [ids.target] : []));
  rules.push(makeRule('Workflows', wfRules[3], transitionsCompared - missingT.length, appDrop.length, appDrop.length ? [ids.app] : []));
  rules.push(makeRule('Workflows', wfRules[4], transitionsCompared - missingT.length, validatorDrop.length, validatorDrop.length ? [ids.validators] : []));
  return compared;
}
