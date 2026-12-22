// Database queries for what the Jira Data Center REST API does not offer. The exporter writes them
// with --write-sql, as a psql script for PostgreSQL or as plain SQL for other databases.
// Each query's result is one CSV file (with a header row) that --db-export reads.
// Plain SQL for PostgreSQL, MySQL, SQL Server and Oracle; table names are Jira's defaults.

export const QUERIES = [
  {
    file: 'workflows.csv',
    purpose: 'The workflow XML (OSWorkflow descriptor) of every workflow: transitions and rules.',
    sql: `SELECT workflowname, descriptor
FROM jiraworkflows`,
  },
  {
    file: 'filters.csv',
    purpose: 'Saved filters, with their owner\'s username and whether they are shared with anyone.',
    sql: `SELECT sr.id,
       sr.filtername AS name,
       COALESCE(au.lower_user_name, sr.authorname) AS owner,
       sr.reqcontent AS jql,
       CASE WHEN EXISTS (SELECT 1 FROM sharepermissions sp
                         WHERE sp.entityid = sr.id AND sp.entitytype = 'SearchRequest')
            THEN 1 ELSE 0 END AS shared
FROM searchrequest sr
LEFT JOIN app_user au ON au.user_key = sr.authorname`,
  },
  {
    file: 'dashboards.csv',
    purpose: 'Dashboards, their owner and whether they are shared. The system dashboard (no owner) is not migrated and is left out.',
    sql: `SELECT pp.id,
       pp.pagename AS name,
       COALESCE(au.lower_user_name, pp.username) AS owner,
       CASE WHEN EXISTS (SELECT 1 FROM sharepermissions sp
                         WHERE sp.entityid = pp.id AND sp.entitytype = 'PortalPage')
            THEN 1 ELSE 0 END AS shared
FROM portalpage pp
LEFT JOIN app_user au ON au.user_key = pp.username
WHERE pp.username IS NOT NULL`,
  },
  {
    file: 'gadgets.csv',
    purpose: 'Gadgets on each dashboard and the saved filter each one shows.',
    sql: `SELECT pc.portalpage AS dashboard_id,
       COALESCE(pc.dashboard_module_complete_key, pc.gadget_xml) AS gadget_type,
       (SELECT MIN(gup.userprefvalue) FROM gadgetuserpreference gup
         WHERE gup.portletconfiguration = pc.id
           AND gup.userprefkey IN ('filterId', 'projectOrFilterId')
           AND gup.userprefvalue NOT LIKE 'project-%') AS filter
FROM portletconfiguration pc`,
  },
  {
    file: 'field-options.csv',
    purpose: 'Top-level options of select lists, radio buttons, checkboxes and cascading selects, per field context and project (disabled options included, as Jira Cloud keeps them).',
    sql: `SELECT DISTINCT cfo.customfield AS field_id,
       fcs.configname AS context,
       p.pkey AS project_key,
       cfo.customvalue AS option_value,
       cfo.sequence
FROM customfieldoption cfo
JOIN fieldconfigschemeissuetype fit ON fit.fieldconfiguration = cfo.customfieldconfig
JOIN fieldconfigscheme fcs ON fcs.id = fit.fieldconfigscheme
LEFT JOIN configurationcontext cc ON cc.fieldconfigscheme = fcs.id
LEFT JOIN project p ON p.id = cc.project
WHERE cfo.parentoptionid IS NULL
ORDER BY cfo.customfield, fcs.configname, cfo.sequence`,
  },
  {
    file: 'groups.csv',
    purpose: 'Every group with its number of user members, across all user directories.',
    sql: `SELECT g.group_name AS name,
       COUNT(m.id) AS member_count
FROM cwd_group g
LEFT JOIN cwd_membership m ON m.parent_id = g.id AND m.membership_type = 'GROUP_USER'
GROUP BY g.group_name`,
  },
  {
    file: 'users.csv',
    purpose: 'Usernames and display names (no email addresses), to name the people behind old usernames in filter JQL.',
    sql: `SELECT u.user_name AS username,
       u.display_name,
       u.active
FROM cwd_user u
JOIN cwd_directory d ON d.id = u.directory_id
WHERE d.active = 1
ORDER BY d.directory_position`,
  },
];

/** A psql script: each query becomes one \copy line that writes its CSV next to the script's working folder. */
export function renderPsql() {
  const lines = [
    '-- CloudFix exporter: Jira database export for PostgreSQL.',
    '-- Run with a read-only database user, in the folder that should receive the CSV files:',
    '--   psql -h <db-host> -U <db-user> -d <jira-db> -f cloudfix-queries.psql',
    '-- Then: node cloudfix-export.mjs --url <jira url> --db-export .',
    '-- If the Jira tables are in a schema other than public, first run: SET search_path TO <schema>;',
    '\\set ON_ERROR_STOP on',
    '',
  ];
  QUERIES.forEach((q) => {
    lines.push(`-- ${q.file}: ${q.purpose}`);
    lines.push(`\\echo 'Writing ${q.file}'`);
    lines.push(`\\copy (${q.sql.replace(/\s+/g, ' ').trim()}) TO '${q.file}' WITH (FORMAT csv, HEADER)`);
    lines.push('');
  });
  return lines.join('\n');
}

/** Plain SQL for any database, with one section per CSV file. */
export function renderGeneric() {
  const head = `-- CloudFix exporter: Jira database export.
--
-- Run each query against the Jira database (read-only access is enough) and save the result as a
-- CSV file WITH A HEADER ROW, named as in its "file:" line, into one folder. Then run:
--   node cloudfix-export.mjs --url <jira url> --db-export <that folder>
-- Every file is optional: the exporter uses a file when it is there and the REST API otherwise.
--
-- PostgreSQL: use --write-sql postgres instead, which writes a psql script that creates the files.
-- MySQL: SELECT ... INTO OUTFILE '/path/<file>' FIELDS TERMINATED BY ',' OPTIONALLY ENCLOSED BY '"'
--        (add the header line), or export each result as CSV from MySQL Workbench.
-- SQL Server: run in SSMS and use "Save Results As" CSV (enable "Include column headers" and
--        "Quote strings containing list separators" under Query Results options).
-- Oracle: in SQL Developer, export each result as CSV, or SET MARKUP CSV ON in SQL*Plus 12.2+.
-- If the Jira tables are in a schema (for example jiraschema.), add that prefix.
--
-- The files hold usernames and display names, but no passwords and no email addresses.
`;
  return `${head}\n${QUERIES.map((q) => `\n-- file: ${q.file}\n-- ${q.purpose}\n${q.sql};\n`).join('')}`;
}
