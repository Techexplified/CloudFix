// Runs the CloudFix test suites against mocked Forge APIs.
//   node test/run.cjs              all suites
//   node test/run.cjs backend snap one or more of: backend, ai, snap, exporter, ui
// Each suite is bundled with esbuild (from static/CloudFix/node_modules), with the Forge
// packages replaced by the stand-ins in test/mock, and then run with Node.
// Needs `npm install` in the repo root and in static/CloudFix.
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const nodeModules = path.join(root, 'static', 'CloudFix', 'node_modules');
const esbuild = require(path.join(nodeModules, 'esbuild'));
const mock = path.join(__dirname, 'mock');
const ui = path.join(__dirname, 'ui');

const forgeAliases = {
  '@forge/api': path.join(mock, 'forge-api.js'),
  '@forge/kvs': path.join(mock, 'forge-kvs.js'),
  '@forge/resolver': path.join(mock, 'forge-resolver.js'),
  '@forge/llm': path.join(mock, 'forge-llm.js'),
  '@forge/events': path.join(mock, 'forge-events.js'),
};

const SUITES = {
  backend: {
    entry: path.join(mock, 'test.js'),
    out: path.join(mock, 'out', 'test.mjs'),
    args: [path.join(mock, 'out', 'scan.json')],
    options: { format: 'esm', alias: forgeAliases },
  },
  ai: {
    entry: path.join(mock, 'ai-test.js'),
    out: path.join(mock, 'out', 'ai-test.mjs'),
    options: { format: 'esm', alias: forgeAliases },
  },
  snap: {
    entry: path.join(mock, 'snapshot-test.js'),
    out: path.join(mock, 'out', 'snapshot-test.mjs'),
    options: { format: 'esm', alias: { ...forgeAliases, '@forge/bridge': path.join(mock, 'bridge-backend.js') } },
  },
  // The Data Center exporter against a mock Jira Data Center; every zip is opened with the
  // app's upload code (static/CloudFix/src/snapshot.js).
  exporter: {
    entry: path.join(__dirname, 'exporter', 'test.mjs'),
    out: path.join(__dirname, 'exporter', 'out', 'test.mjs'),
    options: { format: 'esm', alias: { '@forge/bridge': path.join(ui, 'bridge.js') } },
  },
  // Renders every page with server-side React; needs the scan files the backend and snap suites write.
  ui: {
    entry: path.join(ui, 'smoke.jsx'),
    out: path.join(ui, 'out', 'smoke.cjs'),
    options: {
      format: 'cjs',
      // The pages and the test must share the app's React, not another copy in the repo root.
      alias: {
        '@forge/bridge': path.join(ui, 'bridge.js'),
        react: path.join(nodeModules, 'react'),
        'react-dom': path.join(nodeModules, 'react-dom'),
      }, loader: { '.css': 'empty', '.jsx': 'jsx', '.js': 'jsx' }, jsx: 'transform',
    },
  },
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SUITES);
let failed = 0;
for (const name of wanted) {
  const suite = SUITES[name];
  if (!suite) { console.error(`Unknown suite "${name}". Use: ${Object.keys(SUITES).join(', ')}`); process.exit(2); }
  fs.mkdirSync(path.dirname(suite.out), { recursive: true });
  esbuild.buildSync({
    entryPoints: [suite.entry], bundle: true, platform: 'node', outfile: suite.out, nodePaths: [nodeModules], logLevel: 'error', ...suite.options,
  });
  const res = spawnSync(process.execPath, [suite.out, ...(suite.args || [])], { encoding: 'utf8' });
  const output = `${res.stdout || ''}${res.stderr || ''}`;
  fs.writeFileSync(path.join(path.dirname(suite.out), `${name}-output.txt`), output);
  const lines = output.split('\n');
  const fails = lines.filter((l) => /^FAIL/.test(l));
  const passes = lines.filter((l) => /^PASS/.test(l)).length;
  const ok = res.status === 0;
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(8)} ${passes} checks passed${fails.length ? `, ${fails.length} failed` : ''}`);
  fails.forEach((l) => console.log(`       ${l}`));
  if (!ok && !fails.length) console.log(output.split('\n').slice(-15).join('\n'));
}
process.exit(failed ? 1 : 0);
