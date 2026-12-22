// Stand-in for @forge/bridge in the end-to-end test: invoke() calls the real resolvers directly.
import { handler } from '../../src/index.js';

export const bridgeLog = [];
export const bridgeContext = { accountId: 'admin-1' };
export const invoke = async (name, payload) => {
  bridgeLog.push({ name, bytes: JSON.stringify(payload).length });
  // Forge passes payloads as JSON, so the test does too.
  return handler[name]({ payload: JSON.parse(JSON.stringify(payload)), context: { ...bridgeContext } });
};
export const router = { open: async () => {} };
