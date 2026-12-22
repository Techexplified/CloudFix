// Runs an export: reads Jira Data Center, writes the CloudFix snapshot zip.
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { COLLECTORS, makeContext } from './collect.mjs';
import { CATEGORIES, LIMITS, SCHEMA_VERSION, fitCategory } from './format.mjs';
import { JiraClient } from './jira.mjs';
import { buildZip } from './zip.mjs';

export const EXPORTER = { name: 'cloudfix-exporter', version: '1.0.0' };

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const note = (parts) => (parts.length ? parts.join('; ').slice(0, 300) : undefined);

export class ExportError extends Error {}

/**
 * @param {object} o
 * @param {string} o.url                 Jira base URL
 * @param {string} [o.token]             personal access token
 * @param {string} [o.user] @param {string} [o.password]
 * @param {string} o.out                 zip path
 * @param {string[]} [o.categories]      categories to export (default: all)
 * @param {string} [o.dbDir]             folder with the database export (sql/queries.sql)
 * @param {string} [o.xmlDir]            folder with workflow XML files
 * @param {string} [o.jsonDir]           also write the JSON files here, for review
 * @param {string} [o.title]             snapshot name shown in CloudFix
 * @param {string} [o.product]           jira-datacenter (default) or jira-server
 * @returns {Promise<{ out, manifest, warnings, bytes }>}
 */
export async function runExport(o) {
  const log = o.log || (() => {});
  const warnings = [];
  const jira = o.jira || new JiraClient({
    baseUrl: o.url, token: o.token, user: o.user, password: o.password,
    timeoutMs: o.timeoutMs, fetch: o.fetch, log,
  });

  // The site: version, base URL, and that this is not Cloud.
  const info = await jira.json('/rest/api/2/serverInfo');
  if (!info || !info.version) throw new ExportError(`${o.url} did not answer like Jira (no version in /rest/api/2/serverInfo).`);
  if (String(info.deploymentType || '').toLowerCase() === 'cloud') {
    throw new ExportError(`${o.url} is a Jira Cloud site. Run the exporter against the Data Center (or Server) site you migrated from.`);
  }
  log(`Jira ${info.version} at ${info.baseUrl || o.url}${info.serverTitle ? ` (${info.serverTitle})` : ''}`);

  // Without the Jira administrators permission most categories are incomplete.
  try {
    const me = await jira.json('/rest/api/2/mypermissions', { permissions: 'ADMINISTER' });
    const admin = me && me.permissions && me.permissions.ADMINISTER;
    if (admin && admin.havePermission === false) {
      warnings.push('The exporting account is not a Jira administrator: schemes, groups, users and other people\'s filters will be incomplete.');
    }
  } catch (e) {
    if (e.status === 401) throw e;
  }

  const wanted = o.categories && o.categories.length ? o.categories : CATEGORIES.map((c) => c.name);
  const ctx = makeContext({ jira, dbDir: o.dbDir, xmlDir: o.xmlDir, concurrency: o.concurrency || 4, memberCounts: o.memberCounts !== false, log });

  const files = [];
  const categories = [];
  for (const def of CATEGORIES.filter((c) => wanted.includes(c.name))) {
    log(`${def.label}…`);
    let res;
    try {
      res = await COLLECTORS[def.name](ctx); // eslint-disable-line no-await-in-loop
    } catch (e) {
      if (e.status === 401) throw e;
      log(`  unavailable: ${e.message}`);
      categories.push({ name: def.name, file: def.file, count: 0, status: 'unavailable', note: String(e.message).slice(0, 300) });
      warnings.push(`${def.label}: ${e.message}`);
      continue;
    }
    const fitted = fitCategory(def.name, res.items);
    const notes = [...(res.notes || []), ...fitted.notes];
    const partial = res.partial || fitted.lost;
    const bytes = Buffer.from(`${JSON.stringify(fitted.items, null, 2)}\n`, 'utf8');
    if (bytes.length > LIMITS.fileBytes) {
      throw new ExportError(`${def.file} is ${mb(bytes.length)}; CloudFix reads files up to ${mb(LIMITS.fileBytes)}. Leave the category out with --skip ${def.name}.`);
    }
    files.push({ name: def.file, data: bytes });
    categories.push({
      name: def.name,
      file: def.file,
      count: fitted.items.length,
      status: partial ? 'partial' : 'complete',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...(note(notes) ? { note: note(notes) } : {}),
    });
    log(`  ${fitted.items.length.toLocaleString('en')}${partial ? ' (partial)' : ''}${notes.length ? ` · ${notes.join('; ')}` : ''}`);
    if (partial) warnings.push(`${def.label} are partial: ${notes.join('; ')}`);
  }

  if (!categories.some((c) => c.status !== 'unavailable')) {
    throw new ExportError('No category could be read, so there is nothing to upload. See the messages above.');
  }

  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    exporter: EXPORTER,
    source: {
      product: o.product || 'jira-datacenter',
      version: String(info.version),
      baseUrl: info.baseUrl || o.url,
      title: o.title || info.serverTitle || 'Jira Data Center',
    },
    categories,
  };
  files.unshift({ name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') });

  const total = files.reduce((s, f) => s + f.data.length, 0);
  if (total > LIMITS.totalBytes) throw new ExportError(`The files add up to ${mb(total)}; CloudFix reads at most ${mb(LIMITS.totalBytes)}. Leave large categories out with --skip.`);
  const zip = buildZip(files);
  if (zip.length > LIMITS.zipBytes) throw new ExportError(`The zip is ${mb(zip.length)}; CloudFix accepts at most ${mb(LIMITS.zipBytes)}. Leave large categories out with --skip (users and filters are the largest).`);

  const out = resolve(o.out);
  mkdirSync(dirname(out), { recursive: true });
  // Written next to the target and renamed, so a failed run never leaves half a zip.
  const tmp = `${out}.part`;
  writeFileSync(tmp, zip);
  renameSync(tmp, out);

  if (o.jsonDir) {
    mkdirSync(o.jsonDir, { recursive: true });
    files.forEach((f) => writeFileSync(join(o.jsonDir, f.name), f.data));
  }
  return { out, manifest, warnings, bytes: zip.length, requests: jira.requests };
}
