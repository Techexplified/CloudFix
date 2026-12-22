// Builds samples/cloudfix-snapshot-sample.zip: a small Jira Data Center snapshot in the
// CloudFix snapshot format (docs/snapshot-format.md), for trying the upload and the comparison.
//
//   cd static/CloudFix
//   npm run sample-snapshot
//
// The data is invented. Against a real Cloud site most entries show as differences, because
// the sample's projects, fields and schemes do not exist there; use the exporter's output for real results.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'samples', 'cloudfix-snapshot-sample.zip');

const SYS = 'com.atlassian.jira.plugin.system.customfieldtypes';
const JMWE = 'com.innovalog.jmwe.jira-misc-workflow-extensions';
const SR = 'com.onresolve.jira.groovy.groovyrunner';

const data = {
  projects: [
    { key: 'FIN', name: 'Finance Operations' },
    { key: 'OPS', name: 'IT Operations' },
    { key: 'HR', name: 'People Team' },
    { key: 'MKT', name: 'Marketing' },
  ],
  statuses: [
    { id: '1', name: 'To Do', category: 'new' },
    { id: '3', name: 'In Progress', category: 'indeterminate' },
    { id: '10001', name: 'Done', category: 'done' },
    { id: '10100', name: 'Awaiting Approval', category: 'indeterminate' },
    { id: '10101', name: 'In Review', category: 'indeterminate' },
    { id: '10102', name: 'Rejected', category: 'done' },
  ],
  workflows: [
    {
      name: 'FIN: Approval Workflow',
      projects: ['FIN'],
      statuses: ['To Do', 'Awaiting Approval', 'In Progress', 'Done', 'Rejected'],
      transitions: [
        { name: 'Create', from: [], to: 'To Do', validators: [], conditions: [], postFunctions: [{ type: 'com.atlassian.jira.workflow.function.issue.IssueCreateFunction' }] },
        {
          name: 'Submit for approval',
          from: ['To Do'],
          to: 'Awaiting Approval',
          validators: [
            { type: 'com.atlassian.jira.workflow.validator.FieldRequiredValidator' },
            { type: 'com.innovalog.jmwe.plugins.validators.FieldHasBeenModifiedValidator', app: JMWE },
          ],
          conditions: [{ type: 'com.atlassian.jira.workflow.condition.AllowOnlyReporter' }],
          postFunctions: [{ type: 'com.innovalog.jmwe.plugins.functions.SetFieldValueFunction', app: JMWE }],
        },
        {
          name: 'Approve',
          from: ['Awaiting Approval'],
          to: 'In Progress',
          validators: [{ type: 'com.atlassian.jira.workflow.validator.PermissionValidator' }],
          conditions: [{ type: 'com.onresolve.jira.groovy.GroovyCondition', app: SR }],
          postFunctions: [{ type: 'com.onresolve.jira.groovy.GroovyFunctionPlugin', app: SR }],
        },
        { name: 'Reject', from: ['Awaiting Approval'], to: 'Rejected', validators: [], conditions: [], postFunctions: [] },
        { name: 'Done', from: ['In Progress'], to: 'Done', validators: [], conditions: [], postFunctions: [] },
      ],
    },
    {
      name: 'OPS: Incident Workflow',
      projects: ['OPS'],
      statuses: ['To Do', 'In Progress', 'In Review', 'Done'],
      transitions: [
        { name: 'Start work', from: ['To Do'], to: 'In Progress', validators: [], conditions: [], postFunctions: [] },
        { name: 'Send to review', from: ['In Progress'], to: 'In Review', validators: [{ type: 'com.atlassian.jira.workflow.validator.FieldRequiredValidator' }], conditions: [], postFunctions: [] },
        { name: 'Resolve', from: ['In Review'], to: 'Done', validators: [], conditions: [], postFunctions: [] },
      ],
    },
    {
      name: 'Software Simplified Workflow for Project MKT',
      projects: ['MKT'],
      statuses: ['To Do', 'In Progress', 'Done'],
      transitions: [
        { name: 'Any to Done', from: [], to: 'Done', validators: [], conditions: [], postFunctions: [] },
      ],
    },
    { name: 'Old Change Workflow', projects: [], statuses: ['To Do', 'Done'], transitions: [] },
  ],
  customFields: [
    { id: 'customfield_10002', name: 'Story Points', type: `${SYS}:float`, contexts: [] },
    { id: 'customfield_10100', name: 'Cost Center', type: `${SYS}:select`, contexts: [{ name: 'Default', projects: ['FIN'], options: ['CC-100 Finance', 'CC-200 IT', 'CC-300 People'] }] },
    { id: 'customfield_10101', name: 'Approval Level', type: `${SYS}:radiobuttons`, contexts: [{ name: 'Default', projects: ['FIN'], options: ['Manager', 'Director', 'CFO'] }] },
    { id: 'customfield_10102', name: 'Affected Services', type: `${SYS}:multiselect`, contexts: [{ name: 'Default', projects: ['OPS'], options: ['Email', 'VPN', 'Payroll', 'Website'] }] },
    { id: 'customfield_10103', name: 'Incident Start', type: `${SYS}:datetime`, contexts: [] },
    { id: 'customfield_10104', name: 'Vendor Reference', type: `${SYS}:textfield`, contexts: [] },
    { id: 'customfield_10008', name: 'Epic Link', type: 'com.pyxis.greenhopper.jira:gh-epic-link', contexts: [] },
  ],
  filters: [
    { id: '10200', name: 'FIN - Awaiting approval', owner: 'asmith', jql: 'project = FIN AND status = "Awaiting Approval" ORDER BY created ASC', shared: true },
    { id: '10201', name: 'OPS - Open incidents', owner: 'bkhan', jql: 'project = OPS AND resolution = Unresolved AND assignee = bkhan', shared: true },
    { id: '10202', name: 'MKT - Campaign backlog', owner: 'cnguyen', jql: 'project = MKT AND sprint is EMPTY', shared: true },
    { id: '10203', name: 'My open work', owner: 'asmith', jql: 'assignee = currentUser() AND resolution = Unresolved', shared: false },
  ],
  permissionSchemes: [
    {
      name: 'FIN Permission Scheme',
      projects: ['FIN'],
      grants: [
        { permission: 'BROWSE_PROJECTS', holderType: 'group', holder: 'finance-team' },
        { permission: 'CREATE_ISSUES', holderType: 'group', holder: 'finance-team' },
        { permission: 'TRANSITION_ISSUES', holderType: 'projectRole', holder: 'Approvers' },
        { permission: 'ADMINISTER_PROJECTS', holderType: 'projectRole', holder: 'Administrators' },
        { permission: 'DELETE_ISSUES', holderType: 'user', holder: 'asmith' },
      ],
    },
    {
      name: 'Default Permission Scheme',
      projects: ['OPS', 'MKT', 'HR'],
      grants: [
        { permission: 'BROWSE_PROJECTS', holderType: 'applicationRole' },
        { permission: 'CREATE_ISSUES', holderType: 'applicationRole' },
        { permission: 'EDIT_ISSUES', holderType: 'applicationRole' },
        { permission: 'ASSIGN_ISSUES', holderType: 'projectRole', holder: 'Developers' },
        { permission: 'ADMINISTER_PROJECTS', holderType: 'projectRole', holder: 'Administrators' },
      ],
    },
  ],
  groups: [
    { name: 'jira-software-users', memberCount: 240 },
    { name: 'jira-administrators', memberCount: 4 },
    { name: 'finance-team', memberCount: 18 },
    { name: 'ops-oncall', memberCount: 9 },
    { name: 'contractors-2019', memberCount: 0 },
  ],
  users: [
    { username: 'asmith', displayName: 'Alex Smith', active: true },
    { username: 'bkhan', displayName: 'Bilal Khan', active: true },
    { username: 'cnguyen', displayName: 'Chi Nguyen', active: false },
  ],
  dashboards: [
    { id: '10300', name: 'Finance approvals', owner: 'asmith', shared: true, gadgets: [
      { title: 'Awaiting approval', type: 'com.atlassian.jira.gadgets:filter-results-gadget', filterId: '10200' },
      { title: 'Created vs resolved', type: 'com.atlassian.jira.gadgets:created-vs-resolved-issues-chart-gadget', filterName: 'FIN - Awaiting approval' },
    ] },
    { id: '10301', name: 'Ops incidents wall', owner: 'bkhan', shared: true, gadgets: [
      { title: 'Open incidents', type: 'com.atlassian.jira.gadgets:filter-results-gadget', filterId: '10201' },
    ] },
    { id: '10302', name: 'Alex personal', owner: 'asmith', shared: false, gadgets: [] },
  ],
};

