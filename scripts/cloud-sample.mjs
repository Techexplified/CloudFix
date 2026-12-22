// Makes a sample "Data Center" snapshot from your own Cloud site's data, for an end-to-end check.
//
//   1. In CloudFix: Connections → Create test snapshot. The browser downloads
//      cloudfix-test-snapshot-<site>-<date>.zip, built from this Cloud site.
//   2. node scripts/cloud-sample.mjs [that zip] [--out file.zip]
//      With no file, the newest cloudfix-test-snapshot-*.zip in Downloads is used. Writes
//      static/CloudFix/samples/cloudfix-snapshot-<site>-dc.zip: the same data files and checksums,
//      with manifest.json saying jira-datacenter.
//   3. Upload that zip in Connections and run the health scan. It is Cloud compared with a copy
//      of itself, so the result must be: no Data Center findings, and every row Matched.
//
// Both zips are opened with the app's own upload code (static/CloudFix/src/snapshot.js), and the
// data read from the new zip must equal the data read from the test snapshot.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const TEST_SNAPSHOT = /^cloudfix-test-snapshot-.*\.zip$/i;

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

function args(argv) {
  const o = { input: '', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--out') { o.out = argv[i + 1] || ''; i += 1; }
    else if (a.startsWith('--out=')) o.out = a.slice(6);
    else if (a.startsWith('-')) fail(`Unknown option ${a}. Run with --help.`);
    else o.input = a;
  }
  return o;
}

function newestTestSnapshot() {
  const dir = join(homedir(), 'Downloads');
  if (!existsSync(dir)) return '';
  const found = readdirSync(dir).filter((n) => TEST_SNAPSHOT.test(n))
    .map((n) => ({ path: join(dir, n), time: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  return found.length ? found[0].path : '';
}

/**
 * The app's parseSnapshot and the relabel helper (scripts/lib/sample.mjs), bundled in memory with
 * the app's packages. The Forge bridge is not needed to read a zip.
 */
async function tools() {
  const esbuild = require(join(root, 'static', 'CloudFix', 'node_modules', 'esbuild'));
  const stub = {
    name: 'forge-bridge-stub',
    setup(build) {
      build.onResolve({ filter: /^@forge\/bridge$/ }, () => ({ path: 'bridge', namespace: 'stub' }));
      build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const invoke = async () => { throw new Error("Not available outside Jira."); }; export const router = { open() {} };',
        loader: 'js',
      }));
    },
  };
  const result = await esbuild.build({
    absWorkingDir: root,
    stdin: {
      contents: "export { parseSnapshot } from './static/CloudFix/src/snapshot.js'; export { relabelAsDataCenter } from './scripts/lib/sample.mjs';",
      resolveDir: root,
      loader: 'js',
    },
    nodePaths: [join(root, 'static', 'CloudFix', 'node_modules')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'error',
    plugins: [stub],
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

const o = args(process.argv.slice(2));
if (o.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\nimport ')[0].replace(/^\/\/ ?/gm, ''));
  process.exit(0);
}

const input = o.input ? resolve(o.input) : newestTestSnapshot();
if (!input) {
  fail('No test snapshot found in Downloads.\nIn CloudFix, open Connections → Create test snapshot, then run this again\n(or pass the zip: node scripts/cloud-sample.mjs <file.zip>).');
}
if (!existsSync(input)) fail(`File not found: ${input}`);

const { parseSnapshot, relabelAsDataCenter } = await tools();
const inBytes = new Uint8Array(readFileSync(input));
const before = await parseSnapshot(inBytes, basename(input));
if (!before.ok) fail(`The test snapshot does not pass the upload checks:\n  ${before.errors.join('\n  ')}`);

let made;
try {
  made = relabelAsDataCenter(inBytes);
} catch (e) {
  fail(e.message);
}
const site = made.host ? made.host.replace(/[^a-z0-9]+/gi, '-') : 'cloud';
const out = o.out ? resolve(o.out) : join(root, 'static', 'CloudFix', 'samples', `cloudfix-snapshot-${site}-dc.zip`);
const after = await parseSnapshot(made.bytes, basename(out));
if (!after.ok) fail(`The new zip does not pass the upload checks:\n  ${after.errors.join('\n  ')}`);
if (after.summary.source.product !== 'jira-datacenter') fail('The new zip is not labelled as Jira Data Center.');

// The data the app reads from the new zip must equal what it reads from the test snapshot.
const changed = Object.keys({ ...before.data, ...after.data })
  .filter((c) => JSON.stringify(before.data[c]) !== JSON.stringify(after.data[c]));
if (changed.length) fail(`The data changed while relabelling: ${changed.join(', ')}.`);

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, made.bytes);

const pad = (s, n) => String(s).padEnd(n);
console.log(`\nTest snapshot  ${input}`);
console.log(`  read from    ${before.summary.source.baseUrl || '(no base URL)'} at ${before.manifest.generatedAt}`);
console.log(`\n  ${pad('Category', 20)}${pad('Entries', 9)}Status`);
for (const c of after.categories) console.log(`  ${pad(c.label || c.name, 20)}${pad(c.count ?? '-', 9)}${c.status}${c.note ? ` (${c.note})` : ''}`);
if (after.warnings.length) console.log(`\n  Warnings:\n    ${after.warnings.join('\n    ')}`);
const shown = relative(root, out);
console.log(`\nWrote ${shown && !shown.startsWith('..') ? shown : out} (${(made.bytes.length / 1024).toFixed(1)} KB), labelled as Jira Data Center.`);
console.log('Data files and checksums are unchanged; both zips pass the app\'s upload checks and give the same data.');
console.log('\nNext: Connections → upload this zip → Run scan.');
console.log('Expected: no Data Center findings, and every comparison row Matched (Cloud-only findings still show).');
console.log('If the site changed after the test snapshot was made, those changes show as differences: make a new one.\n');
