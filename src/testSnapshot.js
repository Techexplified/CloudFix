// Reads the Cloud site one page at a time for a "test snapshot": a zip in the Data Center
// snapshot format built from Cloud itself. Comparing Cloud with its own copy should show no
// differences, which makes it a safe way to try the comparison before a real export exists.
// The browser calls testSnapshotPage repeatedly and converts the pages into the snapshot files.
import { route } from '@forge/api';
import { jira, paginate } from './jira';
import { UserError } from './errors';

const PAGE = {
  projects: 50, workflows: 20, customFields: 50, filters: 100, groups: 50, users: 200, dashboards: 20,
};
const MAX_OPTION_FIELDS = 10;

/** One page of Jira results as { items, next }; `next` is null on the last page. */
async function pageOf(path, startAt, size, key = 'values') {
  const res = await jira(path);
  const values = Array.isArray(res) ? res : ((res && res[key]) || []);
  const total = res && typeof res.total === 'number' ? res.total : null;
  const reached = startAt + values.length;
  const last = values.length === 0 || (res && res.isLast === true) || (total !== null && reached >= total)
    || (Array.isArray(res) && values.length < size);
  return { values, next: last ? null : reached, total };
}

// Workflow rules keep only their key; the browser decides which are app rules.
const ruleKeys = (list) => (list || []).map((r) => r && (r.ruleKey || r.type)).filter(Boolean);
function conditionKeys(group) {
  if (!group) return [];
  return [...ruleKeys(group.conditions || group.rules), ...(group.conditionGroups || []).flatMap(conditionKeys)];
}

const READERS = {
  async projects(startAt) {
    const n = PAGE.projects;
    const p = await pageOf(route`/rest/api/3/project/search?startAt=${startAt}&maxResults=${n}`, startAt, n);
    return { items: p.values.map((x) => ({ id: String(x.id), key: x.key, name: x.name })), next: p.next, total: p.total };
  },

  async statuses() {
    // Global statuses, plus those of team-managed spaces that only /status lists.
    const searched = await paginate((s, m) => route`/rest/api/3/statuses/search?startAt=${s}&maxResults=${m}`, { pageSize: 200 });
    const listed = await jira(route`/rest/api/3/status`).catch(() => []);
    const byId = new Map();
    searched.items.forEach((s) => byId.set(String(s.id), {
      id: String(s.id), ref: String(s.statusReference || s.id), name: s.name, category: s.statusCategory, global: !s.scope || s.scope.type === 'GLOBAL',
    }));
    (Array.isArray(listed) ? listed : []).forEach((s) => {
      if (byId.has(String(s.id))) return;
      byId.set(String(s.id), {
        id: String(s.id), ref: String(s.id), name: s.name, category: s.statusCategory && s.statusCategory.key, global: !s.scope || s.scope.type === 'GLOBAL',
      });
    });
    return { items: [...byId.values()], next: null, total: byId.size };
  },

  async workflows(startAt) {
    const n = PAGE.workflows;
    const p = await pageOf(route`/rest/api/3/workflows/search?expand=values.transitions,values.usages&startAt=${startAt}&maxResults=${n}`, startAt, n);
    return {
      items: p.values.map((wf) => ({
        name: (wf.id && wf.id.name) || wf.name,
        projectIds: (wf.usages || []).map((u) => String(u.projectId)),
        statusRefs: (wf.statuses || []).map((s) => String(s.statusReference || s.id)),
        transitions: (wf.transitions || []).map((t) => ({
          name: t.name,
          to: String(t.toStatusReference || (t.to && (t.to.statusReference || t.to.id)) || ''),
          from: (t.links || []).map((l) => l.fromStatusReference).filter(Boolean).map(String),
          validators: ruleKeys(t.validators),
          conditions: conditionKeys(t.conditions),
          postFunctions: ruleKeys(t.actions),
        })),
      })),
      next: p.next,
      total: p.total,
    };
  },

  async customFields(startAt) {
    const n = PAGE.customFields;
    const p = await pageOf(route`/rest/api/3/field/search?type=custom&startAt=${startAt}&maxResults=${n}`, startAt, n);
    return {
      items: p.values.map((f) => ({ id: f.id, name: f.name, type: (f.schema && (f.schema.custom || f.schema.type)) || '' })),
      next: p.next,
      total: p.total,
    };
  },

  async filters(startAt) {
    const n = PAGE.filters;
    const p = await pageOf(route`/rest/api/3/filter/search?expand=jql,owner&startAt=${startAt}&maxResults=${n}`, startAt, n);
    return {
      items: p.values.map((f) => ({ id: String(f.id), name: f.name, jql: f.jql || '', owner: f.owner ? f.owner.accountId : undefined })),
      next: p.next,
      total: p.total,
    };
  },

  async permissionSchemes() {
    const res = await jira(route`/rest/api/3/permissionscheme?expand=permissions,group,user,projectRole`);
    const groups = await paginate((s, m) => route`/rest/api/3/group/bulk?startAt=${s}&maxResults=${m}`, { pageSize: 50 });
    const groupName = new Map(groups.items.map((g) => [g.groupId, g.name]));
    return {
      items: (res.permissionSchemes || []).map((s) => ({
        name: s.name,
        grants: (s.permissions || []).map((p) => {
          const h = p.holder || {};
          const type = h.type || '';
          let holder;
          if (type === 'group') holder = (h.group && h.group.name) || groupName.get(h.value) || h.parameter;
          else if (type === 'projectRole') holder = h.projectRole && h.projectRole.name;
          else if (type === 'user') holder = h.parameter || h.value;
          return { permission: p.permission, holderType: type, holder: holder || undefined };
        }),
      })),
      next: null,
      total: (res.permissionSchemes || []).length,
    };
  },

  async groups(startAt) {
    const n = PAGE.groups;
    const p = await pageOf(route`/rest/api/3/group/bulk?startAt=${startAt}&maxResults=${n}`, startAt, n);
    return { items: p.values.map((g) => ({ name: g.name })), next: p.next, total: p.total };
  },

  async users(startAt) {
    const n = PAGE.users;
    const p = await pageOf(route`/rest/api/3/users/search?startAt=${startAt}&maxResults=${n}`, startAt, n);
    return {
      // Cloud has no usernames; the account ID stands in for one.
      items: p.values.filter((u) => u.accountType === 'atlassian').map((u) => ({ username: u.accountId, displayName: u.displayName, active: u.active !== false })),
      next: p.next,
      total: null,
    };
  },

  async dashboards(startAt) {
    const n = PAGE.dashboards;
    const p = await pageOf(route`/rest/api/3/dashboard/search?expand=owner&startAt=${startAt}&maxResults=${n}`, startAt, n);
    const items = await Promise.all(p.values.map(async (d) => {
      const g = await jira(route`/rest/api/3/dashboard/${d.id}/gadget`).catch(() => null);
      return {
        id: String(d.id),
        name: d.name,
        owner: d.owner ? d.owner.displayName : undefined,
        gadgets: ((g && g.gadgets) || []).map((x) => ({ title: x.title || '', type: x.moduleKey || x.uri || '' })),
      };
    }));
    return { items, next: p.next, total: p.total };
  },
};

