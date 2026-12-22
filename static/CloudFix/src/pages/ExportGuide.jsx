import React, { useEffect, useState } from 'react';
import { Card, Icon } from '../components';
import { zipSync, strToU8 } from 'fflate';
import { downloadFile } from '../exportReport';
import { CATEGORY_DEFS } from '../snapshotSchema';
import { EXPORTER_FILE } from '../generated/exporterInfo';

const EXAMPLE_URL = 'https://jira.example.com';
// Whether the guide is shown, remembered in this browser.
const OPEN_KEY = 'cloudfix.exportGuide.open';
const storedOpen = () => {
  try {
    const v = window.localStorage.getItem(OPEN_KEY);
    return v === '1' ? true : v === '0' ? false : null;
  } catch (e) {
    return null; // no storage (server rendering, or blocked in the frame)
  }
};
const storeOpen = (open) => {
  try { window.localStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch (e) { /* not remembered */ }
};
const kb = (n) => `${Math.max(1, Math.round(n / 1024))} KB`;

/** The Data Center base URL as typed, or null when it is not an http(s) URL. */
function cleanUrl(v) {
  const s = String(v || '').trim().replace(/\/+$/, '');
  try {
    const u = new URL(s);
    return /^https?:$/.test(u.protocol) && u.host ? s : null;
  } catch (e) {
    return null;
  }
}

/** Downloads cloudfix-export.mjs. The text is loaded on demand, so the page stays small. */
export async function downloadExporter(notify) {
  try {
    const { default: source } = await import('../generated/exporterSource');
    downloadFile(EXPORTER_FILE.name, source, 'text/javascript;charset=utf-8');
    notify(`${EXPORTER_FILE.name} ${EXPORTER_FILE.version} downloaded. Run it on a computer that can reach Jira Data Center.`);
  } catch (e) {
    notify(`The exporter could not be downloaded: ${e.message}`, 'error');
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // The clipboard API can be blocked in the app frame; fall back to a selected text area.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) {
    return false;
  }
}

/** A command block with a copy button. */
export function Command({ lines, notify, label }) {
  const text = lines.join('\n');
  const copy = async () => {
    const ok = await copyText(text);
    notify(ok ? 'Command copied.' : 'Copying is blocked here: select the command and copy it.', ok ? 'info' : 'error');
  };
  return (
    <div className="cmd">
      {label && <span className="cmd-label">{label}</span>}
      <pre><code>{text}</code></pre>
      <button className="cmd-copy" onClick={copy} aria-label={`Copy ${label || 'command'}`} title="Copy"><Icon name="copy" size={14} /></button>
    </div>
  );
}

/**
 * The example snapshot (invented Example Corp data), as a zip or one of its JSON files. Its
 * manifest has no checksums, so the files can be edited by hand and zipped again for upload.
 */
export function ExampleMenu({ notify }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setOpen(false);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [open]);
  const files = Object.keys(EXAMPLE_FILES);
  const get = async (name) => {
    setOpen(false);
    try {
      const example = (await import('../generated/exampleSnapshot')).default;
      if (name === 'zip') {
        const zip = zipSync(Object.fromEntries(Object.entries(example).map(([f, text]) => [f, strToU8(text)])));
        downloadFile('cloudfix-example-snapshot.zip', zip, 'application/zip');
      } else {
        downloadFile(name, example[name], 'application/json');
      }
      notify(`${name === 'zip' ? 'cloudfix-example-snapshot.zip' : name} downloaded.`);
    } catch (e) {
      notify(`The example could not be downloaded: ${e.message}`, 'error');
    }
  };
  return (
    <div className="help-wrap">
      <button className="btn" onClick={(e) => { e.stopPropagation(); setOpen(!open); }} aria-haspopup="menu" aria-expanded={open}>
        <Icon name="download" />Download example<Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="menu export example" role="menu" onClick={(e) => e.stopPropagation()}>
          <button role="menuitem" className="export-item" onClick={() => get('zip')}>
            <strong>Example snapshot (zip)</strong><span className="muted tiny">All files with manifest.json, ready to upload or edit</span>
          </button>
          {files.map((f) => (
            <button key={f} role="menuitem" className="export-item" onClick={() => get(f)}>
              <strong>{f}</strong><span className="muted tiny">{EXAMPLE_FILES[f]}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const EXAMPLE_FILES = {
  'manifest.json': 'Source, categories and the file of each',
  ...Object.fromEntries(CATEGORY_DEFS.map((d) => [d.file, d.label])),
};

/**
 * How to create the snapshot in Jira Data Center: download the exporter, create a token, run it,
 * upload the zip. `dcUrl` prefills the commands (the uploaded snapshot's base URL, if any).
 */
export default function ExportGuide({ notify, dcUrl = '', collapsed = false }) {
  const [url, setUrl] = useState(dcUrl);
  // Shown until hidden; hidden from the start once a Data Center snapshot is uploaded.
  const [open, setOpen] = useState(() => { const s = storedOpen(); return s === null ? !collapsed : s; });
  const toggle = () => { setOpen(!open); storeOpen(!open); };
  const [more, setMore] = useState(false);
  const base = cleanUrl(url) || EXAMPLE_URL;
  const exe = `node ${EXPORTER_FILE.name}`;

  return (
    <Card className={`export-guide ${open ? '' : 'closed'}`}>
      <div className="card-head">
        <div>
          <div className="eyebrow">Data Center export</div>
          <h2 className="card-title">Create the snapshot in Jira Data Center</h2>
        </div>
        <div className="guide-actions">
          <button className="link small guide-toggle" onClick={toggle} aria-expanded={open} aria-controls="export-guide-body">
            {open ? 'Hide steps' : 'Show steps'}<Icon name="chevronDown" size={14} className={open ? 'flip' : ''} />
          </button>
          <button className="btn primary" onClick={() => downloadExporter(notify)}><Icon name="download" />Download exporter</button>
        </div>
      </div>
      {open && (
        <div id="export-guide-body">
          <p className="muted small guide-intro">
            The CloudFix exporter is a single read-only script. Run it on any computer with Node.js 18 or later that can reach your
            Data Center site: it reads the configuration through the Jira REST API and writes the snapshot zip on that computer.
            It sends nothing anywhere else; you upload the zip here yourself.
          </p>
          <p className="file-meta tiny">
            <Icon name="file" size={13} />
            <span>{EXPORTER_FILE.name} · version {EXPORTER_FILE.version} · {kb(EXPORTER_FILE.bytes)}</span>
          </p>

          <label className="guide-url">
            <span>Data Center base URL</span>
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={EXAMPLE_URL} spellCheck={false} aria-label="Data Center base URL" />
            {url && !cleanUrl(url) && <span className="tiny text-danger">Enter the full address, for example {EXAMPLE_URL}</span>}
            {!url && <span className="tiny muted">Fills in the commands below.</span>}
          </label>

          <ol className="export-steps">
            <li>
              <strong>Download the exporter</strong> and copy it to that computer. Check that Node.js is 18.17 or later:
              <Command lines={['node --version']} notify={notify} />
            </li>
            <li>
              <strong>Create a personal access token</strong> with a Jira administrator account: in Data Center, open
              {' '}<em>Profile → Personal access tokens → Create token</em>. Set a short expiry date; the exporter only reads.
              Tokens need Jira 8.14 or later; on older versions, sign in with a username and password (step 3).
            </li>
            <li>
              <strong>Run the export</strong> in the folder where the zip should be saved:
              <Command lines={[`${exe} --url ${base}`]} notify={notify} />
              <span className="muted small">
                Paste the token when asked; it is not shown and not saved. To sign in with a username and password instead,
                add <code>--user &lt;username&gt;</code>. The exporter lists each category with its count and status, and writes
                {' '}<code>cloudfix-snapshot-&lt;date&gt;.zip</code>. A large site takes a few minutes.
              </span>
            </li>
            <li>
              <strong>Upload the zip</strong> with <em>Choose zip file</em> above. It is checked in your browser before anything
              is stored. Revoke the token in Data Center when you are done.
            </li>
          </ol>

          <div className="guide-manual">
            <div>
              <strong className="small">Can&apos;t run the exporter?</strong>
              <p className="muted small">
                Download the example snapshot, edit its JSON files to match your Data Center configuration, then zip them
                with <code>manifest.json</code> and upload.
              </p>
            </div>
            <ExampleMenu notify={notify} />
          </div>

          <button className="link small" onClick={() => setMore(!more)} aria-expanded={more}>
            {more ? 'Hide' : 'Show'} the database export and other options<Icon name="chevronDown" size={14} className={more ? 'flip' : ''} />
          </button>
          {more && (
            <div className="guide-more">
              <div className="section-label">If workflows or dashboards are partial</div>
              <p className="muted small">
                Jira&apos;s REST API has no dashboard gadgets, and secure administrator sessions or single sign-on can block the
                workflow XML. The exporter then marks those categories as partial and prints how to complete them. Export that
                data from the Jira database with a read-only database user, then run the export again with it:
              </p>
              <Command label="PostgreSQL" notify={notify} lines={[
                `${exe} --write-sql postgres`,
                'psql -h <db-host> -U <db-user> -d <jira-db> -f cloudfix-queries.psql',
                `${exe} --url ${base} --db-export .`,
              ]} />
              <Command label="MySQL, SQL Server, Oracle" notify={notify} lines={[
                `${exe} --write-sql generic`,
                '# run each query in cloudfix-queries.sql and save the result as CSV with a header row,',
                '# named as in its "file:" line, into one folder',
                `${exe} --url ${base} --db-export <folder>`,
              ]} />

              <div className="section-label spaced">Other options</div>
              <ul className="guide-options small">
                <li><code>--json &lt;folder&gt;</code> also writes the JSON files, to review them before uploading.</li>
                <li><code>--skip users</code> leaves out usernames on very large sites (CloudFix accepts zips up to 25 MB).</li>
                <li><code>--only workflows,customFields</code> exports only some categories; the others are not compared.</li>
                <li>For a certificate from an internal authority, set <code>NODE_EXTRA_CA_CERTS</code> to the CA file (PEM) before running.</li>
                <li>Unattended runs read <code>CLOUDFIX_JIRA_TOKEN</code> (or <code>CLOUDFIX_JIRA_USER</code> and <code>CLOUDFIX_JIRA_PASSWORD</code>) from the environment.</li>
                <li><code>{exe} --help</code> lists every option.</li>
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
