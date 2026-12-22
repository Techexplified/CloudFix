// RFC 4180 CSV reader for the database exports (quoted fields may hold commas, quotes and line breaks).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function parseCsv(text) {
  const s = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (quoted) throw new Error('A quoted field is not closed');
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] === undefined ? '' : r[i]])));
}

/**
 * Reads <dir>/<name> if it exists. Returns the rows, or null when there is no such file.
 * Throws when a required column is missing.
 */
export function readCsv(dir, name, required = []) {
  if (!dir) return null;
  const path = join(dir, name);
  if (!existsSync(path)) return null;
  let rows;
  try {
    rows = parseCsv(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${name}: ${e.message}`);
  }
  if (rows.length) {
    const missing = required.filter((c) => !(c in rows[0]));
    if (missing.length) throw new Error(`${name} has no ${missing.join(', ')} column. Export it with the query in sql/queries.sql.`);
  }
  return rows;
}

/** Database booleans as text: true/false, t/f, 1/0, Y/N. */
export const truthy = (v) => /^(1|t|true|y|yes)$/i.test(String(v ?? '').trim());
