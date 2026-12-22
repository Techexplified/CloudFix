// A small Jira Data Center stand-in for the exporter test: the REST endpoints the exporter reads,
// served over real HTTP. `mode` switches behaviour: 'ok' (Jira 9), 'old' (endpoints missing as in
// older versions), 'websudo' (workflow XML page asks for a login), 'cloud' (a Cloud site).
import http from 'node:http';

export const TOKEN = 'good-token';

export const FIN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE workflow PUBLIC "-//OpenSymphony Group//DTD OSWorkflow 2.8//EN" "http://www.opensymphony.com/osworkflow/workflow_2_8.dtd">
<workflow>
  <meta name="jira.description">FIN approvals &amp; sign-off</meta>
  <!-- initial transition -->
  <initial-actions>
    <action id="1" name="Create">
      <validators>
        <validator name="" type="class">
          <arg name="class.name">com.atlassian.jira.workflow.validator.PermissionValidator</arg>
          <arg name="permission">Create Issue</arg>
        </validator>
      </validators>
      <results>
        <unconditional-result old-status="null" status="open" step="1">
          <post-functions>
            <function type="class">
              <arg name="class.name">com.atlassian.jira.workflow.function.issue.IssueCreateFunction</arg>
            </function>
          </post-functions>
        </unconditional-result>
      </results>
    </action>
  </initial-actions>
  <global-actions>
    <action id="51" name="Reject">
      <results><unconditional-result old-status="null" status="null" step="4"/></results>
    </action>
  </global-actions>
  <common-actions>
    <action id="11" name="Submit for approval">
      <restrict-to>
        <conditions type="AND">
          <condition type="class"><arg name="class.name">com.atlassian.jira.workflow.condition.AllowOnlyReporter</arg></condition>
          <conditions type="OR">
            <condition type="class">
              <arg name="class.name">com.onresolve.jira.groovy.GroovyCondition</arg>
              <arg name="full.module.key">com.onresolve.jira.groovy.groovyrunner:runner-condition</arg>
              <arg name="script"><![CDATA[issue.reporter != null && 1 < 2]]></arg>
            </condition>
            <condition type="class">
              <arg name="class.name">com.atlassian.jira.workflow.condition.UserInGroupCondition</arg>
              <arg name="full.module.key">com.atlassian.jira.plugin.system.workflow:usergroup-condition</arg>
            </condition>
          </conditions>
        </conditions>
      </restrict-to>
      <validators>
        <validator name="" type="class">
          <arg name="class.name">com.innovalog.jmwe.plugins.validators.FieldHasBeenModifiedValidator</arg>
          <arg name="full.module.key">com.innovalog.jmwe.jira-misc-workflow-extensions:field-modified-validator</arg>
        </validator>
      </validators>
      <results>
        <unconditional-result old-status="null" status="null" step="2">
          <post-functions>
            <function type="class">
              <arg name="class.name">com.innovalog.jmwe.plugins.functions.SetFieldValueFunction</arg>
              <arg name="full.module.key">com.innovalog.jmwe.jira-misc-workflow-extensions:set-field-value-function</arg>
            </function>
            <function type="class"><arg name="class.name">com.atlassian.jira.workflow.function.issue.UpdateIssueStatusFunction</arg></function>
          </post-functions>
        </unconditional-result>
      </results>
    </action>
  </common-actions>
  <steps>
    <step id="1" name="Open"><meta name="jira.status.id">1</meta>
      <actions><common-action id="11"/></actions>
    </step>
    <step id="2" name="Awaiting Approval step"><meta name="jira.status.id">10100</meta>
      <actions>
        <action id="21" name="Approve"><results><unconditional-result old-status="null" status="null" step="3"/></results></action>
      </actions>
    </step>
    <step id="3" name="Done"><meta name="jira.status.id">10001</meta></step>
    <step id="4" name="Rejected"><meta name="jira.status.id">10102</meta>
      <actions><common-action id="11"/></actions>
    </step>
  </steps>
</workflow>
`;

const simpleXml = (statusIds) => `<?xml version="1.0" encoding="UTF-8"?>
<workflow>
  <initial-actions><action id="1" name="Create"><results><unconditional-result step="1"/></results></action></initial-actions>
  <steps>
${statusIds.map((s, i) => `    <step id="${i + 1}" name="Step ${i + 1}"><meta name="jira.status.id">${s}</meta>${i + 1 < statusIds.length ? `<actions><action id="${10 + i}" name="Next ${i + 1}"><results><unconditional-result step="${i + 2}"/></results></action></actions>` : ''}</step>`).join('\n')}
  </steps>
