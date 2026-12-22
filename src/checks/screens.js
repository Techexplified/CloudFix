import { route, assumeTrustedRoute } from '@forge/api';
import { jira, paginate, safely } from '../jira';
import {
  makeFinding, makeRule, unavailableArea, plural, findingId, uniqueObjects, adminPath,
} from './common';

const CATEGORY = 'Configuration reconciliation';
const RULE = 'Required fields are on create screens';
const BATCH = 50; // IDs per request for the scheme endpoints
// Set by Jira itself when an issue is created, so they need not be on the create screen.
const IMPLICIT_FIELDS = new Set(['project', 'issuetype', 'reporter', 'parent']);
const MAX_PROJECTS = 500;
const MAX_PROJECTS_EXTENDED = 5000;

/** Reads every page of an endpoint that takes many `name=value` IDs, in batches. */
async function batched(path, name, ids, deadline) {
  const out = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const query = ids.slice(i, i + BATCH).map((id) => `${name}=${encodeURIComponent(id)}`).join('&');
    // eslint-disable-next-line no-await-in-loop
    const res = await paginate((s, m) => assumeTrustedRoute(`${path}?${query}&startAt=${s}&maxResults=${m}`), { pageSize: 50, deadline });
    out.push(...res.items);
    if (res.truncated) return { items: out, truncated: true };
  }
  return { items: out, truncated: false };
}

/**
 * Finds fields that the field configuration marks as required but that are not on the
 * screen used to create issues, for every company-managed project and issue type.
 * Jira then refuses to create those issues, because the required value cannot be entered.
 */
