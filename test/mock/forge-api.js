// Stand-in for @forge/api: routes requests to fixture data.
export const calls = [];
const enc = (v) => encodeURIComponent(String(v));
export const route = (strings, ...vals) => strings.reduce((s, str, i) => s + str + (i < vals.length ? enc(vals[i]) : ''), '');
export const assumeTrustedRoute = (s) => s;
export const isForgePlatformError = () => false;

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (body === undefined ? '' : JSON.stringify(body)) });
const page = (values, url) => {
  const p = new URL(`https://x${url}`);
  const start = Number(p.searchParams.get('startAt') || 0);
  const max = Number(p.searchParams.get('maxResults') || 50);
  const slice = values.slice(start, start + max);
  return { values: slice, total: values.length, startAt: start, isLast: start + slice.length >= values.length };
};

export const fixtures = {
  admin: true,
  filters: [
    { id: '1', name: 'PMO carry-over', jql: 'project = PMO AND sprint WAS "PMO Sprint 41"', owner: { accountId: 'a1', active: true }, subscriptions: { size: 2 } },
    { id: '2', name: 'Ops open work', jql: 'project in (OPS, FIN) AND assignee = mlee', owner: { accountId: 'a2', active: false, displayName: 'Old Admin' }, subscriptions: { size: 0 } },
    { id: '3', name: 'Finance backlog', jql: 'project = FIN AND status != Done', owner: { accountId: 'a1', active: true }, subscriptions: { size: 0 } },
    { id: '4', name: 'Empty', jql: '', owner: { accountId: 'a1', active: true } },
  ],
  fields: [
    { id: 'customfield_1', name: 'Customer tier', schema: { custom: 'select' } },
    { id: 'customfield_2', name: 'Customer tier (migrated)', schema: { custom: 'select' } },
    { id: 'customfield_3', name: 'Story points', schema: { custom: 'float' } },
    { id: 'customfield_4', name: 'Region (migrated)', schema: { custom: 'select' } },
  ],
  projects: [
    { id: '10000', key: 'FIN', name: 'Finance', style: 'classic', issueTypes: [{ id: '1', name: 'Task' }, { id: '2', name: 'Bug' }] },
    { id: '10001', key: 'OPS', name: 'Operations', style: 'classic', issueTypes: [{ id: '1', name: 'Task' }] },
  ],
  // FIN Bug uses "Bug Create Screen", which lacks Story points, required by FIN's field configuration.
  screenSetup: {
    itssProjects: [{ issueTypeScreenScheme: { id: '1', name: 'Default' }, projectIds: ['10000', '10001'] }],
    itssMappings: [
      { issueTypeScreenSchemeId: '1', issueTypeId: 'default', screenSchemeId: '1' },
      { issueTypeScreenSchemeId: '1', issueTypeId: '2', screenSchemeId: '2' },
    ],
    screenSchemes: [{ id: 1, name: 'Default', screens: { default: 1 } }, { id: 2, name: 'Bug', screens: { default: 1, create: 2 } }],
    screens: [{ id: 1, name: 'Default Screen' }, { id: 2, name: 'Bug Create Screen' }],
    screenTabs: {
      1: { 11: [{ id: 'summary', name: 'Summary' }, { id: 'customfield_3', name: 'Story points' }] },
      2: { 21: [{ id: 'summary', name: 'Summary' }] },
    },
    fcsProjects: [{ fieldConfigurationScheme: { id: '5', name: 'Finance' }, projectIds: ['10000'] }, { projectIds: ['10001'] }],
    fcsMappings: [{ fieldConfigurationSchemeId: '5', issueTypeId: 'default', fieldConfigurationId: '7' }],
    fieldConfigs: [{ id: 1, name: 'Default Field Configuration', isDefault: true }, { id: 7, name: 'Finance fields' }],
    configFields: {
      1: [{ id: 'summary', isRequired: true }, { id: 'reporter', isRequired: true }],
      7: [{ id: 'summary', isRequired: true }, { id: 'customfield_3', isRequired: true }, { id: 'issuetype', isRequired: true }, { id: 'customfield_1', isRequired: true, isHidden: true }],
    },
  },
  statuses: [
    { id: '1', name: 'Open', statusReference: '1' },
    { id: '2', name: 'Done', statusReference: '2' },
    { id: '3', name: 'Done (migrated)', statusReference: '3' },
  ],
  workflows: [
    {
      id: 'w1', name: 'Finance Core', statuses: [{ statusReference: '1' }, { statusReference: '2' }],
      transitions: [
        { id: '11', name: 'Approve', toStatusReference: '99', links: [{ fromStatusReference: '1' }], validators: [{ ruleKey: 'connect:com.acme.ledger:validator' }], actions: [{ ruleKey: 'system:update-field' }], conditions: { conditions: [], conditionGroups: [] } },
        { id: '12', name: 'Close', toStatusReference: '2', links: [], validators: [], actions: [], conditions: null },
      ],
      usages: [{ projectId: '10000', issueTypeIds: [] }],
    },
    { id: 'w2', name: 'Old workflow', statuses: [{ statusReference: '1' }], transitions: [], usages: [] },
  ],
  dashboards: [
    { id: '100', name: 'Finance board', owner: { accountId: 'a1', displayName: 'Ann Lee', active: true }, sharePermissions: [{ type: 'global' }] },
    { id: '101', name: 'Old ops wall', owner: { accountId: 'a2', displayName: 'Old Admin', active: false }, sharePermissions: [{ type: 'project-unknown' }] },
  ],
  groups: [{ name: 'jira-users', groupId: 'g1' }],
  schemes: [{
    id: 1, name: 'Default scheme', permissions: [
      { id: 1, permission: 'BROWSE_PROJECTS', holder: { type: 'group', parameter: 'jira-users', value: 'g1' } },
      { id: 2, permission: 'EDIT_ISSUES', holder: { type: 'group', parameter: 'ldap-ops-oncall', value: 'g-missing' } },
      { id: 3, permission: 'BROWSE_PROJECTS', holder: { type: 'anyone' } },
      { id: 4, permission: 'DELETE_ISSUES', holder: { type: 'user', parameter: 'u-inactive' } },
      { id: 5, permission: 'DELETE_ISSUES', holder: { type: 'user', parameter: 'u-gone' } },
      { id: 6, permission: 'ADMINISTER_PROJECTS', holder: { type: 'user', parameter: 'u-ok' } },
    ],
  }],
  users: [{ accountId: 'u-inactive', active: false, displayName: 'Jane Old' }, { accountId: 'u-ok', active: true, displayName: 'Sam Lee' }],
};

