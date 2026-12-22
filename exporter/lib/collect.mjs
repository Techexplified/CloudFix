// Reads each snapshot category from Jira Data Center.
// Every collector returns { items, partial, notes }: `partial` when some data could not be read,
// `notes` say what is missing and why. A collector throws only when nothing can be read at all.
// Where the REST API has no endpoint for something, the database export (sql/queries.sql) is used.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readCsv, truthy } from './csv.mjs';
import { pool } from './jira.mjs';
import { convertDescriptor } from './workflow.mjs';

const lower = (v) => String(v ?? '').trim().toLowerCase();
const plural = (n, w) => `${n.toLocaleString('en')} ${w}${n === 1 ? '' : 's'}`;
const listOf = (body, ...keys) => {
  if (Array.isArray(body)) return body;
  for (const k of keys) if (body && Array.isArray(body[k])) return body[k];
  return [];
};
const sample = (names, n = 3) => `${names.slice(0, n).join(', ')}${names.length > n ? ' …' : ''}`;

/** Shared lookups, read once: projects and statuses are needed by several categories. */
export function makeContext({ jira, dbDir = null, xmlDir = null, concurrency = 4, memberCounts = true, log = () => {} }) {
  const memo = (fn) => { let p = null; return () => { p = p || fn(); return p; }; };
  const ctx = { jira, dbDir, xmlDir, concurrency, memberCounts, log };
  ctx.projectList = memo(async () => listOf(await jira.json('/rest/api/2/project'))
    .filter((p) => p && p.key)
    .map((p) => ({ id: String(p.id), key: String(p.key).toUpperCase(), name: p.name || p.key })));
  ctx.statusList = memo(async () => listOf(await jira.json('/rest/api/2/status'))
    .filter((s) => s && s.name)
    .map((s) => ({ id: String(s.id), name: s.name, category: (s.statusCategory && s.statusCategory.key) || undefined })));
  return ctx;
}

// ---------- projects, statuses ----------

async function projects(ctx) {
  const list = await ctx.projectList();
  return { items: list.map((p) => ({ key: p.key, name: p.name })), notes: ['archived projects are not included'] };
}

async function statuses(ctx) {
  const list = await ctx.statusList();
  return { items: list.map((s) => (s.category ? { id: s.id, name: s.name, category: s.category } : { id: s.id, name: s.name })) };
}

// ---------- workflows ----------

/** Workflow names a project's workflow scheme uses, or null when it cannot be read. */
async function schemeWorkflows(ctx, key, state) {
  const { jira } = ctx;
  if (!state.publicMissing) {
    // Jira 8.6 and later.
    const r = await jira.get(`/rest/api/2/project/${encodeURIComponent(key)}/workflowscheme`, { accept: [200, 403, 404] });
    if (r.status === 200 && r.body) {
      state.publicWorked = true;
      const b = r.body;
      return [b.defaultWorkflow || 'jira', ...Object.values(b.issueTypeMappings || {})].filter(Boolean);
    }
    if (r.status === 404 && !state.publicWorked) state.publicMissing = true;
    else return null;
  }
  // Older versions: the endpoint behind the project settings page.
  const r = await jira.get(`/rest/projectconfig/1/workflowscheme/${encodeURIComponent(key)}`, { accept: [200, 403, 404] });
  if (r.status !== 200 || !r.body) return null;
  const names = listOf(r.body.mappings).map((m) => m && (m.name || m.workflowName)).filter(Boolean);
  return names.length ? names : (r.body.defaultScheme ? ['jira'] : null);
}

/** Reads <dir>/*.xml. The file name is the workflow name; %XX escapes are decoded (for ":" and "/"). */
function readXmlDir(dir) {
  const out = new Map();
  if (!dir || !existsSync(dir)) return out;
  readdirSync(dir).filter((f) => /\.xml$/i.test(f)).forEach((f) => {
    let name = basename(f, f.slice(-4));
    try { name = decodeURIComponent(name); } catch { /* keep the raw name */ }
    out.set(name.trim(), readFileSync(join(dir, f), 'utf8'));
  });
  return out;
}

