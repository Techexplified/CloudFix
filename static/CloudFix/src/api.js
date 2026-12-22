import { invoke, router } from '@forge/bridge';

/** Calls a resolver and turns an `{ error }` reply into a thrown Error. */
export async function call(name, payload = {}) {
  const res = await invoke(name, payload);
  if (res && res.error) throw new Error(res.error);
  return res;
}

/** Opens a URL in a new browser tab from inside the Jira iframe. */
export function openUrl(url) {
  return router.open(url);
}
