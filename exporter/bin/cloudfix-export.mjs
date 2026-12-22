#!/usr/bin/env node
// CloudFix exporter: reads a Jira Data Center (or Server) site and writes the snapshot zip that
// CloudFix → Connections → Data Center snapshot accepts. See ../README.md.
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXPORTER, ExportError, runExport } from '../lib/export.mjs';
import { CATEGORY_NAMES } from '../lib/format.mjs';
import { JiraError } from '../lib/jira.mjs';
import { renderGeneric, renderPsql } from '../lib/sql.mjs';

const HELP = `CloudFix exporter ${EXPORTER.version}

Usage
  node cloudfix-export.mjs --url <jira base url> [options]
  node cloudfix-export.mjs --write-sql postgres|generic [--out <file>]

Authentication
  Without settings, the exporter asks for a personal access token (Jira 8.14+); it is not shown.
  --user <name>             sign in with a username instead; the password is asked for
  For unattended runs, set CLOUDFIX_JIRA_TOKEN, or CLOUDFIX_JIRA_USER and CLOUDFIX_JIRA_PASSWORD.

Options
  --out <file>              zip to write (default: cloudfix-snapshot-<date>.zip)
  --only <a,b>              export only these categories
  --skip <a,b>              leave these categories out
                            categories: ${CATEGORY_NAMES.join(', ')}
  --db-export <dir>         CSV files from sql/queries.sql (workflows, filters, dashboards,
                            gadgets, field options, groups, users); used instead of REST
  --workflow-xml <dir>      workflow XML files named <workflow name>.xml
  --json <dir>              also write the JSON files here, to review them
  --write-sql <dialect>     write the database queries for --db-export and stop:
                            postgres (a psql script that creates the CSV files) or generic
  --title <text>            snapshot name shown in CloudFix (default: the Jira title)
  --product <name>          jira-datacenter (default) or jira-server
  --no-member-counts        do not count group members (one request per group)
  --concurrency <n>         parallel requests (default 4)
  --timeout <seconds>       per request (default 60)
  --quiet                   print only the result
  --help, --version

TLS: for a certificate from an internal authority, set NODE_EXTRA_CA_CERTS=<ca.pem>.`;

function parseArgs(argv) {
  const o = { memberCounts: true };
  const need = (i, flag) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new UsageError(`${flag} needs a value.`);
    return argv[i + 1];
  };
  const list = (v, flag) => {
    const names = v.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = names.filter((n) => !CATEGORY_NAMES.includes(n));
    if (bad.length) throw new UsageError(`${flag}: unknown ${bad.join(', ')}. Categories: ${CATEGORY_NAMES.join(', ')}.`);
    return names;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const [flag, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      const v = need(i, flag);
      i += 1;
      return v;
    };
    switch (flag) {
      case '--url': o.url = value(); break;
      case '--user': o.user = value(); break;
      case '--out': o.out = value(); break;
      case '--only': o.only = list(value(), flag); break;
      case '--skip': o.skip = list(value(), flag); break;
      case '--db-export': o.dbDir = value(); break;
      case '--workflow-xml': o.xmlDir = value(); break;
      case '--json': o.jsonDir = value(); break;
      case '--write-sql': o.writeSql = value(); break;
      case '--title': o.title = value(); break;
      case '--product': o.product = value(); break;
      case '--concurrency': o.concurrency = Number(value()); break;
      case '--timeout': o.timeoutMs = Number(value()) * 1000; break;
      case '--no-member-counts': o.memberCounts = false; break;
      case '--quiet': o.quiet = true; break;
      case '--help': case '-h': o.help = true; break;
      case '--version': o.version = true; break;
      case '--token': case '--password':
        throw new UsageError(`${flag} is not accepted on the command line, where it would stay in the shell history. Set CLOUDFIX_JIRA_${flag === '--token' ? 'TOKEN' : 'PASSWORD'} instead.`);
      default: throw new UsageError(`Unknown option ${a}. See --help.`);
    }
  }
  return o;
}

class UsageError extends Error {}

