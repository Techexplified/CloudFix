// Reads a Data Center snapshot zip in the browser, checks it and uploads it to CloudFix storage.
// The zip never leaves Atlassian: it is opened here and sent to the app's resolver in small chunks.
import { unzipSync, strFromU8 } from 'fflate';
import { categoryDef, sanitizeItems, validateManifest } from './snapshotSchema';
import { call } from './api';

export const LIMITS = {
  zipBytes: 25 * 1024 * 1024, // the uploaded zip
  fileBytes: 40 * 1024 * 1024, // one file inside it, unzipped
  totalBytes: 150 * 1024 * 1024, // all files inside it, unzipped
};
const CHUNK_CHARS = 90000;

const mb = (n) => `${Math.max(1, Math.round(n / 1024 / 1024))} MB`;
const count = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`;
const isZip = (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05);
// Folders, hidden files and macOS metadata (__MACOSX, ._name) are not read.
const isSkipped = (name) => name.endsWith('/') || /(^|\/)(__MACOSX(\/|$)|\.)/.test(name);
const text = (bytes) => strFromU8(bytes).replace(/^﻿/, ''); // tools on Windows often add a byte-order mark

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Opens and checks a snapshot zip.
 * Returns { ok, errors, warnings, summary, manifest, categories, data, fileName, sizeBytes }.
 * `data[category]` holds the cleaned entries of every category that can be uploaded.
 */
export async function parseSnapshot(bytes, fileName = 'snapshot.zip') {
  const warnings = [];
  const base = { fileName, sizeBytes: bytes.length, warnings, categories: [], data: {} };
  const fail = (...errors) => ({ ...base, ok: false, errors });

  if (bytes.length > LIMITS.zipBytes) return fail(`The zip is ${mb(bytes.length)}. CloudFix accepts snapshots up to ${mb(LIMITS.zipBytes)}.`);
  if (!isZip(bytes)) return fail('This file is not a zip archive. Choose the .zip file the exporter created.');

  let total = 0;
  let overTotal = false;
  const tooBig = [];
  let files;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (isSkipped(f.name) || !/\.json$/i.test(f.name)) return false;
        if (f.originalSize > LIMITS.fileBytes) { tooBig.push(f.name); return false; }
        total += f.originalSize;
        if (total > LIMITS.totalBytes) { overTotal = true; return false; }
        return true;
      },
    });
  } catch (e) {
    return fail(`The zip could not be opened (${e.message}). Create it again with the exporter.`);
  }
  if (overTotal) return fail(`The files in the zip add up to more than ${mb(LIMITS.totalBytes)}.`);

  // manifest.json may sit at the top of the zip or inside one folder.
  const names = Object.keys(files);
  const isManifest = (n) => n.split('/').pop().toLowerCase() === 'manifest.json';
  if (tooBig.some(isManifest)) return fail('manifest.json is too large.');
  const manifestPath = names.filter(isManifest).sort((a, b) => a.split('/').length - b.split('/').length)[0];
  if (!manifestPath) return fail('manifest.json was not found in the zip. The snapshot must include it next to the data files.');
  const folder = manifestPath.slice(0, manifestPath.length - 'manifest.json'.length);

  let manifest;
  try {
    manifest = JSON.parse(text(files[manifestPath]));
  } catch (e) {
    return fail(`manifest.json is not valid JSON (${e.message}).`);
  }
  const checked = validateManifest(manifest);
  warnings.push(...checked.warnings);
  if (checked.errors.length) return { ...base, ok: false, errors: checked.errors, summary: checked.summary, manifest };

  const errors = [];
  const categories = [];
  const data = {};
  const used = new Set([manifestPath]);
  const lookup = new Map(names.map((n) => [n.toLowerCase(), n]));

  for (const c of checked.categories) {
    if (c.status === 'unavailable') {
      categories.push({ ...c, count: 0 });
      continue;
    }
    const wanted = `${folder}${c.file.replace(/^\.?\//, '')}`;
    const path = files[wanted] ? wanted : lookup.get(wanted.toLowerCase());
    if (!path) {
      errors.push(tooBig.some((n) => n.toLowerCase() === wanted.toLowerCase())
        ? `${c.file} is larger than ${mb(LIMITS.fileBytes)} unzipped.`
        : `${c.file} (${c.label}) is listed in manifest.json but is not in the zip.`);
      continue;
    }
    used.add(path);
    const raw = files[path];
    if (c.sha256) {
      // eslint-disable-next-line no-await-in-loop
      const hash = await sha256Hex(raw);
      if (hash && hash !== c.sha256) {
        errors.push(`${c.file} does not match the checksum in manifest.json. The file may be damaged or edited.`);
        continue;
      }
    }
    let items;
    try {
      items = JSON.parse(text(raw));
    } catch (e) {
      errors.push(`${c.file} is not valid JSON (${e.message}).`);
      continue;
    }
    if (!Array.isArray(items)) {
      errors.push(`${c.file} must contain a JSON array of ${c.label.toLowerCase()}.`);
      continue;
    }
    const res = sanitizeItems(c.name, items);
    if (items.length > 0 && res.items.length === 0) {
      errors.push(`None of the ${items.length} entries in ${c.file} have the required fields. See the snapshot format for ${c.label.toLowerCase()}.`);
      continue;
    }
    if (res.invalid) warnings.push(`${res.invalid} of ${items.length} entries in ${c.file} were skipped because required fields are missing.`);
    if (res.tooLarge) warnings.push(`${count(res.tooLarge, 'entry')} in ${c.file} ${res.tooLarge === 1 ? 'was' : 'were'} skipped because ${res.tooLarge === 1 ? 'it is' : 'they are'} too large.`);
    if (res.truncated) warnings.push(`${c.file} has ${items.length} entries; CloudFix keeps the first ${categoryDef(c.name).max}.`);
    if (c.declaredCount !== undefined && c.declaredCount !== items.length) {
      warnings.push(`manifest.json says ${c.file} has ${c.declaredCount} entries, but it has ${items.length}.`);
    }
    if (c.status === 'partial') warnings.push(`${c.label} are marked as partial in manifest.json${c.note ? `: ${c.note}` : '.'}`);
    data[c.name] = res.items;
    categories.push({ ...c, count: res.items.length });
  }

  const extra = names.filter((n) => !used.has(n) && n.startsWith(folder));
  if (extra.length) {
    warnings.push(`${count(extra.length, 'file')} in the zip ${extra.length === 1 ? 'is' : 'are'} not listed in manifest.json and ${extra.length === 1 ? 'was' : 'were'} ignored: ${extra.slice(0, 3).join(', ')}${extra.length > 3 ? ' …' : ''}`);
  }
  if (!errors.length && Object.keys(data).length === 0) errors.push('The snapshot contains no data CloudFix can compare.');

  return { ...base, ok: errors.length === 0, errors, summary: checked.summary, manifest, categories, data };
}