const FILES = {
  projects: 'projects.json',
  statuses: 'statuses.json',
  workflows: 'workflows.json',
  customFields: 'custom-fields.json',
  filters: 'filters.json',
  permissionSchemes: 'permission-schemes.json',
  groups: 'groups.json',
  users: 'users.json',
  dashboards: 'dashboards.json',
};

const zip = {};
const categories = Object.entries(FILES).map(([name, file]) => {
  const bytes = strToU8(JSON.stringify(data[name], null, 2));
  zip[file] = bytes;
  return {
    name,
    file,
    count: data[name].length,
    status: 'complete',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
});

const manifest = {
  schemaVersion: '1.0',
  generatedAt: new Date().toISOString(),
  exporter: { name: 'cloudfix-sample', version: '1.0.0' },
  source: { product: 'jira-datacenter', version: '9.12.4', baseUrl: 'https://jira.example.com', title: 'Example Corp Jira (sample)' },
  categories,
};
zip['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, zipSync(zip, { level: 9 }));
console.log(`Wrote ${out}`);

// The same files for the example download in Connections. Its manifest has no checksums, so a
// file can be edited by hand and the zip still passes validation.
const example = {
  'manifest.json': JSON.stringify({
    ...manifest,
    generatedAt: '2026-01-01T00:00:00.000Z',
    exporter: { name: 'cloudfix-example', version: '1.0.0' },
    source: { ...manifest.source, title: 'Example Corp Jira (example)' },
    categories: categories.map(({ sha256, ...c }) => c),
  }, null, 2),
  ...Object.fromEntries(Object.entries(FILES).map(([name, file]) => [file, JSON.stringify(data[name], null, 2)])),
};
const moduleOut = join(here, '..', 'src', 'generated', 'exampleSnapshot.js');
writeFileSync(moduleOut, `// Generated by scripts/make-sample-snapshot.mjs: the example snapshot offered in Connections.\n/* eslint-disable */\nexport default ${JSON.stringify(example, null, 2)};\n`);
console.log(`Wrote ${moduleOut}`);
