import { handler } from '../../src/index.js';
import { llmState } from './forge-llm.js';
import { store } from './forge-kvs.js';

const run = (name, payload) => handler[name]({ payload, context: { accountId: 'admin-1' } });
let failures = 0;
const check = (label, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra !== undefined ? `  → ${JSON.stringify(extra)}` : ''}`);
  if (!cond) failures += 1;
};

async function fullScan() {
  const { scanId } = await run('startScan', { background: false, checks: ['config', 'jql', 'workflow', 'permission'] });
  for (const c of ['config', 'jql', 'workflow', 'permission']) await run('runCheck', { scanId, checkId: c });
  const scan = await run('finishScan', { scanId });
  return { scanId, scan };
}

// 1. Normal AI run, the way the UI drives it.
let { scanId, scan } = await fullScan();
const total = scan.findings.length;
llmState.skipId = scan.findings[2].id; // the model leaves one finding out
let remaining = total; let loops = 0;
while (remaining > 0 && loops < 20) {
  const r = await run('explainFindings', { scanId });
  check(`explain batch ${loops + 1}`, !r.error && r.remaining < remaining, r);
  remaining = r.remaining; loops += 1;
}
check('batches of 6: loops = ceil(findings / 6)', loops === Math.ceil(total / 6), { total, loops });
check('uses the active Haiku model (not deprecated)', llmState.calls.every((c) => c.model === 'claude-haiku-4-5-20251001'));
check('no API key or URL in any request', llmState.calls.every((c) => !JSON.stringify(c).match(/api[_-]?key|https?:\/\//i)));
let saved = JSON.parse(store.get('scan:latest'));
check('every finding now has an ai field', saved.findings.every((f) => f.ai));
check('explained findings have summary + steps', saved.findings.filter((f) => !f.ai.unavailable).every((f) => f.ai.summary.startsWith('AI says') && f.ai.steps.length === 2));
check('finding the model skipped is marked unavailable (loop still ends)', saved.findings.find((f) => f.id === llmState.skipId).ai.unavailable === true);
check('IDs the model invented are ignored', !saved.findings.some((f) => f.id === 'INJECTED-1'));
const done = await run('explainFindings', { scanId });
check('explain when finished returns remaining 0', done.remaining === 0, done);

const sum = await run('summarizeScan', { scanId });
check('summary saved, priorities capped at 3', sum.scan.aiSummary.summary === 'AI executive summary.' && sum.scan.aiSummary.priorities.length === 3, sum.scan.aiSummary);
saved = JSON.parse(store.get('scan:latest'));
check('summary persisted with explanations intact', saved.aiSummary && saved.findings.every((f) => f.ai));

// 1b. Regenerate one finding's explanation from the finding page.
const target = saved.findings.find((f) => f.id === llmState.skipId);
llmState.skipId = null;
const callsBefore = llmState.calls.length;
let one = await run('explainFinding', { findingId: target.id });
check('regenerate explains just that finding', one.ai && one.ai.summary.startsWith('AI says') && llmState.calls.length === callsBefore + 1
  && JSON.parse(llmState.calls[callsBefore].messages[1].content[0].text.split('\n\n')[1]).length === 1, one);
saved = JSON.parse(store.get('scan:latest'));
check('regenerated explanation saved, others untouched', saved.findings.find((f) => f.id === target.id).ai.summary === one.ai.summary && saved.aiSummary && saved.findings.every((f) => f.ai));
llmState.skipId = target.id;
one = await run('explainFinding', { findingId: target.id });
check('regenerate reports when the model returns nothing', one.error && /did not return/.test(one.error), one);
llmState.skipId = null;
one = await run('explainFinding', { findingId: 'CFG-NOPE00' });
check('regenerate refuses an unknown finding', one.error && /not in the latest scan/.test(one.error), one);

// 2. Stale scan ID is rejected.
const old = scanId;
({ scanId, scan } = await fullScan());
const stale = await run('explainFindings', { scanId: old });
check('old scan ID rejected', /no longer the latest/.test(stale.error || ''), stale.error);

// 3. AI failure leaves the rule-based scan untouched.
llmState.fail = true;
const before = store.get('scan:latest');
const failed = await run('explainFindings', { scanId });
check('LLM failure returns an error message', failed.error && /rate limit/.test(failed.error), failed.error);
check('scan unchanged after LLM failure', store.get('scan:latest') === before);
const failedSum = await run('summarizeScan', { scanId });
check('summary failure returns an error, scan still readable', !!failedSum.error && JSON.parse(store.get('scan:latest')).findings.length === scan.findings.length);
llmState.fail = false;

console.log(`\n${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
process.exit(failures ? 1 : 0);