async function workflows(ctx) {
  const { jira } = ctx;
  const notes = [];
  let partial = false;
  const statusById = new Map((await ctx.statusList()).map((s) => [s.id, s.name]));

  // Descriptors: database export, then the XML folder, then Jira's "View XML" page.
  const descriptors = new Map();
  let names;
  const dbRows = readCsv(ctx.dbDir, 'workflows.csv', ['workflowname', 'descriptor']);
  if (dbRows) {
    dbRows.forEach((r) => { if (r.workflowname.trim()) descriptors.set(r.workflowname.trim(), r.descriptor); });
    names = [...descriptors.keys()];
  } else {
    names = listOf(await jira.json('/rest/api/2/workflow')).map((w) => w && w.name).filter(Boolean);
    const fromDir = readXmlDir(ctx.xmlDir);
    const byLower = new Map(names.map((n) => [lower(n), n]));
    const unknown = [];
    fromDir.forEach((xml, n) => {
      const real = byLower.get(lower(n));
      if (real) descriptors.set(real, xml); else unknown.push(n);
    });
    if (unknown.length) ctx.log(`  ${plural(unknown.length, 'XML file')} in ${ctx.xmlDir} match no workflow in Jira and were ignored: ${sample(unknown)}`);

    const need = names.filter((n) => !descriptors.has(n));
    let blocked = null;
    if (need.length) {
      ctx.log(`  Downloading ${plural(need.length, 'workflow descriptor')}…`);
      await pool(need, ctx.concurrency, async (n) => {
        if (blocked) return;
        try {
          const r = await jira.get('/secure/admin/workflows/ViewWorkflowXml.jspa', {
            params: { workflowMode: 'live', workflowName: n }, as: 'text', accept: [200, 301, 302, 303, 401, 403, 404],
          });
          if (r.status === 200 && /<workflow[\s>]/.test(r.text)) descriptors.set(n, r.text);
          else if (r.status !== 404) {
            blocked = r.status === 401 || r.status === 403 || (r.status >= 300 && r.status < 400) || /<html/i.test(r.text)
              ? 'Jira asked for a browser login or the administrator password again (secure administrator sessions)'
              : `HTTP ${r.status}`;
          }
        } catch (e) {
          blocked = blocked || e.message;
        }
      });
    }
    if (blocked) notes.push(`workflow XML could not be downloaded: ${blocked}. Use --workflow-xml or the database export`);
  }

  // Projects per workflow, from each project's workflow scheme.
  const usedBy = new Map();
  const plist = await ctx.projectList();
  const state = {};
  let unmapped = 0;
  await pool(plist, ctx.concurrency, async (p) => {
    let wfNames = null;
    try { wfNames = await schemeWorkflows(ctx, p.key, state); } catch (e) { if (e.status === 401) throw e; }
    if (!wfNames) { unmapped += 1; return; }
    wfNames.forEach((n) => {
      if (!usedBy.has(lower(n))) usedBy.set(lower(n), new Set());
      usedBy.get(lower(n)).add(p.key);
    });
  });
  // Leaving every list empty makes CloudFix compare all workflows, instead of skipping the
  // ones whose projects could not be read.
  const withProjects = unmapped === 0;
  if (!withProjects) notes.push(`the workflow schemes of ${plural(unmapped, 'project')} could not be read, so workflows list no projects and all are compared`);

  const noRules = [];
  const badXml = [];
  const unknownIds = new Set();
  const items = names.map((name) => {
    const xml = descriptors.get(name);
    let conv = null;
    if (xml) {
      try {
        conv = convertDescriptor(xml, (id) => statusById.get(String(id)) || '');
        conv.unknownStatusIds.forEach((id) => unknownIds.add(id));
      } catch (e) {
        badXml.push(`${name} (${e.message})`);
      }
    }
    if (!conv) noRules.push(name);
    return {
      name,
      projects: withProjects ? [...(usedBy.get(lower(name)) || [])].sort() : [],
      statuses: conv ? conv.statuses : [],
      transitions: conv ? conv.transitions : [],
    };
  });
  if (badXml.length) notes.push(`${plural(badXml.length, 'descriptor')} could not be read: ${sample(badXml, 2)}`);
  if (noRules.length) {
    partial = true;
    notes.push(`${plural(noRules.length, 'workflow')} without transitions, because the XML was not available: ${sample(noRules)}`);
  }
  if (unknownIds.size) notes.push(`steps use unknown status IDs ${sample([...unknownIds])}; the step name was used`);
  return { items, partial, notes };
}

// ---------- custom fields ----------

const SELECT_TYPE = /:(select|multiselect|radiobuttons|multicheckboxes|cascadingselect)$/i;
const fieldKey = (id) => (/^\d+$/.test(String(id).trim()) ? `customfield_${String(id).trim()}` : String(id).trim());

