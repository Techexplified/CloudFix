import { kvs } from '@forge/kvs';
import { UserError } from './errors';
import { CATEGORY_DEFS, categoryDef, sanitizeItems, validateManifest } from './snapshot-schema';

// Storage layout
//   snapshot:active               metadata of the snapshot the checks compare against
//   snapshot:pending              metadata of an upload in progress
//   snapshot:{id}:{category}:{n}  the entries of one category, in chunks that fit a storage value
const KEY_ACTIVE = 'snapshot:active';
const KEY_PENDING = 'snapshot:pending';
const chunkKey = (id, category, index) => `snapshot:${id}:${category}:${index}`;

const MAX_CHUNK_CHARS = 200000; // Forge storage holds about 240 KB per value
const MAX_CHUNKS = 400;
const PENDING_TTL_MS = 60 * 60 * 1000;

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const validId = (id) => typeof id === 'string' && /^[a-z0-9]{8,32}$/.test(id);

async function deleteChunks(meta) {
  if (!meta || !validId(meta.id)) return;
  const keys = (meta.categories || []).flatMap((c) => Array.from({ length: c.chunks || 0 }, (_, i) => chunkKey(meta.id, c.name, i)));
  for (let i = 0; i < keys.length; i += 20) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(keys.slice(i, i + 20).map((k) => kvs.delete(k)));
  }
}

/** The snapshot details the UI shows (no entries). */
export function publicMeta(meta) {
  if (!meta) return null;
  const { id, uploadedAt, uploadedBy, fileName, sizeBytes, summary, categories, warnings } = meta;
  return {
    id,
    uploadedAt,
    uploadedBy,
    fileName,
    sizeBytes,
    ...summary,
    categories: categories.map(({ name, label, status, count, declaredCount, note }) => ({ name, label, status, count, declaredCount, note })),
    warnings,
  };
}

export async function getActiveSnapshot() {
  return publicMeta(await kvs.get(KEY_ACTIVE));
}

/**
 * Starts an upload. The browser has already unzipped and checked the snapshot;
 * the manifest is checked again here, and every chunk is cleaned again when it arrives.
 */
export async function beginSnapshot({ manifest, fileName, sizeBytes, categories, warnings }) {
  if (JSON.stringify(manifest || null).length > 50000) throw new UserError('manifest.json is too large.');
  const checked = validateManifest(manifest);
  if (checked.errors.length) throw new UserError(checked.errors[0]);
  if (!Array.isArray(categories) || categories.length === 0) throw new UserError('The snapshot contains no category to upload.');

  const byName = new Map(checked.categories.map((c) => [c.name, c]));
  const plan = [];
  categories.forEach((c) => {
    const declared = c && byName.get(c.name);
    if (!declared || declared.status === 'unavailable') throw new UserError(`Category "${c && c.name}" is not in manifest.json.`);
    if (plan.some((p) => p.name === c.name)) throw new UserError(`Category "${c.name}" was sent twice.`);
    const chunks = Number(c.chunks);
    if (!Number.isInteger(chunks) || chunks < 0 || chunks > MAX_CHUNKS) throw new UserError(`Category "${c.name}" is too large to upload.`);
    plan.push({
      name: declared.name,
      label: declared.label,
      status: declared.status,
      declaredCount: declared.declaredCount,
      note: declared.note,
      chunks,
      received: [],
      count: 0,
    });
  });
  // Categories the exporter could not read are kept so the UI can show them as unavailable.
  checked.categories.filter((c) => c.status === 'unavailable').forEach((c) => plan.push({
    name: c.name, label: c.label, status: 'unavailable', declaredCount: c.declaredCount, note: c.note, chunks: 0, received: [], count: 0,
  }));

  const previous = await kvs.get(KEY_PENDING);
  if (previous) await deleteChunks(previous);

  const pending = {
    id: newId(),
    startedAt: new Date().toISOString(),
    fileName: String(fileName || 'snapshot.zip').slice(0, 200),
    sizeBytes: Number.isFinite(Number(sizeBytes)) ? Number(sizeBytes) : null,
    summary: checked.summary,
    categories: plan,
    warnings: [...checked.warnings, ...(Array.isArray(warnings) ? warnings : [])]
      .filter((w) => typeof w === 'string').map((w) => w.slice(0, 300)).filter((w, i, all) => all.indexOf(w) === i).slice(0, 50),
  };
  await kvs.set(KEY_PENDING, pending);
  return { uploadId: pending.id };
}

