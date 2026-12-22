// Relabels a Cloud test snapshot as a Data Center export. Only manifest.json changes: the data
// files, their counts and their SHA-256 checksums stay byte for byte the same, so CloudFix
// compares exactly the data that was read from Cloud, through the Data Center upload path.
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

export const SAMPLE_EXPORTER = { name: 'CloudFix test snapshot, relabelled as Data Center', version: '1' };

/**
 * Returns { bytes, manifest, host } for a test snapshot zip (Connections → Create test snapshot).
 * Throws when the zip is not a CloudFix test snapshot.
 */
export function relabelAsDataCenter(zipBytes) {
  let files;
  try {
    files = unzipSync(zipBytes);
  } catch (e) {
    throw new Error(`The file is not a readable zip (${e.message}).`);
  }
  const manifestPath = Object.keys(files)
    .filter((n) => n.split('/').pop().toLowerCase() === 'manifest.json')
    .sort((a, b) => a.split('/').length - b.split('/').length)[0];
  if (!manifestPath) throw new Error('manifest.json was not found in the zip.');
  let manifest;
  try {
    manifest = JSON.parse(strFromU8(files[manifestPath]));
  } catch (e) {
    throw new Error(`manifest.json is not valid JSON (${e.message}).`);
  }
  const source = manifest && manifest.source && typeof manifest.source === 'object' ? manifest.source : {};
  if (String(source.product || '').toLowerCase() !== 'jira-cloud') {
    throw new Error(`This is not a Cloud test snapshot (source.product is "${source.product || ''}"). Create one in CloudFix: Connections → Create test snapshot.`);
  }
  let host = '';
  try { host = new URL(source.baseUrl).host; } catch { host = ''; }

  const relabelled = {
    ...manifest,
    exporter: SAMPLE_EXPORTER,
    source: {
      product: 'jira-datacenter',
      baseUrl: source.baseUrl,
      title: `${host || 'Cloud site'} (Cloud data in Data Center format)`,
    },
  };
  const out = { ...files, [manifestPath]: strToU8(JSON.stringify(relabelled, null, 2)) };
  return { bytes: zipSync(out), manifest: relabelled, host };
}