/** Top-level options of select fields, per context: { fieldId: [{ name, options }] }. */
async function fieldOptions(fieldIds) {
  const out = {};
  for (const id of fieldIds.slice(0, MAX_OPTION_FIELDS)) {
    // eslint-disable-next-line no-await-in-loop
    const contexts = await paginate((s, m) => route`/rest/api/3/field/${id}/context?startAt=${s}&maxResults=${m}`, { pageSize: 50, maxItems: 100 }).catch(() => null);
    if (!contexts) continue;
    out[id] = [];
    for (const ctx of contexts.items) {
      // eslint-disable-next-line no-await-in-loop
      const opts = await paginate((s, m) => route`/rest/api/3/field/${id}/context/${ctx.id}/option?startAt=${s}&maxResults=${m}`, { pageSize: 100, maxItems: 3000 }).catch(() => null);
      if (opts) out[id].push({ name: ctx.name, options: opts.items.filter((o) => !o.optionId).map((o) => o.value) });
    }
  }
  return out;
}

export async function testSnapshotPage({ category, startAt = 0, fieldIds }) {
  if (category === 'fieldOptions') {
    if (!Array.isArray(fieldIds) || !fieldIds.every((f) => typeof f === 'string' && /^customfield_\d+$/.test(f))) throw new UserError('Invalid field list.');
    return { options: await fieldOptions(fieldIds) };
  }
  const read = Object.prototype.hasOwnProperty.call(READERS, category) ? READERS[category] : null;
  if (!read) throw new UserError(`Unknown category "${category}".`);
  const start = Number(startAt);
  if (!Number.isInteger(start) || start < 0) throw new UserError('Invalid page.');
  return read(start);
}