export async function checkCreateScreens({ deadline, extended = false }) {
  const unavailable = [];
  const limitations = [];
  const id = findingId('CFG', 'config:required-not-on-create');
  const fail = (area, e) => { unavailable.push(unavailableArea(area, e)); return { findings: [], rules: [makeRule('Screens', RULE, 0, 0, [], true)], unavailable, limitations, objects: 0 }; };

  const projectRes = await safely(
    () => paginate((s, m) => route`/rest/api/3/project/search?expand=issueTypes&startAt=${s}&maxResults=${m}`, { pageSize: 50, deadline }),
    (e) => unavailable.push(unavailableArea('Projects', e)),
  );
  if (!projectRes) return { findings: [], rules: [makeRule('Screens', RULE, 0, 0, [], true)], unavailable, limitations, objects: 0 };
  // Team-managed projects have no screens or field configurations.
  const limit = extended ? MAX_PROJECTS_EXTENDED : MAX_PROJECTS;
  const companyManaged = projectRes.items.filter((p) => p.style !== 'next-gen' && p.simplified !== true);
  const projects = companyManaged.slice(0, limit);
  if (companyManaged.length > limit) limitations.push(`Create screens were checked for the first ${limit} of ${companyManaged.length} company-managed projects.`);
  if (projects.length === 0) return { findings: [], rules: [makeRule('Screens', RULE, 0, 0)], unavailable, limitations, objects: 0 };
  const projectIds = projects.map((p) => String(p.id));

  let fieldsRes;
  let itssProjects; let fcsProjects; let fieldConfigs;
  try {
    [fieldsRes, itssProjects, fcsProjects, fieldConfigs] = await Promise.all([
      jira(route`/rest/api/3/field`),
      batched('/rest/api/3/issuetypescreenscheme/project', 'projectId', projectIds, deadline),
      batched('/rest/api/3/fieldconfigurationscheme/project', 'projectId', projectIds, deadline),
      paginate((s, m) => route`/rest/api/3/fieldconfiguration?startAt=${s}&maxResults=${m}`, { pageSize: 50, deadline }),
    ]);
  } catch (e) {
    return fail('Screens and field configurations', e);
  }
  const fieldName = new Map((fieldsRes || []).map((f) => [f.id, f.name]));
  const defaultConfig = fieldConfigs.items.find((c) => c.isDefault);

  // Project → issue type screen scheme and field configuration scheme.
  const itssOf = new Map();
  itssProjects.items.forEach((v) => (v.projectIds || []).forEach((pid) => itssOf.set(String(pid), String(v.issueTypeScreenScheme.id))));
  const fcsOf = new Map();
  fcsProjects.items.forEach((v) => (v.projectIds || []).forEach((pid) => {
    if (v.fieldConfigurationScheme) fcsOf.set(String(pid), String(v.fieldConfigurationScheme.id));
  }));

  let itssMap; let fcsMap;
  try {
    [itssMap, fcsMap] = await Promise.all([
      batched('/rest/api/3/issuetypescreenscheme/mapping', 'issueTypeScreenSchemeId', [...new Set(itssOf.values())], deadline),
      batched('/rest/api/3/fieldconfigurationscheme/mapping', 'fieldConfigurationSchemeId', [...new Set(fcsOf.values())], deadline),
    ]);
  } catch (e) {
    return fail('Screen scheme mappings', e);
  }
  const screenSchemeFor = new Map(); // `${itss}|${issueTypeId or default}` → screen scheme ID
  itssMap.items.forEach((m) => screenSchemeFor.set(`${m.issueTypeScreenSchemeId}|${m.issueTypeId}`, String(m.screenSchemeId)));
  const fieldConfigFor = new Map(); // `${fcs}|${issueTypeId or default}` → field configuration ID
  fcsMap.items.forEach((m) => fieldConfigFor.set(`${m.fieldConfigurationSchemeId}|${m.issueTypeId}`, String(m.fieldConfigurationId)));

  const screenSchemes = await safely(
    () => batched('/rest/api/3/screenscheme', 'id', [...new Set(screenSchemeFor.values())], deadline),
    (e) => unavailable.push(unavailableArea('Screen schemes', e)),
  );
  if (!screenSchemes) return { findings: [], rules: [makeRule('Screens', RULE, 0, 0, [], true)], unavailable, limitations, objects: 0 };
  const createScreenOf = new Map(screenSchemes.items.map((s) => [String(s.id), String((s.screens && (s.screens.create || s.screens.default)) || '')]));

  // Each project and issue type → (create screen, field configuration).
  const combos = new Map(); // `${screen}|${config}` → [{ project, issueType }]
  projects.forEach((p) => {
    const itss = itssOf.get(String(p.id));
    const fcs = fcsOf.get(String(p.id));
    (p.issueTypes || []).forEach((t) => {
      const scheme = itss && (screenSchemeFor.get(`${itss}|${t.id}`) || screenSchemeFor.get(`${itss}|default`));
      const screen = scheme && createScreenOf.get(scheme);
      const config = fcs ? (fieldConfigFor.get(`${fcs}|${t.id}`) || fieldConfigFor.get(`${fcs}|default`)) : (defaultConfig && String(defaultConfig.id));
      if (!screen || !config) return;
      const k = `${screen}|${config}`;
      if (!combos.has(k)) combos.set(k, []);
      combos.get(k).push({ project: p.key, issueType: t.name });
    });
  });

  // Fields on each screen, and required fields of each field configuration.
  const screenFields = new Map();
  const screenNames = new Map();
  const required = new Map();
  let incomplete = false;
  for (const k of combos.keys()) {
    if (Date.now() > deadline) { incomplete = true; break; }
    const [screen, config] = k.split('|');
    if (!screenFields.has(screen)) {
      // eslint-disable-next-line no-await-in-loop
      const tabs = await safely(() => jira(route`/rest/api/3/screens/${screen}/tabs`));
      if (!tabs) { incomplete = true; continue; }
      const onScreen = new Set();
      for (const tab of tabs) {
        // eslint-disable-next-line no-await-in-loop
        const fields = await safely(() => jira(route`/rest/api/3/screens/${screen}/tabs/${tab.id}/fields`));
        (fields || []).forEach((f) => onScreen.add(f.id));
      }
      screenFields.set(screen, onScreen);
    }
    if (!required.has(config)) {
      // eslint-disable-next-line no-await-in-loop
      const res = await safely(() => paginate((s, m) => route`/rest/api/3/fieldconfiguration/${config}/fields?startAt=${s}&maxResults=${m}`, { pageSize: 100, deadline }));
      if (!res) { incomplete = true; continue; }
      required.set(config, res.items.filter((f) => f.isRequired && !f.isHidden && !IMPLICIT_FIELDS.has(f.id)).map((f) => f.id));
    }
  }
  if (incomplete) limitations.push('Not every create screen and field configuration could be read before the time limit.');

  // Screen names, for the evidence.
  const screenList = await safely(() => paginate((s, m) => route`/rest/api/3/screens?startAt=${s}&maxResults=${m}`, { pageSize: 100, deadline }));
  (screenList ? screenList.items : []).forEach((s) => screenNames.set(String(s.id), s.name));

  const gaps = [];
  let checked = 0;
  combos.forEach((uses, k) => {
    const [screen, config] = k.split('|');
    if (!screenFields.has(screen) || !required.has(config)) return;
    checked += 1;
    const missing = required.get(config).filter((f) => !screenFields.get(screen).has(f));
    if (missing.length) gaps.push({ screen, config, uses, missing });
  });

  const findings = [];
  if (gaps.length) {
    const detections = gaps.reduce((n, g) => n + g.missing.length * g.uses.length, 0);
    findings.push(makeFinding({
      prefix: 'CFG',
      key: 'config:required-not-on-create',
      title: 'Required fields are missing from create screens',
      severity: 'Critical',
      category: CATEGORY,
      type: 'Required field not on screen',
      projects: gaps.flatMap((g) => g.uses.map((u) => u.project)),
      scope: `${plural(new Set(gaps.flatMap((g) => g.missing)).size, 'field')} · ${plural(gaps.reduce((n, g) => n + g.uses.length, 0), 'issue type')}`,
      detections,
      impact: 'People cannot create these issues: Jira asks for a required value that the create screen gives them no way to enter. Automation and integrations that create issues fail too.',
      evidence: gaps.flatMap((g) => g.missing.map((f) => {
        const where = g.uses.slice(0, 4).map((u) => `${u.project} ${u.issueType}`).join(', ');
        return `"${fieldName.get(f) || f}" (${f}) is required but not on create screen "${screenNames.get(g.screen) || g.screen}" · ${where}${g.uses.length > 4 ? ` +${g.uses.length - 4} more` : ''}`;
      })),
      objects: uniqueObjects(gaps, (g) => ({
        kind: 'SC',
        name: screenNames.get(g.screen) || `Screen ${g.screen}`,
        path: adminPath.screen(g.screen),
        detail: `Lacks ${g.missing.slice(0, 3).map((f) => fieldName.get(f) || f).join(', ')}${g.missing.length > 3 ? ` +${g.missing.length - 3}` : ''} · ${[...new Set(g.uses.map((u) => u.project))].slice(0, 4).join(', ')}`,
      })),
      result: 'Required field cannot be entered on create',
      limitation: 'A required field with a default value may still let issues be created; check the field context.',
      recommendation: 'Add each field to the create screen, or make it optional in the field configuration, then create a test issue in each listed project.',
      explanation: `${plural(gaps.length, 'create screen')} lack fields that the field configuration of the same projects marks as required.`,
    }));
  }
  return {
    findings,
    rules: [makeRule('Screens', RULE, checked, gaps.length, gaps.length ? [id] : [], checked === 0 && combos.size > 0)],
    unavailable,
    limitations,
    objects: checked,
  };
}