function handle(url, opts) {
  const f = fixtures;
  if (url === '/rest/api/3/permissions/check' && opts.method === 'POST') {
    const b = JSON.parse(opts.body);
    f.permissionChecks = (f.permissionChecks || 0) + 1;
    return json(200, { globalPermissions: f.admin && b.accountId === 'admin-1' ? ['ADMINISTER'] : [], projectPermissions: [] });
  }
  if (url.startsWith('/rest/api/3/mypermissions')) return json(200, { permissions: { ADMINISTER: { havePermission: f.admin } } });
  if (url.startsWith('/rest/api/3/serverInfo')) return json(200, { baseUrl: 'https://acme.atlassian.net', serverTitle: 'Acme Jira' });
  if (url.startsWith('/rest/api/3/user?')) return json(200, { displayName: 'Test Admin' });
  if (url.startsWith('/rest/api/3/filter/search')) {
    // Simulates a slow site: the clock jumps a minute, so the check runs past its time limit.
    if (f.slowFilters) { const real = Date.now; const skew = 60000; Date.now = () => real() + skew; setTimeout(() => { Date.now = real; }, 0); }
    return json(200, page(f.filters, url));
  }
  if (url.startsWith('/rest/api/3/field/search') && f.failFieldSearch) return json(500, { errorMessages: ['Internal error'] });
  if (url.startsWith('/rest/api/3/jql/parse')) {
    const { queries } = JSON.parse(opts.body);
    return json(200, {
      queries: queries.map((q) => ({
        query: q,
        errors: [
          ...(/WAS/.test(q) ? ["The operator 'WAS' is not supported by the 'sprint' field."] : []),
          ...(/mlee/.test(q) ? ["The value 'mlee' does not exist for the field 'assignee'."] : []),
        ],
      })),
    });
  }
  if (url.startsWith('/rest/api/3/field/search')) return json(200, page(f.fields, url));
  const ctx = url.match(/^\/rest\/api\/3\/field\/([^/?]+)\/context(?:\/([^/?]+)\/option)?\?/);
  if (ctx) {
    const options = (f.fieldOptions || {})[decodeURIComponent(ctx[1])];
    if (!options) return json(404, { errorMessages: ['No field'] });
    if (!ctx[2]) return json(200, page([{ id: '100', name: 'Default context' }], url));
    return json(200, page(options.map((v, i) => ({ id: String(i + 1), value: v })), url));
  }
  if (url.startsWith('/rest/api/3/project/search')) return json(200, page(f.projects, url));
  // ---- screens, screen schemes and field configurations ----
  const sc = f.screenSetup;
  const ids = (name) => new URL(`https://x${url}`).searchParams.getAll(name);
  if (url === '/rest/api/3/field') return json(200, [{ id: 'summary', name: 'Summary' }, { id: 'reporter', name: 'Reporter' }, { id: 'issuetype', name: 'Issue Type' }, ...f.fields]);
  if (url.startsWith('/rest/api/3/issuetypescreenscheme/project')) return json(200, page(sc.itssProjects.filter((v) => v.projectIds.some((p) => ids('projectId').includes(p))), url));
  if (url.startsWith('/rest/api/3/issuetypescreenscheme/mapping')) return json(200, page(sc.itssMappings.filter((m) => ids('issueTypeScreenSchemeId').includes(m.issueTypeScreenSchemeId)), url));
  if (url.startsWith('/rest/api/3/screenscheme')) return json(200, page(sc.screenSchemes.filter((s) => ids('id').includes(String(s.id))), url));
  if (url.startsWith('/rest/api/3/fieldconfigurationscheme/project')) return json(200, page(sc.fcsProjects.filter((v) => v.projectIds.some((p) => ids('projectId').includes(p))), url));
  if (url.startsWith('/rest/api/3/fieldconfigurationscheme/mapping')) return json(200, page(sc.fcsMappings.filter((m) => ids('fieldConfigurationSchemeId').includes(m.fieldConfigurationSchemeId)), url));
  const fcf = url.match(/^\/rest\/api\/3\/fieldconfiguration\/([^/?]+)\/fields/);
  if (fcf) return json(200, page(sc.configFields[fcf[1]] || [], url));
  if (url.startsWith('/rest/api/3/fieldconfiguration')) return json(200, page(sc.fieldConfigs, url));
  const tabFields = url.match(/^\/rest\/api\/3\/screens\/([^/?]+)\/tabs\/([^/?]+)\/fields/);
  if (tabFields) return json(200, (sc.screenTabs[tabFields[1]] || {})[tabFields[2]] || []);
  const tabs = url.match(/^\/rest\/api\/3\/screens\/([^/?]+)\/tabs$/);
  if (tabs) return json(200, Object.keys(sc.screenTabs[tabs[1]] || {}).map((id) => ({ id, name: 'Field Tab' })));
  if (url.startsWith('/rest/api/3/screens?')) return json(200, page(sc.screens, url));
  if (url.startsWith('/rest/api/3/statuses/search')) return json(200, page(f.statuses, url));
  if (url === '/rest/api/3/status') return json(200, f.allStatuses || []);
  if (url.startsWith('/rest/api/3/workflows/search')) return json(200, page(f.workflows, url));
  if (url.startsWith('/rest/api/3/group/bulk')) return json(200, page(f.groups, url));
  if (url.startsWith('/rest/api/3/permissionscheme')) return json(200, { permissionSchemes: f.schemes });
  if (url.startsWith('/rest/api/3/user/bulk')) {
    const ids = new URL(`https://x${url}`).searchParams.getAll('accountId');
    return json(200, { values: f.users.filter((u) => ids.includes(u.accountId)), isLast: true });
  }
  if (url.startsWith('/rest/api/3/users/search')) return json(200, [{ accountId: 'u-ok', accountType: 'atlassian', active: true, displayName: 'Sam Lee' }, { accountId: 'app', accountType: 'app', active: true, displayName: 'Bot' }]);
  if (url.startsWith('/rest/api/3/dashboard/search')) return json(200, page(f.dashboards, url));
  const gadgets = url.match(/^\/rest\/api\/3\/dashboard\/([^/?]+)\/gadget/);
  if (gadgets) return json(200, { gadgets: (f.gadgets || {})[gadgets[1]] || [] });
  if (url.startsWith('/rest/api/3/screens')) return json(200, { values: [], total: 7 });
  // ---- creating, finding and linking Jira issues ----
  const typeFields = url.match(/^\/rest\/api\/3\/issue\/createmeta\/FIN\/issuetypes\/([^/?]+)/);
  if (typeFields) {
    const base = [
      { fieldId: 'summary', name: 'Summary', required: true },
      { fieldId: 'issuetype', name: 'Issue Type', required: true },
      { fieldId: 'description', name: 'Description', required: false },
      { fieldId: 'reporter', name: 'Reporter', required: true, hasDefaultValue: true },
    ];
    // Task: priority, assignee and labels on the create screen. Story: none of them, and a required field.
    const extra = typeFields[1] === '3'
      ? [
        { fieldId: 'priority', name: 'Priority', required: false, allowedValues: [{ id: '1', name: 'Highest' }, { id: '2', name: 'High' }, { id: '3', name: 'Medium' }], defaultValue: { id: '3' } },
        { fieldId: 'assignee', name: 'Assignee', required: false },
        { fieldId: 'labels', name: 'Labels', required: false },
      ]
      : [{ fieldId: 'customfield_9', name: 'Team', required: true, hasDefaultValue: false }];
    return json(200, { fields: [...base, ...extra] });
  }
  if (url.startsWith('/rest/api/3/issue/createmeta/FIN/issuetypes')) return json(200, { issueTypes: [{ id: '5', name: 'Sub-task', subtask: true }, { id: '3', name: 'Task', subtask: false }, { id: '10', name: 'Story', subtask: false }] });
  if (url.startsWith('/rest/api/3/user/assignable/search')) {
    // One account looked up directly: u-far is assignable but not in the first page.
    const one = new URL(`https://x${url}`).searchParams.get('accountId');
    const far = { 'u-far': 'Alex Far', 'admin-1': 'Test Admin' };
    if (one) { f.assignableLookups = [...(f.assignableLookups || []), one]; return json(200, far[one] ? [{ accountId: one, accountType: 'atlassian', active: true, displayName: far[one] }] : []); }
    return json(200, [{ accountId: 'u-ok', accountType: 'atlassian', active: true, displayName: 'Sam Lee' }, { accountId: 'app', accountType: 'app', displayName: 'Bot' }]);
  }
  if (url === '/rest/api/3/issue' && opts.method === 'POST') { f.createdIssue = JSON.parse(opts.body); return json(201, { key: 'FIN-123' }); }
  const NAMES = { 'u-ok': 'Sam Lee', 'u-far': 'Alex Far', 'admin-1': 'Test Admin' };
  const issueFixture = (key) => {
    // The issue created last, as it was created.
    const made = key === 'FIN-123' && f.createdIssue ? f.createdIssue.fields : null;
    if (made) {
      return {
        key,
        fields: {
          summary: made.summary, issuetype: { name: made.issuetype.id === '10' ? 'Story' : 'Task' }, status: { name: 'To Do', statusCategory: { key: 'new' } },
          assignee: made.assignee ? { accountId: made.assignee.id, displayName: NAMES[made.assignee.id] || made.assignee.id } : null, priority: made.priority ? { name: 'High' } : null,
        },
      };
    }
    return { key, fields: { summary: `Issue ${key}`, issuetype: { name: 'Task' }, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, assignee: { accountId: 'u-ok', displayName: 'Sam Lee' }, priority: { name: 'High' } } };
  };
  // A test can move an issue in Jira: f.issueStatus[key] = { name, category }.
  const withStatus = (issue) => {
    const s = (f.issueStatus || {})[issue.key];
    const out = s ? { ...issue, fields: { ...issue.fields, status: { name: s.name, statusCategory: { key: s.category } } } } : issue;
    // f.issueAssignee[key] = { accountId, displayName } or null moves the assignee.
    const a = f.issueAssignee || {};
    return issue.key in a ? { ...out, fields: { ...out.fields, assignee: a[issue.key] } } : out;
  };
  if (url === '/rest/api/3/search/jql' && opts.method === 'POST') {
    f.lastSearch = JSON.parse(opts.body);
    return json(200, { issues: [issueFixture('MIG-101'), issueFixture('ITSD-482')] });
  }
  const getIssue = url.match(/^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)\?/);
  if (getIssue) {
    f.issueReads = (f.issueReads || 0) + 1;
    return (f.issues || ['MIG-101', 'ITSD-482', 'FIN-123']).includes(getIssue[1]) ? json(200, withStatus(issueFixture(getIssue[1]))) : json(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
  }
  return json(404, { errorMessages: [`No fixture for ${url}`] });
}

const requester = (who) => ({
  requestJira: async (url, opts = {}) => {
    calls.push({ who, url, method: opts.method || 'GET' });
    if (who === 'user' && fixtures.noUserToken) { const e = new Error('PROXY_ERR: Forge platform failed to process runtime HTTP request - 500 - UNAVAILABLE_TOKEN_ERROR'); e.status = 500; e.errorCode = 'UNAVAILABLE_TOKEN_ERROR'; throw e; }
    return handle(url, opts);
  },
});
const api = { asApp: () => requester('app'), asUser: () => requester('user') };
export default api;
