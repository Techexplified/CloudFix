// Jira Data Center REST client: authentication, timeouts, retries on 429/503 and a small pool.

export class JiraError extends Error {
  constructor(message, status, path) {
    super(message);
    this.status = status;
    this.path = path;
  }
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

export class JiraClient {
  /**
   * @param {object} o
   * @param {string} o.baseUrl     e.g. https://jira.example.com (a context path such as /jira is kept)
   * @param {string} [o.token]     personal access token (Jira 8.14+), sent as a Bearer token
   * @param {string} [o.user]      username for basic authentication
   * @param {string} [o.password]  password for basic authentication
   * @param {number} [o.timeoutMs]
   * @param {Function} [o.fetch]   for tests
   */
  constructor({ baseUrl, token, user, password, timeoutMs = 60000, fetch: fetchImpl, log = () => {} }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
    this.log = log;
    this.requests = 0;
    this.headers = { Accept: 'application/json', 'User-Agent': 'cloudfix-exporter' };
    if (token) this.headers.Authorization = `Bearer ${token}`;
    else if (user) this.headers.Authorization = `Basic ${Buffer.from(`${user}:${password || ''}`).toString('base64')}`;
  }

  url(path, params) {
    const u = new URL(this.baseUrl + path);
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v === undefined || v === null) return;
      (Array.isArray(v) ? v : [v]).forEach((x) => u.searchParams.append(k, String(x)));
    });
    return u.toString();
  }

  /**
   * GET a path. Returns { status, body, text }. `body` is the parsed JSON (or null).
   * Throws JiraError on 401, on network failures after retries, and on any status not in `accept`.
   */
  async get(path, { params, accept = [200], as = 'json' } = {}) {
    const url = this.url(path, params);
    for (let attempt = 0; ; attempt += 1) {
      let res;
      try {
        this.requests += 1;
        // eslint-disable-next-line no-await-in-loop
        res = await this.fetch(url, {
          headers: as === 'json' ? this.headers : { ...this.headers, Accept: 'application/xml, text/xml, */*' },
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        if (attempt < 2) { await sleep(1000 * (attempt + 1)); continue; } // eslint-disable-line no-await-in-loop
        const reason = e.name === 'TimeoutError' ? `no answer within ${Math.round(this.timeoutMs / 1000)} s` : (e.cause && e.cause.code) || e.message;
        throw new JiraError(`${path}: ${reason}`, 0, path);
      }
      if ((res.status === 429 || res.status === 503) && attempt < 4) {
        const wait = Math.min(60, Number(res.headers.get('retry-after')) || 2 ** (attempt + 1));
        this.log(`  Jira asked to slow down (${res.status}); waiting ${wait} s`);
        await sleep(wait * 1000); // eslint-disable-line no-await-in-loop
        continue;
      }
      const text = await res.text(); // eslint-disable-line no-await-in-loop
      if (res.status === 401 && !accept.includes(401)) {
        throw new JiraError('Jira rejected the credentials (401). Check the token or the username and password.', 401, path);
      }
      if (!accept.includes(res.status)) {
        const msg = (() => {
          try {
            const j = JSON.parse(text);
            return [...(j.errorMessages || []), ...Object.values(j.errors || {})].join(' ') || j.message || '';
          } catch { return ''; }
        })();
        throw new JiraError(`${path}: HTTP ${res.status}${msg ? ` (${msg})` : ''}`, res.status, path);
      }
      let body = null;
      if (as === 'json' && text) {
        try { body = JSON.parse(text); } catch {
          throw new JiraError(`${path}: the answer is not JSON. Is ${this.baseUrl} the Jira base URL?`, res.status, path);
        }
      }
      return { status: res.status, body, text, contentType: res.headers.get('content-type') || '' };
    }
  }

  /** GET that returns the JSON body. */
  async json(path, params) {
    return (await this.get(path, { params })).body;
  }
}

/** Runs fn over items with at most `size` calls at a time; results keep the item order. */
export async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i); // eslint-disable-line no-await-in-loop
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
  return out;
}
