import api from '@forge/api';

export class JiraError extends Error {
  constructor(status, body) {
    const detail = body && typeof body === 'object'
      ? [...(body.errorMessages || []), ...Object.values(body.errors || {})].join(' ')
      : '';
    super(`Jira API returned ${status}${detail ? `: ${detail}` : ''}`);
    this.status = status;
  }
}

/**
 * Calls the Jira Cloud REST API. `path` must be built with `route` (or assumeTrustedRoute).
 * Requests run as the app unless `asUser` is set.
 */
const RETRY_STATUSES = [429, 503];
const MAX_RETRIES = 3;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** How long to wait before retrying: Jira's Retry-After header, else 1 s, 2 s, 4 s (at most 10 s). */
function retryDelay(res, attempt) {
  const header = res.headers && typeof res.headers.get === 'function' ? res.headers.get('Retry-After') : null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000 * 2 ** attempt;
  return Math.min(ms, 10000);
}

export async function jira(path, { method = 'GET', body, asUser = false } = {}) {
  const requester = asUser ? api.asUser() : api.asApp();
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  for (let attempt = 0; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    res = await requester.requestJira(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Large sites hit Jira's rate limits; wait and retry instead of reporting the data as unavailable.
    if (!RETRY_STATUSES.includes(res.status) || attempt >= MAX_RETRIES) break;
    // eslint-disable-next-line no-await-in-loop
    await sleep(retryDelay(res, attempt));
  }
  if (res.status === 204) return null;
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) throw new JiraError(res.status, data);
  return data;
}

/**
 * Reads every page of a paginated Jira endpoint.
 * `makeRoute(startAt, maxResults)` returns the route for one page.
 * Stops early when `deadline` (ms timestamp) passes, and reports `truncated`.
 */
export async function paginate(makeRoute, { pageSize = 50, itemsKey = 'values', deadline, maxItems = 100000 } = {}) {
  const items = [];
  let startAt = 0;
  let total = null;
  let truncated = false;
  for (;;) {
    const page = await jira(makeRoute(startAt, pageSize));
    const values = (page && page[itemsKey]) || [];
    items.push(...values);
    if (page && typeof page.total === 'number') total = page.total;
    const done = (page && page.isLast === true) || values.length === 0
      || (total !== null && items.length >= total);
    if (done) break;
    if (items.length >= maxItems || (deadline && Date.now() > deadline)) { truncated = true; break; }
    startAt += values.length;
  }
  return { items, total: total ?? items.length, truncated };
}

/** Runs `fn` and returns null instead of throwing; the error is passed to `onError`. */
export async function safely(fn, onError) {
  try {
    return await fn();
  } catch (e) {
    if (onError) onError(e);
    return null;
  }
}