/** Reads a File chosen in the browser. */
export async function readSnapshotFile(file) {
  if (file.size > LIMITS.zipBytes) {
    return { ok: false, errors: [`The zip is ${mb(file.size)}. CloudFix accepts snapshots up to ${mb(LIMITS.zipBytes)}.`], warnings: [], categories: [], data: {}, fileName: file.name, sizeBytes: file.size };
  }
  return parseSnapshot(new Uint8Array(await file.arrayBuffer()), file.name);
}

/** Splits entries into chunks that stay under the resolver payload and storage limits. */
function chunk(items) {
  const parts = [];
  let current = [];
  let size = 2;
  items.forEach((item) => {
    const s = JSON.stringify(item).length + 1;
    if (current.length && size + s > CHUNK_CHARS) {
      parts.push(current);
      current = [];
      size = 2;
    }
    current.push(item);
    size += s;
  });
  if (current.length) parts.push(current);
  return parts;
}

/**
 * Uploads a checked snapshot: snapshotBegin, then one snapshotPut per chunk, then snapshotCommit.
 * The previous snapshot stays active until the commit succeeds. Returns the new snapshot details.
 */
export async function uploadSnapshot(parsed, onProgress = () => {}) {
  const plan = [];
  const chunks = [];
  Object.entries(parsed.data).forEach(([name, items]) => {
    const parts = chunk(items);
    plan.push({ name, chunks: parts.length, count: items.length });
    parts.forEach((part, index) => chunks.push({ category: name, index, items: part }));
  });

  // Only the fields CloudFix reads are sent, which keeps the request small.
  const m = parsed.manifest;
  const manifest = {
    schemaVersion: m.schemaVersion,
    generatedAt: m.generatedAt,
    exporter: m.exporter,
    source: m.source,
    categories: (m.categories || []).map((c) => (c && typeof c === 'object'
      ? { name: c.name, file: c.file, count: c.count, status: c.status, note: c.note, sha256: c.sha256 }
      : c)),
  };

  const { uploadId } = await call('snapshotBegin', {
    manifest,
    fileName: parsed.fileName,
    sizeBytes: parsed.sizeBytes,
    categories: plan,
    warnings: parsed.warnings,
  });
  for (let i = 0; i < chunks.length; i += 1) {
    onProgress(i, chunks.length);
    // Chunks are sent one at a time; the resolver records each one it receives.
    // eslint-disable-next-line no-await-in-loop
    await call('snapshotPut', { uploadId, ...chunks[i] });
  }
  onProgress(chunks.length, chunks.length);
  const { snapshot } = await call('snapshotCommit', { uploadId });
  return snapshot;
}