/** Options of one field for one project (or the global context), or null when the endpoint is missing. */
async function restOptions(ctx, field, projectId, state) {
  const forms = state.form ? [state.form] : ['key', 'number'];
  for (const form of forms) {
    const idPart = form === 'key' ? field.id : field.id.replace(/^customfield_/, '');
    const values = [];
    let firstId = null;
    let ok = true;
    for (let page = 0; page < 20; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await ctx.jira.get(`/rest/api/2/customFields/${encodeURIComponent(idPart)}/options`, {
        params: { projectIds: projectId || undefined, startAt: page * 1000, maxResults: 1000, page },
        accept: [200, 400, 403, 404, 405],
      });
      if (r.status !== 200) { ok = false; break; }
      const opts = listOf(r.body, 'values', 'options');
      if (!opts.length || (page > 0 && opts[0] && opts[0].id === firstId)) break;
      if (page === 0) firstId = opts[0] && opts[0].id;
      opts.forEach((o) => { const v = o && (o.value ?? o.name); if (v !== undefined && v !== null && String(v).trim()) values.push(String(v)); });
      if (opts.length < 1000 || (r.body && r.body.isLast)) break;
    }
    if (ok) { state.form = form; return [...new Set(values)]; }
  }
  return null;
}

async function customFields(ctx) {
  const { jira } = ctx;
  const notes = [];
  let partial = false;
  const fields = listOf(await jira.json('/rest/api/2/field'))
    .filter((f) => f && f.custom && f.id && f.name)
    .map((f) => ({ id: f.id, name: f.name, type: (f.schema && f.schema.custom) || '', contexts: [] }));
  const byId = new Map(fields.map((f) => [f.id, f]));
  const keyOf = new Map((await ctx.projectList()).map((p) => [p.id, p.key]));
  const selects = fields.filter((f) => SELECT_TYPE.test(f.type));

  const dbRows = readCsv(ctx.dbDir, 'field-options.csv', ['field_id', 'option_value']);
  if (dbRows) {
    // One context per field configuration scheme, with its projects and top-level options.
    const ctxs = new Map();
    dbRows.forEach((r) => {
      const f = byId.get(fieldKey(r.field_id));
      if (!f) return;
      const k = `${f.id}|${r.context || 'Default'}`;
      if (!ctxs.has(k)) ctxs.set(k, { field: f, name: r.context || 'Default', projects: new Set(), options: [] });
      const c = ctxs.get(k);
      if (r.project_key) c.projects.add(r.project_key.trim().toUpperCase());
      if (r.option_value && !c.options.includes(r.option_value)) c.options.push(r.option_value);
    });
    ctxs.forEach((c) => c.field.contexts.push({ name: c.name, projects: [...c.projects].sort(), options: c.options }));
    return { items: fields, partial, notes: ['select options from the database export'] };
  }
  if (!selects.length) return { items: fields, partial, notes };

  // Project scope of each field (Jira 8.x "customFields" admin resource).
  const scope = new Map();
  try {
    for (let startAt = 0; startAt < 100000;) {
      // eslint-disable-next-line no-await-in-loop
      const r = await jira.get('/rest/api/2/customFields', { params: { startAt, maxResults: 1000 }, accept: [200, 403, 404] });
      if (r.status !== 200) break;
      const vals = listOf(r.body, 'values');
      vals.forEach((v) => scope.set(fieldKey(v.id), { all: v.isAllProjects !== false && !(v.projectIds || []).length, projectIds: (v.projectIds || []).map(String) }));
      if (!vals.length || r.body.isLast || vals.length < 1000) break;
      startAt += vals.length;
    }
  } catch (e) { if (e.status === 401) throw e; }

  ctx.log(`  Reading options of ${plural(selects.length, 'select field')}…`);
  const state = {};
  let unsupported = false;
  let capped = 0;
  await pool(selects, ctx.concurrency, async (f) => {
    if (unsupported) return;
    const sc = scope.get(f.id) || { all: true, projectIds: [] };
    const pids = sc.projectIds.slice(0, 50);
    let global = await restOptions(ctx, f, null, state);
    // The endpoint is missing when neither the global nor a project context can be read.
    if (global === null && (!pids.length || (await restOptions(ctx, f, pids[0], state)) === null)) { unsupported = true; return; }
    global = global || [];
    if (global.length) f.contexts.push({ name: 'Global context', projects: [], options: global });
    // Project contexts that differ from the global one.
    if (sc.projectIds.length > 50) capped += 1;
    const groups = new Map();
    for (const pid of pids) {
      // eslint-disable-next-line no-await-in-loop
      const opts = await restOptions(ctx, f, pid, state);
      if (!opts || !opts.length || opts.join('\n') === global.join('\n')) continue;
      const k = opts.join('\n');
      if (!groups.has(k)) groups.set(k, { name: 'Project context', projects: [], options: opts });
      if (keyOf.get(pid)) groups.get(k).projects.push(keyOf.get(pid));
    }
    groups.forEach((g) => f.contexts.push({ ...g, projects: g.projects.sort() }));
  });
  if (unsupported) {
    partial = true;
    selects.forEach((f) => { f.contexts = []; });
    notes.push('select options could not be read (the options endpoint needs a recent Jira Data Center); use the database export');
  }
  if (capped) notes.push(`${plural(capped, 'field')} used in more than 50 projects: options read for the first 50`);
  return { items: fields, partial, notes };
}