</workflow>`;

export const WORKFLOW_XML = {
  jira: simpleXml(['1', '3', '10001']),
  'FIN: Approval Workflow': FIN_XML,
  'OPS: Incident Workflow': simpleXml(['1', '3', '10001']),
  'Old Workflow': simpleXml(['1', '10001']),
};

export const USERS = Array.from({ length: 1500 }, (_, i) => ({
  name: `u${String(i + 1).padStart(4, '0')}`, key: `JIRAUSER${10000 + i}`, displayName: `User ${i + 1}`,
  emailAddress: `u${i + 1}@example.com`, active: (i + 1) % 10 !== 0,
}));
export const GROUPS = ['jira-software-users', 'jira-administrators', ...Array.from({ length: 43 }, (_, i) => `team-${String(i + 1).padStart(2, '0')}`)];

const FILTERS = [
  { id: '10200', name: 'FIN - Awaiting approval', owner: { name: 'u0001', key: 'JIRAUSER10000' }, jql: 'project = FIN AND status = "Awaiting Approval"', sharePermissions: [{ type: 'group', group: { name: 'jira-software-users' } }] },
  { id: '10201', name: 'My work', owner: { name: 'u0002' }, jql: 'assignee = currentUser()', sharePermissions: [] },
  // The search leaves out the JQL, the owner and the sharing of this one.
  { id: '10202', name: 'OPS - Open incidents' },
];
const FILTER_DETAIL = { 10202: { id: '10202', name: 'OPS - Open incidents', owner: { name: 'u0003' }, jql: 'project = OPS AND resolution = Unresolved' } };

export function startMockDc({ mode = 'ok' } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const q = (k) => u.searchParams.get(k);
    calls.push(`${p}${u.search}`);
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { errorMessages: ['Unauthorized'] });
    const old = mode === 'old';

    if (p === '/rest/api/2/serverInfo') return send(200, { baseUrl: 'https://jira.example.com', version: '9.12.7', deploymentType: mode === 'cloud' ? 'Cloud' : 'Server', serverTitle: 'Example Jira' });
    if (p === '/rest/api/2/mypermissions') return send(200, { permissions: { ADMINISTER: { havePermission: true } } });
    if (p === '/rest/api/2/project') return send(200, [{ id: '10000', key: 'FIN', name: 'Finance' }, { id: '10001', key: 'OPS', name: 'Operations' }]);
    if (p === '/rest/api/2/status') {
      return send(200, [
        { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
        { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        { id: '10001', name: 'Done', statusCategory: { key: 'done' } },
        { id: '10100', name: 'Awaiting Approval', statusCategory: { key: 'indeterminate' } },
        { id: '10102', name: 'Rejected', statusCategory: { key: 'done' } },
      ]);
    }
    if (p === '/rest/api/2/workflow') return send(200, Object.keys(WORKFLOW_XML).map((name) => ({ name, steps: 3 })));
    if (p === '/secure/admin/workflows/ViewWorkflowXml.jspa') {
      if (mode === 'websudo') { res.writeHead(302, { location: '/secure/admin/WebSudoAuthenticate!default.jspa' }); return res.end(); }
      const xml = WORKFLOW_XML[q('workflowName')];
      return xml ? send(200, xml, 'text/xml') : send(404, '<html>Not found</html>', 'text/html');
    }
    let m = /^\/rest\/api\/2\/project\/([A-Z]+)\/workflowscheme$/.exec(p);
    if (m) {
      if (old) return send(404, { errorMessages: ['null for uri'] });
      return send(200, m[1] === 'FIN'
        ? { id: 10100, name: 'FIN scheme', defaultWorkflow: 'jira', issueTypeMappings: { 10002: 'FIN: Approval Workflow' } }
        : { id: 10101, name: 'OPS scheme', defaultWorkflow: 'OPS: Incident Workflow', issueTypeMappings: {} });
    }
    m = /^\/rest\/projectconfig\/1\/workflowscheme\/([A-Z]+)$/.exec(p);
    if (m) {
      return send(200, m[1] === 'FIN'
        ? { id: 10100, name: 'FIN scheme', mappings: [{ name: 'jira', issueTypes: [] }, { name: 'FIN: Approval Workflow', issueTypes: ['10002'] }] }
        : { id: 10101, name: 'OPS scheme', mappings: [{ name: 'OPS: Incident Workflow', issueTypes: [] }] });
    }

    if (p === '/rest/api/2/field') {
      return send(200, [
        { id: 'summary', name: 'Summary', custom: false, schema: { system: 'summary' } },
        { id: 'customfield_10100', name: 'Cost Center', custom: true, schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' } },
        { id: 'customfield_10101', name: 'Story Points', custom: true, schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float' } },
        { id: 'customfield_10102', name: 'Region', custom: true, schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:multiselect' } },
      ]);
    }
    if (p === '/rest/api/2/customFields') {
      if (old) return send(404, {});
      return send(200, { startAt: 0, maxResults: 1000, total: 3, isLast: true, values: [
        { id: 'customfield_10100', name: 'Cost Center', isAllProjects: true, projectIds: [] },
        { id: 'customfield_10101', name: 'Story Points', isAllProjects: true, projectIds: [] },
        { id: 'customfield_10102', name: 'Region', isAllProjects: false, projectIds: [10000, 10001] },
      ] });
    }
    m = /^\/rest\/api\/2\/customFields\/([^/]+)\/options$/.exec(p);
    if (m) {
      if (old) return send(404, {});
      const pid = q('projectIds');
      if (m[1] === 'customfield_10100') return send(200, { values: pid ? [] : [{ id: 1, value: 'CC-100 Finance' }, { id: 2, value: 'CC-200 IT', disabled: true }], isLast: true });
      if (m[1] === 'customfield_10102') return send(200, { values: pid ? [{ id: 5, value: 'EMEA' }, { id: 6, value: 'APAC' }] : [], isLast: true });
      return send(404, {});
    }

    if (p === '/rest/api/2/filter/search') {
      if (old) return send(404, {});
      const startAt = Number(q('startAt') || 0);
      // Two per page, to test paging.
      const values = FILTERS.slice(startAt, startAt + 2);
      return send(200, { startAt, maxResults: 2, total: FILTERS.length, isLast: startAt + 2 >= FILTERS.length, values });
    }
    if (p === '/rest/api/2/filter/favourite') return send(200, [FILTERS[0]]);
    m = /^\/rest\/api\/2\/filter\/(\d+)(\/permission)?$/.exec(p);
    if (m) {
      if (m[2]) return send(200, m[1] === '10202' ? [{ type: 'global' }] : []);
      return FILTER_DETAIL[m[1]] ? send(200, FILTER_DETAIL[m[1]]) : send(404, {});
    }

    if (p === '/rest/api/2/role') return send(200, [{ id: 10002, name: 'Administrators' }, { id: 10001, name: 'Developers' }]);
    if (p === '/rest/api/2/permissionscheme') {
      return send(200, { permissionSchemes: [
        { id: 0, name: 'Default Permission Scheme', permissions: [
          { id: 1, permission: 'BROWSE_PROJECTS', holder: { type: 'group', parameter: 'jira-software-users', group: { name: 'jira-software-users' } } },
          { id: 2, permission: 'CREATE_ISSUES', holder: { type: 'projectRole', parameter: '10002' } },
          { id: 3, permission: 'BROWSE_PROJECTS', holder: { type: 'group' } },
          { id: 4, permission: 'DELETE_ISSUES', holder: { type: 'user', parameter: 'JIRAUSER10000', user: { name: 'u0001' } } },
          { id: 5, permission: 'ASSIGNABLE_USER', holder: { type: 'assignee' } },
        ] },
        // Listed without its permissions: the exporter reads it on its own.
        { id: 10100, name: 'FIN Permission Scheme' },
      ] });
    }
    if (p === '/rest/api/2/permissionscheme/10100') {
      return send(200, { id: 10100, name: 'FIN Permission Scheme', permissions: [
        { id: 7, permission: 'TRANSITION_ISSUES', holder: { type: 'projectRole', parameter: '10001', projectRole: { name: 'Developers' } } },
      ] });
    }
    m = /^\/rest\/api\/2\/project\/([A-Z]+)\/permissionscheme$/.exec(p);
    if (m) return send(200, m[1] === 'FIN' ? { id: 10100, name: 'FIN Permission Scheme' } : { id: 0, name: 'Default Permission Scheme' });

    if (p === '/rest/api/2/groups/picker') {
      // Capped at 20 whatever maxResults asks, as the autocomplete limit does.
      const query = (q('query') || '').toLowerCase();
      const hits = GROUPS.filter((g) => g.includes(query));
      return send(200, { header: `Showing ${Math.min(20, hits.length)} of ${hits.length} matching groups`, total: hits.length, groups: hits.slice(0, 20).map((name) => ({ name, html: name })) });
    }
    if (p === '/rest/api/2/group/member') {
      if (old) return send(404, {});
      const g = q('groupname');
      return GROUPS.includes(g) ? send(200, { total: g.length, values: [], isLast: false }) : send(404, {});
    }
    if (p === '/rest/api/2/user/search') {
      const startAt = Number(q('startAt') || 0);
      const max = Math.min(1000, Number(q('maxResults') || 50));
      return send(200, q('username') === '.' ? USERS.slice(startAt, startAt + max) : []);
    }
    if (p === '/rest/api/2/dashboard') {
      const all = [{ id: '10000', name: 'System Dashboard' }, { id: '10300', name: 'Finance approvals' }, { id: '10301', name: 'Ops wall' }];
      const startAt = Number(q('startAt') || 0);
      return send(200, { startAt, maxResults: 100, total: all.length, dashboards: all.slice(startAt, startAt + 100) });
    }
    return send(404, { errorMessages: [`No mock for ${p}`] });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}`;
      resolve({ url, calls, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