/** Reads a line without echoing it (for the password). */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) { reject(new UsageError('Set CLOUDFIX_JIRA_PASSWORD or CLOUDFIX_JIRA_TOKEN: there is no terminal to ask for it.')); return; }
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdout.write('\n');
          resolve(value);
          return;
        }
        if (c === '\u0003') { stdin.setRawMode(false); stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1); else value += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(HELP); return 0; }
  if (o.version) { console.log(EXPORTER.version); return 0; }
  if (o.writeSql !== undefined) {
    if (!['postgres', 'generic'].includes(o.writeSql)) throw new UsageError('--write-sql must be postgres or generic.');
    const file = resolve(o.out || (o.writeSql === 'postgres' ? 'cloudfix-queries.psql' : 'cloudfix-queries.sql'));
    writeFileSync(file, o.writeSql === 'postgres' ? renderPsql() : renderGeneric());
    console.log(`Wrote ${file}`);
    console.log(o.writeSql === 'postgres'
      ? 'Run it in the folder for the CSV files:  psql -h <db-host> -U <db-user> -d <jira-db> -f cloudfix-queries.psql'
      : 'Run each query and save its result as CSV with a header row, named as in its "file:" line.');
    console.log('Then export with:  node cloudfix-export.mjs --url <jira url> --db-export <folder with the CSV files>');
    return 0;
  }
  if (!o.url) throw new UsageError('--url is required, for example --url https://jira.example.com');
  if (!/^https?:\/\//i.test(o.url)) throw new UsageError('--url must start with https:// (or http://).');
  if (o.product && !['jira-datacenter', 'jira-server'].includes(o.product)) throw new UsageError('--product must be jira-datacenter or jira-server.');
  if (o.concurrency !== undefined && !(Number.isInteger(o.concurrency) && o.concurrency >= 1 && o.concurrency <= 16)) throw new UsageError('--concurrency must be 1 to 16.');
  if (o.timeoutMs !== undefined && !(o.timeoutMs >= 5000)) throw new UsageError('--timeout must be at least 5 seconds.');
  [['--db-export', o.dbDir], ['--workflow-xml', o.xmlDir]].forEach(([f, d]) => { if (d && !existsSync(d)) throw new UsageError(`${f}: ${d} does not exist.`); });

  const env = process.env;
  const user = o.user || env.CLOUDFIX_JIRA_USER || '';
  let token = user ? '' : (env.CLOUDFIX_JIRA_TOKEN || '');
  let password = env.CLOUDFIX_JIRA_PASSWORD || '';
  if (!token && !user) {
    if (!process.stdin.isTTY) throw new UsageError('No credentials: set CLOUDFIX_JIRA_TOKEN (a personal access token), or use --user with CLOUDFIX_JIRA_PASSWORD.');
    token = (await askHidden('Personal access token (input hidden): ')).trim();
    if (!token) throw new UsageError('No token entered. To sign in with a username and password, add --user <name>.');
  }
  if (!token && !password) password = await askHidden(`Password for ${user} (input hidden): `);
  if (o.url.startsWith('http://')) console.error('Warning: the connection is not encrypted (http://).');

  const categories = (o.only || CATEGORY_NAMES).filter((c) => !(o.skip || []).includes(c));
  if (!categories.length) throw new UsageError('--only and --skip leave no category to export.');
  const day = new Date().toISOString().slice(0, 10);
  const log = o.quiet ? () => {} : (m) => console.log(m);

  const res = await runExport({
    url: o.url, token, user, password: token ? undefined : password,
    out: o.out || `cloudfix-snapshot-${day}.zip`,
    categories, dbDir: o.dbDir, xmlDir: o.xmlDir, jsonDir: o.jsonDir,
    title: o.title, product: o.product, memberCounts: o.memberCounts,
    concurrency: o.concurrency, timeoutMs: o.timeoutMs, log,
  });

  console.log(`\nWrote ${res.out} (${(res.bytes / 1024).toFixed(0)} KB, ${res.requests.toLocaleString('en')} requests)`);
  res.manifest.categories.forEach((c) => console.log(`  ${c.name.padEnd(18)} ${String(c.count).padStart(7)}  ${c.status}`));
  if (res.warnings.length) {
    console.log('\nWarnings');
    res.warnings.forEach((w) => console.log(`  - ${w}`));
  }
  if (!o.dbDir && res.manifest.categories.some((c) => c.status === 'partial' && /database export/.test(c.note || ''))) {
    console.log('\nTo fill the partial categories, export them from the Jira database:');
    console.log('  node cloudfix-export.mjs --write-sql postgres     (or --write-sql generic for other databases)');
    console.log('  then run the export again with --db-export <folder with the CSV files>');
  }
  console.log('\nUpload it in Jira Cloud: CloudFix → Connections → Data Center snapshot.');
  return 0;
}

main().then((code) => { process.exitCode = code; }, (e) => {
  if (e instanceof UsageError) { console.error(`Error: ${e.message}`); process.exitCode = 2; return; }
  if (e instanceof ExportError || e instanceof JiraError) { console.error(`\nExport failed: ${e.message}`); process.exitCode = 1; return; }
  console.error(e);
  process.exitCode = 1;
});