// ---------- filters ----------

async function filters(ctx) {
  const { jira } = ctx;
  const notes = [];
  let partial = false;
  const dbRows = readCsv(ctx.dbDir, 'filters.csv', ['id', 'name', 'jql']);
  if (dbRows) {
    return {
      items: dbRows.filter((r) => r.name).map((r) => ({ id: String(r.id), name: r.name, owner: r.owner || undefined, jql: r.jql || '', shared: 'shared' in r ? truthy(r.shared) : true })),
      notes: ['from the database export'],
    };
  }

  let list = [];
  const first = await jira.get('/rest/api/2/filter/search', {
    // overrideSharePermissions lets a Jira administrator see filters not shared with them.
    params: { startAt: 0, maxResults: 100, expand: 'jql,owner,sharePermissions', overrideSharePermissions: true },
    accept: [200, 400, 404],
  });
  if (first.status === 200) {
    let page = first.body;
    for (let startAt = 0; ;) {
      const vals = listOf(page, 'values');
      list.push(...vals);
      if (!vals.length || page.isLast || (page.total !== undefined && list.length >= page.total)) break;
      startAt += vals.length;
      // eslint-disable-next-line no-await-in-loop
      page = await jira.json('/rest/api/2/filter/search', { startAt, maxResults: 100, expand: 'jql,owner,sharePermissions', overrideSharePermissions: true });
    }
    notes.push('filters visible to the exporting administrator');
  } else {
    // Older versions have no filter search: only the administrator's favourites can be listed.
    list = listOf(await jira.json('/rest/api/2/filter/favourite'));
    partial = true;
    notes.push('this Jira version has no filter search, so only the exporting user\'s favourite filters were read; use the database export for all shared filters');
  }

  // The search may leave out the JQL or the sharing; read those per filter.
  const needDetail = list.filter((f) => f && f.id && (f.jql === undefined || !f.owner));
  await pool(needDetail, ctx.concurrency, async (f) => {
    try { Object.assign(f, await jira.json(`/rest/api/2/filter/${encodeURIComponent(f.id)}`)); } catch (e) { if (e.status === 401) throw e; }
  });
  const needShares = list.filter((f) => f && f.id && !Array.isArray(f.sharePermissions));
  let sharesUnknown = 0;
  await pool(needShares, ctx.concurrency, async (f) => {
    try { f.sharePermissions = listOf(await jira.json(`/rest/api/2/filter/${encodeURIComponent(f.id)}/permission`)); } catch (e) {
      if (e.status === 401) throw e;
      sharesUnknown += 1;
    }
  });
  if (sharesUnknown) notes.push(`the sharing of ${plural(sharesUnknown, 'filter')} could not be read; they are marked shared`);

  const seen = new Set();
  const items = list.filter((f) => f && f.name && !seen.has(String(f.id)) && seen.add(String(f.id))).map((f) => ({
    id: String(f.id),
    name: f.name,
    owner: (f.owner && (f.owner.name || f.owner.key)) || undefined,
    jql: f.jql || '',
    shared: Array.isArray(f.sharePermissions) ? f.sharePermissions.length > 0 : true,
  }));
  return { items, partial, notes };
}

// ---------- permission schemes ----------

