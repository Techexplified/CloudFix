// Converts a Jira workflow descriptor (OSWorkflow XML) into a CloudFix snapshot workflow:
//   { name, projects, statuses, transitions: [{ name, from, to, validators, conditions, postFunctions }] }
// Mapping (docs/snapshot-format.md, "workflows"):
//   statuses   <step> → <meta name="jira.status.id"> → status name
//   transition <action> in <initial-actions>, <global-actions>, <common-actions> and each <step><actions>
//   from       statuses of the steps that hold the action or reference it with <common-action id>
//   to         status of the step in <results><unconditional-result step="…">
//   rules      <restrict-to> conditions (nested groups flattened), <validators>, and the
//              <post-functions> of the unconditional result
import { kid, kids, parseXml } from './xml.mjs';

const argOf = (el, name) => {
  const a = kids(el, 'arg').find((x) => x.attrs.name === name);
  return a ? a.text.trim() : '';
};

// Jira's own plugins: their rules get no "app".
const isJiraKey = (key) => /^com\.atlassian\.(jira|servicedesk)|^com\.pyxis\.greenhopper/i.test(key);

/** One condition, validator or function element → { type, app? }. */
function ruleOf(el) {
  const kind = el.attrs.type || 'class';
  const type = (kind === 'class' ? argOf(el, 'class.name') : '') || (kind !== 'class' ? kind : '');
  if (!type) return null;
  const moduleKey = argOf(el, 'full.module.key');
  // full.module.key is "<plugin key>:<module key>" in most versions; without ":" the plugin key
  // cannot be split off, and CloudFix falls back to the class name.
  const app = moduleKey.includes(':') ? moduleKey.split(':')[0].trim() : '';
  return app && !isJiraKey(app) ? { type, app } : { type };
}

function flattenConditions(el, out = []) {
  if (!el) return out;
  kids(el, 'condition').forEach((c) => { const r = ruleOf(c); if (r) out.push(r); });
  kids(el, 'conditions').forEach((g) => flattenConditions(g, out));
  return out;
}

/**
 * Parses one descriptor. `statusName(id)` returns the status name for a status id (or '').
 * Returns { statuses, transitions, unknownStatusIds }.
 */
export function convertDescriptor(xml, statusName) {
  const wf = parseXml(xml);
  if (wf.name !== 'workflow') throw new Error(`The root element is <${wf.name}>, not <workflow>`);

  const unknownStatusIds = new Set();
  const stepStatus = new Map(); // step id → status name
  const steps = kids(kid(wf, 'steps'), 'step');
  steps.forEach((st) => {
    const meta = kids(st, 'meta').find((m) => m.attrs.name === 'jira.status.id');
    const statusId = meta ? meta.text.trim() : '';
    let name = statusId ? statusName(statusId) : '';
    if (statusId && !name) unknownStatusIds.add(statusId);
    if (!name) name = (st.attrs.name || '').trim();
    stepStatus.set(String(st.attrs.id), name);
  });

  const transitions = [];
  const byActionId = new Map();
  const addAction = (action, from) => {
    const id = String(action.attrs.id || '');
    const existing = id && byActionId.get(id);
    if (existing) {
      from.forEach((f) => { if (f && !existing.from.includes(f)) existing.from.push(f); });
      return;
    }
    const name = (action.attrs.name || '').trim();
    if (!name) return;
    const result = kid(kid(action, 'results'), 'unconditional-result');
    const target = result ? String(result.attrs.step || '') : '';
    const t = {
      name,
      from: [...new Set(from.filter(Boolean))],
      to: stepStatus.get(target) || '',
      validators: kids(kid(action, 'validators'), 'validator').map(ruleOf).filter(Boolean),
      conditions: flattenConditions(kid(action, 'restrict-to') && kid(kid(action, 'restrict-to'), 'conditions')),
      postFunctions: kids(kid(result, 'post-functions'), 'function').map(ruleOf).filter(Boolean),
    };
    transitions.push(t);
    if (id) byActionId.set(id, t);
  };

  kids(kid(wf, 'initial-actions'), 'action').forEach((a) => addAction(a, []));
  kids(kid(wf, 'global-actions'), 'action').forEach((a) => addAction(a, []));

  // Common actions are defined once and referenced from steps.
  const common = new Map(kids(kid(wf, 'common-actions'), 'action').map((a) => [String(a.attrs.id), a]));
  const commonFrom = new Map();
  steps.forEach((st) => {
    const status = stepStatus.get(String(st.attrs.id));
    const actions = kid(st, 'actions');
    kids(actions, 'common-action').forEach((ref) => {
      const id = String(ref.attrs.id);
      if (!commonFrom.has(id)) commonFrom.set(id, []);
      commonFrom.get(id).push(status);
    });
  });
  common.forEach((a, id) => addAction(a, commonFrom.get(id) || []));
  steps.forEach((st) => {
    const status = stepStatus.get(String(st.attrs.id));
    kids(kid(st, 'actions'), 'action').forEach((a) => addAction(a, [status]));
  });

  return {
    statuses: [...new Set([...stepStatus.values()].filter(Boolean))],
    transitions,
    unknownStatusIds: [...unknownStatusIds],
  };
}
