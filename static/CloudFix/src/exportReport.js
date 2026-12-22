// Builds downloadable copies of the health report in the browser. Nothing is sent anywhere.
import { CHECKS, SEVERITIES, SEVERITY_WEIGHT, severityCounts, healthScore, scoreLabel, totalDetections, formatDate, formatDuration } from './data';

const esc = (v) => String(v === null || v === undefined ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const day = (iso) => (iso ? new Date(iso).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
const slug = (s) => String(s || 'jira').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const exportFileName = (site, scan, ext) => `cloudfix-health-report-${slug(site.host)}-${day(scan.finishedAt)}.${ext}`;

const SEV_COLOR = { Critical: '#c9372c', High: '#e56910', Medium: '#b38600', Low: '#1d7afc' };

/** A self-contained HTML report: opens in any browser and prints cleanly to PDF. */
export function buildReportHtml({ scan, findings, resolved = [], site, summary, priorities = [], aiAssisted = false }) {
  const { score, penalty } = healthScore(findings);
  const counts = severityCounts(findings);
  const sorted = [...findings].sort((a, b) => b.score - a.score);
  const org = site.orgName || site.title;

  const findingBlock = (f) => `
    <section class="finding">
      <div class="f-head">
        <span class="sev" style="background:${SEV_COLOR[f.severity]}">${esc(f.severity)}</span>
        <h3>${esc(f.title)}</h3>
      </div>
      <p class="meta">${esc(f.id)} · ${esc(f.category)}${f.source === 'snapshot' ? ' · Data Center comparison' : ''} · score ${esc(f.score)} · ${esc(f.detections)} detection${f.detections === 1 ? '' : 's'} · status ${esc(f.status)}${f.owner ? ` · owner ${esc(f.owner.displayName)}` : ''}${f.jira ? ` · Jira ${esc(f.jira.key)}` : ''}</p>
      <dl>
        <dt>Affected scope</dt><dd>${esc(f.scope)}${f.projects.length ? ` · projects ${esc(f.projects.join(', '))}` : ''}</dd>
        <dt>Potential impact</dt><dd>${esc(f.impact)}</dd>
        <dt>Evidence</dt><dd><ul>${f.evidence.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></dd>
        ${f.limitation ? `<dt>Limitation</dt><dd>${esc(f.limitation)}</dd>` : ''}
        <dt>Recommended action</dt><dd>${esc(f.recommendation)}</dd>
        ${f.ai && !f.ai.unavailable ? `<dt>AI analysis</dt><dd>${esc(f.ai.summary)}${f.ai.steps && f.ai.steps.length ? `<ol>${f.ai.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}</dd>` : ''}
      </dl>
    </section>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Migration health report · ${esc(org)} · ${esc(day(scan.finishedAt))}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; color: #172b4d; margin: 0; background: #f7f8f9; font-size: 13px; line-height: 1.5; }
  main { max-width: 900px; margin: 0 auto; padding: 32px 28px 48px; background: #fff; }
  h1 { font-size: 24px; margin: 4px 0 2px; } h2 { font-size: 16px; margin: 28px 0 8px; border-bottom: 1px solid #e2e5ea; padding-bottom: 6px; }
  h3 { font-size: 14px; margin: 0; } .eyebrow { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: #626f86; }
  .muted, .meta { color: #626f86; } .meta { font-size: 12px; margin: 4px 0 8px; }
  .hero { display: flex; gap: 24px; align-items: center; border: 1px solid #e2e5ea; border-radius: 10px; padding: 16px 20px; margin-top: 18px; }
  .score { font-size: 40px; font-weight: 700; line-height: 1; } .score small { font-size: 14px; color: #626f86; font-weight: 600; }
  table { border-collapse: collapse; width: 100%; font-size: 12.5px; } th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e2e5ea; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #44546f; background: #f7f8f9; }
  .sev { color: #fff; font-size: 10.5px; font-weight: 700; padding: 1px 8px; border-radius: 999px; white-space: nowrap; }
  .finding { border: 1px solid #e2e5ea; border-radius: 8px; padding: 12px 14px; margin: 10px 0; page-break-inside: avoid; }
  .f-head { display: flex; gap: 10px; align-items: center; }
  dl { margin: 0; display: grid; grid-template-columns: 140px 1fr; gap: 4px 12px; } dt { color: #44546f; font-weight: 600; } dd { margin: 0; }
  dd ul, dd ol { margin: 0; padding-left: 18px; }
  .note { font-size: 11.5px; color: #626f86; margin-top: 28px; border-top: 1px solid #e2e5ea; padding-top: 10px; }
  .print { position: fixed; top: 14px; right: 14px; background: #0c66e4; color: #fff; border: 0; border-radius: 6px; padding: 7px 14px; font-weight: 600; cursor: pointer; }
  @media print { body { background: #fff; } main { padding: 0; } .print { display: none; } h2 { page-break-after: avoid; } }
</style>
</head>
<body>
<button class="print" onclick="window.print()">Print / Save as PDF</button>
<main>
  <div class="eyebrow">CloudFix · Migration health report</div>
  <h1>${esc(org)}</h1>
  <div class="muted">${esc(site.host)} · scan of ${esc(formatDate(scan.finishedAt))} · ${esc(formatDuration(scan.durationMs))}${scan.snapshot ? ` · compared with Data Center snapshot "${esc(scan.snapshot.label)}"${scan.snapshot.generatedAt ? ` (exported ${esc(formatDate(scan.snapshot.generatedAt))})` : ''}` : ''}</div>

  <div class="hero">
    <div class="score">${score}<small> / 100</small></div>
    <div>
      <strong>${esc(scoreLabel(score))}</strong> · ${findings.length} unique findings from ${totalDetections(findings)} raw detections · ${scan.objects} objects checked<br>
      Checks (${(scan.checks || []).length} of ${CHECKS.length}): ${esc(CHECKS.filter((c) => (scan.checks || []).includes(c.id)).map((c) => c.category).join(', '))}<br>
      <span class="muted">Score = 100 − ${penalty} (penalty per unique finding: ${SEVERITIES.map((s) => `${s} ${SEVERITY_WEIGHT[s]}`).join(', ')}). Diagnostic estimate, not a migration guarantee.</span>
    </div>
  </div>

  <h2>Executive summary${aiAssisted ? ' <span class="muted" style="font-size:12px;font-weight:400">(AI-assisted, Forge LLM)</span>' : ''}</h2>
  <p>${esc(summary)}</p>
  ${priorities.length ? `<p><strong>Recommended next actions</strong></p><ol>${priorities.map((p) => `<li>${esc(p)}</li>`).join('')}</ol>` : ''}

  <h2>Severity breakdown</h2>
  <table><thead><tr>${counts.map((c) => `<th>${c.severity}</th>`).join('')}<th>Total</th></tr></thead>
  <tbody><tr>${counts.map((c) => `<td>${c.count}</td>`).join('')}<td>${findings.length}</td></tr></tbody></table>

  <h2>Findings by priority</h2>
  ${sorted.length === 0 ? '<p>No findings in this scan. Every rule that was evaluated passed.</p>' : `
  <table><thead><tr><th>ID</th><th>Finding</th><th>Severity</th><th>Score</th><th>Status</th><th>Owner</th><th>Jira</th></tr></thead><tbody>
  ${sorted.map((f) => `<tr><td>${esc(f.id)}</td><td>${esc(f.title)}</td><td><span class="sev" style="background:${SEV_COLOR[f.severity]}">${esc(f.severity)}</span></td><td>${esc(f.score)}</td><td>${esc(f.status)}</td><td>${esc(f.owner ? f.owner.displayName : 'Unassigned')}</td><td>${esc(f.jira ? f.jira.key : '—')}</td></tr>`).join('')}
  </tbody></table>`}

  ${sorted.length ? `<h2>Finding details</h2>${sorted.map(findingBlock).join('')}` : ''}

  ${resolved.length ? `<h2>Resolved: no longer detected</h2>
  <p class="muted">Found by an earlier scan; a later scan or re-check no longer finds the problem.</p>
  <table><thead><tr><th>ID</th><th>Finding</th><th>Severity</th><th>Last detected</th><th>Resolved</th><th>Owner</th><th>Jira</th></tr></thead><tbody>
  ${resolved.map((f) => `<tr><td>${esc(f.id)}</td><td>${esc(f.title)}</td><td><span class="sev" style="background:${SEV_COLOR[f.severity]}">${esc(f.severity)}</span></td><td>${esc(formatDate(f.lastDetectedAt))}</td><td>${esc(formatDate(f.resolvedAt))}</td><td>${esc(f.owner ? f.owner.displayName : 'Unassigned')}</td><td>${esc(f.jira ? f.jira.key : '—')}</td></tr>`).join('')}
  </tbody></table>` : ''}

  ${scan.limitations.length || scan.unavailable.length ? `<h2>Scan limitations</h2><ul>
    ${scan.limitations.map((l) => `<li>${esc(l)}</li>`).join('')}
    ${scan.unavailable.map((u) => `<li>Not read: ${esc(u)}</li>`).join('')}
  </ul>` : ''}

  <p class="note">Generated by CloudFix on ${esc(formatDate(new Date().toISOString()))}. Findings come from rule-based checks of the Jira Cloud configuration${scan.snapshot ? ' and its comparison with the uploaded Data Center snapshot' : ''}. CloudFix only reads configuration and does not certify it.</p>
</main>
</body>
</html>`;
}

// Spreadsheet apps run cells that start with these characters as formulas; prefix them so data stays text.
const cell = (v) => {
  let s = String(v === null || v === undefined ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

/** All findings as CSV (opens in Excel and Google Sheets); findings no longer detected come last. */
export function buildFindingsCsv(findings, resolved = []) {
  const head = ['ID', 'Title', 'Severity', 'Score', 'Category', 'Type', 'Basis', 'Status', 'Owner', 'Jira issue', 'Jira status', 'Projects', 'Affected scope', 'Detections', 'Impact', 'Recommended action', 'Evidence', 'AI summary', 'Resolved on'];
  const byScore = (list) => [...list].sort((a, b) => b.score - a.score);
  const rows = [...byScore(findings), ...byScore(resolved)].map((f) => [
    f.id, f.title, f.severity, f.score, f.category, f.type, f.source === 'snapshot' ? 'Data Center comparison' : 'Cloud check',
    f.status, f.owner ? f.owner.displayName : '', f.jira ? f.jira.key : '', f.jira && f.jiraStatus && f.jiraStatus.key === f.jira.key ? f.jiraStatus.name : '',
    f.projects.join(', '), f.scope, f.detections,
    f.impact, f.recommendation, f.evidence.join(' | '), f.ai && !f.ai.unavailable ? f.ai.summary : '', f.noLongerDetected ? day(f.resolvedAt) : '',
  ]);
  // The byte-order mark makes Excel read the file as UTF-8.
  return `﻿${[head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

/** The scan with the saved status, owner and Jira link of each finding, as JSON. */
export function buildReportJson({ scan, findings, resolved = [], site }) {
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    site: { host: site.host, title: site.title },
    score: healthScore(findings).score,
    scan: { ...scan, findings, resolved },
  }, null, 2);
}

/** Saves text as a file through the browser. */
export function downloadFile(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