async function permissionSchemes(ctx) {
  const { jira } = ctx;
  const notes = [];
  let partial = false;
  const roles = new Map();
  try {
    listOf(await jira.json('/rest/api/2/role')).forEach((r) => roles.set(String(r.id), r.name));
  } catch (e) { if (e.status === 401) throw e; }

  const expand = 'permissions,user,group,projectRole,field';
  const schemes = listOf(await jira.json('/rest/api/2/permissionscheme', { expand }), 'permissionSchemes');
  await pool(schemes.filter((s) => !Array.isArray(s.permissions)), ctx.concurrency, async (s) => {
    Object.assign(s, await jira.json(`/rest/api/2/permissionscheme/${s.id}`, { expand }));
  });

  // Projects per scheme.
  const usedBy = new Map();
  let unmapped = 0;
  await pool(await ctx.projectList(), ctx.concurrency, async (p) => {
    const r = await jira.get(`/rest/api/2/project/${encodeURIComponent(p.key)}/permissionscheme`, { accept: [200, 403, 404] });
    if (r.status !== 200 || !r.body) { unmapped += 1; return; }
    const id = String(r.body.id);
    if (!usedBy.has(id)) usedBy.set(id, []);
    usedBy.get(id).push(p.key);
  });
  if (unmapped) notes.push(`the permission scheme of ${plural(unmapped, 'project')} could not be read`);

  let unnamedRoles = 0;
  const items = schemes.filter((s) => s && s.name).map((s) => ({
    name: s.name,
    projects: (usedBy.get(String(s.id)) || []).sort(),
    grants: listOf(s.permissions).map((p) => {
      const h = p.holder || {};
      let type = h.type || '';
      let holder;
      if (type === 'group') {
        holder = (h.group && h.group.name) || h.parameter;
        if (!holder) type = 'anyone'; // "Group: Anyone" has no group name
      } else if (type === 'projectRole') {
        holder = (h.projectRole && h.projectRole.name) || roles.get(String(h.parameter));
        if (!holder) { unnamedRoles += 1; holder = h.parameter; }
      } else if (type === 'user') {
        holder = (h.user && h.user.name) || h.parameter;
      } else {
        holder = h.parameter || undefined;
      }
      const permission = typeof p.permission === 'string' ? p.permission : '';
      if (!permission || !type) return null;
      return holder ? { permission, holderType: type, holder: String(holder) } : { permission, holderType: type };
    }).filter(Boolean),
  }));
  if (unnamedRoles) { partial = true; notes.push(`${plural(unnamedRoles, 'grant')} name a project role by ID because the role list could not be read`); }
  return { items, partial, notes };
}

// ---------- groups ----------

async function groups(ctx) {
  const { jira } = ctx;
  const notes = [];
  let partial = false;
  const dbRows = readCsv(ctx.dbDir, 'groups.csv', ['name']);
  if (dbRows) {
    const byName = new Map();
    dbRows.forEach((r) => {
      if (!r.name) return;
      const n = Number(r.member_count);
      const prev = byName.get(lower(r.name));
      // A group in several user directories: keep the larger member count.
      if (!prev || (Number.isInteger(n) && n > (prev.memberCount ?? -1))) {
        byName.set(lower(r.name), Number.isInteger(n) && n >= 0 && r.member_count !== '' ? { name: r.name, memberCount: n } : { name: r.name });
      }
    });
    return { items: [...byName.values()], notes: ['from the database export'] };
  }

  const names = new Map();
  const pick = async (query) => {
    const b = await jira.json('/rest/api/2/groups/picker', { query, maxResults: 100000 });
    listOf(b, 'groups').forEach((g) => g && g.name && names.set(lower(g.name), g.name));
    return b && typeof b.total === 'number' ? b.total : null;
  };
  const total = await pick('');
  if (total !== null && names.size < total) {
    // The picker caps its answer; search by letter until every group is found.
    for (const ch of 'abcdefghijklmnopqrstuvwxyz0123456789-_. ') {
      if (names.size >= total) break;
      await pick(ch); // eslint-disable-line no-await-in-loop
    }
    if (names.size < total) { partial = true; notes.push(`${names.size.toLocaleString('en')} of ${total.toLocaleString('en')} groups could be listed; use the database export for all`); }
  }

  const items = [...names.values()].sort((a, b) => a.localeCompare(b)).map((name) => ({ name }));
  if (ctx.memberCounts && items.length) {
    ctx.log(`  Counting members of ${plural(items.length, 'group')}…`);
    let unsupported = false;
    await pool(items, ctx.concurrency, async (g) => {
      if (unsupported) return;
      const r = await jira.get('/rest/api/2/group/member', { params: { groupname: g.name, includeInactiveUsers: true, maxResults: 1 }, accept: [200, 403, 404] });
      if (r.status === 200 && r.body && Number.isInteger(r.body.total)) g.memberCount = r.body.total;
      else if (r.status === 404 && !items.some((x) => x.memberCount !== undefined)) unsupported = true;
    });
    if (unsupported) { items.forEach((g) => { delete g.memberCount; }); notes.push('member counts are not available in this Jira version'); }
  }
  return { items, partial, notes };
}

