// Stand-in for @forge/kvs: in-memory store that enforces the 240 KiB value limit.
export const store = new Map();
export const kvs = {
  async get(k) { return store.has(k) ? JSON.parse(store.get(k)) : undefined; },
  async set(k, v) {
    const s = JSON.stringify(v);
    if (s.length > 240 * 1024) throw new Error(`value too large for ${k}: ${s.length}`);
    store.set(k, s);
  },
  async delete(k) { store.delete(k); },
};
export default kvs;