async function pendingUpload(uploadId) {
  const pending = await kvs.get(KEY_PENDING);
  if (!pending || pending.id !== uploadId) throw new UserError('This upload was replaced or has expired. Upload the snapshot again.');
  if (Date.now() - new Date(pending.startedAt).getTime() > PENDING_TTL_MS) {
    throw new UserError('This upload has expired. Upload the snapshot again.');
  }
  return pending;
}

/** Stores one chunk of a category. Chunks are sent one at a time. */
export async function putChunk({ uploadId, category, index, items }) {
  const pending = await pendingUpload(uploadId);
  const plan = pending.categories.find((c) => c.name === category && c.status !== 'unavailable');
  if (!plan) throw new UserError(`Category "${category}" is not part of this upload.`);
  if (!Number.isInteger(index) || index < 0 || index >= plan.chunks) throw new UserError('Invalid chunk number.');
  if (!Array.isArray(items)) throw new UserError('Invalid chunk.');
  const { items: clean } = sanitizeItems(category, items);
  if (JSON.stringify(clean).length > MAX_CHUNK_CHARS) throw new UserError('A chunk of the snapshot is too large.');

  await kvs.set(chunkKey(pending.id, category, index), clean);
  if (!plan.received.includes(index)) {
    plan.received.push(index);
    plan.count += clean.length;
  }
  await kvs.set(KEY_PENDING, pending);
  return { received: plan.received.length, chunks: plan.chunks };
}

/** Makes the uploaded snapshot the active one and deletes the previous snapshot. */
export async function commitSnapshot({ uploadId }, uploadedBy) {
  const pending = await pendingUpload(uploadId);
  const incomplete = pending.categories.find((c) => c.received.length !== c.chunks);
  if (incomplete) throw new UserError(`The upload of ${incomplete.label} did not finish. Upload the snapshot again.`);

  const active = {
    id: pending.id,
    uploadedAt: new Date().toISOString(),
    uploadedBy,
    fileName: pending.fileName,
    sizeBytes: pending.sizeBytes,
    summary: pending.summary,
    // The list of received chunks is only needed during the upload.
    // eslint-disable-next-line no-unused-vars
    categories: pending.categories.map(({ received, ...c }) => c),
    warnings: pending.warnings,
  };
  const previous = await kvs.get(KEY_ACTIVE);
  await kvs.set(KEY_ACTIVE, active);
  await kvs.delete(KEY_PENDING);
  if (previous && previous.id !== active.id) await deleteChunks(previous);
  return publicMeta(active);
}

export async function removeSnapshot() {
  const [active, pending] = await Promise.all([kvs.get(KEY_ACTIVE), kvs.get(KEY_PENDING)]);
  await Promise.all([deleteChunks(active), deleteChunks(pending)]);
  await Promise.all([kvs.delete(KEY_ACTIVE), kvs.delete(KEY_PENDING)]);
  return { removed: Boolean(active) };
}

/**
 * Loads the categories a check needs from the active snapshot.
 * Returns null when no snapshot is uploaded. `data[name]` is set only for categories the snapshot includes.
 */
export async function loadSnapshot(names) {
  const meta = await kvs.get(KEY_ACTIVE);
  if (!meta) return null;
  const wanted = meta.categories.filter((c) => names.includes(c.name) && c.status !== 'unavailable');
  const data = {};
  await Promise.all(wanted.map(async (c) => {
    const parts = await Promise.all(Array.from({ length: c.chunks }, (_, i) => kvs.get(chunkKey(meta.id, c.name, i))));
    data[c.name] = parts.flatMap((p) => p || []);
  }));
  const status = Object.fromEntries(meta.categories.map((c) => [c.name, c.status]));
  return {
    id: meta.id,
    label: meta.summary.source.title || meta.fileName,
    generatedAt: meta.summary.generatedAt,
    product: meta.summary.source.product || '',
    version: meta.summary.source.version || '',
    status,
    data,
    has: (name) => Array.isArray(data[name]),
  };
}

export const SNAPSHOT_CATEGORIES = CATEGORY_DEFS.map((d) => d.name);
export { categoryDef };
