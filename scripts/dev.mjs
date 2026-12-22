// Starts the Custom UI dev server (Vite on port 3000) and, once it answers, `forge tunnel`.
//
// The tunnel sends the CloudFix page to http://localhost:3000 (manifest.yml, resources.tunnel.port).
// If nothing listens there, the request fails with "AggregateError" and the Forge CLI then
// crashes in its own logger with "this.write is not a function". Starting both together avoids it.
//
// Usage: npm run dev            (Ctrl+C stops both)
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 3000;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';

/** True when something accepts connections on localhost:PORT (IPv4 or IPv6). */
function portOpen(host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port: PORT, host });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
  });
}
const listening = async () => (await portOpen('127.0.0.1')) || (await portOpen('::1'));

async function waitForPort(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop
    if (await listening()) return true;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 500); });
  }
  return false;
}

/** Stops a process started through a shell, with its children. */
function stop(child) {
  if (!child || child.exitCode !== null) return;
  if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

let vite = null;
let tunnel = null;
const shutdown = (code) => { stop(tunnel); stop(vite); process.exit(code); };
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

if (await listening()) {
  console.log(`[dev] Port ${PORT} is already in use; using the server that is running there.`);
} else {
  console.log('[dev] Starting the Custom UI dev server (Vite)…');
  vite = spawn('npm', ['start'], { cwd: path.join(root, 'static', 'CloudFix'), stdio: 'inherit', shell: true });
  vite.on('exit', (code) => {
    if (tunnel && tunnel.exitCode === null) {
      console.error(`[dev] The Vite dev server stopped (exit ${code}); stopping the tunnel.`);
      shutdown(code || 1);
    }
  });
  if (!(await waitForPort(60000))) {
    console.error(`[dev] Vite did not start on port ${PORT} within 60 seconds. Run "npm start" in static/CloudFix to see why.`);
    shutdown(1);
  }
}

console.log('[dev] Starting forge tunnel…');
tunnel = spawn('forge', ['tunnel'], { cwd: root, stdio: 'inherit', shell: true });
tunnel.on('exit', (code) => shutdown(code || 0));