// ---------- users ----------

async function users(ctx) {
  const { jira } = ctx;
  const dbRows = readCsv(ctx.dbDir, 'users.csv', ['username']);
  const seen = new Map();
  if (dbRows) {
    dbRows.forEach((r) => {
      if (!r.username || seen.has(lower(r.username))) return;
      seen.set(lower(r.username), { username: r.username, displayName: r.display_name || r.username, active: 'active' in r ? truthy(r.active) : true });
    });
    return { items: [...seen.values()], notes: ['from the database export; email addresses are not exported'] };
  }
  for (let startAt = 0; startAt < 200000; startAt += 1000) {
    // "." matches every username in Jira Data Center's user search.
    // eslint-disable-next-line no-await-in-loop
    const page = listOf(await jira.json('/rest/api/2/user/search', { username: '.', startAt, maxResults: 1000, includeActive: true, includeInactive: true }));
    const before = seen.size;
    page.forEach((u) => {
      if (u && u.name && !seen.has(lower(u.name))) seen.set(lower(u.name), { username: u.name, displayName: u.displayName || u.name, active: u.active !== false });
    });
    if (page.length < 1000 || seen.size === before) break;
  }
  return { items: [...seen.values()], notes: ['email addresses are not exported'] };
}

// ---------- dashboards ----------

const SYSTEM_DASHBOARD_ID = '10000';

/** Gadget module key from the gadget URI stored by Jira, for example rest/gadgets/1.0/g/<key>/gadgets/x.xml. */
const gadgetType = (raw) => {
  const m = /\/g\/([^/]+)\//.exec(raw || '');
  return m ? m[1] : String(raw || '').trim();
};
const gadgetTitle = (type) => {
  const last = String(type).split(/[:/]/).filter(Boolean).pop() || '';
  return last.replace(/\.xml$/i, '').replace(/-gadget$/i, '').replace(/[-_]/g, ' ').trim();
};
const filterPref = (v) => {
  const m = /^(?:filter-)?(\d+)$/i.exec(String(v || '').trim());
  return m ? m[1] : '';
};

async function dashboards(ctx) {
  const { jira } = ctx;
  const notes = [];
  let partial = false;
  let list;
  const dbRows = readCsv(ctx.dbDir, 'dashboards.csv', ['id', 'name']);
  if (dbRows) {
    list = dbRows.filter((r) => r.name).map((r) => ({ id: String(r.id), name: r.name, owner: r.owner || undefined, shared: 'shared' in r ? truthy(r.shared) : true, gadgets: [] }));
  } else {
    list = [];
    for (let startAt = 0; startAt < 100000;) {
      // eslint-disable-next-line no-await-in-loop
      const b = await jira.json('/rest/api/2/dashboard', { startAt, maxResults: 100 });
      const vals = listOf(b, 'dashboards');
      list.push(...vals.map((d) => ({ id: String(d.id), name: d.name, shared: true, gadgets: [] })));
      if (!vals.length || !b.next || (b.total !== undefined && list.length >= b.total)) break;
      startAt += vals.length;
    }
    notes.push('dashboards visible to the exporting user; owners and sharing need the database export');
  }
  // The system dashboard is not migrated; Cloud has its own default dashboard.
  list = list.filter((d) => d.id !== SYSTEM_DASHBOARD_ID && d.name);

  const gadgetRows = readCsv(ctx.dbDir, 'gadgets.csv', ['dashboard_id', 'gadget_type']);
  if (gadgetRows) {
    const byId = new Map(list.map((d) => [d.id, d]));
    gadgetRows.forEach((r) => {
      const d = byId.get(String(r.dashboard_id).trim());
      if (!d) return;
      const type = gadgetType(r.gadget_type);
      const g = { title: r.title || gadgetTitle(type), type };
      const fid = filterPref(r.filter);
      if (fid) g.filterId = fid;
      d.gadgets.push(g);
    });
  } else if (list.length) {
    partial = true;
    notes.push('gadgets are not in the REST API; add gadgets.csv from the database export to compare the filters dashboards use');
  }
  list.forEach((d) => { if (!d.owner) delete d.owner; });
  return { items: list, partial, notes };
}

export const COLLECTORS = { projects, statuses, workflows, customFields, filters, permissionSchemes, groups, users, dashboards };
